const ACTIVE_JOB_STATUSES = new Set([
  "running",
  "queued",
  "reserved",
  "pending",
  "starting",
  "reconnecting",
  "in_progress",
  "stopping",
]);

export function isActiveJobStatus(status: string | undefined): boolean {
  return !!status && ACTIVE_JOB_STATUSES.has(status.trim().toLowerCase());
}

// Keep the union in sync with pt-core's job_status_is_terminal.
const FAILED_JOB_STATUSES = new Set([
  "failed", "error", "errored", "timed_out", "timeout",
]);
const FINISHED_JOB_STATUSES = new Set([
  "completed", "succeeded", "success", "done",
  "cancelled", "canceled", "stopped", "killed", "exited", "terminated",
]);

export function overviewJobGroup(status: string): "visible" | "failed" | "finished" {
  if (!status || isActiveJobStatus(status)) return "visible";
  const normalized = status.trim().toLowerCase();
  if (FAILED_JOB_STATUSES.has(normalized)) return "failed";
  // Keep future daemon states inspectable alongside running jobs.
  return FINISHED_JOB_STATUSES.has(normalized) ? "finished" : "visible";
}
