import {
  For,
  Show,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
  type Accessor,
  type Setter,
} from "solid-js";
import { RotateCw, TerminalSquare } from "lucide-solid";
import type { SessionViewSnapshot } from "./bridge-contract";
import type { Live } from "./live";
import type { Pane } from "./model";
import {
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
  | "closed"
  | "unsupported_remote"
  | "error";

interface SessionTerminalEntry {
  readonly sessionKey: string;
  readonly handle: TerminalHandle;
  status: Accessor<TerminalStatus>;
  setStatus: Setter<TerminalStatus>;
  terminalId: Accessor<string | null>;
  setTerminalId: Setter<string | null>;
  cwd: Accessor<string>;
  setCwd: Setter<string>;
  resolvedCwd: Accessor<string>;
  setResolvedCwd: Setter<string>;
  cols: Accessor<number>;
  setCols: Setter<number>;
  rows: Accessor<number>;
  setRows: Setter<number>;
  closedReason: Accessor<string | null>;
  setClosedReason: Setter<string | null>;
  errorDetail: Accessor<string>;
  setErrorDetail: Setter<string>;
  streamSub: StreamSubscription | null;
  generation: number;
  client: Live;
  disposeRoot: () => void;
}

type TerminalViewportEl = HTMLDivElement & { __ptGetTerminalText?: () => string };

const sessionTerminals = new Map<string, SessionTerminalEntry>();

export function disposeSessionTerminal(sessionKey: string, rpc?: Rpc) {
  const entry = sessionTerminals.get(sessionKey);
  if (!entry) return;
  sessionTerminals.delete(sessionKey);
  entry.generation += 1;
  entry.streamSub?.unsubscribe();
  entry.streamSub = null;
  const tid = entry.terminalId();
  entry.setTerminalId(null);
  if (tid) {
    const call = rpc ?? entry.client.call;
    void call({ type: "terminal_close", terminal_id: tid }).catch(() => {});
  }
  entry.handle.dispose();
  entry.disposeRoot();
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
    const [cwd, setCwd] = createSignal("");
    const [resolvedCwd, setResolvedCwd] = createSignal("");
    const [cols, setCols] = createSignal(80);
    const [rows, setRows] = createSignal(24);
    const [closedReason, setClosedReason] = createSignal<string | null>(null);
    const [errorDetail, setErrorDetail] = createSignal("");
    const handle = createTerminalHandle();
    const created: SessionTerminalEntry = {
      sessionKey, handle, status, setStatus, terminalId, setTerminalId,
      cwd, setCwd, resolvedCwd, setResolvedCwd, cols, setCols, rows, setRows,
      closedReason, setClosedReason, errorDetail, setErrorDetail,
      streamSub: null, generation: 0, client, disposeRoot,
    };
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

async function startTerminal(
  entry: SessionTerminalEntry,
  targetCwd: string,
  opts?: { clearBuffer?: boolean },
) {
  const gen = ++entry.generation;
  const prevId = entry.terminalId();
  entry.streamSub?.unsubscribe();
  entry.streamSub = null;
  entry.setTerminalId(null);
  entry.setClosedReason(null);
  entry.setErrorDetail("");
  entry.setCwd(targetCwd);
  entry.setStatus("connecting");
  if (prevId) {
    void entry.client.call({ type: "terminal_close", terminal_id: prevId }).catch(() => {});
  }
  if (opts?.clearBuffer) entry.handle.clear();

  const fitted = entry.handle.fit() ?? entry.handle.getSize();
  const meta = targetMeta(entry.client, entry.sessionKey);
  try {
    const info = await entry.client.call({
      type: "terminal_create",
      session_key: entry.sessionKey,
      host_id: meta.hostId,
      project_root: meta.projectRoot,
      cwd: targetCwd || undefined,
      cols: Math.max(20, fitted.cols || 80),
      rows: Math.max(5, fitted.rows || 24),
    });
    if (entry.generation !== gen) {
      void entry.client.call({ type: "terminal_close", terminal_id: info.terminal_id }).catch(() => {});
      return;
    }
    entry.setTerminalId(info.terminal_id);
    entry.setResolvedCwd(info.cwd);
    entry.setCols(info.cols);
    entry.setRows(info.rows);
    entry.setStatus("running");
    entry.streamSub = subscribeStream(info.stream_name, (frame) => {
      if (entry.generation !== gen) return;
      if (frame.kind === "bytes") {
        entry.handle.write(decodeStreamBytes(frame.data_base64));
      } else if (frame.kind === "closed") {
        entry.streamSub = null;
        entry.setTerminalId(null);
        entry.setClosedReason(frame.reason ?? "closed");
        entry.setStatus("closed");
      }
    });
    const latest = entry.handle.fit() ?? entry.handle.getSize();
    if (latest.cols > 0 && latest.rows > 0 && (latest.cols !== info.cols || latest.rows !== info.rows)) {
      entry.setCols(latest.cols);
      entry.setRows(latest.rows);
      void entry.client.call({
        type: "terminal_resize",
        terminal_id: info.terminal_id,
        cols: latest.cols,
        rows: latest.rows,
      }).catch(() => {});
    }
    entry.handle.focus();
  } catch (err) {
    if (entry.generation !== gen) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("unsupported_remote")) {
      entry.setStatus("unsupported_remote");
      entry.setErrorDetail("Not available over SSH yet");
    } else if (msg.startsWith("session_archived")) {
      entry.setClosedReason("session_archived");
      entry.setStatus("closed");
    } else {
      entry.setStatus("error");
      entry.setErrorDetail(msg);
    }
  }
}

export function TerminalPane(p: { client: Live; view: SessionViewSnapshot; pane: Pane }) {
  const sessionKey = p.view.session_key;
  const entry = getOrCreateEntry(p.client, sessionKey);
  const [workspaces, setWorkspaces] = createSignal<Array<{ name: string; relPath: string }>>([]);
  let viewportEl!: TerminalViewportEl;

  const isArchived = () => {
    const active = p.client.sessions().some((s) => s.id === sessionKey);
    if (active) return false;
    return (
      entry.closedReason() === "session_archived" ||
      p.client.archived().some((s) => s.id === sessionKey)
    );
  };

  async function refreshWorkspaces() {
    const meta = targetMeta(p.client, sessionKey);
    if (meta.hostId && meta.hostId !== "local") return;
    try {
      const res = await p.client.call({
        type: "fs_list",
        session_key: meta.isDraft ? undefined : sessionKey,
        host_id: meta.isDraft ? meta.hostId : undefined,
        project_root: meta.isDraft ? meta.projectRoot : undefined,
        rel_path: ".workspaces",
      });
      setWorkspaces(
        res.entries
          .filter((e) => e.kind === "dir")
          .map((e) => ({ name: e.name, relPath: e.rel_path }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    } catch {
      setWorkspaces([]);
    }
  }

  onMount(() => {
    entry.handle.mount(viewportEl);
    viewportEl.__ptGetTerminalText = () => entry.handle.getText();
    void refreshWorkspaces();
    if (entry.status() === "idle") {
      void startTerminal(entry, entry.cwd());
    } else {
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

  const onSwitchCwd = (nextCwd: string) => {
    if (nextCwd === entry.cwd() && entry.status() === "running") return;
    void startTerminal(entry, nextCwd, { clearBuffer: true });
  };
  const onRestart = () => {
    if (!isArchived()) void startTerminal(entry, entry.cwd());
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
        <select
          class="term-cwd-select"
          data-terminal-cwd-select
          aria-label="Terminal working directory"
          value={entry.cwd()}
          disabled={entry.status() === "unsupported_remote"}
          onFocus={() => void refreshWorkspaces()}
          onChange={(e) => onSwitchCwd(e.currentTarget.value)}
        >
          <option value="">Repo root</option>
          <For each={workspaces()}>
            {(ws) => <option value={ws.relPath}>.workspaces/{ws.name}</option>}
          </For>
        </select>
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

      <Show when={entry.status() === "closed"}>
        <div class="term-banner" data-terminal-closed role="status">
          <span>Terminal closed</span>
          <Show when={!isArchived()}>
            <button type="button" class="primary" data-terminal-restart onClick={onRestart}>
              Restart
            </button>
          </Show>
        </div>
      </Show>

      <Show when={entry.status() === "error"}>
        <div class="term-banner error" data-terminal-error role="alert">
          <span class="truncate">{entry.errorDetail() || "Terminal error"}</span>
          <button type="button" onClick={onRestart}>Retry</button>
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
