import { trackViewedSession } from "../unread";
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { createStore } from "solid-js/store";
import { connectionState } from "../transport";
import type { UpdateStateSnapshot } from "../bridge-contract";
import type { Live } from "../live";
import {
  dismissFailedPromptDraft,
  flushPendingDraftWrites,
  getPromptDraft,
  hasUnsentDraft,
  restoreFailedPromptDraft,
  updatePromptDraftText,
  watchPromptDraft,
} from "../drafts";
import { Ctx, type HistoryEntry, type MobileCtx } from "./ctx";
import {
  ROOT,
  UI_STORAGE_KEY,
  clearSendError as clearSendErrorState,
  combineFailedPromptText,
  createHostUpdateController,
  draftPartsText,
  openThread,
  parseUi,
  pop,
  push,
  replaceThreadId,
  rowDetail,
  rowState,
  screenKey,
  serializeUi,
  setSendError as setSendErrorState,
  transferSendError,
  type Filter,
  type HostUpdateBusy,
  type RowInfo,
  type Screen,
  type SendErrors,
  type SheetState,
} from "./state";
import { attachBackSwipe } from "./gestures";
import { installViewport } from "./viewport";
import { SessionsScreen } from "./Sessions";
import { ThreadScreen } from "./Thread";
import { ContextReader, InterviewScreen } from "./Interview";
import { ArtifactViewer } from "./Artifact";
import { SheetHost } from "./Sheets";

function readStorage(): string | null {
  try {
    return sessionStorage.getItem(UI_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function MobileApp(p: { client: Live }) {
  const client = p.client;
  const restored = parseUi(readStorage());
  const knownIds = new Set(client.sessions().map((s) => s.id));
  const initialStack = restored.stack.every((s) => s.kind === "sessions" || knownIds.has(s.id))
    ? restored.stack
    : [ROOT];
  const [stack, setStack] = createSignal<Screen[]>(initialStack);
  const [sheet, setSheet] = createSignal<SheetState | null>(
    initialStack.length > 1 || restored.sheet?.type === "host-info" || restored.sheet?.type === "new-session"
      ? restored.sheet
      : null,
  );
  const [filter, setFilter] = createSignal<Filter>(restored.filter);
  const scroll: Record<string, number> = { ...restored.scroll };
  const [now, setNow] = createSignal(Date.now());
  const [toastMsg, setToastMsg] = createSignal("");
  const [toastShown, setToastShown] = createSignal(false);
  const [submitted, setSubmitted] = createSignal<ReadonlySet<string>>(new Set());
  const [submitting, setSubmitting] = createSignal<ReadonlySet<string>>(new Set());
  const [history, setHistory] = createStore<Record<string, HistoryEntry[]>>({});
  const [drafts, setDrafts] = createStore<Record<string, string | undefined>>({});
  const [sendErrors, setSendErrors] = createSignal<SendErrors>({});
  let sendAttemptSeq = 0;
  const nextSendAttempt = () => ++sendAttemptSeq;
  const promotedIds = new Map<string, string>();
  const resolveSessionId = (id: string) => promotedIds.get(id) ?? id;
  const [justResolved, setJustResolved] = createSignal<string | null>(null);
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set());
  const [swipeDx, setSwipeDx] = createSignal<number | null>(null);
  const [updateState, setUpdateState] = createSignal<UpdateStateSnapshot | null>(
    client.updateState?.() ?? null,
  );
  const [updateBusy, setUpdateBusy] = createSignal<HostUpdateBusy>(null);
  const [updateError, setUpdateError] = createSignal<string | null>(null);
  const wrappedCode = new Set<string>();
  let appEl!: HTMLDivElement;
  let returnFocusEl: HTMLElement | null = null;

  createEffect(
    on(
      () => sheet() !== null,
      (isOpen, wasOpen) => {
        if (!isOpen && wasOpen) {
          const target = returnFocusEl;
          returnFocusEl = null;
          if (target && target.isConnected) {
            queueMicrotask(() => {
              if (!sheet() && target.isConnected && !target.closest("[inert]")) {
                target.focus({ preventScroll: true });
              }
            });
          }
        }
      },
    ),
  );

  const offline = () => connectionState().status !== "connected";
  const writeDraftStore = (key: string, value: unknown | null) =>
    client.putStore("prompt_drafts", key, value);

  const tick = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(tick));

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function toast(msg: string) {
    setToastMsg(msg);
    setToastShown(true);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setToastShown(false), 2600);
  }

  const draft = (id: string) => {
    const target = resolveSessionId(id);
    const local = drafts[target];
    if (local !== undefined) return local;
    return draftPartsText(getPromptDraft(target)?.parts);
  };
  const setDraft = (id: string, text: string) => {
    const target = resolveSessionId(id);
    setDrafts(target, text);
    updatePromptDraftText(target, text, writeDraftStore);
  };
  const syncDraftFromStore = (id: string) => {
    const target = resolveSessionId(id);
    const stored = getPromptDraft(target);
    if (!stored) return;
    const text = draftPartsText(stored.parts);
    if (text && !drafts[target]?.trim()) {
      setDrafts(target, text);
    }
  };
  const failedPrompt = (id: string) => {
    const stored = watchPromptDraft(resolveSessionId(id));
    const fp = stored?.failed_prompt;
    if (!fp) return null;
    const text = draftPartsText(fp.payload.parts);
    if (!text.trim()) return null;
    return { text, error: fp.error, uncertain: !!fp.uncertain };
  };
  const restoreFailedPrompt = (id: string) => {
    const target = resolveSessionId(id);
    const stored = getPromptDraft(target);
    const fp = stored?.failed_prompt;
    if (!fp) return;
    const failedText = draftPartsText(fp.payload.parts);
    const combined = combineFailedPromptText(failedText, draft(target));
    setDrafts(target, combined);
    restoreFailedPromptDraft(target, combined, writeDraftStore);
  };
  const dismissFailedPrompt = (id: string) => {
    dismissFailedPromptDraft(resolveSessionId(id), writeDraftStore);
  };

  const rows = createMemo<RowInfo[]>(() =>
    client.sessions().map((s) => {
      const summary = client.summary(s.id);
      const text = untrack(() => draft(s.id));
      const hasDraft = s.isDraft || hasUnsentDraft(s.id) || !!drafts[s.id]?.trim();
      return {
        session: s,
        state: rowState(s, summary, hasDraft),
        detail: rowDetail(s, summary, hasDraft ? text : ""),
      };
    }),
  );

  // Persist navigation, sheet, filter and scroll for resume.
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        sessionStorage.setItem(
          UI_STORAGE_KEY,
          serializeUi({ stack: stack(), sheet: sheet(), filter: filter(), scroll }),
        );
      } catch {
        // Storage may be unavailable (private mode); resume is best-effort.
      }
    }, 120);
  };
  createEffect(() => {
    stack();
    sheet();
    filter();
    save();
  });
  const flush = () => {
    clearTimeout(saveTimer);
    flushPendingDraftWrites();
    try {
      sessionStorage.setItem(
        UI_STORAGE_KEY,
        serializeUi({ stack: stack(), sheet: sheet(), filter: filter(), scroll }),
      );
    } catch {
      // Best-effort.
    }
  };
  const onHide = () => {
    if (document.visibilityState === "hidden") flush();
  };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", flush);
  onCleanup(() => {
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", flush);
  });

  const [reloadPending, setReloadPending] = createSignal(false);
  const [reloadError, setReloadError] = createSignal<string | null>(null);
  const canAutoReload = () => {
    if (offline()) return false;
    const activeSheet = sheet();
    if (activeSheet && activeSheet.type === "request") return false;
    const topScreen = stack()[stack().length - 1];
    if (topScreen && (topScreen.kind === "interview" || topScreen.kind === "context")) {
      return false;
    }
    return true;
  };

  const persistBeforeReload = async () => {
    flush();
    if (client.drainPersistenceForExit) {
      await client.drainPersistenceForExit({ flushTimeoutMs: 5000, retryFailedWrites: true });
    }
  };

  const hostUpdate = createHostUpdateController({
    call: (req) =>
      req.type === "get_update_state" && client.getUpdateState
        ? client.getUpdateState()
        : client.call(req),
    isConnected: () => !offline(),
    onStateChange: setUpdateState,
    onBusyChange: setUpdateBusy,
    onError: setUpdateError,
    onReloadPendingChange: setReloadPending,
    onReloadErrorChange: setReloadError,
    canAutoReload,
    beforeReload: persistBeforeReload,
  });
  onCleanup(() => hostUpdate.dispose());

  createEffect(() => {
    const snap = client.updateState?.();
    if (snap) hostUpdate.handleUpdateSnapshot(snap);
  });

  createEffect(
    on(
      () => connectionState().status,
      (status, prev) => {
        if (status === "connected" && prev !== undefined && prev !== "connected") {
          void hostUpdate.onReconnected();
        }
      },
    ),
  );

  client.onDraftPromoted?.((draftId, realId) => {
    promotedIds.set(draftId, realId);
    setStack((s) => replaceThreadId(s, draftId, realId));
    setSendErrors((cur) => transferSendError(cur, draftId, realId));
    if (drafts[draftId] !== undefined) setDrafts(draftId, undefined);
  });

  // Drop screens for sessions that disappear (archived elsewhere).
  // Defer to a microtask so synchronous draft promotion (which removes the
  // draft row immediately before firing onDraftPromoted) can rewrite the
  // stack in place first.
  createEffect(() => {
    client.sessions();
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const ids = new Set(untrack(() => client.sessions()).map((s) => s.id));
      const s = untrack(stack);
      const cut = s.findIndex((x) => x.kind !== "sessions" && !ids.has(x.id));
      if (cut > 0) {
        setStack(s.slice(0, cut));
        setSheet(null);
      }
    });
    onCleanup(() => {
      cancelled = true;
    });
  });

  const openedSession = trackViewedSession(
    { setUnread: client.setUnread },
    () => {
      const screen = stack().at(-1);
      return screen?.kind === "thread"
        ? client.sessions().find((s) => s.id === screen.id)
        : undefined;
    },
    () => toast("Could not mark session as read."),
  );

  const ctx: MobileCtx = {
    client,
    now,
    offline,
    stack,
    navigate: (s) => {
      setSheet(null);
      setStack(s);
    },
    push: (s) => {
      setSheet(null);
      setStack((cur) => push(cur, s));
    },
    back: () => {
      setSheet(null);
      setStack((cur) => pop(cur));
    },
    openSession: (id) => {
      setSheet(null);
      setJustResolved(null);
      setStack(openThread(id));
      openedSession(id);
    },
    sheet,
    openSheet: (s) => {
      if (!sheet()) {
        const active = document.activeElement;
        returnFocusEl = active instanceof HTMLElement ? active : null;
      }
      setSheet(s);
    },
    closeSheet: () => setSheet(null),
    toast,
    rows,
    session: (id) => client.sessions().find((s) => s.id === id),
    summary: (id) => client.summary(id),
    draft,
    setDraft,
    syncDraftFromStore,
    failedPrompt,
    restoreFailedPrompt,
    dismissFailedPrompt,
    nextSendAttempt,
    sendError: (id) => sendErrors()[resolveSessionId(id)]?.message ?? "",
    setSendError: (id, msg, attemptId) =>
      setSendErrors((cur) => setSendErrorState(cur, resolveSessionId(id), msg, attemptId)),
    clearSendError: (id, attemptId) =>
      setSendErrors((cur) => clearSendErrorState(cur, resolveSessionId(id), attemptId)),
    scrollMemory: (key) => scroll[key],
    rememberScroll: (key, top) => {
      delete scroll[key];
      scroll[key] = top;
      save();
    },
    submitted,
    submitting,
    beginSubmit: (id) => setSubmitting((s) => new Set(s).add(id)),
    endSubmit: (id, ok) => {
      setSubmitting((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
      if (ok) setSubmitted((s) => new Set(s).add(id));
    },
    history: (id) => history[id] ?? [],
    addHistory: (id, entry) =>
      setHistory(id, (list) => [...(list ?? []).filter((e) => e.id !== entry.id), entry]),
    justResolved,
    setJustResolved,
    wrappedCode,
    expandedActivity: expanded,
    toggleActivity: (turnId) =>
      setExpanded((s) => {
        const n = new Set(s);
        if (n.has(turnId)) n.delete(turnId);
        else n.add(turnId);
        return n;
      }),
    updateState,
    updateBusy,
    updateError,
    reloadPending,
    reloadError,
    reloadForHostUpdate: () => hostUpdate.reloadNow(),
    checkForHostUpdate: () => hostUpdate.checkForHostUpdate(),
    installHostUpdate: () => hostUpdate.installHostUpdate(),
    abortHostUpdate: () => hostUpdate.abortHostUpdate(),
  };

  onMount(() => {
    const dispose = installViewport(appEl);
    onCleanup(dispose);
    if (!hostUpdate.getInitialHostBuild()) {
      void hostUpdate.bootstrap();
    }
  });

  const keys = createMemo(() => stack().map(screenKey));
  const screenFor = (key: string) => stack().find((s) => screenKey(s) === key);
  const initialKeys = new Set(initialStack.map(screenKey));

  function ScreenHost(hp: { k: string }) {
    const index = () => keys().indexOf(hp.k);
    const top = () => keys().length - 1;
    const [entered, setEntered] = createSignal(initialKeys.has(hp.k));
    initialKeys.delete(hp.k);
    let el!: HTMLDivElement;
    onMount(() => {
      if (!entered()) requestAnimationFrame(() => requestAnimationFrame(() => setEntered(true)));
      const dispose = attachBackSwipe(el, {
        enabled: () => index() > 0 && index() === top() && !sheet(),
        onProgress: setSwipeDx,
        onBack: () => ctx.back(),
      });
      onCleanup(dispose);
    });
    const cls = () => {
      const i = index();
      if (i === top()) return entered() ? "active" : "hidden-right";
      if (i === top() - 1 && swipeDx() !== null) return "under";
      return "hidden-left";
    };
    const style = () => {
      const dx = swipeDx();
      if (dx === null) return undefined;
      const i = index();
      if (i === top()) return { transform: `translateX(${dx}px)`, transition: "none" };
      if (i === top() - 1) {
        const w = appEl?.clientWidth || 390;
        const p = Math.min(1, dx / w);
        return { transform: `translateX(${-28 * (1 - p)}%)`, transition: "none" };
      }
      return undefined;
    };
    return (
      <div
        ref={el}
        class={"screen " + cls()}
        style={style()}
        data-screen={screenFor(hp.k)?.kind}
        aria-hidden={index() !== top() ? "true" : undefined}
        inert={index() !== top() ? true : undefined}
      >
        <Show when={screenFor(hp.k)}>
          {(s) => (
            <Switch>
              <Match when={s().kind === "sessions"}>
                <SessionsScreen filter={filter()} setFilter={setFilter} />
              </Match>
              <Match when={s().kind === "thread" && (s() as Extract<Screen, { kind: "thread" }>)}>
                {(t) => <ThreadScreen id={t().id} />}
              </Match>
              <Match when={s().kind === "interview" && (s() as Extract<Screen, { kind: "interview" }>)}>
                {(t) => <InterviewScreen id={t().id} requestId={t().requestId} />}
              </Match>
              <Match when={s().kind === "context" && (s() as Extract<Screen, { kind: "context" }>)}>
                {(t) => <ContextReader id={t().id} requestId={t().requestId} question={t().question} />}
              </Match>
              <Match when={s().kind === "artifact" && (s() as Extract<Screen, { kind: "artifact" }>)}>
                {(t) => <ArtifactViewer id={t().id} path={t().path} title={t().title} />}
              </Match>
            </Switch>
          )}
        </Show>
      </div>
    );
  }

  return (
    <Ctx.Provider value={ctx}>
      <div class="m-app" ref={appEl} data-mobile-app data-connection={connectionState().status}>
        <div class="phone-toast" classList={{ show: toastShown() }} role="status" data-toast>
          {toastMsg()}
        </div>
        <div
          class="app-viewport"
          aria-hidden={sheet() ? "true" : undefined}
          inert={sheet() ? true : undefined}
        >
          <For each={keys()}>{(k) => <ScreenHost k={k} />}</For>
        </div>
        <SheetHost />
      </div>
    </Ctx.Provider>
  );
}
