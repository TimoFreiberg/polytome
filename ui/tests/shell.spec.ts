import { test, expect } from "@playwright/test";
test.beforeEach(async ({ page }) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.goto("/?demo");
  await expect(page.locator(".operator")).toContainText("startup");
});
test("right sidebar tabs, toggle, keyboard cycling, close, and restore layout", async ({
  page: p,
}) => {
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').dblclick();
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  await expect(p.locator('[data-tab-id="review"]')).toHaveClass(/active/);

  // Collapse and re-expand via topbar right-sidebar toggle.
  await p.locator("[data-toggle-drawer]").click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
  await p.locator("[data-toggle-drawer]").click();
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();

  // Verify single-row split-titlebar geometry & zero duplicate controls.
  await expect(p.locator("[data-layout-cycle]")).toHaveCount(0);
  await expect(p.locator("[data-copy-session-id]")).toHaveCount(0);
  await expect(p.locator("[data-quick-nav]")).toHaveCount(0);
  const wbBarBox = await p.locator(".workbench-bar").boundingBox();
  const rsTabbarBox = await p.locator(".rs-tabbar").boundingBox();
  expect(wbBarBox).not.toBeNull();
  expect(rsTabbarBox).not.toBeNull();
  expect(Math.round(wbBarBox!.y)).toBe(0);
  expect(Math.round(rsTabbarBox!.y)).toBe(0);
  expect(wbBarBox!.height).toBeGreaterThanOrEqual(40);
  expect(wbBarBox!.height).toBeLessThanOrEqual(44);
  expect(Math.round(rsTabbarBox!.height)).toBe(Math.round(wbBarBox!.height));

  // Transition split -> full -> split via zoom button and split -> hidden -> split via toggle.
  const wb = p.locator("[data-workbench]");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await p.locator("[data-right-sidebar-zoom]").click();
  await expect(wb).toHaveAttribute("data-workbench-layout", "full");
  await p.locator("[data-right-sidebar-zoom]").click();
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await p.locator("[data-toggle-drawer]").click();
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
  await p.locator("[data-toggle-drawer]").click();
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");

  // Open a second tab; main conversation stays center and right sidebar hosts tabs.
  await p.keyboard.press("Meta+Shift+KeyE");
  await expect(p.locator(".rs-tab")).toHaveCount(2);
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);
  await expect(p.locator('[data-pane="files"]')).toBeVisible();

  // Navigate tabs via nextPane / prevPane shortcuts.
  await p.keyboard.press("Control+Shift+Tab");
  await expect(p.locator('[data-tab-id="review"]')).toHaveClass(/active/);
  await p.keyboard.press("Control+Tab");
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);

  // Reload restores persisted open tabs and active tab.
  await p.reload();
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  await expect(p.locator(".rs-tab")).toHaveCount(2);
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);

  // Closing all tabs collapses the right sidebar.
  await p.locator('[data-tab-close="files"]').click();
  await expect(p.locator('[data-tab-id="review"]')).toHaveClass(/active/);
  await p.locator('[data-tab-close="review"]').click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
});
test("active archive rejects rapid repeat, allows deliberate confirmation and undo", async ({
  page: p,
}) => {
  await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    keys.rebind("archive", "Alt+KeyA");
  });
  await p.getByText("Preview server").click();
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const press = () => p.keyboard.press("Alt+KeyA");
  await press();
  await press();
  await expect(
    p.getByText("Preview server", { exact: true }).first(),
  ).toBeVisible();
  await expect(p.locator("[data-archive-confirm-popover]")).toHaveText(
    "Stops active turn — confirm?",
  );
  await expect(
    p.locator('[data-session-id="d"] > .archive'),
  ).toHaveAttribute("aria-describedby", "archive-confirm-popover");
  await p.waitForTimeout(430);
  await press();
  await expect(p.getByText("Preview server", { exact: true })).toHaveCount(0);
  await p.getByText("Undo").click();
  await expect(p.locator(".session.chosen")).toContainText("Preview server");
  await expect(p.locator(".session.chosen .spin")).toHaveCount(0);
});
test("sidebar archive targets hovered row, rejects rapid double-click, honors waiting interviews, and changing session disarms", async ({
  page: p,
}) => {
  const recoveryArchive = p.getByTitle("Archive Session recovery");
  await recoveryArchive.click();
  await expect(p.locator("[data-archive-confirm-popover]")).toHaveText(
    "Stops active turn — confirm?",
  );
  await expect(recoveryArchive).toHaveAttribute(
    "aria-describedby",
    "archive-confirm-popover",
  );
  // Rapid second click within 400 ms must leave the warning armed without archiving.
  await recoveryArchive.click();
  await expect(p.locator("[data-archive-confirm-popover]")).toBeVisible();
  await expect(
    p.getByText("Session recovery", { exact: true }).first(),
  ).toBeVisible();
  await p.getByText("Linux runner").click();
  await expect(p.locator("[data-archive-confirm-popover]")).toHaveCount(0);
  await expect(recoveryArchive).not.toHaveAttribute("aria-describedby");

  // Waiting/interview session requires confirmation with interview risk warning.
  const waitingArchive = p.getByTitle("Archive Cache invalidation");
  await waitingArchive.click();
  await expect(p.locator("[data-archive-confirm-popover]")).toHaveText(
    "Stops pending interview — confirm?",
  );
  await expect(waitingArchive).toHaveAttribute(
    "aria-describedby",
    "archive-confirm-popover",
  );
  await p.keyboard.press("Escape");
  await expect(p.locator("[data-archive-confirm-popover]")).toHaveCount(0);

  // An idle running daemon archives immediately on a single click.
  await p.getByTitle("Archive Cold start regression").click();
  await expect(p.getByText("Cold start regression", { exact: true })).toHaveCount(
    0,
  );
  await expect(p.locator(".session.chosen")).toContainText("Linux runner");
  await expect(
    p.locator("aside.sidebar .sidebar-footer button"),
  ).toHaveCount(1);
  await p.locator("[data-sidebar-filter-trigger]").click();
  await p.locator("[data-filter-archived]").click();
  await p.getByText("Cold start regression", { exact: true }).click();
  await expect(p.locator(".session.chosen")).toContainText("Cold start");
});
test("switch session via fuzzy search and persist shortcut", async ({
  page: p,
}) => {
  await p.keyboard.press("Meta+KeyK");
  await p.getByRole("combobox", { name: "Search" }).fill("ssnrcvy");
  await p.keyboard.press("Enter");
  await expect(p.locator(".session.chosen")).toContainText("Session recovery");
  await p.getByTitle("Settings").click();
  await p.getByRole("tab", { name: "Shortcuts" }).click();
  await p.locator(".result").first().click();
  await p.keyboard.press("Alt+KeyS");
  await p.reload();
  await p.keyboard.press("Alt+KeyS");
  await expect(p.getByRole("dialog")).toBeVisible();
});
test("duplicate-binding guard rejects conflicts in UI, persistence, and registry", async ({
  page: p,
}) => {
  // 1. UI Shortcuts modal rejects rebinding to an already-bound chord.
  await p.keyboard.press("Meta+Slash");
  await expect(p.getByRole("dialog")).toContainText("Shortcuts");
  await p.locator('[data-command-id="search"]').click();
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Meta+KeyP");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Open project",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Escape");

  // Original bindings remain intact after rejected duplicate rebind.
  await p.keyboard.press("Meta+KeyP");
  await expect(p.getByRole("dialog")).toContainText("Open project");
  await p.keyboard.press("Escape");
  await p.keyboard.press("Meta+KeyK");
  await expect(p.getByRole("dialog")).toContainText("Search sessions");
  await p.keyboard.press("Escape");

  // 2. Persisted duplicate bindings in localStorage sanitize back to defaults.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({ search: "Meta+KeyP", projectPicker: "Meta+KeyP" }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toBeVisible();
  await p.keyboard.press("Meta+Slash");
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText("⌘K");
  await expect(p.locator('[data-command-id="projectPicker"] kbd')).toHaveText(
    "⌘P",
  );
  await p.keyboard.press("Escape");

  // 3. Registry-level duplicate-binding guards and dynamic command lifecycle.
  const registryResult = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const builtinConflicts = keys.findDuplicateBindings(keys.BUILTIN_COMMANDS);

    let assertThrew = false;
    try {
      keys.assertUniqueDefaultBindings([
        { id: "a", defaultKeys: ["Meta+KeyK"] },
        { id: "b", defaultKeys: ["Meta+KeyK"] },
      ]);
    } catch {
      assertThrew = true;
    }

    let registerDupKeyThrew = false;
    try {
      keys.registerCommand({
        id: "test.dupKey",
        title: "Dup key",
        category: "General",
        defaultKeys: ["Meta+KeyK"],
      });
    } catch {
      registerDupKeyThrew = true;
    }

    let ran = 0;
    const dispose = keys.registerCommand({
      id: "test.custom",
      title: "Custom test command",
      category: "General",
      defaultKeys: ["Alt+Shift+KeyQ"],
      handler: () => {
        ran += 1;
      },
    });

    let registerDupIdThrew = false;
    try {
      keys.registerCommand({
        id: "test.custom",
        title: "Dup id",
        category: "General",
        defaultKeys: ["Alt+Shift+KeyW"],
      });
    } catch {
      registerDupIdThrew = true;
    }

    const listedBefore = keys
      .listCommands()
      .some((c) => c.id === "test.custom");
    const rebindAgainstDynamic = keys.rebind("search", "Alt+Shift+KeyQ");
    const conflictId = keys.findBindingConflict("search", "Meta+KeyP");
    const rebindAgainstBuiltin = keys.rebind("search", "Meta+KeyP");
    const executed = keys.executeCommand("test.custom", {
      hasSession: true,
      inEditable: false,
      modalOpen: false,
    });

    keys.applyKeyOverrides({ search: ["Alt+Shift+KeyQ"] });
    const searchAfterDynamicCollision = keys.binding("search");
    keys.applyKeyOverrides({
      search: ["Alt+KeyX"],
      projectPicker: ["Alt+KeyX"],
    });
    const projectPickerAfterDupOverride = keys.binding("projectPicker");
    keys.resetKeys();

    dispose();
    const listedAfter = keys.listCommands().some((c) => c.id === "test.custom");

    return {
      builtinConflicts: builtinConflicts.length,
      assertThrew,
      registerDupKeyThrew,
      registerDupIdThrew,
      listedBefore,
      listedAfter,
      rebindAgainstDynamic,
      conflictId,
      rebindAgainstBuiltin,
      executed,
      ran,
      searchAfterDynamicCollision,
      projectPickerAfterDupOverride,
    };
  });

  expect(registryResult).toEqual({
    builtinConflicts: 0,
    assertThrew: true,
    registerDupKeyThrew: true,
    registerDupIdThrew: true,
    listedBefore: true,
    listedAfter: false,
    rebindAgainstDynamic: false,
    conflictId: "projectPicker",
    rebindAgainstBuiltin: false,
    executed: true,
    ran: 1,
    searchAfterDynamicCollision: "Meta+KeyK",
    projectPickerAfterDupOverride: "Meta+KeyP",
  });
});

test("dynamic shortcuts render read-only in Shortcuts modal and shortcut recording tracks active state", async ({
  page: p,
}) => {
  // 1. Recording a shortcut sets isRecordingShortcut() and rejects annotate conflict.
  await p.keyboard.press("Meta+Slash");
  await expect(p.getByRole("dialog")).toContainText("Shortcuts");
  await p.locator('[data-command-id="search"]').click();
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  expect(
    await p.evaluate(async () => {
      const modPath = "/src/keys.ts";
      const keys = (await import(modPath)) as typeof import("../src/keys");
      return keys.isRecordingShortcut();
    }),
  ).toBe(true);
  await p.keyboard.press("Meta+Shift+KeyA");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Escape");
  expect(
    await p.evaluate(async () => {
      const modPath = "/src/keys.ts";
      const keys = (await import(modPath)) as typeof import("../src/keys");
      return keys.isRecordingShortcut();
    }),
  ).toBe(false);

  // 2. Dynamically registered commands render as read-only (non-rebindable) in Shortcuts modal.
  const dynCheck = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const dispose = keys.registerCommand({
      id: "test.readonly",
      title: "Read-only dynamic command",
      category: "General",
      defaultKeys: ["Alt+Shift+KeyX"],
    });
    (window as unknown as { __disposeDyn?: () => void }).__disposeDyn = dispose;
    return {
      dynamicRebindable: keys.getCommand("test.readonly")?.rebindable,
      builtinRebindable: keys.getCommand("search")?.rebindable,
      rebindDynamicResult: keys.rebind(
        "test.readonly" as never,
        "Alt+Shift+KeyY",
      ),
    };
  });
  expect(dynCheck).toEqual({
    dynamicRebindable: false,
    builtinRebindable: true,
    rebindDynamicResult: false,
  });

  await p.keyboard.press("Meta+Slash");
  const dynRow = p.locator('[data-command-id="test.readonly"]');
  await expect(dynRow).toBeVisible();
  await expect(dynRow).toBeDisabled();
  await expect(dynRow).toHaveAttribute("data-readonly-shortcut", "true");
  await expect(dynRow.locator("kbd")).toHaveText("⌥⇧X");

  await p.evaluate(() => {
    (window as unknown as { __disposeDyn?: () => void }).__disposeDyn?.();
  });
  await expect(dynRow).toHaveCount(0);
  await p.keyboard.press("Escape");
});

test("reserved pointing chords are rejected across registry, overrides, persistence, and Shortcuts modal", async ({
  page: p,
}) => {
  // 1. Registry, rebind, conflict detection, assertUniqueDefaultBindings, and applyKeyOverrides.
  const result = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    const reservedChords = [...keys.RESERVED_CHORDS];
    const rebindMeta = keys.rebind("search", "Meta+Alt+Shift+KeyP");
    const rebindCtrl = keys.rebind("search", "Ctrl+Alt+Shift+KeyP");
    const rebindMetaCtrl = keys.rebind("search", "Meta+Ctrl+Alt+Shift+KeyP");
    const rebindAnnotate = keys.rebind("annotate", "Meta+Alt+Shift+KeyP");
    const conflictMeta = keys.findBindingConflict(
      "search",
      "Meta+Alt+Shift+KeyP",
    );
    const conflictCtrl = keys.findBindingConflict(
      "search",
      "Ctrl+Alt+Shift+KeyP",
    );
    const conflictMetaCtrl = keys.findBindingConflict(
      "search",
      "Meta+Ctrl+Alt+Shift+KeyP",
    );

    let registerMetaThrew = false;
    try {
      keys.registerCommand({
        id: "test.reservedMeta",
        title: "Reserved meta",
        category: "General",
        defaultKeys: ["Meta+Alt+Shift+KeyP"],
      });
    } catch {
      registerMetaThrew = true;
    }

    let registerCtrlThrew = false;
    try {
      keys.registerCommand({
        id: "test.reservedCtrl",
        title: "Reserved ctrl",
        category: "General",
        defaultKeys: ["Ctrl+Alt+Shift+KeyP"],
      });
    } catch {
      registerCtrlThrew = true;
    }

    let assertReservedThrew = false;
    try {
      keys.assertUniqueDefaultBindings([
        { id: "test.reservedDefault", defaultKeys: ["Meta+Alt+Shift+KeyP"] },
      ]);
    } catch {
      assertReservedThrew = true;
    }

    keys.applyKeyOverrides({ search: ["Meta+Alt+Shift+KeyP"] });
    const searchAfterMetaOverride = keys.binding("search");
    keys.applyKeyOverrides({ search: ["Ctrl+Alt+Shift+KeyP"] });
    const searchAfterCtrlOverride = keys.binding("search");

    return {
      reservedChords,
      rebindMeta,
      rebindCtrl,
      rebindMetaCtrl,
      rebindAnnotate,
      conflictMeta,
      conflictCtrl,
      conflictMetaCtrl,
      registerMetaThrew,
      registerCtrlThrew,
      assertReservedThrew,
      searchAfterMetaOverride,
      searchAfterCtrlOverride,
    };
  });

  expect(result).toEqual({
    reservedChords: [
      "Meta+Alt+Shift+KeyP",
      "Ctrl+Alt+Shift+KeyP",
      "Meta+Ctrl+Alt+Shift+KeyP",
      "Meta+Digit1",
      "Meta+Digit2",
      "Meta+Digit3",
      "Meta+Digit4",
      "Meta+Digit5",
      "Meta+Digit6",
      "Meta+Digit7",
      "Meta+Digit8",
      "Meta+Digit9",
      "Alt+ArrowLeft",
      "Alt+ArrowRight",
    ],
    rebindMeta: false,
    rebindCtrl: false,
    rebindMetaCtrl: false,
    rebindAnnotate: false,
    conflictMeta: "annotate",
    conflictCtrl: "annotate",
    conflictMetaCtrl: "annotate",
    registerMetaThrew: true,
    registerCtrlThrew: true,
    assertReservedThrew: true,
    searchAfterMetaOverride: "Meta+KeyK",
    searchAfterCtrlOverride: "Meta+KeyK",
  });

  // 2. Persisted localStorage with a reserved chord sanitizes back to defaults.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({ search: "Meta+Alt+Shift+KeyP" }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toBeVisible();
  await p.keyboard.press("Meta+Slash");
  await expect(p.getByRole("dialog")).toContainText("Shortcuts");
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText("⌘K");

  // 3. Shortcuts modal recorder rejects both reserved pointing chords
  //    (Meta+Alt+Shift+KeyP and Ctrl+Alt+Shift+KeyP) with inline conflict error
  //    and does not rebind Search or toggle pointing mode.
  await p.locator('[data-command-id="search"]').click();
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("[data-shortcut-error]")).toContainText("reserved");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await expect(p.locator("body")).not.toHaveClass(/pointing/);

  await p.keyboard.press("Control+Alt+Shift+KeyP");
  await expect(p.locator("[data-shortcut-error]")).toContainText("⌃⌥⇧P");
  await expect(p.locator("[data-shortcut-error]")).toContainText("reserved");
  await expect(p.locator("[data-shortcut-error]")).toContainText(
    "Toggle pointing mode",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await p.keyboard.press("Escape");

  // Original Search binding remains intact.
  await p.keyboard.press("Meta+KeyK");
  await expect(p.getByRole("dialog")).toContainText("Search sessions");
  await p.keyboard.press("Escape");
});

test("Meta+Digit1-9 and Alt+ArrowLeft/Right are reserved across registry, overrides, persistence, and Shortcuts modal", async ({
  page: p,
}) => {
  const digits = Array.from({ length: 9 }, (_, i) => `Meta+Digit${i + 1}`);

  // 1. Registry, rebind, findBindingConflict, registerCommand, and applyKeyOverrides.
  const result = await p.evaluate(async (digitChords) => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");

    const rebindDigits = digitChords.map((chord) => keys.rebind("search", chord));
    const conflictDigits = digitChords.map((chord) =>
      keys.findBindingConflict("search", chord),
    );
    const registerDigitsThrew = digitChords.map((chord, idx) => {
      try {
        keys.registerCommand({
          id: `test.reservedDigit${idx + 1}`,
          title: `Reserved digit ${idx + 1}`,
          category: "General",
          defaultKeys: [chord],
        });
        return false;
      } catch {
        return true;
      }
    });
    const overrideSearchAfterDigits = digitChords.map((chord) => {
      keys.applyKeyOverrides({ search: [chord] });
      return keys.binding("search");
    });

    const rebindAltLeft = keys.rebind("search", "Alt+ArrowLeft");
    const rebindAltRight = keys.rebind("search", "Alt+ArrowRight");
    const conflictAltLeft = keys.findBindingConflict("search", "Alt+ArrowLeft");
    const conflictAltRight = keys.findBindingConflict(
      "search",
      "Alt+ArrowRight",
    );

    return {
      allRebindFalse: rebindDigits.every((ok) => ok === false),
      allConflictSelectSession: conflictDigits.every(
        (id) => id === "selectSession",
      ),
      allRegisterThrew: registerDigitsThrew.every((threw) => threw === true),
      allOverridesRejected: overrideSearchAfterDigits.every(
        (b) => b === "Meta+KeyK",
      ),
      rebindAltLeft,
      rebindAltRight,
      conflictAltLeft,
      conflictAltRight,
    };
  }, digits);

  expect(result).toEqual({
    allRebindFalse: true,
    allConflictSelectSession: true,
    allRegisterThrew: true,
    allOverridesRejected: true,
    rebindAltLeft: false,
    rebindAltRight: false,
    conflictAltLeft: "back",
    conflictAltRight: "forward",
  });

  // 2. Persisted localStorage with Meta+Digit1 sanitizes back to defaults.
  await p.evaluate(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({ search: "Meta+Digit1" }),
    );
  });
  await p.reload();
  await expect(p.locator(".operator")).toBeVisible();
  await p.keyboard.press("Meta+Slash");
  await expect(p.getByRole("dialog")).toContainText("Shortcuts");
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText("⌘K");

  // 3. Shortcuts modal recorder rejects Meta+Digit1, Meta+Digit9, and Alt+ArrowLeft.
  await p.locator('[data-command-id="search"]').click();
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );
  await p.keyboard.press("Meta+Digit1");
  await expect(p.locator("[data-shortcut-error]")).toHaveText(
    "⌘1 is reserved for “Select visible session 1–9”.",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );

  await p.keyboard.press("Meta+Digit9");
  await expect(p.locator("[data-shortcut-error]")).toHaveText(
    "⌘9 is reserved for “Select visible session 1–9”.",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );

  await p.keyboard.press("Alt+ArrowLeft");
  await expect(p.locator("[data-shortcut-error]")).toHaveText(
    "⌥← is reserved for “Navigate back”.",
  );
  await expect(p.locator('[data-command-id="search"] kbd')).toHaveText(
    "Press shortcut…",
  );

  await p.keyboard.press("Escape");
  await p.keyboard.press("Meta+KeyK");
  await expect(p.getByRole("dialog")).toContainText("Search sessions");
  await p.keyboard.press("Escape");
});

test("Alt+ArrowLeft/Right route through back/forward command handlers and respect editable targets", async ({
  page: p,
}) => {
  const initialSession = (
    await p.locator(".session.chosen").textContent()
  )?.trim();
  expect(initialSession).toBeTruthy();

  // Navigate to a second session so back/forward history is populated.
  await p.getByText("Linux runner").click();
  await expect(p.locator(".session.chosen")).toContainText("Linux runner");

  // Register replacement handlers for back and forward.
  await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const calls: string[] = [];
    const dispose = keys.registerCommandHandlers({
      back: () => {
        calls.push("back");
      },
      forward: () => {
        calls.push("forward");
      },
    });
    const w = window as unknown as {
      __navCalls?: string[];
      __disposeNav?: () => void;
    };
    w.__navCalls = calls;
    w.__disposeNav = dispose;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

  // Outside an editable target, Alt+ArrowLeft/Right invoke the replacement handlers.
  await p.keyboard.press("Alt+ArrowLeft");
  await p.keyboard.press("Alt+ArrowRight");
  expect(
    await p.evaluate(
      () => (window as unknown as { __navCalls?: string[] }).__navCalls,
    ),
  ).toEqual(["back", "forward"]);
  await expect(p.locator(".session.chosen")).toContainText("Linux runner");

  // Repeated (held) Alt+ArrowLeft/Right outside editable targets also invoke handlers and preventDefault.
  const repeatResult = await p.evaluate(() => {
    const leftEvent = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      code: "ArrowLeft",
      altKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const rightEvent = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      code: "ArrowRight",
      altKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(leftEvent);
    document.body.dispatchEvent(rightEvent);
    return {
      leftPrevented: leftEvent.defaultPrevented,
      rightPrevented: rightEvent.defaultPrevented,
      calls: (window as unknown as { __navCalls?: string[] }).__navCalls,
    };
  });
  expect(repeatResult).toEqual({
    leftPrevented: true,
    rightPrevented: true,
    calls: ["back", "forward", "back", "forward"],
  });

  // Inside an editable target, Alt+ArrowLeft/Right do NOT invoke the handlers.
  const composer = p.locator("textarea").first();
  await expect(composer).toBeVisible();
  await composer.focus();
  await p.keyboard.press("Alt+ArrowLeft");
  await p.keyboard.press("Alt+ArrowRight");
  expect(
    await p.evaluate(
      () => (window as unknown as { __navCalls?: string[] }).__navCalls,
    ),
  ).toEqual(["back", "forward", "back", "forward"]);

  // Disposing the replacement restores default back/forward navigation.
  await p.evaluate(() => {
    const w = window as unknown as { __disposeNav?: () => void };
    w.__disposeNav?.();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

  await p.keyboard.press("Alt+ArrowLeft");
  await expect(p.locator(".session.chosen")).not.toContainText("Linux runner");
  // Switching sessions can refocus the composer. Exercise Forward outside it too.
  await p.locator(".session.chosen button.fill").focus();
  await p.keyboard.press("Alt+ArrowRight");
  await expect(p.locator(".session.chosen")).toContainText("Linux runner");
});

test("Meta+Backslash hides and reopens sidebar with defaultPrevented in both directions", async ({
  page: p,
}) => {
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();

  const dispatchToggleSidebar = () =>
    p.evaluate(() => {
      const ev = new KeyboardEvent("keydown", {
        key: "\\",
        code: "Backslash",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ev);
      return ev.defaultPrevented;
    });

  // Hiding the sidebar must still preventDefault (handler returns void, not false).
  expect(await dispatchToggleSidebar()).toBe(true);
  await expect(p.getByRole("button", { name: "Show sidebar" })).toBeVisible();

  // Reopening the sidebar must also preventDefault.
  expect(await dispatchToggleSidebar()).toBe(true);
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();
});

test("theme selection colors stay independent of session and tab fills", async ({
  page,
}) => {
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').click();
  const active = page.locator(".session.chosen, .rs-tab.active");
  await expect(active).toHaveCount(2);
  const fills = () =>
    active.evaluateAll((items) =>
      items.map((item) => getComputedStyle(item).backgroundColor),
    );

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const shell = page.locator(".shell");
    await expect(shell).toHaveAttribute("data-variant", colorScheme);
    const before = await fills();
    await shell.evaluate((el) => {
      el.style.setProperty("--sel", "#ff00ff");
      el.style.setProperty("--prompt-sel", "#00ffff");
    });
    expect(await fills()).toEqual(before);
    await shell.evaluate((el) => {
      el.style.removeProperty("--sel");
      el.style.removeProperty("--prompt-sel");
    });
  }
});

test("Settings tabs share the modal focus trap and return focus to the opener", async ({ page }) => {
  const opener = page.getByRole("button", { name: "Settings" });
  await opener.focus();
  await opener.press("Enter");
  const modal = page.getByRole("dialog", { name: "Settings" });
  await expect(modal).toHaveAttribute("aria-modal", "true");
  await expect(modal.getByRole("tab", { name: "Appearance" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(modal.getByRole("tab", { name: "Notifications" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(modal.getByRole("tab", { name: "Shortcuts" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(modal.getByRole("tab", { name: "SSH Hosts" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(modal.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("unified topbar hides redundant search when sidebar is open and exposes Copy session ID in context menu and command palette", async ({
  page: p,
}) => {
  await p.evaluate(() => {
    const writes: string[] = [];
    (window as unknown as { __clipWrites?: string[] }).__clipWrites = writes;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
    });
  });

  // Left sidebar open: topbar quick-nav Search icon is hidden.
  await expect(p.locator("[data-quick-nav]")).toHaveCount(0);

  // Collapsing left sidebar reveals topbar quick-nav Search icon.
  await p.locator("[data-sidebar-toggle]").click();
  await expect(p.locator("[data-quick-nav]")).toBeVisible();
  await p.locator("[data-sidebar-toggle]").click();
  await expect(p.locator("[data-quick-nav]")).toHaveCount(0);

  // Copy session ID from session context menu.
  const chosenRow = p.locator("aside.sidebar .session.chosen");
  await chosenRow.click({ button: "right" });
  const ctxCopy = p.locator("[data-ctx-copy-session-id]");
  await expect(ctxCopy).toBeVisible();
  await ctxCopy.click();
  await expect(p.getByRole("status")).toContainText("Copied session ID: a");

  // Copy session ID from Cmd+K Command Palette.
  await p.keyboard.press("Meta+KeyK");
  const palette = p.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  await palette.getByRole("combobox", { name: "Search" }).fill("Copy session ID");
  const copyCmd = palette.locator('[data-command-id="copySessionId"]');
  await expect(copyCmd).toBeVisible();
  await p.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);

  const writes = await p.evaluate(
    () => (window as unknown as { __clipWrites?: string[] }).__clipWrites ?? [],
  );
  expect(writes).toEqual(["a", "a"]);
});

test("sidebar shows calm idle relative timestamps without Cache countdown and exposes Rename and Pin/Unpin in context menu", async ({
  page: p,
}) => {
  // No <Cache /> countdown anywhere in left sidebar rows (even though "Cache invalidation" has warmUntil).
  await expect(p.locator("aside.sidebar .session-cache")).toHaveCount(0);

  // Idle rows show tabular-nums relative timestamps; busy/waiting/errored rows do not.
  const idleRow = p.locator('aside.sidebar .session[data-session-id="a"]');
  const idleTime = idleRow.locator("[data-session-time]");
  await expect(idleTime).toBeVisible();
  await expect(idleTime).toHaveText("2m");

  const unreadIdleRow = p.locator('aside.sidebar .session[data-session-id="e"]');
  await expect(unreadIdleRow.locator("[data-session-time]")).toHaveText("1h");

  // Busy ("b"), waiting ("c"), and errored ("f") rows omit the idle-only timestamp.
  await expect(
    p.locator('aside.sidebar .session[data-session-id="b"] [data-session-time]'),
  ).toHaveCount(0);
  await expect(
    p.locator('aside.sidebar .session[data-session-id="c"] [data-session-time]'),
  ).toHaveCount(0);
  await expect(
    p.locator('aside.sidebar .session[data-session-id="f"] [data-session-time]'),
  ).toHaveCount(0);

  // Single-session right-click menu exposes Rename and Pin / Unpin (with shortcut hint).
  await idleRow.click({ button: "right" });
  const ctxPin = p.locator("[data-ctx-toggle-pin]");
  await expect(ctxPin.locator(".context-menu-label")).toHaveText("Pin");
  await expect(ctxPin.locator(".context-menu-shortcut")).toBeVisible();
  await ctxPin.click();
  await expect(idleRow).toHaveAttribute("data-session-pinned", "true");

  await idleRow.click({ button: "right" });
  await expect(p.locator("[data-ctx-toggle-pin] .context-menu-label")).toHaveText("Unpin");
  await p.locator("[data-ctx-rename]").click();
  const renameInput = p.locator("[data-rename-session]");
  await expect(renameInput).toBeVisible();
  await renameInput.fill("Renamed from context menu");
  await renameInput.press("Enter");
  await expect(idleRow).toContainText("Renamed from context menu");
});

test("draft sessions show compact Pencil icon and support inline rename via context menu and double-click", async ({
  page: p,
}) => {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      const reply = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      if (req.type === "get_bootstrap") {
        reply({
          app_mode: "headless_dev",
          polytoken_binary_version: "0.10.4",
          hosts: [
            {
              host_id: "local",
              label: "Local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          sessions: [
            {
              session_key: "local:s1",
              host_id: "local",
              remote_host_label: null,
              session_id: "s1",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Existing session",
              starred: false,
              last_active_at_ms: Date.now() - 5 * 60_000,
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                waiting_interrogative: null,
                unread_completion: false,
                unread_error: false,
                discreet_error: null,
              },
              warm_cache: {
                state: "warm",
                expires_at_ms: Date.now() + 240_000,
                last_refreshed_at_ms: Date.now(),
                cached_tokens: 1000,
                model: "test-model",
              },
              archive_risk: {
                requires_double_confirm: false,
                at_risk_items: [],
              },
            },
          ],
          archived_recent: [],
          themes: [],
          slash_commands: [],
          tui_actions: [],
          tools: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            preferences: {
              keymap_overrides: {},
              ssh_hosts: [],
            },
          },
        });
        return;
      }
      if (req.type === "subscribe_session") {
        reply({
          session_key: req.session_key,
          daemon_epoch: "1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Existing session",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/proj",
            project_cwd: "/tmp/proj",
            active_facet: "default",
            active_model: "test-model",
            model_options: {},
            permission_monitor: "default",
            notification_autodrain: false,
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            facets: [{ name: "default" }],
            models: [{ locator: "test-model" }],
            model_groups: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
          fyi_updates: [],
          queued_inputs: [],
          interrogatives: [],
          transcript: [],
          attached: {
            jobs: [],
            flags: [],
            artifacts: [],
            surfaces: [],
            todos: [],
          },
        });
        return;
      }
      if (req.type === "list_historical_sessions") {
        reply({
          entries: [
            {
              host_id: "local",
              session_id: "hist-1",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Old stopped run",
              starred: false,
              last_active_at: new Date(Date.now() - 26 * 3_600_000).toISOString(),
              is_live: false,
            },
          ],
        });
        return;
      }
      if (req.type === "clear_session_notifications") {
        reply({ cleared: true });
        return;
      }
      if (req.type === "put_client_store_entry") {
        reply({ saved: true });
        return;
      }
      reply({ applied: true });
    });
  });

  await p.goto("/?pt_token=test");
  await expect(
    p.locator('aside.sidebar .session[data-session-id="local:s1"] [data-session-time]'),
  ).toHaveText("5m");
  await expect(p.locator("aside.sidebar .session-cache")).toHaveCount(0);

  // Create a draft session via New conversation button on the project header.
  await p.locator('[data-project-group] button[title^="New session"]').first().click();
  const draftRow = p.locator('aside.sidebar .session[data-session-id^="new:"]');
  await expect(draftRow).toBeVisible();

  // Draft indicator is a compact <Pencil /> icon with aria-label/title, not "Draft" text.
  const draftBadge = draftRow.locator("[data-draft-indicator]");
  await expect(draftBadge).toBeVisible();
  await expect(draftBadge).toHaveAttribute("aria-label", "Unsent draft");
  await expect(draftBadge).toHaveAttribute("title", "Unsent draft");
  await expect(draftBadge.locator("svg")).toHaveCount(1);
  await expect(draftBadge).toHaveText("");

  // Inline rename of draft session via context menu.
  await draftRow.click({ button: "right" });
  await expect(p.locator("[data-ctx-rename]")).toBeVisible();
  await p.locator("[data-ctx-rename]").click();
  const renameInput = p.locator("[data-rename-session]");
  await expect(renameInput).toBeVisible();
  await renameInput.fill("Planned draft title");
  await renameInput.press("Enter");
  await expect(draftRow).toContainText("Planned draft title");

  // Inline rename of draft session via double-click as well.
  await draftRow.locator("button.fill").dblclick();
  await expect(renameInput).toBeVisible();
  await renameInput.fill("Renamed draft via dblclick");
  await renameInput.press("Enter");
  await expect(draftRow).toContainText("Renamed draft via dblclick");

  // HistoricalSessionEntry relative timestamp in Archive modal.
  await p.locator("[data-sidebar-filter-trigger]").click();
  await p.locator("[data-filter-archived]").click();
  await expect(p.locator("[data-history-time]")).toHaveText("Yesterday");
});

test("Inline HTML skill defaults on and saves the local session preference", async ({ page: p }) => {
  const patches: unknown[] = [];
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "save_preferences") patches.push(req.preferences);
      const data = req.type === "get_bootstrap"
        ? { sessions: [], hosts: [], client_store: { preferences: {} } }
        : { saved: true };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await p.goto("/?pt_token=test");
  await p.getByRole("button", { name: "Settings" }).click();
  const modal = p.getByRole("dialog", { name: "Settings" });
  const embedSkill = modal.locator('[data-bundle-polytome-skills][role="switch"]');
  await expect(embedSkill).toHaveAttribute("aria-checked", "true");
  await embedSkill.click();
  await expect(embedSkill).toHaveAttribute("aria-checked", "false");
  await expect.poll(() => patches).toContainEqual({ bundle_polytome_skills: false });
});

test("Round-3: 2-column Settings (swatches, pill Switch, Shortcuts search/unbind/replace, SSH Hosts), unified ContextMenu, and custom Select", async ({
  page: p,
}) => {
  // 1. Open Settings and verify 2-column layout with 4 tabs (including SSH Hosts).
  await p.getByRole("button", { name: "Settings" }).click();
  const modal = p.getByRole("dialog", { name: "Settings" });
  await expect(modal).toBeVisible();
  await expect(modal.locator("[data-settings-layout]")).toBeVisible();
  const modalBox = await modal.boundingBox();
  expect(modalBox).not.toBeNull();
  expect(modalBox!.width).toBeGreaterThanOrEqual(600);

  await expect(modal.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(modal.getByRole("tab", { name: "Notifications" })).toBeVisible();
  await expect(modal.getByRole("tab", { name: "Shortcuts" })).toBeVisible();
  await expect(modal.getByRole("tab", { name: "SSH Hosts" })).toBeVisible();

  // Appearance theme row has 4 color swatch dots + check icon on active theme.
  const activeThemeRow = modal.locator(".theme-choice-row.chosen").first();
  await expect(activeThemeRow).toBeVisible();
  await expect(activeThemeRow.locator(".theme-swatch")).toHaveCount(4);
  await expect(activeThemeRow.locator(".theme-check svg")).toHaveCount(1);

  // 2. Notifications tab uses accessible pill <Switch role="switch"> and custom <Select>.
  await modal.getByRole("tab", { name: "Notifications" }).click();
  await expect(modal.locator("[data-notifications-settings]")).toBeVisible();
  const permSwitch = modal.locator('[data-notif-permissions][role="switch"]');
  await expect(permSwitch).toBeVisible();
  await expect(permSwitch).toHaveAttribute("aria-checked", "true");
  await expect(modal.locator('[data-notif-questions][role="switch"]')).toBeVisible();
  await expect(modal.locator('[data-prevent-sleep][role="switch"]')).toBeVisible();
  // No native <select> or raw <input type="checkbox"> in Settings.
  await expect(modal.locator("select")).toHaveCount(0);
  await expect(modal.locator('input[type="checkbox"]')).toHaveCount(0);

  // Custom <Select> for notification sound opens popover listbox above modal overlay,
  // exposes aria-controls / aria-activedescendant, and accepts real clicks on options.
  const soundTrigger = modal.locator('[data-notif-sound][role="combobox"]');
  await expect(soundTrigger).toBeVisible();
  await soundTrigger.click();
  const selectMenu = p.locator('[data-pt-select-menu][role="listbox"]');
  await expect(selectMenu).toBeVisible();
  const listboxId = await selectMenu.getAttribute("id");
  expect(listboxId).toBeTruthy();
  await expect(soundTrigger).toHaveAttribute("aria-controls", listboxId!);
  const initialActiveDesc = await soundTrigger.getAttribute("aria-activedescendant");
  expect(initialActiveDesc).toBeTruthy();
  await p.keyboard.press("ArrowDown");
  const nextActiveDesc = await soundTrigger.getAttribute("aria-activedescendant");
  expect(nextActiveDesc).toBeTruthy();
  expect(nextActiveDesc).not.toBe(initialActiveDesc);
  await expect(selectMenu.locator(`[id="${nextActiveDesc}"]`)).toHaveAttribute(
    "data-kbd-focus",
    "true",
  );
  // Real Playwright click on a portaled <Select> option inside the Settings modal must succeed
  // (menu sits above .overlay z-index and focus-trap does not yank focus away).
  const glassOption = selectMenu.locator('[role="option"][data-select-value="Glass"]');
  await expect(glassOption).toBeVisible();
  const zCheck = await glassOption.evaluate((opt) => {
    const menu = opt.closest("[data-pt-select-menu]") as HTMLElement | null;
    const overlay = document.querySelector(".overlay") as HTMLElement | null;
    const r = opt.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      menuZ: menu ? Number.parseInt(getComputedStyle(menu).zIndex, 10) : 0,
      overlayZ: overlay ? Number.parseInt(getComputedStyle(overlay).zIndex, 10) : 0,
      hitInsideOption: Boolean(hit && opt.contains(hit)),
    };
  });
  expect(zCheck.menuZ).toBeGreaterThan(zCheck.overlayZ);
  expect(zCheck.hitInsideOption).toBe(true);
  await glassOption.click();
  await expect(selectMenu).toHaveCount(0);
  await expect(modal).toBeVisible();
  // Re-open and confirm Escape closes only the popover, not the Settings modal.
  await soundTrigger.click();
  await expect(selectMenu).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(selectMenu).toHaveCount(0);
  await expect(modal).toBeVisible();

  // 3. Shortcuts tab: search filter, category grouping, active highlight, conflict Replace, and Backspace unbind.
  await modal.getByRole("tab", { name: "Shortcuts" }).click();
  await expect(modal.locator('[data-shortcut-category="Navigation"]')).toBeVisible();
  const shortcutSearch = modal.locator("[data-shortcut-search]");
  await shortcutSearch.fill("Search sessions");
  await expect(modal.locator('[data-command-id="search"]')).toBeVisible();
  await expect(modal.locator('[data-command-id="projectPicker"]')).toHaveCount(0);
  await shortcutSearch.fill("");

  const searchRow = modal.locator('[data-command-id="search"]');
  await searchRow.click();
  await expect(searchRow).toHaveAttribute("data-recording", "true");
  // Trigger conflict with Open project (Meta+KeyP) and click Replace.
  await p.keyboard.press("Meta+KeyP");
  await expect(modal.locator("[data-shortcut-conflict-banner]")).toBeVisible();
  const replaceBtn = modal.locator("[data-shortcut-replace]");
  await expect(replaceBtn).toBeVisible();
  await replaceBtn.click();
  await expect(searchRow.locator("kbd")).toHaveText("⌘P");
  await expect(modal.locator('[data-command-id="projectPicker"] kbd')).toHaveText("Unbound");

  // Backspace unbinds a shortcut during recording.
  await searchRow.click();
  await p.keyboard.press("Backspace");
  await expect(searchRow.locator("kbd")).toHaveText("Unbound");
  await modal.locator("[data-reset-shortcuts]").click();
  await expect(searchRow.locator("kbd")).toHaveText("⌘K");

  // 4. SSH Hosts tab is reachable directly from Settings.
  await modal.getByRole("tab", { name: "SSH Hosts" }).click();
  await expect(modal.locator("[data-ssh-hosts-pane]")).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 5. Project Picker uses custom <Select> (zero native <select>).
  await p.keyboard.press("Meta+KeyP");
  const pickerDialog = p.getByRole("dialog", { name: "Open project" });
  await expect(pickerDialog).toBeVisible();
  await expect(pickerDialog.locator("select")).toHaveCount(0);
  const hostSelect = pickerDialog.locator('[data-host-select][role="combobox"]');
  await expect(hostSelect).toBeVisible();
  await hostSelect.click();
  const pickerMenu = p.locator('[data-pt-select-menu][role="listbox"]');
  await expect(pickerMenu).toBeVisible();
  await pickerMenu.locator('[role="option"]').first().click();
  await expect(pickerMenu).toHaveCount(0);
  await expect(pickerDialog).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(pickerDialog).toHaveCount(0);

  // 6. Unified <ContextMenu>: Shell session menu (danger Archive + keyboard nav + Esc) and RightSidebar tab menu.
  const chosenRow = p.locator("aside.sidebar .session.chosen");
  await chosenRow.click({ button: "right" });
  const sessionMenu = p.locator("[data-session-context-menu]");
  await expect(sessionMenu).toBeVisible();
  await expect(sessionMenu.locator("[data-ctx-archive]")).toHaveClass(/danger/);
  await expect(sessionMenu.locator('[role="menuitem"]:focus')).toHaveCount(1);
  await p.keyboard.press("End");
  await expect(sessionMenu.locator("[data-ctx-archive]")).toBeFocused();
  await p.keyboard.press("Home");
  await expect(sessionMenu.locator('[role="menuitem"]').first()).toBeFocused();
  await p.keyboard.press("Escape");
  await expect(sessionMenu).toHaveCount(0);

  // RightSidebar tab context menu uses the same unified .context-menu.
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').dblclick();
  await p.locator('[data-tab-id="review"]').click({ button: "right" });
  const tabMenu = p.locator("[data-rs-tab-context-menu]");
  await expect(tabMenu).toBeVisible();
  await expect(tabMenu).toHaveClass(/\bcontext-menu\b/);
  await expect(tabMenu).not.toHaveClass(/rs-tab-context-menu/);
  await p.keyboard.press("Escape");
  await expect(tabMenu).toHaveCount(0);

  // 7. Archive modal distinguishes empty vs no matching sessions.
  await p.locator("[data-sidebar-filter-trigger]").click();
  await p.locator("[data-filter-archived]").click();
  const archiveDialog = p.getByRole("dialog", { name: "Archive" });
  await expect(archiveDialog.locator("[data-archive-list]")).toBeVisible();
  await expect(archiveDialog.locator("[data-archive-empty]")).toHaveText(
    "No archived sessions yet",
  );
  await archiveDialog.locator("[data-modal-primary]").fill("zzz-no-such-session");
  await expect(archiveDialog.locator("[data-archive-empty]")).toHaveText(
    "No matching sessions",
  );
  await p.keyboard.press("Escape");
});

test("empty-session landing centers composer and type-anywhere focuses composer without stealing Space or shortcuts", async ({
  page: p,
}) => {
  // Active demo session "a" has messages -> not empty landing.
  await expect(p.locator("[data-empty-session-landing]")).toHaveCount(0);

  // Create a new session -> empty-session landing header is centered above composer.
  await p.locator("aside.sidebar button", { hasText: "New session" }).click();
  await expect(p.locator("[data-empty-session='true']")).toBeVisible();
  await expect(p.locator("[data-empty-session-landing]")).toBeVisible();
  await expect(p.locator("[data-empty-session-landing]")).toContainText("atlas");

  // Type-anywhere: blur composer, then type a printable character -> focuses composer & inserts key.
  const composer = p.locator("[data-composer]");
  await p.locator(".workbench-bar").click();
  await expect(composer).not.toBeFocused();
  await p.keyboard.press(" ");
  await expect(composer).not.toBeFocused();
  await p.keyboard.press("h");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("h");

  // Switching back to session "a" removes empty-session landing.
  await p.locator('aside.sidebar .session.row[data-session-id="a"]').click();
  await expect(p.locator("[data-empty-session-landing]")).toHaveCount(0);
});

test("boot skeleton, session skeleton, upgraded 0-session fallback, and single host connection banner", async ({
  page: p,
}) => {
  let resolveBootstrap!: () => void;
  let resolveSubscribe!: () => void;
  let emitEvent = (_event: unknown) => {};
  const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
  let bootReqId: string | null = null;
  let subReqId: string | null = null;
  const sessions = [
    {
      session_key: "ssh:mini:s1",
      session_id: "s1",
      host_id: "ssh:mini",
      remote_host_label: "mini",
      title: "Remote build",
      project_name: "rex",
      project_path: "/srv/rex",
      activity: {},
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
    },
  ];
  const hosts = [
    {
      host_id: "ssh:mini",
      label: "mini",
      is_local: false,
      ssh_target: "mini",
      connection_state: "error",
      last_error: "ssh timeout",
    },
  ];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emitEvent = (event) => ws.send(JSON.stringify({ event }));
    resolveBootstrap = () => {
      ws.send(
        JSON.stringify({
          id: bootReqId,
          res: {
            ok: true,
            data: {
              sessions,
              archived_recent: [],
              slash_commands: [],
              client_store: { preferences: { ssh_hosts: [{ alias: "mini" }] } },
              hosts,
            },
          },
        }),
      );
    };
    resolveSubscribe = () => {
      ws.send(
        JSON.stringify({
          id: subReqId,
          res: {
            ok: true,
            data: {
              session_key: "ssh:mini:s1",
              header: {
                title: "Remote build",
                active_model: "Model",
                permission_monitor: "ask",
                active_facet: "execute",
                cwd: "/srv/rex",
                project_cwd: "/srv/rex",
              },
              catalog: { models: [], facets: [], mcp_servers: [] },
              transcript: [],
              interrogatives: [],
              attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
              queued_inputs: [],
              fyi_updates: [],
            },
          },
        }),
      );
    };
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "get_bootstrap") {
        bootReqId = id;
        return;
      }
      if (req.type === "subscribe_session") {
        subReqId = id;
        return;
      }
      if (req.type === "configure_ssh_hosts") {
        configureCalls.push({ hosts: req.hosts });
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: {
                hosts: hosts.map((h) => ({
                  ...h,
                  connection_state: "connected",
                  last_error: null,
                })),
              },
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data: { applied: true } } }));
    });
  });

  await p.goto("/?pt_token=test");
  // 1. Boot skeleton appears while get_bootstrap is pending.
  await expect(p.locator("[data-boot-skeleton]")).toBeVisible();
  await expect.poll(() => bootReqId).not.toBeNull();
  resolveBootstrap();
  await expect(p.locator("[data-boot-skeleton]")).toHaveCount(0);

  // 2. Session skeleton appears while subscribe_session is pending.
  await expect(p.locator("[data-session-skeleton]")).toBeVisible();
  await expect.poll(() => subReqId).not.toBeNull();
  resolveSubscribe();
  await expect(p.locator("[data-session-skeleton]")).toHaveCount(0);

  // 3. Single hoisted connection banner for SSH host error (zero parallel .toast.error).
  const banner = p.locator("[data-connection-banner]");
  await expect(banner).toHaveCount(1);
  await expect(banner).toHaveAttribute("data-connection-kind", "host");
  await expect(banner).toContainText("ssh timeout");
  await expect(p.locator(".toast.error")).toHaveCount(0);

  // Clicking Reconnect targets the SSH host via configure_ssh_hosts.
  await banner.locator("[data-connection-reconnect]").click();
  await expect.poll(() => configureCalls.length).toBeGreaterThan(0);
  expect(configureCalls[0]!.hosts.some((h) => h.alias === "mini")).toBe(true);
  await expect(banner).toHaveCount(0);

  // 4. 0-session fallback shows New session, Open project, and Archived sessions.
  emitEvent({
    type: "sessions_updated",
    sessions: [],
    archived_recent: [],
  });
  const emptyFallback = p.locator("[data-session-empty]");
  await expect(emptyFallback).toBeVisible();
  await expect(emptyFallback.locator("[data-empty-new-session]")).toBeVisible();
  await expect(emptyFallback.locator("[data-empty-open-project]")).toBeVisible();
  await expect(emptyFallback.locator("[data-empty-archived-sessions]")).toBeVisible();
});

test("marking active and inactive sessions as unread persists across focus and sessions_updated polls", async ({
  page: p,
}) => {
  p.on("pageerror", (err) => {
    throw err;
  });

  let emitEvent = (_event: unknown) => {};
  const setUnreadCalls: Array<{ session_key: string; unread: boolean }> = [];
  const sessions = [
    {
      session_key: "local:s1",
      session_id: "s1",
      host_id: "local",
      title: "Alpha session",
      project_name: "polytome",
      project_path: "/tmp/polytome",
      activity: { read_revision: 0, read_state: "read", unread_completion: false, unread_error: false },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
    },
    {
      session_key: "local:s2",
      session_id: "s2",
      host_id: "local",
      title: "Beta session",
      project_name: "polytome",
      project_path: "/tmp/polytome",
      activity: { read_revision: 0, read_state: "read", unread_completion: false, unread_error: false },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
      warm_cache: { state: "unknown_or_cold" },
      lifecycle: "live",
    },
  ];
  const hosts = [
    {
      host_id: "local",
      label: "Local",
      is_local: true,
      connection_state: "connected",
    },
  ];

  const snapshotFor = (sessionKey: string, title: string) => ({
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      cwd: "/tmp/polytome",
      project_cwd: "/tmp/polytome",
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  });

  const emitSessionsSnapshot = () => {
    emitEvent({
      type: "sessions_updated",
      sessions: structuredClone(sessions),
      archived_recent: [],
    });
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    emitEvent = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      if (req.type === "get_bootstrap") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: {
                sessions: structuredClone(sessions),
                archived_recent: [],
                slash_commands: [],
                hosts,
              },
            },
          }),
        );
        return;
      }
      if (req.type === "subscribe_session") {
        const target = sessions.find((s) => s.session_key === req.session_key);
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: snapshotFor(req.session_key, target?.title ?? "Session"),
            },
          }),
        );
        return;
      }
      if (req.type === "set_session_unread") {
        setUnreadCalls.push({
          session_key: req.session_key,
          unread: Boolean(req.unread),
        });
        const target = sessions.find((s) => s.session_key === req.session_key);
        if (target) {
          target.activity.unread_completion = Boolean(req.unread);
          target.activity.read_state = req.unread ? "manual" : "read";
          target.activity.read_revision++;
        }
        ws.send(
          JSON.stringify({
            id,
            res: { ok: true, data: { applied: true, unread: Boolean(req.unread), revision: target?.activity.read_revision } },
          }),
        );
        emitSessionsSnapshot();
        return;
      }
      if (req.type === "clear_session_notifications") {
        ws.send(JSON.stringify({ id, res: { ok: true, data: { cleared: true } } }));
        return;
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data: { applied: true } } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");

  const row1 = p.locator('[data-session-id="local:s1"]');
  const row2 = p.locator('[data-session-id="local:s2"]');
  await expect(row1).toHaveClass(/chosen/);
  await expect(row2).toBeVisible();

  const stale = structuredClone(sessions);
  // 1. Mark the currently active session as unread via context menu.
  await row1.click({ button: "right" });
  const ctxToggle = p.locator("[data-ctx-toggle-unread]");
  await expect(ctxToggle).toContainText("Mark as unread");
  await ctxToggle.click();
  await expect(ctxToggle).toHaveCount(0);
  await expect(row1.locator(".state i")).toBeVisible();

  // Focus changes and subsequent background sessions_updated polls must NOT clear it.
  await p.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  emitEvent({ type: "sessions_updated", sessions: stale, archived_recent: [] });
  emitEvent({ type: "session_snapshot_replaced", session_key: "local:s1", snapshot: snapshotFor("local:s1", "Alpha session") });
  await expect(row1.locator("[data-unread-badge]")).toBeVisible();
  emitSessionsSnapshot();
  await expect(row1.locator(".state i")).toBeVisible();
  expect(setUnreadCalls).toEqual([{ session_key: "local:s1", unread: true }]);

  // 2. Mark the inactive session as unread and verify both persist across polls.
  await row2.click({ button: "right" });
  await expect(p.locator("[data-ctx-toggle-unread]")).toContainText("Mark as unread");
  await p.locator("[data-ctx-toggle-unread]").click();
  await expect(row2.locator(".state i")).toBeVisible();
  emitSessionsSnapshot();
  await expect(row1.locator(".state i")).toBeVisible();
  await expect(row2.locator(".state i")).toBeVisible();

  // 2b. Unread status composes with waiting/running activity in its accessible label.
  (sessions[1]!.activity as Record<string, unknown>).waiting_interrogative = {
    id: "q-1",
    kind: "ask_user_question",
    summary: "Pick an option",
  };
  emitSessionsSnapshot();
  await expect(row2.locator('.state[role="img"]')).toHaveAttribute(
    "aria-label",
    "Unread · Waiting",
  );
  (sessions[1]!.activity as Record<string, unknown>).waiting_interrogative = null;
  (sessions[1]!.activity as Record<string, unknown>).turn_in_flight = true;
  emitSessionsSnapshot();
  await expect(row2.locator('.state[role="img"]')).toHaveAttribute(
    "aria-label",
    "Unread · Working",
  );
  (sessions[1]!.activity as Record<string, unknown>).turn_in_flight = false;
  emitSessionsSnapshot();
  await expect(row2.locator('.state[role="img"]')).toHaveAttribute(
    "aria-label",
    "Unread",
  );

  // 3. Switching to s2 auto-reads s2 while leaving s1 unread.
  await row2.locator("button.fill").click();
  await expect(row2).toHaveClass(/chosen/);
  await expect(row2.locator(".state i")).toHaveCount(0);
  await expect(row1.locator(".state i")).toBeVisible();

  // 4. Switching back to s1 now auto-reads s1.
  await row1.locator("button.fill").click();
  await expect(row1).toHaveClass(/chosen/);
  await expect(row1.locator(".state i")).toHaveCount(0);
});
