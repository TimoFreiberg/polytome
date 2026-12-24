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
