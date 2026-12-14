import type {
  ClientStoreSnapshot,
  HistoricalSessionEntry,
  HostSummary,
  ThemeCatalogEntry,
} from "./bridge-contract";

export type PaneKind =
  | "conversation"
  | "job"
  | "agent"
  | "artifact"
  | "diff"
  | "plan"
  | "surface"
  | "todos"
  | "tools"
  | "details";
export type Pane = { id: string; kind: PaneKind; title: string; body?: string };
export const conversation: Pane = {
  id: "chat",
  kind: "conversation",
  title: "Conversation",
};
export type Session = {
  id: string;
  sessionId?: string;
  title: string;
  project: string;
  host: string;
  running: boolean;
  waiting?: boolean;
  busy?: boolean;
  risk?: string[];
  unread?: boolean;
  error?: string;
  warmUntil?: number;
  attachments: Pane[];
  prompt?: string;
  answer?: string;
  model?: string;
  facet?: string;
};
export type SshHostInput = {
  alias: string;
  polytoken_bin?: string;
  data_path?: string;
};
export type ClientStoreNamespace =
  | "prompt_drafts"
  | "interview_drafts"
  | "view_strips";
export interface Client {
  sessions: () => Session[];
  archive: (id: string, confirmed: boolean) => Promise<void>;
  restore: (id: string) => Promise<void>;
  archived: () => Session[];
  start: (path: string, host: string) => Promise<string>;
  history?: (query: string) => Promise<HistoricalSessionEntry[]>;
  resume?: (host_id: string, session_id: string) => Promise<string>;
  hosts?: () => HostSummary[];
  configure?: (hosts: SshHostInput[]) => Promise<void>;
  themes?: () => ThemeCatalogEntry[];
  putStore?: (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ) => Promise<void>;
  savePrefs?: (
    preferences: Partial<ClientStoreSnapshot["preferences"]>,
  ) => Promise<void>;
}
export function local<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem("pt:" + key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function persist(key: string, value: unknown) {
  try {
    localStorage.setItem("pt:" + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
export function busy(x: Session) {
  return !!(x.busy || x.waiting);
}
