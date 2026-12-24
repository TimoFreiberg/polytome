import { isRpcError } from "./transport";

export interface FormattedError {
  /** Clean, user-facing error message without internal JS/RPC prefixes. */
  message: string;
  /** Optional structured technical detail (e.g. RPC code / HTTP status) for UI surfaces that show details. */
  detail?: string;
  /** Optional raw RPC error code when available. */
  code?: string;
}

const DEFAULT_FALLBACK = "Something went wrong";
const JS_ERROR_PREFIX_RE = /^(?:RpcCallError|(?:[A-Z][A-Za-z]*)?Error):\s*/;
const RPC_CODE_PREFIX_RE = /^([a-z][a-z0-9_.-]*)\s*·\s*(.+)$/s;

function stripInternalPrefixes(raw: string): {
  message: string;
  code?: string;
} {
  let text = (raw ?? "").trim();
  let code: string | undefined;

  for (let i = 0; i < 4; i += 1) {
    const strippedClass = text.replace(JS_ERROR_PREFIX_RE, "").trim();
    if (strippedClass !== text) {
      text = strippedClass;
      continue;
    }
    const rpcMatch = RPC_CODE_PREFIX_RE.exec(text);
    if (rpcMatch) {
      if (!code) code = rpcMatch[1];
      text = rpcMatch[2].trim();
      continue;
    }
    break;
  }

  return { message: text, ...(code ? { code } : {}) };
}

function buildDetail(code?: string, httpStatus?: number): string | undefined {
  if (code && httpStatus !== undefined) {
    return `${code} (HTTP ${httpStatus})`;
  }
  if (code) return code;
  if (httpStatus !== undefined) return `HTTP ${httpStatus}`;
  return undefined;
}

function formatFromCodeAndMessage(
  rawCode: string | undefined,
  rawMessage: string,
  httpStatus: number | undefined,
  fallback: string,
): FormattedError {
  const code = rawCode?.trim() || undefined;
  const cleaned = stripInternalPrefixes(rawMessage);
  const resolvedCode = code ?? cleaned.code;
  const detail = buildDetail(resolvedCode, httpStatus);
  const message =
    cleaned.message ||
    (resolvedCode ? resolvedCode.replace(/_/g, " ") : fallback);

  return {
    message,
    ...(detail ? { detail } : {}),
    ...(resolvedCode ? { code: resolvedCode } : {}),
  };
}

/**
 * Format an unknown error into a clean user-facing message plus optional
 * structured technical details (such as RPC error code and HTTP status).
 */
export function formatErrorDetails(
  err: unknown,
  fallback = DEFAULT_FALLBACK,
): FormattedError {
  if (isRpcError(err)) {
    const rawMsg =
      typeof err.rpcMessage === "string"
        ? err.rpcMessage
        : typeof err.message === "string"
          ? err.message
          : "";
    return formatFromCodeAndMessage(
      err.code,
      rawMsg,
      err.httpStatus,
      fallback,
    );
  }

  if (err instanceof Error) {
    const cleaned = stripInternalPrefixes(err.message);
    const detail = buildDetail(cleaned.code);
    return {
      message: cleaned.message || fallback,
      ...(detail ? { detail } : {}),
      ...(cleaned.code ? { code: cleaned.code } : {}),
    };
  }

  if (typeof err === "string") {
    const cleaned = stripInternalPrefixes(err);
    const detail = buildDetail(cleaned.code);
    return {
      message: cleaned.message || fallback,
      ...(detail ? { detail } : {}),
      ...(cleaned.code ? { code: cleaned.code } : {}),
    };
  }

  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.message === "string") {
      const rawCode =
        typeof record.code === "string" ? record.code : undefined;
      const httpStatus =
        typeof record.http_status === "number"
          ? record.http_status
          : typeof record.httpStatus === "number"
            ? record.httpStatus
            : undefined;
      return formatFromCodeAndMessage(
        rawCode,
        record.message,
        httpStatus,
        fallback,
      );
    }
  }

  return { message: fallback };
}

/**
 * Format an unknown error into a clean, user-facing string.
 */
export function formatError(
  err: unknown,
  fallback = DEFAULT_FALLBACK,
): string {
  return formatErrorDetails(err, fallback).message;
}
