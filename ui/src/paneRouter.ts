import { PANE_FIND_EVENT, type PaneFindEventDetail } from "./paneFind";

export type PaneKind =
  | "transcript"
  | "diff"
  | "markdown"
  | "editor"
  | "terminal";

export interface PaneHandle {
  paneId: string;
  paneKind: PaneKind;
  sessionKey?: () => string | null | undefined;
  root: () => HTMLElement | null;
  paneEl?: () => HTMLElement | null;
  isActive: () => boolean;
  aliases?: () => string[];
  find?: (query?: string) => boolean | void;
}

export interface PaneFindRequest {
  paneId?: string;
  pane_id?: string;
  pane?: Element | string | null;
  target?: Node | null;
  sessionKey?: string;
  session_key?: string;
  query?: string;
  origin?: EventTarget | null;
  defaultPane?: Element | string | null;
}

interface RegisteredEntry {
  readonly token: symbol;
  readonly handle: PaneHandle;
  readonly order: number;
}

const registry: RegisteredEntry[] = [];
let nextOrder = 1;
let lastInteractedPane: Element | null = null;
let bridgeInstalled = false;

function resolvePaneElement(handle: PaneHandle): HTMLElement | null {
  const explicit = handle.paneEl?.();
  if (explicit) return explicit;
  return handle.root()?.closest<HTMLElement>("[data-pane]") ?? null;
}

function collectHandleIds(handle: PaneHandle): Set<string> {
  const ids = new Set<string>();
  if (handle.paneId) ids.add(handle.paneId);
  if (handle.paneKind) ids.add(handle.paneKind);
  for (const alias of handle.aliases?.() ?? []) {
    if (alias) ids.add(alias);
  }
  const paneAttr = resolvePaneElement(handle)?.getAttribute("data-pane");
  if (paneAttr) ids.add(paneAttr);
  return ids;
}

function handleMatchesNode(handle: PaneHandle, node: Node): boolean {
  const paneEl = resolvePaneElement(handle);
  if (paneEl && (node === paneEl || paneEl.contains(node))) return true;
  const root = handle.root();
  if (root && (node === root || root.contains(node))) return true;
  return false;
}

function handleMatchesPaneElement(handle: PaneHandle, pane: Element): boolean {
  const paneEl = resolvePaneElement(handle);
  if (paneEl) return paneEl === pane;
  const root = handle.root();
  return !!root && (root === pane || pane.contains(root));
}

function domDepth(el: Element | null): number {
  let depth = 0;
  let cur: Element | null = el;
  while (cur) {
    depth += 1;
    cur = cur.parentElement;
  }
  return depth;
}

function selectBestEntry(
  entries: readonly RegisteredEntry[],
  preferredId?: string,
): PaneHandle | null {
  if (entries.length === 0) return null;
  if (entries.length === 1) return entries[0]!.handle;

  let best = entries[0]!;
  for (let i = 1; i < entries.length; i += 1) {
    const candidate = entries[i]!;
    if (preferredId) {
      const bestExact = best.handle.paneId === preferredId;
      const candExact = candidate.handle.paneId === preferredId;
      if (candExact !== bestExact) {
        if (candExact) best = candidate;
        continue;
      }
      const bestAttr =
        resolvePaneElement(best.handle)?.getAttribute("data-pane") ===
        preferredId;
      const candAttr =
        resolvePaneElement(candidate.handle)?.getAttribute("data-pane") ===
        preferredId;
      if (candAttr !== bestAttr) {
        if (candAttr) best = candidate;
        continue;
      }
    }
    const bestDepth = domDepth(best.handle.root());
    const candDepth = domDepth(candidate.handle.root());
    if (candDepth !== bestDepth) {
      if (candDepth > bestDepth) best = candidate;
      continue;
    }
    if (candidate.order > best.order) {
      best = candidate;
    }
  }
  return best.handle;
}

function isEligibleHandle(
  handle: PaneHandle,
  sessionKey: string | undefined,
): boolean {
  if (!handle.find) return false;
  if (!handle.isActive()) return false;
  const root = handle.root();
  if (!root || !root.isConnected || root.hasAttribute("hidden")) return false;
  const paneEl = resolvePaneElement(handle);
  if (paneEl && (!paneEl.isConnected || paneEl.hasAttribute("hidden"))) {
    return false;
  }
  if (sessionKey) {
    const handleSession = handle.sessionKey?.();
    if (handleSession && handleSession !== sessionKey) return false;
  }
  return true;
}

function isValidLastInteractedPane(pane: Element | null): pane is Element {
  if (!pane || !pane.isConnected || pane.hasAttribute("hidden")) return false;
  if (
    pane.classList.contains("rs-pane") &&
    pane.getAttribute("data-tab-active") !== "true"
  ) {
    return false;
  }
  return true;
}

export function defaultLayoutPane(): Element | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector(
      '[data-workbench-layout="full"] [data-pane][data-tab-active="true"]:not([hidden])',
    ) ??
    document.querySelector('[data-pane="chat"]:not([hidden])') ??
    document.querySelector('[data-pane][data-tab-active="true"]:not([hidden])')
  );
}

export function recordPaneInteraction(target: EventTarget | null): void {
  if (!(target instanceof Element)) return;
  const pane = target.closest("[data-pane]");
  if (pane) lastInteractedPane = pane;
}

export function setLastInteractedPane(pane: Element | null): void {
  lastInteractedPane = pane;
}

export function getLastInteractedPane(): Element | null {
  return lastInteractedPane;
}

export function resolvePaneFindDestination(
  req: PaneFindRequest = {},
): PaneHandle | null {
  const sessionKey = req.sessionKey ?? req.session_key;
  const eligible = registry.filter((entry) =>
    isEligibleHandle(entry.handle, sessionKey),
  );
  if (eligible.length === 0) return null;

  // 1. Explicit destination (paneId / pane_id, pane string/Element, target Node).
  const targetPaneId = req.paneId ?? req.pane_id;
  const hasExplicitPaneId =
    typeof targetPaneId === "string" && targetPaneId.length > 0;
  const hasExplicitPaneString =
    typeof req.pane === "string" && req.pane.length > 0;
  const hasExplicitPaneEl = req.pane instanceof Element;
  const hasExplicitTarget = req.target instanceof Node;

  if (
    hasExplicitPaneId ||
    hasExplicitPaneString ||
    hasExplicitPaneEl ||
    hasExplicitTarget
  ) {
    const matches = eligible.filter(({ handle }) => {
      const ids = collectHandleIds(handle);
      if (hasExplicitPaneId && !ids.has(targetPaneId)) return false;
      if (hasExplicitPaneString && !ids.has(req.pane as string)) return false;
      if (hasExplicitPaneEl && !handleMatchesNode(handle, req.pane as Element)) {
        return false;
      }
      if (hasExplicitTarget && !handleMatchesNode(handle, req.target as Node)) {
        return false;
      }
      return true;
    });
    const preferredId = hasExplicitPaneId
      ? targetPaneId
      : hasExplicitPaneString
        ? (req.pane as string)
        : undefined;
    return selectBestEntry(matches, preferredId);
  }

  // 2. Originating pane (never fall back to a sibling pane).
  if (req.origin instanceof Node) {
    const originEl =
      req.origin instanceof Element ? req.origin : req.origin.parentElement;
    const originPane = originEl?.closest("[data-pane]") ?? null;
    if (originPane) {
      const matches = eligible.filter(({ handle }) =>
        handleMatchesPaneElement(handle, originPane),
      );
      return selectBestEntry(
        matches,
        originPane.getAttribute("data-pane") ?? undefined,
      );
    }
    const directMatches = eligible.filter(({ handle }) =>
      handleMatchesNode(handle, req.origin as Node),
    );
    if (directMatches.length > 0) {
      return selectBestEntry(directMatches);
    }
  }

  // 3. Focused active pane (document.activeElement).
  const activeEl =
    typeof document !== "undefined" ? document.activeElement : null;
  if (activeEl instanceof Element) {
    const activePane = activeEl.closest("[data-pane]");
    if (activePane) {
      if (!activePane.hasAttribute("hidden")) {
        const matches = eligible.filter(({ handle }) =>
          handleMatchesPaneElement(handle, activePane),
        );
        const picked = selectBestEntry(
          matches,
          activePane.getAttribute("data-pane") ?? undefined,
        );
        if (picked) return picked;
      }
    } else {
      const matches = eligible.filter(({ handle }) =>
        handleMatchesNode(handle, activeEl),
      );
      const picked = selectBestEntry(matches);
      if (picked) return picked;
    }
  }

  // 4. Last interacted valid pane.
  if (isValidLastInteractedPane(lastInteractedPane)) {
    const pane = lastInteractedPane;
    const matches = eligible.filter(({ handle }) =>
      handleMatchesPaneElement(handle, pane),
    );
    const picked = selectBestEntry(
      matches,
      pane.getAttribute("data-pane") ?? undefined,
    );
    if (picked) return picked;
  }

  // 5. Layout-defined default (if provided by caller).
  if (req.defaultPane instanceof Element) {
    const pane = req.defaultPane;
    const matches = eligible.filter(({ handle }) =>
      handleMatchesPaneElement(handle, pane),
    );
    return selectBestEntry(matches, pane.getAttribute("data-pane") ?? undefined);
  }
  if (typeof req.defaultPane === "string" && req.defaultPane.length > 0) {
    const id = req.defaultPane;
    const matches = eligible.filter(({ handle }) =>
      collectHandleIds(handle).has(id),
    );
    return selectBestEntry(matches, id);
  }

  return null;
}

export function dispatchRegisteredPaneFind(
  req: PaneFindRequest = {},
): boolean {
  const handle = resolvePaneFindDestination(req);
  if (!handle?.find) return false;
  const result = handle.find(req.query);
  return result !== false;
}

function onWindowPointerDown(ev: PointerEvent): void {
  recordPaneInteraction(ev.target);
}

function onWindowPaneFind(ev: Event): void {
  if (ev.defaultPrevented) return;
  const detail = (ev as CustomEvent<PaneFindEventDetail | undefined>).detail;
  const handled = dispatchRegisteredPaneFind({
    pane: detail?.pane,
    paneId: detail?.paneId,
    pane_id: detail?.pane_id,
    sessionKey: detail?.sessionKey,
    session_key: detail?.session_key,
    target: detail?.target,
    query: detail?.query,
    origin: ev.target,
    defaultPane: defaultLayoutPane(),
  });
  if (handled && ev.cancelable) {
    ev.preventDefault();
  }
}

export function installPaneFindBridge(): () => void {
  if (typeof window === "undefined") return () => {};
  if (!bridgeInstalled) {
    bridgeInstalled = true;
    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener(PANE_FIND_EVENT, onWindowPaneFind, true);
  }
  return () => {
    uninstallPaneFindBridge();
  };
}

export function uninstallPaneFindBridge(): void {
  if (!bridgeInstalled || typeof window === "undefined") return;
  bridgeInstalled = false;
  window.removeEventListener("pointerdown", onWindowPointerDown, true);
  window.removeEventListener(PANE_FIND_EVENT, onWindowPaneFind, true);
}

export function registerPaneHandle(handle: PaneHandle): () => void {
  installPaneFindBridge();
  const entry: RegisteredEntry = {
    token: Symbol(handle.paneId || handle.paneKind),
    handle,
    order: nextOrder++,
  };
  registry.push(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const idx = registry.findIndex((item) => item.token === entry.token);
    if (idx >= 0) registry.splice(idx, 1);
  };
}

export function resetPaneRouterForTests(): void {
  registry.length = 0;
  lastInteractedPane = null;
  nextOrder = 1;
  uninstallPaneFindBridge();
}
