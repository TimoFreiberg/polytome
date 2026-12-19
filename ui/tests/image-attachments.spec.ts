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

async function setupMock(
  page: Page,
  opts: {
    turns: unknown[];
    attachments?: Record<string, { media_type: string; data_base64: string }>;
  },
) {
  const requestedArtifacts: string[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "read_attachment") {
        requestedArtifacts.push(req.artifact_id);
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
          dev_ui_feedback_enabled: false,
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

test("FR #2: renders persisted user prompt images via read_attachment with fallbacks and lightbox", async ({
  page,
}) => {
  const { requestedArtifacts } = await setupMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "turn-img-1",
        generation: 1,
        prompt_id: "p-img-1",
        user_prompt: {
          text: "Compare these two screenshots",
          images_count: 4,
          attachments: [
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
              byte_length: 68,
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
          ],
        },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: "Both look good.",
        completion: {
          state: "completed_collapsed",
          duration_ms: 400,
        },
        started_at_ms: Date.now() - 2000,
        ended_at_ms: Date.now() - 1600,
      },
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
  expect(requestedArtifacts).not.toContain("att-unsafe");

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

test("FR #18: composer thumbnail opens fullscreen lightbox and only X button removes image", async ({
  page,
}) => {
  await setupMock(page, { turns: [] });
  await page.goto("/");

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

  // Click thumbnail preview button -> opens lightbox, does NOT delete image.
  await thumbs.nth(0).locator("[data-composer-image-preview]").click();
  const lightbox = page.locator("[data-image-lightbox]");
  await expect(lightbox).toBeVisible();
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "1 / 2",
  );
  await expect(thumbs).toHaveCount(2);

  // ArrowRight navigates to second image; backdrop click closes lightbox.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("[data-image-lightbox-counter]")).toHaveText(
    "2 / 2",
  );
  await lightbox.click({ position: { x: 8, y: 8 } });
  await expect(lightbox).toHaveCount(0);
  await expect(thumbs).toHaveCount(2);

  // Clicking the sibling X remove button deletes only that image without opening lightbox.
  await thumbs.nth(0).locator('[title="Remove image"]').click();
  await expect(thumbs).toHaveCount(1);
  await expect(lightbox).toHaveCount(0);
});
