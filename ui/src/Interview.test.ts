import { describe, expect, it } from "vitest";
import type { PendingInterrogative } from "./bridge-contract";
import {
  interviewDraftStoreKey,
  interviewRequestFingerprint,
  restoreInterviewDraft,
} from "./drafts";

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
});
