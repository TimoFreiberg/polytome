import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  BridgeEvent,
  BridgeRequest,
  RpcEnvelopeResult,
  StreamFrame,
} from "./bridge-contract";
import type { BridgeResponseFor } from "./responses";
export type Rpc = <R extends BridgeRequest>(
  req: R,
) => Promise<BridgeResponseFor<R>>;
export interface StreamSubscription {
  unsubscribe: () => void;
  ready?: Promise<void>;
}
type StreamConnector = (
  stream: string,
  onFrame: (frame: StreamFrame) => void,
) => StreamSubscription;
let activeStreamConnector: StreamConnector | null = null;
export function decodeStreamBytes(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
export function subscribeStream(
  stream: string,
  onFrame: (frame: StreamFrame) => void,
): StreamSubscription {
  if (activeStreamConnector) {
    return activeStreamConnector(stream, onFrame);
  }
  if ("__TAURI_INTERNALS__" in window) {
    return subscribeTauriStream(stream, onFrame);
  }
  throw new Error("Bridge stream transport not connected");
}
function subscribeTauriStream(
  stream: string,
  onFrame: (frame: StreamFrame) => void,
): StreamSubscription {
  let closed = false;
  let subId: number | null = null;
  const channel = new Channel<StreamFrame>();
  channel.onmessage = (frame) => {
    if (closed) return;
    if (frame.kind === "closed") closed = true;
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
      if (!closed) {
        closed = true;
        onFrame({ kind: "closed", seq: 0, reason: String(err) });
      }
    });
  return {
    ready,
    unsubscribe() {
      if (closed) return;
      closed = true;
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
export function setExternalOpener(
  fn: ((url: string) => Promise<void>) | null,
) {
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
    window.dispatchEvent(new CustomEvent("pt-external-url", { detail: { url } }));
  }
  if (externalOpener) {
    void externalOpener(url).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
export class RpcCallError extends Error {
  readonly code: string;
  readonly raw?: unknown;
  constructor(code: string, message: string, raw?: unknown) {
    super(code + " · " + message);
    this.name = "RpcCallError";
    this.code = code;
    this.raw = raw;
  }
}
function unwrap<T>(result: RpcEnvelopeResult<T>) {
  if (!result.ok)
    throw new RpcCallError(
      result.error.code,
      result.error.message,
      result.error.raw,
    );
  return result.data;
}
export async function connect(
  receive: (e: BridgeEvent) => void,
  failure: (s: string) => void,
): Promise<Rpc> {
  if ("__TAURI_INTERNALS__" in window) {
    activeStreamConnector = subscribeTauriStream;
    await listen<BridgeEvent>("pt_event", (event) => receive(event.payload));
    return async <T>(req: BridgeRequest) =>
      unwrap(await invoke<RpcEnvelopeResult<T>>("pt_rpc", { req }));
  }
  const url = new URL(location.href);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw Error("Local bridge required");
  const token =
    url.searchParams.get("pt_token") || sessionStorage.getItem("pt_token");
  if (token) sessionStorage.setItem("pt_token", token);
  url.searchParams.delete("pt_token");
  history.replaceState(null, "", url);
  const endpoint = new URL("/api/bridge", url);
  endpoint.protocol = "ws:";
  if (token) endpoint.searchParams.set("token", token);
  const ws = new WebSocket(endpoint);
  let next = 1;
  let nextStreamSub = 1;
  const streamHandlers = new Map<
    number,
    { handle: (frame: StreamFrame) => void; lastSeq: number }
  >();
  const pending = new Map<
    number,
    {
      finish: (result: RpcEnvelopeResult<unknown>) => void;
      fail: (e: Error) => void;
    }
  >();
  ws.onmessage = (e) => {
    try {
      const frame = JSON.parse(e.data);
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
    } catch (e) {
      failure(String(e));
    }
  };
  ws.onclose = () => {
    for (const r of Array.from(pending.values())) {
      try {
        r.fail(Error("Bridge disconnected. Check session before retrying."));
      } catch {
        // Isolate pending RPC failure handling so stream cleanup and bridge failure still run.
      }
    }
    for (const [id, entry] of Array.from(streamHandlers.entries())) {
      streamHandlers.delete(id);
      try {
        entry.handle({
          kind: "closed",
          seq: entry.lastSeq + 1,
          reason: "bridge_disconnected",
        });
      } catch {
        // Isolate subscriber errors so remaining streams and bridge failure still run.
      }
    }
    failure("Bridge disconnected. Reload to reconnect.");
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(Error("Could not connect to test host"));
  });
  activeStreamConnector = (stream, onFrame) => {
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error("Bridge disconnected");
    }
    const id = nextStreamSub++;
    let closed = false;
    streamHandlers.set(id, {
      lastSeq: 0,
      handle: (frame) => {
        if (closed) return;
        if (frame.kind === "closed") closed = true;
        onFrame(frame);
      },
    });
    ws.send(JSON.stringify({ stream_sub: { id, stream } }));
    return {
      unsubscribe() {
        if (closed) return;
        closed = true;
        streamHandlers.delete(id);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ stream_unsub: { id } }));
        }
      },
    };
  };
  (
    window as unknown as {
      __ptHeadlessStreamTest?: {
        subscribeStream: typeof subscribeStream;
        decodeStreamBytes: typeof decodeStreamBytes;
      };
    }
  ).__ptHeadlessStreamTest = { subscribeStream, decodeStreamBytes };
  return async <T>(req: BridgeRequest) => {
    if (ws.readyState !== WebSocket.OPEN) throw Error("Bridge disconnected");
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
          ws.send(JSON.stringify({ id, req }));
        } catch (e) {
          clean();
          reject(e);
        }
      },
    );
    return unwrap(result as RpcEnvelopeResult<T>);
  };
}
