import { beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "keys.bindings.v1";

describe("keys.ts canonical loading and per-binding validation", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("keeps all other valid custom shortcuts when one saved binding is invalid, reserved, or duplicate", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        newSession: ["Alt+Shift+KeyN"],
        archive: ["NotARealChord"],
        overview: ["Alt+ArrowLeft"], // reserved history navigation chord
        zoom: ["Alt+Shift+KeyN"], // duplicate of newSession
        refer: ["Alt+Shift+KeyR"],
        composer: [], // explicit unbind
        unknownAction: ["Alt+Shift+KeyX"],
      }),
    );

    const keysMod = await import("./keys");

    expect(keysMod.binding("newSession")).toBe("Alt+Shift+KeyN");
    expect(keysMod.binding("refer")).toBe("Alt+Shift+KeyR");
    expect(keysMod.binding("composer")).toBe("");

    // Invalid, reserved, and duplicate entries fall back to defaults without wiping valid overrides.
    expect(keysMod.binding("archive")).toBe(keysMod.defaults.archive);
    expect(keysMod.binding("overview")).toBe(keysMod.defaults.overview);
    expect(keysMod.binding("zoom")).toBe(keysMod.defaults.zoom);

    const rewritten = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    expect(rewritten).toEqual({
      newSession: ["Alt+Shift+KeyN"],
      refer: ["Alt+Shift+KeyR"],
      composer: [],
    });
  });

  it("ignores legacy string-valued keymap entries while preserving canonical array overrides", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        newSession: "Alt+KeyN", // legacy string format
        refer: ["Alt+Shift+KeyR"], // canonical override array
      }),
    );

    const keysMod = await import("./keys");

    expect(keysMod.binding("newSession")).toBe(keysMod.defaults.newSession);
    expect(keysMod.binding("refer")).toBe("Alt+Shift+KeyR");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")).toEqual({
      refer: ["Alt+Shift+KeyR"],
    });
  });
});

it("displays Mac modifier order while preserving canonical bindings", async () => {
  const { chordOf, defaults, isMacPlatform, pretty } = await import("./keys");
  expect(defaults.overview).toBe(isMacPlatform ? "Meta+KeyE" : "Ctrl+KeyE");
  const chord = chordOf(new KeyboardEvent("keydown", {
    code: "KeyO", metaKey: true, shiftKey: true,
  }));
  expect(chord).toBe("Meta+Shift+KeyO");
  expect(pretty(chord)).toBe("⇧⌘O");
  expect(pretty("Meta+Ctrl+Alt+Shift+KeyO")).toBe("⌃⌥⇧⌘O");
});
