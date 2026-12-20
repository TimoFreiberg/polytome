import {
  Show,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
  type Accessor,
  type Setter,
} from "solid-js";
import { RotateCw, TerminalSquare } from "lucide-solid";
import type {
  SessionViewSnapshot,
  SessionWorkbenchState,
  StreamFrame,
  WorkbenchLayout,
} from "./bridge-contract";
import type { Live } from "./live";
import { local, persist, type Pane } from "./model";
import { MAX_CLOSED_TABS, normalizeWorkbenchState } from "./RightSidebar";
import {
  RpcCallError,
  decodeStreamBytes,
  subscribeStream,
  type Rpc,
  type StreamSubscription,
} from "./transport";
import {
  createTerminalHandle,
  type TerminalHandle,
} from "./terminal/XtermAdapter";

type TerminalStatus =
  | "idle"
  | "connecting"
  | "running"
  | "unsupported_remote"
  | "error";

interface SessionTerminalEntry {
  readonly sessionKey: string;
  readonly handle: TerminalHandle;
  status: Accessor<TerminalStatus>;
  setStatus: Setter<TerminalStatus>;
  terminalId: Accessor<string | null>;
  setTerminalId: Setter<string | null>;
  resolvedCwd: Accessor<string>;
  setResolvedCwd: Setter<string>;
  cols: Accessor<number>;
  setCols: Setter<number>;
  rows: Accessor<number>;
  setRows: Setter<number>;
  errorDetail: Accessor<string>;
  setErrorDetail: Setter<string>;
  overflowDropped: Accessor<number>;
  setOverflowDropped: Setter<number>;
  clipboardNotice: Accessor<string>;
  setClipboardNotice: Setter<string>;
  clipboardTimer: ReturnType<typeof setTimeout> | null;
  streamSub: StreamSubscription | null;
  generation: number;
  exitHandled: boolean;
  pendingReattach: boolean;
  pendingReattachTerminalId: string | null;
  client: Live;
  disposeRoot: () => void;
}

type TerminalViewportEl = HTMLDivElement & { __ptGetTerminalText?: () => string };

const sessionTerminals = new Map<string, SessionTerminalEntry>();
const workbenchTerminalExitHandlers = new Map<string, () => void>();
const explicitOpenSessions = new Set<string>();

export function registerWorkbenchTerminalExitHandler(
  sessionKey: string,
  handler: () => void,
): () => void {
  workbenchTerminalExitHandlers.set(sessionKey, handler);
  return () => {
    if (workbenchTerminalExitHandlers.get(sessionKey) === handler) {
      workbenchTerminalExitHandlers.delete(sessionKey);
    }
  };
}

export function markTerminalExplicitOpen(sessionKey: string) {
  explicitOpenSessions.add(sessionKey);
}

function removeTerminalTabFromPersistedWorkbench(
  sessionKey: string,
  client?: Pick<Live, "putStore">,
) {
  const storageKey = "workbench:" + sessionKey;
  const raw = local<unknown>(storageKey, null);
  if (!raw) return;
  const state = normalizeWorkbenchState(raw);
  const idx = state.tabs.findIndex(
    (t) => t.id === "terminal" || t.kind === "terminal",
  );
  if (idx < 0) return;
  const closing = state.tabs[idx]!;
  const nextTabs = state.tabs.filter((_, i) => i !== idx);
  const nextClosed = [
    ...(state.closed_tabs ?? []).filter((t) => t.id !== closing.id),
    {
      id: closing.id,
      kind: closing.kind,
      title: closing.title,
      scroll_top: closing.scroll_top ?? 0,
      closed_index: idx,
    },
  ].slice(-MAX_CLOSED_TABS);
  let nextActive = state.active_tab_id;
  let nextLayout: WorkbenchLayout =
    state.layout ?? (state.open ? "split" : "hidden");
  if (nextTabs.length === 0) {
    nextActive = null;
    nextLayout = "hidden";
  } else if (nextActive === closing.id) {
    const fallback = nextTabs[Math.max(0, idx - 1)] ?? nextTabs[0];
    nextActive = fallback?.id ?? null;
  }
  const nextSnap: SessionWorkbenchState = {
    open: nextLayout !== "hidden",
    layout: nextLayout,
    active_tab_id: nextActive,
    ...(state.split_width !== undefined
      ? { split_width: state.split_width }
      : {}),
    tabs: nextTabs,
    closed_tabs: nextClosed,
  };
  persist(storageKey, nextSnap);
  void client?.putStore?.("workbench_tabs", sessionKey, nextSnap).catch(() => {});
}

function notifyTerminalExited(sessionKey: string, client?: Pick<Live, "putStore">) {
  explicitOpenSessions.delete(sessionKey);
  const mountedHandler = workbenchTerminalExitHandlers.get(sessionKey);
  if (mountedHandler) {
    mountedHandler();
    return;
  }
  removeTerminalTabFromPersistedWorkbench(sessionKey, client);
}

export function disposeSessionTerminal(
  sessionKey: string,
  rpc?: Rpc,
  opts?: { closeTab?: boolean; client?: Pick<Live, "putStore"> },
) {
  explicitOpenSessions.delete(sessionKey);
  const entry = sessionTerminals.get(sessionKey);
  if (entry) {
    sessionTerminals.delete(sessionKey);
    entry.generation += 1;
    entry.streamSub?.unsubscribe();
    entry.streamSub = null;
    if (entry.clipboardTimer) {
      clearTimeout(entry.clipboardTimer);
      entry.clipboardTimer = null;
    }
    const tid = entry.terminalId();
    entry.setTerminalId(null);
    if (tid) {
      const call = rpc ?? entry.client.call;
      void call({ type: "terminal_close", terminal_id: tid }).catch(() => {});
    }
    entry.handle.dispose();
    entry.disposeRoot();
  }
  if (opts?.closeTab) {
    notifyTerminalExited(sessionKey, opts.client ?? entry?.client);
  }
}

export function pruneSessionTerminals(retainedKeys: Set<string>, rpc?: Rpc) {
  for (const key of [...sessionTerminals.keys()]) {
    if (!retainedKeys.has(key)) {
      disposeSessionTerminal(key, rpc);
    }
  }
}

function targetMeta(client: Live, sessionKey: string) {
  const summary = client.summary(sessionKey);
  if (summary) {
    return { isDraft: false, hostId: summary.host_id, projectRoot: summary.project_path };
  }
  const row = client.sessions().find((s) => s.id === sessionKey);
  return {
    isDraft: client.isDraft(sessionKey),
    hostId: row?.hostId || (row?.host === "local" ? "local" : row?.host),
    projectRoot: row?.projectPath || undefined,
  };
}

function getOrCreateEntry(client: Live, sessionKey: string): SessionTerminalEntry {
  const existing = sessionTerminals.get(sessionKey);
  if (existing) {
    existing.client = client;
    return existing;
  }
  const entry = createRoot((disposeRoot) => {
    const [status, setStatus] = createSignal<TerminalStatus>("idle");
    const [terminalId, setTerminalId] = createSignal<string | null>(null);
    const [resolvedCwd, setResolvedCwd] = createSignal("");
    const [cols, setCols] = createSignal(80);
    const [rows, setRows] = createSignal(24);
    const [errorDetail, setErrorDetail] = createSignal("");
    const [overflowDropped, setOverflowDropped] = createSignal(0);
    const [clipboardNotice, setClipboardNotice] = createSignal("");
    const handle = createTerminalHandle();
    const created: SessionTerminalEntry = {
      sessionKey, handle, status, setStatus, terminalId, setTerminalId,
      resolvedCwd, setResolvedCwd, cols, setCols, rows, setRows,
      errorDetail, setErrorDetail,
      overflowDropped, setOverflowDropped, clipboardNotice, setClipboardNotice,
      clipboardTimer: null,
      streamSub: null, generation: 0, exitHandled: false, pendingReattach: false, pendingReattachTerminalId: null, client, disposeRoot,
    };
    handle.onClipboardError((message) => {
      if (created.clipboardTimer) clearTimeout(created.clipboardTimer);
      created.setClipboardNotice(message);
      created.clipboardTimer = setTimeout(() => {
        created.clipboardTimer = null;
        created.setClipboardNotice("");
      }, 4500);
    });
    handle.onData((data) => {
      const tid = created.terminalId();
      if (tid && created.status() === "running") {
        void created.client.call({ type: "terminal_write", terminal_id: tid, data }).catch(() => {});
      }
    });
    handle.onResize(({ cols: c, rows: r }) => {
      created.setCols(c);
      created.setRows(r);
      const tid = created.terminalId();
      if (tid && created.status() === "running") {
        void created.client.call({ type: "terminal_resize", terminal_id: tid, cols: c, rows: r }).catch(() => {});
      }
    });
    return created;
  });
  sessionTerminals.set(sessionKey, entry);
  return entry;
}

function handleTerminalExit(
  entry: SessionTerminalEntry,
  expectedTerminalId: string,
  expectedGen: number,
) {
  if (sessionTerminals.get(entry.sessionKey) !== entry) return;
  if (entry.generation !== expectedGen) return;
  if (entry.terminalId() !== expectedTerminalId) return;
  if (entry.exitHandled) return;
  entry.exitHandled = true;
  const sessionKey = entry.sessionKey;
  const client = entry.client;
  entry.setTerminalId(null);
  disposeSessionTerminal(sessionKey);
  notifyTerminalExited(sessionKey, client);
}

function applyTerminalFrame(
  entry: SessionTerminalEntry,
  expectedTerminalId: string,
  gen: number,
  frame: StreamFrame,
) {
  if (
    sessionTerminals.get(entry.sessionKey) !== entry ||
    entry.generation !== gen ||
    entry.terminalId() !== expectedTerminalId
  ) {
    return;
  }
  if (frame.kind === "bytes") {
    entry.handle.write(decodeStreamBytes(frame.data_base64));
  } else if (frame.kind === "overflow") {
    entry.setOverflowDropped((prev) => prev + frame.dropped);
  } else if (frame.kind === "closed") {
    handleTerminalExit(entry, expectedTerminalId, gen);
  }
}

function isAuthoritativeTerminalGoneError(err: unknown): boolean {
  if (err instanceof RpcCallError) {
    return (
      err.code === "not_found" ||
      err.code === "terminal_closed" ||
      err.code === "session_archived"
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.startsWith("not_found") ||
    msg.startsWith("terminal_closed") ||
    msg.startsWith("session_archived")
  );
}

export async function reconcileTerminalsOnReconnect(rpc: Rpc): Promise<void> {
  const snapshot = [...sessionTerminals.entries()];
  await Promise.all(
    snapshot.map(async ([sessionKey, entry]) => {
      if (entry.pendingReattach) {
        await startTerminal(entry, {
          attachExisting: true,
          spawnIfMissing: false,
          expectedTerminalId: entry.pendingReattachTerminalId,
        });
        return;
      }
      if (entry.status() !== "running") return;
      const expectedGen = entry.generation;
      const expectedTid = entry.terminalId();
      if (!expectedTid) return;
      try {
        const listed = await rpc({
          type: "terminal_list",
          session_key: sessionKey,
        });
        if (
          sessionTerminals.get(sessionKey) !== entry ||
          entry.generation !== expectedGen ||
          entry.terminalId() !== expectedTid
        ) {
          return;
        }
        const stillAlive = listed.terminals.some(
          (t) => t.terminal_id === expectedTid && t.alive,
        );
        if (!stillAlive) {
          handleTerminalExit(entry, expectedTid, expectedGen);
        }
      } catch {
        // Ignore transient reconnect errors; authoritative state will be rechecked on next reconnect or attach.
      }
    }),
  );
}

function syncTerminalSize(
  entry: SessionTerminalEntry,
  terminalId: string,
  cols: number,
  rows: number,
) {
  const latest = entry.handle.fit() ?? entry.handle.getSize();
  if (latest.cols > 0 && latest.rows > 0 && (latest.cols !== cols || latest.rows !== rows)) {
    entry.setCols(latest.cols);
    entry.setRows(latest.rows);
    void entry.client
      .call({
        type: "terminal_resize",
        terminal_id: terminalId,
        cols: latest.cols,
        rows: latest.rows,
      })
      .catch(() => {});
  }
}

async function startTerminal(
  entry: SessionTerminalEntry,
  opts?: {
    clearBuffer?: boolean;
    attachExisting?: boolean;
    spawnIfMissing?: boolean;
    expectedTerminalId?: string | null;
  },
) {
  const spawnIfMissing = opts?.spawnIfMissing ?? true;
  const expectedTid = opts?.expectedTerminalId ?? null;
  const gen = ++entry.generation;
  entry.exitHandled = false;
  entry.pendingReattach = false;
  entry.pendingReattachTerminalId = null;
  const prevId = entry.terminalId();
  entry.streamSub?.unsubscribe();
  entry.streamSub = null;
  entry.setTerminalId(null);
  entry.setErrorDetail("");
  entry.setOverflowDropped(0);
  entry.setStatus("connecting");
  if (prevId) {
    void entry.client.call({ type: "terminal_close", terminal_id: prevId }).catch(() => {});
  }
  if (opts?.clearBuffer) entry.handle.clear();

  const fitted = entry.handle.fit() ?? entry.handle.getSize();
  const meta = targetMeta(entry.client, entry.sessionKey);

  if (opts?.attachExisting) {
    try {
      const listed = await entry.client.call({
        type: "terminal_list",
        session_key: entry.sessionKey,
      });
      if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
      const existing = expectedTid
        ? listed.terminals.find((t) => t.terminal_id === expectedTid && t.alive)
        : [...listed.terminals].reverse().find((t) => t.alive);
      if (existing) {
        let buffering = true;
        let minLiveSeq = 0;
        const buffered: StreamFrame[] = [];
        const sub = subscribeStream(existing.stream_name, (frame) => {
          if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
          if (buffering) {
            buffered.push(frame);
          } else {
            if (
              (frame.kind === "bytes" || frame.kind === "overflow") &&
              frame.seq <= minLiveSeq
            ) {
              return;
            }
            applyTerminalFrame(entry, existing.terminal_id, gen, frame);
          }
        });
        entry.streamSub = sub;
        try {
          if (sub.ready) {
            await sub.ready;
            if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) {
              sub.unsubscribe();
              if (entry.streamSub === sub) entry.streamSub = null;
              return;
            }
          }
          const attached = await entry.client.call({
            type: "terminal_attach",
            terminal_id: existing.terminal_id,
          });
          if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) {
            sub.unsubscribe();
            if (entry.streamSub === sub) entry.streamSub = null;
            return;
          }
          if (attached.terminal.alive) {
            entry.handle.clear();
            if (attached.scrollback_base64) {
              entry.handle.write(decodeStreamBytes(attached.scrollback_base64));
            }
            entry.setTerminalId(attached.terminal.terminal_id);
            entry.setResolvedCwd(attached.terminal.cwd);
            entry.setCols(attached.terminal.cols);
            entry.setRows(attached.terminal.rows);
            entry.setStatus("running");
            minLiveSeq = attached.scrollback_seq;
            buffering = false;
            for (const frame of buffered) {
              if (
                (frame.kind === "bytes" || frame.kind === "overflow") &&
                frame.seq <= minLiveSeq
              ) {
                continue;
              }
              applyTerminalFrame(entry, attached.terminal.terminal_id, gen, frame);
            }
            if (
              sessionTerminals.get(entry.sessionKey) === entry &&
              entry.generation === gen &&
              entry.status() === "running"
            ) {
              syncTerminalSize(
                entry,
                attached.terminal.terminal_id,
                attached.terminal.cols,
                attached.terminal.rows,
              );
              entry.handle.focus();
            }
            return;
          }
        } catch (attachErr) {
          sub.unsubscribe();
          if (entry.streamSub === sub) entry.streamSub = null;
          if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
          if (!isAuthoritativeTerminalGoneError(attachErr)) {
            const msg = attachErr instanceof Error ? attachErr.message : String(attachErr);
            entry.pendingReattach = true;
            entry.pendingReattachTerminalId = existing.terminal_id;
            entry.setStatus("error");
            entry.setErrorDetail(msg);
            return;
          }
          const msg = attachErr instanceof Error ? attachErr.message : String(attachErr);
          if (msg.startsWith("session_archived")) {
            const sessionKey = entry.sessionKey;
            const client = entry.client;
            disposeSessionTerminal(sessionKey);
            notifyTerminalExited(sessionKey, client);
            return;
          }
          // Authoritative not_found / terminal_closed: fall through to close tab (if !spawnIfMissing) or spawn fresh PTY.
        }
        sub.unsubscribe();
        if (entry.streamSub === sub) entry.streamSub = null;
        if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
      }
      if (!spawnIfMissing) {
        const sessionKey = entry.sessionKey;
        const client = entry.client;
        disposeSessionTerminal(sessionKey);
        notifyTerminalExited(sessionKey, client);
        return;
      }
    } catch (err) {
      if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("unsupported_remote")) {
        entry.setStatus("unsupported_remote");
        entry.setErrorDetail("Not available over SSH yet");
        return;
      }
      if (msg.startsWith("session_archived")) {
        const sessionKey = entry.sessionKey;
        const client = entry.client;
        disposeSessionTerminal(sessionKey);
        notifyTerminalExited(sessionKey, client);
        return;
      }
      if (!spawnIfMissing) {
        entry.pendingReattach = true;
        entry.pendingReattachTerminalId = expectedTid;
        entry.setStatus("error");
        entry.setErrorDetail(msg);
        return;
      }
    }
  }

  try {
    const info = await entry.client.call({
      type: "terminal_create",
      session_key: entry.sessionKey,
      host_id: meta.hostId,
      project_root: meta.projectRoot,
      cols: Math.max(20, fitted.cols || 80),
      rows: Math.max(5, fitted.rows || 24),
    });
    if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) {
      void entry.client.call({ type: "terminal_close", terminal_id: info.terminal_id }).catch(() => {});
      return;
    }
    entry.setTerminalId(info.terminal_id);
    entry.setResolvedCwd(info.cwd);
    entry.setCols(info.cols);
    entry.setRows(info.rows);
    entry.setStatus("running");
    entry.streamSub = subscribeStream(info.stream_name, (frame) => {
      applyTerminalFrame(entry, info.terminal_id, gen, frame);
    });
    syncTerminalSize(entry, info.terminal_id, info.cols, info.rows);
    entry.handle.focus();
  } catch (err) {
    if (entry.generation !== gen || sessionTerminals.get(entry.sessionKey) !== entry) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("unsupported_remote")) {
      entry.setStatus("unsupported_remote");
      entry.setErrorDetail("Not available over SSH yet");
    } else if (msg.startsWith("session_archived")) {
      const sessionKey = entry.sessionKey;
      const client = entry.client;
      disposeSessionTerminal(sessionKey);
      notifyTerminalExited(sessionKey, client);
    } else {
      entry.setStatus("error");
      entry.setErrorDetail(msg);
    }
  }
}

export function TerminalPane(p: {
  client: Live;
  view: SessionViewSnapshot;
  pane: Pane;
}) {
  const sessionKey = p.view.session_key;
  const entry = getOrCreateEntry(p.client, sessionKey);
  let viewportEl!: TerminalViewportEl;

  const isArchived = () => {
    const active = p.client.sessions().some((s) => s.id === sessionKey);
    if (active) return false;
    return p.client.archived().some((s) => s.id === sessionKey);
  };

  onMount(() => {
    entry.handle.mount(viewportEl);
    viewportEl.__ptGetTerminalText = () => entry.handle.getText();
    if (entry.status() === "idle") {
      const allowSpawn = explicitOpenSessions.delete(sessionKey);
      void startTerminal(entry, { attachExisting: true, spawnIfMissing: allowSpawn });
    } else {
      explicitOpenSessions.delete(sessionKey);
      requestAnimationFrame(() => {
        entry.handle.fit();
        entry.handle.focus();
      });
    }
    onCleanup(() => {
      delete viewportEl.__ptGetTerminalText;
      entry.handle.unmount();
    });
  });

  const onRestart = () => {
    if (!isArchived()) void startTerminal(entry, { spawnIfMissing: true });
  };

  const onRetry = () => {
    if (isArchived()) return;
    if (entry.pendingReattach) {
      void startTerminal(entry, {
        attachExisting: true,
        spawnIfMissing: false,
        expectedTerminalId: entry.pendingReattachTerminalId,
      });
    } else {
      void startTerminal(entry, { spawnIfMissing: true });
    }
  };

  return (
    <div
      class="terminal-pane"
      data-terminal-pane
      data-terminal-session-key={sessionKey}
      data-terminal-status={entry.status()}
      data-terminal-id={entry.terminalId() ?? ""}
      data-terminal-cols={entry.cols()}
      data-terminal-rows={entry.rows()}
      data-terminal-cwd={entry.resolvedCwd()}
    >
      <div class="term-bar">
        <TerminalSquare />
        <span class="fill" />
        <span class="term-size mono muted" data-terminal-size>
          {entry.cols()}×{entry.rows()}
        </span>
        <Show when={entry.status() !== "unsupported_remote" && !isArchived()}>
          <button
            type="button"
            class="term-restart-icon"
            title="Restart terminal"
            aria-label="Restart terminal"
            onClick={onRestart}
          >
            <RotateCw />
          </button>
        </Show>
      </div>

      <Show when={entry.status() === "unsupported_remote"}>
        <div class="term-notice muted" data-terminal-unsupported>
          Not available over SSH yet
        </div>
      </Show>

      <Show when={entry.overflowDropped() > 0}>
        <div class="term-banner warn" data-terminal-overflow role="status">
          <span>
            Terminal output dropped {entry.overflowDropped()}{" "}
            {entry.overflowDropped() === 1 ? "frame" : "frames"} during burst
          </span>
          <button
            type="button"
            data-terminal-overflow-dismiss
            onClick={() => entry.setOverflowDropped(0)}
          >
            Dismiss
          </button>
        </div>
      </Show>

      <Show when={entry.clipboardNotice()}>
        <div class="term-banner warn" data-terminal-clipboard-notice role="status">
          <span>{entry.clipboardNotice()}</span>
          <button
            type="button"
            data-terminal-clipboard-dismiss
            onClick={() => {
              if (entry.clipboardTimer) {
                clearTimeout(entry.clipboardTimer);
                entry.clipboardTimer = null;
              }
              entry.setClipboardNotice("");
            }}
          >
            Dismiss
          </button>
        </div>
      </Show>

      <Show when={entry.status() === "error"}>
        <div class="term-banner error" data-terminal-error role="alert">
          <span class="truncate">{entry.errorDetail() || "Terminal error"}</span>
          <button type="button" onClick={onRetry}>Retry</button>
        </div>
      </Show>

      <div
        class="term-viewport"
        classList={{ hidden: entry.status() === "unsupported_remote" }}
        data-terminal-viewport
        ref={viewportEl}
        onClick={() => entry.handle.focus()}
      />
    </div>
  );
}
