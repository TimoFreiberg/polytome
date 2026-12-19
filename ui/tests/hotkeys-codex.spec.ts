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
  await expect(p.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Appearance" })).toHaveCount(0);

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

test("RightSidebar persistent Files button works when Terminal is open and Ctrl+` toggles Terminal", async ({
  page: p,
}) => {
  const wb = p.locator("[data-workbench]");

  // Open Terminal via secondary binding Ctrl+`.
  await p.keyboard.press("Control+Backquote");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="terminal"]')).toHaveClass(/active/);

  // Persistent Files button in the tab bar opens/focuses Files even while Terminal is open.
  const filesBtn = p.locator("[data-right-sidebar-files]");
  await expect(filesBtn).toBeVisible();
  await filesBtn.click();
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
