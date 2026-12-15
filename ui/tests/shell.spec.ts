import { test, expect } from "@playwright/test";
test.beforeEach(async ({ page }) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.goto("/?demo");
  await expect(page.locator(".operator")).toContainText("startup");
});
test("columns, zoom, overview, restore layout", async ({ page: p }) => {
  await p.getByTitle("Open startup.html").click();
  await expect(p.locator(".drawer")).toHaveClass(/full/);
  await p.locator("[data-toggle-drawer]").click();
  await expect(p.locator(".drawer")).not.toHaveClass(/full/);
  await p.locator("[data-toggle-drawer]").click();
  await expect(p.locator(".drawer")).toHaveClass(/full/);
  await p.getByTitle("Open loader.rs").click();
  await expect(p.locator(".pane")).toHaveCount(3);
  expect(
    await p.locator(".strip").evaluate((n) => n.scrollWidth > n.clientWidth),
  ).toBe(true);
  await p.getByTitle("Maximize pane").last().click();
  await expect(p.locator(".pane:visible")).toHaveCount(1);
  await p.keyboard.press("Escape");
  await p.getByTitle("Pane overview").first().click();
  await p.getByTitle("Move left").last().click();
  await p.getByRole("dialog").getByText("loader.rs").click();
  await p.reload();
  await expect(p.locator(".pane").nth(1)).toHaveAttribute(
    "data-pane",
    "review",
  );
});
test("active archive rejects rapid repeat, allows deliberate confirmation and undo", async ({
  page: p,
}) => {
  await p.getByText("Preview server").click();
  const press = () => p.keyboard.press("Alt+KeyA");
  await press();
  await press();
  await expect(
    p.getByText("Preview server", { exact: true }).first(),
  ).toBeVisible();
  await expect(p.getByRole("status")).toContainText("Stop and archive");
  await p.waitForTimeout(430);
  await press();
  await expect(p.getByText("Preview server", { exact: true })).toHaveCount(0);
  await p.getByText("Undo").click();
  await expect(p.locator(".session.chosen")).toContainText("Preview server");
  await expect(p.locator(".session.chosen .spin")).toHaveCount(0);
});
test("sidebar archive targets hovered row and changing session disarms", async ({
  page: p,
}) => {
  await p.getByTitle("Archive Cache invalidation").click();
  await p.getByText("Linux runner").click();
  await expect(p.getByRole("status")).toBeHidden();
  await p.getByTitle("Archive Cold start regression").click();
  // A running daemon needs a second press, and the hovered row stays put until then.
  await expect(p.getByRole("status")).toContainText(
    "Stop and archive “Cold start regression”?",
  );
  await expect(p.locator(".session.chosen")).toContainText("Linux runner");
  await p.waitForTimeout(430);
  await p.getByRole("button", { name: /Stop & archive/ }).click();
  await expect(p.getByText("Cold start regression", { exact: true })).toHaveCount(
    0,
  );
  await p.getByRole("button", { name: "Archive", exact: true }).click();
  await p.getByText("Cold start regression", { exact: true }).click();
  await expect(p.locator(".session.chosen")).toContainText("Cold start");
});
test("switch session via fuzzy search and persist shortcut", async ({
  page: p,
}) => {
  await p.keyboard.press("Meta+KeyK");
  await p.getByRole("textbox", { name: "Search" }).fill("rcvy");
  await p.keyboard.press("Enter");
  await expect(p.locator(".session.chosen")).toContainText("Session recovery");
  await p.getByTitle("Shortcuts").click();
  await p.locator(".result").first().click();
  await p.keyboard.press("Alt+KeyS");
  await p.reload();
  await p.keyboard.press("Alt+KeyS");
  await expect(p.getByRole("dialog")).toBeVisible();
});
