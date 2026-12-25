import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Info,
  Layers,
  Plug,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-solid";
import type {
  BridgeRequest,
  SessionViewSnapshot,
} from "./bridge-contract";
import type {
  ExportSessionResponse,
  LspStatusBridgeResponse,
  McpControlResponse,
} from "./responses";
import type { Live } from "./live";
import {
  copyTextWithNotice,
  mcpStatusTone,
  runtimeDiagnosticsKey,
} from "./model";
import { SwitchRow } from "./SwitchRow";
import { formatError } from "./formatError";
import {
  groupInjectedContextNotices,
  singleLine,
} from "./contextNotices";
import { NoticeDetail } from "./NoticeDetail";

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

function formatKb(bytes: number): string {
  const kb = bytes / 1024;
  return kb >= 10
    ? `${Math.round(kb)} KB`
    : `${Math.max(0.1, kb).toFixed(1)} KB`;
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

function formatInactiveLspLabel(idleCount: number, missingCount: number): string {
  const parts: string[] = [];
  if (idleCount > 0) parts.push(`${idleCount} idle`);
  if (missingCount > 0) parts.push(`${missingCount} missing`);
  return `Show ${parts.join(", ")}`;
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
  const [skillFilter, setSkillFilter] = createSignal("");
  const [injectedContextOpen, setInjectedContextOpen] = createSignal(false);
  const [expandedNoticeIds, setExpandedNoticeIds] = createSignal<
    ReadonlySet<string>
  >(new Set());
  const [copiedField, setCopiedField] = createSignal<string | null>(null);
  const cwdValueId = `si-cwd-${createUniqueId()}`;
  const sessionKeyValueId = `si-session-key-${createUniqueId()}`;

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

  const [toolsPayload, setToolsPayload] = createDiagnostic<{
    json: string;
    bytes: number;
  }>();
  const [toolsLoading, setToolsLoading] = createSignal(false);
  const [toolsErr, setToolsErr] = createSignal<string | null>(null);
  const [toolsCopied, setToolsCopied] = createSignal(false);

  let lspFetchSeq = 0;
  let toolsFetchSeq = 0;
  let toolsCopySeq = 0;
  let copyTimer: number | undefined;
  let toolsCopyTimer: number | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    lspFetchSeq += 1;
    toolsFetchSeq += 1;
    toolsCopySeq += 1;
    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
    if (toolsCopyTimer !== undefined) window.clearTimeout(toolsCopyTimer);
  });

  const mcpServers = createMemo(() => c().mcp_servers ?? []);
  const mcpErrorCount = createMemo(
    () => mcpServers().filter((s) => mcpStatusTone(s) === "err").length,
  );
  const skills = createMemo(() => c().skills ?? []);
  const subagents = createMemo(() => c().subagents ?? []);
  const plugins = createMemo(() => c().plugins ?? []);
  const injectedContextGroups = createMemo(() =>
    isDraft() ? [] : groupInjectedContextNotices(p.view.transcript ?? []),
  );
  const injectedContextMap = createMemo(() => {
    const map = new Map(injectedContextGroups().map((g) => [g.key, g]));
    return map;
  });
  const sameStringArray = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  const injectedContextGroupKeys = createMemo(
    () => injectedContextGroups().map((g) => g.key),
    undefined,
    { equals: sameStringArray },
  );
  const injectedContextCount = createMemo(() =>
    injectedContextGroups().reduce((sum, g) => sum + g.notices.length, 0),
  );
  const setNoticeExpanded = (id: string, open: boolean) => {
    setExpandedNoticeIds((prev) => {
      const has = prev.has(id);
      if (has === open) return prev;
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const modelOptionsEntries = createMemo(() =>
    Object.entries(h().model_options ?? {}),
  );
  const workingDir = createMemo(() => h().cwd || h().project_cwd || "");

  const filteredSkills = createMemo(() => {
    const q = skillFilter().trim().toLowerCase();
    const list = skills();
    if (!q) return list;
    return list.filter(
      (sk) =>
        sk.name.toLowerCase().includes(q) ||
        (sk.description ?? "").toLowerCase().includes(q),
    );
  });

  const filteredSubagents = createMemo(() => {
    const q = skillFilter().trim().toLowerCase();
    const list = subagents();
    if (!q) return list;
    return list.filter(
      (sa) =>
        sa.name.toLowerCase().includes(q) ||
        (sa.description ?? "").toLowerCase().includes(q),
    );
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

  async function refreshLspStatus() {
    if (isDraft()) return;
    const seq = ++lspFetchSeq;
    const snapshot = snapshotKey();
    const sessionKey = key();
    setLspLoading(true);
    setLspErr(null);

    try {
      const res = await p.client.call({
        type: "lsp_status",
        session_key: sessionKey,
      });
      if (disposed || seq !== lspFetchSeq) return;
      setLspData(
        res && typeof res === "object" ? { snapshot, data: res } : undefined,
      );
    } catch (e) {
      if (disposed || seq !== lspFetchSeq) return;
      setLspData(undefined);
      setLspErr(formatError(e, "Failed to load LSP status."));
    } finally {
      if (!disposed && seq === lspFetchSeq) setLspLoading(false);
    }
  }

  async function generateEffectiveTools() {
    if (isDraft() || toolsLoading()) return;
    const seq = ++toolsFetchSeq;
    toolsCopySeq += 1;
    const snapshot = snapshotKey();
    const sessionKey = key();
    setToolsLoading(true);
    setToolsErr(null);
    setToolsCopied(false);

    try {
      const res = await p.client.call({
        type: "get_effective_tools",
        session_key: sessionKey,
      });
      if (disposed || seq !== toolsFetchSeq) return;
      const json = JSON.stringify(res ?? {}, null, 2);
      const bytes = new TextEncoder().encode(json).length;
      setToolsPayload({ snapshot, data: { json, bytes } });
    } catch (e) {
      if (disposed || seq !== toolsFetchSeq) return;
      setToolsPayload(undefined);
      setToolsErr(formatError(e, "Failed to load effective tools."));
    } finally {
      if (!disposed && seq === toolsFetchSeq) setToolsLoading(false);
    }
  }

  async function copyEffectiveTools() {
    const payload = toolsPayload();
    if (!payload) return;
    const seq = ++toolsCopySeq;
    if (toolsCopyTimer !== undefined) {
      window.clearTimeout(toolsCopyTimer);
      toolsCopyTimer = undefined;
    }
    setToolsCopied(false);
    const ok = await copyTextWithNotice(
      payload.json,
      "Could not copy effective tools JSON.",
    );
    if (!ok || disposed || seq !== toolsCopySeq || toolsPayload() !== payload) {
      return;
    }
    setToolsCopied(true);
    if (toolsCopyTimer !== undefined) window.clearTimeout(toolsCopyTimer);
    toolsCopyTimer = window.setTimeout(() => {
      toolsCopyTimer = undefined;
      if (!disposed && seq === toolsCopySeq && toolsPayload() === payload) {
        setToolsCopied(false);
      }
    }, 1500);
  }

  function clearEffectiveTools() {
    toolsFetchSeq += 1;
    toolsCopySeq += 1;
    if (toolsCopyTimer !== undefined) {
      window.clearTimeout(toolsCopyTimer);
      toolsCopyTimer = undefined;
    }
    setToolsPayload(undefined);
    setToolsErr(null);
    setToolsLoading(false);
    setToolsCopied(false);
  }

  async function copySummaryField(
    field: string,
    value: string,
    failureMessage: string,
  ) {
    if (!value) return;
    const ok = await copyTextWithNotice(value, failureMessage);
    if (!ok || disposed) return;
    setCopiedField(field);
    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      if (!disposed && copiedField() === field) setCopiedField(null);
    }, 1500);
  }

  createEffect(() => {
    // Clear on-demand effective tools whenever session/model/facet/catalog changes,
    // without clearing when merely switching tabs away and back.
    snapshotKey();
    clearEffectiveTools();
  });

  createEffect(() => {
    // Refresh LSP status automatically when snapshot identity or pane activation changes.
    snapshotKey();
    if (isDraft() || (p.active && !p.active())) {
      lspFetchSeq += 1;
      setLspErr(null);
      setLspLoading(false);
      return;
    }
    void refreshLspStatus();
  });

  let prevSessionKey = "";
  createEffect(() => {
    const currentKey = key();
    if (currentKey !== prevSessionKey) {
      prevSessionKey = currentKey;
      setSkillFilter("");
      setInjectedContextOpen(false);
      setExpandedNoticeIds(new Set<string>());
    }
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
      const message = formatError(e);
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
      if (!disposed) setVfsErr(formatError(e));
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
      </div>

      <Show when={isDraft()}>
        <div class="si-draft-note muted" data-session-info-draft>
          Start a session by sending a prompt to inspect live runtime
          diagnostics and manage MCP servers.
        </div>
      </Show>

      {/* Concise Session Metadata Summary */}
      <dl class="si-summary-grid" data-si-section="summary">
        <div class="si-summary-row">
          <dt class="muted">Model</dt>
          <dd class="truncate" title={h().active_model || "Project default"}>
            {h().active_model || "Project default"}
            {h().reasoning_effort ? ` (${h().reasoning_effort})` : ""}
          </dd>
        </div>
        <Show when={h().served_model}>
          {(sm) => (
            <div class="si-summary-row">
              <dt class="muted">Served model</dt>
              <dd class="truncate" title={sm()}>
                {sm()}
              </dd>
            </div>
          )}
        </Show>
        <div class="si-summary-row">
          <dt class="muted">Facet · Mode</dt>
          <dd class="truncate">
            {h().active_facet || "Project default"} ·{" "}
            {formatPermissionMode(h().permission_monitor)}
          </dd>
        </div>
        <Show when={workingDir()}>
          {(dir) => (
            <div class="si-summary-row" data-si-summary-row="cwd">
              <dt class="muted">Directory</dt>
              <dd class="si-copy-cell">
                <span
                  id={cwdValueId}
                  class="truncate"
                  data-si-value="cwd"
                  title={dir()}
                >
                  {dir()}
                </span>
                <Show when={h().source_control}>
                  {(sc) => (
                    <span
                      class="si-pill"
                      data-si-source-control
                      title={`Source control: ${sc()}`}
                    >
                      {sc()}
                    </span>
                  )}
                </Show>
                <button
                  type="button"
                  class="si-copy-btn"
                  data-si-copy="cwd"
                  title={
                    copiedField() === "cwd"
                      ? "Copied working directory"
                      : `Copy ${dir()}`
                  }
                  aria-label="Copy working directory"
                  aria-describedby={cwdValueId}
                  onClick={() =>
                    void copySummaryField(
                      "cwd",
                      dir(),
                      "Could not copy working directory.",
                    )
                  }
                >
                  <Show
                    when={copiedField() === "cwd"}
                    fallback={<Copy class="si-copy-icon" aria-hidden="true" />}
                  >
                    <Check class="si-copy-icon is-ok" aria-hidden="true" />
                  </Show>
                </button>
              </dd>
            </div>
          )}
        </Show>
        <div class="si-summary-row" data-si-summary-row="session_key">
          <dt class="muted">Session</dt>
          <dd class="si-copy-cell">
            <span
              id={sessionKeyValueId}
              class="truncate si-mono"
              data-si-value="session_key"
              title={key()}
            >
              {key()}
            </span>
            <button
              type="button"
              class="si-copy-btn"
              data-si-copy="session_key"
              title={
                copiedField() === "session_key"
                  ? "Copied session key"
                  : `Copy ${key()}`
              }
              aria-label="Copy session key"
              aria-describedby={sessionKeyValueId}
              onClick={() =>
                void copySummaryField(
                  "session_key",
                  key(),
                  "Could not copy session key.",
                )
              }
            >
              <Show
                when={copiedField() === "session_key"}
                fallback={<Copy class="si-copy-icon" aria-hidden="true" />}
              >
                <Check class="si-copy-icon is-ok" aria-hidden="true" />
              </Show>
            </button>
          </dd>
        </div>
      </dl>

      {/* MCP Servers (always visible when configured) */}
      <Show when={mcpServers().length > 0}>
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
          <For each={mcpServers()}>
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
                        {s.enabled ? s.state : "disabled"}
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
                    <div role="status">
                      {!feedback()?.error && feedback()?.message}
                    </div>
                    <Show when={feedback()?.error}>
                      <div role="alert" class="error">
                        {feedback()?.message}
                      </div>
                    </Show>
                    <Show when={feedback()?.response}>
                      {(response) => (
                        <details open={!!response().authorization_url}>
                          <summary>Response details</summary>
                          <pre class="si-code">
                            {JSON.stringify(response(), null, 2)}
                          </pre>
                        </details>
                      )}
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </section>
      </Show>

      {/* Skills & Subagents (collapsed by default) */}
      <details class="si-section si-collapsible" data-si-section="skills">
        <summary class="si-section-head si-collapsible-summary">
          <ChevronRight class="si-chevron" aria-hidden="true" />
          <Sparkles class="si-section-icon" aria-hidden="true" />
          <span class="si-section-title fill">Skills &amp; Subagents</span>
          <span
            class="si-count"
            data-si-skills-count
            title={`${skills().length} skills, ${subagents().length} subagents`}
          >
            {subagents().length > 0
              ? `${skills().length} · ${subagents().length}`
              : String(skills().length)}
          </span>
        </summary>
        <div class="si-collapsible-body">
          <Show when={skills().length + subagents().length > 0}>
            <input
              type="text"
              class="si-filter-input"
              aria-label="Filter skills and subagents"
              placeholder="Filter skills & subagents…"
              value={skillFilter()}
              onInput={(e) => setSkillFilter(e.currentTarget.value)}
            />
          </Show>
          <Show
            when={skills().length + subagents().length > 0}
            fallback={
              <div class="muted si-empty">No skills or subagents loaded.</div>
            }
          >
            <Show
              when={filteredSkills().length + filteredSubagents().length > 0}
              fallback={
                <div class="muted si-empty">
                  No matching skills or subagents.
                </div>
              }
            >
              <Show when={filteredSkills().length > 0}>
                <div class="si-subhead muted">
                  Skills ({filteredSkills().length})
                </div>
                <For each={filteredSkills()}>
                  {(sk) => (
                    <div class="si-list-row" data-si-skill={sk.name}>
                      <div class="si-list-name">{sk.name}</div>
                      <Show when={sk.description}>
                        <div class="si-list-desc muted">{sk.description}</div>
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
              <Show when={filteredSubagents().length > 0}>
                <div class="si-subhead muted">
                  Subagents ({filteredSubagents().length})
                </div>
                <For each={filteredSubagents()}>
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
            </Show>
          </Show>
        </div>
      </details>

      {/* Language Servers (LSP) (collapsed by default) */}
      <details
        class="si-section si-collapsible"
        data-si-section="lsp"
        onToggle={(e) => {
          if (e.target === e.currentTarget && e.currentTarget.open && !isDraft()) {
            void refreshLspStatus();
          }
        }}
      >
        <summary class="si-section-head si-collapsible-summary">
          <ChevronRight class="si-chevron" aria-hidden="true" />
          <Cpu class="si-section-icon" aria-hidden="true" />
          <span class="si-section-title fill">Language Servers (LSP)</span>
          <Show when={lspErr()}>
            <span class="si-badge is-err" data-si-lsp-error-badge>
              <AlertTriangle aria-hidden="true" />
              Error
            </span>
          </Show>
          <Show when={lspSummary()}>
            {(s) => (
              <span
                class="si-count"
                classList={{ "is-err": s().failures.length > 0 }}
                data-si-lsp-count
              >
                {s().failures.length > 0
                  ? `${s().active.length} active · ${s().failures.length} failed`
                  : `${s().active.length} active`}
              </span>
            )}
          </Show>
        </summary>
        <div class="si-collapsible-body">
          <Show when={lspErr()}>
            {(m) => (
              <div class="si-inline-error row" data-si-lsp-error>
                <span class="error fill">{m()}</span>
                <button
                  type="button"
                  data-si-lsp-retry
                  disabled={isDraft() || lspLoading()}
                  onClick={() => void refreshLspStatus()}
                >
                  Retry
                </button>
              </div>
            )}
          </Show>
          <Show
            when={!isDraft()}
            fallback={
              <div class="muted si-empty">Available once session starts.</div>
            }
          >
            <Show
              when={lspSummary()}
              fallback={
                <Show when={!lspErr()}>
                  <div class="muted si-empty">
                    {lspLoading()
                      ? "Checking language servers…"
                      : "No LSP data yet."}
                  </div>
                </Show>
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
                      <div class="muted si-empty">
                        No language servers reported.
                      </div>
                    }
                  >
                    <Show when={s().active.length > 0}>
                      <div class="si-subhead muted">Active</div>
                      <For each={s().active}>
                        {(entry) => {
                          const info = summarizeUnknownEntry(entry);
                          return (
                            <div class="si-kv-row" data-si-lsp-active={info.name}>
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
                            <div class="si-kv-row" data-si-lsp-failure={info.name}>
                              <span class="si-list-name error">
                                {info.name}
                              </span>
                              <Show when={info.detail}>
                                <span class="muted">{info.detail}</span>
                              </Show>
                            </div>
                          );
                        }}
                      </For>
                    </Show>
                    <Show
                      when={
                        s().active.length === 0 &&
                        s().failures.length === 0 &&
                        (s().installed.length > 0 || s().missing.length > 0)
                      }
                    >
                      <div class="muted si-empty">
                        No active language servers.
                      </div>
                    </Show>
                    <Show
                      when={s().installed.length > 0 || s().missing.length > 0}
                    >
                      <details
                        class="si-nested-details"
                        data-si-lsp-inactive
                      >
                        <summary class="si-nested-summary muted">
                          {formatInactiveLspLabel(
                            s().installed.length,
                            s().missing.length,
                          )}
                        </summary>
                        <div class="si-nested-body">
                          <Show when={s().installed.length > 0}>
                            <div class="si-subhead muted">Installed (idle)</div>
                            <For each={s().installed}>
                              {(entry) => {
                                const info = summarizeUnknownEntry(entry);
                                return (
                                  <div class="si-kv-row">
                                    <span class="si-list-name">
                                      {info.name}
                                    </span>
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
                                    <span class="si-list-name">
                                      {info.name}
                                    </span>
                                    <Show when={info.detail}>
                                      <span class="muted">{info.detail}</span>
                                    </Show>
                                  </div>
                                );
                              }}
                            </For>
                          </Show>
                        </div>
                      </details>
                    </Show>
                  </Show>
                  <div class="si-lsp-actions row">
                    <button
                      type="button"
                      class="si-subtle-btn"
                      data-si-lsp-refresh
                      disabled={isDraft() || lspLoading()}
                      onClick={() => void refreshLspStatus()}
                    >
                      <RefreshCw class="si-inline-icon" aria-hidden="true" />
                      <span>{lspLoading() ? "Refreshing…" : "Refresh"}</span>
                    </button>
                  </div>
                </div>
              )}
            </Show>
          </Show>
        </div>
      </details>

      {/* Plugins (collapsed by default; omitted when 0 loaded) */}
      <Show when={plugins().length > 0}>
        <details class="si-section si-collapsible" data-si-section="plugins">
          <summary class="si-section-head si-collapsible-summary">
            <ChevronRight class="si-chevron" aria-hidden="true" />
            <Puzzle class="si-section-icon" aria-hidden="true" />
            <span class="si-section-title fill">Plugins</span>
            <span class="si-count">{plugins().length}</span>
          </summary>
          <div class="si-collapsible-body">
            <For each={plugins()}>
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
          </div>
        </details>
      </Show>

      {/* Injected context (collapsed by default; omitted when empty or draft) */}
      <Show when={!isDraft() && injectedContextCount() > 0}>
        <details
          class="si-section si-collapsible"
          data-si-section="injected-context"
          open={injectedContextOpen()}
          onToggle={(e) => {
            if (e.target === e.currentTarget) {
              setInjectedContextOpen(e.currentTarget.open);
            }
          }}
        >
          <summary class="si-section-head si-collapsible-summary">
            <ChevronRight class="si-chevron" aria-hidden="true" />
            <Layers class="si-section-icon" aria-hidden="true" />
            <span class="si-section-title fill">Injected context</span>
            <span class="si-count" data-si-injected-context-count>
              {injectedContextCount()}
            </span>
          </summary>
          <div class="si-collapsible-body">
            <For each={injectedContextGroupKeys()}>
              {(groupKey) => {
                const group = () => injectedContextMap().get(groupKey);
                const noticeIds = createMemo(
                  () => group()?.notices.map((n) => n.id) ?? [],
                  undefined,
                  { equals: sameStringArray },
                );
                return (
                  <Show when={group()}>
                    {(g) => (
                      <div
                        class="si-context-group"
                        data-si-context-group={groupKey}
                      >
                        <Show when={g().label}>
                          {(label) => (
                            <div
                              class="si-subhead muted truncate"
                              title={label()}
                            >
                              {label()}
                            </div>
                          )}
                        </Show>
                        <For each={noticeIds()}>
                          {(noticeId) => {
                            const notice = () =>
                              g().notices.find((n) => n.id === noticeId);
                            return (
                              <Show when={notice()}>
                                {(n) => (
                                  <details
                                    class="si-nested-details si-context-item"
                                    data-si-context-notice={noticeId}
                                    open={expandedNoticeIds().has(noticeId)}
                                    onToggle={(e) => {
                                      if (e.target === e.currentTarget) {
                                        setNoticeExpanded(
                                          noticeId,
                                          e.currentTarget.open,
                                        );
                                      }
                                    }}
                                  >
                                    <summary
                                      class="si-context-summary"
                                      title={n().label}
                                    >
                                      <ChevronRight
                                        class="si-chevron si-context-chevron"
                                        aria-hidden="true"
                                      />
                                      <span class="truncate">
                                        {singleLine(n().label)}
                                      </span>
                                    </summary>
                                    <div class="si-context-body">
                                      <NoticeDetail
                                        detail={n().detail}
                                        label={n().label}
                                        preClass="si-code"
                                      />
                                    </div>
                                  </details>
                                )}
                              </Show>
                            );
                          }}
                        </For>
                      </div>
                    )}
                  </Show>
                );
              }}
            </For>
          </div>
        </details>
      </Show>

      {/* Advanced / Runtime Controls & Diagnostics */}
      <details
        class="si-section si-collapsible si-advanced"
        data-session-advanced
      >
        <summary class="si-section-head si-collapsible-summary si-advanced-summary">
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

          <Show when={modelOptionsEntries().length > 0}>
            <div class="si-subhead muted">Model options</div>
            <pre class="si-code muted">
              {JSON.stringify(h().model_options, null, 2)}
            </pre>
          </Show>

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

          <div class="si-subhead muted">VFS inspector</div>
          <div class="row si-vfs-row" data-si-vfs>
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

          <div class="si-subhead muted">Effective tools diagnostic</div>
          <div class="si-tools-diag" data-si-effective-tools>
            <Show
              when={toolsPayload()}
              fallback={
                <div class="row">
                  <button
                    type="button"
                    data-si-generate-tools
                    disabled={off() || toolsLoading()}
                    onClick={() => void generateEffectiveTools()}
                  >
                    {toolsLoading() ? "Generating…" : "Generate JSON"}
                  </button>
                </div>
              }
            >
              {(payload) => (
                <div class="row">
                  <button
                    type="button"
                    data-si-copy-tools
                    onClick={() => void copyEffectiveTools()}
                  >
                    {toolsCopied()
                      ? "Copied"
                      : `Copy JSON (${formatKb(payload().bytes)})`}
                  </button>
                  <button
                    type="button"
                    data-si-clear-tools
                    onClick={() => clearEffectiveTools()}
                  >
                    Clear
                  </button>
                </div>
              )}
            </Show>
            <Show when={toolsErr()}>
              {(m) => <div class="error">{m()}</div>}
            </Show>
          </div>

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
