import { Show, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { ArtifactSandboxTicket } from "./bridge-contract";
import {
  buildChordActionMap,
  executeCommand,
  type Action,
  type CommandContext,
} from "./keys";
import { hasOpenModal } from "./Modal";
import { readSandboxTheme, themeRootOf } from "./themeVars";
import { openExternalUrl } from "./transport";
import { fileUriCandidate } from "./links";
import { dispatchSandboxReference } from "./sandboxReference";

const heights = new Map<string, number>();
const MAX_EMBED_HEIGHT = 2400;

// Hardcoded allowlist of safe read/navigation actions that a focused sandbox
// frame may request. Never dispatch synthetic KeyboardEvents through the
// rebindable global command registry.
export const SANDBOX_ACTION_TO_COMMAND: ReadonlyMap<string, Action> = new Map([
  ["commandPalette", "search"],
  ["projectPicker", "projectPicker"],
  ["focusComposer", "composer"],
  ["toggleOverview", "overview"],
  ["toggleSidebar", "toggleSidebar"],
  ["toggleDrawer", "toggleDrawer"],
  ["openFiles", "openFiles"],
  ["openReview", "openReview"],
  ["nextPane", "nextPane"],
  ["prevPane", "prevPane"],
  ["back", "back"],
  ["forward", "forward"],
  ["prevSession", "prevSession"],
  ["nextSession", "nextSession"],
  ["openAppearance", "openAppearance"],
  ["shortcuts", "shortcuts"],
  ["zoomIn", "zoomIn"],
  ["zoomOut", "zoomOut"],
  ["zoomReset", "zoomReset"],
]);

export function buildSandboxKeymap(): Record<string, string> {
  return buildChordActionMap(SANDBOX_ACTION_TO_COMMAND);
}

function dispatchSandboxAction(
  action: unknown,
  frame: HTMLIFrameElement,
  sessionKey: string,
): void {
  if (typeof action !== "string") return;
  if (document.activeElement !== frame) return;
  if (hasOpenModal()) return;

  const ctx: CommandContext = {
    hasSession: Boolean(sessionKey),
    inEditable: false,
    modalOpen: false,
  };

  if (action === "escape") {
    frame.blur();
    if (document.body.classList.contains("pointing")) {
      executeCommand("annotate", ctx);
      return;
    }
    const closeFloatingBtn = document.querySelector<HTMLButtonElement>(
      "[data-floating-composer-close]",
    );
    if (closeFloatingBtn) {
      closeFloatingBtn.click();
      return;
    }
    if (document.querySelector('[data-workbench-layout="full"]')) {
      executeCommand("zoom", ctx);
    }
    return;
  }

  const commandId = SANDBOX_ACTION_TO_COMMAND.get(action);
  if (!commandId) return;
  frame.blur();
  executeCommand(commandId, ctx);
}

function externalLink(href: unknown) {
  if (!navigator.userActivation?.isActive || typeof href !== "string" || !URL.canParse(href)) return;
  const url = new URL(href);
  const host = url.hostname.replace(/\.+$/, "");
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    /(^|\.)localhost$|^(127\.|0\.)|^\[(::1?|::ffff:(7f..|0):[a-f0-9]+)\]$/i.test(
      host,
    )
  )
    return;
  openExternalUrl(url.href);
}

function download(blob: unknown, name: unknown) {
  if (
    !navigator.userActivation?.isActive ||
    !(blob instanceof Blob) ||
    blob.size > 16 * 1024 * 1024 ||
    typeof name !== "string"
  )
    return;
  const a = document.createElement("a");
  a.download = name.split(/[\\/]/).pop() || "download";
  a.href = URL.createObjectURL(
    new Blob([blob], { type: "application/octet-stream" }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

export function SandboxFrame(p: {
  sessionKey: string;
  path: string;
  title: string;
  inline?: boolean;
  refresh?: number;
  openTicket: () => Promise<ArtifactSandboxTicket>;
  revokeTicket?: (sandboxUrl: string) => void;
  onOpenFile?: (candidate: string) => void;
  scrollTop?: number;
  onScroll?: (top: number, follow: boolean) => void;
}) {
  const [retry, setRetry] = createSignal(0);
  const [ticket, setTicket] = createSignal<ArtifactSandboxTicket>();
  const [error, setError] = createSignal("");
  const [warning, setWarning] = createSignal("");
  const [height, setHeight] = createSignal(120);
  const size = () => Math.min(MAX_EMBED_HEIGHT, Math.max(32, height()));

  createEffect(() => {
    const key = p.sessionKey + "\0" + p.path;
    p.refresh;
    retry();
    let disposed = false;
    let activeUrl: string | undefined;
    onCleanup(() => {
      disposed = true;
      if (activeUrl) {
        p.revokeTicket?.(activeUrl);
        activeUrl = undefined;
      }
    });
    setHeight(heights.get(key) ?? 120);
    setError("");
    setWarning("");
    setTicket(undefined);
    void untrack(p.openTicket)
      .then((t) => {
        if (disposed) {
          p.revokeTicket?.(t.sandbox_url);
          return;
        }
        const u = new URL(t.sandbox_url);
        if (
          !t.frame_nonce ||
          u.origin === location.origin ||
          !(
            (location.protocol === "https:" &&
              u.protocol === "https:" &&
              u.pathname.startsWith("/sandbox/") &&
              !u.username && !u.password) ||
            (u.protocol === "http:" && u.hostname === "127.0.0.1") ||
            (u.protocol === "pt-sandbox:" && u.hostname === "localhost")
          )
        )
          throw Error("Unisolated artifact refused");
        activeUrl = t.sandbox_url;
        setTicket(t);
      })
      .catch((err) => {
        if (!disposed) setError(String(err));
      });
  });

  function mount(t: ArtifactSandboxTicket) {
    let frame!: HTMLIFrameElement;
    let port: MessagePort | undefined;
    let loads = 0;
    let leaving = false;
    const timeout = setTimeout(
      () => setError("Sandbox did not respond"),
      15000,
    );
    const send = (kind: string, data = {}) =>
      port?.postMessage({ kind, frame_nonce: t.frame_nonce, ...data });
    const theme = () => send("pt_theme_sync", readSandboxTheme(frame));
    const syncKeymap = (keymap = buildSandboxKeymap()) =>
      send("pt_keymap_sync", { keymap });
    const point = () =>
      send("pt_point_mode", {
        enabled: document.body.classList.contains("pointing"),
      });
    const observer = new MutationObserver(theme);
    const key = p.sessionKey + "\0" + p.path;
    const cap = () =>
      send("pt_sandbox_cap", { capped: height() > MAX_EMBED_HEIGHT });
    if (p.inline) createEffect(cap);
    createEffect(() => {
      syncKeymap(buildSandboxKeymap());
    });
    const handlePortMessage = (e: MessageEvent) => {
      const d = e.data;
      if (leaving || d?.frame_nonce !== t.frame_nonce) return;
      switch (d.kind) {
        case "pt_sandbox_leaving":
          leaving = true;
          if (port) {
            port.onmessage = null;
            port.close();
            port = undefined;
          }
          break;
        case "pt_sandbox_resize":
          if (p.inline && Number.isFinite(d.height) && d.height >= 0) {
            setHeight(Math.ceil(d.height));
            heights.set(key, height());
            if (heights.size > 256)
              heights.delete(heights.keys().next().value!);
          }
          break;
        case "pt_sandbox_scroll":
          if (Number.isFinite(d.top)) p.onScroll?.(d.top, !!d.follow);
          break;
        case "pt_sandbox_error":
          if (typeof d.message === "string")
            setWarning(d.message.slice(0, 1000));
          break;
        case "pt_sandbox_open_file": {
          if (!navigator.userActivation?.isActive) return;
          const candidate = fileUriCandidate(d.href);
          if (candidate) p.onOpenFile?.(candidate);
          break;
        }
        case "pt_sandbox_open_url":
          externalLink(d.href);
          break;
        case "pt_sandbox_download":
          download(d.blob, d.name);
          break;
        case "pt_sandbox_reference":
          dispatchSandboxReference(frame, p.sessionKey, d);
          break;
        case "pt_sandbox_point":
        case "pt_sandbox_selection":
          window.dispatchEvent(
            new CustomEvent("pt-frame-reference", {
              detail: { frame, sessionKey: p.sessionKey, data: d },
            }),
          );
          break;
        case "pt_sandbox_action":
          dispatchSandboxAction(d.action, frame, p.sessionKey);
          break;
      }
    };
    const message = (e: MessageEvent) => {
      const d = e.data;
      if (
        leaving ||
        port ||
        !frame.contentWindow ||
        e.source !== frame.contentWindow ||
        d?.frame_nonce !== t.frame_nonce ||
        d?.kind !== "pt_sandbox_ready" ||
        !e.ports[0]
      )
        return;
      port = e.ports[0];
      port.onmessage = handlePortMessage;
      window.removeEventListener("message", message);
      clearTimeout(timeout);
      observer.observe(themeRootOf(frame), {
        attributes: true,
        attributeFilter: ["style", "data-variant", "data-theme", "class"],
      });
      theme();
      syncKeymap();
      point();
      if (p.inline) cap();
      if (p.scrollTop) send("pt_restore_scroll", { top: p.scrollTop });
    };
    window.addEventListener("message", message);
    window.addEventListener("pt-frame-mode", point);
    onCleanup(() => {
      clearTimeout(timeout);
      observer.disconnect();
      if (port) {
        port.onmessage = null;
        port.close();
        port = undefined;
      }
      window.removeEventListener("message", message);
      window.removeEventListener("pt-frame-mode", point);
    });
    return (
      <iframe
        ref={frame}
        title={p.title}
        sandbox="allow-scripts allow-forms"
        referrerpolicy="no-referrer"
        class={p.inline ? "agent-embed-frame" : "fill"}
        data-artifact-frame={p.inline ? undefined : ""}
        data-agent-embed-frame={p.inline ? "" : undefined}
        data-embed-height={p.inline ? size() : undefined}
        style={p.inline ? { height: size() + "px" } : undefined}
        onLoad={() => {
          if (++loads > 1) {
            leaving = true;
            if (port) {
              port.onmessage = null;
              port.close();
              port = undefined;
            }
            setError("navigation_blocked");
          }
        }}
        src={t.sandbox_url}
      />
    );
  }

  return (
    <Show
      when={!error()}
      fallback={
        <div class="agent-embed-error" data-agent-embed-error role="alert">
          <div class="agent-embed-error-copy">
            <strong>
              {p.inline
                ? "Couldn't load embedded widget"
                : "Couldn't load artifact"}
            </strong>
            <div class="agent-embed-error-detail">{error()}</div>
          </div>
          <button
            class="agent-embed-retry"
            data-embed-retry
            onClick={() => setRetry((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      }
    >
      <Show when={warning()}>
        <div class="error fs-notice" role="status">
          {warning()}
        </div>
      </Show>
      <Show
        when={ticket()}
        keyed
        fallback={
          <div
            class="agent-embed-loading"
            data-agent-embed-loading
            style={{ height: size() + "px" }}
          >
            Loading…
          </div>
        }
      >
        {mount}
      </Show>
    </Show>
  );
}
