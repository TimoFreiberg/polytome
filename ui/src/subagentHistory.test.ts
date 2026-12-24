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
  });

  it("enforces bounded maxPages guard even when server keeps advancing with truncated=true", async () => {
    const fetchPage = vi.fn(async (offset: number): Promise<SubagentHistoryResponse> => ({
      handle: "sub-huge",
      status: "running",
      offset,
      message_count: 10,
      truncated: true,
      items: [],
    }));

    const result = await fetchSubagentHistoryPages(fetchPage, { maxPages: 4 });
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(result.pagesFetched).toBe(4);
    expect(result.nextOffset).toBe(40);
    expect(result.truncated).toBe(true);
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
});
