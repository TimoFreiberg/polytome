import { afterEach, describe, expect, it } from "vitest";
import {
  activeKeysFor,
  buildChordActionMap,
  rebind,
  resetKeys,
  unbind,
  type Action,
} from "./keys";
import {
  MAX_SANDBOX_REFERENCE_LABEL,
  MAX_SANDBOX_REFERENCE_TEXT,
  applySandboxReference,
  dispatchSandboxReference,
  normalizeSandboxReferencePayload,
} from "./sandboxReference";
import {
  getSessionReferences,
  resetAllReferences,
  serializeReference,
  type NewReferenceInput,
} from "./references";

const ALLOWLIST: ReadonlyMap<string, Action> = new Map([
  ["commandPalette", "search"],
  ["projectPicker", "projectPicker"],
  ["focusComposer", "composer"],
  ["toggleOverview", "overview"],
  ["toggleSidebar", "toggleSidebar"],
  ["toggleDrawer", "toggleDrawer"],
  ["openFiles", "openFiles"],
  ["openReview", "openReview"],
  ["nextPane", "nextPane"],
  ["prevPane", "prevPane"],
  ["back", "back"],
  ["forward", "forward"],
  ["prevSession", "prevSession"],
  ["nextSession", "nextSession"],
  ["openAppearance", "openAppearance"],
  ["shortcuts", "shortcuts"],
  ["zoomIn", "zoomIn"],
  ["zoomOut", "zoomOut"],
  ["zoomReset", "zoomReset"],
]);

describe("buildChordActionMap (#7 Artifact shortcuts)", () => {
  afterEach(() => {
    resetKeys();
  });

  it("maps every allowlisted sandbox action to its active keymap chords", () => {
    const keymap = buildChordActionMap(ALLOWLIST);
    for (const [sandboxAction, commandId] of ALLOWLIST) {
      const chords = activeKeysFor(commandId);
      expect(chords.length).toBeGreaterThan(0);
      for (const chord of chords) {
        expect(keymap[chord]).toBe(sandboxAction);
      }
    }
  });

  it("tracks custom remapped shortcuts and removes displaced defaults", () => {
    const originalChords = [...activeKeysFor("search")];
    expect(rebind("search", "Alt+Shift+KeyK")).toBe(true);

    const keymap = buildChordActionMap(ALLOWLIST);
    expect(keymap["Alt+Shift+KeyK"]).toBe("commandPalette");
    for (const oldChord of originalChords) {
      expect(keymap[oldChord]).not.toBe("commandPalette");
    }
  });

  it("drops unbound shortcuts from the sandbox keymap", () => {
    const originalChords = [...activeKeysFor("toggleSidebar")];
    expect(originalChords.length).toBeGreaterThan(0);
    expect(unbind("toggleSidebar")).toBe(true);

    const keymap = buildChordActionMap(ALLOWLIST);
    for (const chord of originalChords) {
      expect(keymap[chord]).toBeUndefined();
    }
  });

  it("never includes unallowlisted or mutating commands", () => {
    const keymap = buildChordActionMap(ALLOWLIST);
    const values = new Set(Object.values(keymap));
    for (const forbidden of [
      "closeTab",
      "archive",
      "newSession",
      "newTab",
      "toggleTerminal",
      "refer",
      "annotate",
    ]) {
      expect(ALLOWLIST.has(forbidden)).toBe(false);
      expect(values.has(forbidden)).toBe(false);
    }
    for (const chord of activeKeysFor("closeTab")) {
      expect(keymap[chord]).toBeUndefined();
    }
  });
});

function setUserActivation(isActive: boolean): () => void {
  const prev = Object.getOwnPropertyDescriptor(navigator, "userActivation");
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive, hasBeenActive: isActive },
  });
  return () => {
    if (prev) Object.defineProperty(navigator, "userActivation", prev);
    else delete (navigator as { userActivation?: unknown }).userActivation;
  };
}

describe("pt_sandbox_reference (Add to prompt)", () => {
  let restoreActivation: (() => void) | null = null;

  afterEach(() => {
    restoreActivation?.();
    restoreActivation = null;
    resetAllReferences();
    document.body.innerHTML = "";
  });

  it("normalizes valid payloads and bounds text/label lengths", () => {
    expect(
      normalizeSandboxReferencePayload({
        label: "  Q4\n\tRevenue  ",
        text: "  indented line\nsecond line",
      }),
    ).toEqual({
      label: "Q4 Revenue",
      text: "  indented line\nsecond line",
      truncated: false,
    });

    const hugeText = "a".repeat(MAX_SANDBOX_REFERENCE_TEXT + 500);
    const hugeLabel = "b".repeat(MAX_SANDBOX_REFERENCE_LABEL + 50);
    const bounded = normalizeSandboxReferencePayload({
      label: hugeLabel,
      text: hugeText,
    });
    expect(bounded?.text.length).toBe(MAX_SANDBOX_REFERENCE_TEXT);
    expect(bounded?.label.length).toBe(MAX_SANDBOX_REFERENCE_LABEL);
    expect(bounded?.truncated).toBe(true);

    // Preserves upstream truncation flag when sandbox already capped the payload.
    expect(
      normalizeSandboxReferencePayload({
        label: "Pre-capped",
        text: "short",
        truncated: true,
      }),
    ).toEqual({
      label: "Pre-capped",
      text: "short",
      truncated: true,
    });

    // Non-BMP emoji straddling the 20,000-unit text boundary and 200-unit label boundary
    // must back off by 1 UTF-16 code unit so no lone surrogate is emitted.
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const emojiText = "a".repeat(MAX_SANDBOX_REFERENCE_TEXT - 1) + "🚀tail";
    const emojiLabel = "b".repeat(MAX_SANDBOX_REFERENCE_LABEL - 1) + "🚀tail";
    const emojiBounded = normalizeSandboxReferencePayload({
      label: emojiLabel,
      text: emojiText,
    });
    expect(emojiBounded).not.toBeNull();
    expect(emojiBounded!.text.length).toBe(MAX_SANDBOX_REFERENCE_TEXT - 1);
    expect(emojiBounded!.label.length).toBe(MAX_SANDBOX_REFERENCE_LABEL - 1);
    expect(emojiBounded!.truncated).toBe(true);
    expect(hasLoneSurrogate(emojiBounded!.text)).toBe(false);
    expect(hasLoneSurrogate(emojiBounded!.label)).toBe(false);

    expect(normalizeSandboxReferencePayload(null)).toBeNull();
    expect(normalizeSandboxReferencePayload({ label: "x", text: 123 })).toBeNull();
    expect(normalizeSandboxReferencePayload({ label: "x", text: "   \n\t " })).toBeNull();
    expect(
      normalizeSandboxReferencePayload({
        label: "x",
        text: " ".repeat(MAX_SANDBOX_REFERENCE_TEXT) + "tail",
      }),
    ).toBeNull();
  });

  it("gates dispatch on userActivation and inserts bounded artifact references into the active session", () => {
    const sessionKey = "sess-ref-test";
    const pane = document.createElement("div");
    pane.dataset.pane = "fs:report.html";
    const iframe = document.createElement("iframe");
    iframe.title = "report.html";
    pane.appendChild(iframe);
    document.body.appendChild(pane);

    const inspectFrame = (el: HTMLIFrameElement): NewReferenceInput => ({
      uid: crypto.randomUUID(),
      source: "artifact",
      title: el.title,
      text: "",
      pane: el.closest<HTMLElement>("[data-pane]")?.dataset.pane || "chat",
      note: "",
    });

    const onFrameRef = (e: Event) => {
      const { frame, data, sessionKey: evSessionKey } = (e as CustomEvent).detail;
      if (data?.kind === "pt_sandbox_reference") {
        applySandboxReference({
          activeSessionKey: sessionKey,
          pointingEnabled: false,
          eventSessionKey: evSessionKey,
          frame,
          data,
          inspectFrame,
        });
      }
    };
    window.addEventListener("pt-frame-reference", onFrameRef);

    try {
      // 1. Unprompted (no user activation) -> rejected, inserts nothing.
      restoreActivation = setUserActivation(false);
      expect(
        dispatchSandboxReference(iframe, sessionKey, {
          label: "Unprompted",
          text: "Should be ignored",
        }),
      ).toBe(false);
      expect(getSessionReferences(sessionKey)).toHaveLength(0);

      // 2. User-activated with oversized text -> inserted & truncated to 20k chars.
      restoreActivation();
      restoreActivation = setUserActivation(true);
      const oversized = "x".repeat(MAX_SANDBOX_REFERENCE_TEXT + 1234);
      expect(
        dispatchSandboxReference(iframe, sessionKey, {
          label: "Metric A",
          text: oversized,
        }),
      ).toBe(true);
      const refs = getSessionReferences(sessionKey);
      expect(refs).toHaveLength(1);
      expect(refs[0]!.source).toBe("artifact");
      expect(refs[0]!.title).toBe("Metric A");
      expect(refs[0]!.selector).toBe("report.html");
      expect(refs[0]!.pane).toBe("fs:report.html");
      expect(refs[0]!.text.length).toBe(MAX_SANDBOX_REFERENCE_TEXT);
      expect(refs[0]!.truncated).toBe(true);
      expect(serializeReference(refs[0]!)).toContain("[Metric A · report.html (truncated)]");

      // 3. Empty label falls back to artifact title without redundant selector.
      expect(
        dispatchSandboxReference(iframe, sessionKey, {
          label: "   ",
          text: "Fallback label snippet",
        }),
      ).toBe(true);
      const refs2 = getSessionReferences(sessionKey);
      expect(refs2).toHaveLength(2);
      expect(refs2[1]!.title).toBe("report.html");
      expect(refs2[1]!.selector).toBeUndefined();
      expect(refs2[1]!.text).toBe("Fallback label snippet");
      expect(refs2[1]!.truncated).toBeUndefined();
      expect(serializeReference(refs2[1]!)).toContain("[report.html]\n");

      // 4. Cross-session event is ignored.
      expect(
        dispatchSandboxReference(iframe, "other-session", {
          label: "Wrong session",
          text: "Do not insert",
        }),
      ).toBe(true);
      expect(getSessionReferences(sessionKey)).toHaveLength(2);

      // 5. Ignored when manual pointing mode is active.
      expect(
        applySandboxReference({
          activeSessionKey: sessionKey,
          pointingEnabled: true,
          eventSessionKey: sessionKey,
          frame: iframe,
          data: { label: "During point", text: "Blocked" },
          inspectFrame,
        }),
      ).toBeNull();
      expect(getSessionReferences(sessionKey)).toHaveLength(2);
    } finally {
      window.removeEventListener("pt-frame-reference", onFrameRef);
    }
  });
});
