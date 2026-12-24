import { describe, expect, it } from "vitest";
import type { PendingInterrogative } from "./bridge-contract";
import {
  createEmptyInterviewDraft,
  interviewDraftStoreKey,
  interviewRequestFingerprint,
  restoreInterviewDraft,
} from "./drafts";
import {
  KEYBOARD_GRACE_MS,
  interviewPlanLabel,
  interviewPromptTitle,
  isFocusInEmptyComposer,
  isFocusInOverview,
  isFocusUnowned,
  nextScopeOptionIndex,
  shouldAutoFocusInterview,
} from "./interviewHelpers";

function makeQuestionRequest(
  overrides: Partial<PendingInterrogative> = {},
): PendingInterrogative {
  return {
    id: "req:1:alpha",
    kind: "ask_user_question",
    question: "Pick a target",
    payload: {
      questions: [
        {
          id: "q1",
          question: "Target environment?",
          mode: "single_select",
          allow_free_text: false,
          options: [
            { id: "opt-a", label: "Staging" },
            { id: "opt-b", label: "Prod" },
          ],
        },
        {
          id: "q2",
          question: "Extra notes",
          mode: "text",
        },
      ],
    },
    ...overrides,
  };
}

describe("Interview draft keying, fingerprinting, and validation (H5, M10, M11)", () => {
  it("serializes session and request IDs containing colons safely for live.ts hydration", () => {
    const key = interviewDraftStoreKey("local:sess:1", "req:colon:42");
    expect(key.startsWith("[")).toBe(true);
    expect(JSON.parse(key)).toEqual(["local:sess:1", "req:colon:42"]);
  });

  it("changes fingerprint when question IDs, modes, option IDs, or non-question prompts change", () => {
    const base = makeQuestionRequest();
    const fpBase = interviewRequestFingerprint(base);

    const changedOption = makeQuestionRequest({
      payload: {
        questions: [
          {
            id: "q1",
            question: "Target environment?",
            mode: "single_select",
            allow_free_text: false,
            options: [
              { id: "opt-a", label: "Staging" },
              { id: "opt-c", label: "Canary" },
            ],
          },
          { id: "q2", question: "Extra notes", mode: "text" },
        ],
      },
    });
    expect(interviewRequestFingerprint(changedOption)).not.toBe(fpBase);

    const changedMode = makeQuestionRequest({
      payload: {
        questions: [
          {
            id: "q1",
            question: "Target environment?",
            mode: "multi_select",
            allow_free_text: false,
            options: [
              { id: "opt-a", label: "Staging" },
              { id: "opt-b", label: "Prod" },
            ],
          },
          { id: "q2", question: "Extra notes", mode: "text" },
        ],
      },
    });
    expect(interviewRequestFingerprint(changedMode)).not.toBe(fpBase);

    const planA: PendingInterrogative = {
      id: "plan-1",
      kind: "plan_handoff",
      payload: { plan_text: "Step 1: migrate" },
    };
    const planB: PendingInterrogative = {
      id: "plan-1",
      kind: "plan_handoff",
      payload: { plan_text: "Step 1: rollback" },
    };
    expect(interviewRequestFingerprint(planA)).not.toBe(
      interviewRequestFingerprint(planB),
    );
  });

  it("ignores incompatible or un-fingerprinted drafts including feedback", () => {
    const req = makeQuestionRequest();
    const legacy = {
      index: 1,
      answers: [
        { question_id: "q1", selected_option_ids: ["opt-a"], free_text: null },
        { question_id: "q2", selected_option_ids: [], free_text: "stale" },
      ],
      feedback: "stale feedback",
    };
    const restored = restoreInterviewDraft(legacy, req);
    expect(restored.index).toBe(0);
    expect(restored.answers[0].selected_option_ids).toEqual([]);
    expect(restored.answers[1].free_text).toBeNull();
    expect(restored.feedback).toBe("");
  });

  it("validates and sanitizes matching-fingerprint drafts and restores feedback", () => {
    const req = makeQuestionRequest();
    const fp = interviewRequestFingerprint(req);
    const stored = {
      fingerprint: fp,
      index: 99,
      answers: [
        {
          question_id: "q1",
          selected_option_ids: ["opt-unknown", "opt-b", "opt-a"],
          free_text: "disallowed free text",
        },
        {
          question_id: "q2",
          selected_option_ids: ["opt-a"],
          free_text: "keep this note",
        },
      ],
      feedback: "preserved feedback",
    };
    const restored = restoreInterviewDraft(stored, req);
    expect(restored.fingerprint).toBe(fp);
    expect(restored.index).toBe(0); // out-of-range index reset to 0
    expect(restored.answers[0]).toEqual({
      question_id: "q1",
      selected_option_ids: ["opt-b"], // unknown stripped, single_select capped to 1
      free_text: null, // disallowed when allow_free_text is false
    });
    expect(restored.answers[1]).toEqual({
      question_id: "q2",
      selected_option_ids: [], // text mode clears selected options
      free_text: "keep this note",
    });
    expect(restored.feedback).toBe("preserved feedback");
  });

  it("ignores questions and plan_text semantics on unknown interrogatives while fingerprinting raw payload identity", () => {
    const unknownWithHostileFields: PendingInterrogative = {
      id: "unk-hostile",
      kind: "unknown",
      question: "Approve custom action?",
      payload: {
        interrogative_type: "budget_approval",
        question: "Approve custom action?",
        questions: [
          {
            id: "q1",
            question: "Spoofed wizard?",
            mode: "text",
          },
        ],
        plan_text: "# Spoofed plan",
      },
    };
    const empty = createEmptyInterviewDraft(unknownWithHostileFields);
    expect(empty.answers).toEqual([]);
    expect(empty.index).toBe(0);

    const unknownWithoutSpoof: PendingInterrogative = {
      id: "unk-hostile",
      kind: "unknown",
      question: "Approve custom action?",
      payload: {
        interrogative_type: "budget_approval",
        question: "Approve custom action?",
      },
    };
    // Because Interview renders the raw payload fallback when raw_event/raw_payload
    // are absent, different raw payloads must produce different fingerprints.
    expect(interviewRequestFingerprint(unknownWithHostileFields)).not.toBe(
      interviewRequestFingerprint(unknownWithoutSpoof),
    );

    const unknownRawEventA: PendingInterrogative = {
      id: "unk-raw",
      kind: "unknown",
      question: "Approve custom action?",
      payload: {
        interrogative_type: "budget_approval",
        question: "Approve custom action?",
        raw_event: { type: "interrogative", amount: 10 },
      },
    };
    const unknownRawEventB: PendingInterrogative = {
      id: "unk-raw",
      kind: "unknown",
      question: "Approve custom action?",
      payload: {
        interrogative_type: "budget_approval",
        question: "Approve custom action?",
        raw_event: { type: "interrogative", amount: 99 },
      },
    };
    expect(interviewRequestFingerprint(unknownRawEventA)).not.toBe(
      interviewRequestFingerprint(unknownRawEventB),
    );
  });

  it("preserves literal __proto__ keys in permission inputs", () => {
    const fingerprint = (input: unknown) =>
      interviewRequestFingerprint({
        id: "perm-1",
        kind: "permission",
        question: "Run command?",
        payload: { permission_tool_call: { tool_name: "Bash", input } },
      });
    const first = fingerprint(JSON.parse('{"__proto__":{"cmd":"a"}}'));
    expect(first).toContain('"__proto__"');
    expect(first).not.toBe(fingerprint(JSON.parse('{"__proto__":{"cmd":"b"}}')));
  });

  it("changes fingerprint when permission command, candidate rule, persistence targets, or wording change", () => {
    const permBase: PendingInterrogative = {
      id: "perm-1",
      kind: "permission",
      question: "Run shell command?",
      registered_at: "2026-12-24T15:00:00Z",
      payload: {
        question: "Run shell command?",
        permission_tool_call: {
          tool_use_id: "tu-1",
          tool_name: "Bash",
          input: { command: "echo FIRST", cwd: "/repo" },
        },
        permission_candidate_rule: {
          candidate_rule_raw: "Bash(echo FIRST)",
          keep_targets: ["session", "project_local"],
        },
      },
    };
    const fpBase = interviewRequestFingerprint(permBase);

    // Non-consequential metadata (registered_at, object key order) must keep the same fingerprint.
    const sameSemanticsDifferentOrder: PendingInterrogative = {
      ...permBase,
      registered_at: "2026-12-24T15:05:00Z",
      payload: {
        question: "Run shell command?",
        permission_tool_call: {
          tool_name: "Bash",
          tool_use_id: "tu-1",
          input: { cwd: "/repo", command: "echo FIRST" },
        },
        permission_candidate_rule: {
          keep_targets: ["session", "project_local"],
          candidate_rule_raw: "Bash(echo FIRST)",
        },
      },
    };
    expect(interviewRequestFingerprint(sameSemanticsDifferentOrder)).toBe(fpBase);

    // Different command under the same id + question must change fingerprint.
    const changedCommand: PendingInterrogative = {
      ...permBase,
      payload: {
        ...(permBase.payload as Record<string, unknown>),
        permission_tool_call: {
          tool_use_id: "tu-1",
          tool_name: "Bash",
          input: { command: "echo SECOND", cwd: "/repo" },
        },
      },
    };
    expect(interviewRequestFingerprint(changedCommand)).not.toBe(fpBase);

    // Different candidate rule or persistence targets must change fingerprint.
    const changedTargets: PendingInterrogative = {
      ...permBase,
      payload: {
        ...(permBase.payload as Record<string, unknown>),
        permission_candidate_rule: {
          candidate_rule_raw: "Bash(echo FIRST)",
          keep_targets: ["session"],
        },
      },
    };
    expect(interviewRequestFingerprint(changedTargets)).not.toBe(fpBase);

    // Different classifier report must change fingerprint.
    const changedClassifier: PendingInterrogative = {
      ...permBase,
      payload: {
        ...(permBase.payload as Record<string, unknown>),
        permission_classifier_unsure_report: {
          risk_level: "high",
          explanation: "Writes outside workspace",
        },
      },
    };
    expect(interviewRequestFingerprint(changedClassifier)).not.toBe(fpBase);

    // Question/option wording changes on ask_user_question must change fingerprint.
    const qBase = makeQuestionRequest();
    const qChangedLabel = makeQuestionRequest({
      payload: {
        questions: [
          {
            id: "q1",
            question: "Target environment?",
            mode: "single_select",
            allow_free_text: false,
            options: [
              { id: "opt-a", label: "Staging (EU)" },
              { id: "opt-b", label: "Prod" },
            ],
          },
          { id: "q2", question: "Extra notes", mode: "text" },
        ],
      },
    });
    expect(interviewRequestFingerprint(qChangedLabel)).not.toBe(
      interviewRequestFingerprint(qBase),
    );
  });
});

describe("Interview human titles, plan labels, and grace period (#1, #11)", () => {
  it("maps raw internal kinds to clean human titles and preserves real custom titles", () => {
    expect(interviewPromptTitle("permission")).toBe("Allow this action?");
    expect(
      interviewPromptTitle("permission", { title: "permission", command: "rm -rf build" }),
    ).toBe("Allow this command?");
    expect(
      interviewPromptTitle("permission", { toolName: "Bash" }),
    ).toBe("Allow this command?");
    expect(
      interviewPromptTitle("permission", { toolName: "shell_exec" }),
    ).toBe("Allow this command?");
    expect(
      interviewPromptTitle("unknown", { interrogativeType: "budget_approval" }),
    ).toBe("Unsupported request: budget_approval");
    expect(interviewPromptTitle("unknown", { title: "unknown" })).toBe(
      "Unsupported request",
    );
    expect(interviewPromptTitle("confirmation", { title: "confirmation" })).toBe(
      "Confirm action",
    );
    expect(interviewPromptTitle("capability")).toBe("Grant capability?");
    expect(interviewPromptTitle("goal_proposal")).toBe("Accept proposed goal?");
    expect(interviewPromptTitle("plan_handoff", { title: "plan_handoff" })).toBe(
      "Approve plan",
    );
    expect(interviewPromptTitle("clarification")).toBe("Clarification needed");
    expect(interviewPromptTitle("clarification", { title: "Clarify scope" })).toBe(
      "Clarify scope",
    );
    // Non-string wire fields never throw on .trim().
    expect(
      interviewPromptTitle("unknown", {
        title: { nested: "bad" },
        interrogativeType: "budget_approval",
      }),
    ).toBe("Unsupported request: budget_approval");
    expect(
      interviewPromptTitle("unknown", {
        title: 42,
        interrogativeType: { type: "budget_approval", limit: 25 },
      }),
    ).toBe("Unsupported request");
    expect(
      interviewPromptTitle("permission", {
        title: ["bad"],
        toolName: 123,
      }),
    ).toBe("Allow this action?");
  });

  it("formats plan handoff action labels in sentence case without raw snake_case", () => {
    expect(interviewPlanLabel("implement_new_context")).toBe(
      "Implement in new context",
    );
    expect(interviewPlanLabel("implement_current_context")).toBe(
      "Implement in current context",
    );
    expect(
      interviewPlanLabel("implement_new_context", {
        implement_new_context: "Start fresh",
      }),
    ).toBe("Start fresh");
  });

  it("uses a short keyboard grace period to prevent accidental submission on arrival", () => {
    expect(KEYBOARD_GRACE_MS).toBeGreaterThanOrEqual(200);
    expect(KEYBOARD_GRACE_MS).toBeLessThanOrEqual(400);
  });
});

describe("Interview focus ownership, Overview Escape, and scope menu navigation (Audit #1, #11, #12)", () => {
  it("treats only null, body, and documentElement as unowned focus", () => {
    const body = { tagName: "BODY" } as unknown as Element;
    const html = { tagName: "HTML" } as unknown as Element;
    const toolbarBtn = { tagName: "BUTTON" } as unknown as Element;
    const treeRow = { tagName: "DIV" } as unknown as Element;
    const doc = { body, documentElement: html };

    expect(isFocusUnowned(null, doc)).toBe(true);
    expect(isFocusUnowned(body, doc)).toBe(true);
    expect(isFocusUnowned(html, doc)).toBe(true);
    expect(isFocusUnowned(toolbarBtn, doc)).toBe(false);
    expect(isFocusUnowned(treeRow, doc)).toBe(false);

    expect(shouldAutoFocusInterview(body, { doc })).toBe(true);
    expect(shouldAutoFocusInterview(null, { doc })).toBe(true);
    expect(shouldAutoFocusInterview(toolbarBtn, { doc })).toBe(false);
    expect(
      shouldAutoFocusInterview(body, { doc, rootHidden: true }),
    ).toBe(false);
    expect(
      shouldAutoFocusInterview(body, { doc, hasBlockingOverlay: true }),
    ).toBe(false);

    const makeComposer = (
      text: string,
      opts?: {
        hasChip?: boolean;
        hasDraftAttr?: boolean;
        wrapHasImage?: boolean;
        wrapHasPendingImage?: boolean;
      },
    ) => {
      const wrap = {
        getAttribute: () => null,
        querySelector: (sel: string) => {
          if (opts?.wrapHasImage && sel.includes("[data-composer-image]")) {
            return {} as Element;
          }
          if (
            opts?.wrapHasPendingImage &&
            sel.includes("[data-composer-image-pending]")
          ) {
            return {} as Element;
          }
          return null;
        },
      } as unknown as Element;
      const composer = {
        textContent: text,
        getAttribute: (name: string) =>
          name === "data-composer-has-draft" && opts?.hasDraftAttr
            ? "true"
            : null,
        querySelector: (sel: string) =>
          opts?.hasChip && sel.includes(".chip") ? ({} as Element) : null,
        closest: (sel: string) => {
          if (sel === "[data-composer]") return composer;
          if (sel === ".compose-wrap") return wrap;
          return null;
        },
      } as unknown as Element;
      return composer;
    };
    const emptyComposer = makeComposer("   \u200b  ");
    const nonEmptyComposer = makeComposer("draft message");
    const chipComposer = makeComposer("", { hasChip: true });
    const imageDraftAttrComposer = makeComposer("", { hasDraftAttr: true });
    const imageThumbComposer = makeComposer("", { wrapHasImage: true });
    const pendingUploadComposer = makeComposer("", {
      wrapHasPendingImage: true,
    });

    expect(isFocusInEmptyComposer(emptyComposer)).toBe(true);
    expect(isFocusInEmptyComposer(nonEmptyComposer)).toBe(false);
    expect(isFocusInEmptyComposer(chipComposer)).toBe(false);
    expect(isFocusInEmptyComposer(imageDraftAttrComposer)).toBe(false);
    expect(isFocusInEmptyComposer(imageThumbComposer)).toBe(false);
    expect(isFocusInEmptyComposer(pendingUploadComposer)).toBe(false);
    expect(isFocusInEmptyComposer(toolbarBtn)).toBe(false);

    expect(shouldAutoFocusInterview(emptyComposer, { doc })).toBe(true);
    expect(shouldAutoFocusInterview(nonEmptyComposer, { doc })).toBe(false);
    expect(shouldAutoFocusInterview(chipComposer, { doc })).toBe(false);
    expect(shouldAutoFocusInterview(imageDraftAttrComposer, { doc })).toBe(
      false,
    );
    expect(shouldAutoFocusInterview(imageThumbComposer, { doc })).toBe(false);
    expect(shouldAutoFocusInterview(pendingUploadComposer, { doc })).toBe(
      false,
    );
  });

  it("detects when active focus is inside Overview popover or its trigger", () => {
    const makeEl = (matches: string[]) =>
      ({
        closest: (selector: string) =>
          matches.some((m) => selector.includes(m)) ? ({} as Element) : null,
      }) as unknown as Element;

    expect(isFocusInOverview(null)).toBe(false);
    expect(isFocusInOverview(makeEl(["[data-interview-expanded]"]))).toBe(false);
    expect(isFocusInOverview(makeEl(["[data-overview-popover]"]))).toBe(true);
    expect(isFocusInOverview(makeEl([".overview-popover"]))).toBe(true);
    expect(isFocusInOverview(makeEl(["[data-overview-trigger]"]))).toBe(true);
  });

  it("navigates permission scope options with ArrowDown, ArrowUp, Home, and End", () => {
    expect(nextScopeOptionIndex(0, 5, "ArrowDown")).toBe(1);
    expect(nextScopeOptionIndex(4, 5, "ArrowDown")).toBe(0);
    expect(nextScopeOptionIndex(0, 5, "ArrowUp")).toBe(4);
    expect(nextScopeOptionIndex(2, 5, "ArrowUp")).toBe(1);
    expect(nextScopeOptionIndex(3, 5, "Home")).toBe(0);
    expect(nextScopeOptionIndex(1, 5, "End")).toBe(4);
    expect(nextScopeOptionIndex(0, 0, "ArrowDown")).toBe(-1);
    expect(nextScopeOptionIndex(-1, 3, "ArrowDown")).toBe(1);
  });
});
