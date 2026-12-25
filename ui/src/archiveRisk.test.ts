import { describe, expect, it } from "vitest";
import {
  archiveRiskItems,
  archiveRiskPopoverText,
  archiveRiskToastText,
  formatArchiveRiskPopoverText,
  formatArchiveRiskToastText,
  hasUnwarnedActiveWork,
  hasUnwarnedArchiveRisk,
  isSessionTurnInFlight,
  isSessionWorking,
  narrowArchiveActiveWork,
  needsArchiveConfirm,
  revokeArchiveActiveWork,
  snapshotArchiveRisk,
  type Session,
} from "./model";

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "local:s1",
    title: "Test session",
    project: "atlas",
    host: "local",
    running: true,
    attachments: [],
    ...overrides,
  };
}

describe("needsArchiveConfirm", () => {
  it("allows genuinely idle daemons and non-launching drafts to archive immediately", () => {
    expect(needsArchiveConfirm(makeSession())).toBe(false);
    expect(
      needsArchiveConfirm(makeSession({ isDraft: true, launching: false })),
    ).toBe(false);
  });

  it("requires confirmation for active turns, pending interviews, jobs, services, and unverified daemons", () => {
    expect(needsArchiveConfirm(makeSession({ turnInFlight: true }))).toBe(true);
    expect(needsArchiveConfirm(makeSession({ hasActiveJobs: true }))).toBe(true);
    expect(needsArchiveConfirm(makeSession({ busy: true }))).toBe(true);
    expect(needsArchiveConfirm(makeSession({ waiting: true }))).toBe(true);
    expect(isSessionTurnInFlight(makeSession({ turnInFlight: true }))).toBe(true);
    expect(
      isSessionTurnInFlight(
        makeSession({ turnInFlight: false, hasActiveJobs: true, busy: true }),
      ),
    ).toBe(false);
    expect(
      isSessionWorking(
        makeSession({ turnInFlight: false, hasActiveJobs: true, busy: true }),
      ),
    ).toBe(true);
    expect(
      needsArchiveConfirm(
        makeSession({
          requiresArchiveConfirm: true,
          risk: ["1 running job"],
        }),
      ),
    ).toBe(true);
    expect(
      needsArchiveConfirm(
        makeSession({
          requiresArchiveConfirm: true,
          risk: ["1 active service"],
        }),
      ),
    ).toBe(true);
    expect(
      needsArchiveConfirm(
        makeSession({
          requiresArchiveConfirm: true,
          risk: ["inaccessible daemon (active work unverified)"],
        }),
      ),
    ).toBe(true);
    expect(
      needsArchiveConfirm(makeSession({ isDraft: true, launching: true })),
    ).toBe(true);
  });
});

describe("archive risk copy", () => {
  it("describes concrete work at risk in both popover and toast", () => {
    const activeTurn = makeSession({
      turnInFlight: true,
      risk: ["active turn"],
    });
    expect(archiveRiskPopoverText(activeTurn)).toBe(
      "Stops active turn — confirm?",
    );
    expect(archiveRiskToastText(activeTurn, "")).toBe(
      "Stop and archive “Test session”? This stops active turn.",
    );

    const jobOnly = makeSession({
      requiresArchiveConfirm: true,
      risk: ["1 running job"],
    });
    expect(archiveRiskPopoverText(jobOnly)).toBe(
      "Stops 1 running job — confirm?",
    );

    const serviceOnly = makeSession({
      requiresArchiveConfirm: true,
      risk: ["1 active service"],
    });
    expect(archiveRiskPopoverText(serviceOnly)).toBe(
      "Stops 1 active service — confirm?",
    );

    const waitingOnly = makeSession({ waiting: true });
    expect(archiveRiskPopoverText(waitingOnly)).toBe(
      "Stops pending interview — confirm?",
    );
    expect(archiveRiskToastText(waitingOnly, "unsaved edits in a.ts")).toBe(
      "Stop and archive “Test session”? This stops pending interview and discards unsaved edits in a.ts.",
    );
  });

  it("explicitly describes uncertainty when daemon state could not be verified", () => {
    const inaccessible = makeSession({
      requiresArchiveConfirm: true,
      risk: ["inaccessible daemon (active work unverified)"],
    });
    expect(archiveRiskItems(inaccessible)).toEqual({
      items: [],
      unverified: true,
    });
    expect(archiveRiskPopoverText(inaccessible)).toBe(
      "Daemon state unverified — confirm?",
    );
    expect(archiveRiskToastText(inaccessible, "")).toBe(
      "Stop and archive “Test session”? Daemon state could not be verified; active work may be stopped.",
    );

    const unknownReason = makeSession({ requiresArchiveConfirm: true });
    expect(archiveRiskPopoverText(unknownReason)).toBe(
      "Daemon state unverified — confirm?",
    );
  });

  it("surfaces both cached concrete risk and uncertainty when live verification fails", () => {
    const cachedJobUnverified = makeSession({
      requiresArchiveConfirm: true,
      risk: ["1 running job", "inaccessible daemon (active work unverified)"],
    });
    expect(archiveRiskItems(cachedJobUnverified)).toEqual({
      items: ["1 running job"],
      unverified: true,
    });
    expect(archiveRiskPopoverText(cachedJobUnverified)).toBe(
      "Stops 1 running job (state unverified) — confirm?",
    );
    expect(archiveRiskToastText(cachedJobUnverified, "")).toBe(
      "Stop and archive “Test session”? This stops 1 running job (daemon state could not be verified).",
    );
    expect(
      archiveRiskToastText(cachedJobUnverified, "unsaved edits in a.ts"),
    ).toBe(
      "Stop and archive “Test session”? This stops 1 running job (daemon state could not be verified) and discards unsaved edits in a.ts.",
    );

    const inferredWaitingUnverified = makeSession({
      waiting: true,
      requiresArchiveConfirm: true,
      risk: ["inaccessible daemon (active work unverified)"],
    });
    expect(archiveRiskItems(inferredWaitingUnverified)).toEqual({
      items: ["pending interview"],
      unverified: true,
    });
    expect(archiveRiskPopoverText(inferredWaitingUnverified)).toBe(
      "Stops pending interview (state unverified) — confirm?",
    );
    expect(archiveRiskToastText(inferredWaitingUnverified, "")).toBe(
      "Stop and archive “Test session”? This stops pending interview (daemon state could not be verified).",
    );
  });
});

describe("archive risk snapshots and escalation checks", () => {
  it("snapshots plain values decoupled from later mutations", () => {
    const risk = ["1 running job"];
    const dirty = ["a.ts"];
    const s = makeSession({ requiresArchiveConfirm: true, risk });
    const snap = snapshotArchiveRisk(s, dirty);
    risk.push("active turn");
    dirty.push("b.ts");
    expect(snap).toEqual({
      activeRisk: true,
      items: ["1 running job"],
      unverified: false,
      dirtyFiles: ["a.ts"],
    });
    expect(formatArchiveRiskPopoverText(snap)).toBe(
      "Stops 1 running job — confirm?",
    );
  });

  it("treats newly observed active work after a dirty-only arm as unwarned", () => {
    const warned = snapshotArchiveRisk(makeSession(), ["notes.ts"]);
    const now = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["notes.ts"],
    );
    expect(warned.activeRisk).toBe(false);
    expect(hasUnwarnedActiveWork(warned, now)).toBe(true);
    expect(hasUnwarnedArchiveRisk(warned, now)).toBe(true);
  });

  it("flags new risk items, newly unverified state, or newly dirtied files", () => {
    const warnedJob = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["a.ts"],
    );
    const sameJob = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["a.ts"],
    );
    const addedTurn = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["1 running job", "active turn"],
      }),
      ["a.ts"],
    );
    const becameUnverified = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["1 running job", "inaccessible daemon (active work unverified)"],
      }),
      ["a.ts"],
    );
    const addedDirty = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["a.ts", "b.ts"],
    );
    const clearedWork = snapshotArchiveRisk(makeSession(), ["a.ts"]);

    expect(hasUnwarnedArchiveRisk(warnedJob, sameJob)).toBe(false);
    expect(hasUnwarnedActiveWork(warnedJob, addedTurn)).toBe(true);
    expect(hasUnwarnedActiveWork(warnedJob, becameUnverified)).toBe(true);
    expect(hasUnwarnedActiveWork(warnedJob, addedDirty)).toBe(false);
    expect(hasUnwarnedArchiveRisk(warnedJob, addedDirty)).toBe(true);
    expect(hasUnwarnedActiveWork(warnedJob, clearedWork)).toBe(false);
    expect(hasUnwarnedArchiveRisk(warnedJob, clearedWork)).toBe(false);
  });

  it("revokes armed active-work permission while keeping dirty-file consent so returning work re-arms", () => {
    const warned = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["src/plan.ts"],
    );
    const revoked = revokeArchiveActiveWork(warned);
    expect(revoked).toEqual({
      activeRisk: false,
      items: [],
      unverified: false,
      dirtyFiles: ["src/plan.ts"],
    });

    const clearedNow = snapshotArchiveRisk(makeSession(), ["src/plan.ts"]);
    expect(hasUnwarnedActiveWork(revoked, clearedNow)).toBe(false);
    expect(hasUnwarnedArchiveRisk(revoked, clearedNow)).toBe(false);

    const returningJob = snapshotArchiveRisk(
      makeSession({ requiresArchiveConfirm: true, risk: ["1 running job"] }),
      ["src/plan.ts"],
    );
    expect(hasUnwarnedActiveWork(revoked, returningJob)).toBe(true);
    expect(hasUnwarnedArchiveRisk(revoked, returningJob)).toBe(true);
  });

  it("treats a second dirty file with the same basename as unwarned risk", () => {
    const warned = snapshotArchiveRisk(makeSession(), ["src/index.ts"]);
    const secondSameBasename = snapshotArchiveRisk(makeSession(), [
      "src/index.ts",
      "tests/index.ts",
    ]);
    expect(hasUnwarnedActiveWork(warned, secondSameBasename)).toBe(false);
    expect(hasUnwarnedArchiveRisk(warned, secondSameBasename)).toBe(true);
  });

  it("narrows armed active-work consent to surviving items only without adding new ones", () => {
    const warned = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["1 active service", "1 running job"],
      }),
      ["src/plan.ts"],
    );
    const serviceOnly = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["1 active service", "active turn"],
      }),
      [],
    );
    const narrowed = narrowArchiveActiveWork(warned, serviceOnly);
    expect(narrowed).toEqual({
      activeRisk: true,
      items: ["1 active service"],
      unverified: false,
      dirtyFiles: ["src/plan.ts"],
    });
    expect(formatArchiveRiskToastText("Service Job Bounce", warned)).toBe(
      "Stop and archive “Service Job Bounce”? This stops 1 active service, 1 running job and discards unsaved edits in plan.ts.",
    );
    expect(formatArchiveRiskToastText("Service Job Bounce", narrowed)).toBe(
      "Stop and archive “Service Job Bounce”? This stops 1 active service and discards unsaved edits in plan.ts.",
    );

    // Returning job alongside the continuing service is NOT re-added to consent
    // and must be treated as unwarned active work.
    const jobReturned = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["1 active service", "1 running job"],
      }),
      ["src/plan.ts"],
    );
    expect(narrowArchiveActiveWork(narrowed, jobReturned)).toBe(narrowed);
    expect(hasUnwarnedActiveWork(narrowed, jobReturned)).toBe(true);
    expect(hasUnwarnedArchiveRisk(narrowed, jobReturned)).toBe(true);

    // Clearing all warned items clears activeRisk even if an unwarned item is active.
    const replacedWork = snapshotArchiveRisk(
      makeSession({
        requiresArchiveConfirm: true,
        risk: ["active turn"],
      }),
      [],
    );
    const clearedToDirtyOnly = narrowArchiveActiveWork(narrowed, replacedWork);
    expect(clearedToDirtyOnly).toEqual({
      activeRisk: false,
      items: [],
      unverified: false,
      dirtyFiles: ["src/plan.ts"],
    });
    expect(
      formatArchiveRiskToastText("Service Job Bounce", clearedToDirtyOnly),
    ).toBe(
      "Archive “Service Job Bounce”? This discards unsaved edits in plan.ts.",
    );
  });
});
