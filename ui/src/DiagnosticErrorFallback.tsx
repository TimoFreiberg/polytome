import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Check, ChevronRight, CircleAlert, Copy } from "lucide-solid";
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
  const diagnosticsJson = createMemo(() =>
    JSON.stringify(buildDiagnostics(p.error, p.context), null, 2),
  );

  async function copyDiagnostics() {
    const ok = await writeClipboard(diagnosticsJson());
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
        <div class="diagnostic-error-head">
          <span class="diagnostic-error-icon" aria-hidden="true">
            <CircleAlert />
          </span>
          <h2>Something went wrong</h2>
        </div>
        <p class="diagnostic-error-message">{message()}</p>
        <details class="diagnostic-error-details" data-error-details>
          <summary>
            <ChevronRight class="diagnostic-error-chevron" aria-hidden="true" />
            <span>Diagnostic details</span>
          </summary>
          <pre class="diagnostic-error-json" data-error-json>
            {diagnosticsJson()}
          </pre>
        </details>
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
            <Show
              when={copied()}
              fallback={
                <>
                  <Copy />
                  <span>Copy diagnostics</span>
                </>
              }
            >
              <Check />
              <span>Copied</span>
            </Show>
          </button>
        </div>
      </div>
    </div>
  );
}
