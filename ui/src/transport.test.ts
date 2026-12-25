import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcError, StreamFrame } from "./bridge-contract";

const { mockInvoke, mockListen } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockListen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class MockChannel<T> {
    onmessage: ((msg: T) => void) | null = null;
  },
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mockListen,
}));

import {
  RpcCallError,
  connect,
  connectionState,
  retryReconnect,
  disposeBridge,
  isConflictRpcError,
  isQuitCancelledError,
  isRetryableRpcError,
  isRpcError,
  isTransportDisconnectError,
  subscribeStream,
} from "./transport";

describe("RpcCallError and error classifiers", () => {
  it("preserves complete structured RpcError fields when constructed from an RpcError object", () => {
    const rpcError: RpcError = {
      code: "file_conflict",
      message: "File changed on disk",
      http_status: 409,
      retryable: true,
      raw: { expected: "abc", actual: "def" },
    };
    const err = new RpcCallError(rpcError);

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RpcCallError);
    expect(err.name).toBe("RpcCallError");
    expect(err.message).toBe("file_conflict · File changed on disk");
    expect(err.code).toBe("file_conflict");
    expect(err.rpcMessage).toBe("File changed on disk");
    expect(err.httpStatus).toBe(409);
    expect(err.retryable).toBe(true);
    expect(err.raw).toEqual({ expected: "abc", actual: "def" });
    expect(err.rpcError).toEqual(rpcError);
    expect(err.rpcError).not.toBe(rpcError);
  });

  it("supports positional constructor with optional httpStatus and retryable", () => {
    const err = new RpcCallError(
      "timeout",
      "Request timed out",
      { ms: 60000 },
      {
        httpStatus: 504,
        retryable: true,
      },
    );

    expect(err.code).toBe("timeout");
    expect(err.rpcMessage).toBe("Request timed out");
    expect(err.httpStatus).toBe(504);
    expect(err.retryable).toBe(true);
    expect(err.raw).toEqual({ ms: 60000 });
    expect(err.rpcError).toEqual({
      code: "timeout",
      message: "Request timed out",
      http_status: 504,
      retryable: true,
      raw: { ms: 60000 },
    });

    const nonRetryable = new RpcCallError("not_found", "Missing");
    expect(nonRetryable.retryable).toBe(false);
    expect(nonRetryable.httpStatus).toBeUndefined();
  });

  it("classifies RpcCallError instances with isRpcError", () => {
    expect(isRpcError(new RpcCallError("internal_error", "boom"))).toBe(true);
    expect(isRpcError(new Error("internal_error · boom"))).toBe(false);
    expect(isRpcError("internal_error")).toBe(false);
    expect(isRpcError(null)).toBe(false);
  });

  it("classifies quit cancellation errors via structured code and fallback message", () => {
    expect(
      isQuitCancelledError(
        new RpcCallError({
          code: "quit_cancelled",
          message: "Cancelled by user",
        }),
      ),
    ).toBe(true);
    expect(
      isQuitCancelledError(
        new RpcCallError({
          code: "internal_error",
          message: "Something else",
        }),
      ),
    ).toBe(false);
    expect(isQuitCancelledError(new Error("Quit request was cancelled"))).toBe(
      true,
    );
    expect(isQuitCancelledError(new Error("quit_cancelled · stale"))).toBe(
      true,
    );
    expect(isQuitCancelledError(new Error("Other error"))).toBe(false);
  });

  it("classifies transport disconnect errors via structured codes and fallback messages", () => {
    expect(
      isTransportDisconnectError(
        new RpcCallError({
          code: "bridge_disconnected",
          message: "Socket closed",
          retryable: true,
        }),
      ),
    ).toBe(true);
    expect(
      isTransportDisconnectError(
        new RpcCallError({
          code: "transport_error",
          message: "IPC closed",
        }),
      ),
    ).toBe(true);
    expect(
      isTransportDisconnectError(
        new RpcCallError({
          code: "internal_error",
          message: "Bridge disconnected",
        }),
      ),
    ).toBe(false);
    expect(
      isTransportDisconnectError(
        new Error("Bridge disconnected. Check session before retrying."),
      ),
    ).toBe(true);
    expect(
      isTransportDisconnectError(new Error("Bridge connection disposed")),
    ).toBe(true);
    expect(isTransportDisconnectError(new Error("Permission denied"))).toBe(
      false,
    );
  });

  it("classifies retryable RPC errors strictly from structured retryable field", () => {
    expect(
      isRetryableRpcError(
        new RpcCallError({
          code: "timeout",
          message: "Timed out",
          retryable: true,
        }),
      ),
    ).toBe(true);
    expect(
      isRetryableRpcError(
        new RpcCallError({
          code: "invalid_request",
          message: "Bad input",
          retryable: false,
        }),
      ),
    ).toBe(false);
    expect(isRetryableRpcError(new Error("retryable"))).toBe(false);
  });

  it("classifies conflict RPC errors via code, httpStatus 409, and fallback message", () => {
    expect(
      isConflictRpcError(
        new RpcCallError({
          code: "file_conflict",
          message: "Hash mismatch",
        }),
      ),
    ).toBe(true);
    expect(
      isConflictRpcError(
        new RpcCallError({
          code: "conflict",
          message: "HTTP conflict",
          http_status: 409,
        }),
      ),
    ).toBe(true);
    expect(
      isConflictRpcError(
        new RpcCallError({
          code: "io_error",
          message: "Disk full",
          http_status: 500,
        }),
      ),
    ).toBe(false);
    expect(isConflictRpcError(new Error("file_conflict: stale hash"))).toBe(
      true,
    );
    expect(isConflictRpcError(new Error("io_error"))).toBe(false);
  });
});

describe("subscribeTauriStream setup failure handling", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    disposeBridge();
    mockInvoke.mockReset();
    mockListen.mockReset();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it("rejects sub.ready on pt_stream_subscribe failure without emitting a synthetic closed frame", async () => {
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };
    const setupError = new Error("pt_stream_subscribe failed: IPC busy");
    mockInvoke.mockRejectedValueOnce(setupError);

    const frames: StreamFrame[] = [];
    const sub = subscribeStream("terminal:term-1", (frame) => {
      frames.push(frame);
    });

    await expect(sub.ready).rejects.toThrow(
      "pt_stream_subscribe failed: IPC busy",
    );
    expect(frames).toEqual([]);
  });

  it("rejects sub.ready cleanly via Tauri connect() without emitting closed or unsubscribing on dispose", async () => {
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };
    const unlisten = vi.fn();
    mockListen.mockResolvedValueOnce(unlisten);
    mockInvoke.mockRejectedValueOnce(new Error("stream subscribe rejected"));

    const conn = await connect(
      () => {},
      () => {},
    );
    const frames: StreamFrame[] = [];
    const sub = subscribeStream("terminal:term-2", (frame) => {
      frames.push(frame);
    });

    await expect(sub.ready).rejects.toThrow("stream subscribe rejected");
    expect(frames).toEqual([]);

    conn.dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("does not emit a synthetic closed frame when unsubscribed before pt_stream_subscribe rejects", async () => {
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };
    let rejectSubscribe!: (err: Error) => void;
    mockInvoke.mockImplementationOnce(
      () =>
        new Promise<number>((_, reject) => {
          rejectSubscribe = reject;
        }),
    );

    const frames: StreamFrame[] = [];
    const sub = subscribeStream("terminal:term-3", (frame) => {
      frames.push(frame);
    });
    sub.unsubscribe();
    rejectSubscribe(new Error("late setup error"));

    await expect(sub.ready).resolves.toBeUndefined();
    expect(frames).toEqual([]);
  });
});

describe("remote WebSocket resume", () => {
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = 0;
    send = vi.fn();
    close = vi.fn(() => {
      this.readyState = 2;
    });
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (e: { data: string }) => void;
    constructor(readonly url: URL) {
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    receive(frame: unknown) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }
  const sockets: Socket[] = [];
  function start(
    href = "https://phone.example.ts.net:8443/mobile",
    failure = vi.fn(),
  ) {
    vi.useFakeTimers();
    vi.stubGlobal("location", new URL(href));
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), { visibilityState: "visible" }),
    );
    vi.stubGlobal("WebSocket", Socket);
    return connect(vi.fn(), failure);
  }
  afterEach(() => {
    disposeBridge();
    sockets.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses same-host WSS and accepts only the matching foreground pong", async () => {
    const ready = start();
    const socket = sockets[0];
    expect(socket.url.href).toBe("wss://phone.example.ts.net:8443/api/bridge");
    socket.open();
    await ready;
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("online"));
    expect(socket.send).toHaveBeenCalledTimes(1);
    const { ping } = JSON.parse(socket.send.mock.calls[0][0]);
    vi.advanceTimersByTime(200);
    socket.receive({ pong: ping });
    expect(connectionState()).toEqual({
      status: "connected",
      lastUpdatedAt: Date.now(),
    });
    vi.advanceTimersByTime(3000);
    expect(socket.close).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("online"));
    socket.receive({ pong: ping });
    vi.advanceTimersByTime(2500);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("rejects uncertain sends and restores only streams after a half-open timeout", async () => {
    const ready = start();
    const socket = sockets[0];
    socket.open();
    const rpc = await ready;
    const lastUpdatedAt = connectionState().lastUpdatedAt;
    subscribeStream("session:test", vi.fn());
    const send = rpc({
      type: "send_prompt",
      session_key: "test",
      client_draft_id: "one",
      text: "hello",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(2499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await expect(send).rejects.toThrow("Check session before retrying");
    expect(connectionState()).toEqual({
      status: "reconnecting",
      lastUpdatedAt,
    });
    await expect(rpc({ type: "get_bootstrap" })).rejects.toThrow(
      "disconnected",
    );
    expect(sockets).toHaveLength(2);
    retryReconnect();
    expect(sockets[1].close).toHaveBeenCalledOnce();
    sockets[2].open();
    socket.onclose?.();
    expect(connectionState().status).toBe("connected");
    expect(sockets[2].send.mock.calls).toEqual([
      [JSON.stringify({ stream_sub: { id: 1, stream: "session:test" } })],
    ]);
    rpc.dispose();
    window.dispatchEvent(new Event("pageshow"));
    retryReconnect();
    expect(connectionState().status).toBe("disconnected");
    expect(sockets).toHaveLength(3);
  });

  it("refuses plaintext remote endpoints", async () => {
    await expect(start("http://phone.example.ts.net/")).rejects.toThrow(
      "HTTPS",
    );
  });

  it("keeps an in-flight CONNECTING socket and backoff on rapid resume events", async () => {
    const ready = start();
    sockets[0].open();
    await ready;

    // Trigger automatic reconnect via onclose -> backoff attempt 0 (500..600ms) -> attempt 1
    sockets[0].onclose?.();
    vi.advanceTimersByTime(600);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].readyState).toBe(Socket.CONNECTING);

    // Rapid resume events while still CONNECTING must not close/replace the socket or reset backoff.
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    expect(sockets).toHaveLength(2);
    expect(sockets[1].close).not.toHaveBeenCalled();

    // If the in-flight socket closes, backoff continues from attempt 1 (1000..1200ms), not reset to 0.
    sockets[1].onclose?.();
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(201);
    expect(sockets).toHaveLength(3);
  });

  it("replaces a stalled CONNECTING socket after connect deadline or on explicit retryReconnect", async () => {
    const ready = start();
    sockets[0].open();
    await ready;

    // Disconnect and start reconnect via online event.
    sockets[0].onclose?.();
    window.dispatchEvent(new Event("online"));
    expect(sockets).toHaveLength(2);
    expect(sockets[1].readyState).toBe(Socket.CONNECTING);

    // Immediately before deadline, resume events keep the in-flight handshake.
    vi.advanceTimersByTime(9999);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    expect(sockets).toHaveLength(2);
    expect(sockets[1].close).not.toHaveBeenCalled();

    // Once the connect deadline elapses, automatic resume replaces the stalled socket.
    vi.advanceTimersByTime(1);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sockets[1].close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(3);
    expect(sockets[2].readyState).toBe(Socket.CONNECTING);

    // Explicit retryReconnect always replaces an in-flight CONNECTING socket immediately.
    retryReconnect();
    expect(sockets[2].close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(4);
    sockets[3].open();
    expect(connectionState().status).toBe("connected");
  });

  it("drops and reschedules a stalled CONNECTING socket automatically when the connect deadline expires without another resume event", async () => {
    const ready = start();
    sockets[0].open();
    await ready;

    // Disconnect and start reconnect via online event (page is now visible and online).
    sockets[0].onclose?.();
    window.dispatchEvent(new Event("online"));
    expect(sockets).toHaveLength(2);
    expect(sockets[1].readyState).toBe(Socket.CONNECTING);

    // Just before the connect deadline, the socket is still in-flight.
    vi.advanceTimersByTime(9999);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].close).not.toHaveBeenCalled();

    // Once the connect deadline elapses with no further resume events, the stalled
    // socket is dropped and a reconnect is scheduled automatically.
    vi.advanceTimersByTime(1);
    expect(sockets[1].close).toHaveBeenCalledOnce();
    expect(connectionState().status).toBe("reconnecting");
    expect(sockets).toHaveLength(2);

    // Backoff timer fires and opens a fresh socket without any resume event.
    vi.advanceTimersByTime(600);
    expect(sockets).toHaveLength(3);
    expect(sockets[2].readyState).toBe(Socket.CONNECTING);

    // Opening the replacement clears its connect-deadline timer so it stays open.
    sockets[2].open();
    expect(connectionState().status).toBe("connected");
    vi.advanceTimersByTime(15_000);
    expect(sockets[2].close).not.toHaveBeenCalled();
  });

  it("validates standalone numeric pong frames and routes malformed or mixed pong frames to failure", async () => {
    const failure = vi.fn();
    const ready = start("https://phone.example.ts.net:8443/mobile", failure);
    const socket = sockets[0];
    socket.open();
    await ready;

    window.dispatchEvent(new Event("online"));
    const { ping } = JSON.parse(socket.send.mock.calls[0][0]);

    // Valid standalone stale pong is ignored without error and does not acknowledge the probe.
    socket.receive({ pong: ping + 999 });
    expect(failure).not.toHaveBeenCalled();

    // Malformed pong reports through the bridge error path and does not acknowledge the probe.
    socket.receive({ pong: "oops" });
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenLastCalledWith("Unknown bridge message");

    // Negative and fractional numeric pongs are rejected as malformed rather than ignored as stale.
    socket.receive({ pong: -1 });
    expect(failure).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenLastCalledWith("Unknown bridge message");

    socket.receive({ pong: 1.5 });
    expect(failure).toHaveBeenCalledTimes(3);
    expect(failure).toHaveBeenLastCalledWith("Unknown bridge message");

    // Mixed-field pong with matching id also reports an error and does not acknowledge the probe.
    socket.receive({ pong: ping, extra: true });
    expect(failure).toHaveBeenCalledTimes(4);
    expect(failure).toHaveBeenLastCalledWith("Unknown bridge message");

    // Because none of the above acknowledged the probe, the probe timeout still fires.
    vi.advanceTimersByTime(2500);
    expect(socket.close).toHaveBeenCalledOnce();

    // Reconnect and verify a matching standalone numeric pong acknowledges cleanly.
    sockets[1].open();
    window.dispatchEvent(new Event("online"));
    const { ping: secondPing } = JSON.parse(sockets[1].send.mock.calls[0][0]);
    sockets[1].receive({ pong: secondPing });
    vi.advanceTimersByTime(3000);
    expect(sockets[1].close).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledTimes(4);
  });
});
