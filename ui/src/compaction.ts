import type { CompactionStatus } from "./bridge-contract";

export function compactionDetail(status: CompactionStatus | undefined, detail: unknown) {
  const data = detail as { summary?: unknown; compaction_id?: unknown } | null;
  const id = status?.compaction_id ?? data?.compaction_id;
  const tags: string[] = [];
  let text = typeof data?.summary === "string" && data.summary.trim()
    ? data.summary : "Earlier messages were summarized into working context.";
  let note = "";
  let meta = "";
  if (status?.state === "completed") {
    const { before_pct, after_pct, preserved_files_count: files, todos_count: todos } = status;
    if (before_pct != null && after_pct != null) meta = `${before_pct}% → ${after_pct}%`;
    if (files != null) tags.push(`${files} preserved file${files === 1 ? "" : "s"}`);
    if (todos != null) tags.push(`${todos} todo${todos === 1 ? "" : "s"}`);
  } else if (status && "reason" in status && status.reason) {
    text = status.reason;
    if (status.state === "failed") {
      meta = text.split("\n")[0];
      note = status.auto_retry
        ? "Automatic retry is enabled for threshold compaction."
        : "You can retry with /compact or continue the conversation.";
    }
  }
  if (typeof id === "string" && id) tags.push(id.slice(0, 8));
  return { text, meta, tags, note };
}
