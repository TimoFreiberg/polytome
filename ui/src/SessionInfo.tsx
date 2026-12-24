import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  AlertTriangle,
  ChevronRight,
  Cpu,
  FolderSearch,
  Info,
  Plug,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from "lucide-solid";
import type {
  BridgeRequest,
  SessionViewSnapshot,
} from "./bridge-contract";
import type {
  EffectiveToolsBridgeResponse,
  ExportSessionResponse,
  LspStatusBridgeResponse,
  McpControlResponse,
} from "./responses";
import type { Live } from "./live";
import {
  mcpStatusTone,
  runtimeDiagnosticsKey,
  shouldShowToolFilterInput,
} from "./model";
import { SwitchRow } from "./SwitchRow";

export { hasMcpServerError, mcpStatusTone } from "./model";

export interface McpFeedbackState {
  session: string;
  server: string;
  message: string;
  error: boolean;
  response?: McpControlResponse;
  stateSignature: string;
  pendingBeforeSignature?: string;
}

export function mcpServerStateSignature(server: {
  enabled: boolean;
  state: string;
}): string {
  return JSON.stringify([server.enabled, server.state]);
}

export function reconcileMcpFeedback(
  feedback: McpFeedbackState | undefined,
  sessionKey: string,
  servers: ReadonlyArray<{ name: string; enabled: boolean; state: string }>,
): McpFeedbackState | undefined {
  if (!feedback || feedback.session !== sessionKey) return undefined;
  const server = servers.find((s) => s.name === feedback.server);
  if (!server) return undefined;
  const liveSig = mcpServerStateSignature(server);
  if (liveSig === feedback.stateSignature) {
    if (feedback.pendingBeforeSignature !== undefined) {
      return { ...feedback, pendingBeforeSignature: undefined };
    }
    return feedback;
  }
  if (
    feedback.pendingBeforeSignature !== undefined &&
    liveSig === feedback.pendingBeforeSignature
  ) {
    return feedback;
  }
  return undefined;
}

function formatPermissionMode(mode: string): string {
  switch (mode) {
    case "standard":
      return "Standard";
    case "bypass":
      return "Bypass";
    case "bypass_plus":
      return "Bypass+";
    case "autonomous":
      return "Autonomous";
    case "":
    case "unknown":
      return "Unknown";
    default:
      return mode;
  }
}

function summarizeUnknownEntry(entry: unknown): {
  name: string;
  detail?: string;
} {
  if (typeof entry === "string") return { name: entry };
  if (entry && typeof entry === "object") {
    const rec = entry as Record<string, unknown>;
    const name =
      typeof rec.name === "string"
        ? rec.name
        : typeof rec.language === "string"
          ? rec.language
          : typeof rec.server === "string"
            ? rec.server
            : typeof rec.id === "string"
              ? rec.id
              : typeof rec.command === "string"
                ? rec.command
                : JSON.stringify(entry);
    const bits: string[] = [];
    if (typeof rec.status === "string" && rec.status) bits.push(rec.status);
    if (typeof rec.state === "string" && rec.state) bits.push(rec.state);
    if (typeof rec.language === "string" && rec.language !== name) {
      bits.push(rec.language);
    }
    if (typeof rec.command === "string" && rec.command !== name) {
      bits.push(rec.command);
    }
    if (typeof rec.error === "string" && rec.error) bits.push(rec.error);
    if (typeof rec.reason === "string" && rec.reason) bits.push(rec.reason);
    return {
      name,
      detail: bits.length > 0 ? bits.join(" · ") : undefined,
    };
  }
  return { name: String(entry) };
}

function extractEffectiveToolNames(plan: unknown): string[] {
  if (!plan) return [];
  if (Array.isArray(plan)) {
    return plan.map((item) => summarizeUnknownEntry(item).name).filter(Boolean);
  }
  if (typeof plan === "object") {
    const rec = plan as Record<string, unknown>;
    for (const key of ["tools", "effective_tools", "enabled", "names", "items"]) {
      const candidate = rec[key];
      if (Array.isArray(candidate)) {
        return candidate
          .map((item) => summarizeUnknownEntry(item).name)
          .filter(Boolean);
      }
    }
  }
  return [];
}

export function SessionInfo(p: {
  client: Live;
  view: SessionViewSnapshot;
  active?: () => boolean;
}) {
  const key = () => p.view.session_key;
  const isDraft = () => key().startsWith("new:");
  const h = () => p.view.header;
  const c = () => p.view.catalog;

  const [busy, setBusy] = createSignal<string | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [out, setOut] = createSignal<string | null>(null);
  const [mcpFeedback, setMcpFeedback] = createSignal<McpFeedbackState>();
  const [cbs, setCbs] = createSignal<Record<string, string>>({});
  const [vfsPath, setVfsPath] = createSignal("polytoken://themes");
  const [vfsOut, setVfsOut] = createSignal<string | null>(null);
  const [vfsErr, setVfsErr] = createSignal<string | null>(null);
  const [optKey, setOptKey] = createSignal("");
  const [optJson, setOptJson] = createSignal("null");

  const snapshotKey = createMemo(() => runtimeDiagnosticsKey(p.view));
  function createDiagnostic<T>() {
    const [result, setResult] = createSignal<{ snapshot: string; data: T }>();
    const current = () => {
      const value = result();
      return value?.snapshot === snapshotKey() ? value.data : null;
    };
    return [current, setResult] as const;
  }
  const [lspData, setLspData] = createDiagnostic<LspStatusBridgeResponse>();
  const [lspLoading, setLspLoading] = createSignal(false);
  const [lspErr, setLspErr] = createSignal<string | null>(null);

  const [toolsData, setToolsData] = createDiagnostic<EffectiveToolsBridgeResponse>();
  const [toolsLoading, setToolsLoading] = createSignal(false);
  const [toolsErr, setToolsErr] = createSignal<string | null>(null);
  const [toolFilter, setToolFilter] = createSignal("");

  let fetchSeq = 0;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    fetchSeq += 1;
  });

  const mcpServers = createMemo(() => c().mcp_servers ?? []);
  const mcpErrorCount = createMemo(
    () => mcpServers().filter((s) => mcpStatusTone(s) === "err").length,
  );
  const skills = createMemo(() => c().skills ?? []);
  const subagents = createMemo(() => c().subagents ?? []);
  const plugins = createMemo(() => c().plugins ?? []);
  const modelOptionsEntries = createMemo(() =>
    Object.entries(h().model_options ?? {}),
  );

  const effectiveToolNames = createMemo(() =>
    extractEffectiveToolNames(toolsData()?.plan),
  );
  const filteredToolNames = createMemo(() => {
    const q = toolFilter().trim().toLowerCase();
    const list = effectiveToolNames();
    if (!q) return list;
    return list.filter((name) => name.toLowerCase().includes(q));
  });

  const lspSummary = createMemo(() => {
    const d = lspData();
    if (!d) return null;
    const active = Array.isArray(d.active) ? d.active : [];
    const installed = Array.isArray(d.installed) ? d.installed : [];
    const missing = Array.isArray(d.missing) ? d.missing : [];
    const failures = Array.isArray(d.failure_history) ? d.failure_history : [];
    return { active, installed, missing, failures };
  });

  async function refreshRuntimeDiagnostics() {
    if (isDraft()) return;
    const seq = ++fetchSeq;
    const snapshot = snapshotKey();
    const sessionKey = key();
    setLspLoading(true);
    setToolsLoading(true);
    setLspErr(null);
    setToolsErr(null);

    const lspReq = p.client
      .call({ type: "lsp_status", session_key: sessionKey })
      .then((res) => {
        if (disposed || seq !== fetchSeq) return;
        setLspData(res && typeof res === "object" ? { snapshot, data: res } : undefined);
      })
      .catch((e) => {
        if (disposed || seq !== fetchSeq) return;
        setLspData(undefined);
        setLspErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed && seq === fetchSeq) setLspLoading(false);
      });

    const toolsReq = p.client
      .call({ type: "get_effective_tools", session_key: sessionKey })
      .then((res) => {
        if (disposed || seq !== fetchSeq) return;
        setToolsData(res && typeof res === "object" ? { snapshot, data: res } : undefined);
      })
      .catch((e) => {
        if (disposed || seq !== fetchSeq) return;
        setToolsData(undefined);
        setToolsErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed && seq === fetchSeq) setToolsLoading(false);
      });

    await Promise.all([lspReq, toolsReq]);
  }

  createEffect(() => {
    if (isDraft() || (p.active && !p.active())) {
      fetchSeq++;
      setLspErr(null);
      setToolsErr(null);
      setLspLoading(false);
      setToolsLoading(false);
      return;
    }
    void refreshRuntimeDiagnostics();
  });

  const mcpServerTrackers = new Map<
    string,
    { sig: string | undefined; rev: number }
  >();
  let mcpTrackerSession = "";

  function syncMcpServerTrackers() {
    const sessionKey = key();
    const servers = mcpServers();
    if (sessionKey !== mcpTrackerSession) {
      mcpTrackerSession = sessionKey;
      mcpServerTrackers.clear();
      for (const s of servers) {
        mcpServerTrackers.set(s.name, {
          sig: mcpServerStateSignature(s),
          rev: 0,
        });
      }
      return;
    }
    const seen = new Set<string>();
    for (const s of servers) {
      seen.add(s.name);
      const nextSig = mcpServerStateSignature(s);
      const prev = mcpServerTrackers.get(s.name);
      if (!prev) {
        mcpServerTrackers.set(s.name, { sig: nextSig, rev: 1 });
      } else if (prev.sig !== nextSig) {
        mcpServerTrackers.set(s.name, { sig: nextSig, rev: prev.rev + 1 });
      }
    }
    for (const [name, prev] of mcpServerTrackers.entries()) {
      if (!seen.has(name) && prev.sig !== undefined) {
        mcpServerTrackers.set(name, { sig: undefined, rev: prev.rev + 1 });
      }
    }
  }

  function snapshotMcpServer(serverName: string): {
    sig: string | undefined;
    rev: number;
  } {
    syncMcpServerTrackers();
    const entry = mcpServerTrackers.get(serverName);
    return entry ? { sig: entry.sig, rev: entry.rev } : { sig: undefined, rev: 0 };
  }

  createEffect(() => {
    syncMcpServerTrackers();
    const current = mcpFeedback();
    const next = reconcileMcpFeedback(current, key(), mcpServers());
    if (next !== current) {
      setMcpFeedback(next);
    }
  });

  const off = () => busy() !== null || isDraft();

  const run = async (id: string, req: BridgeRequest) => {
    if (off()) return;
    setBusy(id);
    setErr(null);
    setOut(null);
    const mcpBefore =
      req.type === "mcp_control"
        ? {
            sessionKey: req.session_key,
            serverName: req.server_name,
            snapshot: snapshotMcpServer(req.server_name),
          }
        : undefined;
    try {
      if (req.type === "mcp_control") {
        setMcpFeedback(undefined);
        const before = mcpBefore!.snapshot;
        const response = await p.client.call(req);
        if (disposed || key() !== req.session_key) return;
        const after = snapshotMcpServer(req.server_name);
        const currentServer = mcpServers().find(
          (s) => s.name === req.server_name,
        );
        const expectedSig = mcpServerStateSignature({
          enabled:
            typeof response.enabled === "boolean"
              ? response.enabled
              : (currentServer?.enabled ?? true),
          state:
            typeof response.state === "string"
              ? response.state
              : (currentServer?.state ?? ""),
        });
        const matchesLive = after.sig === expectedSig;
        const unchangedDuringRpc =
          before.sig !== undefined &&
          after.sig === before.sig &&
          after.rev === before.rev;
        if (!matchesLive && !unchangedDuringRpc) {
          return;
        }
        setMcpFeedback({
          session: req.session_key,
          server: req.server_name,
          error: false,
          message: response.state
            ? `${req.server_name}: ${response.state}`
            : `${req.server_name} request completed.`,
          response,
          stateSignature: expectedSig,
          pendingBeforeSignature: !matchesLive ? before.sig : undefined,
        });
        return;
      }
      const res = await p.client.call(req as never);
      if (disposed) return;
      if (req.type === "export_session") {
        const exported = res as ExportSessionResponse;
        setOut(
          exported.format === "tar"
            ? `Exported session archive to ${exported.saved_path}`
            : `Exported HTML transcript to ${exported.saved_path}`,
        );
      } else if (res !== undefined) {
        setOut(`${id}: ${JSON.stringify(res)}`);
      }
    } catch (e) {
      if (disposed) return;
      const message = e instanceof Error ? e.message : String(e);
      if (req.type === "mcp_control") {
        if (!mcpBefore || key() !== mcpBefore.sessionKey) return;
        const before = mcpBefore.snapshot;
        const after = snapshotMcpServer(mcpBefore.serverName);
        const unchangedDuringRpc =
          before.sig !== undefined &&
          after.sig === before.sig &&
          after.rev === before.rev;
        const currentServer = mcpServers().find(
          (s) => s.name === mcpBefore.serverName,
        );
        if (currentServer && unchangedDuringRpc) {
          setMcpFeedback({
            session: mcpBefore.sessionKey,
            server: mcpBefore.serverName,
            error: true,
            message: `${mcpBefore.serverName}: ${message}`,
            stateSignature: mcpServerStateSignature(currentServer),
          });
        }
      } else setErr(message);
    } finally {
      if (!disposed) setBusy(null);
    }
  };

  const inspectVfs = async () => {
    if (off()) return;
    const path = vfsPath().trim();
    if (!path) return;
    setBusy("vfs");
    setVfsErr(null);
    setVfsOut(null);
    try {
      const res = await p.client.call({
        type: "read_vfs",
        session_key: key(),
        path,
      });
      if (!disposed) {
        setVfsOut(JSON.stringify(res, null, 2));
      }
    } catch (e) {
      if (!disposed) setVfsErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) setBusy(null);
    }
  };

  const mcpReq = (
    server_name: string,
    action:
      | "enable"
      | "disable"
      | "reconnect"
      | "disconnect"
      | "oauth_start"
      | "oauth_callback",
    callback_url?: string,
  ): BridgeRequest => ({
    type: "mcp_control",
    session_key: key(),
    server_name,
    action,
    ...(callback_url ? { callback_url } : {}),
  });

  const saveOption = () => {
    const k = optKey().trim();
    if (!k || off()) return;
    let value: unknown;
    try {
      value = JSON.parse(optJson());
    } catch (e) {
      setErr(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    void run(`option:${k}`, {
      type: "set_model_option",
      session_key: key(),
      key: k,
      value,
    });
  };

  return (
    <div class="session-info scroll" data-session-info-pane tabIndex={-1}>
      <div class="si-head row">
        <Info class="si-head-icon" aria-hidden="true" />
        <div class="fill truncate">
          <strong class="si-title">Session Info</strong>
          <small class="muted si-subtitle truncate">
            {h().active_facet || "default"} · {h().active_model || "Project default"}
            {h().reasoning_effort ? ` (${h().reasoning_effort})` : ""}
          </small>
        </div>
        <button
          type="button"
          class="si-refresh-btn"
          data-session-info-refresh
          disabled={isDraft() || lspLoading() || toolsLoading()}
          title="Refresh LSP & effective tools"
          aria-label="Refresh session info"
          onClick={() => void refreshRuntimeDiagnostics()}
        >
          <RefreshCw classList={{ spin: lspLoading() || toolsLoading() }} />
        </button>
      </div>

      <Show when={isDraft()}>
        <div class="si-draft-note muted" data-session-info-draft>
          Start a session by sending a prompt to inspect live runtime
          diagnostics and manage MCP servers.
        </div>
      </Show>

      {/* MCP Servers */}
      <section class="si-section" data-si-section="mcp">
        <div class="si-section-head row">
          <Plug class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">MCP Servers</h3>
          <Show when={mcpErrorCount() > 0}>
            <span class="si-badge is-err" data-si-mcp-error-badge>
              <AlertTriangle aria-hidden="true" />
              {mcpErrorCount()} {mcpErrorCount() === 1 ? "error" : "errors"}
            </span>
          </Show>
          <span class="si-count">{mcpServers().length}</span>
        </div>
        <For
          each={mcpServers()}
          fallback={<div class="muted si-empty">No MCP servers configured.</div>}
        >
          {(s) => {
            const tone = () => mcpStatusTone(s);
            const feedback = () => {
              const result = reconcileMcpFeedback(
                mcpFeedback(),
                key(),
                mcpServers(),
              );
              return result?.server === s.name ? result : undefined;
            };
            return (
              <div
                class="mcp-item si-mcp-item"
                classList={{ "is-error": tone() === "err" }}
                data-si-mcp-server={s.name}
              >
                <div class="row">
                  <span
                    class="mcp-status-dot"
                    data-mcp-status={tone()}
                    aria-hidden="true"
                  />
                  <span class="fill truncate">
                    <strong>{s.name}</strong>{" "}
                    <small class="muted">
                      · {s.enabled ? s.state : "disabled"}
                      {s.transport ? ` · ${s.transport}` : ""}
                      {s.tool_count !== undefined
                        ? ` · ${s.tool_count} ${s.tool_count === 1 ? "tool" : "tools"}`
                        : ""}
                    </small>
                  </span>
                  <button
                    type="button"
                    data-mcp-primary={s.name}
                    disabled={off()}
                    onClick={() =>
                      void run(
                        `mcp:${s.name}:${s.enabled ? "disable" : "enable"}`,
                        mcpReq(s.name, s.enabled ? "disable" : "enable"),
                      )
                    }
                  >
                    {s.enabled ? "Disable" : "Enable"}
                  </button>
                  <Show when={s.enabled}>
                    <button
                      type="button"
                      data-mcp-reconnect={s.name}
                      disabled={off()}
                      onClick={() =>
                        void run(
                          `mcp:${s.name}:reconnect`,
                          mcpReq(s.name, "reconnect"),
                        )
                      }
                    >
                      Reconnect
                    </button>
                  </Show>
                </div>
                <Show when={s.oauth_required}>
                  <div class="row si-oauth-row">
                    <button
                      type="button"
                      disabled={off()}
                      onClick={() =>
                        void run(
                          `mcp:${s.name}:oauth`,
                          mcpReq(s.name, "oauth_start"),
                        )
                      }
                    >
                      Start OAuth
                    </button>
                    <input
                      class="fill"
                      type="text"
                      aria-label="OAuth callback URL"
                      placeholder="callback URL"
                      value={cbs()[s.name] ?? ""}
                      onInput={(e) =>
                        setCbs({
                          ...cbs(),
                          [s.name]: e.currentTarget.value,
                        })
                      }
                    />
                    <button
                      type="button"
                      disabled={off() || (cbs()[s.name] ?? "").trim() === ""}
                      onClick={() =>
                        void run(
                          `mcp:${s.name}:callback`,
                          mcpReq(
                            s.name,
                            "oauth_callback",
                            (cbs()[s.name] ?? "").trim(),
                          ),
                        )
                      }
                    >
                      Complete OAuth
                    </button>
                  </div>
                </Show>
                <div class="si-mcp-feedback">
                  <div role="status">{!feedback()?.error && feedback()?.message}</div>
                  <Show when={feedback()?.error}>
                    <div role="alert" class="error">{feedback()?.message}</div>
                  </Show>
                  <Show when={feedback()?.response}>
                    {(response) => (
                      <details open={!!response().authorization_url}>
                        <summary>Response details</summary>
                        <pre class="si-code">{JSON.stringify(response(), null, 2)}</pre>
                      </details>
                    )}
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
      </section>

      {/* Skills & Subagents */}
      <section class="si-section" data-si-section="skills">
        <div class="si-section-head row">
          <Sparkles class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">Skills</h3>
          <span class="si-count">{skills().length}</span>
        </div>
        <For
          each={skills()}
          fallback={<div class="muted si-empty">No skills loaded.</div>}
        >
          {(sk) => (
            <div class="si-list-row" data-si-skill={sk.name}>
              <div class="si-list-name">{sk.name}</div>
              <Show when={sk.description}>
                <div class="si-list-desc muted">{sk.description}</div>
              </Show>
            </div>
          )}
        </For>
        <Show when={subagents().length > 0}>
          <div class="si-subhead muted">Subagents ({subagents().length})</div>
          <For each={subagents()}>
            {(sa) => (
              <div class="si-list-row" data-si-subagent={sa.name}>
                <div class="si-list-name">{sa.name}</div>
                <Show when={sa.description}>
                  <div class="si-list-desc muted">{sa.description}</div>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </section>

      {/* Plugins */}
      <section class="si-section" data-si-section="plugins">
        <div class="si-section-head row">
          <Puzzle class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">Plugins</h3>
          <span class="si-count">{plugins().length}</span>
        </div>
        <For
          each={plugins()}
          fallback={<div class="muted si-empty">No plugins loaded.</div>}
        >
          {(pl) => (
            <div class="si-list-row" data-si-plugin={pl.name}>
              <div class="row">
                <span class="si-list-name fill truncate">{pl.name}</span>
                <Show when={pl.state}>
                  <span
                    class="si-pill"
                    classList={{
                      "is-err":
                        (pl.state ?? "").toLowerCase().includes("err") ||
                        (pl.state ?? "").toLowerCase().includes("fail"),
                    }}
                  >
                    {pl.state}
                  </span>
                </Show>
              </div>
              <Show when={pl.detail !== undefined && pl.detail !== null}>
                <pre class="si-code muted">
                  {typeof pl.detail === "string"
                    ? pl.detail
                    : JSON.stringify(pl.detail, null, 2)}
                </pre>
              </Show>
            </div>
          )}
        </For>
      </section>

      {/* Language Servers (LSP) */}
      <section class="si-section" data-si-section="lsp">
        <div class="si-section-head row">
          <Cpu class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">Language Servers (LSP)</h3>
          <Show when={lspSummary()}>
            {(s) => <span class="si-count">{s().active.length} active</span>}
          </Show>
        </div>
        <Show when={lspErr()}>{(m) => <div class="error">{m()}</div>}</Show>
        <Show
          when={!isDraft()}
          fallback={<div class="muted si-empty">Available once session starts.</div>}
        >
          <Show
            when={lspSummary()}
            fallback={
              <div class="muted si-empty">
                {lspLoading() ? "Checking language servers…" : "No LSP data yet."}
              </div>
            }
          >
            {(s) => (
              <div class="si-lsp-groups">
                <Show
                  when={
                    s().active.length > 0 ||
                    s().installed.length > 0 ||
                    s().missing.length > 0 ||
                    s().failures.length > 0
                  }
                  fallback={
                    <div class="muted si-empty">No language servers reported.</div>
                  }
                >
                  <Show when={s().active.length > 0}>
                    <div class="si-subhead muted">Active</div>
                    <For each={s().active}>
                      {(entry) => {
                        const info = summarizeUnknownEntry(entry);
                        return (
                          <div class="si-kv-row">
                            <span class="si-list-name">{info.name}</span>
                            <Show when={info.detail}>
                              <span class="muted">{info.detail}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </Show>
                  <Show when={s().installed.length > 0}>
                    <div class="si-subhead muted">Installed</div>
                    <For each={s().installed}>
                      {(entry) => {
                        const info = summarizeUnknownEntry(entry);
                        return (
                          <div class="si-kv-row">
                            <span class="si-list-name">{info.name}</span>
                            <Show when={info.detail}>
                              <span class="muted">{info.detail}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </Show>
                  <Show when={s().missing.length > 0}>
                    <div class="si-subhead muted">Missing</div>
                    <For each={s().missing}>
                      {(entry) => {
                        const info = summarizeUnknownEntry(entry);
                        return (
                          <div class="si-kv-row">
                            <span class="si-list-name">{info.name}</span>
                            <Show when={info.detail}>
                              <span class="muted">{info.detail}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </Show>
                  <Show when={s().failures.length > 0}>
                    <div class="si-subhead error">Recent failures</div>
                    <For each={s().failures}>
                      {(entry) => {
                        const info = summarizeUnknownEntry(entry);
                        return (
                          <div class="si-kv-row">
                            <span class="si-list-name error">{info.name}</span>
                            <Show when={info.detail}>
                              <span class="muted">{info.detail}</span>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </Show>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </section>

      {/* Effective Tools */}
      <section class="si-section" data-si-section="tools">
        <div class="si-section-head row">
          <Wrench class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">Effective Tools</h3>
          <Show when={effectiveToolNames().length > 0}>
            <span class="si-count">{effectiveToolNames().length}</span>
          </Show>
        </div>
        <Show when={toolsErr()}>{(m) => <div class="error">{m()}</div>}</Show>
        <Show
          when={!isDraft()}
          fallback={<div class="muted si-empty">Available once session starts.</div>}
        >
          <Show
            when={toolsData()}
            fallback={
              <div class="muted si-empty">
                {toolsLoading() ? "Loading effective tools…" : "No tool data yet."}
              </div>
            }
          >
            {(td) => (
              <div class="si-tools-body">
                <div class="si-kv-row">
                  <span class="muted">Facet / Model</span>
                  <span class="truncate">
                    {td().facet || h().active_facet || "default"} ·{" "}
                    {td().model || h().active_model || "default"}
                  </span>
                </div>
                <Show
                  when={effectiveToolNames().length > 0}
                  fallback={
                    <Show
                      when={td().plan !== undefined && td().plan !== null}
                      fallback={
                        <div class="muted si-empty">No tools reported.</div>
                      }
                    >
                      <pre class="si-code muted">
                        {JSON.stringify(td().plan, null, 2)}
                      </pre>
                    </Show>
                  }
                >
                  <Show
                    when={shouldShowToolFilterInput(
                      effectiveToolNames().length,
                      toolFilter(),
                    )}
                  >
                    <input
                      type="text"
                      class="si-filter-input"
                      aria-label="Filter effective tools"
                      placeholder="Filter tools…"
                      value={toolFilter()}
                      onInput={(e) => setToolFilter(e.currentTarget.value)}
                    />
                  </Show>
                  <div class="si-tool-chips">
                    <For
                      each={filteredToolNames()}
                      fallback={
                        <span class="muted">No matching tools.</span>
                      }
                    >
                      {(name) => <span class="si-tool-chip">{name}</span>}
                    </For>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </section>

      {/* Read-only Session Diagnostics */}
      <section class="si-section" data-si-section="diagnostics">
        <div class="si-section-head row">
          <FolderSearch class="si-section-icon" aria-hidden="true" />
          <h3 class="si-section-title fill">Diagnostics</h3>
        </div>
        <dl class="si-diag-list">
          <div class="si-kv-row">
            <dt class="muted">Permission mode</dt>
            <dd>{formatPermissionMode(h().permission_monitor)}</dd>
          </div>
          <div class="si-kv-row">
            <dt class="muted">Facet</dt>
            <dd>{h().active_facet || "Project default"}</dd>
          </div>
          <div class="si-kv-row">
            <dt class="muted">Model</dt>
            <dd class="truncate">
              {h().active_model || "Project default"}
              {h().reasoning_effort ? ` (${h().reasoning_effort})` : ""}
            </dd>
          </div>
          <Show when={h().served_model}>
            {(sm) => (
              <div class="si-kv-row">
                <dt class="muted">Served model</dt>
                <dd class="truncate">{sm()}</dd>
              </div>
            )}
          </Show>
          <Show when={h().cwd || h().project_cwd}>
            <div class="si-kv-row">
              <dt class="muted">Working directory</dt>
              <dd class="truncate" title={h().cwd || h().project_cwd}>
                {h().cwd || h().project_cwd}
              </dd>
            </div>
          </Show>
          <Show when={h().source_control}>
            {(sc) => (
              <div class="si-kv-row">
                <dt class="muted">VCS</dt>
                <dd>{sc()}</dd>
              </div>
            )}
          </Show>
          <div class="si-kv-row">
            <dt class="muted">Session key</dt>
            <dd class="truncate">{key()}</dd>
          </div>
        </dl>

        <div class="si-subhead muted">Model options</div>
        <Show
          when={modelOptionsEntries().length > 0}
          fallback={<div class="muted si-empty">None set.</div>}
        >
          <pre class="si-code muted">
            {JSON.stringify(h().model_options, null, 2)}
          </pre>
        </Show>

        <div class="si-subhead muted">VFS inspector</div>
        <div class="row si-vfs-row">
          <input
            class="fill"
            type="text"
            aria-label="VFS path"
            value={vfsPath()}
            onInput={(e) => setVfsPath(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void inspectVfs();
              }
            }}
          />
          <button
            type="button"
            disabled={off() || !vfsPath().trim()}
            onClick={() => void inspectVfs()}
          >
            Inspect VFS
          </button>
        </div>
        <Show when={vfsErr()}>{(m) => <div class="error">{m()}</div>}</Show>
        <Show when={vfsOut()}>{(m) => <pre class="si-code muted">{m()}</pre>}</Show>
      </section>

      {/* Advanced / Runtime Controls */}
      <details class="si-section si-advanced" data-session-advanced>
        <summary class="si-section-head si-advanced-summary">
          <ChevronRight class="si-chevron" aria-hidden="true" />
          <SlidersHorizontal class="si-section-icon" aria-hidden="true" />
          <span class="si-section-title fill">Advanced</span>
        </summary>
        <div class="si-advanced-body">
          <SwitchRow
            checked={
              h().notification_autodrain_known !== false &&
              h().notification_autodrain
            }
            disabled={off()}
            label={
              h().notification_autodrain_known === false
                ? "Notification autodrain (unknown)"
                : "Notification autodrain"
            }
            attrs={{ "data-autodrain-switch": "" }}
            onChange={(enabled) =>
              void run("autodrain", {
                type: "set_autodrain",
                session_key: key(),
                enabled,
              })
            }
          />
          <div class="row">
            <button
              type="button"
              data-reload-daemon
              disabled={off()}
              onClick={() => {
                void p.client
                  .call({
                    type: "reload_daemon",
                    session_key: key(),
                  })
                  .catch(() => {
                    // pt-core surfaces reload failures through header.reload_status.
                  });
              }}
            >
              Reload daemon
            </button>
            <button
              type="button"
              disabled={off()}
              onClick={() =>
                void run("reset-shell", {
                  type: "reset_shell",
                  session_key: key(),
                })
              }
            >
              Reset shell
            </button>
          </div>
          <p class="muted pop-note" data-reload-scope-note>
            Config reload updates daemon config and plugins. It does not rotate
            live credentials or shell-only changes without restarting.
          </p>
          <details>
            <summary>Set model option</summary>
            <div class="row">
              <input
                class="fill"
                type="text"
                aria-label="Option key"
                placeholder="Option key"
                value={optKey()}
                onInput={(e) => setOptKey(e.currentTarget.value)}
              />
              <button
                type="button"
                class="primary"
                disabled={off() || optKey().trim() === ""}
                onClick={saveOption}
              >
                Set option
              </button>
            </div>
            <textarea
              rows={2}
              aria-label="Option JSON value"
              value={optJson()}
              onInput={(e) => setOptJson(e.currentTarget.value)}
            />
          </details>
          <div class="si-subhead muted">Export</div>
          <div class="row">
            <button
              type="button"
              data-export-session="html"
              disabled={off()}
              onClick={() =>
                void run("export-html", {
                  type: "export_session",
                  session_key: key(),
                  format: "html",
                })
              }
            >
              Export HTML
            </button>
            <button
              type="button"
              data-export-session="tar"
              disabled={off()}
              onClick={() =>
                void run("export-tar", {
                  type: "export_session",
                  session_key: key(),
                  format: "tar",
                })
              }
            >
              Export tar
            </button>
          </div>
        </div>
      </details>

      <Show when={err()}>{(m) => <div class="error si-feedback">{m()}</div>}</Show>
      <Show when={out()}>{(m) => <pre class="si-code muted si-feedback">{m()}</pre>}</Show>
    </div>
  );
}
