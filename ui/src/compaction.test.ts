import { describe, expect, it } from "vitest";
import { compactionDetail } from "./compaction";

const base = {
  compaction_id: "cmp-12345678",
  started_at_ms: 100,
  elapsed_ms: 3000,
  before_pct: 78,
};

describe("compaction disclosures", () => {
  it("uses summary prose and handles missing usage and zero counts", () => {
    const result = compactionDetail({
      ...base, state: "completed", after_pct: null,
      preserved_files_count: 1, todos_count: 0,
    }, { summary: "Kept decisions." });
    expect(result.text).toBe("Kept decisions.");
    expect(result.tags).toEqual(["1 preserved file", "0 todos", "cmp-1234"]);
    expect(result.meta).toBe("");
  });

  it("keeps the full failure detail and distinguishes manual retry", () => {
    const reason = "Timeout\nNo provider response.";
    const failed = { ...base, state: "failed" as const, reason, auto_retry: false };
    expect(compactionDetail(failed, null)).toMatchObject({
      text: reason, meta: "Timeout", note: expect.stringContaining("/compact"),
    });
    expect(compactionDetail({ ...failed, auto_retry: true }, null).note).toContain("Automatic retry");
  });
});
