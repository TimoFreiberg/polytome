import { createSignal } from "solid-js";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  BridgeEvent,
  BridgeRequest,
  RpcEnvelopeResult,
  RpcError,
  StreamFrame,
} from "./bridge-contract";
import type { BridgeResponseFor } from "./responses";
export type Rpc = <R extends BridgeRequest>(
  req: R,
) => Promise<BridgeResponseFor<R>>;
export type BridgeConnection = Rpc & {
  dispose: () => void;
};
export interface StreamSubscription {
  unsubscribe: () => void;
  ready?: Promise<void>;
}
type StreamConnector = (
  stream: string,
  onFrame: (frame: StreamFrame) => void,
) => StreamSubscription;
export type BridgeConnectionState =
  "connected" | "reconnecting" | "disconnected";
export interface ConnectOptions {
  onConnectionState?: (state: BridgeConnectionState) => void;
  onReconnected?: () => void;
  onDisposed?: () => void;
}
export interface ConnectionSnapshot {
  status: BridgeConnectionState;
  /** Epoch milliseconds of the last successful handshake or received frame. */
  lastUpdatedAt: number | null;
}
const [connectionState, setConnectionState] = createSignal<ConnectionSnapshot>({
  status: "disconnected",
  lastUpdatedAt: null,
});
export { connectionState };
let activeRetry: (() => void) | null = null;
export function retryReconnect() {
  activeRetry?.();
}

let activeStreamConnector: StreamConnector | null = null;
let activeReconnectNow: (() => void) | null = null;
let activeDispose: (() => void) | null = null;
export function reconnectBridgeNow() {
  activeReconnectNow?.();
}
export function disposeBridge() {
  activeDispose?.();
}
export function decodeStreamBytes(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
export function isDesktopHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
export function isMacDesktopOverlay(): boolean {
  return (
    isDesktopHost() &&
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.platform || navigator.userAgent)
  );
}
export function subscribeStream(
  stream: string,
  onFrame: (frame: StreamFrame) => void,
): StreamSubscription {
  if (activeStreamConnector) {
    return activeStreamConnector(stream, onFrame);
  }
  if (isDesktopHost()) {
    return subscribeTauriStream(stream, onFrame);
  }
  throw new Error("Bridge stream transport not connected");
}
function subscribeTauriStream(
  stream: string,
  onFrame: (frame: StreamFrame) => void,
  onCleanup?: () => void,
): StreamSubscription {
  let closed = false;
  let subId: number | null = null;
  const finish = () => {
    if (onCleanup) {
      const cb = onCleanup;
      onCleanup = undefined;
      cb();
    }
  };
  const channel = new Channel<StreamFrame>();
  channel.onmessage = (frame) => {
    if (closed) return;
    if (frame.kind === "closed") {
      closed = true;
      finish();
    }
    onFrame(frame);
  };
  const ready = invoke<number>("pt_stream_subscribe", {
    stream,
    onFrame: channel,
  })
    .then((id) => {
      if (closed) {
        void invoke("pt_stream_unsubscribe", { subscriptionId: id }).catch(
          () => {},
        );
      } else {
        subId = id;
      }
    })
    .catch((err) => {
      if (closed) return;
      closed = true;
      finish();
      throw err;
    });
  ready.catch(() => {});
  return {
    ready,
    unsubscribe() {
      if (closed) return;
      closed = true;
      finish();
      if (subId !== null) {
        const id = subId;
        subId = null;
        void invoke("pt_stream_unsubscribe", { subscriptionId: id }).catch(
          () => {},
        );
      }
    },
  };
}
let externalOpener: ((url: string) => Promise<void>) | null = null;
export function setExternalOpener(fn: ((url: string) => Promise<void>) | null) {
  externalOpener = fn;
}
export function openExternalUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("pt-external-url", { detail: { url } }),
    );
  }
  if (externalOpener) {
    void externalOpener(url).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
const TRANSPORT_DISCONNECT_TAG = Symbol("pt.transportDisconnect");
const CONNECT_DEADLINE_MS = 10_000;

function isStandalonePongFrame(frame: unknown): frame is { pong: number } {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
    return false;
  }
  const keys = Object.keys(frame);
  if (keys.length !== 1 || keys[0] !== "pong") {
    return false;
  }
  const pong = (frame as Record<string, unknown>).pong;
  return typeof pong === "number" && Number.isSafeInteger(pong) && pong >= 0;
}

function makeTransportDisconnectError(message: string): Error {
  const err = new Error(message);
  (err as Error & { [TRANSPORT_DISCONNECT_TAG]?: boolean })[
    TRANSPORT_DISCONNECT_TAG
  ] = true;
  return err;
}

export class RpcCallError extends Error {
  readonly code: string;
  readonly rpcMessage: string;
  readonly httpStatus?: number;
  readonly retryable: boolean;
  readonly raw?: unknown;
  readonly rpcError: RpcError;

  constructor(error: RpcError);
  constructor(
    code: string,
    message: string,
    raw?: unknown,
    opts?: { httpStatus?: number; retryable?: boolean },
  );
  constructor(
    codeOrError: string | RpcError,
    message?: string,
    raw?: unknown,
    opts?: { httpStatus?: number; retryable?: boolean },
  ) {
    const rpcError: RpcError =
      typeof codeOrError === "string"
        ? {
            code: codeOrError,
            message: message ?? "",
            ...(opts?.httpStatus !== undefined
              ? { http_status: opts.httpStatus }
              : {}),
            ...(opts?.retryable !== undefined
              ? { retryable: opts.retryable }
              : {}),
            ...(raw !== undefined ? { raw } : {}),
          }
        : { ...codeOrError };
    super(rpcError.code + " · " + rpcError.message);
    this.name = "RpcCallError";
    this.code = rpcError.code;
    this.rpcMessage = rpcError.message;
    this.httpStatus = rpcError.http_status;
    this.retryable = Boolean(rpcError.retryable);
    this.raw = rpcError.raw;
    this.rpcError = rpcError;
  }
}

export function isRpcError(err: unknown): err is RpcCallError {
  return err instanceof RpcCallError;
}

export function isQuitCancelledError(err: unknown): boolean {
  if (isRpcError(err)) {
    return err.code === "quit_cancelled";
  }
  const detail = err instanceof Error ? err.message : String(err ?? "");
  return (
    detail.includes("quit_cancelled") ||
    detail.includes("Quit request was cancelled")
  );
}

export function isTransportDisconnectError(err: unknown): boolean {
  if (isRpcError(err)) {
    return err.code === "bridge_disconnected" || err.code === "transport_error";
  }
  if (
    err instanceof Error &&
    (err as Error & { [TRANSPORT_DISCONNECT_TAG]?: boolean })[
      TRANSPORT_DISCONNECT_TAG
    ] === true
  ) {
    return true;
  }
  const detail = err instanceof Error ? err.message : String(err ?? "");
  return (
    detail.includes("Bridge disconnected") ||
    detail.includes("Bridge connection disposed")
  );
}

export function isRetryableRpcError(err: unknown): boolean {
  return isRpcError(err) && err.retryable;
}

export function isConflictRpcError(err: unknown): boolean {
  if (isRpcError(err)) {
    return err.code === "file_conflict" || err.httpStatus === 409;
  }
  const detail = err instanceof Error ? err.message : String(err ?? "");
  return detail.includes("file_conflict");
}

function unwrap<T>(result: RpcEnvelopeResult<T>) {
  if (!result.ok) throw new RpcCallError(result.error);
  return result.data;
}
export async function connect(
  receive: (e: BridgeEvent) => void,
  failure: (s: string) => void,
  options?: ConnectOptions,
): Promise<BridgeConnection> {
  activeDispose?.();
  setConnectionState({ status: "disconnected", lastUpdatedAt: null });
  if (isDesktopHost()) {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const tauriSubscriptions = new Set<StreamSubscription>();
    const streamConnector: StreamConnector = (stream, onFrame) => {
      if (disposed) {
        const ready = Promise.reject(
          makeTransportDisconnectError("Bridge connection disposed"),
        );
        ready.catch(() => {});
        return { ready, unsubscribe() {} };
      }
      let sub: StreamSubscription | null = null;
      sub = subscribeTauriStream(stream, onFrame, () => {
        if (sub) tauriSubscriptions.delete(sub);
      });
      tauriSubscriptions.add(sub);
      return sub;
    };
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      setConnectionState({ status: "disconnected", lastUpdatedAt: null });
      const stopListening = unlisten;
      unlisten = null;
      stopListening?.();
      for (const sub of Array.from(tauriSubscriptions)) {
        try {
          sub.unsubscribe();
        } catch {
          // Ignore unsubscribe errors during disposal.
        }
      }
      tauriSubscriptions.clear();
      if (activeStreamConnector === streamConnector) {
        activeStreamConnector = null;
      }
      if (activeDispose === dispose) {
        activeDispose = null;
      }
      try {
        options?.onDisposed?.();
      } catch {
        // Isolate disposal listener errors.
      }
    };
    activeStreamConnector = streamConnector;
    activeReconnectNow = null;
    activeDispose = dispose;
    setConnectionState({ status: "connected", lastUpdatedAt: Date.now() });
    options?.onConnectionState?.("connected");
    const stopListening = await listen<BridgeEvent>("pt_event", (event) =>
      receive(event.payload),
    );
    if (disposed) {
      stopListening();
      throw Error("Bridge connection disposed");
    }
    unlisten = stopListening;
    const rpc = (async <T>(req: BridgeRequest) =>
      unwrap(
        await invoke<RpcEnvelopeResult<T>>("pt_rpc", { req }),
      )) as BridgeConnection;
    rpc.dispose = dispose;
    return rpc;
  }
  const url = new URL(location.href);
  const secure = url.protocol === "https:";
  if (
    !secure &&
    (url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
    throw Error("Remote bridges require HTTPS");
  const endpoint = new URL("/api/bridge", url);
  endpoint.protocol = secure ? "wss:" : "ws:";
  // Only the loopback development host uses a URL credential.
  if (!secure) {
    const token =
      url.searchParams.get("pt_token") || sessionStorage.getItem("pt_token");
    if (token) sessionStorage.setItem("pt_token", token);
    url.searchParams.delete("pt_token");
    history.replaceState(null, "", url);
    if (token) endpoint.searchParams.set("token", token);
  }
  let ws: WebSocket | null = null;
  let connectDeadlineAt: number | null = null;
  let connectDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let rejectInitialConnect: ((err: Error) => void) | null = null;
  let next = 1;
  let nextStreamSub = 1;
  let hasOpenedOnce = false;
  let state: BridgeConnectionState = "disconnected";
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const streamHandlers = new Map<
    number,
    {
      stream: string;
      handle: (frame: StreamFrame) => void;
      lastSeq: number;
      closed: boolean;
    }
  >();
  const pending = new Map<
    number,
    {
      finish: (result: RpcEnvelopeResult<unknown>) => void;
      fail: (e: Error) => void;
    }
  >();

  function setState(nextState: BridgeConnectionState) {
    if (state === nextState) return;
    state = nextState;
    setConnectionState((previous) => ({
      status: state,
      lastUpdatedAt:
        state === "connected" ? Date.now() : previous.lastUpdatedAt,
    }));
    options?.onConnectionState?.(nextState);
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearConnectDeadlineTimer() {
    if (connectDeadlineTimer !== null) {
      clearTimeout(connectDeadlineTimer);
      connectDeadlineTimer = null;
    }
  }

  function nextBackoffDelayMs(attempt: number): number {
    const base = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
    const jitter = Math.floor(base * Math.random() * 0.2);
    return Math.min(10_000, base + jitter);
  }

  function scheduleReconnect() {
    if (
      disposed ||
      reconnectTimer !== null ||
      ws?.readyState === WebSocket.OPEN ||
      ws?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }
    setState("reconnecting");
    const delay = nextBackoffDelayMs(reconnectAttempt++);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed) return;
      void openSocket(false);
    }, delay);
  }

  function reconnectNow() {
    if (
      disposed ||
      ws?.readyState === WebSocket.OPEN ||
      ws?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }
    clearReconnectTimer();
    reconnectAttempt = 0;
    setState("reconnecting");
    void openSocket(false);
  }

  function openSocket(isInitial: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (disposed) {
        if (isInitial) {
          reject(Error("Bridge connection disposed"));
        } else {
          resolve();
        }
        return;
      }
      let settled = false;
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        if (isInitial) rejectInitialConnect = null;
        resolve();
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        if (isInitial) rejectInitialConnect = null;
        reject(err);
      };
      if (isInitial) {
        rejectInitialConnect = settleReject;
      }
      const sock = new WebSocket(endpoint);
      ws = sock;
      connectDeadlineAt = Date.now() + CONNECT_DEADLINE_MS;
      clearConnectDeadlineTimer();
      const timer = setTimeout(() => {
        if (connectDeadlineTimer === timer) {
          connectDeadlineTimer = null;
        }
        if (
          disposed ||
          ws !== sock ||
          sock.readyState !== WebSocket.CONNECTING
        ) {
          return;
        }
        dropSocket();
        if (!hasOpenedOnce) {
          setState("disconnected");
          settleReject(Error("Could not connect to bridge"));
          return;
        }
        scheduleReconnect();
        settleResolve();
      }, CONNECT_DEADLINE_MS);
      connectDeadlineTimer = timer;

      sock.onmessage = (e) => {
        if (disposed || sock !== ws) return;
        try {
          const frame = JSON.parse(e.data);
          if (isStandalonePongFrame(frame)) {
            if (frame.pong !== probe?.id) return;
            clearProbe();
            setConnectionState({ status: state, lastUpdatedAt: Date.now() });
            return;
          }
          if (
            typeof frame !== "object" ||
            frame === null ||
            Array.isArray(frame) ||
            Object.prototype.hasOwnProperty.call(frame, "pong")
          ) {
            failure("Unknown bridge message");
            return;
          }
          setConnectionState({ status: state, lastUpdatedAt: Date.now() });
          if (frame.stream_id !== undefined && frame.frame) {
            const entry = streamHandlers.get(frame.stream_id);
            if (entry) {
              const streamFrame = frame.frame as StreamFrame;
              if (typeof streamFrame.seq === "number") {
                entry.lastSeq = Math.max(entry.lastSeq, streamFrame.seq);
              }
              if (streamFrame.kind === "closed") {
                streamHandlers.delete(frame.stream_id);
              }
              entry.handle(streamFrame);
            }
          } else if (frame.event) receive(frame.event);
          else if (frame.res) pending.get(frame.id)?.finish(frame.res);
          else failure("Unknown bridge message");
        } catch (err) {
          failure(String(err));
        }
      };

      sock.onopen = () => {
        if (disposed || sock !== ws) return;
        clearConnectDeadlineTimer();
        connectDeadlineAt = null;
        const wasReconnect = hasOpenedOnce;
        hasOpenedOnce = true;
        reconnectAttempt = 0;
        clearReconnectTimer();
        setState("connected");
        if (wasReconnect) {
          for (const [id, entry] of Array.from(streamHandlers.entries())) {
            if (!entry.closed && sock.readyState === WebSocket.OPEN) {
              try {
                sock.send(
                  JSON.stringify({ stream_sub: { id, stream: entry.stream } }),
                );
              } catch {
                // Ignore send errors; onclose will trigger reconnect.
              }
            }
          }
          options?.onReconnected?.();
        }
        settleResolve();
      };

      sock.onerror = () => {
        if (disposed || sock !== ws) return;
        if (isInitial && !hasOpenedOnce && !settled) {
          setState("disconnected");
          settleReject(Error("Could not connect to bridge"));
        }
      };

      sock.onclose = () => {
        if (disposed || sock !== ws) return;
        dropSocket();
        if (!hasOpenedOnce) {
          setState("disconnected");
          settleReject(Error("Could not connect to bridge"));
          return;
        }
        scheduleReconnect();
        settleResolve();
      };
    });
  }

  const streamConnector: StreamConnector = (stream, onFrame) => {
    if (disposed) {
      const ready = Promise.reject(
        makeTransportDisconnectError("Bridge connection disposed"),
      );
      ready.catch(() => {});
      return { ready, unsubscribe() {} };
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      const ready = Promise.reject(
        makeTransportDisconnectError("Bridge disconnected"),
      );
      ready.catch(() => {});
      return { ready, unsubscribe() {} };
    }
    const id = nextStreamSub++;
    const entry = {
      stream,
      lastSeq: 0,
      closed: false,
      handle: (frame: StreamFrame) => {
        if (entry.closed) return;
        if (frame.kind === "closed") entry.closed = true;
        onFrame(frame);
      },
    };
    streamHandlers.set(id, entry);
    try {
      ws.send(JSON.stringify({ stream_sub: { id, stream } }));
    } catch (err) {
      entry.closed = true;
      streamHandlers.delete(id);
      const ready = Promise.reject(err);
      ready.catch(() => {});
      return { ready, unsubscribe() {} };
    }
    return {
      ready: Promise.resolve(),
      unsubscribe() {
        if (entry.closed) return;
        entry.closed = true;
        streamHandlers.delete(id);
        if (!disposed && ws?.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ stream_unsub: { id } }));
          } catch {
            // Ignore unsubscribe send errors.
          }
        }
      },
    };
  };

  let probe: { id: number; timer: ReturnType<typeof setTimeout> } | null = null;

  function clearProbe() {
    if (probe) clearTimeout(probe.timer);
    probe = null;
  }

  function dropSocket() {
    clearProbe();
    clearConnectDeadlineTimer();
    connectDeadlineAt = null;
    const stale = ws;
    // Safari can keep a half-open socket in CLOSING indefinitely. Detach
    // before close so late events cannot settle calls on the replacement.
    ws = null;
    for (const call of pending.values()) {
      call.fail(
        makeTransportDisconnectError(
          "Bridge disconnected. Check session before retrying.",
        ),
      );
    }
    pending.clear();
    try {
      if (stale && stale.readyState !== WebSocket.CLOSED) stale.close();
    } catch {
      // The replacement is independent of the closing handshake.
    }
  }

  function forceReconnect() {
    if (disposed || !hasOpenedOnce) return;
    dropSocket();
    reconnectNow();
  }

  function onResume() {
    if (disposed || !hasOpenedOnce || probe) return;
    if (ws?.readyState === WebSocket.CONNECTING) {
      if (connectDeadlineAt === null || Date.now() < connectDeadlineAt) {
        return;
      }
      forceReconnect();
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      forceReconnect();
      return;
    }
    const id = next++;
    probe = { id, timer: setTimeout(forceReconnect, 2500) };
    try {
      ws.send(JSON.stringify({ ping: id }));
    } catch {
      forceReconnect();
    }
  }
  function onVisibilityChange() {
    if (document.visibilityState === "visible") onResume();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearReconnectTimer();
    clearConnectDeadlineTimer();
    clearProbe();
    if (activeRetry === forceReconnect) activeRetry = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onResume);
      window.removeEventListener("pageshow", onResume);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (activeReconnectNow === reconnectNow) {
      activeReconnectNow = null;
    }
    if (activeStreamConnector === streamConnector) {
      activeStreamConnector = null;
    }
    if (activeDispose === dispose) {
      activeDispose = null;
    }
    const activeSock = ws;
    ws = null;
    connectDeadlineAt = null;
    if (activeSock) {
      activeSock.onopen = null;
      activeSock.onmessage = null;
      activeSock.onerror = null;
      activeSock.onclose = null;
      try {
        if (
          activeSock.readyState === WebSocket.OPEN ||
          activeSock.readyState === WebSocket.CONNECTING
        ) {
          activeSock.close();
        }
      } catch {
        // Ignore close errors during disposal.
      }
    }
    try {
      options?.onDisposed?.();
    } catch {
      // Isolate disposal listener errors.
    }
    for (const r of Array.from(pending.values())) {
      try {
        r.fail(makeTransportDisconnectError("Bridge connection disposed"));
      } catch {
        // Isolate pending RPC failure handling during disposal.
      }
    }
    pending.clear();
    for (const entry of Array.from(streamHandlers.values())) {
      entry.closed = true;
    }
    streamHandlers.clear();
    setState("disconnected");
    const failInitial = rejectInitialConnect;
    rejectInitialConnect = null;
    failInitial?.(Error("Bridge connection disposed"));
  }

  activeRetry = forceReconnect;
  activeReconnectNow = reconnectNow;
  activeDispose = dispose;
  if (typeof window !== "undefined") {
    window.addEventListener("online", onResume);
    window.addEventListener("pageshow", onResume);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  try {
    await openSocket(true);
  } catch (err) {
    dispose();
    throw err;
  }

  activeStreamConnector = streamConnector;
  if (!secure) {
    (
      window as unknown as {
        __ptHeadlessStreamTest?: {
          subscribeStream: typeof subscribeStream;
          decodeStreamBytes: typeof decodeStreamBytes;
          reconnectNow: () => void;
          getConnectionState: () => BridgeConnectionState;
          dispose: () => void;
          disposeBridge: typeof disposeBridge;
          connect: typeof connect;
        };
      }
    ).__ptHeadlessStreamTest = {
      subscribeStream,
      decodeStreamBytes,
      reconnectNow,
      getConnectionState: () => state,
      dispose,
      disposeBridge,
      connect,
    };
  }
  const rpc = (async <T>(req: BridgeRequest) => {
    if (disposed || !ws || ws.readyState !== WebSocket.OPEN)
      throw makeTransportDisconnectError("Bridge disconnected");
    const currentWs = ws;
    const id = next++;
    const result = await new Promise<RpcEnvelopeResult<unknown>>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error("No response. Check the session before retrying."));
        }, 60000);
        function clean() {
          pending.delete(id);
          clearTimeout(timer);
        }
        pending.set(id, {
          finish: (r) => {
            clean();
            resolve(r);
          },
          fail: (e) => {
            clean();
            reject(e);
          },
        });
        try {
          currentWs.send(JSON.stringify({ id, req }));
        } catch (e) {
          clean();
          reject(e);
        }
      },
    );
    return unwrap(result as RpcEnvelopeResult<T>);
  }) as BridgeConnection;
  rpc.dispose = dispose;
  return rpc;
}
