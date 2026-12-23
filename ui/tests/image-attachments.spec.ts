import { test, expect, type Page } from "@playwright/test";

// 1x1 red PNG and 1x1 blue PNG
const RED_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const BLUE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC";

const BASE_HEADER = {
  title: "Image Attachments Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/img-demo",
  project_cwd: "/tmp/img-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:img",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-img",
    project_path: "/tmp/img-demo",
    project_name: "img-demo",
    title: "Image Attachments Test",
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
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

type AttachmentHandler = (req: {
  artifact_id: string;
  offset?: number;
}) =>
  | {
      ok: true;
      data: {
        artifact_id: string;
        offset: number;
        total_bytes?: number | null;
        media_type?: string | null;
        data_base64: string;
      };
    }
  | { ok: false; error: { code: string; message: string } };

async function setupMock(
  page: Page,
  opts: {
    turns: unknown[];
    attachments?: Record<string, { media_type: string; data_base64: string }>;
    onReadAttachment?: AttachmentHandler;
  },
) {
  const requestedArtifacts: Array<{ artifact_id: string; offset?: number }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "read_attachment") {
        requestedArtifacts.push({
          artifact_id: req.artifact_id,
          offset: req.offset,
        });
        if (opts.onReadAttachment) {
          ws.send(JSON.stringify({ id, res: opts.onReadAttachment(req) }));
          return;
        }
        const found = opts.attachments?.[req.artifact_id];
        if (!found) {
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "not_found", message: "missing" } },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: {
                artifact_id: req.artifact_id,
                offset: 0,
                total_bytes: Buffer.from(found.data_base64, "base64").length,
                media_type: found.media_type,
                data_base64: found.data_base64,
              },
            },
          }),
        );
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:img",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: opts.turns,
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:img", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { requestedArtifacts };
}

function makeTurnWithAttachments(
  turnId: string,
  attachments: Array<{
    attachment_id: string | null;
    media_type: string;
    byte_length: number;
    availability: "available" | "unavailable";
    text_fallback: string;
  }>,
) {
  return {
    kind: "turn",
    turn_id: turnId,
    generation: 1,
    prompt_id: `p-${turnId}`,
    user_prompt: {
      text: "Check attached images",
      images_count: attachments.length,
      attachments,
    },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: "Done.",
    completion: {
      state: "completed_collapsed",
      duration_ms: 400,
    },
    started_at_ms: Date.now() - 2000,
    ended_at_ms: Date.now() - 1600,
  };
}

test("FR #2: renders persisted user prompt images via read_attachment with fallbacks and lightbox", async ({
  page,
}) => {
  const { requestedArtifacts } = await setupMock(page, {
    turns: [
      makeTurnWithAttachments("turn-img-1", [
        {
          attachment_id: "att-red",
          media_type: "image/png",
          byte_length: 68,
          availability: "available",
          text_fallback: "red.png",
        },
        {
          attachment_id: "att-blue",
          media_type: "image/png",
          byte_length: 70,
          availability: "available",
          text_fallback: "blue.png",
        },
        {
          attachment_id: null,
          media_type: "image/png",
          byte_length: 120,
          availability: "unavailable",
          text_fallback: "expired.png",
        },
        {
          attachment_id: "att-unsafe",
          media_type: "text/html",
          byte_length: 32,
          availability: "available",
          text_fallback: "not-an-image.html",
        },
      ]),
    ],
    attachments: {
      "att-red": { media_type: "image/png", data_base64: RED_PNG_B64 },
      "att-blue": { media_type: "image/png", data_base64: BLUE_PNG_B64 },
    },
  });

  await page.goto("/");

  // Two valid image thumbnails render, and unsafe/unavailable ones render fallbacks.
  const thumbs = page.locator("[data-prompt-image-thumb]");
  await expect(thumbs).toHaveCount(2);
  await expect(thumbs.nth(0).locator("img")).toHaveAttribute(
    "src",
    `data:image/png;base64,${RED_PNG_B64}`,
  );
  await expect(thumbs.nth(1).locator("img")).toHaveAttribute(
    "src",
    `data:image/png;base64,${BLUE_PNG_B64}`,
  );

  const fallbacks = page.locator("[data-prompt-image-error]");
  await expect(fallbacks).toHaveCount(2);
  await expect(fallbacks.nth(0)).toHaveText("expired.png");
  await expect(fallbacks.nth(1)).toHaveText("not-an-image.html");

  // Unsafe MIME type was rejected without invoking read_attachment.
  expect(requestedArtifacts.map((r) => r.artifact_id)).not.toContain(
    "att-unsafe",
  );

  // Clicking first thumbnail opens shared fullscreen lightbox with prev/next navigation.
  await thumbs.nth(0).click();
  const lightbox = page.locator("[data-image-lightbox]");
  await expect(lightbox).toBeVisible();
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "1 / 2",
  );
  await expect(page.locator("[data-image-lightbox-img]")).toHaveAttribute(
    "src",
    `data:image/png;base64,${RED_PNG_B64}`,
  );

  await page.locator("[data-image-lightbox-next]").click();
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "2 / 2",
  );
  await expect(page.locator("[data-image-lightbox-img]")).toHaveAttribute(
    "src",
    `data:image/png;base64,${BLUE_PNG_B64}`,
  );

  // Escape closes the lightbox.
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
});

test("FR #2: attachment chunk integrity, octet-stream fallback, absent-total rejection, oversized first chunk, and retry after failure", async ({
  page,
}) => {
  const redBytes = Buffer.from(RED_PNG_B64, "base64");
  const blueBytes = Buffer.from(BLUE_PNG_B64, "base64");
  const splitAt = 32;

  await setupMock(page, {
    turns: [
      makeTurnWithAttachments("turn-chunk-1", [
        {
          attachment_id: "att-chunked-total",
          media_type: "image/png",
          byte_length: redBytes.length,
          availability: "available",
          text_fallback: "chunked.png",
        },
        {
          attachment_id: "att-octet-stream",
          media_type: "image/png",
          byte_length: blueBytes.length,
          availability: "available",
          text_fallback: "octet-blue.png",
        },
        {
          attachment_id: "att-absent-total",
          media_type: "image/png",
          byte_length: blueBytes.length,
          availability: "available",
          text_fallback: "no-total.png",
        },
        {
          attachment_id: "att-premature-eof",
          media_type: "image/png",
          byte_length: redBytes.length,
          availability: "available",
          text_fallback: "truncated.png",
        },
        {
          attachment_id: "att-oversized-first",
          media_type: "image/png",
          byte_length: 33 * 1024 * 1024,
          availability: "available",
          text_fallback: "too-large.png",
        },
        {
          attachment_id: "att-unsafe-chunk-mime",
          media_type: "image/png",
          byte_length: redBytes.length,
          availability: "available",
          text_fallback: "unsafe-chunk.html",
        },
      ]),
    ],
    onReadAttachment: (req) => {
      const off = req.offset ?? 0;
      if (req.artifact_id === "att-chunked-total") {
        const slice =
          off === 0
            ? redBytes.subarray(0, splitAt)
            : redBytes.subarray(off);
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: off,
            total_bytes: redBytes.length,
            media_type: "image/png",
            data_base64: slice.toString("base64"),
          },
        };
      }
      if (req.artifact_id === "att-octet-stream") {
        // Matches Polytoken's /attachments/{id} route returning application/octet-stream.
        const slice =
          off === 0
            ? blueBytes.subarray(0, splitAt)
            : blueBytes.subarray(off);
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: off,
            total_bytes: blueBytes.length,
            media_type: "application/octet-stream",
            data_base64: slice.toString("base64"),
          },
        };
      }
      if (req.artifact_id === "att-absent-total") {
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: 0,
            total_bytes: null,
            media_type: "application/octet-stream",
            data_base64: blueBytes.toString("base64"),
          },
        };
      }
      if (req.artifact_id === "att-premature-eof") {
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: off,
            total_bytes: redBytes.length,
            media_type: "image/png",
            data_base64:
              off === 0 ? redBytes.subarray(0, 16).toString("base64") : "",
          },
        };
      }
      if (req.artifact_id === "att-oversized-first") {
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: 0,
            total_bytes: 32 * 1024 * 1024 + 1,
            media_type: "image/png",
            data_base64: RED_PNG_B64,
          },
        };
      }
      if (req.artifact_id === "att-unsafe-chunk-mime") {
        return {
          ok: true,
          data: {
            artifact_id: req.artifact_id,
            offset: 0,
            total_bytes: redBytes.length,
            media_type: "text/html",
            data_base64: RED_PNG_B64,
          },
        };
      }
      return { ok: false, error: { code: "not_found", message: "missing" } };
    },
  });

  await page.goto("/");

  // Valid chunked image and application/octet-stream image (with safe declared MIME) load cleanly.
  const thumbs = page.locator("[data-prompt-image-thumb]");
  await expect(thumbs).toHaveCount(2);
  await expect(thumbs.nth(0).locator("img")).toHaveAttribute(
    "src",
    `data:image/png;base64,${RED_PNG_B64}`,
  );
  await expect(thumbs.nth(1).locator("img")).toHaveAttribute(
    "src",
    `data:image/png;base64,${blueBytes.toString("base64")}`,
  );

  // Absent total_bytes, premature EOF, oversized first chunk, and unsafe chunk MIME render fallbacks.
  const fallbacks = page.locator("[data-prompt-image-error]");
  await expect(fallbacks).toHaveCount(4);
  await expect(fallbacks.nth(0)).toHaveText("no-total.png");
  await expect(fallbacks.nth(1)).toHaveText("truncated.png");
  await expect(fallbacks.nth(2)).toHaveText("too-large.png");
  await expect(fallbacks.nth(3)).toHaveText("unsafe-chunk.html");

  // Exercise exact integrity boundaries directly in the browser runtime:
  // exact 64 chunks, 65th chunk rejection before decode (atob <= 64), exact byte limit,
  // oversized first chunk, application/octet-stream fallback, absent total_bytes rejection,
  // gaps, overlaps, overshoot, inconsistent totals, malformed base64, and retry after failure.
  const integrityResult = await page.evaluate(async () => {
    const modPath: string = "/src/attachmentCache.ts";
    const mod = (await import(modPath)) as typeof import("../src/attachmentCache");
    const {
      AttachmentLruCache,
      MAX_ATTACHMENT_BYTES,
      MAX_ATTACHMENT_CHUNKS,
      DEFAULT_ATTACHMENT_CACHE_BYTES,
    } = mod;

    const results: Record<string, boolean | string | number> = {
      defaultBytes: DEFAULT_ATTACHMENT_CACHE_BYTES,
      maxBytes: MAX_ATTACHMENT_BYTES,
      maxChunks: MAX_ATTACHMENT_CHUNKS,
    };

    const expectReject = async (fn: () => Promise<unknown>): Promise<string> => {
      try {
        await fn();
        return "RESOLVED_UNEXPECTEDLY";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };

    const oneByteB64 = btoa("A"); // 1 byte

    // 1. Exact 64 chunks with declared total succeeds.
    {
      const cache = new AttachmentLruCache();
      let calls = 0;
      const url = await cache.fetch("k-64", "a-64", "image/png", async (_id, off = 0) => {
        calls += 1;
        return {
          artifact_id: "a-64",
          offset: off,
          total_bytes: 64,
          media_type: "application/octet-stream",
          data_base64: oneByteB64,
        };
      });
      results.exact64Calls = calls;
      results.exact64Ok = url === `data:image/png;base64,${btoa("A".repeat(64))}`;
    }

    // 2. 65 chunks rejected BEFORE fetching or decoding a 65th chunk (atob <= 64).
    {
      const cache = new AttachmentLruCache();
      let calls = 0;
      let atobCalls = 0;
      const origAtob = window.atob.bind(window);
      window.atob = (data: string) => {
        atobCalls += 1;
        return origAtob(data);
      };
      try {
        results.chunk65Err = await expectReject(() =>
          cache.fetch("k-65", "a-65", "image/png", async (_id, off = 0) => {
            calls += 1;
            return {
              artifact_id: "a-65",
              offset: off,
              total_bytes: 65,
              media_type: "image/png",
              data_base64: oneByteB64,
            };
          }),
        );
      } finally {
        window.atob = origAtob;
      }
      results.chunk65Calls = calls;
      results.chunk65AtobCalls = atobCalls;
      results.chunk65Cached = cache.has("k-65");
    }

    // 3. Exact byte limit succeeds; limit + 1 on first chunk rejected before decoding/appending.
    {
      const limit = 128;
      const cache = new AttachmentLruCache({ maxAttachmentBytes: limit });
      const exactData = btoa("B".repeat(limit));
      const okUrl = await cache.fetch("k-exact-bytes", "a-eb", "image/png", async () => ({
        artifact_id: "a-eb",
        offset: 0,
        total_bytes: limit,
        media_type: "image/png",
        data_base64: exactData,
      }));
      results.exactBytesOk = okUrl === `data:image/png;base64,${exactData}`;

      const oversizedFirstData = btoa("B".repeat(limit + 1));
      results.oversizedFirstErr = await expectReject(() =>
        cache.fetch("k-over-first", "a-of", "image/png", async () => ({
          artifact_id: "a-of",
          offset: 0,
          total_bytes: limit,
          media_type: "image/png",
          data_base64: oversizedFirstData,
        })),
      );
      results.oversizedFirstCached = cache.has("k-over-first");
    }

    // 4. Non-zero first offset, gap, overlap, overshoot, inconsistent total, malformed base64,
    // absent total_bytes, and unsafe declared MIME with application/octet-stream.
    {
      const cache = new AttachmentLruCache();
      results.nonZeroFirstErr = await expectReject(() =>
        cache.fetch("k-nz", "a-nz", "image/png", async () => ({
          artifact_id: "a-nz",
          offset: 4,
          total_bytes: 8,
          media_type: "image/png",
          data_base64: btoa("1234"),
        })),
      );
      results.gapErr = await expectReject(() =>
        cache.fetch("k-gap", "a-gap", "image/png", async (_id, off = 0) => ({
          artifact_id: "a-gap",
          offset: off === 0 ? 0 : off + 2,
          total_bytes: 8,
          media_type: "image/png",
          data_base64: btoa("1234"),
        })),
      );
      results.overlapErr = await expectReject(() =>
        cache.fetch("k-ov", "a-ov", "image/png", async (_id, off = 0) => ({
          artifact_id: "a-ov",
          offset: off === 0 ? 0 : off - 1,
          total_bytes: 8,
          media_type: "image/png",
          data_base64: btoa("1234"),
        })),
      );
      results.overshootErr = await expectReject(() =>
        cache.fetch("k-os", "a-os", "image/png", async (_id, off = 0) => ({
          artifact_id: "a-os",
          offset: off,
          total_bytes: 5,
          media_type: "image/png",
          data_base64: btoa("1234"),
        })),
      );
      results.inconsistentTotalErr = await expectReject(() =>
        cache.fetch("k-it", "a-it", "image/png", async (_id, off = 0) => ({
          artifact_id: "a-it",
          offset: off,
          total_bytes: off === 0 ? 8 : 10,
          media_type: "image/png",
          data_base64: btoa("1234"),
        })),
      );
      results.malformedB64Err = await expectReject(() =>
        cache.fetch("k-b64", "a-b64", "image/png", async () => ({
          artifact_id: "a-b64",
          offset: 0,
          total_bytes: 4,
          media_type: "image/png",
          data_base64: "not!valid!b64",
        })),
      );
      results.absentTotalErr = await expectReject(() =>
        cache.fetch("k-no-total", "a-no-total", "image/png", async () => ({
          artifact_id: "a-no-total",
          offset: 0,
          total_bytes: null,
          media_type: "application/octet-stream",
          data_base64: btoa("1234"),
        })),
      );
      results.absentTotalCached = cache.has("k-no-total");
      results.unsafeOctetDeclaredErr = await expectReject(() =>
        cache.fetch("k-unsafe-decl", "a-unsafe-decl", "text/html", async () => ({
          artifact_id: "a-unsafe-decl",
          offset: 0,
          total_bytes: 4,
          media_type: "application/octet-stream",
          data_base64: btoa("1234"),
        })),
      );
      results.protoConstructorErr = await expectReject(() =>
        cache.fetch("k-proto-ctor", "a-proto-ctor", "image/png", async () => ({
          artifact_id: "a-proto-ctor",
          offset: 0,
          total_bytes: 4,
          media_type: "constructor",
          data_base64: btoa("1234"),
        })),
      );
      results.protoConstructorCached = cache.has("k-proto-ctor");
      results.protoToStringErr = await expectReject(() =>
        cache.fetch("k-proto-str", "a-proto-str", "image/png", async () => ({
          artifact_id: "a-proto-str",
          offset: 0,
          total_bytes: 4,
          media_type: "toString",
          data_base64: btoa("1234"),
        })),
      );
      results.protoDunderErr = await expectReject(() =>
        cache.fetch("k-proto-dunder", "a-proto-dunder", "image/png", async () => ({
          artifact_id: "a-proto-dunder",
          offset: 0,
          total_bytes: 4,
          media_type: "__proto__",
          data_base64: btoa("1234"),
        })),
      );
    }

    // 5. Premature EOF fails & does not cache; retry after failure succeeds.
    {
      const cache = new AttachmentLruCache();
      let attempt = 0;
      results.prematureEofErr = await expectReject(() =>
        cache.fetch("k-retry", "a-retry", "image/png", async (_id, off = 0) => {
          attempt += 1;
          return {
            artifact_id: "a-retry",
            offset: off,
            total_bytes: 8,
            media_type: "application/octet-stream",
            data_base64: off === 0 ? btoa("ABCD") : "",
          };
        }),
      );
      results.afterFailCached = cache.has("k-retry");
      results.afterFailInFlight = cache.inFlightCount;

      const retryUrl = await cache.fetch("k-retry", "a-retry", "image/png", async (_id, off = 0) => ({
        artifact_id: "a-retry",
        offset: off,
        total_bytes: 8,
        media_type: "application/octet-stream",
        data_base64: off === 0 ? btoa("ABCD") : btoa("EFGH"),
      }));
      results.retryOk = retryUrl === `data:image/png;base64,${btoa("ABCDEFGH")}`;
      results.afterRetryCached = cache.has("k-retry");
      results.afterRetryInFlight = cache.inFlightCount;
      results.initialAttemptCalls = attempt;
    }

    return results;
  });

  expect(integrityResult.defaultBytes).toBe(64 * 1024 * 1024);
  expect(integrityResult.maxBytes).toBe(32 * 1024 * 1024);
  expect(integrityResult.maxChunks).toBe(64);
  expect(integrityResult.exact64Calls).toBe(64);
  expect(integrityResult.exact64Ok).toBe(true);
  expect(String(integrityResult.chunk65Err)).toContain("maximum chunk count");
  expect(integrityResult.chunk65Calls).toBe(64);
  expect(integrityResult.chunk65AtobCalls).toBe(64);
  expect(integrityResult.chunk65Cached).toBe(false);
  expect(integrityResult.exactBytesOk).toBe(true);
  expect(String(integrityResult.oversizedFirstErr)).toContain("32 MiB limit");
  expect(integrityResult.oversizedFirstCached).toBe(false);
  expect(String(integrityResult.nonZeroFirstErr)).toContain("Gap");
  expect(String(integrityResult.gapErr)).toContain("Gap");
  expect(String(integrityResult.overlapErr)).toContain("Overlapping");
  expect(String(integrityResult.overshootErr)).toContain("exceeds declared total");
  expect(String(integrityResult.inconsistentTotalErr)).toContain("Inconsistent");
  expect(String(integrityResult.malformedB64Err)).toContain("Malformed base64");
  expect(String(integrityResult.absentTotalErr)).toContain("Missing attachment total size");
  expect(integrityResult.absentTotalCached).toBe(false);
  expect(String(integrityResult.unsafeOctetDeclaredErr)).toContain("Unsupported image type");
  expect(String(integrityResult.protoConstructorErr)).toContain("Unsupported image type");
  expect(integrityResult.protoConstructorCached).toBe(false);
  expect(String(integrityResult.protoToStringErr)).toContain("Unsupported image type");
  expect(String(integrityResult.protoDunderErr)).toContain("Unsupported image type");
  expect(String(integrityResult.prematureEofErr)).toContain("Premature EOF");
  expect(integrityResult.afterFailCached).toBe(false);
  expect(integrityResult.afterFailInFlight).toBe(0);
  expect(integrityResult.retryOk).toBe(true);
  expect(integrityResult.afterRetryCached).toBe(true);
  expect(integrityResult.afterRetryInFlight).toBe(0);
  expect(integrityResult.initialAttemptCalls).toBe(2);
});

test("FR #2: LRU cache budget handles concurrent readers, abort cleanup, replacements, mixed sizes, and eviction order", async ({
  page,
}) => {
  await setupMock(page, { turns: [] });
  await page.goto("/");

  const cacheResult = await page.evaluate(async () => {
    const modPath: string = "/src/attachmentCache.ts";
    const { AttachmentLruCache } = (await import(
      modPath
    )) as typeof import("../src/attachmentCache");

    // 1. Concurrent readers share one in-flight fetch; aborting one keeps the other alive;
    // aborting all clears inFlight immediately.
    const dedupCache = new AttachmentLruCache({ maxCacheBytes: 1024 });
    let rpcCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reader = async () => {
      rpcCalls += 1;
      await gate;
      return {
        artifact_id: "shared",
        offset: 0,
        total_bytes: 3,
        media_type: "image/png",
        data_base64: btoa("XYZ"),
      };
    };

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = dedupCache.fetch("k-shared", "shared", "image/png", reader, c1.signal);
    const p2 = dedupCache.fetch("k-shared", "shared", "image/png", reader, c2.signal);
    const inFlightDuring = dedupCache.inFlightCount;

    // Abort only reader 1; reader 2 should still complete cleanly.
    c1.abort();
    let p1Aborted = false;
    try {
      await p1;
    } catch (err) {
      p1Aborted = err instanceof Error && err.name === "AbortError";
    }
    release();
    const url2 = await p2;
    const inFlightAfterSuccess = dedupCache.inFlightCount;

    // Abort sole reader -> clears inFlight immediately.
    const c3 = new AbortController();
    const never = new Promise<never>(() => {});
    const p3 = dedupCache.fetch(
      "k-abort-only",
      "abort-only",
      "image/png",
      () => never,
      c3.signal,
    );
    const inFlightBeforeAbort = dedupCache.inFlightCount;
    c3.abort();
    let p3Aborted = false;
    try {
      await p3;
    } catch (err) {
      p3Aborted = err instanceof Error && err.name === "AbortError";
    }
    const inFlightAfterAbort = dedupCache.inFlightCount;

    // 2. LRU eviction order, recency refresh on hit, mixed sizes, and replacements.
    // Budget: 100 ASCII bytes.
    const lru = new AttachmentLruCache({ maxCacheBytes: 100 });
    const makeUrl = (len: number, fill: string) => {
      const prefix = "data:image/png;base64,";
      return prefix + fill.repeat(Math.max(0, len - prefix.length));
    };

    lru.set("small-a", makeUrl(30, "a")); // used: 30, order: [small-a]
    lru.set("med-b", makeUrl(40, "b")); // used: 70, order: [small-a, med-b]
    lru.set("small-c", makeUrl(30, "c")); // used: 100, order: [small-a, med-b, small-c]
    const bytesAtFull = lru.bytesUsed;

    // Touch small-a -> refreshes recency: order becomes [med-b, small-c, small-a]
    const hitA = lru.get("small-a") !== undefined;

    // Insert large-d (55 bytes): must evict med-b (40) then small-c (30) -> leaves [small-a (30), large-d (55)] = 85
    lru.set("large-d", makeUrl(55, "d"));
    const keysAfterLarge = lru.keys();
    const bytesAfterLarge = lru.bytesUsed;

    // Replace small-a (30 bytes) with a larger 45-byte entry -> 45 + 55 = 100 (no eviction needed!)
    lru.set("small-a", makeUrl(45, "A"));
    const keysAfterReplaceFit = lru.keys();
    const bytesAfterReplaceFit = lru.bytesUsed;

    // Replace small-a (45 bytes) with an oversized 120-byte entry (> 100 budget):
    // removes stale small-a, does not insert oversized, leaves large-d intact!
    const storedOversized = lru.set("small-a", makeUrl(120, "Z"));
    const keysAfterOversized = lru.keys();
    const bytesAfterOversized = lru.bytesUsed;

    return {
      rpcCalls,
      inFlightDuring,
      p1Aborted,
      url2,
      inFlightAfterSuccess,
      inFlightBeforeAbort,
      p3Aborted,
      inFlightAfterAbort,
      bytesAtFull,
      hitA,
      keysAfterLarge,
      bytesAfterLarge,
      keysAfterReplaceFit,
      bytesAfterReplaceFit,
      storedOversized,
      keysAfterOversized,
      bytesAfterOversized,
    };
  });

  expect(cacheResult.rpcCalls).toBe(1);
  expect(cacheResult.inFlightDuring).toBe(1);
  expect(cacheResult.p1Aborted).toBe(true);
  expect(cacheResult.url2).toBe(`data:image/png;base64,${Buffer.from("XYZ").toString("base64")}`);
  expect(cacheResult.inFlightAfterSuccess).toBe(0);
  expect(cacheResult.inFlightBeforeAbort).toBe(1);
  expect(cacheResult.p3Aborted).toBe(true);
  expect(cacheResult.inFlightAfterAbort).toBe(0);

  expect(cacheResult.bytesAtFull).toBe(100);
  expect(cacheResult.hitA).toBe(true);
  expect(cacheResult.keysAfterLarge).toEqual(["small-a", "large-d"]);
  expect(cacheResult.bytesAfterLarge).toBe(85);
  expect(cacheResult.keysAfterReplaceFit).toEqual(["large-d", "small-a"]);
  expect(cacheResult.bytesAfterReplaceFit).toBe(100);
  expect(cacheResult.storedOversized).toBe(false);
  expect(cacheResult.keysAfterOversized).toEqual(["large-d"]);
  expect(cacheResult.bytesAfterOversized).toBe(55);
});

test("FR #18: composer thumbnail opens fullscreen lightbox, traps focus, isolates shortcuts, and only X button removes image", async ({
  page,
}) => {
  await setupMock(page, { turns: [] });
  await page.goto("/");
  await expect(page.locator(".compose")).toBeVisible();

  // Attach two PNGs via composer file input.
  await page.evaluate(
    ([redB64, blueB64]) => {
      const toFile = (b64: string, name: string) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        return new File([bytes], name, { type: "image/png" });
      };
      const input = document.querySelector<HTMLInputElement>(
        '.compose input[type="file"]',
      )!;
      const dt = new DataTransfer();
      dt.items.add(toFile(redB64, "first.png"));
      dt.items.add(toFile(blueB64, "second.png"));
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [RED_PNG_B64, BLUE_PNG_B64],
  );

  const thumbs = page.locator(".compose [data-composer-image]");
  await expect(thumbs).toHaveCount(2);

  // Open transcript find bar first (underlying layer) so we can verify Escape closes only the top layer.
  const previewBtn = thumbs.nth(0).locator("[data-composer-image-preview]");
  await previewBtn.focus();
  await previewBtn.click();

  const lightbox = page.locator("[data-image-lightbox]");
  await expect(lightbox).toBeVisible();
  await expect(lightbox).toHaveAttribute("role", "dialog");
  await expect(lightbox).toHaveAttribute("aria-modal", "true");
  await expect(lightbox).toHaveAttribute("aria-label", "Image preview");
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "1 / 2",
  );
  await expect(thumbs).toHaveCount(2);

  // Initial focus lands on Close button.
  const closeBtn = page.locator("[data-image-lightbox-close]");
  const prevBtn = page.locator("[data-image-lightbox-prev]");
  const nextBtn = page.locator("[data-image-lightbox-next]");
  const zoomOutBtn = page.locator("[data-lightbox-zoom-out]");
  const zoomInBtn = page.locator("[data-lightbox-zoom-in]");
  const actualBtn = page.locator("[data-lightbox-actual]");
  const resetBtn = page.locator("[data-lightbox-reset]");
  const checkerBtn = page.locator("[data-lightbox-checker]");
  await expect(closeBtn).toBeFocused();

  // Tab wraps forward through all lightbox controls without ever reaching underlying Remove button.
  await page.keyboard.press("Tab");
  await expect(prevBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(nextBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(zoomOutBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(zoomInBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(actualBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(resetBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(checkerBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(closeBtn).toBeFocused();

  // Shift+Tab wraps backward from Close to last lightbox control and back.
  await page.keyboard.press("Shift+Tab");
  await expect(checkerBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(resetBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(actualBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(zoomInBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(zoomOutBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(nextBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(prevBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(closeBtn).toBeFocused();

  // Attempting to programmatically focus the underlying Remove button is pulled back into the modal.
  const removeBtnStayedUnfocused = await page.evaluate(() => {
    const removeBtn = document.querySelector<HTMLButtonElement>(
      "[data-composer-image-remove]",
    )!;
    removeBtn.focus();
    return document.activeElement !== removeBtn &&
      !!document.activeElement?.closest("[data-image-lightbox]");
  });
  expect(removeBtnStayedUnfocused).toBe(true);

  // Global shortcuts (e.g. Meta+K command palette, Meta+F transcript find) do not fire while modal is open.
  await page.keyboard.press("Meta+KeyK");
  await expect(page.locator(".modal")).toHaveCount(0);
  await page.keyboard.press("Meta+KeyF");
  await expect(page.locator("[data-find-input]")).toHaveCount(0);

  // ArrowRight navigates to second image; Escape closes lightbox and restores focus to opener.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "2 / 2",
  );
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  await expect(previewBtn).toBeFocused();
  await expect(thumbs).toHaveCount(2);

  // Verify Escape closes ONLY the top layer when an underlying overlay (transcript find) is open.
  await page.keyboard.press("Meta+KeyF");
  await expect(page.locator("[data-find-input]")).toBeVisible();
  await previewBtn.click();
  await expect(lightbox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  await expect(page.locator("[data-find-input]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-find-input]")).toHaveCount(0);

  // Backdrop click closes lightbox.
  await previewBtn.click();
  await expect(lightbox).toBeVisible();
  await lightbox.click({ position: { x: 8, y: 8 } });
  await expect(lightbox).toHaveCount(0);
  await expect(thumbs).toHaveCount(2);

  // Clicking the sibling X remove button deletes only that image without opening lightbox.
  await thumbs.nth(0).locator('[title="Remove image"]').click();
  await expect(thumbs).toHaveCount(1);
  await expect(lightbox).toHaveCount(0);
});

test("FR #18: modal restores safe fallback focus if opener is removed while lightbox is open", async ({
  page,
}) => {
  await setupMock(page, { turns: [] });
  await page.goto("/");
  await expect(page.locator(".compose")).toBeVisible();

  await page.evaluate((redB64) => {
    const bin = atob(redB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const input = document.querySelector<HTMLInputElement>(
      '.compose input[type="file"]',
    )!;
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "only.png", { type: "image/png" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, RED_PNG_B64);

  const previewBtn = page.locator(".compose [data-composer-image-preview]").first();
  await previewBtn.click();
  await expect(page.locator("[data-image-lightbox]")).toBeVisible();

  // Disconnect the opener button while the modal is open, then press Escape.
  await page.evaluate(() => {
    const btn = document.querySelector("[data-composer-image-preview]");
    btn?.remove();
  });
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-image-lightbox]")).toHaveCount(0);

  // Focus falls back safely to a connected element (the composer editor).
  const fallbackFocused = await page.evaluate(() => {
    const active = document.activeElement;
    return !!active && active.isConnected && active !== document.body;
  });
  expect(fallbackFocused).toBe(true);
});

test("FR #18: image format validation shares safe MIME list, normalizes aliases, and rejects corrupt/AVIF/BMP without losing valid files", async ({
  page,
}) => {
  await setupMock(page, { turns: [] });
  await page.goto("/");
  await expect(page.locator(".compose")).toBeVisible();

  // Picker accept attribute uses the shared safe MIME list.
  const fileInput = page.locator('.compose input[type="file"]');
  await expect(fileInput).toHaveAttribute(
    "accept",
    "image/png,image/jpeg,image/gif,image/webp,image/svg+xml",
  );

  // Verify alias normalization and prototype-key rejection directly.
  const aliasChecks = await page.evaluate(async () => {
    const modPath: string = "/src/imageAttachments.ts";
    const { normalizeSafeImageMime, resolveImageFileMime } = (await import(
      modPath
    )) as typeof import("../src/imageAttachments");
    return {
      jpg: normalizeSafeImageMime("image/jpg"),
      upperJpeg: normalizeSafeImageMime("IMAGE/JPEG; charset=utf-8"),
      pjpeg: normalizeSafeImageMime("image/pjpeg"),
      xPng: normalizeSafeImageMime("image/x-png"),
      avif: normalizeSafeImageMime("image/avif"),
      bmp: normalizeSafeImageMime("image/bmp"),
      html: normalizeSafeImageMime("text/html"),
      ctorMime: normalizeSafeImageMime("constructor"),
      toStringMime: normalizeSafeImageMime("toString"),
      protoMime: normalizeSafeImageMime("__proto__"),
      ctorExt: resolveImageFileMime({ name: "evil.constructor", type: "" }),
      toStringExt: resolveImageFileMime({ name: "evil.toString", type: "" }),
      protoExt: resolveImageFileMime({ name: "evil.__proto__", type: "" }),
    };
  });
  expect(aliasChecks).toEqual({
    jpg: "image/jpeg",
    upperJpeg: "image/jpeg",
    pjpeg: "image/jpeg",
    xPng: "image/png",
    avif: null,
    bmp: null,
    html: null,
    ctorMime: null,
    toStringMime: null,
    protoMime: null,
    ctorExt: null,
    toStringExt: null,
    protoExt: null,
  });

  // 1. Picker: mixed batch with valid PNG, corrupt PNG, AVIF, and BMP.
  await page.evaluate((redB64) => {
    const bin = atob(redB64);
    const pngBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) pngBytes[i] = bin.charCodeAt(i);

    const input = document.querySelector<HTMLInputElement>(
      '.compose input[type="file"]',
    )!;
    const dt = new DataTransfer();
    dt.items.add(new File([pngBytes], "valid.png", { type: "image/x-png" }));
    dt.items.add(
      new File([new Uint8Array([1, 2, 3, 4])], "corrupt.png", {
        type: "image/png",
      }),
    );
    dt.items.add(
      new File([new Uint8Array([0, 0, 0, 12])], "photo.avif", {
        type: "image/avif",
      }),
    );
    dt.items.add(
      new File([new Uint8Array([0x42, 0x4d, 0, 0])], "bitmap.bmp", {
        type: "image/bmp",
      }),
    );
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, RED_PNG_B64);

  const thumbs = page.locator(".compose [data-composer-image]");
  await expect(thumbs).toHaveCount(1);
  await expect(thumbs.nth(0).locator("img")).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );

  const notice = page.locator(".compose .notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("corrupt.png");
  await expect(notice).toContainText("photo.avif");
  await expect(notice).toContainText("bitmap.bmp");
  await expect(notice).toContainText("Use PNG, JPEG, GIF, WebP, or SVG.");

  // Clear notice and remove first image before testing paste & drop.
  await thumbs.nth(0).locator("[data-composer-image-remove]").click();
  await expect(thumbs).toHaveCount(0);

  // 2. Drop: mixed batch with valid blue PNG + unsupported AVIF + BMP + corrupt PNG.
  await page.evaluate((blueB64) => {
    const bin = atob(blueB64);
    const pngBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) pngBytes[i] = bin.charCodeAt(i);

    const dt = new DataTransfer();
    dt.items.add(new File([pngBytes], "dropped.png", { type: "image/png" }));
    dt.items.add(
      new File([new Uint8Array([0, 1, 2])], "dropped.avif", {
        type: "image/avif",
      }),
    );
    dt.items.add(
      new File([new Uint8Array([0x42, 0x4d])], "dropped.bmp", {
        type: "",
      }),
    );
    dt.items.add(
      new File([new Uint8Array([9, 9, 9])], "broken.png", {
        type: "image/png",
      }),
    );
    const editor = document.querySelector<HTMLElement>(
      '.compose [contenteditable="true"]',
    )!;
    const ev = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    editor.dispatchEvent(ev);
  }, BLUE_PNG_B64);

  await expect(thumbs).toHaveCount(1);
  await expect(notice).toContainText("dropped.avif");
  await expect(notice).toContainText("dropped.bmp");
  await expect(notice).toContainText("broken.png");

  // 3. Paste: mixed batch with valid red PNG + unsupported BMP.
  await page.evaluate((redB64) => {
    const bin = atob(redB64);
    const pngBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) pngBytes[i] = bin.charCodeAt(i);

    const dt = new DataTransfer();
    dt.items.add(new File([pngBytes], "pasted.png", { type: "IMAGE/PNG" }));
    dt.items.add(
      new File([new Uint8Array([0x42, 0x4d])], "pasted.bmp", {
        type: "image/bmp",
      }),
    );
    const editor = document.querySelector<HTMLElement>(
      '.compose [contenteditable="true"]',
    )!;
    const ev = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    editor.dispatchEvent(ev);
  }, RED_PNG_B64);

  await expect(thumbs).toHaveCount(2);
  await expect(notice).toContainText("pasted.bmp");
  await expect(notice).toContainText("Use PNG, JPEG, GIF, WebP, or SVG.");

  // 4. Magic-byte validation: reject mislabeled valid BMP-as-PNG, AVIF-as-JPEG, and PNG-as-JPEG
  // without losing existing valid chips.
  await page.evaluate((redB64) => {
    const bin = atob(redB64);
    const pngBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) pngBytes[i] = bin.charCodeAt(i);

    // Valid 1x1 24-bit BMP (decodable by browsers, but unsupported by magic bytes).
    const validBmpBytes = new Uint8Array([
      0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00,
      0x28, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
      0x18, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0xff, 0x00,
    ]);
    // AVIF ftyp header bytes labeled as JPEG.
    const avifBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66,
    ]);

    const input = document.querySelector<HTMLInputElement>(
      '.compose input[type="file"]',
    )!;
    const dt = new DataTransfer();
    dt.items.add(new File([validBmpBytes], "fake.png", { type: "image/png" }));
    dt.items.add(new File([avifBytes], "fake.jpg", { type: "image/jpeg" }));
    dt.items.add(new File([pngBytes], "mismatched.jpg", { type: "image/jpeg" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, RED_PNG_B64);

  // None of the three mislabeled files were added; existing 2 valid chips remain intact.
  await expect(thumbs).toHaveCount(2);
  await expect(notice).toContainText("fake.png");
  await expect(notice).toContainText("fake.jpg");
  await expect(notice).toContainText("mismatched.jpg");

  // 5. SVG namespace, strict UTF-8, and renderability validation: reject missing/wrong
  // namespace SVGs and namespaced SVGs containing invalid UTF-8 byte 0xFF while keeping
  // the valid sibling SVG renderable.
  await page.evaluate(() => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><text>',
    );
    const suffix = encoder.encode("</text></svg>");
    const invalidUtf8Svg = new Uint8Array(prefix.length + 1 + suffix.length);
    invalidUtf8Svg.set(prefix, 0);
    invalidUtf8Svg[prefix.length] = 0xff;
    invalidUtf8Svg.set(suffix, prefix.length + 1);

    const input = document.querySelector<HTMLInputElement>(
      '.compose input[type="file"]',
    )!;
    const dt = new DataTransfer();
    dt.items.add(
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="green"/></svg>'],
        "valid.svg",
        { type: "image/svg+xml" },
      ),
    );
    dt.items.add(
      new File(["<svg/>"], "missing-ns.svg", { type: "image/svg+xml" }),
    );
    dt.items.add(
      new File(['<svg xmlns="urn:other"/>'], "wrong-ns.svg", {
        type: "image/svg+xml",
      }),
    );
    dt.items.add(
      new File([invalidUtf8Svg], "bad-utf8.svg", { type: "image/svg+xml" }),
    );
    dt.items.add(
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="0" height="150"><rect width="16" height="16" fill="red"/></svg>'],
        "zero-width.svg",
        { type: "image/svg+xml" },
      ),
    );
    dt.items.add(
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="150" height="0"><rect width="16" height="16" fill="red"/></svg>'],
        "zero-height.svg",
        { type: "image/svg+xml" },
      ),
    );
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await expect(thumbs).toHaveCount(3);
  const svgImg = thumbs.nth(2).locator("img");
  await expect(svgImg).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
  await expect
    .poll(() =>
      svgImg.evaluate((el) => (el as HTMLImageElement).naturalWidth > 0),
    )
    .toBe(true);
  await expect(notice).toContainText("missing-ns.svg");
  await expect(notice).toContainText("wrong-ns.svg");
  await expect(notice).toContainText("bad-utf8.svg");
  await expect(notice).toContainText("zero-width.svg");
  await expect(notice).toContainText("zero-height.svg");
});

test("ImageLightbox & ImageViewer: checkerboard toggle, keyboard/wheel zoom, min/max disabled states, click-to-toggle 1:1/fit, and drag-to-pan", async ({
  page,
}) => {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:img": {
                open: true,
                layout: "split",
                active_tab_id: "fs:assets/pixel.png",
                tabs: [
                  {
                    id: "fs:assets/pixel.png",
                    kind: "file",
                    title: "pixel.png",
                    scroll_top: 0,
                  },
                ],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:img",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            makeTurnWithAttachments("turn-lb-1", [
              {
                attachment_id: "att-red",
                media_type: "image/png",
                byte_length: 68,
                availability: "available",
                text_fallback: "red.png",
              },
            ]),
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "read_attachment") {
        data = {
          artifact_id: req.artifact_id,
          offset: 0,
          total_bytes: Buffer.from(RED_PNG_B64, "base64").length,
          media_type: "image/png",
          data_base64: RED_PNG_B64,
        };
      } else if (req.type === "fs_read_image") {
        data = {
          rel_path: req.rel_path,
          mime: "image/png",
          size: Buffer.from(RED_PNG_B64, "base64").length,
          data_base64: RED_PNG_B64,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:img", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");

  // --- ImageViewer checks ---
  const viewer = page.locator("[data-image-viewer]");
  await expect(viewer).toBeVisible({ timeout: 10_000 });
  const imgEl = page.locator("[data-image-el]");
  await expect(imgEl).toBeVisible();
  await expect(imgEl).toHaveAttribute("draggable", "false");
  await expect(imgEl).toHaveClass(/checker/);
  expect(await page.locator("[data-image-viewer] svg").count()).toBe(0);

  // Checkerboard toggle
  const checkerToggle = page.locator("[data-img-checker]");
  await expect(checkerToggle).toHaveAttribute("aria-pressed", "true");
  await checkerToggle.click();
  await expect(checkerToggle).toHaveAttribute("aria-pressed", "false");
  await expect(imgEl).not.toHaveClass(/checker/);
  await checkerToggle.click();
  await expect(imgEl).toHaveClass(/checker/);

  // Keyboard zoom (+ / - / 0) and min/max disabled states
  await viewer.focus();
  await page.keyboard.press("+");
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("125%");
  await expect(page.locator("[data-image-stage]")).toHaveClass(/cursor-grab/);

  // Zoom all the way to max (400%) -> zoom-in button disabled
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("+");
  }
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("400%");
  await expect(page.locator("[data-img-zoom-in]")).toBeDisabled();
  await expect(page.locator("[data-img-zoom-out]")).toBeEnabled();

  // Reset to Fit via "0"
  await page.keyboard.press("0");
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("Fit");

  // Zoom all the way to min (25%) -> zoom-out button disabled
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press("-");
  }
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("25%");
  await expect(page.locator("[data-img-zoom-out]")).toBeDisabled();

  // Wheel zoom up from 25% -> 50%
  const stageBox = await page.locator("[data-image-stage]").boundingBox();
  expect(stageBox).not.toBeNull();
  await page.mouse.move(stageBox!.x + stageBox!.width / 2, stageBox!.y + stageBox!.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("50%");

  // --- ImageLightbox checks ---
  await page.locator("[data-prompt-image-thumb]").first().click();
  const lightbox = page.locator("[data-image-lightbox]");
  await expect(lightbox).toBeVisible();
  const lbImg = page.locator("[data-image-lightbox-img]");
  await expect(lbImg).toHaveAttribute("draggable", "false");
  await expect(lbImg).toHaveClass(/checker/);
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");

  // Click image to toggle 1:1 / Fit
  await lbImg.click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("100%");
  await expect(lbImg).toHaveClass(/cursor-grab/);
  await lbImg.click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");

  // Keyboard + / - / 0 in lightbox
  await page.keyboard.press("+");
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("125%");
  await page.keyboard.press("-");
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("100%");
  await page.keyboard.press("0");
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");

  // Checkerboard toggle in lightbox
  const lbChecker = page.locator("[data-lightbox-checker]");
  await expect(lbChecker).toHaveAttribute("aria-pressed", "true");
  await lbChecker.click();
  await expect(lbChecker).toHaveAttribute("aria-pressed", "false");
  await expect(lbImg).not.toHaveClass(/checker/);

  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
});

test("ImageLightbox & ImageViewer: large image Fit scale derives from rendered/natural dimensions and disables zoom-out at/below min", async ({
  page,
}) => {
  const hugeSvgB64 = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="3000"><rect width="4000" height="3000" fill="#3498db"/></svg>',
    "utf8",
  ).toString("base64");
  const mediumSvgB64 = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1500"><rect width="2000" height="1500" fill="#2ecc71"/></svg>',
    "utf8",
  ).toString("base64");

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:img": {
                open: true,
                layout: "split",
                active_tab_id: "fs:assets/huge.svg",
                tabs: [
                  {
                    id: "fs:assets/huge.svg",
                    kind: "file",
                    title: "huge.svg",
                    scroll_top: 0,
                  },
                ],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:img",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            makeTurnWithAttachments("turn-huge", [
              {
                attachment_id: "att-huge",
                media_type: "image/svg+xml",
                byte_length: Buffer.from(hugeSvgB64, "base64").length,
                availability: "available",
                text_fallback: "huge.svg",
              },
              {
                attachment_id: "att-medium",
                media_type: "image/svg+xml",
                byte_length: Buffer.from(mediumSvgB64, "base64").length,
                availability: "available",
                text_fallback: "medium.svg",
              },
            ]),
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "read_attachment") {
        const b64 = req.artifact_id === "att-medium" ? mediumSvgB64 : hugeSvgB64;
        data = {
          artifact_id: req.artifact_id,
          offset: 0,
          total_bytes: Buffer.from(b64, "base64").length,
          media_type: "image/svg+xml",
          data_base64: b64,
        };
      } else if (req.type === "fs_read_image") {
        data = {
          rel_path: req.rel_path,
          mime: "image/svg+xml",
          size: Buffer.from(hugeSvgB64, "base64").length,
          data_base64: hugeSvgB64,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:img", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/");

  // 1. ImageViewer with 4000x3000 image displayed in split pane (fit scale <= 25%).
  const viewer = page.locator("[data-image-viewer]");
  await expect(viewer).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("[data-image-meta]")).toContainText("4000×3000");
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("Fit");
  await expect(page.locator("[data-img-zoom-out]")).toBeDisabled();

  // Pressing '-' in Fit mode must NOT enlarge to 75%.
  await viewer.focus();
  await page.keyboard.press("-");
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("Fit");

  // Zooming in from ~12-15% fit scale steps to 25% (NOT 125%).
  await page.locator("[data-img-zoom-in]").click();
  await expect(page.locator("[data-img-zoom-label]")).toHaveText("25%");

  // 2. ImageLightbox with 4000x3000 image (fit scale <= 25% at 1280x840).
  await page.locator("[data-prompt-image-thumb]").nth(0).click();
  await expect(page.locator("[data-image-lightbox]")).toBeVisible();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");
  await expect(page.locator("[data-lightbox-zoom-out]")).toBeDisabled();
  await page.keyboard.press("-");
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");
  await page.locator("[data-lightbox-zoom-in]").click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("25%");

  // 3. Navigate to 2000x1500 image (~40-50% fit scale) -> zoom-out enabled and steps down to 25% (not 75%).
  await page.locator("[data-image-lightbox-next]").click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("Fit");
  await expect(page.locator("[data-lightbox-zoom-out]")).toBeEnabled();
  await page.locator("[data-lightbox-zoom-out]").click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("25%");
  await expect(page.locator("[data-lightbox-zoom-out]")).toBeDisabled();

  // 4. Lightbox 100% button parity & non-transformed footer (sibling of .image-lightbox-stage).
  const footerInsideStage = await page.evaluate(() => {
    const stage = document.querySelector(".image-lightbox-stage");
    const footer = document.querySelector(".image-lightbox-footer");
    return Boolean(stage && footer && stage.contains(footer));
  });
  expect(footerInsideStage).toBe(false);

  const actualBtn = page.locator("[data-lightbox-actual]");
  await expect(actualBtn).toBeVisible();
  await expect(actualBtn).toHaveText("100%");
  await actualBtn.click();
  await expect(page.locator("[data-lightbox-zoom-label]")).toHaveText("100%");
  await expect(actualBtn).toHaveClass(/chosen/);

  await page.keyboard.press("Escape");
  await expect(page.locator("[data-image-lightbox]")).toHaveCount(0);
});

test("ImageLightbox active toolbar buttons resolve accent styling inside .shell and light mode preserves focus-ring/selection contrast", async ({
  page,
}) => {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [
            {
              id: "default",
              title: "Polytoken Default",
              source: "polytoken_builtin",
              tokens: {
                bg: "#181818",
                fg: "#dcdcdc",
                accent: "#78c8ff",
                sel: "#465a82",
                "focus-ring": "#142d5a",
                "prompt-sel": "#465a82",
              },
              dark_tokens: {
                bg: "#181818",
                fg: "#dcdcdc",
                accent: "#78c8ff",
                sel: "#465a82",
                "focus-ring": "#142d5a",
                "prompt-sel": "#465a82",
              },
              light_tokens: {
                bg: "#ffffff",
                box: "#eeeeee",
                fg: "#1e1e1e",
                accent: "#0064dc",
                sel: "#c7ddf7",
                "focus-ring": "#2678e4",
                "prompt-sel": "#c7ddf7",
              },
            },
          ],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: {
              theme: "default",
              theme_variant: "light",
              keymap_overrides: {},
              ssh_hosts: [],
            },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:img",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            makeTurnWithAttachments("turn-theme-check", [
              {
                attachment_id: "att-red",
                media_type: "image/png",
                byte_length: Buffer.from(RED_PNG_B64, "base64").length,
                availability: "available",
                text_fallback: "red.png",
              },
            ]),
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "read_attachment") {
        data = {
          artifact_id: req.artifact_id,
          offset: 0,
          total_bytes: Buffer.from(RED_PNG_B64, "base64").length,
          media_type: "image/png",
          data_base64: RED_PNG_B64,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:img", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  await expect(page.locator(".shell")).toHaveAttribute("data-variant", "light");

  // 1. Verify computed light-mode focus-ring & selection colors (not yellow #ffe696 or near-white #e1eeff).
  const lightThemeMetrics = await page.evaluate(() => {
    const shell = document.querySelector(".shell") as HTMLElement;
    const probe = document.createElement("div");
    probe.style.color = "var(--focus-ring)";
    probe.style.backgroundColor = "var(--sel)";
    probe.style.borderColor = "var(--prompt-sel)";
    shell.appendChild(probe);
    const cs = getComputedStyle(probe);
    const focusColor = cs.color;
    const selColor = cs.backgroundColor;
    const promptSelColor = cs.borderColor;
    probe.remove();

    const parseRgb = (str: string) => {
      const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
    };
    const luminance = (rgb: readonly [number, number, number]) => {
      const ch = rgb.map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const contrast = (a: readonly [number, number, number], b: readonly [number, number, number]) => {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };

    const focusRgb = parseRgb(focusColor);
    const selRgb = parseRgb(selColor);
    const promptSelRgb = parseRgb(promptSelColor);
    return {
      focusColor,
      selColor,
      promptSelColor,
      focusRgb,
      selRgb,
      promptSelRgb,
      focusVsWhite: focusRgb ? contrast(focusRgb, [255, 255, 255]) : 0,
      focusVsBox: focusRgb ? contrast(focusRgb, [238, 238, 238]) : 0,
    };
  });

  expect(lightThemeMetrics.focusVsWhite).toBeGreaterThanOrEqual(3.0);
  expect(lightThemeMetrics.focusVsBox).toBeGreaterThanOrEqual(3.0);
  // Soft blue accent tint: blue channel > green > red (not yellow where red > blue).
  expect(lightThemeMetrics.selRgb).not.toBeNull();
  expect(lightThemeMetrics.selRgb![2]).toBeGreaterThan(lightThemeMetrics.selRgb![0]);
  expect(lightThemeMetrics.promptSelRgb).toEqual(lightThemeMetrics.selRgb);

  // 2. Open ImageLightbox and verify it mounts inside .shell and active Fit / 100% / checkerboard buttons resolve accent styles.
  await page.locator("[data-prompt-image-thumb]").first().click();
  const lightbox = page.locator("[data-image-lightbox]");
  await expect(lightbox).toBeVisible();

  const mountedInShell = await page.evaluate(() => {
    const shell = document.querySelector(".shell");
    const lb = document.querySelector("[data-image-lightbox]");
    return Boolean(shell && lb && shell.contains(lb));
  });
  expect(mountedInShell).toBe(true);

  const readBtnColors = async (selector: string) =>
    page.locator(selector).evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        color: cs.color,
        borderColor: cs.borderTopColor,
        backgroundColor: cs.backgroundColor,
      };
    });

  // Fit and checkerboard are active initially; 100% is inactive.
  const fitActive = await readBtnColors("[data-lightbox-reset]");
  const checkerActive = await readBtnColors("[data-lightbox-checker]");
  const actualInactive = await readBtnColors("[data-lightbox-actual]");

  // Active Fit button must not fall back to the inactive white text / transparent background.
  expect(fitActive.color).not.toBe(actualInactive.color);
  expect(fitActive.borderColor).not.toBe(actualInactive.borderColor);
  expect(fitActive.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(checkerActive.borderColor).toBe(fitActive.borderColor);
  expect(checkerActive.backgroundColor).toBe(fitActive.backgroundColor);

  // Switch to 100% -> 100% gets the active accent styles, Fit reverts to inactive (wait for 120ms transition).
  const actualBtn = page.locator("[data-lightbox-actual]");
  const fitBtn = page.locator("[data-lightbox-reset]");
  await actualBtn.click();
  await expect(actualBtn).toHaveCSS("color", fitActive.color);
  await expect(actualBtn).toHaveCSS("border-top-color", fitActive.borderColor);
  await expect(actualBtn).toHaveCSS("background-color", fitActive.backgroundColor);
  await expect(fitBtn).toHaveCSS("color", actualInactive.color);

  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
});
