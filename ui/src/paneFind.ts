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

export function dispatchPaneFindEvent(
  target: EventTarget,
  detail: PaneFindEventDetail,
): CustomEvent<PaneFindEventDetail> {
  const paneId = detail.paneId ?? detail.pane_id;
  const sessionKey = detail.sessionKey ?? detail.session_key;
  const targetNode =
    detail.target !== undefined
      ? detail.target
      : target instanceof Node
        ? target
        : undefined;
  const pane =
    detail.pane !== undefined
      ? detail.pane
      : target instanceof Element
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
