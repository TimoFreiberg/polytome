import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRequest, SessionViewSnapshot } from "./bridge-contract";
import type { Rpc } from "./transport";

const { disposeSessionTerminalMock, rpcCallMock, connectMock } = vi.hoisted(
  () => {
    const rpc = Object.assign(
      vi.fn(async (_req: Record<string, unknown>): Promise<unknown> => ({
        ok: true,
      })),
      { dispose: vi.fn() },
    );
    return {
      disposeSessionTerminalMock: vi.fn(),
      rpcCallMock: rpc,
      connectMock: vi.fn(
        (
          _events?: unknown,
          _setTransportFailure?: unknown,
          _hooks?: unknown,
        ) => rpc,
      ),
    };
  },
);

vi.mock("./TerminalPane", () => ({
  disposeSessionTerminal: disposeSessionTerminalMock,
  pruneSessionTerminals: vi.fn(),
  reconcileTerminalsOnReconnect: vi.fn(),
}));

vi.mock("./transport", () => ({
  connect: connectMock,
  isTransportDisconnectError: () => false,
  isRpcError: (e: unknown) =>
    typeof e === "object" && e !== null && "retryable" in e,
  reconnectBridgeNow: vi.fn(),
  setExternalOpener: vi.fn(),
}));

import { live } from "./live";
import { getPromptDraft, recordDraftEdit } from "./drafts";
import { isImageCandidateFile, MAX_IMAGE_BYTES } from "./imageAttachments";
import {
  MAX_FILE_ATTACHMENT_BYTES,
  addPendingFileAttachments,
  clearPendingFileAttachments,
  getPendingFileAttachments,
  insertAttachmentRefs,
  isAttachmentReserved,
  isAttachmentSendInFlight,
  isAttachmentUploadInFlight,
  releaseAttachmentSend,
  removePendingFileAttachment,
  removePendingFileAttachmentsByIds,
  reserveAttachmentSend,
  resetAllPendingFileAttachments,
  uploadFileAttachment,
  uploadPendingAttachments,
  validateFileAttachments,
} from "./fileAttachments";

function makeSnapshot(session_key: string): SessionViewSnapshot {
  return {
    session_key,
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title: "Test",
      title_is_manual: false,
      starred: false,
      cwd: "/repo",
      project_cwd: "/repo",
      active_facet: "default",
      active_model: "m",
      model_options: {},
      permission_monitor: "default",
      notification_autodrain: true,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [],
      models: [],
      model_groups: [],
      skills: [],
      subagents: [],
      mcp_servers: [],
      plugins: [],
    },
    fyi_updates: [],
    transcript: [],
    queued_inputs: [],
    interrogatives: [],
    attached: { todos: [], jobs: [], flags: [], artifacts: [], surfaces: [] },
  };
}

describe("fileAttachments", () => {
  beforeEach(() => {
    resetAllPendingFileAttachments();
    rpcCallMock.mockReset();
    connectMock.mockClear();
  });

  it("keeps inline images (<4 MiB) on the image path and uploads non-image files in chunks with @ path insertion", async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const imageFile = new File([pngBytes], "diagram.png", {
      type: "image/png",
    });
    const pdfPayload = new Uint8Array(1000).fill(0x41);
    const pdfFile = new File([pdfPayload], "spec.pdf", {
      type: "application/pdf",
    });

    // Inline image (<4 MiB) stays on the base64 image path.
    expect(isImageCandidateFile(imageFile)).toBe(true);
    expect(imageFile.size).toBeLessThan(MAX_IMAGE_BYTES);
    // Non-image file is NOT an image candidate and uses chunked upload.
    expect(isImageCandidateFile(pdfFile)).toBe(false);

    const calls: BridgeRequest[] = [];
    const chunks: string[] = [];
    const mockCall: Rpc = (async (req: BridgeRequest) => {
      calls.push(req);
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: "u-1",
          chunk_bytes: 400,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        chunks.push(req.data_base64);
        return { upload_id: req.upload_id, bytes_received: 400 };
      }
      if (req.type === "attachment_upload_finish") {
        return {
          rel_path: "scratch/uploads/spec.pdf",
          bytes_written: pdfPayload.length,
          sha256: "deadbeef",
        };
      }
      return { ok: true };
    }) as Rpc;

    const uploaded = await uploadFileAttachment(
      mockCall,
      "ssh:devbox:s1",
      pdfFile,
    );
    expect(uploaded.rel_path).toBe("scratch/uploads/spec.pdf");
    expect(calls[0]).toEqual({
      type: "attachment_upload_start",
      session_key: "ssh:devbox:s1",
      filename: "spec.pdf",
      expected_bytes: 1000,
    });
    // 1000 bytes / 400-byte chunks = 3 chunks (400 + 400 + 200).
    expect(chunks).toHaveLength(3);
    expect(calls[calls.length - 1]).toEqual({
      type: "attachment_upload_finish",
      upload_id: "u-1",
    });

    const promptText = insertAttachmentRefs("Please review this", [
      uploaded.rel_path,
    ]);
    expect(promptText).toBe("Please review this\n@scratch/uploads/spec.pdf");
    // Inserting the same path again does not duplicate the token.
    expect(insertAttachmentRefs(promptText, [uploaded.rel_path])).toBe(
      promptText,
    );
  });

  it("rejects >25 MB files upfront and aborts on mid-upload failure", async () => {
    const oversized = {
      name: "huge.bin",
      size: MAX_FILE_ATTACHMENT_BYTES + 1,
    } as File;
    const validated = validateFileAttachments([oversized]);
    expect(validated.valid).toHaveLength(0);
    expect(validated.errors[0]).toContain("25 MB");

    const file = new File([new Uint8Array(600)], "fail.csv", {
      type: "text/csv",
    });
    const aborted: string[] = [];
    const mockCall: Rpc = (async (req: BridgeRequest) => {
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: "u-abort",
          chunk_bytes: 200,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        throw new Error("disk full");
      }
      if (req.type === "attachment_upload_abort") {
        aborted.push(req.upload_id);
        return { ok: true };
      }
      return { ok: true };
    }) as Rpc;

    await expect(
      uploadFileAttachment(mockCall, "local:s1", file),
    ).rejects.toThrow("disk full");
    expect(aborted).toEqual(["u-abort"]);
  });

  it("first-send with attachments creates session without prompt, uploads, then sends prompt; failed upload preserves draft & attachments and retry reuses the same session", async () => {
    const seenRequests: Array<Record<string, unknown>> = [];
    let createSessionCount = 0;
    let failSecondUploadOnce = true;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      seenRequests.push(req);
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "ssh:devbox",
              label: "devbox",
              is_local: false,
              connection_state: "connected",
            },
          ],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        createSessionCount += 1;
        // Must NOT pass initial_prompt so session directory exists before upload.
        expect(req.initial_prompt).toBeUndefined();
        return {
          session: {
            session_key: "ssh:devbox:created-1",
            host_id: "ssh:devbox",
            remote_host_label: "devbox",
            session_id: "created-1",
            project_path: "/remote/repo",
            project_name: "repo",
            title: "New conversation",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
        };
      }
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: `u-${req.filename}`,
          chunk_bytes: 1024,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        if (
          req.upload_id === "u-second.txt" &&
          failSecondUploadOnce
        ) {
          failSecondUploadOnce = false;
          throw new Error("temporary helper disconnect");
        }
        return { upload_id: req.upload_id, bytes_received: 10 };
      }
      if (req.type === "attachment_upload_finish") {
        const fname = String(req.upload_id).replace(/^u-/, "");
        return {
          rel_path: `scratch/uploads/${fname}`,
          bytes_written: 10,
          sha256: "abc123",
        };
      }
      if (req.type === "attachment_upload_abort") {
        return { ok: true };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
          prompt_id: "p-1",
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    let promotedTo = "";
    client.onDraftPromoted?.((_from, to) => {
      promotedTo = to;
    });

    const draftId = client.createDraft!({
      hostId: "ssh:devbox",
      hostLabel: "devbox",
      projectPath: "/remote/repo",
      projectName: "repo",
    });

    const file1 = new File([new Uint8Array(10)], "first.txt", {
      type: "text/plain",
    });
    const file2 = new File([new Uint8Array(10)], "second.txt", {
      type: "text/plain",
    });
    const { added } = addPendingFileAttachments(draftId, [file1, file2]);
    expect(added).toHaveLength(2);
    recordDraftEdit(
      draftId,
      { parts: ["Analyze these files"], images: [] },
      async () => {},
      { immediate: true },
    );

    // 1. First attempt: create_session succeeds, first.txt uploads, second.txt fails.
    await expect(
      client.launchDraft(draftId, {
        text: "Analyze these files",
        images: [],
        files: getPendingFileAttachments(draftId),
        client_draft_id: "draft-1",
      }),
    ).rejects.toThrow("temporary helper disconnect");

    expect(createSessionCount).toBe(1);
    expect(promotedTo).toBe("ssh:devbox:created-1");
    expect(client.isDraft("ssh:devbox:created-1")).toBe(false);
    // send_prompt must NOT have been called when upload failed.
    expect(seenRequests.some((r) => r.type === "send_prompt")).toBe(false);

    // Draft text & both attachments are preserved directly on the promoted session,
    // with first.txt already marked uploaded so retry won't re-upload it.
    const preservedDraft = getPromptDraft("ssh:devbox:created-1");
    expect(preservedDraft?.parts).toEqual(["Analyze these files"]);
    const preservedFiles = getPendingFileAttachments("ssh:devbox:created-1");
    expect(preservedFiles).toHaveLength(2);
    expect(preservedFiles[0].uploadedRelPath).toBe("scratch/uploads/first.txt");
    expect(preservedFiles[1].uploadedRelPath).toBeUndefined();

    // 2. Retry on the promoted session: uploads only second.txt, inserts both @ paths,
    //    sends prompt, and NEVER calls create_session a second time.
    const uploadedPaths = await uploadPendingAttachments(
      rpcCallMock as unknown as Rpc,
      "ssh:devbox:created-1",
      preservedFiles,
    );
    expect(uploadedPaths).toEqual([
      "scratch/uploads/first.txt",
      "scratch/uploads/second.txt",
    ]);
    const finalText = insertAttachmentRefs(
      "Analyze these files",
      uploadedPaths,
    );
    expect(finalText).toBe(
      "Analyze these files\n@scratch/uploads/first.txt @scratch/uploads/second.txt",
    );
    await (rpcCallMock as unknown as Rpc)({
      type: "send_prompt",
      session_key: "ssh:devbox:created-1",
      client_draft_id: "draft-2",
      text: finalText,
      images: [],
    });
    clearPendingFileAttachments("ssh:devbox:created-1");

    expect(createSessionCount).toBe(1);
    const sendReqs = seenRequests.filter((r) => r.type === "send_prompt");
    expect(sendReqs).toHaveLength(1);
    expect(sendReqs[0].session_key).toBe("ssh:devbox:created-1");
    expect(sendReqs[0].text).toBe(
      "Analyze these files\n@scratch/uploads/first.txt @scratch/uploads/second.txt",
    );
    // first.txt was uploaded once (not re-uploaded on retry); second.txt was started twice (fail + retry).
    const startNames = seenRequests
      .filter((r) => r.type === "attachment_upload_start")
      .map((r) => r.filename);
    expect(startNames).toEqual(["first.txt", "second.txt", "second.txt"]);
  });

  it("tracks in-flight upload state and reconciles by ID so removed files are never resurrected and concurrent additions are preserved", async () => {
    const sessionKey = "local:reconcile-1";
    const file1 = new File([new Uint8Array(12)], "one.txt", {
      type: "text/plain",
    });
    const file2 = new File([new Uint8Array(12)], "two.txt", {
      type: "text/plain",
    });
    const file3 = new File([new Uint8Array(12)], "three.txt", {
      type: "text/plain",
    });

    const { added } = addPendingFileAttachments(sessionKey, [file1, file2]);
    expect(added).toHaveLength(2);
    const snapshot = getPendingFileAttachments(sessionKey);

    let releaseFirstChunk!: () => void;
    const firstChunkGate = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });
    let firstChunkEntered!: () => void;
    const firstChunkStarted = new Promise<void>((resolve) => {
      firstChunkEntered = resolve;
    });

    const startedFiles: string[] = [];
    const mockCall: Rpc = (async (req: BridgeRequest) => {
      if (req.type === "attachment_upload_start") {
        startedFiles.push(req.filename);
        return {
          upload_id: `u-${req.filename}`,
          chunk_bytes: 1024,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        if (req.upload_id === "u-one.txt") {
          firstChunkEntered();
          await firstChunkGate;
        }
        return { upload_id: req.upload_id, bytes_received: 12 };
      }
      if (req.type === "attachment_upload_finish") {
        const fname = String(req.upload_id).replace(/^u-/, "");
        return {
          rel_path: `scratch/uploads/${fname}`,
          bytes_written: 12,
          sha256: "abc",
        };
      }
      return { ok: true };
    }) as Rpc;

    expect(isAttachmentUploadInFlight(sessionKey)).toBe(false);
    const uploadPromise = uploadPendingAttachments(
      mockCall,
      sessionKey,
      snapshot,
    );

    await firstChunkStarted;
    expect(isAttachmentUploadInFlight(sessionKey)).toBe(true);

    // Concurrently remove file2 and add file3 while file1 is uploading.
    removePendingFileAttachment(sessionKey, added[1].id);
    const { added: added3 } = addPendingFileAttachments(sessionKey, [file3]);
    expect(added3).toHaveLength(1);

    releaseFirstChunk();
    const relPaths = await uploadPromise;

    expect(isAttachmentUploadInFlight(sessionKey)).toBe(false);
    // Only one.txt was uploaded and returned; two.txt was removed and never uploaded or resurrected.
    expect(startedFiles).toEqual(["one.txt"]);
    expect(relPaths).toEqual(["scratch/uploads/one.txt"]);

    // Store contains one.txt (marked uploaded) and three.txt (untouched), NOT two.txt.
    const afterUpload = getPendingFileAttachments(sessionKey);
    expect(afterUpload.map((a) => a.name)).toEqual(["one.txt", "three.txt"]);
    expect(afterUpload[0].uploadedRelPath).toBe("scratch/uploads/one.txt");
    expect(afterUpload[1].uploadedRelPath).toBeUndefined();

    // Clearing by submitted IDs removes only the submitted snapshot IDs, preserving three.txt.
    removePendingFileAttachmentsByIds(
      sessionKey,
      snapshot.map((a) => a.id),
    );
    const afterClear = getPendingFileAttachments(sessionKey);
    expect(afterClear.map((a) => a.name)).toEqual(["three.txt"]);
  });

  it("does not resurrect or submit a file removed while its own upload is in flight, and clears in-flight state on error", async () => {
    const sessionKey = "local:reconcile-2";
    const file1 = new File([new Uint8Array(8)], "vanishing.txt", {
      type: "text/plain",
    });
    const { added } = addPendingFileAttachments(sessionKey, [file1]);
    const snapshot = getPendingFileAttachments(sessionKey);

    let releaseFinish!: () => void;
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });
    let finishEntered!: () => void;
    const finishStarted = new Promise<void>((resolve) => {
      finishEntered = resolve;
    });

    const mockCall: Rpc = (async (req: BridgeRequest) => {
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: "u-vanish",
          chunk_bytes: 1024,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        return { upload_id: req.upload_id, bytes_received: 8 };
      }
      if (req.type === "attachment_upload_finish") {
        finishEntered();
        await finishGate;
        return {
          rel_path: "scratch/uploads/vanishing.txt",
          bytes_written: 8,
          sha256: "def",
        };
      }
      return { ok: true };
    }) as Rpc;

    const uploadPromise = uploadPendingAttachments(
      mockCall,
      sessionKey,
      snapshot,
    );
    await finishStarted;
    removePendingFileAttachment(sessionKey, added[0].id);
    releaseFinish();

    const relPaths = await uploadPromise;
    expect(relPaths).toEqual([]);
    expect(getPendingFileAttachments(sessionKey)).toEqual([]);
    expect(isAttachmentUploadInFlight(sessionKey)).toBe(false);

    // Also verify in-flight state resets on error.
    const { added: addedErr } = addPendingFileAttachments(sessionKey, [file1]);
    const failingCall: Rpc = (async (req: BridgeRequest) => {
      if (req.type === "attachment_upload_start") {
        throw new Error("boom");
      }
      return { ok: true };
    }) as Rpc;
    await expect(
      uploadPendingAttachments(failingCall, sessionKey, addedErr),
    ).rejects.toThrow("boom");
    expect(isAttachmentUploadInFlight(sessionKey)).toBe(false);
  });

  it("draft promotion reserves attachments across composer remount through prompt acknowledgement and blocks duplicate submission", async () => {
    let releaseSendPrompt!: () => void;
    const sendPromptGate = new Promise<void>((resolve) => {
      releaseSendPrompt = resolve;
    });
    let sendPromptEntered!: () => void;
    const sendPromptStarted = new Promise<void>((resolve) => {
      sendPromptEntered = resolve;
    });

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:promoted-ack-1",
            host_id: "local",
            session_id: "promoted-ack-1",
            project_path: "/repo",
            project_name: "repo",
            title: "New conversation",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
        };
      }
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: "u-ack-1",
          chunk_bytes: 1024,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        return { upload_id: req.upload_id, bytes_received: 8 };
      }
      if (req.type === "attachment_upload_finish") {
        return {
          rel_path: "scratch/uploads/doc.txt",
          bytes_written: 8,
          sha256: "abc",
        };
      }
      if (req.type === "send_prompt") {
        sendPromptEntered();
        await sendPromptGate;
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
          prompt_id: "p-ack-1",
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    let inFlightAtRemount = false;
    let reservedAtRemount = false;
    const draftId = client.createDraft!({
      hostId: "local",
      hostLabel: "local",
      projectPath: "/repo",
      projectName: "repo",
    });
    const file = new File([new Uint8Array(8)], "doc.txt", {
      type: "text/plain",
    });
    const { added } = addPendingFileAttachments(draftId, [file]);
    expect(added).toHaveLength(1);
    const attachmentId = added[0].id;

    client.onDraftPromoted?.((_from, to) => {
      // Simulate newly mounted Composer inspecting session attachment state immediately on remount.
      inFlightAtRemount = isAttachmentSendInFlight(to);
      reservedAtRemount = isAttachmentReserved(to, attachmentId);
    });

    const launchPromise = client.launchDraft(draftId, {
      text: "Check doc",
      images: [],
      files: getPendingFileAttachments(draftId),
      client_draft_id: "draft-ack-1",
    });

    // Wait until upload has completed and send_prompt is awaiting acknowledgement.
    await sendPromptStarted;
    expect(inFlightAtRemount).toBe(true);
    expect(reservedAtRemount).toBe(true);
    // Upload finished, but prompt ack is still pending: Send must remain blocked!
    expect(isAttachmentUploadInFlight("local:promoted-ack-1")).toBe(false);
    expect(isAttachmentSendInFlight("local:promoted-ack-1")).toBe(true);
    expect(isAttachmentReserved("local:promoted-ack-1", attachmentId)).toBe(true);

    // Even if a duplicate submit attempt runs, already-reserved IDs are skipped.
    const dupAttempt = reserveAttachmentSend(
      "local:promoted-ack-1",
      getPendingFileAttachments("local:promoted-ack-1"),
    );
    expect(dupAttempt.reserved).toEqual([]);
    releaseAttachmentSend(dupAttempt.reservation);

    // Release send_prompt ack: files are cleared and reservation is released.
    releaseSendPrompt();
    await launchPromise;

    expect(getPendingFileAttachments("local:promoted-ack-1")).toEqual([]);
    expect(isAttachmentSendInFlight("local:promoted-ack-1")).toBe(false);
    expect(isAttachmentReserved("local:promoted-ack-1", attachmentId)).toBe(false);
  });

  it("clears attachment send reservation on send_prompt failure so retry works cleanly", async () => {
    let failSendOnce = true;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:promoted-fail-1",
            host_id: "local",
            session_id: "promoted-fail-1",
            project_path: "/repo",
            project_name: "repo",
            title: "New conversation",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
        };
      }
      if (req.type === "attachment_upload_start") {
        return {
          upload_id: "u-fail-1",
          chunk_bytes: 1024,
          max_bytes: MAX_FILE_ATTACHMENT_BYTES,
        };
      }
      if (req.type === "attachment_upload_chunk") {
        return { upload_id: req.upload_id, bytes_received: 8 };
      }
      if (req.type === "attachment_upload_finish") {
        return {
          rel_path: "scratch/uploads/retry.txt",
          bytes_written: 8,
          sha256: "xyz",
        };
      }
      if (req.type === "send_prompt") {
        if (failSendOnce) {
          failSendOnce = false;
          throw new Error("backend busy");
        }
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
          prompt_id: "p-retry-1",
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    const draftId = client.createDraft!({
      hostId: "local",
      hostLabel: "local",
      projectPath: "/repo",
      projectName: "repo",
    });
    const file = new File([new Uint8Array(8)], "retry.txt", {
      type: "text/plain",
    });
    const { added } = addPendingFileAttachments(draftId, [file]);
    const attachmentId = added[0].id;

    await expect(
      client.launchDraft(draftId, {
        text: "Retry me",
        images: [],
        files: getPendingFileAttachments(draftId),
        client_draft_id: "draft-fail-1",
      }),
    ).rejects.toThrow("backend busy");

    // Reservation and in-flight state must be cleared on failure, while preserving the attachment.
    expect(isAttachmentSendInFlight("local:promoted-fail-1")).toBe(false);
    expect(isAttachmentReserved("local:promoted-fail-1", attachmentId)).toBe(false);
    const remaining = getPendingFileAttachments("local:promoted-fail-1");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].uploadedRelPath).toBe("scratch/uploads/retry.txt");

    // Retry reserves and submits cleanly without re-uploading.
    const retryRes = reserveAttachmentSend("local:promoted-fail-1", remaining);
    expect(retryRes.reserved).toHaveLength(1);
    expect(isAttachmentSendInFlight("local:promoted-fail-1")).toBe(true);
    try {
      const relPaths = await uploadPendingAttachments(
        rpcCallMock as unknown as Rpc,
        "local:promoted-fail-1",
        retryRes.reserved,
      );
      expect(relPaths).toEqual(["scratch/uploads/retry.txt"]);
      await (rpcCallMock as unknown as Rpc)({
        type: "send_prompt",
        session_key: "local:promoted-fail-1",
        client_draft_id: "draft-fail-2",
        text: insertAttachmentRefs("Retry me", relPaths),
        images: [],
      });
      removePendingFileAttachmentsByIds(
        "local:promoted-fail-1",
        retryRes.reserved.map((f) => f.id),
      );
    } finally {
      releaseAttachmentSend(retryRes.reservation);
    }

    expect(isAttachmentSendInFlight("local:promoted-fail-1")).toBe(false);
    expect(getPendingFileAttachments("local:promoted-fail-1")).toEqual([]);
  });
});
