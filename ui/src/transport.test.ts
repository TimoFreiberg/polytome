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
    const err = new RpcCallError("timeout", "Request timed out", { ms: 60000 }, {
      httpStatus: 504,
      retryable: true,
    });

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

    await expect(sub.ready).rejects.toThrow("pt_stream_subscribe failed: IPC busy");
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
