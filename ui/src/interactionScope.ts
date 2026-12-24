import { isImeEvent } from "./keys";

export type InteractionLayer =
  | "modal"
  | "transient"
  | "editor"
  | "pane"
  | "workspace"
  | "app";

const LAYER_PRIORITY: Readonly<Record<InteractionLayer, number>> = {
  modal: 60,
  transient: 50,
  editor: 40,
  pane: 30,
  workspace: 20,
  app: 10,
};

export interface InteractionScope {
  readonly id: string;
  readonly layer: InteractionLayer;
  readonly isActive: (ev: KeyboardEvent) => boolean;
  readonly onEscape: (ev: KeyboardEvent) => boolean | void;
}

interface RegisteredScope {
  readonly token: symbol;
  readonly scope: InteractionScope;
  readonly order: number;
}

const scopes: RegisteredScope[] = [];
let nextOrder = 1;
let bridgeInstalled = false;

export function dispatchScopedEscape(ev: KeyboardEvent): boolean {
  if (ev.defaultPrevented || isImeEvent(ev)) return false;
  if (ev.key !== "Escape") return false;
  if (scopes.length === 0) return false;

  const ordered = [...scopes].sort((a, b) => {
    const prioDiff =
      LAYER_PRIORITY[b.scope.layer] - LAYER_PRIORITY[a.scope.layer];
    if (prioDiff !== 0) return prioDiff;
    return b.order - a.order;
  });

  for (const entry of ordered) {
    if (!entry.scope.isActive(ev)) continue;
    const handled = entry.scope.onEscape(ev);
    if (handled === true) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      return true;
    }
  }

  return false;
}

function onWindowKeyDown(ev: KeyboardEvent): void {
  if (ev.key !== "Escape") return;
  dispatchScopedEscape(ev);
}

export function installInteractionScopeBridge(): () => void {
  if (typeof window === "undefined") return () => {};
  if (!bridgeInstalled) {
    bridgeInstalled = true;
    window.addEventListener("keydown", onWindowKeyDown, true);
  }
  return () => {
    uninstallInteractionScopeBridge();
  };
}

export function uninstallInteractionScopeBridge(): void {
  if (!bridgeInstalled || typeof window === "undefined") return;
  bridgeInstalled = false;
  window.removeEventListener("keydown", onWindowKeyDown, true);
}

export function registerInteractionScope(scope: InteractionScope): () => void {
  installInteractionScopeBridge();
  const entry: RegisteredScope = {
    token: Symbol(scope.id),
    scope,
    order: nextOrder++,
  };
  scopes.push(entry);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const idx = scopes.findIndex((item) => item.token === entry.token);
    if (idx >= 0) scopes.splice(idx, 1);
  };
}

export function resetInteractionScopesForTests(): void {
  scopes.length = 0;
  nextOrder = 1;
  uninstallInteractionScopeBridge();
}
