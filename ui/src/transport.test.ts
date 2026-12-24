import { describe, expect, it } from "vitest";
import type { RpcError } from "./bridge-contract";
import {
  RpcCallError,
  isConflictRpcError,
  isQuitCancelledError,
  isRetryableRpcError,
  isRpcError,
  isTransportDisconnectError,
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
