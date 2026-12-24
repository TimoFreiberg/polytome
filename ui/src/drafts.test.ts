import { describe, expect, it } from "vitest";
import {
  restoreRejectedFirstPromptPayload,
  swapStashedRecallDraft,
  type DraftPayload,
  type PasteBlock,
} from "./drafts";
import type { ReferenceItem } from "./references";

const sampleRef: ReferenceItem = {
  uid: "ref-1",
  sessionKey: "local:s1",
  source: "transcript",
  pane: "pane-1",
  title: "Turn 1",
  text: "quoted snippet",
  note: "",
  createdAt: 1,
  updatedAt: 1,
};

const samplePaste: PasteBlock = {
  kind: "paste",
  uid: "paste-1",
  text: "line1\nline2\nline3",
  lines: 3,
};

describe("H2 lossless draft restoration helpers", () => {
  it("swaps current non-empty draft (text, image, reference, paste) with stashed recall draft losslessly", () => {
    const current: DraftPayload = {
      parts: ["Current text ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
      recall_stash: {
        parts: ["Stashed text"],
        images: [{ media_type: "image/jpeg", data_base64: "BBBB" }],
      },
      failed_prompt: {
        payload: { parts: ["Failed prompt"], images: [] },
        error: "Rejected",
      },
    };

    const swapped = swapStashedRecallDraft(current);
    expect(swapped).not.toBeNull();
    expect(swapped!.parts).toEqual(["Stashed text"]);
    expect(swapped!.images).toEqual([
      { media_type: "image/jpeg", data_base64: "BBBB" },
    ]);
    expect(swapped!.recall_stash).toEqual({
      parts: ["Current text ", sampleRef, " ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "AAAA" }],
    });
    expect(swapped!.failed_prompt).toEqual(current.failed_prompt);

    // Swapping back restores the original current draft completely.
    const swappedBack = swapStashedRecallDraft(swapped!);
    expect(swappedBack).not.toBeNull();
    expect(swappedBack!.parts).toEqual(current.parts);
    expect(swappedBack!.images).toEqual(current.images);
    expect(swappedBack!.recall_stash).toEqual(current.recall_stash);
  });

  it("clears recall_stash when restoring into an empty current draft", () => {
    const current: DraftPayload = {
      parts: ["   "],
      images: [],
      recall_stash: { parts: ["Stashed text"], images: [] },
      failed_prompt: null,
    };
    const restored = swapStashedRecallDraft(current);
    expect(restored).toEqual({
      parts: ["Stashed text"],
      images: [],
      recall_stash: null,
      failed_prompt: null,
    });
  });

  it("preserves current non-empty draft in failed_prompt recovery slot when recall_stash already exists", () => {
    const current: DraftPayload = {
      parts: ["Active work ", samplePaste],
      images: [{ media_type: "image/png", data_base64: "CCCC" }],
      recall_stash: {
        parts: ["Existing recall stash"],
        images: [],
      },
      failed_prompt: {
        payload: { parts: ["Rejected prompt"], images: [] },
        error: "Session failed to start",
      },
    };

    const next = restoreRejectedFirstPromptPayload(current);
    expect(next).not.toBeNull();
    expect(next!.parts).toEqual(["Rejected prompt"]);
    expect(next!.images).toEqual([]);
    expect(next!.recall_stash).toEqual({
      parts: ["Existing recall stash"],
      images: [],
    });
    expect(next!.failed_prompt).toEqual({
      payload: {
        parts: ["Active work ", samplePaste],
        images: [{ media_type: "image/png", data_base64: "CCCC" }],
      },
      error: "Previous draft saved while restoring rejected prompt",
    });

    // Restoring again swaps Active work back into the composer without losing Rejected prompt.
    const roundTrip = restoreRejectedFirstPromptPayload(next!);
    expect(roundTrip!.parts).toEqual(["Active work ", samplePaste]);
    expect(roundTrip!.images).toEqual([
      { media_type: "image/png", data_base64: "CCCC" },
    ]);
    expect(roundTrip!.recall_stash).toEqual({
      parts: ["Existing recall stash"],
      images: [],
    });
    expect(roundTrip!.failed_prompt?.payload).toEqual({
      parts: ["Rejected prompt"],
      images: [],
    });
  });

  it("moves current non-empty draft to recall_stash when restoring rejected prompt and no stash exists", () => {
    const current: DraftPayload = {
      parts: ["Active work"],
      images: [],
      recall_stash: null,
      failed_prompt: {
        payload: { parts: ["Rejected prompt"], images: [] },
        error: "Rejected",
      },
    };
    const next = restoreRejectedFirstPromptPayload(current);
    expect(next).toEqual({
      parts: ["Rejected prompt"],
      images: [],
      recall_stash: { parts: ["Active work"], images: [] },
      failed_prompt: null,
    });
  });
});
