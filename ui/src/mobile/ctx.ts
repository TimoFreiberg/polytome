import { createContext, useContext } from "solid-js";
import type { SessionSummary, UpdateStateSnapshot } from "../bridge-contract";
import type { Live } from "../live";
import type { Session } from "../model";
import type { HostUpdateBusy, RowInfo, Screen, SheetState } from "./state";

export interface HistoryEntry {
  id: string;
  kind: "permission" | "interview" | "request";
  label: string;
  tone: "done" | "denied" | "answered";
  detail?: string;
}

export interface MobileCtx {
  client: Live;
  now: () => number;
  offline: () => boolean;
  stack: () => Screen[];
  navigate: (stack: Screen[]) => void;
  push: (screen: Screen) => void;
  back: () => void;
  openSession: (id: string) => void;
  sheet: () => SheetState | null;
  openSheet: (sheet: SheetState) => void;
  closeSheet: () => void;
  toast: (msg: string) => void;
  rows: () => RowInfo[];
  session: (id: string) => Session | undefined;
  summary: (id: string) => SessionSummary | undefined;
  draft: (id: string) => string;
  setDraft: (id: string, text: string) => void;
  syncDraftFromStore: (id: string) => void;
  failedPrompt: (id: string) => { text: string; error: string; uncertain: boolean } | null;
  restoreFailedPrompt: (id: string) => void;
  dismissFailedPrompt: (id: string) => void;
  nextSendAttempt: () => number;
  sendError: (sessionId: string) => string;
  setSendError: (sessionId: string, message: string, attemptId: number) => void;
  clearSendError: (sessionId: string, attemptId?: number) => void;
  scrollMemory: (key: string) => number | undefined;
  rememberScroll: (key: string, top: number) => void;
  submitted: () => ReadonlySet<string>;
  submitting: () => ReadonlySet<string>;
  beginSubmit: (requestId: string) => void;
  endSubmit: (requestId: string, ok: boolean) => void;
  history: (sessionId: string) => HistoryEntry[];
  addHistory: (sessionId: string, entry: HistoryEntry) => void;
  justResolved: () => string | null;
  setJustResolved: (id: string | null) => void;
  wrappedCode: Set<string>;
  expandedActivity: () => ReadonlySet<string>;
  toggleActivity: (turnId: string) => void;
  updateState: () => UpdateStateSnapshot | null;
  updateBusy: () => HostUpdateBusy;
  updateError: () => string | null;
  reloadPending: () => boolean;
  reloadError: () => string | null;
  reloadForHostUpdate: () => void;
  checkForHostUpdate: () => Promise<UpdateStateSnapshot | null>;
  installHostUpdate: () => Promise<UpdateStateSnapshot | null>;
  abortHostUpdate: () => Promise<UpdateStateSnapshot | null>;
}

export const Ctx = createContext<MobileCtx>();

export function useM(): MobileCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("Mobile context missing");
  return c;
}
