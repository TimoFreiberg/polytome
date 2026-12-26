import {
  addReference,
  type NewReferenceInput,
  type ReferenceItem,
} from "./references";

export const MAX_SANDBOX_REFERENCE_TEXT = 20_000;
export const MAX_SANDBOX_REFERENCE_LABEL = 200;

export interface NormalizedSandboxReference {
  label: string;
  text: string;
}

export function normalizeSandboxReferencePayload(
  data: unknown,
): NormalizedSandboxReference | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as { label?: unknown; text?: unknown };
  if (typeof raw.text !== "string") return null;
  const text = raw.text.slice(0, MAX_SANDBOX_REFERENCE_TEXT);
  if (!text.trim()) return null;
  const label =
    typeof raw.label === "string"
      ? raw.label
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_SANDBOX_REFERENCE_LABEL)
      : "";
  return { label, text };
}

export function dispatchSandboxReference(
  frame: HTMLIFrameElement,
  sessionKey: string,
  data: unknown,
): boolean {
  if (!navigator.userActivation?.isActive) return false;
  const ref = normalizeSandboxReferencePayload(data);
  if (!ref) return false;
  window.dispatchEvent(
    new CustomEvent("pt-frame-reference", {
      detail: {
        frame,
        sessionKey,
        data: { kind: "pt_sandbox_reference", ...ref },
      },
    }),
  );
  return true;
}

export function applySandboxReference(params: {
  activeSessionKey: string;
  pointingEnabled: boolean;
  eventSessionKey?: string;
  frame: HTMLIFrameElement;
  data: unknown;
  inspectFrame: (frame: HTMLIFrameElement) => NewReferenceInput;
}): ReferenceItem | null {
  if (params.pointingEnabled) return null;
  if (
    params.eventSessionKey &&
    params.eventSessionKey !== params.activeSessionKey
  ) {
    return null;
  }
  const normalized = normalizeSandboxReferencePayload(params.data);
  if (!normalized) return null;
  const base = params.inspectFrame(params.frame);
  const frameTitle =
    typeof params.frame?.title === "string" ? params.frame.title.trim() : "";
  const title = normalized.label || frameTitle || base.title || "Artifact";
  const selector =
    normalized.label && frameTitle && frameTitle !== normalized.label
      ? frameTitle.slice(0, 500)
      : undefined;
  return addReference(params.activeSessionKey, {
    uid: base.uid,
    pane: base.pane,
    turn: base.turn,
    anchor: base.anchor,
    subpath: base.subpath,
    inActivity: base.inActivity,
    note: "",
    source: "artifact",
    title,
    text: normalized.text,
    selector,
  });
}
