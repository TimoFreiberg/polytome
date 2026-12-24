import { describe, expect, it } from "vitest";
import { isActiveJobStatus } from "./jobStatus";

describe("isActiveJobStatus", () => {
  it("recognizes all active job statuses case-insensitively", () => {
    for (const status of [
      "running",
      "queued",
      "reserved",
      "pending",
      "starting",
      "reconnecting",
      "in_progress",
      "stopping",
      "RUNNING",
      "Starting",
      " stopping ",
    ]) {
      expect(isActiveJobStatus(status)).toBe(true);
    }
  });

  it("returns false for terminal and missing statuses", () => {
    for (const status of [
      "completed",
      "failed",
      "cancelled",
      "canceled",
      "done",
      "",
      undefined,
    ]) {
      expect(isActiveJobStatus(status)).toBe(false);
    }
  });
});
