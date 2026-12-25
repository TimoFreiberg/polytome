import {
  Show,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
  type Accessor,
  type Setter,
} from "solid-js";
import {
  ChevronDown,
  ChevronUp,
  Eraser,
  RotateCw,
  Search,
  Square,
  TerminalSquare,
  X,
} from "lucide-solid";
import type {
  SessionViewSnapshot,
  SessionWorkbenchState,
  StreamFrame,
  WorkbenchLayout,
} from "./bridge-contract";
import { formatError } from "./formatError";
import { executeCommand, isImeEvent } from "./keys";
import type { Live } from "./live";
import { local, persist, type Pane } from "./model";
import { registerPaneHandle } from "./paneRouter";
import { closeWorkbenchTabs, normalizeWorkbenchState } from "./RightSidebar";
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
  | "exited"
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
  exitDetail: Accessor<string>;
  setExitDetail: Setter<string>;
  killing: Accessor<boolean>;
  setKilling: Setter<boolean>;
  killError: Accessor<string>;
  setKillError: Setter<string>;
  writeError: Accessor<string>;
  setWriteError: Setter<string>;
  writeChain: Promise<void>;
  overflowDropped: Accessor<number>;
  setOverflowDropped: Setter<number>;
  clipboardNotice: Accessor<string>;
  setClipboardNotice: Setter<string>;
  clipboardTimer: ReturnType<typeof setTimeout> | null;
  streamSub: StreamSubscription | null;
  streamName: string | null;
  ptyGen: number;
  streamGen: number;
  reattachPromise: Promise<void> | null;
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
let lastFocusedTerminalSessionKey: string | null = null;
let stashedPaletteSelection: TerminalSelectionSnapshot | null = null;

export interface TerminalSelectionSnapshot {
  readonly sessionKey: string;
  readonly terminalId: string | null;
  readonly cwd: string;
  readonly label: string;
  readonly text: string;
}

export function captureTerminalSelection(
  sessionKey?: string,
): TerminalSelectionSnapshot | null {
  const targetKey = sessionKey || lastFocusedTerminalSessionKey;
  if (!targetKey) return null;
  const entry = sessionTerminals.get(targetKey);
  if (!entry) return null;
  const text = entry.handle.getSelection();
  if (!text || !text.trim()) return null;
  const cwd = entry.resolvedCwd();
  const projectRoot = targetMeta(entry.client, entry.sessionKey).projectRoot;
  return {
    sessionKey: entry.sessionKey,
    terminalId: entry.terminalId(),
    cwd,
    label: formatCwdLabel(cwd, projectRoot),
    text,
  };
}

function hasNonTerminalDomSelection(): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
  const anchorEl =
    sel.anchorNode instanceof Element
      ? sel.anchorNode
      : sel.anchorNode?.parentElement ?? null;
  return !anchorEl?.closest("[data-terminal-pane]");
}

export function stashTerminalSelectionForPalette(sessionKey?: string): void {
  if (hasNonTerminalDomSelection()) {
    stashedPaletteSelection = null;
    return;
  }
  const activeEl =
    typeof document !== "undefined" ? document.activeElement : null;
  const activePane =
    activeEl instanceof Element
      ? activeEl.closest<HTMLElement>("[data-terminal-pane]")
      : null;
  const activeKey = activePane?.dataset.terminalSessionKey || undefined;
  if (!activeKey || (sessionKey && activeKey !== sessionKey)) {
    stashedPaletteSelection = null;
    return;
  }
  stashedPaletteSelection = captureTerminalSelection(activeKey);
}

export function consumeStashedTerminalSelection(
  sessionKey?: string,
): TerminalSelectionSnapshot | null {
  const snap = stashedPaletteSelection;
  stashedPaletteSelection = null;
  if (!snap) return null;
  if (sessionKey && snap.sessionKey !== sessionKey) return null;
  return snap;
}

export function clearStashedTerminalSelection(): void {
  stashedPaletteSelection = null;
}

export function isTerminalAlive(
  sessionKey: string,
  terminalId: string | null,
): boolean {
  if (!terminalId) return false;
  const entry = sessionTerminals.get(sessionKey);
  if (!entry) return false;
  return entry.status() === "running" && entry.terminalId() === terminalId;
}

export function focusLiveTerminal(
  sessionKey: string,
  terminalId: string | null,
): boolean {
  if (!isTerminalAlive(sessionKey, terminalId)) return false;
  const entry = sessionTerminals.get(sessionKey);
  if (!entry) return false;
  lastFocusedTerminalSessionKey = sessionKey;
  entry.handle.focus();
  return true;
}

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
  const terminalIds = state.tabs
    .filter((t) => t.id === "terminal" || t.kind === "terminal")
    .map((t) => t.id);
  if (terminalIds.length === 0) return;
  const currentLayout: WorkbenchLayout =
    state.layout ?? (state.open ? "split" : "hidden");
  const next = closeWorkbenchTabs({
    tabs: state.tabs,
    closedTabs: state.closed_tabs,
    activeTabId: state.active_tab_id ?? null,
    layout: currentLayout,
    targetIds: terminalIds,
  });
  if (!next.changed) return;
  const nextSnap: SessionWorkbenchState = {
    open: next.layout !== "hidden",
    layout: next.layout,
    active_tab_id: next.activeTabId,
    ...(state.split_width !== undefined
      ? { split_width: state.split_width }
      : {}),
    tabs: next.tabs,
    ...(next.closedTabs.length > 0 ? { closed_tabs: next.closedTabs } : {}),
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
  if (lastFocusedTerminalSessionKey === sessionKey) {
    lastFocusedTerminalSessionKey = null;
  }
  if (stashedPaletteSelection?.sessionKey === sessionKey) {
    stashedPaletteSelection = null;
  }
  const entry = sessionTerminals.get(sessionKey);
  if (entry) {
    sessionTerminals.delete(sessionKey);
    entry.ptyGen += 1;
    entry.streamGen += 1;
    entry.reattachPromise = null;
    entry.writeChain = Promise.resolve();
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
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("pt-terminal-selection-change", {
          detail: {
            sessionKey,
            hasSelection: false,
          },
        }),
      );
    }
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
    const [exitDetail, setExitDetail] = createSignal("");
    const [killing, setKilling] = createSignal(false);
    const [killError, setKillError] = createSignal("");
    const [writeError, setWriteError] = createSignal("");
    const [overflowDropped, setOverflowDropped] = createSignal(0);
    const [clipboardNotice, setClipboardNotice] = createSignal("");
    const handle = createTerminalHandle();
    const created: SessionTerminalEntry = {
      sessionKey, handle, status, setStatus, terminalId, setTerminalId,
      resolvedCwd, setResolvedCwd,
      cols, setCols, rows, setRows,
      errorDetail, setErrorDetail, exitDetail, setExitDetail,
      killing, setKilling, killError, setKillError,
      writeError, setWriteError, writeChain: Promise.resolve(),
      overflowDropped, setOverflowDropped, clipboardNotice, setClipboardNotice,
      clipboardTimer: null,
      streamSub: null,
      streamName: null,
      ptyGen: 0,
      streamGen: 0,
      reattachPromise: null,
      exitHandled: false,
      pendingReattach: false,
      pendingReattachTerminalId: null,
      client,
      disposeRoot,
    };
    handle.onSelectionChange((selection) => {
      const hasSelection = Boolean(selection && selection.trim());
      if (
        !hasSelection &&
        stashedPaletteSelection?.sessionKey === created.sessionKey
      ) {
        stashedPaletteSelection = null;
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("pt-terminal-selection-change", {
            detail: {
              sessionKey: created.sessionKey,
              hasSelection,
            },
          }),
        );
      }
    });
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
      const ptyGen = created.ptyGen;
      if (!tid || created.status() !== "running") return;
      created.writeChain = created.writeChain.then(async () => {
        while (created.reattachPromise) {
          const pending = created.reattachPromise;
          try {
            await pending;
          } catch {
            // Reattach failure updates entry status/terminalId; re-checked below.
          }
          if (created.reattachPromise === pending) break;
        }
        if (
          sessionTerminals.get(created.sessionKey) !== created ||
          created.ptyGen !== ptyGen ||
          created.terminalId() !== tid ||
          created.status() !== "running"
        ) {
          return;
        }
        try {
          await created.client.call({
            type: "terminal_write",
            terminal_id: tid,
            data,
          });
          if (
            sessionTerminals.get(created.sessionKey) === created &&
            created.ptyGen === ptyGen &&
            created.terminalId() === tid &&
            created.writeError()
          ) {
            created.setWriteError("");
          }
        } catch (err) {
          if (
            sessionTerminals.get(created.sessionKey) !== created ||
            created.ptyGen !== ptyGen ||
            created.terminalId() !== tid ||
            created.exitHandled
          ) {
            return;
          }
          const msg = formatError(err, "");
          created.setWriteError(
            msg ? `Terminal input failed: ${msg}` : "Terminal input failed",
          );
        }
      });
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

function formatNonZeroExit(reason?: string | null): string | null {
  if (!reason || reason === "eof" || reason === "exit:0") return null;
  if (reason.startsWith("exit:")) {
    const code = reason.slice("exit:".length).trim();
    if (code === "0") return null;
    return `Process exited with code ${code}`;
  }
  if (reason.startsWith("signal:")) {
    const sig = reason.slice("signal:".length).trim();
    return `Process terminated by signal ${sig}`;
  }
  if (reason === "killed" || reason === "closed") {
    return "Process terminated";
  }
  return `Process exited (${reason})`;
}

function handleTerminalExit(
  entry: SessionTerminalEntry,
  expectedTerminalId: string,
  expectedPtyGen: number,
  reason?: string | null,
) {
  if (sessionTerminals.get(entry.sessionKey) !== entry) return;
  if (entry.ptyGen !== expectedPtyGen) return;
  if (entry.terminalId() !== expectedTerminalId) return;
  if (entry.exitHandled) return;
  entry.exitHandled = true;
  const wasKilling = entry.killing();
  entry.setKilling(false);
  entry.setKillError("");
  entry.setWriteError("");
  const nonZeroMsg = formatNonZeroExit(reason);
  if (wasKilling || nonZeroMsg) {
    entry.streamSub?.unsubscribe();
    entry.streamSub = null;
    entry.setTerminalId(null);
    entry.setExitDetail(nonZeroMsg ?? "Process terminated");
    entry.setStatus("exited");
    if (!wasKilling) {
      void entry.client
        .call({ type: "terminal_close", terminal_id: expectedTerminalId })
        .catch(() => {});
    }
    return;
  }
  const sessionKey = entry.sessionKey;
  const client = entry.client;
  entry.setTerminalId(null);
  disposeSessionTerminal(sessionKey);
  notifyTerminalExited(sessionKey, client);
}

function resyncTerminalOnOverflow(
  entry: SessionTerminalEntry,
  expectedTerminalId: string,
  expectedPtyGen: number,
  expectedStreamGen: number,
) {
  if (
    sessionTerminals.get(entry.sessionKey) !== entry ||
    entry.ptyGen !== expectedPtyGen ||
    entry.streamGen !== expectedStreamGen ||
    entry.terminalId() !== expectedTerminalId ||
    entry.status() !== "running" ||
    entry.exitHandled
  ) {
    return;
  }
  const reattachStreamGen = ++entry.streamGen;
  const streamName = entry.streamName ?? `terminal:${expectedTerminalId}`;
  entry.streamSub?.unsubscribe();
  entry.streamSub = null;
  const runResync = async () => {
    try {
      const res = await attachTerminalStream(
        entry,
        { terminal_id: expectedTerminalId, stream_name: streamName },
        expectedPtyGen,
        reattachStreamGen,
        { focus: false },
      );
      if (res.status === "attached" || res.status === "stale") return;
      if (
        sessionTerminals.get(entry.sessionKey) !== entry ||
        entry.ptyGen !== expectedPtyGen ||
        entry.streamGen !== reattachStreamGen
      ) {
        return;
      }
      entry.handle.clear();
      if (res.scrollbackBase64) {
        entry.handle.write(decodeStreamBytes(res.scrollbackBase64));
      }
      entry.setTerminalId(res.terminal.terminal_id);
      entry.setResolvedCwd(res.terminal.cwd);
      entry.setCols(res.terminal.cols);
      entry.setRows(res.terminal.rows);
      handleTerminalExit(
        entry,
        res.terminal.terminal_id,
        expectedPtyGen,
        res.closedReason,
      );
    } catch (attachErr) {
      if (
        sessionTerminals.get(entry.sessionKey) !== entry ||
        entry.ptyGen !== expectedPtyGen ||
        entry.streamGen !== reattachStreamGen
      ) {
        return;
      }
      if (!isAuthoritativeTerminalGoneError(attachErr)) {
        entry.pendingReattach = true;
        entry.pendingReattachTerminalId = expectedTerminalId;
        entry.setTerminalId(null);
        entry.setStatus("error");
        entry.setErrorDetail(formatError(attachErr));
        return;
      }
      if (hasTerminalErrorCode(attachErr, "session_archived")) {
        const client = entry.client;
        disposeSessionTerminal(entry.sessionKey);
        notifyTerminalExited(entry.sessionKey, client);
        return;
      }
      handleTerminalExit(entry, expectedTerminalId, expectedPtyGen);
    }
  };
  const reattachPromise = runResync();
  entry.reattachPromise = reattachPromise;
  void reattachPromise.finally(() => {
    if (entry.reattachPromise === reattachPromise) {
      entry.reattachPromise = null;
    }
  });
}

function applyTerminalFrame(
  entry: SessionTerminalEntry,
  expectedTerminalId: string,
  ptyGen: number,
  streamGen: number,
  frame: StreamFrame,
) {
  if (
    sessionTerminals.get(entry.sessionKey) !== entry ||
    entry.ptyGen !== ptyGen ||
    entry.streamGen !== streamGen ||
    entry.terminalId() !== expectedTerminalId
  ) {
    return;
  }
  if (frame.kind === "bytes") {
    entry.handle.write(decodeStreamBytes(frame.data_base64));
  } else if (frame.kind === "overflow") {
    entry.setOverflowDropped((prev) => prev + frame.dropped);
    resyncTerminalOnOverflow(entry, expectedTerminalId, ptyGen, streamGen);
  } else if (frame.kind === "closed") {
    handleTerminalExit(entry, expectedTerminalId, ptyGen, frame.reason);
  }
}

class StreamSubscribeError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    const msg = formatError(cause, "Terminal stream subscription failed");
    super(msg);
    this.name = "StreamSubscribeError";
    this.cause = cause;
  }
}

function hasTerminalErrorCode(err: unknown, code: string): boolean {
  if (err instanceof RpcCallError) return err.code === code;
  const raw = err instanceof Error ? err.message : String(err);
  return raw.startsWith(code);
}

function isAuthoritativeTerminalGoneError(err: unknown): boolean {
  if (err instanceof StreamSubscribeError) return false;
  return (
    hasTerminalErrorCode(err, "not_found") ||
    hasTerminalErrorCode(err, "terminal_closed") ||
    hasTerminalErrorCode(err, "session_archived")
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
      const expectedPtyGen = entry.ptyGen;
      const expectedStreamGen = entry.streamGen;
      const expectedTid = entry.terminalId();
      if (!expectedTid) return;
      const runReconcile = async () => {
        try {
          const listed = await rpc({
            type: "terminal_list",
            session_key: sessionKey,
          });
          if (
            sessionTerminals.get(sessionKey) !== entry ||
            entry.ptyGen !== expectedPtyGen ||
            entry.streamGen !== expectedStreamGen ||
            entry.terminalId() !== expectedTid
          ) {
            return;
          }
          const existing = listed.terminals.find(
            (t) => t.terminal_id === expectedTid && t.alive,
          );
          if (!existing) {
            handleTerminalExit(entry, expectedTid, expectedPtyGen);
            return;
          }
          const reattachStreamGen = ++entry.streamGen;
          entry.streamSub?.unsubscribe();
          entry.streamSub = null;
          try {
            const res = await attachTerminalStream(
              entry,
              existing,
              expectedPtyGen,
              reattachStreamGen,
              {
                focus: false,
                rpc,
              },
            );
            if (res.status === "attached" || res.status === "stale") return;
            if (
              sessionTerminals.get(sessionKey) !== entry ||
              entry.ptyGen !== expectedPtyGen ||
              entry.streamGen !== reattachStreamGen
            ) {
              return;
            }
            entry.handle.clear();
            if (res.scrollbackBase64) {
              entry.handle.write(decodeStreamBytes(res.scrollbackBase64));
            }
            entry.setTerminalId(res.terminal.terminal_id);
            entry.setResolvedCwd(res.terminal.cwd);
            entry.setCols(res.terminal.cols);
            entry.setRows(res.terminal.rows);
            handleTerminalExit(
              entry,
              res.terminal.terminal_id,
              expectedPtyGen,
              res.closedReason,
            );
          } catch (attachErr) {
            if (
              sessionTerminals.get(sessionKey) !== entry ||
              entry.ptyGen !== expectedPtyGen ||
              entry.streamGen !== reattachStreamGen
            ) {
              return;
            }
            if (!isAuthoritativeTerminalGoneError(attachErr)) {
              entry.pendingReattach = true;
              entry.pendingReattachTerminalId = existing.terminal_id;
              entry.setTerminalId(null);
              entry.setStatus("error");
              entry.setErrorDetail(formatError(attachErr));
              return;
            }
            if (hasTerminalErrorCode(attachErr, "session_archived")) {
              const client = entry.client;
              disposeSessionTerminal(sessionKey);
              notifyTerminalExited(sessionKey, client);
              return;
            }
            handleTerminalExit(entry, expectedTid, expectedPtyGen);
          }
        } catch {
          // Ignore transient reconnect errors; authoritative state will be rechecked on next reconnect or attach.
        }
      };
      const reattachPromise = runReconcile();
      entry.reattachPromise = reattachPromise;
      try {
        await reattachPromise;
      } finally {
        if (entry.reattachPromise === reattachPromise) {
          entry.reattachPromise = null;
        }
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

type AttachTerminalResult =
  | { status: "attached" }
  | { status: "stale" }
  | {
      status: "not_alive";
      terminal: { terminal_id: string; cwd: string; cols: number; rows: number };
      scrollbackBase64: string;
      closedReason: string | null;
    };

async function attachTerminalStream(
  entry: SessionTerminalEntry,
  target: { terminal_id: string; stream_name: string },
  ptyGen: number,
  streamGen: number,
  opts?: { focus?: boolean; rpc?: Rpc },
): Promise<AttachTerminalResult> {
  const call = opts?.rpc ?? entry.client.call;
  let buffering = true;
  let minLiveSeq = 0;
  const buffered: StreamFrame[] = [];
  let sub: StreamSubscription;
  const isStale = () =>
    entry.ptyGen !== ptyGen ||
    entry.streamGen !== streamGen ||
    sessionTerminals.get(entry.sessionKey) !== entry;
  try {
    sub = subscribeStream(target.stream_name, (frame) => {
      if (isStale()) return;
      if (buffering) {
        buffered.push(frame);
      } else {
        if (
          (frame.kind === "bytes" || frame.kind === "overflow") &&
          frame.seq <= minLiveSeq
        ) {
          return;
        }
        applyTerminalFrame(entry, target.terminal_id, ptyGen, streamGen, frame);
      }
    });
  } catch (err) {
    throw new StreamSubscribeError(err);
  }
  entry.streamSub = sub;
  entry.streamName = target.stream_name;
  try {
    if (sub.ready) {
      try {
        await sub.ready;
      } catch (err) {
        throw new StreamSubscribeError(err);
      }
      if (isStale()) {
        sub.unsubscribe();
        if (entry.streamSub === sub) entry.streamSub = null;
        return { status: "stale" };
      }
    }
    const attached = await call({
      type: "terminal_attach",
      terminal_id: target.terminal_id,
    });
    if (isStale()) {
      sub.unsubscribe();
      if (entry.streamSub === sub) entry.streamSub = null;
      return { status: "stale" };
    }
    if (!attached.terminal.alive) {
      sub.unsubscribe();
      if (entry.streamSub === sub) entry.streamSub = null;
      const closedFrame = buffered.find(
        (f): f is Extract<StreamFrame, { kind: "closed" }> => f.kind === "closed",
      );
      return {
        status: "not_alive",
        terminal: attached.terminal,
        scrollbackBase64: attached.scrollback_base64,
        closedReason: closedFrame?.reason ?? null,
      };
    }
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
      applyTerminalFrame(entry, attached.terminal.terminal_id, ptyGen, streamGen, frame);
      if (isStale()) break;
    }
    if (
      !isStale() &&
      entry.status() === "running"
    ) {
      syncTerminalSize(
        entry,
        attached.terminal.terminal_id,
        attached.terminal.cols,
        attached.terminal.rows,
      );
      if (opts?.focus !== false) {
        entry.handle.focus();
      }
    }
    return { status: "attached" };
  } catch (err) {
    sub.unsubscribe();
    if (entry.streamSub === sub) entry.streamSub = null;
    throw err;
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
  const ptyGen = ++entry.ptyGen;
  const streamGen = ++entry.streamGen;
  const isStale = () =>
    entry.ptyGen !== ptyGen ||
    entry.streamGen !== streamGen ||
    sessionTerminals.get(entry.sessionKey) !== entry;
  entry.reattachPromise = null;
  entry.exitHandled = false;
  entry.pendingReattach = false;
  entry.pendingReattachTerminalId = null;
  entry.writeChain = Promise.resolve();
  const prevId = entry.terminalId();
  entry.streamSub?.unsubscribe();
  entry.streamSub = null;
  entry.setTerminalId(null);
  entry.setErrorDetail("");
  entry.setExitDetail("");
  entry.setKilling(false);
  entry.setKillError("");
  entry.setWriteError("");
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
      if (isStale()) return;
      const existing = expectedTid
        ? listed.terminals.find((t) => t.terminal_id === expectedTid && t.alive)
        : [...listed.terminals].reverse().find((t) => t.alive);
      if (existing) {
        try {
          const res = await attachTerminalStream(entry, existing, ptyGen, streamGen);
          if (res.status === "attached" || res.status === "stale") return;
        } catch (attachErr) {
          if (isStale()) return;
          if (!isAuthoritativeTerminalGoneError(attachErr)) {
            entry.pendingReattach = true;
            entry.pendingReattachTerminalId = existing.terminal_id;
            entry.setStatus("error");
            entry.setErrorDetail(formatError(attachErr));
            return;
          }
          if (hasTerminalErrorCode(attachErr, "session_archived")) {
            const sessionKey = entry.sessionKey;
            const client = entry.client;
            disposeSessionTerminal(sessionKey);
            notifyTerminalExited(sessionKey, client);
            return;
          }
          // Authoritative not_found / terminal_closed: fall through to close tab (if !spawnIfMissing) or spawn fresh PTY.
        }
        if (isStale()) return;
      }
      if (!spawnIfMissing) {
        const sessionKey = entry.sessionKey;
        const client = entry.client;
        disposeSessionTerminal(sessionKey);
        notifyTerminalExited(sessionKey, client);
        return;
      }
    } catch (err) {
      if (isStale()) return;
      if (hasTerminalErrorCode(err, "unsupported_remote")) {
        entry.setStatus("unsupported_remote");
        entry.setErrorDetail("Not available over SSH yet");
        return;
      }
      if (hasTerminalErrorCode(err, "session_archived")) {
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
        entry.setErrorDetail(formatError(err));
        return;
      }
    }
  }

  let createdInfo: { terminal_id: string; stream_name: string } | null = null;
  try {
    const info = await entry.client.call({
      type: "terminal_create",
      session_key: entry.sessionKey,
      host_id: meta.hostId,
      project_root: meta.projectRoot,
      cols: Math.max(20, fitted.cols || 80),
      rows: Math.max(5, fitted.rows || 24),
    });
    createdInfo = info;
    if (isStale()) {
      void entry.client.call({ type: "terminal_close", terminal_id: info.terminal_id }).catch(() => {});
      return;
    }
    const res = await attachTerminalStream(entry, info, ptyGen, streamGen);
    if (res.status === "stale") {
      void entry.client.call({ type: "terminal_close", terminal_id: info.terminal_id }).catch(() => {});
      return;
    }
    if (res.status === "not_alive") {
      entry.handle.clear();
      if (res.scrollbackBase64) {
        entry.handle.write(decodeStreamBytes(res.scrollbackBase64));
      }
      entry.setTerminalId(res.terminal.terminal_id);
      entry.setResolvedCwd(res.terminal.cwd);
      entry.setCols(res.terminal.cols);
      entry.setRows(res.terminal.rows);
      handleTerminalExit(entry, res.terminal.terminal_id, ptyGen, res.closedReason);
    }
  } catch (err) {
    if (isStale()) {
      if (createdInfo) {
        void entry.client.call({ type: "terminal_close", terminal_id: createdInfo.terminal_id }).catch(() => {});
      }
      return;
    }
    if (!(err instanceof StreamSubscribeError) && hasTerminalErrorCode(err, "unsupported_remote")) {
      entry.setStatus("unsupported_remote");
      entry.setErrorDetail("Not available over SSH yet");
    } else if (!(err instanceof StreamSubscribeError) && hasTerminalErrorCode(err, "session_archived")) {
      const sessionKey = entry.sessionKey;
      const client = entry.client;
      disposeSessionTerminal(sessionKey);
      notifyTerminalExited(sessionKey, client);
    } else {
      if (createdInfo && !isAuthoritativeTerminalGoneError(err)) {
        entry.pendingReattach = true;
        entry.pendingReattachTerminalId = createdInfo.terminal_id;
      }
      entry.setStatus("error");
      entry.setErrorDetail(formatError(err));
    }
  }
}

function pathBasename(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function formatCwdLabel(cwd: string, projectRoot?: string): string {
  const cleanCwd = cwd.replace(/\/+$/, "");
  const cleanRoot = (projectRoot ?? "").replace(/\/+$/, "");
  if (!cleanCwd) return cleanRoot ? pathBasename(cleanRoot) : ".";
  if (cleanRoot && cleanCwd === cleanRoot) return pathBasename(cleanRoot);
  if (cleanRoot && cleanCwd.startsWith(cleanRoot + "/")) {
    return cleanCwd.slice(cleanRoot.length + 1);
  }
  const parts = cleanCwd.split("/").filter(Boolean);
  if (parts.length <= 2) return cleanCwd;
  return parts.slice(-2).join("/");
}

function isMacPlatform(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
  );
}

export function TerminalPane(p: {
  client: Live;
  view: SessionViewSnapshot;
  pane: Pane;
}) {
  const sessionKey = p.view.session_key;
  const entry = getOrCreateEntry(p.client, sessionKey);
  let paneEl!: HTMLDivElement;
  let viewportEl!: TerminalViewportEl;
  let findInputEl: HTMLInputElement | undefined;

  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findCaseSensitive, setFindCaseSensitive] = createSignal(false);
  const [findIndex, setFindIndex] = createSignal(-1);
  const [findCount, setFindCount] = createSignal(0);

  const projectRoot = () => {
    const summary = p.client.summary(sessionKey);
    return summary?.project_path || p.view.header.project_cwd || p.view.header.cwd || "";
  };

  const isArchived = () => {
    const active = p.client.sessions().some((s) => s.id === sessionKey);
    if (active) return false;
    return p.client.archived().some((s) => s.id === sessionKey);
  };

  const openFind = () => {
    setFindOpen(true);
    const retained = findQuery();
    queueMicrotask(() => {
      // Fit before re-running search so the find bar's height change doesn't
      // trigger SearchAddon's delayed 200ms resize re-search after we match.
      entry.handle.fit();
      findInputEl?.focus({ preventScroll: true });
      findInputEl?.select();
      if (retained) {
        runSearch(retained, "next", false);
      }
    });
  };

  const closeFind = () => {
    setFindOpen(false);
    setFindIndex(-1);
    setFindCount(0);
    entry.handle.clearSearch();
    entry.handle.focus();
  };

  const runSearch = (query: string, dir: "next" | "prev", incremental: boolean) => {
    if (!query) {
      setFindIndex(-1);
      setFindCount(0);
      entry.handle.clearSearch();
      return;
    }
    const opts = { caseSensitive: findCaseSensitive(), incremental };
    const matched =
      dir === "prev"
        ? entry.handle.findPrevious(query, opts)
        : entry.handle.findNext(query, opts);
    if (!matched) {
      setFindIndex(-1);
      setFindCount(0);
    }
  };

  onMount(() => {
    entry.handle.mount(viewportEl);
    viewportEl.__ptGetTerminalText = () => entry.handle.getText();
    const unsubSearch = entry.handle.onSearchResults((res) => {
      setFindIndex(res.resultIndex);
      setFindCount(res.resultCount);
    });
    const disposePaneHandle = registerPaneHandle({
      paneId: p.pane.id,
      paneKind: "terminal",
      sessionKey: () => sessionKey,
      root: () => paneEl,
      paneEl: () => paneEl.closest<HTMLElement>("[data-pane]"),
      isActive: () =>
        paneEl.isConnected &&
        paneEl.offsetParent !== null &&
        !paneEl.hasAttribute("hidden") &&
        !paneEl.closest("[data-pane]")?.hasAttribute("hidden"),
      aliases: () => [p.pane.id, "terminal"],
      find: () => {
        openFind();
        return true;
      },
    });
    const onPaneKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeEvent(e)) return;
      const isMac = isMacPlatform();
      if (
        findOpen() &&
        !document.querySelector(".modal") &&
        e.metaKey !== e.ctrlKey &&
        !e.altKey &&
        e.code === "KeyG"
      ) {
        const inFindBar =
          e.target instanceof Element &&
          !!e.target.closest("[data-terminal-find-bar]");
        // On macOS, preserve Ctrl+G for the PTY when focus is in the terminal viewport.
        if (e.ctrlKey && !inFindBar && isMac) return;
        e.preventDefault();
        e.stopPropagation();
        if (findQuery()) {
          runSearch(findQuery(), e.shiftKey ? "prev" : "next", false);
        } else {
          findInputEl?.focus({ preventScroll: true });
        }
        return;
      }
      // On non-Mac, Ctrl+Shift+F opens terminal find so Ctrl+F still reaches the shell.
      // On Mac, Cmd+F routes through keys.ts ("find") -> pt-pane-find.
      const isFindShortcut =
        !isMac && e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.code === "KeyF";
      if (isFindShortcut) {
        e.preventDefault();
        e.stopPropagation();
        openFind();
        return;
      }
      // On non-Mac, Ctrl+Shift+P opens the command palette so Ctrl+K still reaches the shell.
      const isPaletteShortcut =
        !isMac && e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.code === "KeyP";
      if (isPaletteShortcut) {
        e.preventDefault();
        e.stopPropagation();
        executeCommand("search", {
          hasSession: true,
          inEditable: true,
          modalOpen: !!document.querySelector(".modal"),
          event: e,
        });
      }
    };
    const onPaneFocusIn = () => {
      lastFocusedTerminalSessionKey = sessionKey;
    };
    paneEl.addEventListener("focusin", onPaneFocusIn);
    paneEl.addEventListener("keydown", onPaneKeyDown, true);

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
      disposePaneHandle();
      paneEl.removeEventListener("focusin", onPaneFocusIn);
      paneEl.removeEventListener("keydown", onPaneKeyDown, true);
      unsubSearch();
      delete viewportEl.__ptGetTerminalText;
      entry.handle.unmount();
    });
  });

  const onRestart = () => {
    if (!isArchived()) {
      void startTerminal(entry, { spawnIfMissing: true });
    }
  };

  const onClear = () => {
    entry.handle.clearScrollback();
    entry.handle.focus();
  };

  const onKill = async () => {
    const tid = entry.terminalId();
    if (!tid || entry.status() !== "running" || entry.killing()) return;
    const ptyGen = entry.ptyGen;
    entry.setKilling(true);
    entry.setKillError("");
    try {
      await p.client.call({ type: "terminal_close", terminal_id: tid });
      if (
        sessionTerminals.get(sessionKey) !== entry ||
        entry.ptyGen !== ptyGen ||
        entry.terminalId() !== tid ||
        entry.exitHandled
      ) {
        entry.setKilling(false);
        return;
      }
      entry.exitHandled = true;
      entry.setKilling(false);
      entry.streamSub?.unsubscribe();
      entry.streamSub = null;
      entry.setTerminalId(null);
      entry.setExitDetail("Process terminated");
      entry.setStatus("exited");
    } catch (err) {
      if (
        sessionTerminals.get(sessionKey) !== entry ||
        entry.ptyGen !== ptyGen ||
        entry.terminalId() !== tid ||
        entry.exitHandled
      ) {
        entry.setKilling(false);
        return;
      }
      entry.setKilling(false);
      if (isAuthoritativeTerminalGoneError(err)) {
        entry.exitHandled = true;
        entry.streamSub?.unsubscribe();
        entry.streamSub = null;
        entry.setTerminalId(null);
        entry.setExitDetail("Process terminated");
        entry.setStatus("exited");
        return;
      }
      const msg = formatError(err, "");
      entry.setKillError(msg ? `Failed to kill terminal: ${msg}` : "Failed to kill terminal");
    }
  };

  const onCloseTab = () => {
    disposeSessionTerminal(sessionKey, undefined, {
      closeTab: true,
      client: p.client,
    });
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
      ref={paneEl}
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
        <Show when={entry.status() !== "unsupported_remote"}>
          <span
            class="term-cwd mono truncate"
            data-terminal-cwd-label
            title={entry.resolvedCwd() || projectRoot()}
          >
            {formatCwdLabel(entry.resolvedCwd(), projectRoot())}
          </span>
        </Show>
        <span class="fill" />
        <span class="term-size mono muted" data-terminal-size>
          {entry.cols()}×{entry.rows()}
        </span>
        <Show when={entry.status() !== "unsupported_remote" && !isArchived()}>
          <div class="term-actions">
            <button
              type="button"
              class="term-action-btn"
              classList={{ chosen: findOpen() }}
              data-terminal-find-btn
              title={isMacPlatform() ? "Find in terminal (⌘F)" : "Find in terminal (Ctrl+Shift+F)"}
              aria-label="Find in terminal"
              onClick={() => (findOpen() ? closeFind() : openFind())}
            >
              <Search />
            </button>
            <button
              type="button"
              class="term-action-btn"
              data-terminal-clear
              title="Clear terminal"
              aria-label="Clear terminal"
              onClick={onClear}
            >
              <Eraser />
            </button>
            <Show when={entry.status() === "running"}>
              <button
                type="button"
                class="term-action-btn term-kill-btn"
                data-terminal-kill
                title="Kill terminal"
                aria-label="Kill terminal"
                disabled={entry.killing()}
                onClick={() => void onKill()}
              >
                <Square />
              </button>
            </Show>
            <Show when={entry.status() !== "exited"}>
              <button
                type="button"
                class="term-action-btn term-restart-icon"
                data-terminal-restart
                title="Restart terminal"
                aria-label="Restart terminal"
                onClick={onRestart}
              >
                <RotateCw />
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={findOpen()}>
        <div
          class="term-find-bar"
          data-terminal-find-bar
          role="search"
          aria-label="Find in terminal"
          onKeyDown={(e) => {
            if (e.defaultPrevented || isImeEvent(e)) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeFind();
            }
          }}
        >
          <input
            ref={findInputEl}
            type="text"
            class="term-find-input mono"
            data-terminal-find-input
            placeholder="Find in terminal…"
            value={findQuery()}
            onInput={(e) => {
              const q = e.currentTarget.value;
              setFindQuery(q);
              runSearch(q, "next", true);
            }}
            onKeyDown={(e) => {
              if (e.defaultPrevented || isImeEvent(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                runSearch(findQuery(), e.shiftKey ? "prev" : "next", false);
              }
            }}
          />
          <Show when={findQuery().length > 0}>
            <span class="term-find-count mono muted" data-terminal-find-count>
              {findCount() > 0
                ? `${Math.max(1, findIndex() + 1)} / ${findCount()}`
                : "0 / 0"}
            </span>
          </Show>
          <button
            type="button"
            class="term-find-btn"
            classList={{ chosen: findCaseSensitive() }}
            data-terminal-find-case
            title="Match case"
            aria-label="Match case"
            aria-pressed={findCaseSensitive()}
            onClick={() => {
              setFindCaseSensitive((v) => !v);
              if (findQuery()) runSearch(findQuery(), "next", false);
            }}
          >
            Aa
          </button>
          <button
            type="button"
            class="term-find-btn"
            data-terminal-find-prev
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
            disabled={!findQuery()}
            onClick={() => runSearch(findQuery(), "prev", false)}
          >
            <ChevronUp />
          </button>
          <button
            type="button"
            class="term-find-btn"
            data-terminal-find-next
            title="Next match (Enter)"
            aria-label="Next match"
            disabled={!findQuery()}
            onClick={() => runSearch(findQuery(), "next", false)}
          >
            <ChevronDown />
          </button>
          <button
            type="button"
            class="term-find-btn"
            data-terminal-find-close
            title="Close find (Esc)"
            aria-label="Close find"
            onClick={closeFind}
          >
            <X />
          </button>
        </div>
      </Show>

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

      <Show when={entry.killError()}>
        <div class="term-banner error" data-terminal-kill-error role="alert">
          <span class="truncate">{entry.killError()}</span>
          <button
            type="button"
            data-terminal-kill-error-dismiss
            onClick={() => entry.setKillError("")}
          >
            Dismiss
          </button>
        </div>
      </Show>

      <Show when={entry.writeError()}>
        <div class="term-banner error" data-terminal-write-error role="alert">
          <span class="truncate">{entry.writeError()}</span>
          <button
            type="button"
            data-terminal-write-error-dismiss
            onClick={() => entry.setWriteError("")}
          >
            Dismiss
          </button>
        </div>
      </Show>

      <Show when={entry.status() === "exited"}>
        <div class="term-banner exited" data-terminal-exited role="status">
          <span class="truncate">{entry.exitDetail() || "Process exited"}</span>
          <div class="term-banner-actions">
            <Show when={!isArchived()}>
              <button
                type="button"
                data-terminal-exited-restart
                onClick={onRestart}
              >
                Restart
              </button>
            </Show>
            <button
              type="button"
              data-terminal-exited-close
              onClick={onCloseTab}
            >
              Close
            </button>
          </div>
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
        onClick={() => {
          lastFocusedTerminalSessionKey = sessionKey;
          entry.handle.focus();
        }}
      />
    </div>
  );
}
