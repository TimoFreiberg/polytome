import { test, expect, type Page } from "@playwright/test";

async function platformMod(
  p: Page,
): Promise<{ pressMod: "Meta" | "Control"; keyMod: "Meta" | "Ctrl" }> {
  const isMac = await p.evaluate(() =>
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent),
  );
  return isMac
    ? { pressMod: "Meta", keyMod: "Meta" }
    : { pressMod: "Control", keyMod: "Ctrl" };
}

test.beforeEach(async ({ page }) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.goto("/?demo");
  await expect(page.locator(".operator")).toContainText("startup");
});

test("Codex default shortcuts toggle sidebars, panes, activity view, appearance, and rename", async ({
  page: p,
}) => {
  const { pressMod } = await platformMod(p);
  const wb = p.locator("[data-workbench]");

  // 1. Primary+Shift+B toggles right sidebar (open -> hidden -> open).
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
  await p.keyboard.press(`${pressMod}+Shift+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  await p.keyboard.press(`${pressMod}+Shift+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");

  // 2. Primary+B toggles left sidebar (and Primary+\ secondary binding still works).
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();
  await p.keyboard.press(`${pressMod}+KeyB`);
  await expect(p.getByRole("button", { name: "Show sidebar" })).toBeVisible();
  await p.keyboard.press(`${pressMod}+KeyB`);
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();

  // 3. Primary+Shift+E opens Files tree in right sidebar.
  await p.keyboard.press(`${pressMod}+Shift+KeyE`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);

  // 4. Primary+Alt+B opens Review/Diff pane in right sidebar.
  await p.keyboard.press(`${pressMod}+Alt+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="jj"]')).toHaveClass(/active/);

  // 5. Primary+Alt+U toggles Activity view in the left sidebar.
  const sidebarTitle = p.locator(".sidebar-head-label");
  await expect(sidebarTitle).toHaveText("Sessions");
  await p.keyboard.press(`${pressMod}+Alt+KeyU`);
  await expect(sidebarTitle).toHaveText("Activity");
  await p.keyboard.press(`${pressMod}+Alt+KeyU`);
  await expect(sidebarTitle).toHaveText("Sessions");

  // 6. Primary+, opens Appearance modal.
  await p.keyboard.press(`${pressMod}+Comma`);
  await expect(p.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

  // 7. Primary+Alt+R opens inline rename for the active session, even if its
  // project group is collapsed or hidden by Activity view.
  const firstGroupToggle = p.locator(".project-head button.project").first();
  await firstGroupToggle.click();
  await p.keyboard.press(`${pressMod}+Alt+KeyU`);
  await p.keyboard.press(`${pressMod}+Alt+KeyR`);
  await expect(p.locator("[data-rename-session]")).toBeVisible();
  await expect(p.locator("[data-rename-session]")).toBeFocused();
  await p.keyboard.press("Escape");
  await expect(p.locator("[data-rename-session]")).toHaveCount(0);
});

test("Files shortcut works when Terminal is open and Ctrl+` toggles Terminal", async ({
  page: p,
}) => {
  const wb = p.locator("[data-workbench]");

  const { pressMod } = await platformMod(p);
  // Open Terminal via secondary binding Ctrl+`.
  await p.keyboard.press("Control+Backquote");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="terminal"]')).toHaveClass(/active/);

  // Files remains accessible while Terminal is open.
  await expect(p.locator("[data-right-sidebar-files]")).toHaveCount(0);
  await p.keyboard.press(`${pressMod}+Shift+KeyE`);
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);

  // Ctrl+` focuses Terminal again and then collapses it when pressed while Terminal is active.
  await p.keyboard.press("Control+Backquote");
  await expect(p.locator('[data-tab-id="terminal"]')).toHaveClass(/active/);
  await p.keyboard.press("Control+Backquote");
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
});

test("legacy full keymap in localStorage migrates stale defaults to Codex bindings on startup", async ({
  page: p,
}) => {
  const { pressMod, keyMod } = await platformMod(p);

  // Seed localStorage with the legacy full-keymap snapshot that Polytome used
  // to persist even with zero user overrides.
  await p.evaluate((mod) => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({
        search: "Meta+KeyK",
        projectPicker: "Meta+KeyP",
        toggleDrawer: `${mod}+Shift+KeyD`,
        toggleSidebar: `${mod}+Backslash`,
      }),
    );
  }, keyMod);

  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const migrated = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    return {
      drawer: keys.binding("toggleDrawer"),
      sidebar: keys.binding("toggleSidebar"),
      stored: localStorage.getItem("keys.bindings.v1"),
    };
  });

  expect(migrated.drawer).toBe(`${keyMod}+Shift+KeyB`);
  expect(migrated.sidebar).toBe(`${keyMod}+KeyB`);
  expect(migrated.stored).toBeNull();

  // Verify the migrated chords actually fire in the UI.
  const wb = p.locator("[data-workbench]");
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
  await p.keyboard.press(`${pressMod}+Shift+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await p.keyboard.press(`${pressMod}+KeyB`);
  await expect(p.getByRole("button", { name: "Show sidebar" })).toBeVisible();
});

test("registry has zero default collisions, preserves overrides over new defaults, and stores overrides only", async ({
  page: p,
}) => {
  const { keyMod } = await platformMod(p);

  const check = await p.evaluate(async (mod) => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const conflicts = keys.findDuplicateBindings(keys.BUILTIN_COMMANDS);

    // 1. User override for toggleDrawer is preserved and persisted as override-only.
    keys.applyKeyOverrides({ toggleDrawer: ["Alt+KeyD"] });
    const drawerOverride = keys.binding("toggleDrawer");
    const sidebarDefault = keys.binding("toggleSidebar");
    const sidebarCmd = keys.getCommand("toggleSidebar");
    const termCmd = keys.getCommand("toggleTerminal");
    const storedAfterOverride = JSON.parse(
      localStorage.getItem("keys.bindings.v1") ?? "null",
    );

    // 2. Explicit durable override claiming the old default chord is preserved.
    keys.applyKeyOverrides({ toggleDrawer: [`${mod}+Shift+KeyD`] });
    const explicitOldDefault = keys.binding("toggleDrawer");

    // 3. Explicit override claiming a newly added default chord (openFiles)
    //    is preserved and displaces the default instead of being discarded.
    const openFilesDefault = `${mod}+Shift+KeyE`;
    keys.applyKeyOverrides({ search: [openFilesDefault] });
    const searchClaimedNewDefault = keys.binding("search");
    const displacedOpenFiles = keys.binding("openFiles");
    const displacedOpenFilesActive = keys.activeKeysFor("openFiles");

    keys.resetKeys();

    return {
      conflicts,
      drawerOverride,
      sidebarDefault,
      sidebarKeys: sidebarCmd?.keys ?? [],
      termKeys: termCmd?.keys ?? [],
      storedAfterOverride,
      explicitOldDefault,
      searchClaimedNewDefault,
      displacedOpenFiles,
      displacedOpenFilesActive,
    };
  }, keyMod);

  expect(check.conflicts).toEqual([]);
  expect(check.drawerOverride).toBe("Alt+KeyD");
  expect(check.sidebarDefault).toBe(`${keyMod}+KeyB`);
  expect(check.sidebarKeys).toEqual([`${keyMod}+KeyB`, `${keyMod}+Backslash`]);
  expect(check.termKeys).toEqual([`${keyMod}+KeyJ`, "Ctrl+Backquote"]);
  expect(check.storedAfterOverride).toEqual({ toggleDrawer: ["Alt+KeyD"] });
  expect(check.explicitOldDefault).toBe(`${keyMod}+Shift+KeyD`);
  expect(check.searchClaimedNewDefault).toBe(`${keyMod}+Shift+KeyE`);
  expect(check.displacedOpenFiles).toBe("");
  expect(check.displacedOpenFilesActive).toEqual([]);
});

test("rebind and reset immediately restore displaced defaults without reload, and explicit [] unbinding persists", async ({
  page: p,
}) => {
  const { keyMod } = await platformMod(p);
  const openFilesDefault = `${keyMod}+Shift+KeyE`;

  const immediate = await p.evaluate(async (ofDef) => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    // 1. Conflict: override search to openFiles' default -> openFiles is displaced.
    keys.applyKeyOverrides({ search: [ofDef] });
    const displacedBefore = keys.binding("openFiles");

    // 2. Removal via rebind: move search to Alt+KeyS -> openFiles default restores IMMEDIATELY (no reload).
    const rebound = keys.rebind("search", "Alt+KeyS");
    const restoredAfterRebind = keys.binding("openFiles");
    const restoredActiveAfterRebind = keys.activeKeysFor("openFiles");
    const storedAfterRebind = JSON.parse(
      localStorage.getItem("keys.bindings.v1") ?? "null",
    );

    // 3. Conflict again, then resetKeys() immediately restores everything.
    keys.applyKeyOverrides({ search: [ofDef] });
    const displacedAgain = keys.binding("openFiles");
    keys.resetKeys();
    const restoredAfterReset = keys.binding("openFiles");

    // 4. Explicit unbinding ([]): persists across other rebinds and across reload.
    keys.applyKeyOverrides({ openFiles: [] });
    const unboundImmediate = keys.binding("openFiles");
    const unboundActive = keys.activeKeysFor("openFiles");
    const unboundOverrides = keys.keyOverrides();
    keys.rebind("search", "Alt+KeyS");
    const stillUnboundAfterOtherRebind = keys.binding("openFiles");
    const storedWithUnbind = JSON.parse(
      localStorage.getItem("keys.bindings.v1") ?? "null",
    );

    return {
      displacedBefore,
      rebound,
      restoredAfterRebind,
      restoredActiveAfterRebind,
      storedAfterRebind,
      displacedAgain,
      restoredAfterReset,
      unboundImmediate,
      unboundActive,
      unboundOverrides,
      stillUnboundAfterOtherRebind,
      storedWithUnbind,
    };
  }, openFilesDefault);

  expect(immediate.displacedBefore).toBe("");
  expect(immediate.rebound).toBe(true);
  expect(immediate.restoredAfterRebind).toBe(openFilesDefault);
  expect(immediate.restoredActiveAfterRebind).toEqual([openFilesDefault]);
  expect(immediate.storedAfterRebind).toEqual({ search: ["Alt+KeyS"] });
  expect(immediate.displacedAgain).toBe("");
  expect(immediate.restoredAfterReset).toBe(openFilesDefault);
  expect(immediate.unboundImmediate).toBe("");
  expect(immediate.unboundActive).toEqual([]);
  expect(immediate.unboundOverrides).toEqual({ openFiles: [] });
  expect(immediate.stillUnboundAfterOtherRebind).toBe("");
  expect(immediate.storedWithUnbind).toEqual({
    openFiles: [],
    search: ["Alt+KeyS"],
  });

  // Reload and verify both the search rebind and explicit [] unbinding persist.
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");
  const afterReload = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const search = keys.binding("search");
    const openFiles = keys.binding("openFiles");
    const openFilesActive = keys.activeKeysFor("openFiles");
    const overrides = keys.keyOverrides();
    keys.resetKeys();
    const afterReset = keys.binding("openFiles");
    return { search, openFiles, openFilesActive, overrides, afterReset };
  });

  expect(afterReload.search).toBe("Alt+KeyS");
  expect(afterReload.openFiles).toBe("");
  expect(afterReload.openFilesActive).toEqual([]);
  expect(afterReload.overrides).toEqual({
    openFiles: [],
    search: ["Alt+KeyS"],
  });
  expect(afterReload.afterReset).toBe(openFilesDefault);
});

test("non-Mac migrates legacy toggleTerminal Meta+KeyJ default record while preserving explicit Meta+KeyJ override", async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      value: "Linux x86_64",
      configurable: true,
    });
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      configurable: true,
    });
  });

  // 1. Legacy full-keymap string record with pre-3dbc1e8 toggleTerminal: "Meta+KeyJ" migrates to Ctrl+KeyJ.
  await p.goto("/?demo");
  await expect(p.locator(".operator")).toContainText("startup");
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({
        search: "Meta+KeyK",
        toggleTerminal: "Meta+KeyJ",
        toggleDrawer: "Meta+Shift+KeyD",
        toggleSidebar: "Meta+Backslash",
      }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const migrated = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    return {
      defaultTerminal: keys.defaults.toggleTerminal,
      terminal: keys.binding("toggleTerminal"),
      terminalActive: keys.activeKeysFor("toggleTerminal"),
      stored: localStorage.getItem("keys.bindings.v1"),
    };
  });
  expect(migrated.defaultTerminal).toBe("Ctrl+KeyJ");
  expect(migrated.terminal).toBe("Ctrl+KeyJ");
  expect(migrated.terminalActive).toEqual(["Ctrl+KeyJ", "Ctrl+Backquote"]);
  expect(migrated.stored).toBeNull();

  // 2. Explicit array override ["Meta+KeyJ"] (ambiguous/explicit provenance) is preserved on non-Mac.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({ toggleTerminal: ["Meta+KeyJ"] }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const preserved = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const fromStorage = keys.binding("toggleTerminal");
    const storedAfterReload = JSON.parse(
      localStorage.getItem("keys.bindings.v1") ?? "null",
    );
    keys.resetKeys();
    keys.applyKeyOverrides({ toggleTerminal: ["Meta+KeyJ"] });
    const fromApply = keys.binding("toggleTerminal");
    return { fromStorage, storedAfterReload, fromApply };
  });
  expect(preserved.fromStorage).toBe("Meta+KeyJ");
  expect(preserved.storedAfterReload).toEqual({
    toggleTerminal: ["Meta+KeyJ"],
  });
  expect(preserved.fromApply).toBe("Meta+KeyJ");

  await ctx.close();
});

test("Mac keeps Meta+KeyJ as toggleTerminal default unchanged", async ({
  browser,
}) => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      value: "MacIntel",
      configurable: true,
    });
  });

  await p.goto("/?demo");
  await expect(p.locator(".operator")).toContainText("startup");
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({
        search: "Meta+KeyK",
        toggleTerminal: "Meta+KeyJ",
      }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const macState = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    return {
      defaultTerminal: keys.defaults.toggleTerminal,
      terminal: keys.binding("toggleTerminal"),
      terminalActive: keys.activeKeysFor("toggleTerminal"),
      stored: localStorage.getItem("keys.bindings.v1"),
    };
  });
  expect(macState.defaultTerminal).toBe("Meta+KeyJ");
  expect(macState.terminal).toBe("Meta+KeyJ");
  expect(macState.terminalActive).toEqual(["Meta+KeyJ", "Ctrl+Backquote"]);
  expect(macState.stored).toBeNull();

  await ctx.close();
});

test("no bare Alt+Key defaults remain, zoom chords include Shift+Equal and Numpad, and legacy Alt+KeyN migrates", async ({
  page: p,
}) => {
  const { keyMod } = await platformMod(p);

  // Seed legacy full-keymap snapshot containing old Alt+Key* defaults.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({
        newSession: "Alt+KeyN",
        overview: "Alt+KeyO",
        composer: "Alt+KeyM",
        archive: "Alt+KeyA",
        nextWaiting: "Alt+KeyW",
        nextUnread: "Alt+KeyU",
        zoom: "Alt+KeyZ",
        refer: "Alt+KeyR",
      }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const audit = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const bareAltLetterDefaults = keys.BUILTIN_COMMANDS.flatMap((cmd) =>
      cmd.defaultKeys
        .filter((chord) => /^Alt\+Key[A-Z]$/.test(chord))
        .map((chord) => `${cmd.id}:${chord}`),
    );
    return {
      bareAltLetterDefaults,
      newSession: keys.binding("newSession"),
      composer: keys.binding("composer"),
      overview: keys.binding("overview"),
      search: keys.binding("search"),
      toggleSidebar: keys.binding("toggleSidebar"),
      zoom: keys.binding("zoom"),
      zoomIn: keys.activeKeysFor("zoomIn"),
      zoomOut: keys.activeKeysFor("zoomOut"),
      zoomReset: keys.activeKeysFor("zoomReset"),
      unsetBindings: {
        archive: keys.binding("archive"),
        nextWaiting: keys.binding("nextWaiting"),
        nextUnread: keys.binding("nextUnread"),
        refer: keys.binding("refer"),
      },
      stored: localStorage.getItem("keys.bindings.v1"),
    };
  });

  expect(audit.bareAltLetterDefaults).toEqual([]);
  expect(audit.newSession).toBe(`${keyMod}+KeyN`);
  expect(audit.composer).toBe(`${keyMod}+KeyL`);
  expect(audit.overview).toBe(`${keyMod}+KeyE`);
  expect(audit.search).toBe(`${keyMod}+KeyK`);
  expect(audit.toggleSidebar).toBe(`${keyMod}+KeyB`);
  expect(audit.zoom).toBe(`${keyMod}+Shift+Enter`);
  expect(audit.zoomIn).toEqual([
    `${keyMod}+Equal`,
    `${keyMod}+Shift+Equal`,
    `${keyMod}+NumpadAdd`,
  ]);
  expect(audit.zoomOut).toEqual([
    `${keyMod}+Minus`,
    `${keyMod}+NumpadSubtract`,
  ]);
  expect(audit.zoomReset).toEqual([
    `${keyMod}+Digit0`,
    `${keyMod}+Numpad0`,
  ]);
  expect(audit.unsetBindings).toEqual({
    archive: "",
    nextWaiting: "",
    nextUnread: "",
    refer: "",
  });
  expect(audit.stored).toBeNull();
});

test("Tab cycling defaults to Ctrl+Tab / Ctrl+Shift+Tab, migrates legacy bindings, and is recordable in Shortcuts", async ({
  page: p,
}) => {
  const { pressMod, keyMod } = await platformMod(p);

  // Seed legacy Meta+Alt+ArrowRight/Left full-keymap entries and reload.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({
        nextPane: "Meta+Alt+ArrowRight",
        prevPane: "Meta+Alt+ArrowLeft",
      }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toContainText("startup");

  const info = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    return {
      next: keys.getCommand("nextPane"),
      prev: keys.getCommand("prevPane"),
    };
  });
  expect(info.next?.title).toBe("Next tab");
  expect(info.next?.keys).toEqual([`${keyMod}+Shift+BracketRight`, "Ctrl+Tab"]);
  expect(info.prev?.title).toBe("Previous tab");
  expect(info.prev?.keys).toEqual([
    `${keyMod}+Shift+BracketLeft`,
    "Ctrl+Shift+Tab",
  ]);

  // Open Files and Terminal tabs, focus Terminal, and cycle with Ctrl+Tab / Ctrl+Shift+Tab.
  await p.keyboard.press(`${pressMod}+Shift+KeyE`);
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);
  await p.keyboard.press("Control+Backquote");
  await expect(p.locator('[data-tab-id="terminal"]')).toHaveClass(/active/);
  await p.keyboard.press("Control+Tab");
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);
  await p.keyboard.press("Control+Shift+Tab");
  await expect(p.locator('[data-tab-id="terminal"]')).toHaveClass(/active/);

  // Open Shortcuts modal and verify Ctrl+Tab is not swallowed by Modal focus-trap while recording.
  await p.keyboard.press(`${pressMod}+Slash`);
  const dialog = p.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const nextTabRow = dialog.locator('[data-command-id="nextPane"]');
  await expect(nextTabRow).toBeVisible();
  await expect(nextTabRow).toContainText("Next tab");
  await nextTabRow.click();
  await expect(nextTabRow.locator("kbd")).toHaveText("Press shortcut…");
  await p.keyboard.press("Control+Tab");
  await expect(nextTabRow.locator("kbd")).toHaveText("⌃⇥");
  await p.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("zoom default hotkey (Meta/Ctrl+Shift+Enter) maximizes and restores pane even when focused in composer without newline or send", async ({
  page: p,
}) => {
  const { pressMod } = await platformMod(p);
  const wb = p.locator("[data-workbench]");
  const composer = p.locator("[data-composer]");

  // Open right sidebar so we start in split layout.
  await p.keyboard.press(`${pressMod}+Shift+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");

  const turnsBefore = await p.locator("[data-turn]").count();

  // Focus composer and type draft text.
  await composer.click();
  await p.keyboard.type("draft line");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("draft line");

  // Trigger zoom hotkey while focused in composer.
  await p.keyboard.press(`${pressMod}+Shift+Enter`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "full");

  // Restore split view via the same hotkey.
  await p.keyboard.press(`${pressMod}+Shift+Enter`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");

  // Verify draft was neither sent nor modified with a newline.
  await expect(p.locator("[data-turn]")).toHaveCount(turnsBefore);
  await expect(composer).toHaveValue("draft line");
});
