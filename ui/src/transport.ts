import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  BridgeEvent,
  BridgeRequest,
  RpcEnvelopeResult,
} from "./bridge-contract";
import type { BridgeResponseFor } from "./responses";
export type Rpc = <R extends BridgeRequest>(
  req: R,
) => Promise<BridgeResponseFor<R>>;
let externalOpener: ((url: string) => Promise<void>) | null = null;
export function setExternalOpener(
  fn: ((url: string) => Promise<void>) | null,
) {
  externalOpener = fn;
}
export function openExternalUrl(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (externalOpener) {
    void externalOpener(url).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
function unwrap<T>(result: RpcEnvelopeResult<T>) {
  if (!result.ok)
    throw new Error(result.error.code + " · " + result.error.message);
  return result.data;
}
export async function connect(
  receive: (e: BridgeEvent) => void,
  failure: (s: string) => void,
): Promise<Rpc> {
  if ("__TAURI_INTERNALS__" in window) {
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
      if (frame.event) receive(frame.event);
      else if (frame.res) pending.get(frame.id)?.finish(frame.res);
      else failure("Unknown bridge message");
    } catch (e) {
      failure(String(e));
    }
  };
  ws.onclose = () => {
    for (const r of pending.values())
      r.fail(Error("Bridge disconnected. Check session before retrying."));
    failure("Bridge disconnected. Reload to reconnect.");
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(Error("Could not connect to test host"));
  });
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
