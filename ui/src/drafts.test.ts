import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireSessionQueueRecall,
  awaitDraftPersistence,
  beginPromptRecall,
  buildPointCommentDraftKey,
  cancelDraftSubmission,
  clearCommentDraft,
  clearInterviewDraft,
  prepareQueueWithdrawal,
  clearRecallRecoveryPayload,
  combineDraftPayloads,
  deletePromptDraft,
  extractCommentDraftSessionKey,
  finishPromptRecallPastNewest,
  flushPendingDraftWrites,
  getAllDraftWriteFailures,
  getCommentDraft,
  getConfirmedDraftWriteSeq,
  getInterviewDraft,
  getInterviewDraftWriteFailure,
  getLatestDraftWriteOpId,
  getLatestDraftWriteSeq,
  getPendingDraftWritePromises,
  getPromptDraft,
  getQueuedItemPayload,
  getRecallAmbiguityTick,
  getRecallProtectedQueueIds,
  getRecallRecoveryPayload,
  getSessionDraftWriteFailure,
  getStoredDraftSessions,
  hasDraftWriteFailures,
  hasPendingDraftWrites,
  hasSessionCommentDrafts,
  hasUnsentDraft,
  hydrateDraftRegistry,
  interviewDraftStoreKey,
  isSessionRecallingQueue,
  markRecallProtectionAmbiguous,
  migrateSessionCommentDrafts,
  onCommentDraftSessionChange,
  protectRecallQueueItems,
  pruneQueuedItemPayloads,
  RECALL_RECOVERY_STORE_PREFIX,
  reconcileAcceptedDraft,
  reconcileAmbiguousRecallQueueItems,
  reconcileLaunchedRecallStash,
  recordCommentDraftEdit,
  recordDraftEdit,
  recordDraftSubmission,
  recordInterviewDraftEdit,
  recordRejectedFirstPrompt,
  registerMountedDraftEditor,
  registerPendingRecallCleanup,
  removeQueuedItemPayload,
  resetDraftRegistryForTest,
  restoreRejectedFirstPromptPayload,
  retryAllFailedDraftWrites,
  retryDraftWrite,
  retrySessionDraftWrite,
  saveQueuedItemPayload,
  saveRecallRecoveryPayload,
  saveStoredDraftSessions,
  setCanonicalDraftWriter,
  swapStashedRecallDraft,
  trayCommentDraftKey,
  unprotectRecallQueueItems,
  type DraftNamespace,
  type DraftPayload,
  type PasteBlock,
} from "./drafts";
import {
  addReference,
  clearSessionReferences,
  getSessionReferences,
  removeReference,
  updateReference,
  syncSessionReferencesFromDraft,
  type ReferenceItem,
} from "./references";
import type { ClientStoreSnapshot, PendingInterrogative } from "./bridge-contract";

const sampleRef: ReferenceItem = {
  uid: "ref-1",
  sessionKey: "local:s1",
  source: "transcript",
  pane: "pane-1",
  title: "Turn 1",
  text: "quoted snippet",
  note: "",
  createdAt: 1,
  updatedAt: 1,
};

const samplePaste: PasteBlock = {
  kind: "paste",
  uid: "paste-1",
  text: "line1\nline2\nline3",
  lines: 3,
};

describe("H2 lossless draft restoration helpers", () => {
  it("swaps current non-empty draft (text, image, reference, paste) with stashed recall draft losslessly", () => {
    const current: DraftPayload = {
      parts: ["Current text ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
      recall_stash: {
        parts: ["Stashed text"],
        images: [{ media_type: "image/jpeg", data_base64: "BBBB" }],
      },
      failed_prompt: {
        payload: { parts: ["Failed prompt"], images: [] },
        error: "Rejected",
      },
    };

    const swapped = swapStashedRecallDraft(current);
    expect(swapped).not.toBeNull();
    expect(swapped!.parts).toEqual(["Stashed text"]);
    expect(swapped!.images).toEqual([
      { media_type: "image/jpeg", data_base64: "BBBB" },
    ]);
    expect(swapped!.recall_stash).toEqual({
      parts: ["Current text ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
    });
    expect(swapped!.failed_prompt).toEqual(current.failed_prompt);

    // Swapping back restores the original current draft completely.
    const swappedBack = swapStashedRecallDraft(swapped!);
    expect(swappedBack).not.toBeNull();
    expect(swappedBack!.parts).toEqual(current.parts);
    expect(swappedBack!.images).toEqual(current.images);
    expect(swappedBack!.recall_stash).toEqual(current.recall_stash);
  });

  it("clears recall_stash when restoring into an empty current draft", () => {
    const current: DraftPayload = {
      parts: ["   "],
      images: [],
      recall_stash: { parts: ["Stashed text"], images: [] },
      failed_prompt: null,
    };
    const restored = swapStashedRecallDraft(current);
    expect(restored).toEqual({
      parts: ["Stashed text"],
      images: [],
      recall_stash: null,
      failed_prompt: null,
    });
  });

  it("preserves current non-empty draft in failed_prompt recovery slot when recall_stash already exists", () => {
    const current: DraftPayload = {
      parts: ["Active work ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "CCCC" }],
      recall_stash: {
        parts: ["Existing recall stash"],
        images: [],
      },
      failed_prompt: {
        payload: { parts: ["Rejected prompt"], images: [] },
        error: "Session failed to start",
      },
    };

    const next = restoreRejectedFirstPromptPayload(current);
    expect(next).not.toBeNull();
    expect(next!.parts).toEqual(["Rejected prompt"]);
    expect(next!.images).toEqual([]);
    expect(next!.recall_stash).toEqual({
      parts: ["Existing recall stash"],
      images: [],
    });
    expect(next!.failed_prompt).toEqual({
      payload: {
        parts: ["Active work ", samplePaste],
        images: [{ media_type: "image/png", data_base64: "CCCC" }],
      },
      error: "Previous draft saved while restoring rejected prompt",
    });

    // Restoring again swaps Active work back into the composer without losing Rejected prompt.
    const roundTrip = restoreRejectedFirstPromptPayload(next!);
    expect(roundTrip!.parts).toEqual(["Active work ", samplePaste]);
    expect(roundTrip!.images).toEqual([
      { media_type: "image/png", data_base64: "CCCC" },
    ]);
    expect(roundTrip!.recall_stash).toEqual({
      parts: ["Existing recall stash"],
      images: [],
    });
    expect(roundTrip!.failed_prompt?.payload).toEqual({
      parts: ["Rejected prompt"],
      images: [],
    });
  });

  it("moves current non-empty draft to recall_stash when restoring rejected prompt and no stash exists", () => {
    const current: DraftPayload = {
      parts: ["Active work"],
      images: [],
      recall_stash: null,
      failed_prompt: {
        payload: { parts: ["Rejected prompt"], images: [] },
        error: "Rejected",
      },
    };
    const next = restoreRejectedFirstPromptPayload(current);
    expect(next).toEqual({
      parts: ["Rejected prompt"],
      images: [],
      recall_stash: { parts: ["Active work"], images: [] },
      failed_prompt: null,
    });
  });
});

function emptyStoreSnapshot(
  overrides: Partial<ClientStoreSnapshot> = {},
): ClientStoreSnapshot {
  return {
    prompt_drafts: {},
    interview_drafts: {},
    view_strips: {},
    workbench_tabs: {},
    preferences: { keymap_overrides: {}, ssh_hosts: [] },
    ...overrides,
  };
}

const sampleInterviewRequest: PendingInterrogative = {
  id: "req-1",
  kind: "ask_user_question",
  question: "Pick a mode",
  payload: {
    questions: [
      {
        id: "q1",
        question: "Pick a mode",
        mode: "single_select",
        allow_free_text: true,
        options: [{ id: "opt-a", label: "A", description: "Option A" }],
      },
    ],
  },
};

describe("Canonical draft ownership, legacy import, serialization & retry (#2)", () => {
  beforeEach(() => {
    resetDraftRegistryForTest();
    localStorage.clear();
  });

  it.each(["point", "diff"])("keeps the %s comment until the unmounted prompt is durable", async (source) => {
    const session = sampleRef.sessionKey;
    const key = source + ":" + JSON.stringify([session, "anchor"]);
    const writer = vi.fn(async (namespace: DraftNamespace, id: string, _value: unknown) => {
      if (namespace === "prompt_drafts" && id === session) throw Error("disk full");
    });
    setCanonicalDraftWriter(writer);
    recordDraftEdit(session, { parts: ["before"], images: [], recall_stash: { parts: ["stash"], images: [] } });
    recordCommentDraftEdit(key, "review");
    if (source === "point") clearCommentDraft(key);
    const ref = addReference(session, {
      uid: sampleRef.uid,
      source: "transcript",
      title: sampleRef.title,
      text: sampleRef.text,
      pane: sampleRef.pane,
      note: "review",
    });
    if (source === "diff") clearCommentDraft(key);
    await Promise.resolve();
    await Promise.all(getPendingDraftWritePromises());
    expect(getCommentDraft(key)).toBe("review");
    expect(writer).not.toHaveBeenCalledWith("comment_drafts", key, null);
    expect(getPromptDraft(session)?.parts).toEqual(["before", ref]);
    writer.mockImplementation(async () => {});
    await retrySessionDraftWrite(session);
    await Promise.all(getPendingDraftWritePromises());
    expect(writer).toHaveBeenCalledWith("comment_drafts", key, null);
    const edited = updateReference(session, ref.uid, { note: "edited" });
    expect(getPromptDraft(session)?.parts).toEqual(["before", edited]);
    removeReference(session, ref.uid);
    await Promise.all(getPendingDraftWritePromises());
    expect(writer).toHaveBeenLastCalledWith("prompt_drafts", session, expect.objectContaining({
      parts: ["before"], recall_stash: { parts: ["stash"], images: [] },
    }));
  });

  it("replaces references without clearing a stashed tray edit", () => {
    const session = sampleRef.sessionKey;
    const key = trayCommentDraftKey(session, sampleRef.uid);
    recordCommentDraftEdit(key, "editing");
    syncSessionReferencesFromDraft(session, [sampleRef]);
    syncSessionReferencesFromDraft(session, []);
    expect(getSessionReferences(session)).toEqual([]);
    expect(getCommentDraft(key)).toBe("editing");
    syncSessionReferencesFromDraft(session, [{ ...sampleRef, note: "new" }]);
    expect(getSessionReferences(session)[0].note).toBe("new");
  });

  it("recovers only the in-flight queue item and keeps its journal if restoration fails", async () => {
    const session = sampleRef.sessionKey;
    const store = emptyStoreSnapshot();
    const original = { parts: ["original", sampleRef], images: [] };
    const rich = { parts: [samplePaste], images: [{ media_type: "image/png", data_base64: "ABC" }] };
    recordDraftEdit(session, original);
    saveQueuedItemPayload(session, "b", rich);
    await prepareQueueWithdrawal(session, "b", [
      { id: "a", preview: "untouched" }, { id: "b", preview: "short" },
    ], async (key, value) => { store.prompt_drafts[key] = value; });
    const writer = vi.fn(async () => { throw Error("disk full"); });
    await Promise.all(hydrateDraftRegistry(store, writer));
    expect(getPromptDraft(session)).toMatchObject({ ...original, failed_prompt: {
      payload: rich, error: expect.stringContaining("unconfirmed"),
    } });
    expect(writer).toHaveBeenCalledTimes(1);
    const retry = vi.fn(async () => {});
    await Promise.all(hydrateDraftRegistry(store, retry));
    expect(retry).toHaveBeenLastCalledWith("prompt_drafts", Object.keys(store.prompt_drafts)[0], null);
  });

  it("hydrates from bootstrap snapshot with zero ongoing localStorage dual-writes", async () => {
    const writes: Array<{ ns: DraftNamespace; key: string; value: unknown }> =
      [];
    const writer = vi.fn(
      async (ns: DraftNamespace, key: string, value: unknown | null) => {
        writes.push({ ns, key, value });
      },
    );

    const store = emptyStoreSnapshot({
      prompt_drafts: {
        "local:s1": {
          parts: ["Hydrated draft ", sampleRef],
          images: [],
          recall_stash: null,
          failed_prompt: null,
        },
        __draft_sessions__: [
          {
            id: "new:d1",
            hostId: "local",
            hostLabel: "local",
            projectPath: "/tmp/proj",
            projectName: "proj",
            title: "Draft 1",
          },
        ],
      },
    });

    await Promise.all(hydrateDraftRegistry(store, writer));

    expect(getPromptDraft("local:s1")?.parts).toEqual([
      "Hydrated draft ",
      sampleRef,
    ]);
    expect(hasUnsentDraft("local:s1")).toBe(true);
    expect(getSessionReferences("local:s1").map((r) => r.uid)).toEqual([
      "ref-1",
    ]);
    expect(getStoredDraftSessions().map((d) => d.id)).toEqual(["new:d1"]);

    // Subsequent edits update canonical memory and Rust writer ONLY — never localStorage.
    recordDraftEdit(
      "local:s2",
      { parts: ["New canonical draft"], images: [] },
      undefined,
      { immediate: true },
    );
    saveQueuedItemPayload("local:s2", "q-item-1", {
      parts: ["Queued text"],
      images: [],
    });
    saveStoredDraftSessions([
      {
        id: "new:d2",
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj2",
        projectName: "proj2",
        title: "Draft 2",
      },
    ]);
    const ivDraft = getInterviewDraft("local:s2", sampleInterviewRequest);
    recordInterviewDraftEdit(
      "local:s2",
      "req-1",
      { ...ivDraft, feedback: "looks good" },
      { immediate: true },
    );

    await Promise.all(getPendingDraftWritePromises());

    expect(getPromptDraft("local:s2")?.parts).toEqual(["New canonical draft"]);
    expect(getQueuedItemPayload("local:s2", "q-item-1")?.parts).toEqual([
      "Queued text",
    ]);
    expect(
      getInterviewDraft("local:s2", sampleInterviewRequest).feedback,
    ).toBe("looks good");

    // Zero draft keys written to localStorage.
    expect(localStorage.length).toBe(0);
    expect(writes.some((w) => w.ns === "prompt_drafts" && w.key === "local:s2")).toBe(
      true,
    );
    expect(
      writes.some(
        (w) =>
          w.ns === "interview_drafts" &&
          w.key === interviewDraftStoreKey("local:s2", "req-1"),
      ),
    ).toBe(true);

    clearInterviewDraft("local:s2", "req-1");
    await Promise.all(getPendingDraftWritePromises());
    expect(
      getInterviewDraft("local:s2", sampleInterviewRequest).feedback,
    ).toBe("");
  });

  it("imports legacy browser-only localStorage drafts once and deletes localStorage ONLY after Rust write succeeds", async () => {
    localStorage.setItem(
      "pt:draft:local:legacy-ok",
      JSON.stringify({ parts: ["Legacy browser draft"], images: [] }),
    );
    localStorage.setItem(
      "pt:draft:local:legacy-fail",
      JSON.stringify({ parts: ["Must survive failed import"], images: [] }),
    );
    localStorage.setItem(
      "pt:draft:local:conflict",
      JSON.stringify({ parts: ["Differing browser copy"], images: [] }),
    );

    let resolveOk!: () => void;
    const okGate = new Promise<void>((r) => {
      resolveOk = r;
    });

    const writer = vi.fn(
      async (_ns: DraftNamespace, key: string, _value: unknown | null) => {
        if (key === "local:legacy-ok") {
          await okGate;
          return;
        }
        if (key === "local:legacy-fail") {
          throw new Error("disk full");
        }
      },
    );

    const store = emptyStoreSnapshot({
      prompt_drafts: {
        "local:conflict": {
          parts: ["Authoritative Rust draft"],
          images: [],
          recall_stash: null,
          failed_prompt: null,
        },
      },
    });

    const imports = hydrateDraftRegistry(store, writer);

    // Before okGate resolves, pt:draft:local:legacy-ok MUST NOT be deleted yet.
    expect(localStorage.getItem("pt:draft:local:legacy-ok")).not.toBeNull();
    expect(getPromptDraft("local:legacy-ok")?.parts).toEqual([
      "Legacy browser draft",
    ]);

    resolveOk();
    await Promise.all(imports);

    // Succeeded writes delete their legacy localStorage keys.
    expect(localStorage.getItem("pt:draft:local:legacy-ok")).toBeNull();
    expect(localStorage.getItem("pt:draft:local:conflict")).toBeNull();

    // Failed write MUST retain its legacy localStorage key AND record a retryable failure.
    expect(localStorage.getItem("pt:draft:local:legacy-fail")).not.toBeNull();
    expect(getSessionDraftWriteFailure("local:legacy-fail")?.error).toContain(
      "disk full",
    );

    // Differing browser copy alongside Rust draft is preserved as recoverable recall_stash.
    const merged = getPromptDraft("local:conflict");
    expect(merged?.parts).toEqual(["Authoritative Rust draft"]);
    expect(merged?.recall_stash?.parts).toEqual(["Differing browser copy"]);
  });

  it("serializes writes per key, retains failed writes with retry, and flushes pending timers on quit", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let failNext = false;

    const writer = vi.fn(
      async (ns: DraftNamespace, key: string, value: unknown | null) => {
        const label =
          ns === "prompt_drafts"
            ? `${key}:${String((value as DraftPayload | null)?.parts?.[0] ?? "null")}`
            : `iv:${key}`;
        if (label === "local:ser:first") {
          await firstGate;
        }
        if (failNext) {
          failNext = false;
          throw new Error("simulated io error");
        }
        order.push(label);
      },
    );

    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    // Enqueue two immediate writes for the same key; second must wait for first.
    recordDraftEdit(
      "local:ser",
      { parts: ["first"], images: [] },
      undefined,
      { immediate: true },
    );
    recordDraftEdit(
      "local:ser",
      { parts: ["second"], images: [] },
      undefined,
      { immediate: true },
    );

    releaseFirst();
    await Promise.all(getPendingDraftWritePromises());
    expect(order).toEqual(["local:ser:first", "local:ser:second"]);

    // Now fail a write: draft stays in memory, failure is surfaced, retry clears it.
    failNext = true;
    recordDraftEdit(
      "local:ser",
      { parts: ["third"], images: [] },
      undefined,
      { immediate: true },
    );
    await Promise.all(getPendingDraftWritePromises());
    expect(getPromptDraft("local:ser")?.parts).toEqual(["third"]);
    expect(getSessionDraftWriteFailure("local:ser")?.error).toBe(
      "simulated io error",
    );

    const retried = await retrySessionDraftWrite("local:ser");
    expect(retried).toBe(true);
    expect(getSessionDraftWriteFailure("local:ser")).toBeNull();
    expect(order.at(-1)).toBe("local:ser:third");

    // Failed interview write retains failure and retries cleanly.
    failNext = true;
    const iv = getInterviewDraft("local:ser", sampleInterviewRequest);
    recordInterviewDraftEdit(
      "local:ser",
      "req-1",
      { ...iv, feedback: "retry me" },
      { immediate: true },
    );
    await Promise.all(getPendingDraftWritePromises());
    expect(getInterviewDraftWriteFailure("local:ser", "req-1")?.error).toBe(
      "simulated io error",
    );
    expect(
      await retryDraftWrite(
        "interview_drafts",
        interviewDraftStoreKey("local:ser", "req-1"),
      ),
    ).toBe(true);
    expect(getInterviewDraftWriteFailure("local:ser", "req-1")).toBeNull();

    // Debounced prompt + interview writes flush immediately on flushPendingDraftWrites().
    recordDraftEdit("local:quit", { parts: ["pending quit"], images: [] });
    recordInterviewDraftEdit("local:quit", "req-1", {
      ...iv,
      feedback: "pending iv",
    });
    const flushedCount = flushPendingDraftWrites();
    expect(flushedCount).toBe(2);
    await Promise.all(getPendingDraftWritePromises());
    expect(order).toContain("local:quit:pending quit");
    expect(order).toContain(
      `iv:${interviewDraftStoreKey("local:quit", "req-1")}`,
    );
  });
});

describe("Lossless recalled prompt rules (#8)", () => {
  beforeEach(() => {
    resetDraftRegistryForTest();
    localStorage.clear();
  });

  it("stashes full payload (text, images, references, folded pastes) on first recall from nonempty draft", () => {
    const richDraft: DraftPayload = {
      parts: ["Work in progress ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
      recall_stash: null,
      failed_prompt: null,
    };

    const res = beginPromptRecall(richDraft, "Previous prompt");
    expect(res.accepted).toBe(true);
    expect(res.createdStash).toBe(true);
    expect(res.next.parts).toEqual(["Previous prompt"]);
    expect(res.next.images).toEqual([]);
    expect(res.next.recall_stash).toEqual({
      parts: ["Work in progress ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
    });

    // ↓ past newest restores original full payload and clears recall_stash.
    const restored = finishPromptRecallPastNewest(res.next, res.createdStash);
    expect(restored.parts).toEqual(richDraft.parts);
    expect(restored.images).toEqual(richDraft.images);
    expect(restored.recall_stash).toBeNull();
  });

  it("creates NO stash when starting recall from an empty draft", () => {
    const empty: DraftPayload = {
      parts: ["   "],
      images: [],
      recall_stash: null,
      failed_prompt: null,
    };
    const res = beginPromptRecall(empty, "Old prompt");
    expect(res.accepted).toBe(true);
    expect(res.createdStash).toBe(false);
    expect(res.next.recall_stash).toBeNull();
    expect(res.next.parts).toEqual(["Old prompt"]);

    const restored = finishPromptRecallPastNewest(res.next, res.createdStash);
    expect(restored.parts).toEqual([]);
    expect(restored.images).toEqual([]);
    expect(restored.recall_stash).toBeNull();
  });

  it("blocks recall when recall_stash already exists and composer is nonempty", () => {
    const existing: DraftPayload = {
      parts: ["Edited recalled text"],
      images: [],
      recall_stash: {
        parts: ["Original stashed draft ", samplePaste],
        images: [{ media_type: "image/png", data_base64: "BBBB" }],
      },
      failed_prompt: null,
    };
    const res = beginPromptRecall(existing, "Older prompt");
    expect(res.accepted).toBe(false);
    expect(res.createdStash).toBe(false);
    expect(res.next).toEqual(existing);
  });

  it("promotes recall_stash on successful submit and preserves both payloads on failed submit", async () => {
    const writer = vi.fn(async () => {});
    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    const payload: DraftPayload = {
      parts: ["Recalled prompt edited"],
      images: [],
      recall_stash: {
        parts: ["Stashed original ", sampleRef],
        images: [{ media_type: "image/png", data_base64: "CCCC" }],
      },
      failed_prompt: null,
    };
    recordDraftEdit("local:s8", payload, undefined, { immediate: true });

    // Failed submit cancels submission without touching active draft or recall_stash.
    recordDraftSubmission("local:s8", "draft-fail");
    cancelDraftSubmission("local:s8", "draft-fail");
    const afterFail = getPromptDraft("local:s8");
    expect(afterFail?.parts).toEqual(["Recalled prompt edited"]);
    expect(afterFail?.recall_stash).toEqual(payload.recall_stash);

    // Successful submit promotes recall_stash into active draft and clears recall_stash.
    recordDraftSubmission("local:s8", "draft-ok");
    const reconciled = reconcileAcceptedDraft("local:s8", "draft-ok");
    expect(reconciled).toBe(true);
    const afterOk = getPromptDraft("local:s8");
    expect(afterOk?.parts).toEqual(["Stashed original ", sampleRef]);
    expect(afterOk?.images).toEqual([
      { media_type: "image/png", data_base64: "CCCC" },
    ]);
    expect(afterOk?.recall_stash).toBeNull();
  });

  it("Slice 5 (#9): ignores unmarked legacy model/facet/reasoningEffort on persisted drafts while preserving explicit* fields", async () => {
    const writer = vi.fn(async () => {});
    const store = emptyStoreSnapshot({
      prompt_drafts: {
        __draft_sessions__: [
          {
            id: "new:legacy-unmarked",
            hostId: "local",
            hostLabel: "local",
            projectPath: "/tmp/legacy",
            projectName: "legacy",
            title: "Legacy draft",
            model: "anthropic/claude-opus-4-6",
            facet: "plan",
            reasoningEffort: "high",
            explicitEffort: false,
          },
          {
            id: "new:explicit-marked",
            hostId: "local",
            hostLabel: "local",
            projectPath: "/tmp/explicit",
            projectName: "explicit",
            title: "Explicit draft",
            explicitModel: "openai/gpt-5.4",
            explicitEffort: "medium",
            explicitFacet: "review",
          },
        ],
      },
    });

    await Promise.all(hydrateDraftRegistry(store, writer));

    const sessions = getStoredDraftSessions();
    const legacy = sessions.find((d) => d.id === "new:legacy-unmarked");
    const explicit = sessions.find((d) => d.id === "new:explicit-marked");

    expect(legacy).toBeDefined();
    expect(legacy?.explicitModel).toBeUndefined();
    expect(legacy?.explicitEffort).toBeUndefined();
    expect(legacy?.explicitFacet).toBeUndefined();
    expect("model" in (legacy as Record<string, unknown>)).toBe(false);
    expect("facet" in (legacy as Record<string, unknown>)).toBe(false);
    expect("reasoningEffort" in (legacy as Record<string, unknown>)).toBe(false);

    expect(explicit).toBeDefined();
    expect(explicit?.explicitModel).toBe("openai/gpt-5.4");
    expect(explicit?.explicitEffort).toBe("medium");
    expect(explicit?.explicitFacet).toBe("review");
  });
});

describe("R50 durable draft retry, legacy conflict merging, and deferred legacy cleanup", () => {
  beforeEach(() => {
    resetDraftRegistryForTest();
    localStorage.clear();
  });

  it("Fix 5: invalidates a failed write immediately when a newer write is enqueued so retries never overwrite newer drafts", async () => {
    const written: string[] = [];
    let releaseNewer!: () => void;
    const newerGate = new Promise<void>((r) => {
      releaseNewer = r;
    });
    let failFirst = true;

    const writer = vi.fn(
      async (_ns: DraftNamespace, _key: string, value: unknown | null) => {
        const text = String((value as DraftPayload | null)?.parts?.[0] ?? "null");
        if (failFirst && text === "stale-v1") {
          failFirst = false;
          throw new Error("transient failure");
        }
        if (text === "newer-v2") {
          await newerGate;
        }
        written.push(text);
      },
    );

    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    recordDraftEdit("local:race", { parts: ["stale-v1"], images: [] }, undefined, {
      immediate: true,
    });
    await Promise.all(getPendingDraftWritePromises());
    expect(getSessionDraftWriteFailure("local:race")?.error).toBe(
      "transient failure",
    );

    recordDraftEdit("local:race", { parts: ["newer-v2"], images: [] }, undefined, {
      immediate: true,
    });

    expect(getSessionDraftWriteFailure("local:race")).toBeNull();
    expect(getAllDraftWriteFailures()).toEqual([]);

    await retrySessionDraftWrite("local:race");
    await retryAllFailedDraftWrites();

    releaseNewer();
    await Promise.all(getPendingDraftWritePromises());
    expect(written).toEqual(["newer-v2"]);
    expect(getPromptDraft("local:race")?.parts).toEqual(["newer-v2"]);
  });

  it("Fix 8: preserves legacy recall_stash and failed_prompt on conflict merge and retains conflicting legacy interview drafts", async () => {
    const written: Array<{ ns: DraftNamespace; key: string; value: unknown }> =
      [];
    const writer = vi.fn(
      async (ns: DraftNamespace, key: string, value: unknown | null) => {
        written.push({ ns, key, value });
      },
    );

    localStorage.setItem(
      "pt:draft:local:rich-conflict",
      JSON.stringify({
        parts: ["Same main text"],
        images: [],
        recall_stash: { parts: ["Legacy stashed draft"], images: [] },
        failed_prompt: {
          payload: { parts: ["Legacy failed prompt"], images: [] },
          error: "Legacy send error",
        },
      }),
    );

    const ivKeyLossless = interviewDraftStoreKey("local:iv-lossless", "req-1");
    localStorage.setItem(
      "pt:interview:local:iv-lossless:req-1",
      JSON.stringify({
        fingerprint: "fp-1",
        index: 0,
        answers: [
          { question_id: "q1", selected_option_ids: ["a"], free_text: null },
          { question_id: "q2", selected_option_ids: ["b"], free_text: "extra" },
        ],
        feedback: "Legacy feedback",
      }),
    );

    const ivKeyConflict = interviewDraftStoreKey("local:iv-conflict", "req-2");
    localStorage.setItem(
      "pt:interview:local:iv-conflict:req-2",
      JSON.stringify({
        fingerprint: "fp-2",
        index: 0,
        answers: [
          { question_id: "q1", selected_option_ids: ["legacy-opt"], free_text: null },
        ],
        feedback: "",
      }),
    );

    const store = emptyStoreSnapshot({
      prompt_drafts: {
        "local:rich-conflict": {
          parts: ["Same main text"],
          images: [],
          recall_stash: null,
          failed_prompt: null,
        },
      },
      interview_drafts: {
        [ivKeyLossless]: {
          fingerprint: "fp-1",
          index: 0,
          answers: [
            { question_id: "q1", selected_option_ids: ["a"], free_text: null },
            { question_id: "q2", selected_option_ids: [], free_text: null },
          ],
          feedback: "",
        },
        [ivKeyConflict]: {
          fingerprint: "fp-2",
          index: 0,
          answers: [
            { question_id: "q1", selected_option_ids: ["rust-opt"], free_text: null },
          ],
          feedback: "",
        },
      },
    });

    await Promise.all(hydrateDraftRegistry(store, writer));

    const mergedDraft = getPromptDraft("local:rich-conflict");
    expect(mergedDraft?.parts).toEqual(["Same main text"]);
    expect(mergedDraft?.recall_stash?.parts).toEqual(["Legacy stashed draft"]);
    expect(mergedDraft?.failed_prompt?.payload.parts).toEqual([
      "Legacy failed prompt",
    ]);
    expect(mergedDraft?.failed_prompt?.error).toBe("Legacy send error");
    expect(localStorage.getItem("pt:draft:local:rich-conflict")).toBeNull();

    expect(
      localStorage.getItem("pt:interview:local:iv-lossless:req-1"),
    ).toBeNull();
    const writtenLossless = written.find(
      (w) => w.ns === "interview_drafts" && w.key === ivKeyLossless,
    );
    expect(writtenLossless?.value).toMatchObject({
      feedback: "Legacy feedback",
      answers: [
        { question_id: "q1", selected_option_ids: ["a"], free_text: null },
        { question_id: "q2", selected_option_ids: ["b"], free_text: "extra" },
      ],
    });

    expect(
      localStorage.getItem("pt:interview:local:iv-conflict:req-2"),
    ).not.toBeNull();
  });

  it("Fix 9: deletes legacy localStorage key after an initial import failure when a later retry OR superseding save succeeds", async () => {
    let failImports = true;
    const writer = vi.fn(async () => {
      if (failImports) throw new Error("initial write failed");
    });

    localStorage.setItem(
      "pt:draft:local:retry-clean",
      JSON.stringify({ parts: ["Legacy retry text"], images: [] }),
    );
    localStorage.setItem(
      "pt:draft:local:supersede-clean",
      JSON.stringify({ parts: ["Legacy supersede text"], images: [] }),
    );

    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    expect(localStorage.getItem("pt:draft:local:retry-clean")).not.toBeNull();
    expect(
      localStorage.getItem("pt:draft:local:supersede-clean"),
    ).not.toBeNull();

    failImports = false;

    expect(await retrySessionDraftWrite("local:retry-clean")).toBe(true);
    expect(localStorage.getItem("pt:draft:local:retry-clean")).toBeNull();

    recordDraftEdit(
      "local:supersede-clean",
      { parts: ["Newer superseding draft"], images: [] },
      undefined,
      { immediate: true },
    );
    await Promise.all(getPendingDraftWritePromises());
    expect(localStorage.getItem("pt:draft:local:supersede-clean")).toBeNull();
  });

  it("R53 Fix 3: legacy cleanup tracks minWriteSeq so succeeding pt:draft write does not delete failing pt:references key", async () => {
    let writeCount = 0;
    const writer = vi.fn(async () => {
      writeCount += 1;
      // First write (pt:draft) succeeds; second write (pt:references) fails; third write (retry) succeeds.
      if (writeCount === 2) {
        throw new Error("references import write failed");
      }
    });

    localStorage.setItem(
      "pt:draft:local:seq-test",
      JSON.stringify({ parts: ["Draft text"], images: [] }),
    );
    localStorage.setItem(
      "pt:references:local:seq-test",
      JSON.stringify([sampleRef]),
    );

    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    // Write 1 succeeded -> pt:draft key deleted.
    expect(localStorage.getItem("pt:draft:local:seq-test")).toBeNull();
    // Write 2 failed -> pt:references key MUST remain intact!
    expect(localStorage.getItem("pt:references:local:seq-test")).not.toBeNull();
    expect(getSessionDraftWriteFailure("local:seq-test")?.error).toBe(
      "references import write failed",
    );

    // Retrying succeeds with seq 3 >= minWriteSeq 2 -> pt:references key is now deleted!
    expect(await retrySessionDraftWrite("local:seq-test")).toBe(true);
    expect(localStorage.getItem("pt:references:local:seq-test")).toBeNull();
  });

  it("R53 Fix 5: legacy draft-sessions and queued-payloads imports retain legacy keys when matching IDs have differing content", async () => {
    const writer = vi.fn(async () => {});

    // Legacy draft-sessions has one matching ID with differing projectPath/model AND one new non-conflicting draft.
    localStorage.setItem(
      "pt:draft-sessions",
      JSON.stringify([
        {
          id: "new:conflict-1",
          hostId: "local",
          hostLabel: "local",
          projectPath: "/legacy/path",
          projectName: "legacy",
          title: "Legacy draft",
          explicitModel: "legacy-model",
        },
        {
          id: "new:fresh-2",
          hostId: "local",
          hostLabel: "local",
          projectPath: "/fresh/path",
          projectName: "fresh",
          title: "Fresh draft",
        },
      ]),
    );

    // Legacy queued-payloads for local:q-conflict has matching itemId with differing payload AND one new itemId.
    localStorage.setItem(
      "pt:queued-payloads:local:q-conflict",
      JSON.stringify({
        q1: {
          payload: { parts: ["Legacy queued text"], images: [] },
          seen_in_queue: false,
          saved_at_ms: 100,
        },
        q2: {
          payload: { parts: ["New legacy queued item"], images: [] },
          seen_in_queue: false,
          saved_at_ms: 200,
        },
      }),
    );

    // Legacy queued-payloads for local:q-same has identical content -> should be deleted.
    localStorage.setItem(
      "pt:queued-payloads:local:q-same",
      JSON.stringify({
        q1: {
          payload: { parts: ["Identical queued text"], images: [] },
          seen_in_queue: true,
          saved_at_ms: 100,
        },
      }),
    );

    const store = emptyStoreSnapshot({
      prompt_drafts: {
        __draft_sessions__: [
          {
            id: "new:conflict-1",
            hostId: "local",
            hostLabel: "local",
            projectPath: "/rust/path",
            projectName: "rust",
            title: "Rust draft",
            explicitModel: "rust-model",
          },
        ],
        "__queued__:local:q-conflict": {
          q1: {
            payload: { parts: ["Rust queued text"], images: [] },
            seen_in_queue: false,
            saved_at_ms: 100,
          },
        },
        "__queued__:local:q-same": {
          q1: {
            payload: { parts: ["Identical queued text"], images: [] },
            seen_in_queue: true,
            saved_at_ms: 100,
          },
        },
      },
    });

    await Promise.all(hydrateDraftRegistry(store, writer));

    // Non-conflicting new items were imported, while conflicting legacy keys are retained intact!
    expect(getStoredDraftSessions().map((d) => d.id)).toEqual([
      "new:conflict-1",
      "new:fresh-2",
    ]);
    expect(localStorage.getItem("pt:draft-sessions")).not.toBeNull();

    expect(getQueuedItemPayload("local:q-conflict", "q1")?.parts).toEqual([
      "Rust queued text",
    ]);
    expect(getQueuedItemPayload("local:q-conflict", "q2")?.parts).toEqual([
      "New legacy queued item",
    ]);
    expect(
      localStorage.getItem("pt:queued-payloads:local:q-conflict"),
    ).not.toBeNull();

    // Identical legacy queued key was safely cleaned up.
    expect(
      localStorage.getItem("pt:queued-payloads:local:q-same"),
    ).toBeNull();
  });

  it("R53 Fix 2: reconcileLaunchedRecallStash with preserveDom synchronizes recall_stash and failed_prompt metadata", () => {
    let mountedStash: DraftPayload["recall_stash"] = null;
    let mountedFailed: DraftPayload["failed_prompt"] = null;
    let domReplaced = false;

    const unreg = registerMountedDraftEditor(
      "local:r53-2",
      () => {},
      (next, opts) => {
        // Mirrors Composer.tsx restoreMounted: recovery metadata updates even when preserveDom is true.
        mountedFailed = next.failed_prompt ?? null;
        mountedStash = next.recall_stash ?? null;
        if (!opts?.preserveDom) {
          domReplaced = true;
        }
      },
      () => ({
        parts: ["Edited during send"],
        images: [],
        recall_stash: mountedStash,
        failed_prompt: mountedFailed,
      }),
    );

    try {
      recordDraftEdit(
        "local:r53-2",
        { parts: ["Edited during send"], images: [] },
        undefined,
        { immediate: true },
      );

      reconcileLaunchedRecallStash(
        "local:r53-2",
        { parts: ["Recovered stash"], images: [] },
        true,
        undefined,
        {
          payload: { parts: ["Recovered failed"], images: [] },
          error: "Earlier failure",
        },
      );

      expect(domReplaced).toBe(false);
      expect(mountedStash).toEqual({ parts: ["Recovered stash"], images: [] });
      expect(mountedFailed).toEqual({
        payload: { parts: ["Recovered failed"], images: [] },
        error: "Earlier failure",
      });

      // Next edit reads synced recovery metadata and does NOT clobber recall_stash or failed_prompt.
      recordDraftEdit(
        "local:r53-2",
        {
          parts: ["Edited during send + more"],
          images: [],
          recall_stash: mountedStash,
          failed_prompt: mountedFailed,
        },
        undefined,
        { immediate: true },
      );

      const finalDraft = getPromptDraft("local:r53-2");
      expect(finalDraft?.recall_stash).toEqual({
        parts: ["Recovered stash"],
        images: [],
      });
      expect(finalDraft?.failed_prompt).toEqual({
        payload: { parts: ["Recovered failed"], images: [] },
        error: "Earlier failure",
      });
    } finally {
      unreg();
    }
  });

  it("R56 Fix 3: awaitDraftPersistence requires confirmedWriteSeq >= migrationWriteSeq even if a newer edit clears failure state", async () => {
    let rejectFirst: ((err: Error) => void) | undefined;
    let writeCount = 0;
    const writer = vi.fn(async () => {
      writeCount += 1;
      if (writeCount === 1) {
        await new Promise<void>((_, reject) => {
          rejectFirst = reject;
        });
      }
    });

    await Promise.all(hydrateDraftRegistry(emptyStoreSnapshot(), writer));

    recordDraftEdit(
      "local:r56-seq",
      { parts: ["Migration payload"], images: [] },
      undefined,
      { immediate: true },
    );
    const migrationSeq = getLatestDraftWriteSeq("prompt_drafts", "local:r56-seq");
    expect(migrationSeq).toBeGreaterThan(0);

    const waitPromise = awaitDraftPersistence("local:r56-seq", migrationSeq);

    // A newer debounced edit clears any failure map entry before write 1 rejects.
    recordDraftEdit("local:r56-seq", { parts: ["Debounced edit"], images: [] });
    rejectFirst!(new Error("disk full"));

    expect(await waitPromise).toBe(false);
    expect(getConfirmedDraftWriteSeq("prompt_drafts", "local:r56-seq")).toBe(0);

    // Once a subsequent write actually succeeds, confirmedWriteSeq advances >= migrationSeq.
    recordDraftEdit(
      "local:r56-seq",
      { parts: ["Confirmed edit"], images: [] },
      undefined,
      { immediate: true },
    );
    expect(await awaitDraftPersistence("local:r56-seq", migrationSeq)).toBe(true);
    expect(
      getConfirmedDraftWriteSeq("prompt_drafts", "local:r56-seq"),
    ).toBeGreaterThanOrEqual(migrationSeq);
  });

  it("R56 Fix 4: recordRejectedFirstPrompt merges distinct existing and preserved recall_stash and failed_prompt without dropping any", () => {
    const imgExistingStash = {
      media_type: "image/png",
      data_base64: "ZXhpc3Rpbmctc3Rhc2g=",
      name: "existing-stash.png",
    };
    const imgPreservedStash = {
      media_type: "image/png",
      data_base64: "cHJlc2VydmVkLXN0YXNo",
      name: "preserved-stash.png",
    };
    const imgExistingFailed = {
      media_type: "image/png",
      data_base64: "ZXhpc3RpbmctZmFpbGVk",
      name: "existing-failed.png",
    };
    const imgPreservedFailed = {
      media_type: "image/png",
      data_base64: "cHJlc2VydmVkLWZhaWxlZA==",
      name: "preserved-failed.png",
    };

    recordDraftEdit(
      "local:r56-merge",
      {
        parts: ["Active composer text"],
        images: [],
        recall_stash: {
          parts: ["Existing recall stash"],
          images: [imgExistingStash],
        },
        failed_prompt: {
          payload: {
            parts: ["Existing failed prompt"],
            images: [imgExistingFailed],
          },
          error: "Existing failure",
        },
      },
      undefined,
      { immediate: true },
    );

    recordRejectedFirstPrompt(
      "local:r56-merge",
      { parts: ["Rejected first prompt"], images: [] },
      "First prompt failed",
      undefined,
      { parts: ["Preserved source stash"], images: [imgPreservedStash] },
      {
        payload: {
          parts: ["Preserved source failed"],
          images: [imgPreservedFailed],
        },
        error: "Source failure",
      },
    );

    const merged = getPromptDraft("local:r56-merge");
    expect(merged).not.toBeNull();
    // Active composer text and existing recall_stash stay intact.
    expect(merged?.parts).toEqual(["Active composer text"]);
    expect(merged?.recall_stash).toEqual({
      parts: ["Existing recall stash"],
      images: [imgExistingStash],
    });
    // Rejected first prompt PLUS distinct preserved stash, existing failed, and preserved failed are all retained!
    const failedParts = merged?.failed_prompt?.payload.parts.join("") ?? "";
    expect(failedParts).toContain("Rejected first prompt");
    expect(failedParts).toContain("Preserved source stash");
    expect(failedParts).toContain("Existing failed prompt");
    expect(failedParts).toContain("Preserved source failed");
    expect(merged?.failed_prompt?.payload.images).toEqual([
      imgPreservedStash,
      imgExistingFailed,
      imgPreservedFailed,
    ]);
  });

  it("R56 Fix 5: mixed-conflict legacy draft-sessions and queued-payloads rewrite localStorage to retain only unresolved conflicts after confirmed persistence", async () => {
    let failWrites = true;
    const writer = vi.fn(async () => {
      if (failWrites) throw new Error("transient write failure");
    });

    localStorage.setItem(
      "pt:draft-sessions",
      JSON.stringify([
        {
          id: "new:conflict-1",
          hostId: "local",
          hostLabel: "local",
          projectPath: "/legacy/path",
          projectName: "legacy",
          title: "Legacy conflict",
          explicitModel: "legacy-model",
        },
        {
          id: "new:fresh-2",
          hostId: "local",
          hostLabel: "local",
          projectPath: "/fresh/path",
          projectName: "fresh",
          title: "Fresh draft",
        },
      ]),
    );

    localStorage.setItem(
      "pt:queued-payloads:local:q-mixed",
      JSON.stringify({
        q1: {
          payload: { parts: ["Legacy conflicting q1"], images: [] },
          seen_in_queue: false,
          saved_at_ms: 100,
        },
        q2: {
          payload: { parts: ["Fresh non-conflicting q2"], images: [] },
          seen_in_queue: false,
          saved_at_ms: 200,
        },
      }),
    );

    const store = emptyStoreSnapshot({
      prompt_drafts: {
        __draft_sessions__: [
          {
            id: "new:conflict-1",
            hostId: "local",
            hostLabel: "local",
            projectPath: "/rust/path",
            projectName: "rust",
            title: "Rust conflict",
            explicitModel: "rust-model",
          },
        ],
        "__queued__:local:q-mixed": {
          q1: {
            payload: { parts: ["Rust q1"], images: [] },
            seen_in_queue: false,
            saved_at_ms: 100,
          },
        },
      },
    });

    // Initial import write fails -> full original localStorage keys must remain untouched.
    await Promise.all(hydrateDraftRegistry(store, writer));
    expect(
      JSON.parse(localStorage.getItem("pt:draft-sessions") ?? "[]").map(
        (d: { id: string }) => d.id,
      ),
    ).toEqual(["new:conflict-1", "new:fresh-2"]);
    expect(
      Object.keys(
        JSON.parse(
          localStorage.getItem("pt:queued-payloads:local:q-mixed") ?? "{}",
        ),
      ),
    ).toEqual(["q1", "q2"]);

    // Once retry succeeds, localStorage is rewritten to retain ONLY unresolved conflicting entries.
    failWrites = false;
    await retryAllFailedDraftWrites();

    const remainingSessions = JSON.parse(
      localStorage.getItem("pt:draft-sessions") ?? "[]",
    );
    expect(remainingSessions).toHaveLength(1);
    expect(remainingSessions[0].id).toBe("new:conflict-1");

    const remainingQueued = JSON.parse(
      localStorage.getItem("pt:queued-payloads:local:q-mixed") ?? "{}",
    );
    expect(Object.keys(remainingQueued)).toEqual(["q1"]);
    expect(remainingQueued.q1.payload.parts).toEqual(["Legacy conflicting q1"]);

    // Simulate restart after user deleted new:fresh-2 and consumed q2 from Rust store:
    // neither already-imported entry resurrects!
    const restartWriter = vi.fn(async () => {});
    await Promise.all(hydrateDraftRegistry(store, restartWriter));
    expect(getStoredDraftSessions().map((d) => d.id)).toEqual([
      "new:conflict-1",
    ]);
    expect(getQueuedItemPayload("local:q-mixed", "q2")).toBeNull();
  });

  it("R59 Fix 3: reconcileLaunchedRecallStash never promotes conflicting recovery slots into an empty primary draft when preserveDom is true", () => {
    const writer = vi.fn(async () => {});
    const restoreBoth = vi.fn();
    const keyBoth = "local:r59-both-conflict";
    const unregisterBoth = registerMountedDraftEditor(
      keyBoth,
      () => {},
      restoreBoth,
    );
    try {
      // Simulate user edited and cleared primary editor during send, leaving both
      // recall_stash and failed_prompt populated while primary parts/images are empty.
      recordDraftEdit(
        keyBoth,
        {
          parts: [],
          images: [],
          recall_stash: { parts: ["Existing stash"], images: [] },
          failed_prompt: {
            payload: { parts: ["Existing failed"], images: [] },
            error: "Existing err",
          },
        },
        writer,
        { immediate: true },
      );

      reconcileLaunchedRecallStash(
        keyBoth,
        { parts: ["Launched stash"], images: [] },
        true,
        writer,
        {
          payload: { parts: ["Launched failed"], images: [] },
          error: "Launched err",
        },
      );

      const saved = getPromptDraft(keyBoth);
      expect(saved).not.toBeNull();
      // Primary draft MUST stay empty to match preserveDom: true!
      expect(saved!.parts).toEqual([]);
      expect(saved!.images).toEqual([]);
      expect(saved!.recall_stash).toEqual({
        parts: ["Existing stash"],
        images: [],
      });
      expect(saved!.failed_prompt?.payload.parts).toContain("Existing failed");
      expect(saved!.failed_prompt?.payload.parts).toContain("Launched stash");
      expect(saved!.failed_prompt?.payload.parts).toContain("Launched failed");
      expect(restoreBoth).toHaveBeenCalledWith(saved, { preserveDom: true });
    } finally {
      unregisterBoth();
    }

    const restoreFailed = vi.fn();
    const keyFailed = "local:r59-failed-conflict";
    const unregisterFailed = registerMountedDraftEditor(
      keyFailed,
      () => {},
      restoreFailed,
    );
    try {
      // Primary is empty, recall_stash is empty, and failed_prompt conflicts:
      // conflicting failed_prompt must land in recall_stash, NOT primary.
      recordDraftEdit(
        keyFailed,
        {
          parts: [],
          images: [],
          recall_stash: null,
          failed_prompt: {
            payload: { parts: ["Existing failed only"], images: [] },
            error: "Existing err",
          },
        },
        writer,
        { immediate: true },
      );

      reconcileLaunchedRecallStash(keyFailed, null, true, writer, {
        payload: { parts: ["Launched failed only"], images: [] },
        error: "Launched err",
      });

      const saved = getPromptDraft(keyFailed);
      expect(saved).not.toBeNull();
      expect(saved!.parts).toEqual([]);
      expect(saved!.images).toEqual([]);
      expect(saved!.recall_stash).toEqual({
        parts: ["Launched failed only"],
        images: [],
      });
      expect(saved!.failed_prompt?.payload.parts).toEqual([
        "Existing failed only",
      ]);
      expect(restoreFailed).toHaveBeenCalledWith(saved, { preserveDom: true });
    } finally {
      unregisterFailed();
    }
  });

  it("combineDraftPayloads joins multi-entry queued payloads with newlines and concatenates images", () => {
    const paste: PasteBlock = {
      kind: "paste",
      uid: "p-1",
      text: "line1\nline2",
      lines: 2,
    };
    const combined = combineDraftPayloads([
      {
        parts: ["First prompt", sampleRef],
        images: [{ media_type: "image/png", data_base64: "AAA" }],
      },
      {
        parts: [],
        images: [{ media_type: "image/jpeg", data_base64: "BBB" }],
      },
      {
        parts: [paste, "Third prompt"],
        images: [],
      },
    ]);

    expect(combined.parts).toEqual([
      "First prompt",
      sampleRef,
      "\n",
      paste,
      "Third prompt",
    ]);
    expect(combined.images).toEqual([
      { media_type: "image/png", data_base64: "AAA" },
      { media_type: "image/jpeg", data_base64: "BBB" },
    ]);

    // Single payload returns a clean clone without extra newlines.
    const single = combineDraftPayloads([
      { parts: ["Only one"], images: [] },
    ]);
    expect(single).toEqual({ parts: ["Only one"], images: [] });
  });

  it.each([false, true])(
    "keeps newer recall recovery when hydration finishes late (existing draft %s)",
    async (existing) => {
      const session = "local:late";
      const key = RECALL_RECOVERY_STORE_PREFIX + session;
      const first = { parts: ["A"], images: [] };
      const combined = combineDraftPayloads([first, { parts: ["B"], images: [] }]);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      let disk: unknown = first;
      let attempts = 0;
      const imports = hydrateDraftRegistry(
        {
          prompt_drafts: {
            [key]: first,
            ...(existing ? { [session]: { parts: ["original"], images: [] } } : {}),
          },
          interview_drafts: {},
          view_strips: {},
          workbench_tabs: {},
          preferences: { keymap_overrides: {}, ssh_hosts: [] },
        },
        async (_, k, value) => {
          if (k === key) disk = value;
          if (k === session) {
            if (++attempts > 1) throw Error("draft failed");
            await pending;
          }
        },
      );
      expect(attempts).toBe(1);
      await saveRecallRecoveryPayload(session, combined);
      recordDraftEdit(session, combined, undefined, { immediate: true });
      release();
      await Promise.all(imports);
      await Promise.all(getPendingDraftWritePromises());
      expect(getSessionDraftWriteFailure(session)?.error).toBe("draft failed");
      expect(getRecallRecoveryPayload(session)).toEqual(combined);
      expect(disk).toEqual(combined);
    },
  );

  it("persists and recovers incremental recall recovery payloads on reload without losing drafts or references", async () => {
    const writes: Array<{ ns: DraftNamespace; key: string; value: unknown }> =
      [];
    const writer = vi.fn(
      async (ns: DraftNamespace, key: string, value: unknown | null) => {
        writes.push({ ns, key, value });
      },
    );

    const recoveredPayload = {
      parts: ["Withdrawn prompt ", sampleRef],
      images: [{ media_type: "image/png", data_base64: "IMG1" }],
    };

    // 1. Saving and clearing recall recovery persists under RECALL_RECOVERY_STORE_PREFIX.
    await saveRecallRecoveryPayload("local:s1", recoveredPayload, async (k, v) =>
      writer("prompt_drafts", k, v),
    );
    expect(getRecallRecoveryPayload("local:s1")).toEqual(recoveredPayload);
    expect(writes.at(-1)).toEqual({
      ns: "prompt_drafts",
      key: `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
      value: recoveredPayload,
    });

    await clearRecallRecoveryPayload("local:s1", async (k, v) =>
      writer("prompt_drafts", k, v),
    );
    expect(getRecallRecoveryPayload("local:s1")).toBeNull();
    expect(writes.at(-1)).toEqual({
      ns: "prompt_drafts",
      key: `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
      value: null,
    });

    // 2. Reload mid-recall with no existing draft restores payload, syncs references,
    //    writes the draft, and only then clears the recovery key.
    writes.length = 0;
    const emptyDraftStore: ClientStoreSnapshot = {
      prompt_drafts: {
        [`${RECALL_RECOVERY_STORE_PREFIX}local:s1`]: recoveredPayload,
      },
      interview_drafts: {},
      view_strips: {},
      workbench_tabs: {},
      preferences: { keymap_overrides: {}, ssh_hosts: [] },
    };
    await Promise.all(hydrateDraftRegistry(emptyDraftStore, writer));
    expect(getPromptDraft("local:s1")).toEqual({
      ...recoveredPayload,
      recall_stash: null,
      failed_prompt: null,
    });
    expect(getSessionReferences("local:s1").map((r) => r.uid)).toEqual([
      sampleRef.uid,
    ]);
    expect(getRecallRecoveryPayload("local:s1")).toBeNull();
    expect(writes.map((w) => [w.key, w.value === null ? "clear" : "write"])).toEqual([
      ["local:s1", "write"],
      [`${RECALL_RECOVERY_STORE_PREFIX}local:s1`, "clear"],
    ]);

    // 3. Reload mid-recall with an existing draft (recovery key sorted before session key)
    //    preserves both the existing draft and the recovered withdrawn payload.
    writes.length = 0;
    const existingDraftStore: ClientStoreSnapshot = {
      prompt_drafts: {
        [`${RECALL_RECOVERY_STORE_PREFIX}local:s2`]: {
          parts: ["Withdrawn item"],
          images: [{ media_type: "image/png", data_base64: "IMG2" }],
        },
        "local:s2": {
          parts: ["Existing composer draft"],
          images: [],
        },
      },
      interview_drafts: {},
      view_strips: {},
      workbench_tabs: {},
      preferences: { keymap_overrides: {}, ssh_hosts: [] },
    };
    await Promise.all(hydrateDraftRegistry(existingDraftStore, writer));
    expect(getPromptDraft("local:s2")).toEqual({
      parts: ["Existing composer draft"],
      images: [],
      recall_stash: {
        parts: ["Withdrawn item"],
        images: [{ media_type: "image/png", data_base64: "IMG2" }],
      },
      failed_prompt: null,
    });
    expect(writes.map((w) => [w.key, w.value === null ? "clear" : "write"])).toEqual([
      ["local:s2", "write"],
      [`${RECALL_RECOVERY_STORE_PREFIX}local:s2`, "clear"],
    ]);

    // 4. If restoring the draft fails to persist, the recovery key is NOT cleared.
    writes.length = 0;
    const failingWriter = vi.fn(
      async (ns: DraftNamespace, key: string, value: unknown | null) => {
        writes.push({ ns, key, value });
        if (key === "local:s3") {
          throw new Error("disk full");
        }
      },
    );
    const failStore: ClientStoreSnapshot = {
      prompt_drafts: {
        [`${RECALL_RECOVERY_STORE_PREFIX}local:s3`]: {
          parts: ["Must not be lost"],
          images: [],
        },
      },
      interview_drafts: {},
      view_strips: {},
      workbench_tabs: {},
      preferences: { keymap_overrides: {}, ssh_hosts: [] },
    };
    await Promise.all(hydrateDraftRegistry(failStore, failingWriter));
    expect(getRecallRecoveryPayload("local:s3")).toEqual({
      parts: ["Must not be lost"],
      images: [],
    });
    expect(
      writes.some((w) => w.key === `${RECALL_RECOVERY_STORE_PREFIX}local:s3`),
    ).toBe(false);
  });

  it("protects recall-participating queued payloads from reactive pruning until unprotected", async () => {
    const writes: Array<{ key: string; value: unknown | null }> = [];
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      writes.push({ key, value });
    });

    const q1Payload = { parts: ["First queued ", sampleRef], images: [] };
    const q2Payload = {
      parts: ["Second queued"],
      images: [{ media_type: "image/png", data_base64: "IMG2" }],
    };

    saveQueuedItemPayload("local:s1", "q1", q1Payload, writeStore);
    saveQueuedItemPayload("local:s1", "q2", q2Payload, writeStore);
    saveQueuedItemPayload("local:s2", "q2", q2Payload, writeStore);

    // Mark all items as seen_in_queue.
    pruneQueuedItemPayloads("local:s1", ["q1", "q2"], writeStore);
    pruneQueuedItemPayloads("local:s2", ["q2"], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    writes.length = 0;

    // Protect q1 and q2 for local:s1 recall; q2 in local:s2 is NOT protected.
    protectRecallQueueItems("local:s1", ["q1", "q2"]);
    expect(Array.from(getRecallProtectedQueueIds("local:s1"))).toEqual([
      "q1",
      "q2",
    ]);

    // Simulate early QueueItemRemoved for q2 arriving before dequeue resolves.
    pruneQueuedItemPayloads("local:s1", ["q1"], writeStore);
    pruneQueuedItemPayloads("local:s2", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    // local:s1 q2 is preserved and no store write was emitted for local:s1.
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);
    expect(getQueuedItemPayload("local:s1", "q1")).toEqual(q1Payload);
    expect(
      writes.some((w) => w.key === "__queued__:local:s1"),
    ).toBe(false);

    // Unprotected local:s2 q2 WAS pruned.
    expect(getQueuedItemPayload("local:s2", "q2")).toBeNull();
    expect(
      writes.some((w) => w.key === "__queued__:local:s2" && w.value === null),
    ).toBe(true);

    // Explicit protectedQueueIds parameter also protects items independently.
    writes.length = 0;
    unprotectRecallQueueItems("local:s1", ["q2"]);
    pruneQueuedItemPayloads("local:s1", ["q1"], writeStore, ["q2"]);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);
    expect(writes).toEqual([]);

    // Once unprotected and not passed in protectedQueueIds, pruning removes q2.
    pruneQueuedItemPayloads("local:s1", ["q1"], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q2")).toBeNull();
    expect(getQueuedItemPayload("local:s1", "q1")).toEqual(q1Payload);
    expect(writes.some((w) => w.key === "__queued__:local:s1")).toBe(true);

    // resetDraftRegistryForTest clears protection state.
    resetDraftRegistryForTest();
    expect(getRecallProtectedQueueIds("local:s1").size).toBe(0);
  });

  it("serializes queue recall per session and isolates overlapping token-owned protections", async () => {
    const writeStore = vi.fn(async () => {});
    const q1Payload = { parts: ["First"], images: [] };
    const q2Payload = { parts: ["Second"], images: [] };

    saveQueuedItemPayload("local:s1", "q1", q1Payload, writeStore);
    saveQueuedItemPayload("local:s1", "q2", q2Payload, writeStore);
    pruneQueuedItemPayloads("local:s1", ["q1", "q2"], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    // Session-scoped recall lock prevents concurrent recalls on the same session
    // while allowing independent sessions to proceed.
    expect(isSessionRecallingQueue("local:s1")).toBe(false);
    const releaseS1 = acquireSessionQueueRecall("local:s1");
    expect(releaseS1).not.toBeNull();
    expect(isSessionRecallingQueue("local:s1")).toBe(true);
    expect(acquireSessionQueueRecall("local:s1")).toBeNull();

    const releaseS2 = acquireSessionQueueRecall("local:s2");
    expect(releaseS2).not.toBeNull();
    expect(isSessionRecallingQueue("local:s2")).toBe(true);
    releaseS2?.();
    expect(isSessionRecallingQueue("local:s2")).toBe(false);

    releaseS1?.();
    releaseS1?.(); // idempotent
    expect(isSessionRecallingQueue("local:s1")).toBe(false);
    const releaseAgain = acquireSessionQueueRecall("local:s1");
    expect(releaseAgain).not.toBeNull();
    releaseAgain?.();

    // Overlapping token-owned protections do not release each other's claims.
    const tokenA = protectRecallQueueItems("local:s1", ["q1", "q2"]);
    const tokenB = protectRecallQueueItems("local:s1", ["q2"]);

    unprotectRecallQueueItems("local:s1", ["q2"], tokenB);
    expect(getRecallProtectedQueueIds("local:s1").has("q2")).toBe(true);

    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);
    expect(getQueuedItemPayload("local:s1", "q1")).toEqual(q1Payload);

    // Once tokenA releases q2, q2 is pruned while q1 remains protected until released.
    unprotectRecallQueueItems("local:s1", ["q2"], tokenA);
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q2")).toBeNull();
    expect(getQueuedItemPayload("local:s1", "q1")).toEqual(q1Payload);

    unprotectRecallQueueItems("local:s1", undefined, tokenA);
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q1")).toBeNull();
    expect(getRecallProtectedQueueIds("local:s1").size).toBe(0);
  });

  it("retains ambiguous recall protection until snapshot reconciliation or explicit removal", async () => {
    const writeStore = vi.fn(async () => {});
    const q1Payload = { parts: ["First"], images: [] };
    const q2Payload = { parts: ["Second"], images: [] };

    saveQueuedItemPayload("local:s1", "q1", q1Payload, writeStore);
    saveQueuedItemPayload("local:s1", "q2", q2Payload, writeStore);
    pruneQueuedItemPayloads("local:s1", ["q1", "q2"], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    const ambToken = protectRecallQueueItems("local:s1", ["q1", "q2"]);
    markRecallProtectionAmbiguous("local:s1", ambToken);

    // Early removal / empty queue update must NOT prune ambiguously protected items.
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q1")).toEqual(q1Payload);
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);

    // Snapshot reconciliation confirming q1 is still queued releases q1's ambiguous
    // protection while leaving absent q2 protected.
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"], {
      snapshotStartTick: getRecallAmbiguityTick(),
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(false);
    expect(getRecallProtectedQueueIds("local:s1").has("q2")).toBe(true);

    // Subsequent removal of q1 (e.g. normal completion) now prunes q1, while q2 stays protected.
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "q1")).toBeNull();
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);

    // Explicit removal of q2 (e.g. subsequent recall/cancel) clears its ambiguous protection.
    removeQueuedItemPayload("local:s1", "q2", writeStore);
    expect(getQueuedItemPayload("local:s1", "q2")).toBeNull();
    expect(getRecallProtectedQueueIds("local:s1").size).toBe(0);
  });

  it("releases failed-persistence recall protection and deletes cached queued payload on retry", async () => {
    let failDraft = true;
    let failRecovery = true;
    const writes: Array<{ key: string; value: unknown | null }> = [];
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      writes.push({ key, value });
      if ((key === "local:s1" || key === "local:s2") && failDraft) {
        throw new Error("draft disk full");
      }
      if (
        (key === `${RECALL_RECOVERY_STORE_PREFIX}local:s1` ||
          key === `${RECALL_RECOVERY_STORE_PREFIX}local:s2`) &&
        failRecovery
      ) {
        throw new Error("recovery disk full");
      }
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const q2Payload = {
      parts: ["Withdrawn Q2"],
      images: [{ media_type: "image/png", data_base64: "IMG2" }],
    };
    saveQueuedItemPayload("local:s1", "q2", q2Payload, writeStore);
    pruneQueuedItemPayloads("local:s1", ["q2"], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    const token = protectRecallQueueItems("local:s1", ["q2"]);
    const recPromise = saveRecallRecoveryPayload("local:s1", q2Payload, writeStore);
    const recoveryWriteOpId = getLatestDraftWriteOpId(
      "prompt_drafts",
      `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
    );
    await expect(recPromise).rejects.toThrow("recovery disk full");

    recordDraftEdit(
      "local:s1",
      { ...q2Payload, recall_stash: null, failed_prompt: null },
      writeStore,
      { immediate: true },
    );
    const minDraftWriteSeq = getLatestDraftWriteSeq("prompt_drafts", "local:s1");
    expect(await awaitDraftPersistence("local:s1", minDraftWriteSeq)).toBe(false);

    registerPendingRecallCleanup("local:s1", ["q2"], {
      ownerToken: token,
      minDraftWriteSeq,
      recoveryWriteOpId,
      writeStore,
    });

    // While both writes remain failed, q2 stays protected and is not pruned.
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getRecallProtectedQueueIds("local:s1").has("q2")).toBe(true);
    expect(getQueuedItemPayload("local:s1", "q2")).toEqual(q2Payload);

    // Retry draft write once storage recovers: protection is released, __queued__ is
    // cleaned up, and stale recovery entry is cleared.
    failDraft = false;
    failRecovery = false;
    expect(await retrySessionDraftWrite("local:s1", writeStore)).toBe(true);
    await Promise.all(getPendingDraftWritePromises());

    expect(getRecallProtectedQueueIds("local:s1").size).toBe(0);
    expect(getQueuedItemPayload("local:s1", "q2")).toBeNull();
    expect(getRecallRecoveryPayload("local:s1")).toBeNull();
    expect(
      writes.some((w) => w.key === "__queued__:local:s1" && w.value === null),
    ).toBe(true);

    // Case 2: Recovery write succeeds on retryAllFailedDraftWrites while draft write
    // still fails — protection is released and __queued__ is cleaned up, while recovery
    // payload stays intact until draft persists; once draft later persists, recovery is cleared.
    failDraft = true;
    failRecovery = true;
    saveQueuedItemPayload("local:s2", "q3", q2Payload, writeStore);
    pruneQueuedItemPayloads("local:s2", ["q3"], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    const token2 = protectRecallQueueItems("local:s2", ["q3"]);
    const rec2 = saveRecallRecoveryPayload("local:s2", q2Payload, writeStore);
    const recOpId2 = getLatestDraftWriteOpId(
      "prompt_drafts",
      `${RECALL_RECOVERY_STORE_PREFIX}local:s2`,
    );
    await expect(rec2).rejects.toThrow("recovery disk full");

    recordDraftEdit(
      "local:s2",
      { ...q2Payload, recall_stash: null, failed_prompt: null },
      writeStore,
      { immediate: true },
    );
    const minDraft2 = getLatestDraftWriteSeq("prompt_drafts", "local:s2");
    expect(await awaitDraftPersistence("local:s2", minDraft2)).toBe(false);

    registerPendingRecallCleanup("local:s2", ["q3"], {
      ownerToken: token2,
      minDraftWriteSeq: minDraft2,
      recoveryWriteOpId: recOpId2,
      writeStore,
    });

    // Only recovery succeeds (draft stays failing for local:s2 via custom writer).
    failRecovery = false;
    setCanonicalDraftWriter(async (_ns, key, value) => {
      if (key === "local:s2") throw new Error("draft still full");
      await writeStore(key, value);
    });
    await retryAllFailedDraftWrites();
    await Promise.all(getPendingDraftWritePromises());

    expect(getRecallProtectedQueueIds("local:s2").size).toBe(0);
    expect(getQueuedItemPayload("local:s2", "q3")).toBeNull();
    expect(getRecallRecoveryPayload("local:s2")).toEqual(q2Payload);

    // Later, when draft persistence recovers and retries, the recovery record MUST be cleared.
    failDraft = false;
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));
    expect(await retrySessionDraftWrite("local:s2", writeStore)).toBe(true);
    await Promise.all(getPendingDraftWritePromises());

    expect(getRecallRecoveryPayload("local:s2")).toBeNull();
    expect(
      writes.some(
        (w) =>
          w.key === `${RECALL_RECOVERY_STORE_PREFIX}local:s2` &&
          w.value === null,
      ),
    ).toBe(true);
  });

  it("does not let a later recall's recovery write discard an earlier recall's pending cached payload", async () => {
    let failDraft = true;
    let failRecovery = true;
    const disk = new Map<string, unknown>();
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      if (key === "local:s1" && failDraft) {
        throw new Error("draft disk full");
      }
      if (key === `${RECALL_RECOVERY_STORE_PREFIX}local:s1` && failRecovery) {
        throw new Error("recovery disk full");
      }
      if (value === null) disk.delete(key);
      else disk.set(key, value);
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const payloadA = { parts: ["Recall A"], images: [] };
    const payloadB = { parts: ["Recall B"], images: [] };

    saveQueuedItemPayload("local:s1", "qA", payloadA, writeStore);
    saveQueuedItemPayload("local:s1", "qB", payloadB, writeStore);
    pruneQueuedItemPayloads("local:s1", ["qA", "qB"], writeStore);
    await Promise.all(getPendingDraftWritePromises());

    // Recall A fails both recovery and draft writes.
    const tokenA = protectRecallQueueItems("local:s1", ["qA"]);
    const recA = saveRecallRecoveryPayload("local:s1", payloadA, writeStore);
    const recOpIdA = getLatestDraftWriteOpId(
      "prompt_drafts",
      `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
    );
    await expect(recA).rejects.toThrow("recovery disk full");

    recordDraftEdit(
      "local:s1",
      { ...payloadA, recall_stash: null, failed_prompt: null },
      writeStore,
      { immediate: true },
    );
    const minDraftA = getLatestDraftWriteSeq("prompt_drafts", "local:s1");
    expect(await awaitDraftPersistence("local:s1", minDraftA)).toBe(false);

    registerPendingRecallCleanup("local:s1", ["qA"], {
      ownerToken: tokenA,
      minDraftWriteSeq: minDraftA,
      recoveryWriteOpId: recOpIdA,
      writeStore,
    });

    // Recall B now persists its own recovery payload (which does NOT contain A).
    failRecovery = false;
    const recB = saveRecallRecoveryPayload("local:s1", payloadB, writeStore);
    const recOpIdB = getLatestDraftWriteOpId(
      "prompt_drafts",
      `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
    );
    expect(recOpIdB).not.toBe(recOpIdA);
    await recB;
    await Promise.all(getPendingDraftWritePromises());

    // Recall A's cached payload MUST remain protected and intact on disk!
    expect(getRecallProtectedQueueIds("local:s1").has("qA")).toBe(true);
    expect(getQueuedItemPayload("local:s1", "qA")).toEqual(payloadA);
    pruneQueuedItemPayloads("local:s1", [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(getQueuedItemPayload("local:s1", "qA")).toEqual(payloadA);

    // Once the draft (containing A) eventually persists, qA is cleaned up,
    // while Recall B's newer recovery record is NOT wiped by Recall A's cleanup.
    failDraft = false;
    expect(await retrySessionDraftWrite("local:s1", writeStore)).toBe(true);
    await Promise.all(getPendingDraftWritePromises());

    expect(getRecallProtectedQueueIds("local:s1").has("qA")).toBe(false);
    expect(getQueuedItemPayload("local:s1", "qA")).toBeNull();
    expect(getRecallRecoveryPayload("local:s1")).toEqual(payloadB);
  });

  it("clears recovery record when draft persists after recovery-first immediate success", async () => {
    let failDraft = true;
    const disk: Record<string, unknown> = {};
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      if (key === "local:s1" && failDraft) {
        throw new Error("draft disk full");
      }
      if (value === null) delete disk[key];
      else disk[key] = value;
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const payload = { parts: ["Withdrawn once"], images: [] };
    await saveRecallRecoveryPayload("local:s1", payload, writeStore);
    const recOpId = getLatestDraftWriteOpId(
      "prompt_drafts",
      `${RECALL_RECOVERY_STORE_PREFIX}local:s1`,
    );

    recordDraftEdit(
      "local:s1",
      { ...payload, recall_stash: null, failed_prompt: null },
      writeStore,
      { immediate: true },
    );
    const minDraftSeq = getLatestDraftWriteSeq("prompt_drafts", "local:s1");
    expect(await awaitDraftPersistence("local:s1", minDraftSeq)).toBe(false);

    // Recovery already succeeded so queueItemIds is empty, but draft failed.
    registerPendingRecallCleanup("local:s1", [], {
      minDraftWriteSeq: minDraftSeq,
      recoveryWriteOpId: recOpId,
      writeStore,
    });
    expect(disk[`${RECALL_RECOVERY_STORE_PREFIX}local:s1`]).toEqual(payload);

    // Later draft retry succeeds -> recovery record is cleared on disk.
    failDraft = false;
    expect(await retrySessionDraftWrite("local:s1", writeStore)).toBe(true);
    await Promise.all(getPendingDraftWritePromises());
    expect(getRecallRecoveryPayload("local:s1")).toBeNull();
    expect(disk[`${RECALL_RECOVERY_STORE_PREFIX}local:s1`]).toBeUndefined();

    // User sends draft (clearing it) and app restarts -> old prompt must NOT resurrect.
    delete disk["local:s1"];
    resetDraftRegistryForTest();
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));
    await Promise.all(
      hydrateDraftRegistry(
        {
          prompt_drafts: { ...disk },
          interview_drafts: {},
          view_strips: {},
          preferences: { keymap_overrides: {}, ssh_hosts: [] },
        },
        async (_ns, key, value) => writeStore(key, value),
      ),
    );
    expect(getPromptDraft("local:s1")).toBeNull();
  });

  it("reconcileAmbiguousRecallQueueItems ignores stale snapshots from before ambiguity or older revisions", () => {
    const preAmbiguousTick = getRecallAmbiguityTick();
    const ambToken = protectRecallQueueItems("local:s1", ["q1"]);
    markRecallProtectionAmbiguous("local:s1", ambToken, { queueRevision: 5 });
    const postAmbiguousTick = getRecallAmbiguityTick();

    // In-flight snapshot started before claim became ambiguous at rev 5 must NOT release q1.
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"], {
      snapshotStartTick: preAmbiguousTick,
      queueRevision: 5,
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(true);

    // Direct unsolicited snapshot with older queueRevision (4 < 5) must NOT release q1.
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"], {
      queueRevision: 4,
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(true);

    // Unsolicited snapshot (no snapshotStartTick) at the SAME revision (5 === 5)
    // or missing revision has no freshness evidence and must NOT release q1.
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"], {
      queueRevision: 5,
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(true);
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"]);
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(true);

    // Fresh snapshot started at/after ambiguity with rev >= 5 releases q1.
    reconcileAmbiguousRecallQueueItems("local:s1", ["q1"], {
      snapshotStartTick: postAmbiguousTick,
      queueRevision: 5,
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q1")).toBe(false);

    // Unsolicited snapshot with strictly advancing queueRevision (6 > 5) DOES release q2.
    const ambToken2 = protectRecallQueueItems("local:s1", ["q2"]);
    markRecallProtectionAmbiguous("local:s1", ambToken2, { queueRevision: 5 });
    reconcileAmbiguousRecallQueueItems("local:s1", ["q2"], {
      queueRevision: 6,
    });
    expect(getRecallProtectedQueueIds("local:s1").has("q2")).toBe(false);
  });

  it("combining prior unpersisted recovery payload with a second recall preserves both across restart", async () => {
    const disk: Record<string, unknown> = {};
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      if (key === "local:s1") {
        throw new Error("draft disk full");
      }
      if (value === null) delete disk[key];
      else disk[key] = value;
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const refA = { ...sampleRef, id: "ref-a", path: "src/a.ts" };
    const refB = { ...sampleRef, id: "ref-b", path: "src/b.ts" };
    const payloadA = {
      parts: ["Recall A ", refA],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
    };
    const payloadB = {
      parts: ["Recall B ", refB],
      images: [{ media_type: "image/png", data_base64: "BBBB" }],
    };

    // Recall A persists recovery payload while draft persistence fails.
    await saveRecallRecoveryPayload("local:s1", payloadA, writeStore);

    // Recall B includes the outstanding recovery payload before persisting.
    const prior = getRecallRecoveryPayload("local:s1");
    expect(prior).toEqual(payloadA);
    const combined = combineDraftPayloads([prior!, payloadB]);
    await saveRecallRecoveryPayload("local:s1", combined, writeStore);
    await Promise.all(getPendingDraftWritePromises());

    // Simulate app restart with broken draft persistence (no local:s1 on disk).
    expect(disk["local:s1"]).toBeUndefined();
    resetDraftRegistryForTest();
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));
    await Promise.all(
      hydrateDraftRegistry(
        {
          prompt_drafts: { ...disk },
          interview_drafts: {},
          view_strips: {},
          preferences: { keymap_overrides: {}, ssh_hosts: [] },
        },
        async (_ns, key, value) => writeStore(key, value),
      ),
    );

    const recovered = getPromptDraft("local:s1");
    expect(recovered).not.toBeNull();
    expect(recovered!.parts).toEqual([
      "Recall A ",
      refA,
      "\n",
      "Recall B ",
      refB,
    ]);
    expect(recovered!.images).toEqual([
      { media_type: "image/png", data_base64: "AAAA" },
      { media_type: "image/png", data_base64: "BBBB" },
    ]);
  });

  it("buildPointCommentDraftKey distinguishes unrelated selections in the same origin, terminal, or diff line", () => {
    const t1 = buildPointCommentDraftKey("local:s1", {
      source: "transcript",
      pane: "chat",
      anchor: "Assistant",
      title: "Assistant",
      text: "first selected phrase",
      turn: "t-1",
      subpath: [0, 1],
      note: "",
    });
    const t2 = buildPointCommentDraftKey("local:s1", {
      source: "transcript",
      pane: "chat",
      anchor: "Assistant",
      title: "Assistant",
      text: "second selected phrase",
      turn: "t-1",
      subpath: [0, 1],
      note: "",
    });
    const t3 = buildPointCommentDraftKey("local:s1", {
      source: "transcript",
      pane: "chat",
      anchor: "Assistant",
      title: "Assistant",
      text: "first selected phrase",
      turn: "t-2",
      subpath: [0, 1],
      note: "",
    });
    const t4 = buildPointCommentDraftKey("local:s1", {
      source: "transcript",
      pane: "chat",
      anchor: "Assistant",
      title: "Assistant",
      text: "first selected phrase",
      turn: "t-1",
      subpath: [0, 2],
      note: "",
    });
    const t1Again = buildPointCommentDraftKey("local:s1", {
      source: "transcript",
      pane: "chat",
      anchor: "Assistant",
      title: "Assistant",
      text: "first selected phrase",
      turn: "t-1",
      subpath: [0, 1],
      note: "",
    });

    expect(t1).toBe(t1Again);
    expect(new Set([t1, t2, t3, t4]).size).toBe(4);
    expect(extractCommentDraftSessionKey(t1)).toBe("local:s1");

    const term1 = buildPointCommentDraftKey("local:s1", {
      source: "terminal",
      pane: "terminal",
      anchor: "/repo",
      title: "Terminal · zsh",
      text: "error line A",
      terminal: {
        sessionKey: "local:s1",
        terminalId: "term-1",
        cwd: "/repo",
        label: "zsh",
      },
      note: "",
    });
    const term2 = buildPointCommentDraftKey("local:s1", {
      source: "terminal",
      pane: "terminal",
      anchor: "/repo",
      title: "Terminal · zsh",
      text: "error line B",
      terminal: {
        sessionKey: "local:s1",
        terminalId: "term-1",
        cwd: "/repo",
        label: "zsh",
      },
      note: "",
    });
    const term3 = buildPointCommentDraftKey("local:s1", {
      source: "terminal",
      pane: "terminal",
      anchor: "/repo",
      title: "Terminal · zsh",
      text: "error line A",
      terminal: {
        sessionKey: "local:s1",
        terminalId: "term-2",
        cwd: "/repo",
        label: "zsh",
      },
      note: "",
    });
    expect(new Set([term1, term2, term3]).size).toBe(3);
  });

  it("cleans up tray comment drafts and cancels pending writes when references are removed outside the tray", async () => {
    vi.useFakeTimers();
    try {
      const writes: Array<{ ns: DraftNamespace; key: string; value: unknown }> = [];
      setCanonicalDraftWriter(async (ns, key, value) => {
        writes.push({ ns, key, value });
      });

      const sessionKey = "local:s-tray";
      const refA = addReference(sessionKey, {
        uid: "uid-a",
        source: "transcript",
        title: "Assistant",
        text: "alpha",
        pane: "chat",
        note: "orig a",
      });
      const refB = addReference(sessionKey, {
        uid: "uid-b",
        source: "transcript",
        title: "Assistant",
        text: "beta",
        pane: "chat",
        note: "orig b",
      });

      const keyA = trayCommentDraftKey(sessionKey, refA.uid);
      const keyB = trayCommentDraftKey(sessionKey, refB.uid);

      // 1. Debounced tray draft for refA: removing refA via removeReference cancels pending write and clears draft.
      recordCommentDraftEdit(keyA, "unsaved tray edit A");
      expect(getCommentDraft(keyA)).toBe("unsaved tray edit A");
      expect(hasPendingDraftWrites()).toBe(true);

      removeReference(sessionKey, refA.uid);
      expect(getCommentDraft(keyA)).toBe("");
      await vi.advanceTimersByTimeAsync(250);
      await Promise.all(getPendingDraftWritePromises());
      // Only a null delete write should have been sent for keyA, never the stale text!
      expect(
        writes.filter((w) => w.ns === "comment_drafts" && w.key === keyA),
      ).toEqual([{ ns: "comment_drafts", key: keyA, value: null }]);

      // 2. Persisted tray draft for refB: clearing session references (or deletePromptDraft) deletes keyB.
      recordCommentDraftEdit(keyB, "persisted tray edit B", { immediate: true });
      await Promise.all(getPendingDraftWritePromises());
      expect(getCommentDraft(keyB)).toBe("persisted tray edit B");

      clearSessionReferences(sessionKey);
      await Promise.all(getPendingDraftWritePromises());
      expect(getCommentDraft(keyB)).toBe("");
      expect(
        writes.filter((w) => w.ns === "comment_drafts" && w.key === keyB).at(-1),
      ).toEqual({ ns: "comment_drafts", key: keyB, value: null });

      // 3. deletePromptDraft also clears tray drafts for that session.
      const refC = addReference(sessionKey, {
        uid: "uid-c",
        source: "transcript",
        title: "Assistant",
        text: "gamma",
        pane: "chat",
        note: "orig c",
      });
      const keyC = trayCommentDraftKey(sessionKey, refC.uid);
      recordCommentDraftEdit(keyC, "edit C", { immediate: true });
      await Promise.all(getPendingDraftWritePromises());
      deletePromptDraft(sessionKey);
      await Promise.all(getPendingDraftWritePromises());
      expect(getCommentDraft(keyC)).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the comment copy or a newer save before deleting the source", async () => {
    const source = trayCommentDraftKey("new:source", "ref");
    const target = trayCommentDraftKey("local:real", "ref");
    let release!: () => void;
    const older = new Promise<void>((resolve) => (release = resolve));
    let attempts = 0;
    const deletes: string[] = [];
    setCanonicalDraftWriter(async (_, key, value) => {
      if (value === null) deletes.push(key);
      if (key !== target) return;
      attempts++;
      if (attempts === 1) await older;
      if (attempts === 2) throw Error("copy failed");
    });
    recordCommentDraftEdit(target, "earlier", { immediate: true });
    recordCommentDraftEdit(source, "unsent");
    const copied = migrateSessionCommentDrafts("new:source", "local:real");
    expect(getCommentDraft(target)).toBe("unsent");
    expect(flushPendingDraftWrites()).toBe(0);
    release();
    await Promise.all(getPendingDraftWritePromises());
    expect(attempts).toBe(2);
    expect(deletes).toEqual([]);
    expect(getCommentDraft(source)).toBe("unsent");

    recordCommentDraftEdit(target, "updated", { immediate: true });
    await copied;
    await Promise.all(getPendingDraftWritePromises());
    expect(deletes).toEqual([source]);
    expect(getCommentDraft(source)).toBe("");
    expect(getCommentDraft(target)).toBe("updated");
  });

  it("keeps a failed tray deletion retryable across repeated reference removal", async () => {
    const session = "local:tray";
    const key = trayCommentDraftKey(session, "ref");
    let fail = true;
    let disk: unknown;
    setCanonicalDraftWriter(async (_, k, value) => {
      if (k !== key) return;
      if (value === null && fail) throw Error("delete failed");
      disk = value;
    });
    recordCommentDraftEdit(key, "unsent", { immediate: true });
    await Promise.all(getPendingDraftWritePromises());
    removeReference(session, "ref");
    await Promise.all(getPendingDraftWritePromises());
    expect(getCommentDraft(key)).toBe("");
    expect(hasDraftWriteFailures()).toBe(true);

    removeReference(session, "ref");
    expect(getAllDraftWriteFailures()).toMatchObject([{ key, value: null }]);
    expect(disk).toEqual({ text: "unsent" });
    fail = false;
    await retryAllFailedDraftWrites();
    expect(hasDraftWriteFailures()).toBe(false);
    expect(disk).toBeNull();
  });

  it("tracks session comment drafts, notifies session listeners, and reports pending/failed draft writes", async () => {
    let shouldFail = false;
    setCanonicalDraftWriter(async () => {
      if (shouldFail) throw new Error("write boom");
    });

    const notified: string[] = [];
    const unsub = onCommentDraftSessionChange((s) => notified.push(s));

    const draftId = "new:comment-draft-1";
    const diffKey = `diff:${JSON.stringify([draftId, "", "a.ts", "@", "new", 1, 1])}`;
    expect(hasSessionCommentDrafts(draftId)).toBe(false);

    recordCommentDraftEdit(diffKey, "comment in untitled draft");
    expect(hasSessionCommentDrafts(draftId)).toBe(true);
    expect(notified).toEqual([draftId]);
    expect(hasPendingDraftWrites()).toBe(true);

    flushPendingDraftWrites();
    await Promise.all(getPendingDraftWritePromises());
    expect(hasPendingDraftWrites()).toBe(false);
    expect(hasDraftWriteFailures()).toBe(false);

    shouldFail = true;
    recordCommentDraftEdit(diffKey, "failing comment", { immediate: true });
    await Promise.all(getPendingDraftWritePromises());
    expect(hasDraftWriteFailures()).toBe(true);

    unsub();
  });

  it("R75 #1: migrateSessionCommentDrafts preserves durable destination reference and waits for both writes before clearing source tray draft", async () => {
    const source = "new:tray-ref-src";
    const destination = "local:tray-ref-dst";
    const uid = "ref-tray-1";
    const srcKey = trayCommentDraftKey(source, uid);
    const dstKey = trayCommentDraftKey(destination, uid);

    let failDestPrompt = true;
    const store: Record<string, Record<string, unknown>> = {
      prompt_drafts: {},
      comment_drafts: {},
    };
    setCanonicalDraftWriter(async (ns, key, value) => {
      if (ns === "prompt_drafts" && key === destination && failDestPrompt) {
        throw Error("prompt draft write failed");
      }
      const bucket = (store[ns] ??= {});
      if (value === null) delete bucket[key];
      else bucket[key] = value;
    });

    addReference(source, {
      uid,
      source: "file",
      title: "src/app.ts",
      text: "const x = 1;",
      note: "",
      pane: "file:src/app.ts",
    });
    recordCommentDraftEdit(srcKey, "fix this line", { immediate: true });
    await Promise.all(getPendingDraftWritePromises());

    let settled = false;
    const migrated = migrateSessionCommentDrafts(source, destination).then(() => {
      settled = true;
    });
    await Promise.all(getPendingDraftWritePromises());

    // Reference is in destination's store, but prompt_drafts write failed so source tray draft must remain.
    expect(getSessionReferences(destination).map((r) => r.uid)).toEqual([uid]);
    expect(getSessionReferences(destination)[0]?.sessionKey).toBe(destination);
    expect(getCommentDraft(dstKey)).toBe("fix this line");
    expect(getCommentDraft(srcKey)).toBe("fix this line");
    expect(settled).toBe(false);

    // Once destination prompt_drafts retry succeeds, migration completes and clears source tray draft.
    failDestPrompt = false;
    await retryAllFailedDraftWrites();
    await migrated;
    await Promise.all(getPendingDraftWritePromises());

    expect(settled).toBe(true);
    expect(getCommentDraft(srcKey)).toBe("");
    expect(getCommentDraft(dstKey)).toBe("fix this line");
    expect(store.comment_drafts[dstKey]).toEqual({ text: "fix this line" });
    expect(store.prompt_drafts[destination]).toBeTruthy();
    const persistedParts = (store.prompt_drafts[destination] as DraftPayload).parts;
    expect(
      persistedParts.some(
        (p) => typeof p !== "string" && "uid" in p && p.uid === uid,
      ),
    ).toBe(true);
  });

  it("R77 #10: authoritative reconciliation clears the durable withdrawal journal so restart hydration does not resurrect stale drafts", async () => {
    const session = "local:r77-reconcile";
    const disk: Record<string, unknown> = {};
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      if (value === null) delete disk[key];
      else disk[key] = value;
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const rich = { parts: ["queued prompt body"], images: [] };
    saveQueuedItemPayload(session, "q1", rich, writeStore);
    const txId = await prepareQueueWithdrawal(
      session,
      "q1",
      [{ id: "q1", preview: "queued prompt body" }],
      writeStore,
    );
    const journalKey = `__queue_withdrawal__:${JSON.stringify([session, "q1"])}`;
    expect(disk[journalKey]).toMatchObject({
      transaction_id: txId,
      session,
      target: "q1",
    });

    const preTick = getRecallAmbiguityTick();
    const ambToken = protectRecallQueueItems(session, ["q1"]);
    markRecallProtectionAmbiguous(session, ambToken, {
      queueRevision: 5,
      withdrawalTransactions: { q1: txId },
      writeStore,
    });
    const postTick = getRecallAmbiguityTick();

    // Stale snapshot must keep both protection and durable withdrawal journal.
    reconcileAmbiguousRecallQueueItems(session, ["q1"], {
      snapshotStartTick: preTick,
      queueRevision: 5,
    });
    await Promise.all(getPendingDraftWritePromises());
    expect(getRecallProtectedQueueIds(session).has("q1")).toBe(true);
    expect(disk[journalKey]).toBeDefined();

    // Fresh authoritative snapshot confirming q1 remained queued clears both protection and journal.
    reconcileAmbiguousRecallQueueItems(session, ["q1"], {
      snapshotStartTick: postTick,
      queueRevision: 5,
    });
    await Promise.all(getPendingDraftWritePromises());
    expect(getRecallProtectedQueueIds(session).has("q1")).toBe(false);
    expect(disk[journalKey]).toBeUndefined();

    // Restart hydration must not resurrect the obsolete queued draft.
    resetDraftRegistryForTest();
    const store = emptyStoreSnapshot({ prompt_drafts: { ...disk } });
    await Promise.all(hydrateDraftRegistry(store, async () => {}));
    expect(getPromptDraft(session)).toBeNull();
  });

  it("R77 #10: transaction identity guards stale reconciliation and later cancel/prune supersedes obsolete withdrawal journals", async () => {
    const session = "local:r77-tx-guard";
    const disk: Record<string, unknown> = {};
    const writeStore = vi.fn(async (key: string, value: unknown | null) => {
      if (value === null) delete disk[key];
      else disk[key] = value;
    });
    setCanonicalDraftWriter(async (_ns, key, value) => writeStore(key, value));

    const rich = { parts: ["queued body"], images: [] };
    saveQueuedItemPayload(session, "q1", rich, writeStore);
    const tx1 = await prepareQueueWithdrawal(
      session,
      "q1",
      [{ id: "q1", preview: "queued body" }],
      writeStore,
    );
    const journalKey = `__queue_withdrawal__:${JSON.stringify([session, "q1"])}`;

    const ambToken1 = protectRecallQueueItems(session, ["q1"]);
    markRecallProtectionAmbiguous(session, ambToken1, {
      queueRevision: 5,
      withdrawalTransactions: { q1: tx1 },
      writeStore,
    });
    const postTick1 = getRecallAmbiguityTick();

    // A newer withdrawal attempt overwrites the durable journal with tx2.
    const tx2 = await prepareQueueWithdrawal(
      session,
      "q1",
      [{ id: "q1", preview: "queued body" }],
      writeStore,
    );
    expect(tx2).not.toBe(tx1);
    expect(disk[journalKey]).toMatchObject({ transaction_id: tx2 });

    // Reconciling ambToken1 (which owns tx1) must NOT clear tx2's active journal.
    reconcileAmbiguousRecallQueueItems(session, ["q1"], {
      snapshotStartTick: postTick1,
      queueRevision: 5,
    });
    await Promise.all(getPendingDraftWritePromises());
    expect(disk[journalKey]).toMatchObject({ transaction_id: tx2 });

    // Later confirmed cancel (removeQueuedItemPayload) supersedes tx2's journal.
    removeQueuedItemPayload(session, "q1", writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(disk[journalKey]).toBeUndefined();

    // Also verify normal send (pruneQueuedItemPayloads on an unprotected item) clears any leftover journal.
    saveQueuedItemPayload(session, "q2", rich, writeStore);
    pruneQueuedItemPayloads(session, ["q2"], writeStore);
    await prepareQueueWithdrawal(
      session,
      "q2",
      [{ id: "q2", preview: "queued body" }],
      writeStore,
    );
    const journalKey2 = `__queue_withdrawal__:${JSON.stringify([session, "q2"])}`;
    expect(disk[journalKey2]).toBeDefined();
    pruneQueuedItemPayloads(session, [], writeStore);
    await Promise.all(getPendingDraftWritePromises());
    expect(disk[journalKey2]).toBeUndefined();
  });
});
