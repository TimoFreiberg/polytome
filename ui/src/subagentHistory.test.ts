import { describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "./bridge-contract";
import type { SubagentHistoryResponse } from "./responses";
import {
  fetchSubagentHistoryPages,
  mergeSubagentTranscriptItems,
} from "./subagentHistory";

function makeTurn(
  overrides: Partial<Extract<TranscriptItem, { kind: "turn" }>> & {
    turn_id: string;
  },
): Extract<TranscriptItem, { kind: "turn" }> {
  return {
    kind: "turn",
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: null,
    completion: { state: "completed_collapsed", duration_ms: 100 },
    ...overrides,
  };
}

describe("R79 #4: subagent history paging and cross-page turn merging", () => {
  it.each([undefined, false, true])(
    "reconciles standalone results after cache loss (error=%s)",
    async (is_error) => {
      const turn = makeTurn({
        turn_id: "p1",
        prompt_id: "p1",
        activity_groups: [
          {
            group_id: "original",
            kind: "read",
            label: "Read file",
            in_progress: true,
            items: [
              {
                tool_use_id: "tu",
                tool_name: "file_read",
                category: "read",
                status: "running",
                summary_label: "Read file",
                input_json: { path: "file" },
              },
            ],
          },
        ],
      });
      const initialItems = [turn, { ...turn, turn_id: "p2", prompt_id: "p2" }];
      const fetchPage = async (
        offset: number,
      ): Promise<SubagentHistoryResponse> => ({
        offset,
        message_count: 1,
        handle: "sub",
        status: "running",
        cumulative: false,
        items: [makeTurn({ turn_id: "p1", prompt_id: "p1" })],
        unmatched_tool_results: [
          {
            prompt_id: "p1",
            tool_use_id: "tu",
            is_error,
            output_text: "result",
          },
        ],
      });
      const page = await fetchSubagentHistoryPages(fetchPage, {
        initialItems,
        startOffset: 2,
      });
      expect(page.nextOffset).toBe(3);
      expect(page.items[0]).toMatchObject({
        activity_groups: [
          {
            group_id: "original",
            in_progress: false,
            items: [
              {
                ...turn.activity_groups[0]!.items[0],
                status: is_error ? "error" : "ok",
                output_text: "result",
              },
            ],
          },
        ],
      });
      expect(page.items[1]).toBe(initialItems[1]);
      expect(turn.activity_groups[0]!.items[0]!.status).toBe("running");
      const retry = await fetchSubagentHistoryPages(fetchPage, {
        initialItems: page.items,
        startOffset: 2,
      });
      expect(retry.items).toEqual(page.items);
    },
  );

  it.each([
    { flags: {}, output: "short", expected: "details" },
    { flags: { is_error: false }, output: "short", expected: "details" },
    { flags: { is_error: false }, output: "changed", expected: "details" },
    { flags: {}, output: "失敗例", expected: "失敗例" },
  ])(
    "preserves a failure across standalone duplicates ($flags, $output)",
    async ({ flags, output, expected }) => {
      const turn = makeTurn({
        turn_id: "p",
        activity_groups: [
          {
            group_id: "original",
            kind: "read",
            label: "Read file",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu",
                tool_name: "file_read",
                category: "read",
                status: "error",
                summary_label: "Read file",
                input_json: {},
                output_text: "details",
              },
            ],
          },
        ],
      });
      const page = await fetchSubagentHistoryPages(
        async (offset) => ({
          offset,
          message_count: 1,
          handle: "sub",
          status: "running",
          cumulative: false,
          items: [],
          unmatched_tool_results: [
            {
              prompt_id: "p",
              tool_use_id: "tu",
              output_text: output,
              ...flags,
            },
          ],
        }),
        { initialItems: [turn], startOffset: 2 },
      );
      expect(page.items[0]).toMatchObject({
        activity_groups: [
          { items: [{ status: "error", output_text: expected }] },
        ],
      });
      expect(turn.activity_groups[0]!.items[0]!.output_text).toBe("details");
    },
  );

  it("pages forward by raw message_count until truncated is false", async () => {
    const requestedOffsets: number[] = [];
    const pages: Record<number, SubagentHistoryResponse> = {
      0: {
        handle: "sub-1",
        status: "running",
        offset: 0,
        message_count: 100,
        truncated: true,
        items: [
          makeTurn({
            turn_id: "t1",
            prompt_id: "p1",
            user_prompt: { text: "Investigate bug" },
            pre_answer_prose: ["Checking files…"],
            final_answer_markdown: null,
          }),
        ],
      },
      100: {
        handle: "sub-1",
        status: "running",
        offset: 100,
        message_count: 100,
        truncated: true,
        items: [
          makeTurn({
            turn_id: "t1",
            prompt_id: "p1",
            activity_groups: [
              {
                group_id: "g1",
                kind: "read",
                label: "Read client.rs",
                in_progress: false,
                items: [
                  {
                    tool_use_id: "tu-1",
                    tool_name: "file_read",
                    category: "read",
                    status: "ok",
                    summary_label: "Read client.rs",
                    input_json: { path: "client.rs" },
                  },
                ],
              },
            ],
            final_answer_markdown: "Found root cause",
          }),
        ],
      },
      200: {
        handle: "sub-1",
        status: "completed",
        offset: 200,
        message_count: 25,
        truncated: false,
        items: [
          makeTurn({
            turn_id: "t2",
            prompt_id: "p2",
            user_prompt: { text: "Verify fix" },
            final_answer_markdown: "All tests pass",
          }),
        ],
      },
    };

    const result = await fetchSubagentHistoryPages(async (offset) => {
      requestedOffsets.push(offset);
      return pages[offset]!;
    });

    expect(requestedOffsets).toEqual([0, 100, 200]);
    expect(result.nextOffset).toBe(225);
    expect(result.truncated).toBe(false);
    expect(result.pagesFetched).toBe(3);
    expect(result.items).toHaveLength(2);
    const t1 = result.items[0] as Extract<TranscriptItem, { kind: "turn" }>;
    expect(t1.turn_id).toBe("t1");
    expect(t1.user_prompt?.text).toBe("Investigate bug");
    expect(t1.pre_answer_prose).toEqual(["Checking files…"]);
    expect(t1.activity_groups).toHaveLength(1);
    expect(t1.final_answer_markdown).toBe("Found root cause");

    // Subsequent poll starts at nextOffset (225) instead of re-polling page 0.
    const pollOffsets: number[] = [];
    const polled = await fetchSubagentHistoryPages(
      async (offset) => {
        pollOffsets.push(offset);
        return {
          handle: "sub-1",
          status: "completed",
          offset,
          message_count: 5,
          truncated: false,
          items: [
            makeTurn({
              turn_id: "t3",
              prompt_id: "p3",
              final_answer_markdown: "Done!",
            }),
          ],
        };
      },
      {
        initialItems: result.items,
        startOffset: result.nextOffset,
      },
    );
    expect(pollOffsets).toEqual([225]);
    expect(polled.nextOffset).toBe(230);
    expect(polled.items).toHaveLength(3);
  });

  it("stops immediately when server reports truncated=true without advancing message_count", async () => {
    const fetchPage = vi.fn(async (offset: number): Promise<SubagentHistoryResponse> => ({
      handle: "sub-stuck",
      status: "running",
      offset,
      message_count: 0,
      truncated: true,
      items: [],
    }));

    const result = await fetchSubagentHistoryPages(fetchPage);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(result.pagesFetched).toBe(1);
    expect(result.nextOffset).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.nonAdvancing).toBe(true);
  });

  it("enforces bounded maxPages guard even when server keeps advancing with truncated=true and allows continuing from nextOffset", async () => {
    const fetchPage = vi.fn(async (offset: number): Promise<SubagentHistoryResponse> => ({
      handle: "sub-huge",
      status: "completed",
      offset,
      message_count: 10,
      truncated: offset < 50,
      cumulative: true,
      items: [
        makeTurn({
          turn_id: "t1",
          prompt_id: "p1",
          pre_answer_prose: [`Loaded through ${offset + 10}`],
          final_answer_markdown: offset >= 50 ? "Complete" : null,
        }),
      ],
    }));

    const first = await fetchSubagentHistoryPages(fetchPage, { maxPages: 4 });
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(first.pagesFetched).toBe(4);
    expect(first.nextOffset).toBe(40);
    expect(first.truncated).toBe(true);
    expect(first.nonAdvancing).toBe(false);

    // Continuing from saved nextOffset fetches the remaining pages without resetting to 0.
    const continued = await fetchSubagentHistoryPages(fetchPage, {
      initialItems: first.items,
      startOffset: first.nextOffset,
      maxPages: 4,
    });
    expect(fetchPage).toHaveBeenCalledTimes(6);
    expect(continued.pagesFetched).toBe(2);
    expect(continued.nextOffset).toBe(60);
    expect(continued.truncated).toBe(false);
    expect(continued.nonAdvancing).toBe(false);
    const turn = continued.items[0] as Extract<TranscriptItem, { kind: "turn" }>;
    expect(turn.pre_answer_prose).toEqual(["Loaded through 60"]);
    expect(turn.final_answer_markdown).toBe("Complete");
  });

  it("replaces items directly when backend returns cumulative single-reducer projections", async () => {
    const pages: Record<number, SubagentHistoryResponse> = {
      0: {
        handle: "sub-cum",
        status: "running",
        offset: 0,
        message_count: 2,
        truncated: true,
        cumulative: true,
        items: [
          makeTurn({
            turn_id: "t1",
            prompt_id: "p1",
            pre_answer_prose: ["Checking"],
            final_answer_markdown: null,
          }),
        ],
      },
      2: {
        handle: "sub-cum",
        status: "completed",
        offset: 2,
        message_count: 2,
        truncated: false,
        cumulative: true,
        items: [
          makeTurn({
            turn_id: "t1",
            prompt_id: "p1",
            pre_answer_prose: ["Checking"],
            final_answer_markdown: "Done",
          }),
        ],
      },
    };

    const result = await fetchSubagentHistoryPages(async (offset) => pages[offset]!);
    expect(result.truncated).toBe(false);
    expect(result.nonAdvancing).toBe(false);
    expect(result.nextOffset).toBe(4);
    const turn = result.items[0] as Extract<TranscriptItem, { kind: "turn" }>;
    expect(turn.pre_answer_prose).toEqual(["Checking"]);
    expect(turn.final_answer_markdown).toBe("Done");
  });

  it("disambiguates colliding page-local activity group IDs so unrelated groups never merge or reorder prose", () => {
    const page1: TranscriptItem[] = [
      makeTurn({
        turn_id: "t1",
        prompt_id: "p1",
        pre_answer_prose: ["Before first tool"],
        content_order: [{ prose_index: 0 }, { group_id: "grp-t1-0" }],
        activity_groups: [
          {
            group_id: "grp-t1-0",
            kind: "read",
            label: "Read a.rs",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu-1",
                tool_name: "file_read",
                category: "read",
                status: "ok",
                summary_label: "Read a.rs",
                input_json: { path: "a.rs" },
              },
            ],
          },
        ],
        final_answer_markdown: "Intervening prose between groups",
      }),
    ];

    const page2: TranscriptItem[] = [
      makeTurn({
        turn_id: "t1",
        prompt_id: "p1",
        pre_answer_prose: [],
        content_order: [{ group_id: "grp-t1-0" }],
        activity_groups: [
          {
            group_id: "grp-t1-0",
            kind: "edit",
            label: "Edit b.rs",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu-2",
                tool_name: "file_edit_search_replace",
                category: "edit",
                status: "ok",
                summary_label: "Edit b.rs",
                input_json: { path: "b.rs" },
              },
            ],
          },
        ],
        final_answer_markdown: "Final summary",
      }),
    ];

    const merged = mergeSubagentTranscriptItems(page1, page2);
    expect(merged).toHaveLength(1);
    const turn = merged[0] as Extract<TranscriptItem, { kind: "turn" }>;
    expect(turn.pre_answer_prose).toEqual([
      "Before first tool",
      "Intervening prose between groups",
    ]);
    expect(turn.activity_groups).toHaveLength(2);
    expect(turn.activity_groups[0]?.group_id).toBe("grp-t1-0");
    expect(turn.activity_groups[0]?.label).toBe("Read a.rs");
    expect(turn.activity_groups[0]?.items.map((i) => i.tool_use_id)).toEqual([
      "tu-1",
    ]);
    expect(turn.activity_groups[1]?.group_id).not.toBe("grp-t1-0");
    expect(turn.activity_groups[1]?.label).toBe("Edit b.rs");
    expect(turn.activity_groups[1]?.items.map((i) => i.tool_use_id)).toEqual([
      "tu-2",
    ]);
    expect(turn.content_order).toEqual([
      { prose_index: 0 },
      { group_id: "grp-t1-0" },
      { prose_index: 1 },
      { group_id: turn.activity_groups[1]!.group_id },
    ]);
    expect(turn.final_answer_markdown).toBe("Final summary");
  });

  it("merges cross-page turns cleanly, shifting content_order prose indices and deduplicating tools/markers", () => {
    const page1: TranscriptItem[] = [
      {
        kind: "lifecycle_marker",
        id: "m1",
        marker_type: "model_switch",
        label: "Switched model",
      },
      makeTurn({
        turn_id: "t1",
        prompt_id: "p1",
        pre_answer_prose: ["Step 1"],
        content_order: [{ prose_index: 0 }, { group_id: "g1" }],
        activity_groups: [
          {
            group_id: "g1",
            kind: "shell",
            label: "Run tests",
            in_progress: true,
            items: [
              {
                tool_use_id: "tu-1",
                tool_name: "shell_exec",
                category: "shell",
                status: "running",
                summary_label: "cargo test",
                input_json: { cmd: "cargo test" },
              },
            ],
          },
        ],
        final_answer_markdown: "Intermediate summary",
      }),
    ];

    const page2: TranscriptItem[] = [
      {
        kind: "lifecycle_marker",
        id: "m1",
        marker_type: "model_switch",
        label: "Switched model",
      },
      makeTurn({
        turn_id: "t1",
        prompt_id: "p1",
        pre_answer_prose: ["Step 2"],
        content_order: [{ group_id: "g1" }, { prose_index: 0 }, { group_id: "g2" }],
        activity_groups: [
          {
            group_id: "g1",
            kind: "shell",
            label: "Run tests",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu-1",
                tool_name: "shell_exec",
                category: "shell",
                status: "ok",
                summary_label: "cargo test",
                input_json: { cmd: "cargo test" },
                output_text: "ok",
              },
            ],
          },
          {
            group_id: "g2",
            kind: "edit",
            label: "Edit client.rs",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu-2",
                tool_name: "file_edit_search_replace",
                category: "edit",
                status: "ok",
                summary_label: "Edit client.rs",
                input_json: {},
              },
            ],
          },
        ],
        final_answer_markdown: "Final answer",
      }),
    ];

    const merged = mergeSubagentTranscriptItems(page1, page2);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.kind).toBe("lifecycle_marker");
    const turn = merged[1] as Extract<TranscriptItem, { kind: "turn" }>;
    expect(turn.pre_answer_prose).toEqual([
      "Step 1",
      "Intermediate summary",
      "Step 2",
    ]);
    expect(turn.content_order).toEqual([
      { prose_index: 0 },
      { group_id: "g1" },
      { prose_index: 1 },
      { prose_index: 2 },
      { group_id: "g2" },
    ]);
    expect(turn.activity_groups).toHaveLength(2);
    expect(turn.activity_groups[0]?.items).toHaveLength(1);
    expect(turn.activity_groups[0]?.items[0]?.status).toBe("ok");
    expect(turn.activity_groups[0]?.in_progress).toBe(false);
    expect(turn.final_answer_markdown).toBe("Final answer");
  });

  it("preserves existing items intact when backend returns unchanged=true with empty items on an empty poll", async () => {
    const initialItems: TranscriptItem[] = [
      makeTurn({
        turn_id: "t1",
        prompt_id: "p1",
        pre_answer_prose: ["Working…"],
        final_answer_markdown: "Done",
      }),
    ];

    const emptyPoll = await fetchSubagentHistoryPages(
      async (offset) => ({
        handle: "sub-unchanged",
        status: "running",
        offset,
        message_count: 0,
        truncated: false,
        cumulative: true,
        unchanged: true,
        items: [],
      }),
      {
        initialItems,
        startOffset: 6,
      },
    );

    expect(emptyPoll.items).toEqual(initialItems);
    expect(emptyPoll.nextOffset).toBe(6);
    expect(emptyPoll.truncated).toBe(false);
    expect(emptyPoll.nonAdvancing).toBe(false);
    expect(emptyPoll.pagesFetched).toBe(1);

    // Subsequent poll with new messages (unchanged=false) replaces cumulative items normally.
    const updatedPoll = await fetchSubagentHistoryPages(
      async (offset) => ({
        handle: "sub-unchanged",
        status: "completed",
        offset,
        message_count: 2,
        truncated: false,
        cumulative: true,
        unchanged: false,
        items: [
          ...initialItems,
          makeTurn({
            turn_id: "t2",
            prompt_id: "p2",
            final_answer_markdown: "Follow-up complete",
          }),
        ],
      }),
      {
        initialItems: emptyPoll.items,
        startOffset: emptyPoll.nextOffset,
      },
    );

    expect(updatedPoll.items).toHaveLength(2);
    expect(updatedPoll.nextOffset).toBe(8);
  });
});
