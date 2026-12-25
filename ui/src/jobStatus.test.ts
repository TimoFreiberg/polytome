import { describe, expect, it } from "vitest";
import { isActiveJobStatus, overviewJobGroup } from "./jobStatus";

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
      expect(overviewJobGroup(status)).toBe("visible");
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

describe("overviewJobGroup", () => {
  it("counts failures and timeouts separately from other terminal jobs", () => {
    for (const status of ["Failed", "error", "errored", "timed_out", "timeout"]) {
      expect(overviewJobGroup(status)).toBe("failed");
    }
    for (const status of [
      "completed", "succeeded", "success", "done", "cancelled", "canceled",
      "killed", "exited", "stopped", "terminated",
    ]) {
      expect(overviewJobGroup(status)).toBe("finished");
    }
  });

  it("keeps unexpected statuses inspectable", () => {
    expect(overviewJobGroup("")).toBe("visible");
    expect(overviewJobGroup("new_status")).toBe("visible");
  });
});
