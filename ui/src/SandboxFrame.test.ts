import { afterEach, describe, expect, it } from "vitest";
import {
  activeKeysFor,
  buildChordActionMap,
  rebind,
  resetKeys,
  unbind,
  type Action,
} from "./keys";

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
