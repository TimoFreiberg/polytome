import { test, expect } from "@playwright/test";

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
  const wb = p.locator("[data-workbench]");

  // 1. Cmd+Shift+B toggles right sidebar (open -> hidden -> open).
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
  await p.keyboard.press("Meta+Shift+KeyB");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  await p.keyboard.press("Meta+Shift+KeyB");
  await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");

  // 2. Cmd+B toggles left sidebar (and Cmd+\ secondary binding still works).
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();
  await p.keyboard.press("Meta+KeyB");
  await expect(p.getByRole("button", { name: "Show sidebar" })).toBeVisible();
  await p.keyboard.press("Meta+KeyB");
  await expect(p.getByRole("button", { name: "Hide sidebar" })).toBeVisible();

  // 3. Cmd+Shift+E opens Files tree in right sidebar.
  await p.keyboard.press("Meta+Shift+KeyE");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="files"]')).toHaveClass(/active/);

  // 4. Cmd+Alt+B opens Review/Diff pane in right sidebar.
  await p.keyboard.press("Meta+Alt+KeyB");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(p.locator('[data-tab-id="jj"]')).toHaveClass(/active/);

  // 5. Cmd+Alt+U toggles Activity view in the left sidebar.
  const sidebarTitle = p.locator(".sidebar-head-label");
  await expect(sidebarTitle).toHaveText("Sessions");
  await p.keyboard.press("Meta+Alt+KeyU");
  await expect(sidebarTitle).toHaveText("Activity");
  await p.keyboard.press("Meta+Alt+KeyU");
  await expect(sidebarTitle).toHaveText("Sessions");

  // 6. Cmd+, opens Appearance modal.
  await p.keyboard.press("Meta+Comma");
  await expect(p.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog", { name: "Appearance" })).toHaveCount(0);

  // 7. Cmd+Alt+R opens inline rename for the active session.
  await p.keyboard.press("Meta+Alt+KeyR");
  await expect(p.locator("[data-rename-session]")).toBeVisible();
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

test("registry has zero default collisions and preserves user keymap_overrides", async ({
  page: p,
}) => {
  const check = await p.evaluate(async () => {
    const modPath = "/src/keys.ts";
    const keys = (await import(modPath)) as typeof import("../src/keys");
    const conflicts = keys.findDuplicateBindings(keys.BUILTIN_COMMANDS);

    // Apply a user override for toggleDrawer and verify it is preserved while
    // untouched actions adopt the new Codex defaults.
    keys.applyKeyOverrides({ toggleDrawer: ["Alt+KeyD"] });
    const drawerOverride = keys.binding("toggleDrawer");
    const sidebarDefault = keys.binding("toggleSidebar");
    const sidebarCmd = keys.getCommand("toggleSidebar");
    const termCmd = keys.getCommand("toggleTerminal");
    keys.resetKeys();

    return {
      conflicts,
      drawerOverride,
      sidebarDefault,
      sidebarKeys: sidebarCmd?.keys ?? [],
      termKeys: termCmd?.keys ?? [],
    };
  });

  expect(check.conflicts).toEqual([]);
  expect(check.drawerOverride).toBe("Alt+KeyD");
  expect(check.sidebarDefault).toBe("Meta+KeyB");
  expect(check.sidebarKeys).toEqual(["Meta+KeyB", "Meta+Backslash"]);
  expect(check.termKeys).toEqual(["Meta+KeyJ", "Ctrl+Backquote"]);
});
