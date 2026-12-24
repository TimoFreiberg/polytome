import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const evidenceDir = process.env.PT_N4_EVIDENCE_DIR;
const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function nextLine(child: ChildProcess, label: string): Promise<string> {
  const lines = createInterface({ input: child.stdout! });
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => {
        throw new Error(`${label} exited early (${code})`);
      }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} timeout`)), 15_000);
      }),
    ]);
    return String(line);
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
  }
}

test.use({
  launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] },
});

test.describe("N4 sidebar pinning and activity filters", () => {
  test("pinning projects & sessions persists across reload and preserves stable order", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const projectGroups = () =>
      p
        .locator("[data-project-group]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-project-group")),
        );
    const sessionIds = () =>
      p
        .locator("[data-session-id]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-session-id")),
        );

    expect(await projectGroups()).toEqual(["local:atlas", "ssh:mini:rex"]);
    expect(await sessionIds()).toEqual(["a", "b", "c", "d", "e", "f"]);

    // Pin the second project ("rex") -> moves to the top.
    await p.locator('[data-project-group="ssh:mini:rex"] [aria-haspopup="menu"]').click();
    await p.locator("[data-toggle-pin-project]").click();
    await expect(
      p.locator('[data-project-group="ssh:mini:rex"]'),
    ).toHaveAttribute("data-project-pinned", "true");
    expect(await projectGroups()).toEqual(["ssh:mini:rex", "local:atlas"]);

    // Pin two sessions in "atlas" ("d" then "c") -> pinned sessions sort to top
    // while preserving their relative source order ("c" before "d").
    await p.locator('[data-session-pin="d"]').click();
    await p.locator('[data-session-pin="c"]').click();
    await expect(p.locator('[data-session-id="c"]')).toHaveAttribute(
      "data-session-pinned",
      "true",
    );
    await expect(p.locator('[data-session-id="d"]')).toHaveAttribute(
      "data-session-pinned",
      "true",
    );
    expect(await sessionIds()).toEqual(["e", "f", "c", "d", "a", "b"]);

    // Gate V normal desktop screenshot (1340x870).
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await p.screenshot({ path: join(evidenceDir, "n4-normal.png") });
    }

    // Reload and assert both project and session pins persisted.
    await p.reload();
    await expect(p.locator(".sidebar")).toBeVisible();
    expect(await projectGroups()).toEqual(["ssh:mini:rex", "local:atlas"]);
    expect(await sessionIds()).toEqual(["e", "f", "c", "d", "a", "b"]);

    // Unpin project and sessions -> restores original order.
    await p.locator('[data-project-group="ssh:mini:rex"] [aria-haspopup="menu"]').click();
    await p.locator("[data-toggle-pin-project]").click();
    await p.locator('[data-session-pin="c"]').click();
    await p.locator('[data-session-pin="d"]').click();
    expect(await projectGroups()).toEqual(["local:atlas", "ssh:mini:rex"]);
    expect(await sessionIds()).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  test("filter menu filters accurately with live counts, dismissal, active badge, empty reset, and narrow layout", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".sidebar-filters")).toHaveCount(0);
    await expect(p.locator(".filter-chip")).toHaveCount(0);
    await expect(p.locator(".sidebar-clear-unreads")).toHaveCount(0);

    const trigger = p.locator("[data-sidebar-filter-trigger]");
    const menu = p.locator("[data-sidebar-filter-menu]");
    await expect(trigger).toBeVisible();
    await expect(p.locator("[data-sidebar-filter-dot]")).toHaveCount(0);

    const sessionIds = () =>
      p
        .locator("[data-session-id]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-session-id")),
        );
    const projectGroups = () =>
      p
        .locator("[data-project-group]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-project-group")),
        );

    const openFilterMenu = async () => {
      await trigger.click();
      await expect(menu).toBeVisible();
    };

    // Pin "d" (Preview server, running) so running sessions in atlas are ordered ["d", "b"].
    await p.locator('[data-session-pin="d"]').click();
    expect(await sessionIds()).toEqual(["d", "a", "b", "c", "e", "f"]);

    // Opening the menu lists All / Waiting / Running / Unread / Failed with live counts.
    await openFilterMenu();
    await expect(menu.locator('[data-filter-count="all"]')).toHaveText("6");
    await expect(menu.locator('[data-filter-count="waiting"]')).toHaveText("1");
    await expect(menu.locator('[data-filter-count="running"]')).toHaveText("2");
    await expect(menu.locator('[data-filter-count="unread"]')).toHaveText("1");
    await expect(menu.locator('[data-filter-count="failed"]')).toHaveText("1");
    await expect(menu.locator('[data-filter-option="all"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Dismisses on Escape and on outside click.
    await p.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await openFilterMenu();
    await p.locator(".operator").click();
    await expect(menu).toHaveCount(0);

    // Waiting filter -> only "c" (Cache invalidation), empty "rex" group hidden, active badge shown.
    await openFilterMenu();
    await menu.locator('[data-filter-option="waiting"]').click();
    await expect(menu).toHaveCount(0);
    await expect(trigger).toHaveAttribute("data-filter-active", "waiting");
    await expect(p.locator("[data-sidebar-filter-dot]")).toBeVisible();
    expect(await sessionIds()).toEqual(["c"]);
    expect(await projectGroups()).toEqual(["local:atlas"]);

    // Running filter -> "d" then "b" (strictly preserving pinned/stable order).
    await openFilterMenu();
    await expect(menu.locator('[data-filter-option="waiting"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(menu.locator("[data-filter-clear]")).toBeVisible();
    await menu.locator('[data-filter-option="running"]').click();
    expect(await sessionIds()).toEqual(["d", "b"]);
    expect(await projectGroups()).toEqual(["local:atlas"]);

    // Unread filter -> only "e" (Remote shell), empty "atlas" group hidden.
    await openFilterMenu();
    await menu.locator('[data-filter-option="unread"]').click();
    expect(await sessionIds()).toEqual(["e"]);
    expect(await projectGroups()).toEqual(["ssh:mini:rex"]);

    // Failed filter -> only "f" (Linux runner).
    await openFilterMenu();
    await menu.locator('[data-filter-option="failed"]').click();
    expect(await sessionIds()).toEqual(["f"]);
    expect(await projectGroups()).toEqual(["ssh:mini:rex"]);

    // Archive "f" so 0 failed sessions remain -> compact empty state + 1-click Show all.
    await p.getByTitle("Archive Linux runner").click();
    await expect(p.locator("[data-sidebar-filter-empty]")).toContainText(
      "No failed sessions",
    );
    await p.locator("[data-sidebar-filter-reset]").click();
    await expect(p.locator("[data-sidebar-filter-dot]")).toHaveCount(0);
    expect(await sessionIds()).toEqual(["d", "a", "b", "c", "e"]);

    // Narrow viewport (760x520): sidebar header & filter menu fit cleanly without clipping.
    await p.setViewportSize({ width: 760, height: 520 });
    await openFilterMenu();
    await menu.locator('[data-filter-option="running"]').click();
    expect(await sessionIds()).toEqual(["d", "b"]);
    const overflow = await p.evaluate(() => {
      const sidebar = document.querySelector(".sidebar");
      return {
        sidebarClipped: sidebar
          ? sidebar.scrollWidth > sidebar.clientWidth + 1
          : true,
      };
    });
    expect(overflow).toEqual({
      sidebarClipped: false,
    });

    // Gate V narrow screenshot (760x520).
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await p.screenshot({ path: join(evidenceDir, "n4-narrow.png") });
    }
  });

  test("View activity bell appears at >=2 unreads, toggles activity view, and menu exposes Mark all as read", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");

    const sessionIds = () =>
      p
        .locator("[data-session-id]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-session-id")),
        );

    const bell = p.locator("[data-activity-view-toggle]");
    const filterTrigger = p.locator("[data-sidebar-filter-trigger]");
    const filterMenu = p.locator("[data-sidebar-filter-menu]");

    // Demo starts with 1 unread session ("e") -> bell button is hidden (< 2 unreads).
    await expect(p.locator(".sidebar-clear-unreads")).toHaveCount(0);
    await expect(bell).toHaveCount(0);

    // Mark a second session ("b") as unread -> bell button appears.
    await p.locator('[data-session-id="b"]').click({ button: "right" });
    await p.locator("[data-ctx-toggle-unread]").click();
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute("aria-label", "View activity");
    await expect(bell).toHaveAttribute("aria-pressed", "false");

    // Clicking bell toggles Activity view (shows active/unread/waiting/failed, hides idle "a").
    await bell.click();
    await expect(bell).toHaveAttribute("aria-pressed", "true");
    await expect(bell).toHaveAttribute("aria-label", "Turn off activity view");
    expect(await sessionIds()).toEqual(["b", "c", "d", "e", "f"]);

    // Toggling off restores the full project-grouped list.
    await bell.click();
    await expect(bell).toHaveAttribute("aria-pressed", "false");
    expect(await sessionIds()).toEqual(["a", "b", "c", "d", "e", "f"]);

    // Mark all as read is available inside the filter menu and clears unreads, hiding the bell.
    await filterTrigger.click();
    await expect(filterMenu).toBeVisible();
    const markAllRead = filterMenu.locator("[data-clear-all-unreads]");
    await expect(markAllRead).toHaveText("Mark all as read");
    await markAllRead.click();
    await expect(filterMenu).toHaveCount(0);
    await expect(bell).toHaveCount(0);

    // Re-opening filter menu shows 0 unreads and hides Mark all as read.
    await filterTrigger.click();
    await expect(filterMenu.locator('[data-filter-count="unread"]')).toHaveText(
      "0",
    );
    await expect(filterMenu.locator("[data-clear-all-unreads]")).toHaveCount(0);
  });

  test("filter menu supports keyboard-only navigation, Tab dismissal without stealing focus, and viewport clamping in a short window", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    // Short window so the filter menu must clamp max-height and scroll internally.
    await p.setViewportSize({ width: 960, height: 260 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    const trigger = p.locator("[data-sidebar-filter-trigger]");
    const menu = p.locator("[data-sidebar-filter-menu]");
    const sessionIds = () =>
      p
        .locator("[data-session-id]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-session-id")),
        );

    // Focus trigger and open with ArrowDown -> checked option ("all") receives focus.
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await p.keyboard.press("ArrowDown");
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-filter-option="all"]')).toBeFocused();

    // Menu must stay clamped within the short 320px viewport and scroll internally.
    const clampInfo = await menu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        vh: window.innerHeight,
        vw: window.innerWidth,
        overflowY: style.overflowY,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    expect(clampInfo.top).toBeGreaterThanOrEqual(0);
    expect(clampInfo.bottom).toBeLessThanOrEqual(clampInfo.vh);
    expect(clampInfo.left).toBeGreaterThanOrEqual(0);
    expect(clampInfo.right).toBeLessThanOrEqual(clampInfo.vw);
    expect(clampInfo.overflowY).toBe("auto");
    expect(clampInfo.scrollHeight).toBeGreaterThan(clampInfo.clientHeight);

    // End jumps to the last enabled option ("Archived sessions…")
    // and scrolls it into view inside the clamped menu.
    await p.keyboard.press("End");
    const lastOption = menu.locator("[data-filter-archived]");
    await expect(lastOption).toBeFocused();
    const lastVisible = await menu.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      if (!active) return false;
      const mr = el.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      return ar.top >= mr.top - 1 && ar.bottom <= mr.bottom + 1;
    });
    expect(lastVisible).toBe(true);

    // Home jumps back to the first option ("all") and scrolls it into view.
    await p.keyboard.press("Home");
    await expect(menu.locator('[data-filter-option="all"]')).toBeFocused();

    // ArrowDown twice -> "running", then Enter activates and returns focus to trigger.
    await p.keyboard.press("ArrowDown");
    await expect(menu.locator('[data-filter-option="waiting"]')).toBeFocused();
    await p.keyboard.press("ArrowDown");
    await expect(menu.locator('[data-filter-option="running"]')).toBeFocused();
    await p.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("data-filter-active", "running");
    expect(await sessionIds()).toEqual(["b", "d"]);

    // Re-open with Space -> currently checked option ("running") is focused!
    await p.keyboard.press("Space");
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-filter-option="running"]')).toBeFocused();

    // ArrowUp -> "waiting", Escape closes and returns focus to trigger without changing filter.
    await p.keyboard.press("ArrowUp");
    await expect(menu.locator('[data-filter-option="waiting"]')).toBeFocused();
    await p.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await sessionIds()).toEqual(["b", "d"]);

    // Re-open with Enter -> Space on "Clear filter" resets filter and returns focus to trigger.
    await p.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-filter-option="running"]')).toBeFocused();
    await p.keyboard.press("End");
    await expect(menu.locator("[data-filter-archived]")).toBeFocused();
    await p.keyboard.press("ArrowUp");
    await expect(menu.locator("[data-clear-all-unreads]")).toBeFocused();
    await p.keyboard.press("ArrowUp");
    await expect(menu.locator("[data-filter-clear]")).toBeFocused();
    await p.keyboard.press("Space");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await sessionIds()).toEqual(["a", "b", "c", "d", "e", "f"]);

    // Re-open with ArrowUp -> Tab must dismiss the menu WITHOUT stealing Tab
    // (focus moves naturally to the next focusable control outside the trigger and menu).
    await p.keyboard.press("ArrowUp");
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-filter-option="all"]')).toBeFocused();
    await p.keyboard.press("Tab");
    await expect(menu).toHaveCount(0);
    const focusAfterTab = await p.evaluate(() => {
      const el = document.activeElement;
      return {
        hasTarget: !!el && el !== document.body,
        isTrigger: !!el?.matches("[data-sidebar-filter-trigger]"),
        inMenu: !!el?.closest("[data-sidebar-filter-menu]"),
      };
    });
    expect(focusAfterTab).toEqual({
      hasTarget: true,
      isTrigger: false,
      inMenu: false,
    });
  });

  test("live host persists pinned projects and starred sessions across page reload", async ({
    page: p,
  }) => {
    test.setTimeout(90_000);
    test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

    const runtimeDir = await mkdtemp(join(tmpdir(), "pt-n4-live-"));
    const dataDir = join(runtimeDir, "data");
    const stateDir = join(runtimeDir, "state");
    const projAlpha = join(runtimeDir, "project-alpha");
    const projBeta = join(runtimeDir, "project-beta");
    const children: ChildProcess[] = [];

    p.on("pageerror", (err) => {
      throw err;
    });

    try {
      await Promise.all([
        mkdir(dataDir, { recursive: true }),
        mkdir(stateDir, { recursive: true }),
        mkdir(projAlpha, { recursive: true }),
        mkdir(projBeta, { recursive: true }),
      ]);

      const spawnSim = async (
        projectDir: string,
        sessionId: string,
        title: string,
      ) => {
        const child = spawn(
          resolve(simBinary!),
          [
            "--data-dir",
            dataDir,
            "--project-dir",
            projectDir,
            "--session-id",
            sessionId,
            "--title",
            title,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        children.push(child);
        await nextLine(child, `pt-sim-fixture(${sessionId})`);
        return child;
      };

      await spawnSim(projAlpha, "0n4alpha1", "Alpha one");
      await spawnSim(projAlpha, "0n4alpha2", "Alpha two");
      await spawnSim(projBeta, "0n4beta1", "Beta one");

      const host = spawn(
        resolve(hostBinary!),
        ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PT_NO_BROWSER_OPEN: "1" },
        },
      );
      children.push(host);
      const bootUrl = await nextLine(host, "pt-headless-host");

      await p.setViewportSize({ width: 1340, height: 870 });
      await p.goto(bootUrl);
      await expect(p.locator("[data-session-id]")).toHaveCount(3, {
        timeout: 15_000,
      });

      const projectGroups = () =>
        p
          .locator("[data-project-group]")
          .evaluateAll((els) =>
            els.map((el) => el.getAttribute("data-project-group")),
          );

      const initialGroups = await projectGroups();
      expect(initialGroups).toHaveLength(2);
      const secondGroup = initialGroups[1]!;

      // Pin the second project group -> moves to top.
      await p.locator(`[data-project-group="${secondGroup}"] [aria-haspopup="menu"]`).click();
      await p.locator("[data-toggle-pin-project]").click();
      await expect
        .poll(projectGroups)
        .toEqual([secondGroup, initialGroups[0]!]);

      // Pin the second session in project-alpha ("local:0n4alpha2") via toggle_star.
      const alphaSessionIds = () =>
        p
          .locator('[data-session-id^="local:0n4alpha"]')
          .evaluateAll((els) =>
            els.map((el) => el.getAttribute("data-session-id")),
          );
      const initialAlpha = await alphaSessionIds();
      expect(initialAlpha).toHaveLength(2);
      const secondAlpha = initialAlpha[1]!;

      await p.locator(`[data-session-pin="${secondAlpha}"]`).click();
      await expect
        .poll(alphaSessionIds)
        .toEqual([secondAlpha, initialAlpha[0]!]);

      // Full page reload: both project pin (client-store.json) and session star persist.
      await p.reload();
      await expect(p.locator("[data-session-id]")).toHaveCount(3, {
        timeout: 15_000,
      });
      expect(await projectGroups()).toEqual([secondGroup, initialGroups[0]!]);
      expect(await alphaSessionIds()).toEqual([secondAlpha, initialAlpha[0]!]);
      await expect(
        p.locator(`[data-project-group="${secondGroup}"]`),
      ).toHaveAttribute("data-project-pinned", "true");
      await expect(
        p.locator(`[data-session-id="${secondAlpha}"]`),
      ).toHaveAttribute("data-session-pinned", "true");
    } finally {
      for (const child of children) stopChild(child);
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });

  test("filter menu portals into .shell outside .sidebar so it is not clipped or offset", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1280, height: 840 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // Narrow the sidebar below the filter menu's 192px min-width.
    await p.evaluate(() => {
      const shell = document.querySelector<HTMLElement>(".shell");
      shell?.style.setProperty("--left-sidebar-width", "160px");
    });

    const trigger = p.locator("[data-sidebar-filter-trigger]");
    const menu = p.locator("[data-sidebar-filter-menu]");
    await trigger.click();
    await expect(menu).toBeVisible();

    const desktopInfo = await menu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
      const triggerEl = document.querySelector<HTMLElement>(
        "[data-sidebar-filter-trigger]",
      )!;
      const sidebarEl = document.querySelector<HTMLElement>("aside.sidebar")!;
      const menuRect = el.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      const sidebarRect = sidebarEl.getBoundingClientRect();
      return {
        inShell: !!el.closest(".shell"),
        inSidebar: !!el.closest("aside.sidebar"),
        menuWidth: menuRect.width,
        menuTop: menuRect.top,
        menuRight: menuRect.right,
        triggerBottom: triggerRect.bottom,
        sidebarWidth: sidebarRect.width,
      };
    });

    expect(desktopInfo.inShell).toBe(true);
    expect(desktopInfo.inSidebar).toBe(false);
    expect(desktopInfo.sidebarWidth).toBeLessThanOrEqual(162);
    expect(desktopInfo.menuWidth).toBeGreaterThanOrEqual(192);
    expect(desktopInfo.menuRight).toBeGreaterThan(desktopInfo.sidebarWidth);
    expect(
      Math.abs(desktopInfo.menuTop - (desktopInfo.triggerBottom + 6)),
    ).toBeLessThanOrEqual(2);

    // Dismiss via outside click and verify narrow-viewport drawer (<= 730px) alignment.
    await p.mouse.click(900, 400);
    await expect(menu).toHaveCount(0);

    await p.setViewportSize({ width: 680, height: 800 });
    const sidebar = p.locator("aside.sidebar");
    if (!(await sidebar.isVisible())) {
      await p.locator("[data-sidebar-toggle]").click();
      await expect(sidebar).toBeVisible();
    }
    await trigger.click();
    await expect(menu).toBeVisible();

    const narrowInfo = await menu.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
      const triggerEl = document.querySelector<HTMLElement>(
        "[data-sidebar-filter-trigger]",
      )!;
      const menuRect = el.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      return {
        inShell: !!el.closest(".shell"),
        inSidebar: !!el.closest("aside.sidebar"),
        menuTop: menuRect.top,
        triggerBottom: triggerRect.bottom,
      };
    });

    expect(narrowInfo.inShell).toBe(true);
    expect(narrowInfo.inSidebar).toBe(false);
    expect(
      Math.abs(narrowInfo.menuTop - (narrowInfo.triggerBottom + 6)),
    ).toBeLessThanOrEqual(2);
  });

  test("auto-expands collapsed projects while filtered without mutating fold, shows dismissible chip without duplicate Mark all read, pin badges/dividers, and session snooze", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");

    // 1. Pin project + session -> shows pin badge & dividers.
    await p
      .locator('[data-project-group="ssh:mini:rex"] [aria-haspopup="menu"]')
      .click();
    await p.locator("[data-toggle-pin-project]").click();
    await expect(
      p.locator('[data-project-group="ssh:mini:rex"] [data-project-pin-badge]'),
    ).toBeVisible();
    await expect(p.locator("[data-project-pin-divider]")).toHaveCount(1);

    await p.locator('[data-session-pin="d"]').click();
    await expect(p.locator("[data-session-pin-divider]")).toHaveCount(1);

    // Unpin to keep subsequent assertions clean.
    await p
      .locator('[data-project-group="ssh:mini:rex"] [aria-haspopup="menu"]')
      .click();
    await p.locator("[data-toggle-pin-project]").click();
    await p.locator('[data-session-pin="d"]').click();

    // 2. Collapse "atlas", activate "Waiting" filter -> auto-expands "atlas" without mutating fold.
    const atlasBtn = p.locator('[data-project-group="local:atlas"] button.project');
    await atlasBtn.click();
    await expect(atlasBtn).toHaveAttribute("aria-expanded", "false");
    await expect(p.locator('[data-session-id="c"]')).toHaveCount(0);

    await p.locator("[data-sidebar-filter-trigger]").click();
    await p.locator('[data-filter-option="waiting"]').click();
    await expect(p.locator("[data-sidebar-active-filter]")).toBeVisible();
    await expect(p.locator("[data-sidebar-mark-all-read]")).toHaveCount(0);
    await expect(p.locator('[data-session-id="c"]')).toBeVisible();

    const storedFoldDuringFilter = await p.evaluate(() =>
      localStorage.getItem("pt:fold"),
    );
    expect(storedFoldDuringFilter).toContain("atlas");

    // "Mark all as read" lives in the filter menu (no duplicate chip button).
    await p.locator("[data-sidebar-filter-trigger]").click();
    await expect(p.locator("[data-clear-all-unreads]")).toHaveText("Mark all as read");
    await p.locator("[data-clear-all-unreads]").click();

    // Dismiss active filter chip -> "atlas" returns to its collapsed state.
    await p.locator("[data-sidebar-active-filter-dismiss]").click();
    await expect(p.locator("[data-sidebar-active-filter]")).toHaveCount(0);
    await expect(atlasBtn).toHaveAttribute("aria-expanded", "false");
    await expect(p.locator('[data-session-id="c"]')).toHaveCount(0);

    // Re-expand "atlas".
    await atlasBtn.click();
    await expect(p.locator('[data-session-id="b"]')).toBeVisible();

    // 3. Session snooze: snooze "b" for 1h -> moves into Snoozed section with badge, persists across reload, unsnoozes cleanly.
    await p.locator('[data-session-id="b"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-snooze-1h]")).toBeVisible();
    await expect(p.locator("[data-ctx-snooze-tomorrow]")).toBeVisible();
    await expect(p.locator("[data-ctx-snooze-reply]")).toBeVisible();
    await p.locator("[data-ctx-snooze-1h]").click();

    const snoozedSection = p.locator("[data-snoozed-section]");
    await expect(snoozedSection).toBeVisible();
    await expect(snoozedSection.locator("[data-snoozed-count]")).toHaveText("1");
    const snoozedRow = snoozedSection.locator('[data-session-id="b"]');
    await expect(snoozedRow).toBeVisible();
    await expect(snoozedRow.locator("[data-snooze-badge]")).toContainText("1h");

    // Persists across reload.
    await p.reload();
    await expect(p.locator("[data-snoozed-section] [data-session-id='b']")).toBeVisible();

    // Unsnooze restores row to normal project list and removes Snoozed section.
    await p.locator('[data-session-unsnooze="b"]').click({ force: true });
    await expect(p.locator("[data-snoozed-section]")).toHaveCount(0);
    await expect(p.locator('[data-session-id="b"]')).toBeVisible();
  });

  test("sidebar scroll container keeps >= 16px right clearance for expanded hover scrollbar without horizontal overflow", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");
    await expect(p.locator('[data-session-id="a"]')).toBeVisible();

    // Snooze one session so `.sidebar-snoozed-count` is also rendered inside `.sidebar > .scroll`.
    await p.locator('[data-session-id="b"]').click({ button: "right" });
    await p.locator("[data-ctx-snooze-1h]").click();
    await expect(p.locator("[data-snoozed-count]")).toBeVisible();

    const measureClearance = async () => {
      await p.locator('[data-session-id="a"]').hover();
      return p.evaluate(() => {
        const sidebar = document.querySelector<HTMLElement>(".sidebar");
        const scroll = document.querySelector<HTMLElement>(".sidebar > .scroll");
        if (!sidebar || !scroll) {
          throw new Error("Missing .sidebar or .sidebar > .scroll");
        }
        const sidebarRect = sidebar.getBoundingClientRect();
        const scrollRect = scroll.getBoundingClientRect();
        const clearanceOf = (selector: string) => {
          const el = scroll.querySelector<HTMLElement>(selector);
          if (!el) throw new Error(`Missing ${selector}`);
          return scrollRect.right - el.getBoundingClientRect().right;
        };
        return {
          sidebarOverflow: sidebar.scrollWidth - sidebar.clientWidth,
          scrollOverflow: scroll.scrollWidth - scroll.clientWidth,
          scrollRightDelta: Math.abs(scrollRect.right - sidebarRect.right),
          sessionTimeClearance: clearanceOf('[data-session-id="a"] .session-time'),
          archiveClearance: clearanceOf('[data-session-id="a"] .archive'),
          pinClearance: clearanceOf('[data-session-id="a"] .session-pin'),
          projectActionsClearance: clearanceOf(
            '[data-project-group="local:atlas"] .project-actions',
          ),
          snoozedCountClearance: clearanceOf(".sidebar-snoozed-count"),
        };
      });
    };

    const desktop = await measureClearance();
    expect(desktop.sidebarOverflow).toBeLessThanOrEqual(0);
    expect(desktop.scrollOverflow).toBeLessThanOrEqual(0);
    expect(desktop.scrollRightDelta).toBeLessThanOrEqual(1);
    expect(desktop.sessionTimeClearance).toBeGreaterThanOrEqual(16);
    expect(desktop.archiveClearance).toBeGreaterThanOrEqual(16);
    expect(desktop.pinClearance).toBeGreaterThanOrEqual(16);
    expect(desktop.projectActionsClearance).toBeGreaterThanOrEqual(16);
    expect(desktop.snoozedCountClearance).toBeGreaterThanOrEqual(16);

    // Narrow viewport preserves clearance without horizontal overflow.
    await p.setViewportSize({ width: 760, height: 520 });
    const narrow = await measureClearance();
    expect(narrow.sidebarOverflow).toBeLessThanOrEqual(0);
    expect(narrow.scrollOverflow).toBeLessThanOrEqual(0);
    expect(narrow.scrollRightDelta).toBeLessThanOrEqual(1);
    expect(narrow.sessionTimeClearance).toBeGreaterThanOrEqual(16);
    expect(narrow.archiveClearance).toBeGreaterThanOrEqual(16);
    expect(narrow.pinClearance).toBeGreaterThanOrEqual(16);
    expect(narrow.projectActionsClearance).toBeGreaterThanOrEqual(16);
    expect(narrow.snoozedCountClearance).toBeGreaterThanOrEqual(16);
  });

  test("sidebar resize handle does not overlap outer scrollbar thumb, allowing vertical scrollbar drag without resizing", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 600 });
    await p.goto("/?demo");
    await expect(p.locator(".operator")).toContainText("startup");
    await expect(p.locator('[data-session-id="a"]')).toBeVisible();

    // Populate enough rows inside .sidebar > .scroll so it overflows vertically,
    // and exercise the 7px non-overlay ::-webkit-scrollbar rule deterministically
    // regardless of host overlay-scrollbar preferences.
    const metrics = await p.evaluate(() => {
      const scroll = document.querySelector<HTMLElement>(".sidebar > .scroll");
      const sample = scroll?.querySelector<HTMLElement>('[data-session-id="a"]');
      if (!scroll || !sample || !sample.parentElement) {
        throw new Error("Missing .sidebar > .scroll or sample session row");
      }
      scroll.style.scrollbarWidth = "auto";
      scroll.style.scrollbarColor = "auto";
      for (let i = 0; i < 24; i += 1) {
        const clone = sample.cloneNode(true) as HTMLElement;
        clone.setAttribute("data-session-id", `overflow-${i}`);
        sample.parentElement.appendChild(clone);
      }
      scroll.scrollTop = 0;
      const sidebar = document.querySelector<HTMLElement>("aside.sidebar")!;
      const resizer = document.querySelector<HTMLElement>(".sidebar-resize")!;
      const sidebarRect = sidebar.getBoundingClientRect();
      const scrollRect = scroll.getBoundingClientRect();
      const resizerRect = resizer.getBoundingClientRect();

      // Hit-test along the rightmost 1-2px of .sidebar > .scroll (outer scrollbar thumb area).
      const sampleYs = [
        scrollRect.top + 12,
        scrollRect.top + scrollRect.height / 2,
        scrollRect.bottom - 12,
      ];
      const hitResizerAtOuterEdge = sampleYs.some((y) =>
        [scrollRect.right - 1, scrollRect.right - 2].some((x) => {
          const hit = document.elementFromPoint(x, y);
          return !!hit?.closest(".sidebar-resize");
        }),
      );

      return {
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
        scrollbarWidth: scroll.offsetWidth - scroll.clientWidth,
        sidebarWidth: sidebarRect.width,
        scrollTop: scroll.scrollTop,
        scrollRect: {
          top: scrollRect.top,
          bottom: scrollRect.bottom,
          right: scrollRect.right,
          height: scrollRect.height,
        },
        resizerRect: {
          left: resizerRect.left,
          top: resizerRect.top,
          width: resizerRect.width,
          height: resizerRect.height,
        },
        hitResizerAtOuterEdge,
      };
    });

    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 200);
    expect(metrics.scrollbarWidth).toBeGreaterThanOrEqual(7);
    expect(metrics.resizerRect.left).toBeGreaterThanOrEqual(
      metrics.scrollRect.right - 0.5,
    );
    expect(metrics.hitResizerAtOuterEdge).toBe(false);

    // Drag vertically at the outer scrollbar thumb (2px inside scrollRect.right)
    // and verify .sidebar > .scroll scrolls without changing the sidebar width.
    const thumbX = metrics.scrollRect.right - 2;
    const thumbStartY = metrics.scrollRect.top + 12;
    const thumbEndY = Math.min(
      metrics.scrollRect.bottom - 12,
      thumbStartY + 180,
    );
    await p.mouse.move(thumbX, thumbStartY);
    await p.mouse.down();
    await p.waitForTimeout(50);
    await p.mouse.move(thumbX, thumbEndY, { steps: 10 });
    await expect(p.locator(".shell")).not.toHaveAttribute("data-resizing", "true");
    await p.waitForTimeout(50);
    await p.mouse.up();

    const afterScrollDrag = await p.evaluate(() => {
      const sidebar = document.querySelector<HTMLElement>("aside.sidebar")!;
      const scroll = document.querySelector<HTMLElement>(".sidebar > .scroll")!;
      return {
        sidebarWidth: sidebar.getBoundingClientRect().width,
        scrollTop: scroll.scrollTop,
      };
    });
    expect(afterScrollDrag.scrollTop).toBeGreaterThan(0);
    expect(Math.round(afterScrollDrag.sidebarWidth)).toBe(
      Math.round(metrics.sidebarWidth),
    );

    // Dragging .sidebar-resize horizontally still resizes the sidebar cleanly.
    const resizeStartX =
      metrics.resizerRect.left + metrics.resizerRect.width / 2;
    const resizeY = metrics.resizerRect.top + metrics.resizerRect.height / 2;
    await p.mouse.move(resizeStartX, resizeY);
    await p.mouse.down();
    await p.mouse.move(resizeStartX + 60, resizeY, { steps: 6 });
    await expect(p.locator(".shell")).toHaveAttribute("data-resizing", "true");
    await p.mouse.up();
    await expect(p.locator(".shell")).not.toHaveAttribute("data-resizing", "true");

    const resizedWidth = await p
      .locator("aside.sidebar")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(resizedWidth).toBeGreaterThanOrEqual(
      Math.round(metrics.sidebarWidth) + 50,
    );
  });
});
