import { describe, expect, it } from "vitest";
import { RpcCallError } from "./transport";
import { formatError, formatErrorDetails } from "./formatError";

describe("formatError and formatErrorDetails", () => {
  it("formats RpcCallError using rpcMessage and preserves structured code/detail", () => {
    const err = new RpcCallError({
      code: "permission_denied",
      message: "Permission denied",
    });

    expect(formatError(err)).toBe("Permission denied");
    expect(formatErrorDetails(err)).toEqual({
      message: "Permission denied",
      code: "permission_denied",
      detail: "permission_denied",
    });
  });

  it("includes HTTP status in structured detail when present on RpcCallError", () => {
    const err = new RpcCallError({
      code: "file_conflict",
      message: "File changed on disk",
      http_status: 409,
      retryable: true,
    });

    expect(formatError(err)).toBe("File changed on disk");
    expect(formatErrorDetails(err)).toEqual({
      message: "File changed on disk",
      code: "file_conflict",
      detail: "file_conflict (HTTP 409)",
    });
  });

  it("falls back cleanly when RpcCallError has an empty rpcMessage", () => {
    const err = new RpcCallError({
      code: "io_error",
      message: "   ",
    });

    expect(formatError(err)).toBe("io error");
    expect(formatErrorDetails(err)).toEqual({
      message: "io error",
      code: "io_error",
      detail: "io_error",
    });
  });

  it("strips nested internal prefixes inside RpcCallError rpcMessage", () => {
    const err = new RpcCallError({
      code: "fs_list",
      message: "RpcCallError: inner_err · permission denied",
    });

    expect(formatError(err)).toBe("permission denied");
    expect(formatErrorDetails(err)).toEqual({
      message: "permission denied",
      code: "fs_list",
      detail: "fs_list",
    });
  });

  it("formats plain Error instances cleanly and strips internal JS/RPC prefixes", () => {
    expect(formatError(new Error("Disk full"))).toBe("Disk full");
    expect(formatErrorDetails(new Error("Disk full"))).toEqual({
      message: "Disk full",
    });

    expect(
      formatErrorDetails(new Error("RpcCallError: x · permission denied")),
    ).toEqual({
      message: "permission denied",
      code: "x",
      detail: "x",
    });

    expect(
      formatErrorDetails(new Error("file_too_large · File exceeds 5 MB limit")),
    ).toEqual({
      message: "File exceeds 5 MB limit",
      code: "file_too_large",
      detail: "file_too_large",
    });

    expect(formatError(new Error(""))).toBe("Something went wrong");
    expect(formatError(new Error(""), "Custom fallback")).toBe(
      "Custom fallback",
    );
  });

  it("preserves normal user-facing messages that contain middle dots", () => {
    expect(
      formatErrorDetails(new Error("Request failed · Check your connection")),
    ).toEqual({
      message: "Request failed · Check your connection",
    });
  });

  it("formats string errors and strips stringified JS/RPC prefixes", () => {
    expect(formatError("RpcCallError: x · permission denied")).toBe(
      "permission denied",
    );
    expect(formatErrorDetails("RpcCallError: x · permission denied")).toEqual({
      message: "permission denied",
      code: "x",
      detail: "x",
    });
    expect(formatError("Error: Network disconnected")).toBe(
      "Network disconnected",
    );
    expect(formatError("TypeError: Cannot read properties")).toBe(
      "Cannot read properties",
    );
    expect(formatError("Plain error message")).toBe("Plain error message");
    expect(formatError("   ")).toBe("Something went wrong");
    expect(formatError("", "")).toBe("");
  });

  it("formats plain error-like objects and RpcError shapes", () => {
    expect(
      formatErrorDetails({
        code: "not_found",
        message: "File not found",
        http_status: 404,
      }),
    ).toEqual({
      message: "File not found",
      code: "not_found",
      detail: "not_found (HTTP 404)",
    });

    expect(formatErrorDetails({ message: "Custom object error" })).toEqual({
      message: "Custom object error",
    });
  });

  it("returns fallback for unknown non-error values without leaking [object Object]", () => {
    expect(formatError(null)).toBe("Something went wrong");
    expect(formatError(undefined)).toBe("Something went wrong");
    expect(formatError(42)).toBe("Something went wrong");
    expect(formatError(true)).toBe("Something went wrong");
    expect(formatError({})).toBe("Something went wrong");
    expect(formatError({}, "Fallback")).toBe("Fallback");
    expect(formatErrorDetails(undefined)).toEqual({
      message: "Something went wrong",
    });
  });
});
