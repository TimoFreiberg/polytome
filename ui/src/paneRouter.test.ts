import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchPaneFindEvent, PANE_FIND_EVENT } from "./paneFind";
import {
  dispatchRegisteredPaneFind,
  installPaneFindBridge,
  recordPaneInteraction,
  registerPaneHandle,
  resetPaneRouterForTests,
  resolvePaneFindDestination,
  setLastInteractedPane,
  type PaneKind,
} from "./paneRouter";

interface TestPane {
  paneEl: HTMLDivElement;
  rootEl: HTMLDivElement;
  focusEl: HTMLButtonElement;
  find: ReturnType<typeof vi.fn<(query?: string) => boolean | void>>;
  dispose: () => void;
  setActive: (next: boolean) => void;
}

function mountPane(opts: {
  paneId: string;
  dataPane?: string;
  paneKind: PaneKind;
  sessionKey?: string;
  aliases?: string[];
  active?: boolean;
  hidden?: boolean;
  rsPane?: boolean;
  tabActive?: boolean;
  parent?: HTMLElement;
}): TestPane {
  const paneEl = document.createElement("div");
  paneEl.setAttribute("data-pane", opts.dataPane ?? opts.paneId);
  if (opts.hidden) paneEl.setAttribute("hidden", "");
  if (opts.rsPane) paneEl.classList.add("rs-pane");
  if (opts.tabActive !== undefined) {
    paneEl.setAttribute("data-tab-active", String(opts.tabActive));
  }

  const rootEl = document.createElement("div");
  const focusEl = document.createElement("button");
  focusEl.type = "button";
  focusEl.textContent = opts.paneId;
  rootEl.appendChild(focusEl);
  paneEl.appendChild(rootEl);
  (opts.parent ?? document.body).appendChild(paneEl);

  let active = opts.active ?? true;
  const find = vi.fn<(query?: string) => boolean | void>(() => true);
  const dispose = registerPaneHandle({
    paneId: opts.paneId,
    paneKind: opts.paneKind,
    sessionKey: () => opts.sessionKey,
    root: () => rootEl,
    paneEl: () => paneEl,
    isActive: () => active,
    aliases: () => opts.aliases ?? [],
    find,
  });

  return {
    paneEl,
    rootEl,
    focusEl,
    find,
    dispose,
    setActive(next: boolean) {
      active = next;
    },
  };
}

describe("paneRouter", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    resetPaneRouterForTests();
    installPaneFindBridge();
  });

  afterEach(() => {
    resetPaneRouterForTests();
    document.body.innerHTML = "";
  });

  describe("explicit destination routing", () => {
    const explicitCases: Array<{
      name: string;
      req: Record<string, unknown>;
      expectedPane: "chat" | "diff" | "markdown" | "editor" | "terminal";
    }> = [
      { name: "explicit paneId -> diff", req: { paneId: "diff:1" }, expectedPane: "diff" },
      { name: "explicit pane_id -> editor", req: { pane_id: "fs:src/app.ts" }, expectedPane: "editor" },
      { name: "explicit pane kind -> terminal", req: { pane: "terminal" }, expectedPane: "terminal" },
      { name: "explicit pane alias -> chat", req: { pane: "transcript" }, expectedPane: "chat" },
      { name: "explicit pane kind -> markdown", req: { pane: "markdown" }, expectedPane: "markdown" },
    ];

    it.each(explicitCases)("$name", ({ req, expectedPane }) => {
      const panes = {
        chat: mountPane({ paneId: "chat", paneKind: "transcript", aliases: ["transcript"], sessionKey: "s1" }),
        diff: mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "s1" }),
        markdown: mountPane({ paneId: "fs:README.md", paneKind: "markdown", sessionKey: "s1" }),
        editor: mountPane({ paneId: "fs:src/app.ts", paneKind: "editor", sessionKey: "s1" }),
        terminal: mountPane({ paneId: "term:1", paneKind: "terminal", sessionKey: "s1" }),
      };

      // Focus a different pane to prove explicit destination overrides focus.
      panes.chat.focusEl.focus();

      const handled = dispatchRegisteredPaneFind({ ...req, query: "needle" });
      expect(handled).toBe(true);

      for (const [key, pane] of Object.entries(panes)) {
        if (key === expectedPane) {
          expect(pane.find).toHaveBeenCalledTimes(1);
          expect(pane.find).toHaveBeenCalledWith("needle");
        } else {
          expect(pane.find).not.toHaveBeenCalled();
        }
      }
    });

    it("matches explicit pane Element and explicit target Node", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "s1" });
      chat.focusEl.focus();

      expect(dispatchRegisteredPaneFind({ pane: diff.paneEl, query: "alpha" })).toBe(true);
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(diff.find).toHaveBeenCalledWith("alpha");
      expect(chat.find).not.toHaveBeenCalled();

      expect(dispatchRegisteredPaneFind({ target: diff.focusEl, query: "beta" })).toBe(true);
      expect(diff.find).toHaveBeenCalledTimes(2);
      expect(diff.find).toHaveBeenCalledWith("beta");
      expect(chat.find).not.toHaveBeenCalled();
    });

    it("does not fall back to focus when explicit destination has no eligible match", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      chat.focusEl.focus();

      expect(dispatchRegisteredPaneFind({ paneId: "nonexistent" })).toBe(false);
      expect(chat.find).not.toHaveBeenCalled();
    });
  });

  describe("sessionKey filtering", () => {
    it("routes only to matching sessionKey and skips other sessions", () => {
      const s1Diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "local:s1" });
      const s2Diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "local:s2" });

      expect(dispatchRegisteredPaneFind({ paneId: "diff:1", sessionKey: "local:s2", query: "q" })).toBe(true);
      expect(s2Diff.find).toHaveBeenCalledTimes(1);
      expect(s2Diff.find).toHaveBeenCalledWith("q");
      expect(s1Diff.find).not.toHaveBeenCalled();

      expect(dispatchRegisteredPaneFind({ paneId: "diff:1", session_key: "local:unknown" })).toBe(false);
      expect(s1Diff.find).not.toHaveBeenCalled();
      expect(s2Diff.find).toHaveBeenCalledTimes(1);
    });
  });

  describe("pane-local origin vs sibling focus", () => {
    it("routes direct non-bubbling paneEl CustomEvent by origin over sibling focus in both directions", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", aliases: ["transcript"], sessionKey: "s1" });
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "s1" });

      // Focus chat, dispatch non-bubbling event on diffPane -> only diff opens.
      chat.focusEl.focus();
      diff.paneEl.dispatchEvent(new CustomEvent(PANE_FIND_EVENT));
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(chat.find).not.toHaveBeenCalled();

      // Focus diff, dispatch non-bubbling event on chatPane -> only chat opens.
      diff.focusEl.focus();
      chat.paneEl.dispatchEvent(new CustomEvent(PANE_FIND_EVENT));
      expect(chat.find).toHaveBeenCalledTimes(1);
      expect(diff.find).toHaveBeenCalledTimes(1);
    });

    it("never falls back to sibling pane when event originates inside an unregistered [data-pane]", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const launcherPane = document.createElement("div");
      launcherPane.setAttribute("data-pane", "launcher");
      document.body.appendChild(launcherPane);

      chat.focusEl.focus();
      launcherPane.dispatchEvent(new CustomEvent(PANE_FIND_EVENT, { bubbles: true }));
      expect(chat.find).not.toHaveBeenCalled();
    });

    it("routes explicit bubbling CustomEvent from sibling pane to requested destination", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", aliases: ["transcript"], sessionKey: "s1" });
      const editor = mountPane({ paneId: "fs:a.ts", paneKind: "editor", sessionKey: "s1" });
      editor.focusEl.focus();

      editor.focusEl.dispatchEvent(
        new CustomEvent(PANE_FIND_EVENT, {
          bubbles: true,
          cancelable: true,
          detail: { pane: "chat" },
        }),
      );
      expect(chat.find).toHaveBeenCalledTimes(1);
      expect(editor.find).not.toHaveBeenCalled();
    });

    it("routes dispatchPaneFindEvent helper cleanly", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const md = mountPane({ paneId: "fs:README.md", paneKind: "markdown", sessionKey: "s1" });
      chat.focusEl.focus();

      const ev = dispatchPaneFindEvent(md.paneEl, {
        pane: md.paneEl,
        paneId: "fs:README.md",
        sessionKey: "s1",
        query: "heading",
      });
      expect(ev.defaultPrevented).toBe(true);
      expect(md.find).toHaveBeenCalledTimes(1);
      expect(md.find).toHaveBeenCalledWith("heading");
      expect(chat.find).not.toHaveBeenCalled();
    });
  });

  describe("focus, last-interacted, and default fallbacks", () => {
    it("falls back to focused active pane on untargeted window dispatch", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "s1" });

      diff.focusEl.focus();
      window.dispatchEvent(new CustomEvent(PANE_FIND_EVENT, { detail: { query: "foo" } }));
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(diff.find).toHaveBeenCalledWith("foo");
      expect(chat.find).not.toHaveBeenCalled();
    });

    it("falls back to last interacted valid pane when focus is neutral", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff", rsPane: true, tabActive: true, sessionKey: "s1" });

      // Blur focus to document.body and record pointer interaction in diff.
      (document.activeElement as HTMLElement | null)?.blur?.();
      recordPaneInteraction(diff.focusEl);

      window.dispatchEvent(new CustomEvent(PANE_FIND_EVENT));
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(chat.find).not.toHaveBeenCalled();

      // If the rs-pane tab becomes inactive, lastInteractedPane is skipped in favor of layout default (chat).
      diff.paneEl.setAttribute("data-tab-active", "false");
      window.dispatchEvent(new CustomEvent(PANE_FIND_EVENT));
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(chat.find).toHaveBeenCalledTimes(1);
    });

    it("falls back to caller-provided defaultPane when no focus or last interaction exists", () => {
      const chat = mountPane({ paneId: "chat", paneKind: "transcript", sessionKey: "s1" });
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff", sessionKey: "s1" });

      expect(dispatchRegisteredPaneFind({ defaultPane: diff.paneEl })).toBe(true);
      expect(diff.find).toHaveBeenCalledTimes(1);
      expect(chat.find).not.toHaveBeenCalled();

      expect(dispatchRegisteredPaneFind({ defaultPane: "chat" })).toBe(true);
      expect(chat.find).toHaveBeenCalledTimes(1);
    });
  });

  describe("eligibility, cleanup, and single-recipient invariants", () => {
    it("skips hidden, disconnected, and inactive panes", () => {
      const hiddenPane = mountPane({ paneId: "diff:hidden", paneKind: "diff", hidden: true });
      const inactivePane = mountPane({ paneId: "diff:inactive", paneKind: "diff", active: false });
      const detachedPane = mountPane({ paneId: "diff:detached", paneKind: "diff" });
      detachedPane.paneEl.remove();

      expect(resolvePaneFindDestination({ paneId: "diff:hidden" })).toBeNull();
      expect(resolvePaneFindDestination({ paneId: "diff:inactive" })).toBeNull();
      expect(resolvePaneFindDestination({ paneId: "diff:detached" })).toBeNull();

      // Activating makes it eligible.
      inactivePane.setActive(true);
      expect(resolvePaneFindDestination({ paneId: "diff:inactive" })?.paneId).toBe("diff:inactive");
      expect(hiddenPane.find).not.toHaveBeenCalled();
    });

    it("stops routing to a pane after its cleanup function runs", () => {
      const diff = mountPane({ paneId: "diff:1", paneKind: "diff" });
      expect(dispatchRegisteredPaneFind({ paneId: "diff:1" })).toBe(true);
      expect(diff.find).toHaveBeenCalledTimes(1);

      diff.dispose();
      diff.dispose(); // idempotent

      expect(dispatchRegisteredPaneFind({ paneId: "diff:1" })).toBe(false);
      expect(diff.find).toHaveBeenCalledTimes(1);
    });

    it("invokes at most one recipient even when multiple active panes share an alias", () => {
      const first = mountPane({ paneId: "diff:1", paneKind: "diff", aliases: ["diff"] });
      const second = mountPane({ paneId: "diff:2", paneKind: "diff", aliases: ["diff"] });
      setLastInteractedPane(null);

      expect(dispatchRegisteredPaneFind({ pane: "diff" })).toBe(true);
      const totalCalls = first.find.mock.calls.length + second.find.mock.calls.length;
      expect(totalCalls).toBe(1);
    });
  });
});
