import { describe, expect, it } from "vitest";
import {
  archiveRiskItems,
  archiveRiskPopoverText,
  archiveRiskToastText,
  needsArchiveConfirm,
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
    expect(needsArchiveConfirm(makeSession({ busy: true }))).toBe(true);
    expect(needsArchiveConfirm(makeSession({ waiting: true }))).toBe(true);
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
