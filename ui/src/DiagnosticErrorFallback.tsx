import { createSignal, onCleanup } from "solid-js";
import { writeClipboard } from "./model";
import { RpcCallError } from "./transport";

export interface DiagnosticErrorContext {
  scope: "app" | "pane";
  sessionKey?: string;
  hostStates?: Array<{ host_id: string; connection_state: string }>;
}

const ALLOWED_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "DOMException",
  "AbortError",
  "RpcCallError",
]);

const KNOWN_RPC_ERROR_CODES = new Set([
  "bridge_disconnected",
  "credential_error",
  "daemon_unavailable",
  "decode_error",
  "diff_too_large",
  "file_conflict",
  "file_too_large",
  "internal_error",
  "invalid_argument",
  "invalid_host",
  "invalid_path",
  "invalid_request",
  "invalid_url",
  "io_error",
  "json_error",
  "membership_persistence_failed",
  "not_a_directory",
  "not_a_file",
  "not_found",
  "path_outside_root",
  "permission_denied",
  "picker_failed",
  "resync_required",
  "search_failed",
  "serialization_error",
  "session_archived",
  "session_not_found",
  "session_not_live",
  "spawn_failed",
  "ssh_error",
  "store_error",
  "terminal_closed",
  "theme_load_failed",
  "timeout",
  "transport_error",
  "unauthorized",
  "unknown_host",
  "unknown_session",
  "unsupported_remote",
  "watcher_error",
]);

function sanitizeErrorName(err: unknown): string {
  if (err instanceof RpcCallError) return "RpcCallError";
  const rawName = err instanceof Error ? err.name : "";
  return ALLOWED_ERROR_NAMES.has(rawName) ? rawName : "Error";
}

function buildDiagnostics(err: unknown, context: DiagnosticErrorContext) {
  const rawCode = err instanceof RpcCallError ? err.code : "";
  const errorCode = KNOWN_RPC_ERROR_CODES.has(rawCode) ? rawCode : undefined;
  return {
    scope: context.scope,
    error_name: sanitizeErrorName(err),
    ...(errorCode ? { error_code: errorCode } : {}),
    session_key: context.sessionKey ?? null,
    host_connection_states: context.hostStates ?? [],
    visibility_state:
      typeof document !== "undefined" ? document.visibilityState : "unknown",
    timestamp: new Date().toISOString(),
  };
}

export function DiagnosticErrorFallback(p: {
  error: unknown;
  reset: () => void;
  context: DiagnosticErrorContext;
}) {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: number | undefined;
  onCleanup(() => clearTimeout(copyTimer));

  const message = () =>
    p.error instanceof Error ? p.error.message || p.error.name : String(p.error);

  async function copyDiagnostics() {
    const payload = buildDiagnostics(p.error, p.context);
    const ok = await writeClipboard(JSON.stringify(payload, null, 2));
    if (ok) {
      setCopied(true);
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div
      class="diagnostic-error"
      classList={{ "diagnostic-error-app": p.context.scope === "app" }}
      role="alert"
      data-error-boundary={p.context.scope}
    >
      <div class="diagnostic-error-card">
        <h2>Something went wrong</h2>
        <p class="diagnostic-error-message">{message()}</p>
        <div class="diagnostic-error-actions">
          <button
            type="button"
            class="primary"
            data-error-retry
            onClick={() => p.reset()}
          >
            Try again
          </button>
          <button
            type="button"
            data-error-reload
            onClick={() => window.location.reload()}
          >
            Reload window
          </button>
          <button
            type="button"
            data-error-copy
            onClick={() => void copyDiagnostics()}
          >
            {copied() ? "Copied" : "Copy diagnostics"}
          </button>
        </div>
      </div>
    </div>
  );
}
