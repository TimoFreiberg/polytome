export const PANE_FIND_EVENT = "pt-pane-find";

export interface PaneFindEventDetail {
  pane?: Element | string | null;
  pane_id?: string;
  paneId?: string;
  session_key?: string;
  sessionKey?: string;
  target?: Node | null;
  query?: string;
}

export interface PaneFindMatcherOptions {
  paneEl?: Element | null;
  rootEl?: Element | null;
  paneIds?: readonly (string | null | undefined)[];
  sessionKey?: string | null;
  matchesFallback?: (
    ev: Event,
    detail: PaneFindEventDetail | undefined,
  ) => boolean;
}

export function nodeMatchesPane(
  node: EventTarget | null | undefined,
  paneEl: Element | null | undefined,
  rootEl: Element | null | undefined,
): boolean {
  if (!(node instanceof Node)) return false;
  if (paneEl && (node === paneEl || paneEl.contains(node))) return true;
  if (rootEl && (node === rootEl || rootEl.contains(node))) return true;
  return false;
}

function eventTargetPaneOrigin(
  node: EventTarget | null | undefined,
): Element | null {
  if (!(node instanceof Node)) return null;
  const el = node instanceof Element ? node : node.parentElement;
  return el?.closest("[data-pane]") ?? null;
}

export function matchesPaneFindEvent(
  ev: Event,
  opts: PaneFindMatcherOptions,
): boolean {
  const detail = (ev as CustomEvent<PaneFindEventDetail | undefined>).detail;
  const targetSession = detail?.sessionKey ?? detail?.session_key;
  if (targetSession && opts.sessionKey && targetSession !== opts.sessionKey) {
    return false;
  }

  const ownPane = opts.paneEl ?? opts.rootEl?.closest("[data-pane]") ?? null;
  const acceptedIds = new Set<string>();
  for (const id of opts.paneIds ?? []) {
    if (id) acceptedIds.add(id);
  }
  const paneAttr = ownPane?.getAttribute("data-pane");
  if (paneAttr) acceptedIds.add(paneAttr);

  const targetPaneId = detail?.paneId ?? detail?.pane_id;
  const targetPane = detail?.pane;
  const targetNode = detail?.target;

  const hasExplicitPaneId =
    typeof targetPaneId === "string" && targetPaneId.length > 0;
  const hasExplicitPaneString =
    typeof targetPane === "string" && targetPane.length > 0;
  const hasExplicitPaneEl = targetPane instanceof Element;
  const hasExplicitTarget = targetNode instanceof Node;

  if (
    hasExplicitPaneId ||
    hasExplicitPaneString ||
    hasExplicitPaneEl ||
    hasExplicitTarget
  ) {
    if (hasExplicitPaneId && !acceptedIds.has(targetPaneId)) {
      return false;
    }
    if (hasExplicitPaneString && !acceptedIds.has(targetPane)) {
      return false;
    }
    if (
      hasExplicitPaneEl &&
      !nodeMatchesPane(targetPane, ownPane, opts.rootEl)
    ) {
      return false;
    }
    if (
      hasExplicitTarget &&
      !nodeMatchesPane(targetNode, ownPane, opts.rootEl)
    ) {
      return false;
    }
    return true;
  }

  const originPane = eventTargetPaneOrigin(ev.target);
  if (originPane) {
    return ownPane ? originPane === ownPane : false;
  }
  if (nodeMatchesPane(ev.target, ownPane, opts.rootEl)) {
    return true;
  }

  return opts.matchesFallback?.(ev, detail) ?? false;
}

export function dispatchPaneFindEvent(
  target: EventTarget,
  detail: PaneFindEventDetail = {},
): CustomEvent<PaneFindEventDetail> {
  const paneId = detail.paneId ?? detail.pane_id;
  const sessionKey = detail.sessionKey ?? detail.session_key;
  const hasExplicitDestination =
    (typeof paneId === "string" && paneId.length > 0) ||
    (typeof detail.pane === "string" && detail.pane.length > 0) ||
    detail.pane instanceof Element ||
    detail.target instanceof Node;
  const targetNode =
    detail.target !== undefined
      ? detail.target
      : !hasExplicitDestination && target instanceof Node
        ? target
        : undefined;
  const pane =
    detail.pane !== undefined
      ? detail.pane
      : !hasExplicitDestination && target instanceof Element
        ? target
        : undefined;
  const normalized: PaneFindEventDetail = {
    ...detail,
    pane,
    paneId,
    pane_id: paneId,
    sessionKey,
    session_key: sessionKey,
    target: targetNode,
  };
  const ev = new CustomEvent<PaneFindEventDetail>(PANE_FIND_EVENT, {
    bubbles: true,
    cancelable: true,
    detail: normalized,
  });
  target.dispatchEvent(ev);
  return ev;
}
