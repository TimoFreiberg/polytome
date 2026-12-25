import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack, type JSX } from "solid-js";
import {
  ChevronDown, ChevronRight, ChevronsDownUp, Copy, Database, ExternalLink, File,
  FileArchive, FileCode2, FileJson, FileSpreadsheet, FileTerminal, FileText, Folder,
  FolderOpen, GitBranch, Image as ImageIcon, Lock, RefreshCw, Search, Settings, Terminal, X,
} from "lucide-solid";
import type { FsWatchEvent, SessionViewSnapshot } from "./bridge-contract";
import type { FsEntry } from "./responses";
import type { Live } from "./live";
import { copyTextWithNotice } from "./model";
import { formatError } from "./formatError";
import { isImageRelPath, isUnsupportedRemoteError } from "./ImageViewer";
import { subscribeStream, type BridgeConnectionState, type StreamSubscription } from "./transport";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";

export type FsRpcTarget = { session_key?: string; host_id?: string; project_root?: string };

export type VcsBadgeCode = "M" | "A" | "U" | "D";

type TreeRevealRequest = { sessionKey: string; dirPath: string; seq: number };
const [treeRevealReq, setTreeRevealReq] = createSignal<TreeRevealRequest | null>(null);
let treeRevealSeq = 0;

export function revealTreeDir(sessionKey: string, dirPath: string) {
  setTreeRevealReq({ sessionKey, dirPath, seq: ++treeRevealSeq });
}

const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "go",
  "c", "cc", "cpp", "cxx", "h", "hpp", "java", "rb", "swift", "kt", "kts",
  "css", "scss", "sass", "less", "html", "htm", "xhtml", "vue", "svelte",
  "php", "lua", "zig", "ex", "exs", "elm", "clj", "scala", "dart", "r",
  "graphql", "gql", "proto", "nix", "tf", "hcl", "wasm", "wat", "xml",
]);
const TEXT_EXTS = new Set(["md", "markdown", "mdx", "txt", "rst", "adoc", "log"]);
const CONFIG_EXTS = new Set(["toml", "yaml", "yml", "ini", "cfg", "conf", "env", "properties"]);
const SHELL_EXTS = new Set(["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"]);
const DB_EXTS = new Set(["sql", "sqlite", "sqlite3", "db"]);
const SHEET_EXTS = new Set(["csv", "tsv"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);

export function fileIconFor(relPath: string): { kind: string; render: () => JSX.Element } {
  if (isImageRelPath(relPath)) {
    return { kind: "image", render: () => <ImageIcon /> };
  }
  const base = (relPath.split("/").pop() ?? relPath).toLowerCase();
  if (
    base.endsWith(".lock") ||
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "cargo.lock"
  ) {
    return { kind: "lock", render: () => <Lock /> };
  }
  if (base === "dockerfile" || base === "makefile" || base === "justfile") {
    return { kind: "code", render: () => <FileCode2 /> };
  }
  if (base === "license" || base === "readme" || base === "changelog") {
    return { kind: "text", render: () => <FileText /> };
  }
  if (base.startsWith(".env") || base === ".gitignore" || base === ".editorconfig" || base === ".npmrc") {
    return { kind: "config", render: () => <Settings /> };
  }
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext === "json" || ext === "jsonc" || ext === "json5") {
    return { kind: "json", render: () => <FileJson /> };
  }
  if (TEXT_EXTS.has(ext)) {
    return { kind: ext === "md" || ext === "markdown" || ext === "mdx" ? "markdown" : "text", render: () => <FileText /> };
  }
  if (CONFIG_EXTS.has(ext)) {
    return { kind: "config", render: () => <Settings /> };
  }
  if (SHELL_EXTS.has(ext)) {
    return { kind: "shell", render: () => <FileTerminal /> };
  }
  if (DB_EXTS.has(ext)) {
    return { kind: "database", render: () => <Database /> };
  }
  if (SHEET_EXTS.has(ext)) {
    return { kind: "spreadsheet", render: () => <FileSpreadsheet /> };
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return { kind: "archive", render: () => <FileArchive /> };
  }
  if (CODE_EXTS.has(ext)) {
    return { kind: "code", render: () => <FileCode2 /> };
  }
  return { kind: "file", render: () => <File /> };
}

export function fsTarget(client: Live, view: SessionViewSnapshot): FsRpcTarget {
  const summary = client.summary(view.session_key);
  const hostId = summary?.host_id ?? "local";
  const projectRoot = summary?.project_path || view.header.project_cwd || view.header.cwd || "";
  return client.isDraft(view.session_key)
    ? { host_id: hostId, project_root: projectRoot }
    : { session_key: view.session_key };
}

type TreeRow = {
  key: string;
  label: string;
  relPath: string;
  kind: "group" | "dir" | "file" | "symlink" | "error";
  depth: number;
  parentKey: string | null;
  expanded: boolean;
  loading: boolean;
  isWorkspaceRoot?: boolean;
  errorMessage?: string;
  setSize: number;
  posInSet: number;
};

type RawTreeRow = Omit<TreeRow, "setSize" | "posInSet">;
type FilterSearchEntry = { path: string; kind: "file" | "dir" };

const HIDDEN_VCS_DIRS = new Set([".git", ".jj"]);
const WORKSPACES_KEY = "/__workspaces__";
const ROOT_GROUP_KEY = "/__root__";
const VIRTUAL_THRESHOLD = 160;
const ROW_HEIGHT = 26;
const VIRTUAL_OVERSCAN = 12;
const VCS_REFRESH_DEBOUNCE_MS = 120;
const FILTER_SEARCH_DEBOUNCE_MS = 80;

function annotateAriaTreeMeta(list: RawTreeRow[]): TreeRow[] {
  const counts = new Map<string, number>();
  for (const row of list) {
    const group = row.parentKey ?? ROOT_GROUP_KEY;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return list.map((row) => {
    const group = row.parentKey ?? ROOT_GROUP_KEY;
    const posInSet = (seen.get(group) ?? 0) + 1;
    seen.set(group, posInSet);
    return {
      ...row,
      setSize: counts.get(group) ?? 1,
      posInSet,
    };
  });
}

function buildFilteredTreeRows(
  matches: FilterSearchEntry[],
  collapsed: Set<string>,
): TreeRow[] {
  type FilterNode = {
    key: string;
    label: string;
    relPath: string;
    kind: "group" | "dir" | "file";
    isWorkspaceRoot?: boolean;
    children: Map<string, FilterNode>;
  };

  const roots = new Map<string, FilterNode>();
  let workspacesGroup: FilterNode | null = null;

  const ensureChild = (
    parentMap: Map<string, FilterNode>,
    key: string,
    label: string,
    relPath: string,
    kind: "group" | "dir" | "file",
    isWorkspaceRoot?: boolean,
  ): FilterNode => {
    const existing = parentMap.get(key);
    if (existing) {
      if (kind === "dir" && existing.kind === "file") existing.kind = "dir";
      return existing;
    }
    const created: FilterNode = {
      key,
      label,
      relPath,
      kind,
      isWorkspaceRoot,
      children: new Map(),
    };
    parentMap.set(key, created);
    return created;
  };

  for (const item of matches) {
    const clean = item.path.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
    if (!clean) continue;
    const parts = clean.split("/").filter(Boolean);
    if (!parts.length || parts.some((seg) => HIDDEN_VCS_DIRS.has(seg))) continue;

    if (parts[0] === ".workspaces") {
      if (!workspacesGroup) {
        workspacesGroup = {
          key: WORKSPACES_KEY,
          label: "Workspaces",
          relPath: ".workspaces",
          kind: "group",
          children: new Map(),
        };
      }
      let curMap = workspacesGroup.children;
      for (let i = 1; i < parts.length; i += 1) {
        const rel = parts.slice(0, i + 1).join("/");
        const isLast = i === parts.length - 1;
        const nodeKind: "dir" | "file" = isLast ? item.kind : "dir";
        const node = ensureChild(curMap, rel, parts[i], rel, nodeKind, i === 1);
        curMap = node.children;
      }
      continue;
    }

    let curMap = roots;
    for (let i = 0; i < parts.length; i += 1) {
      const rel = parts.slice(0, i + 1).join("/");
      const isLast = i === parts.length - 1;
      const nodeKind: "dir" | "file" = isLast ? item.kind : "dir";
      const node = ensureChild(curMap, rel, parts[i], rel, nodeKind);
      curMap = node.children;
    }
  }

  const sortNodes = (map: Map<string, FilterNode>): FilterNode[] =>
    Array.from(map.values()).sort((a, b) => {
      const aDir = a.kind === "dir" || a.kind === "group" ? 0 : 1;
      const bDir = b.kind === "dir" || b.kind === "group" ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    });

  const out: RawTreeRow[] = [];
  const walk = (nodes: FilterNode[], depth: number, parentKey: string | null) => {
    for (const node of nodes) {
      const expandable = node.kind === "dir" || node.kind === "group";
      const isOpen = expandable && !collapsed.has(node.key);
      out.push({
        key: node.key,
        label: node.label,
        relPath: node.relPath,
        kind: node.kind,
        depth,
        parentKey,
        expanded: isOpen,
        loading: false,
        isWorkspaceRoot: node.isWorkspaceRoot,
      });
      if (isOpen && node.children.size > 0) {
        walk(sortNodes(node.children), depth + 1, node.key);
      }
    }
  };

  walk(sortNodes(roots), 0, null);
  if (workspacesGroup && workspacesGroup.children.size > 0) {
    walk([workspacesGroup], 0, null);
  }
  return annotateAriaTreeMeta(out);
}

function formatFolderError(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("permission denied") || lower.includes("eacces") || lower.includes("eperm")) {
    return "Permission denied";
  }
  if (lower.includes("not found") || lower.includes("enoent")) {
    return "Folder not found";
  }
  return "Couldn't read folder";
}
function formatActionError(action: string, err: unknown): string {
  const detail = formatError(err, "");
  return detail ? `${action}: ${detail}` : action;
}

const savedTreeState = new Map<
  string,
  { expanded: Map<string, boolean>; selectedKey: string | null; scrollTop: number }
>();

const vcsStatusCache = new Map<string, Map<string, VcsBadgeCode>>();

export function FileTree(p: {
  client: Live;
  view: SessionViewSnapshot;
  onOpenFile: (relPath: string, opts?: { pin?: boolean }) => void;
}) {
  const getTargetInfo = () => {
    const summary = p.client.summary(p.view.session_key);
    const hostId = summary?.host_id ?? "local";
    const projectRoot = summary?.project_path || p.view.header.project_cwd || p.view.header.cwd || "";
    const target: FsRpcTarget = p.client.isDraft(p.view.session_key)
      ? { host_id: hostId, project_root: projectRoot }
      : { session_key: p.view.session_key };
    return { sig: `${p.view.session_key}\0${hostId}\0${projectRoot}`, hostId, projectRoot, target };
  };
  const initialSig = getTargetInfo().sig;
  const initialSaved = savedTreeState.get(initialSig);
  const [entriesByDir, setEntriesByDir] = createSignal<Map<string, FsEntry[]>>(new Map());
  const [expanded, setExpanded] = createSignal<Map<string, boolean>>(
    initialSaved ? new Map(initialSaved.expanded) : new Map([[WORKSPACES_KEY, true]]),
  );
  const [loadingDirs, setLoadingDirs] = createSignal<Set<string>>(new Set());
  const [dirErrors, setDirErrors] = createSignal<Map<string, string>>(new Map());
  const [selectedKey, setSelectedKey] = createSignal<string | null>(
    initialSaved?.selectedKey ?? null,
  );
  const [scrollTop, setScrollTop] = createSignal<number>(initialSaved?.scrollTop ?? 0);
  const [viewportHeight, setViewportHeight] = createSignal<number>(420);
  const [hasWorkspaces, setHasWorkspaces] = createSignal(false);
  const [remoteUnsupported, setRemoteUnsupported] = createSignal(false);
  const [rootError, setRootError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [watchId, setWatchId] = createSignal<string | null>(null);
  const [watchPaused, setWatchPaused] = createSignal(false);
  const [watchPausedReason, setWatchPausedReason] = createSignal("");
  const [watchRetrySeq, setWatchRetrySeq] = createSignal(0);
  const [filterQuery, setFilterQuery] = createSignal("");
  const [filterStatus, setFilterStatus] = createSignal<"idle" | "searching" | "ready" | "error">("idle");
  const [filterError, setFilterError] = createSignal("");
  const [filterResults, setFilterResults] = createSignal<FilterSearchEntry[] | null>(null);
  const [filterCollapsed, setFilterCollapsed] = createSignal<Set<string>>(new Set());
  const [filterRetrySeq, setFilterRetrySeq] = createSignal(0);
  const [vcsStatusByPath, setVcsStatusByPath] = createSignal<Map<string, VcsBadgeCode>>(
    new Map(vcsStatusCache.get(initialSig) ?? []),
  );
  const [vcsStatusError, setVcsStatusError] = createSignal("");
  const [ctxMenu, setCtxMenu] = createSignal<{
    x: number;
    y: number;
    relPath: string;
    kind: TreeRow["kind"];
  } | null>(null);

  let treeEl: HTMLDivElement | undefined;
  let filterInputEl: HTMLInputElement | undefined;
  let loadSeq = 0;
  let pendingRootRestore: { seq: number; restoreScroll: boolean } | null = null;
  const dirFetchGen = new Map<string, number>();
  let vcsSeq = 0;
  let filterSeq = 0;
  let filterDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let filterInFlight = false;
  let pendingFilterRefresh = false;
  let activeFilterParams: {
    seq: number;
    q: string;
    info: ReturnType<typeof getTargetInfo>;
  } | null = null;
  let vcsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let vcsInFlight = false;
  let vcsPending = false;
  let disposed = false;
  let pendingRestoreScrollTop: number | null = initialSaved?.scrollTop ?? null;

  const targetSig = createMemo(getTargetInfo);
  const isRemote = () => targetSig().hostId !== "local";

  function clearVcsRefreshTimer() {
    if (vcsRefreshTimer !== null) {
      clearTimeout(vcsRefreshTimer);
      vcsRefreshTimer = null;
    }
  }

  onCleanup(() => {
    disposed = true;
    vcsSeq += 1;
    vcsPending = false;
    clearVcsRefreshTimer();
  });

  function persistTreeState(nextScrollTop?: number) {
    const sig = untrack(() => targetSig().sig);
    const existing = savedTreeState.get(sig);
    savedTreeState.set(sig, {
      expanded: untrack(() => expanded()),
      selectedKey: untrack(() => selectedKey()),
      scrollTop: nextScrollTop ?? existing?.scrollTop ?? untrack(() => scrollTop()),
    });
  }

  function restoreSavedScrollTop(targetScroll: number, seq: number) {
    if (targetScroll <= 0) {
      pendingRestoreScrollTop = null;
      return;
    }
    requestAnimationFrame(() => {
      if (seq !== loadSeq || !treeEl) return;
      treeEl.scrollTop = targetScroll;
      setScrollTop(treeEl.scrollTop);
      pendingRestoreScrollTop = null;
    });
  }

  function absPathFor(relPath: string): string {
    const root = targetSig().projectRoot.replace(/\/+$/, "");
    if (!relPath) return root;
    return root ? `${root}/${relPath}` : relPath;
  }

  const watchedPaths = createMemo<string[]>(() => {
    const exp = expanded();
    const map = entriesByDir();
    const set = new Set<string>([""]);
    if (hasWorkspaces() && exp.get(WORKSPACES_KEY) !== false) set.add(".workspaces");
    for (const [key, isOpen] of exp.entries()) {
      if (isOpen && key !== WORKSPACES_KEY && key !== ".workspaces" && map.has(key)) {
        set.add(key);
      }
    }
    return Array.from(set).sort();
  });

  function isStaleDescendant(dir: string, key: string, liveChildDirs: Set<string>): boolean {
    if (key === "" || key === WORKSPACES_KEY || key === dir) return false;
    if (dir === "") {
      const slash = key.indexOf("/");
      const directChild = slash === -1 ? key : key.slice(0, slash);
      return !liveChildDirs.has(directChild);
    }
    const prefix = `${dir}/`;
    if (!key.startsWith(prefix)) return false;
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf("/");
    const directChild = slash === -1 ? key : `${prefix}${rest.slice(0, slash)}`;
    return !liveChildDirs.has(directChild);
  }

  async function fetchDir(relPath: string, seq: number): Promise<FsEntry[] | null> {
    if (seq !== loadSeq) return null;
    const gen = (dirFetchGen.get(relPath) ?? 0) + 1;
    dirFetchGen.set(relPath, gen);
    const isCurrent = () => seq === loadSeq && dirFetchGen.get(relPath) === gen;

    setLoadingDirs((prev) => {
      if (prev.has(relPath)) return prev;
      const next = new Set(prev);
      next.add(relPath);
      return next;
    });
    try {
      const res = await p.client.call({ type: "fs_list", ...targetSig().target, rel_path: relPath });
      if (!isCurrent()) return null;
      if (relPath === "") setRootError("");
      const liveChildDirs = new Set(
        res.entries.filter((e) => e.kind === "dir").map((e) => e.rel_path),
      );
      setEntriesByDir((prev) => {
        const next = new Map<string, FsEntry[]>();
        for (const [k, v] of prev.entries()) {
          if (!isStaleDescendant(relPath, k, liveChildDirs)) next.set(k, v);
        }
        next.set(relPath, res.entries);
        return next;
      });
      setExpanded((prev) => {
        let changed = false;
        const next = new Map<string, boolean>();
        for (const [k, v] of prev.entries()) {
          if (isStaleDescendant(relPath, k, liveChildDirs)) changed = true;
          else next.set(k, v);
        }
        return changed ? next : prev;
      });
      setDirErrors((prev) => {
        let changed = false;
        const next = new Map<string, string>();
        for (const [k, v] of prev.entries()) {
          if (k === relPath || isStaleDescendant(relPath, k, liveChildDirs)) changed = true;
          else next.set(k, v);
        }
        return changed ? next : prev;
      });
      return res.entries;
    } catch (err) {
      if (!isCurrent()) return null;
      if (isUnsupportedRemoteError(err)) setRemoteUnsupported(true);
      else if (relPath === "") setRootError(formatError(err));
      else {
        setDirErrors((prev) => {
          const next = new Map(prev);
          next.set(relPath, formatError(err));
          return next;
        });
      }
      return null;
    } finally {
      if (isCurrent()) {
        setLoadingDirs((prev) => {
          if (!prev.has(relPath)) return prev;
          const next = new Set(prev);
          next.delete(relPath);
          return next;
        });
      }
    }
  }

  async function fetchVcsStatus() {
    if (disposed) return;
    const info = untrack(targetSig);
    const sessionKey = p.view.session_key;
    if (p.client.isDraft(sessionKey) || remoteUnsupported()) {
      vcsStatusCache.delete(info.sig);
      setVcsStatusByPath(new Map());
      setVcsStatusError("");
      return;
    }
    const seq = ++vcsSeq;
    try {
      const res = await p.client.call({
        type: "get_vcs_status",
        session_key: sessionKey,
      });
      if (disposed || seq !== vcsSeq || info.sig !== untrack(targetSig).sig) return;
      const next = new Map<string, VcsBadgeCode>();
      for (const f of res?.files ?? []) {
        const rawStatus = String(f.status ?? "").toLowerCase();
        const code: VcsBadgeCode =
          rawStatus === "added"
            ? "A"
            : rawStatus === "deleted"
              ? "D"
              : rawStatus === "untracked"
                ? "U"
                : "M";
        if (f.path) next.set(f.path, code);
      }
      vcsStatusCache.set(info.sig, next);
      setVcsStatusByPath(next);
      setVcsStatusError("");
    } catch (err) {
      if (disposed || seq !== vcsSeq || info.sig !== untrack(targetSig).sig) return;
      vcsStatusCache.delete(info.sig);
      setVcsStatusByPath(new Map());
      setVcsStatusError(formatActionError("VCS status unavailable", err));
    }
  }

  function runCoalescedVcsRefresh() {
    if (disposed) return;
    if (vcsInFlight) {
      vcsPending = true;
      return;
    }
    vcsInFlight = true;
    void fetchVcsStatus().finally(() => {
      vcsInFlight = false;
      if (disposed) {
        vcsPending = false;
        return;
      }
      if (vcsPending) {
        vcsPending = false;
        runCoalescedVcsRefresh();
      }
    });
  }

  function scheduleVcsStatusRefresh(delayMs = VCS_REFRESH_DEBOUNCE_MS) {
    if (disposed) return;
    clearVcsRefreshTimer();
    vcsRefreshTimer = setTimeout(() => {
      vcsRefreshTimer = null;
      if (disposed) return;
      runCoalescedVcsRefresh();
    }, delayMs);
  }

  function clearFilterDebounceTimer() {
    if (filterDebounceTimer !== null) {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = null;
    }
  }

  function executeFilterSearch(params: {
    seq: number;
    q: string;
    info: ReturnType<typeof getTargetInfo>;
  }) {
    filterInFlight = true;
    const req = p.client.isDraft(p.view.session_key)
      ? p.client.call({
          type: "search_project_files",
          host_id: params.info.hostId,
          project_path: params.info.projectRoot,
          query: params.q,
          limit: 200,
        })
      : p.client.call({
          type: "search_session_files",
          session_key: p.view.session_key,
          query: params.q,
          limit: 200,
        });
    void req
      .then((res) => {
        if (params.seq !== filterSeq) return;
        if (res?.unavailable) {
          setFilterError(res.unavailable_reason || "File search is unavailable on this host");
          setFilterResults([]);
          setFilterStatus("error");
          return;
        }
        if (!Array.isArray(res?.entries)) {
          setFilterResults(null);
          setFilterStatus("ready");
          return;
        }
        const matches: FilterSearchEntry[] = [];
        for (const entry of res.entries) {
          if (entry.kind !== "file" && entry.kind !== "dir") continue;
          const clean = entry.path.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
          if (!clean) continue;
          const segs = clean.split("/");
          if (segs.some((s) => HIDDEN_VCS_DIRS.has(s))) continue;
          matches.push({ path: clean, kind: entry.kind });
        }
        setFilterResults(matches);
        setFilterStatus("ready");
      })
      .catch((err) => {
        if (params.seq !== filterSeq) return;
        setFilterError(formatActionError("Couldn't search files", err));
        setFilterResults([]);
        setFilterStatus("error");
      })
      .finally(() => {
        if (params.seq !== filterSeq) return;
        filterInFlight = false;
        if (pendingFilterRefresh) {
          pendingFilterRefresh = false;
          if (activeFilterParams && activeFilterParams.seq === params.seq) {
            executeFilterSearch(activeFilterParams);
          }
        }
      });
  }

  function scheduleFilterRefresh(immediate = false) {
    const current = activeFilterParams;
    if (!current || current.seq !== filterSeq) return;
    if (filterInFlight) {
      pendingFilterRefresh = true;
      return;
    }
    if (filterDebounceTimer !== null) {
      if (immediate) {
        clearFilterDebounceTimer();
        executeFilterSearch(current);
      }
      return;
    }
    if (immediate) {
      executeFilterSearch(current);
      return;
    }
    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null;
      if (!activeFilterParams || activeFilterParams.seq !== current.seq) return;
      executeFilterSearch(activeFilterParams);
    }, FILTER_SEARCH_DEBOUNCE_MS);
  }

  async function reconcileAfterRootFetch(rootEntries: FsEntry[], seq: number) {
    if (seq !== loadSeq) return;
    const wsDir = rootEntries.find((e) => e.name === ".workspaces" && e.kind === "dir");
    setHasWorkspaces(!!wsDir);
    const restore = pendingRootRestore?.seq === seq ? pendingRootRestore : null;
    if (restore) pendingRootRestore = null;
    const exp = untrack(() => expanded());
    const existingEntries = untrack(() => entriesByDir());
    const loading = untrack(() => loadingDirs());
    const subLoads: Promise<unknown>[] = [];
    if (wsDir && exp.get(WORKSPACES_KEY) !== false) {
      subLoads.push(fetchDir(".workspaces", seq));
    }
    for (const [key, isOpen] of exp.entries()) {
      if (!isOpen || key === WORKSPACES_KEY || key === ".workspaces") continue;
      if (restore || (!existingEntries.has(key) && !loading.has(key))) {
        subLoads.push(fetchDir(key, seq));
      }
    }
    if (subLoads.length > 0) {
      await Promise.all(subLoads);
    }
    if (seq !== loadSeq) return;
    if (restore?.restoreScroll && pendingRestoreScrollTop !== null) {
      restoreSavedScrollTop(pendingRestoreScrollTop, seq);
    }
  }

  async function loadRoot(preserveExpanded = false) {
    const seq = ++loadSeq;
    dirFetchGen.clear();
    pendingRootRestore = { seq, restoreScroll: !preserveExpanded };
    const sig = targetSig().sig;
    const saved = savedTreeState.get(sig);
    const nextExpanded = preserveExpanded
      ? untrack(() => expanded())
      : saved
        ? new Map(saved.expanded)
        : new Map<string, boolean>([[WORKSPACES_KEY, true]]);
    setRemoteUnsupported(false);
    setRootError("");
    setActionError("");
    setLoadingDirs(new Set<string>());
    setDirErrors(new Map());
    if (!preserveExpanded) {
      clearVcsRefreshTimer();
      vcsSeq += 1;
      vcsPending = false;
      setEntriesByDir(new Map());
      setExpanded(nextExpanded);
      setSelectedKey(saved?.selectedKey ?? null);
      setHasWorkspaces(false);
      const cachedVcs = vcsStatusCache.get(sig);
      setVcsStatusByPath(cachedVcs ? new Map(cachedVcs) : new Map());
      setVcsStatusError("");
      pendingRestoreScrollTop = saved?.scrollTop ?? 0;
      setScrollTop(saved?.scrollTop ?? 0);
    } else {
      scheduleFilterRefresh(true);
    }
    runCoalescedVcsRefresh();
    const rootEntries = await fetchDir("", seq);
    if (seq !== loadSeq || !rootEntries) return;
    await reconcileAfterRootFetch(rootEntries, seq);
  }

  createEffect(() => {
    const req = treeRevealReq();
    if (!req || req.sessionKey !== p.view.session_key || !req.dirPath) return;
    const parts = req.dirPath.split("/").filter(Boolean);
    if (!parts.length) return;
    const seq = loadSeq;
    const prefixes: string[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      prefixes.push(parts.slice(0, i + 1).join("/"));
    }
    const prevExp = untrack(() => expanded());
    const newlyOpened = new Set<string>();
    if (parts[0] === ".workspaces" && prevExp.get(WORKSPACES_KEY) === false) {
      newlyOpened.add(".workspaces");
    }
    for (const pref of prefixes) {
      if (!prevExp.get(pref)) newlyOpened.add(pref);
    }
    setExpanded((prev) => {
      const next = new Map(prev);
      if (parts[0] === ".workspaces") next.set(WORKSPACES_KEY, true);
      for (const pref of prefixes) next.set(pref, true);
      return next;
    });
    for (const pref of prefixes) {
      if (
        newlyOpened.has(pref) ||
        ((!untrack(() => entriesByDir()).has(pref) || untrack(() => dirErrors()).has(pref)) &&
          !untrack(() => loadingDirs()).has(pref))
      ) {
        void fetchDir(pref, seq);
      }
    }
    selectRow(req.dirPath);
  });

  createEffect(() => {
    targetSig().sig;
    void loadRoot(false);
  });

  createEffect(() => {
    const sig = targetSig().sig;
    const exp = expanded();
    const sel = selectedKey();
    const prev = savedTreeState.get(sig);
    savedTreeState.set(sig, {
      expanded: exp,
      selectedKey: sel,
      scrollTop: prev?.scrollTop ?? untrack(() => scrollTop()),
    });
  });

  createEffect(() => {
    const q = filterQuery().trim();
    const info = targetSig();
    const unsupported = remoteUnsupported();
    filterRetrySeq();

    clearFilterDebounceTimer();
    filterInFlight = false;
    pendingFilterRefresh = false;
    activeFilterParams = null;

    if (!q) {
      filterSeq += 1;
      setFilterStatus("idle");
      setFilterError("");
      setFilterResults(null);
      setFilterCollapsed(new Set<string>());
      return;
    }

    if (unsupported || !info.projectRoot) {
      filterSeq += 1;
      setFilterStatus("ready");
      setFilterError("");
      setFilterResults(null);
      return;
    }

    const seq = ++filterSeq;
    const params = { seq, q, info };
    activeFilterParams = params;
    setFilterError("");
    setFilterStatus("searching");
    setFilterResults(null);
    setFilterCollapsed(new Set<string>());

    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null;
      if (seq !== filterSeq) return;
      executeFilterSearch(params);
    }, FILTER_SEARCH_DEBOUNCE_MS);

    onCleanup(() => {
      clearFilterDebounceTimer();
      if (activeFilterParams?.seq === seq) {
        filterSeq += 1;
        filterInFlight = false;
        pendingFilterRefresh = false;
        activeFilterParams = null;
      }
    });
  });

  async function refreshWatchedDir(dir: string) {
    const seq = loadSeq;
    const entries = await fetchDir(dir, seq);
    if (seq !== loadSeq || !entries) return;
    if (dir === "") {
      await reconcileAfterRootFetch(entries, seq);
    }
  }

  let prevBridgeState: BridgeConnectionState | undefined;
  createEffect(() => {
    const state = p.client.bridgeState?.();
    if (!state) return;
    if (prevBridgeState && prevBridgeState !== "connected" && state === "connected") {
      setWatchRetrySeq((n) => n + 1);
      void loadRoot(true);
    }
    prevBridgeState = state;
  });

  createEffect(() => {
    const info = targetSig();
    watchRetrySeq();
    setWatchPaused(false);
    setWatchPausedReason("");
    if (remoteUnsupported() || !info.projectRoot) { setWatchId(null); return; }
    let disposed = false, activeId: string | null = null, sub: StreamSubscription | null = null;
    void (async () => {
      let streamClosed = false;
      try {
        const res = await p.client.call({
          type: "fs_watch_start",
          ...info.target,
          paths: untrack(watchedPaths),
        });
        if (disposed) {
          void p.client.call({ type: "fs_watch_stop", watch_id: res.watch_id }).catch(() => {});
          return;
        }
        activeId = res.watch_id;
        const nextSub = subscribeStream(res.stream_name, (frame) => {
          if (disposed || streamClosed) return;
          if (frame.kind === "closed") {
            streamClosed = true;
            const closedId = activeId;
            const activeSub = sub;
            activeId = null;
            sub = null;
            activeSub?.unsubscribe();
            setWatchId((cur) => (cur === closedId ? null : cur));
            setWatchPausedReason(typeof frame.reason === "string" ? frame.reason.trim() : "");
            setWatchPaused(true);
            return;
          }
          if (frame.kind === "overflow") return void loadRoot(true);
          if (frame.kind !== "json") return;
          const ev = frame.data as FsWatchEvent | null;
          if (!ev || ev.kind === "rescan" || !Array.isArray(ev.paths) || ev.paths.length === 0) return void loadRoot(true);
          const dirs = new Set<string>(), exp = untrack(() => expanded());
          for (const rel of ev.paths) {
            const slash = rel.lastIndexOf("/");
            const parent = slash === -1 ? "" : rel.slice(0, slash);
            if (parent === "" || (parent === ".workspaces" && exp.get(WORKSPACES_KEY) !== false) || exp.get(parent)) dirs.add(parent);
            if (exp.get(rel)) dirs.add(rel);
          }
          for (const dir of dirs) void refreshWatchedDir(dir);
          if (dirs.size > 0 || ev.paths.length > 0) scheduleVcsStatusRefresh();
          if (
            ev.paths.some(
              (rel) => !rel.split("/").some((s) => HIDDEN_VCS_DIRS.has(s)),
            )
          ) {
            scheduleFilterRefresh();
          }
        });
        if (streamClosed) {
          nextSub.unsubscribe();
          return;
        }
        sub = nextSub;
        if (nextSub.ready) {
          await nextSub.ready;
          if (disposed) {
            nextSub.unsubscribe();
            if (sub === nextSub) sub = null;
            const cleanupId = activeId;
            activeId = null;
            if (cleanupId) {
              setWatchId((cur) => (cur === cleanupId ? null : cur));
              void p.client.call({ type: "fs_watch_stop", watch_id: cleanupId }).catch(() => {});
            }
            return;
          }
          if (streamClosed) {
            nextSub.unsubscribe();
            if (sub === nextSub) sub = null;
            return;
          }
        }
        setWatchId(res.watch_id);
        setWatchPaused(false);
        setWatchPausedReason("");
      } catch (err) {
        const activeSub = sub;
        sub = null;
        activeSub?.unsubscribe();
        const failedId = activeId;
        activeId = null;
        if (failedId) {
          setWatchId((cur) => (cur === failedId ? null : cur));
          void p.client.call({ type: "fs_watch_stop", watch_id: failedId }).catch(() => {});
        }
        if (disposed || streamClosed) return;
        if (!isUnsupportedRemoteError(err)) {
          setWatchPausedReason(formatError(err, ""));
          setWatchPaused(true);
        }
      }
    })();
    onCleanup(() => {
      disposed = true;
      sub?.unsubscribe();
      sub = null;
      const cleanupId = activeId;
      activeId = null;
      setWatchId((cur) => (cur === cleanupId ? null : cur));
      if (cleanupId) void p.client.call({ type: "fs_watch_stop", watch_id: cleanupId }).catch(() => {});
    });
  });

  createEffect(() => {
    const id = watchId(), paths = watchedPaths();
    if (!id) return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void p.client.call({ type: "fs_watch_update", watch_id: id, paths }).catch((err) => {
      if (cancelled) return;
      console.warn("fs_watch_update failed:", err);
      if (!isUnsupportedRemoteError(err)) {
        setWatchPausedReason(formatError(err, ""));
        setWatchPaused(true);
      }
    });
  });

  const vcsDirtyDirs = createMemo<Set<string>>(() => {
    const dirs = new Set<string>();
    for (const rel of vcsStatusByPath().keys()) {
      let slash = rel.lastIndexOf("/");
      while (slash > 0) {
        const parent = rel.slice(0, slash);
        dirs.add(parent);
        if (parent === ".workspaces") dirs.add(WORKSPACES_KEY);
        slash = parent.lastIndexOf("/");
      }
    }
    return dirs;
  });

  const rows = createMemo<TreeRow[]>(() => {
    const q = filterQuery().trim().toLowerCase();
    const remoteMatches = filterResults();
    if (q) {
      if (filterStatus() === "searching" || filterStatus() === "error") {
        return [];
      }
      if (remoteMatches !== null) {
        return buildFilteredTreeRows(remoteMatches, filterCollapsed());
      }
    }

    const map = entriesByDir(), exp = expanded(), loading = loadingDirs(), errors = dirErrors();
    const out: RawTreeRow[] = [];
    const pushDirError = (dirPath: string, depth: number, parentKey: string) => {
      const msg = errors.get(dirPath);
      if (!msg || loading.has(dirPath)) return false;
      out.push({
        key: `err:${dirPath}`,
        label: formatFolderError(msg),
        relPath: dirPath,
        kind: "error",
        depth,
        parentKey,
        expanded: false,
        loading: false,
        errorMessage: msg,
      });
      return true;
    };
    const walk = (dirPath: string, depth: number, parentKey: string | null, skipWs: boolean) => {
      if (dirPath !== "" && parentKey && pushDirError(dirPath, depth, parentKey)) return;
      for (const entry of map.get(dirPath) ?? []) {
        if (HIDDEN_VCS_DIRS.has(entry.name) || (skipWs && entry.name === ".workspaces")) continue;
        const isOpen = entry.kind === "dir" && !!exp.get(entry.rel_path);
        out.push({
          key: entry.rel_path, label: entry.name, relPath: entry.rel_path,
          kind: entry.kind, depth, parentKey, expanded: isOpen, loading: loading.has(entry.rel_path),
        });
        if (isOpen) walk(entry.rel_path, depth + 1, entry.rel_path, false);
      }
    };
    walk("", 0, null, true);
    if (hasWorkspaces()) {
      const wsOpen = !!exp.get(WORKSPACES_KEY);
      out.push({
        key: WORKSPACES_KEY, label: "Workspaces", relPath: ".workspaces",
        kind: "group", depth: 0, parentKey: null, expanded: wsOpen, loading: loading.has(".workspaces"),
      });
      if (wsOpen && !pushDirError(".workspaces", 1, WORKSPACES_KEY)) {
        for (const ws of (map.get(".workspaces") ?? []).filter((e) => e.kind === "dir" && !HIDDEN_VCS_DIRS.has(e.name))) {
          const isOpen = !!exp.get(ws.rel_path);
          out.push({
            key: ws.rel_path, label: ws.name, relPath: ws.rel_path, kind: "dir",
            depth: 1, parentKey: WORKSPACES_KEY, expanded: isOpen, loading: loading.has(ws.rel_path),
            isWorkspaceRoot: true,
          });
          if (isOpen) walk(ws.rel_path, 2, ws.rel_path, false);
        }
      }
    }

    if (!q) return annotateAriaTreeMeta(out);

    const byKey = new Map<string, RawTreeRow>();
    for (const r of out) byKey.set(r.key, r);
    const keep = new Set<string>();
    for (const r of out) {
      if (r.kind === "error") continue;
      if (r.label.toLowerCase().includes(q) || r.relPath.toLowerCase().includes(q)) {
        keep.add(r.key);
        let parent = r.parentKey;
        while (parent) {
          keep.add(parent);
          parent = byKey.get(parent)?.parentKey ?? null;
        }
      }
    }
    return annotateAriaTreeMeta(out.filter((r) => keep.has(r.key)));
  });

  const isVirtualized = createMemo(() => rows().length > VIRTUAL_THRESHOLD);

  const virtualWindow = createMemo(() => {
    const list = rows();
    if (list.length <= VIRTUAL_THRESHOLD) {
      return { start: 0, end: list.length, topPad: 0, bottomPad: 0, slice: list };
    }
    const top = Math.max(0, scrollTop());
    const vh = Math.max(ROW_HEIGHT, viewportHeight());
    const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - VIRTUAL_OVERSCAN);
    const visibleCount = Math.ceil(vh / ROW_HEIGHT);
    const end = Math.min(list.length, start + visibleCount + VIRTUAL_OVERSCAN * 2);
    return {
      start,
      end,
      topPad: start * ROW_HEIGHT,
      bottomPad: Math.max(0, (list.length - end) * ROW_HEIGHT),
      slice: list.slice(start, end),
    };
  });

  const stickyAncestors = createMemo<TreeRow[]>(() => {
    const top = scrollTop();
    if (top <= 4) return [];
    const list = rows();
    if (!list.length) return [];

    let topIdx = Math.min(list.length - 1, Math.max(0, Math.floor(top / ROW_HEIGHT)));
    if (!isVirtualized() && treeEl) {
      const rowEls = treeEl.querySelectorAll<HTMLElement>("[data-tree-key]");
      for (let i = 0; i < rowEls.length; i += 1) {
        const el = rowEls[i];
        if (el.offsetTop + el.offsetHeight > top + 2) {
          const key = el.getAttribute("data-tree-key");
          const found = key ? list.findIndex((r) => r.key === key) : -1;
          if (found >= 0) topIdx = found;
          break;
        }
      }
    }

    const topRow = list[topIdx];
    if (!topRow || !topRow.parentKey) return [];
    const byKey = new Map<string, TreeRow>();
    for (const r of list) byKey.set(r.key, r);
    const chain: TreeRow[] = [];
    let cur: string | null = topRow.parentKey;
    while (cur) {
      const parent = byKey.get(cur);
      if (!parent) break;
      chain.push(parent);
      cur = parent.parentKey;
    }
    chain.reverse();
    return chain;
  });

  createEffect(() => {
    const el = treeEl;
    if (!el) return;
    setViewportHeight(el.clientHeight || 420);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    });
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  });

  function collapseAll() {
    if (filterQuery().trim() && filterResults() !== null) {
      const next = new Set<string>();
      for (const r of rows()) {
        if (r.kind === "dir" || r.kind === "group") next.add(r.key);
      }
      setFilterCollapsed(next);
      return;
    }
    setExpanded(new Map());
  }

  function selectRow(key: string) {
    setSelectedKey(key);
    if (isVirtualized() && treeEl) {
      const idx = rows().findIndex((r) => r.key === key);
      if (idx >= 0) {
        const rowTop = idx * ROW_HEIGHT;
        const rowBottom = rowTop + ROW_HEIGHT;
        const viewTop = treeEl.scrollTop;
        const viewBottom = viewTop + (treeEl.clientHeight || viewportHeight());
        if (rowTop < viewTop) {
          treeEl.scrollTop = rowTop;
          setScrollTop(treeEl.scrollTop);
          persistTreeState(treeEl.scrollTop);
        } else if (rowBottom > viewBottom) {
          treeEl.scrollTop = Math.max(0, rowBottom - (treeEl.clientHeight || viewportHeight()));
          setScrollTop(treeEl.scrollTop);
          persistTreeState(treeEl.scrollTop);
        }
      }
      return;
    }
    requestAnimationFrame(() => {
      treeEl?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function scrollToRow(key: string) {
    setSelectedKey(key);
    treeEl?.focus({ preventScroll: true });
    if (isVirtualized() && treeEl) {
      const idx = rows().findIndex((r) => r.key === key);
      if (idx >= 0) {
        treeEl.scrollTop = idx * ROW_HEIGHT;
        setScrollTop(treeEl.scrollTop);
        persistTreeState(treeEl.scrollTop);
      }
      return;
    }
    requestAnimationFrame(() => {
      const el = treeEl?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`);
      if (el && treeEl) {
        treeEl.scrollTop = Math.max(0, el.offsetTop - 4);
        setScrollTop(treeEl.scrollTop);
        persistTreeState(treeEl.scrollTop);
      }
    });
  }

  function setDirExpanded(row: TreeRow, open: boolean) {
    if (filterQuery().trim() && filterResults() !== null) {
      setFilterCollapsed((prev) => {
        const next = new Set(prev);
        if (open) next.delete(row.key);
        else next.add(row.key);
        return next;
      });
      return;
    }
    const wasOpen = !!untrack(() => expanded()).get(row.key);
    setExpanded((prev) => {
      const next = new Map(prev);
      next.set(row.key, open);
      return next;
    });
    if (open) {
      const dir = row.kind === "group" ? ".workspaces" : row.relPath;
      if (!wasOpen || ((!entriesByDir().has(dir) || dirErrors().has(dir)) && !loadingDirs().has(dir))) {
        void fetchDir(dir, loadSeq);
      }
    }
  }

  function onTreeKeyDown(e: KeyboardEvent) {
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    const list = rows();
    if (!list.length) return;
    const idx = selectedKey() ? list.findIndex((r) => r.key === selectedKey()) : -1;
    const cur = idx >= 0 ? list[idx] : undefined;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      selectRow(list[Math.min(list.length - 1, idx < 0 ? 0 : idx + 1)].key);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      selectRow(list[idx <= 0 ? 0 : idx - 1].key);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectRow(list[0].key);
    } else if (e.key === "End") {
      e.preventDefault();
      selectRow(list[list.length - 1].key);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (!cur) return selectRow(list[0].key);
      if (cur.kind === "dir" || cur.kind === "group") {
        if (!cur.expanded) setDirExpanded(cur, true);
        else if (idx + 1 < list.length && list[idx + 1].parentKey === cur.key) selectRow(list[idx + 1].key);
      }
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (!cur) return;
      if ((cur.kind === "dir" || cur.kind === "group") && cur.expanded) setDirExpanded(cur, false);
      else if (cur.parentKey) selectRow(cur.parentKey);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!cur) return selectRow(list[0].key);
      if (cur.kind === "error") void fetchDir(cur.relPath, loadSeq);
      else if (cur.kind === "dir" || cur.kind === "group") setDirExpanded(cur, !cur.expanded);
      else p.onOpenFile(cur.relPath, { pin: e.shiftKey });
    }
  }

  const rootName = () => {
    const r = targetSig().projectRoot.replace(/\/+$/, "");
    return r.split("/").filter(Boolean).at(-1) || r || "Project";
  };

  return (
    <div class="file-tree-pane" data-files-pane>
      <div class="file-bar ft-head">
        <span class="file-path mono truncate" title={targetSig().projectRoot}>{rootName()}</span>
        <div class="ft-head-actions">
          <button
            type="button"
            class="ft-refresh"
            data-ft-collapse-all
            title="Collapse all folders"
            aria-label="Collapse all folders"
            onClick={collapseAll}
          >
            <ChevronsDownUp />
          </button>
          <button type="button" class="ft-refresh" title="Refresh files" aria-label="Refresh files" onClick={() => void loadRoot(true)}>
            <RefreshCw />
          </button>
        </div>
      </div>
      <Show
        when={!remoteUnsupported()}
        fallback={<div class="fs-notice" data-fs-remote-notice><p class="muted">Not available over SSH yet</p></div>}
      >
        <Show
          when={!rootError()}
          fallback={<div class="fs-notice" data-fs-error><p class="error">{rootError()}</p><button type="button" onClick={() => void loadRoot(false)}>Retry</button></div>}
        >
          <div class="ft-filter-bar">
            <Search class="ft-filter-icon" aria-hidden="true" />
            <input
              ref={filterInputEl}
              type="text"
              class="ft-filter-input"
              data-ft-filter
              placeholder="Filter files…"
              aria-label="Filter files"
              value={filterQuery()}
              onInput={(e) => setFilterQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterQuery()) {
                  e.preventDefault();
                  e.stopPropagation();
                  setFilterQuery("");
                  return;
                }
                if (e.key === "ArrowDown") {
                  const list = rows();
                  if (list.length === 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const target =
                    (filterQuery().trim()
                      ? list.find((r) => r.kind === "file" || r.kind === "symlink")
                      : undefined) ?? list[0];
                  selectRow(target.key);
                  treeEl?.focus({ preventScroll: true });
                  return;
                }
                if (e.key === "Enter") {
                  const list = rows();
                  if (list.length === 0) return;
                  const match = list.find(
                    (r) => r.kind === "file" || r.kind === "symlink",
                  );
                  e.preventDefault();
                  e.stopPropagation();
                  if (match) {
                    selectRow(match.key);
                    p.onOpenFile(match.relPath, { pin: e.shiftKey });
                  } else {
                    selectRow(list[0].key);
                    treeEl?.focus({ preventScroll: true });
                  }
                }
              }}
            />
            <Show when={filterQuery().length > 0}>
              <button
                type="button"
                class="ft-filter-clear"
                data-ft-filter-clear
                title="Clear filter"
                aria-label="Clear filter"
                onClick={() => {
                  setFilterQuery("");
                  filterInputEl?.focus();
                }}
              >
                <X />
              </button>
            </Show>
          </div>
          <Show when={watchPaused()}>
            <div
              class="watch-paused-notice"
              data-watch-paused-notice
              data-watch-paused-reason={watchPausedReason() || undefined}
              title={watchPausedReason() || undefined}
              role="status"
            >
              <span class="muted">Auto-refresh paused</span>
              <button
                type="button"
                class="file-external-btn"
                data-watch-paused-refresh
                onClick={() => {
                  setWatchRetrySeq((n) => n + 1);
                  void loadRoot(true);
                }}
              >
                Refresh
              </button>
            </div>
          </Show>
          <Show when={vcsStatusError()}>
            <div
              class="ft-vcs-error"
              data-ft-vcs-status-error
              role="status"
              aria-live="polite"
              title={vcsStatusError()}
            >
              <span class="muted truncate">VCS status unavailable</span>
              <button
                type="button"
                class="file-external-btn"
                data-ft-vcs-status-retry
                onClick={() => runCoalescedVcsRefresh()}
              >
                Retry
              </button>
            </div>
          </Show>
          <Show when={actionError()}>
            <div class="ft-action-error" data-ft-action-error role="alert">
              <span class="error">{actionError()}</span>
              <button
                type="button"
                class="file-external-btn"
                data-ft-action-error-dismiss
                onClick={() => setActionError("")}
              >
                Dismiss
              </button>
            </div>
          </Show>
          <Show when={stickyAncestors().length > 0}>
            <div
              class="ft-sticky-ancestors"
              data-ft-sticky-ancestors
              role="navigation"
              aria-label="Current folder path"
            >
              <For each={stickyAncestors()}>
                {(anc, i) => (
                  <>
                    <Show when={i() > 0}>
                      <span class="ft-sticky-sep" aria-hidden="true">/</span>
                    </Show>
                    <button
                      type="button"
                      class="ft-sticky-crumb truncate"
                      data-ft-sticky-crumb={anc.relPath}
                      title={anc.relPath}
                      onClick={() => scrollToRow(anc.key)}
                    >
                      {anc.label}
                    </button>
                  </>
                )}
              </For>
            </div>
          </Show>
          <div
            class="file-tree scroll"
            ref={treeEl}
            role="tree"
            tabIndex={0}
            aria-label="Project files"
            data-file-tree
            data-ft-virtualized={isVirtualized() ? "true" : undefined}
            data-ft-total-rows={rows().length}
            onKeyDown={onTreeKeyDown}
            onScroll={(e) => {
              const nextTop = e.currentTarget.scrollTop;
              setScrollTop(nextTop);
              if (pendingRestoreScrollTop === null) {
                persistTreeState(nextTop);
              }
            }}
          >
            <Show
              when={rows().length > 0}
              fallback={
                <Show
                  when={!loadingDirs().has("")}
                  fallback={<p class="muted fs-notice">Loading files…</p>}
                >
                  <Show
                    when={filterQuery().trim().length > 0}
                    fallback={<p class="muted fs-notice">No files</p>}
                  >
                    <Show
                      when={filterStatus() !== "searching"}
                      fallback={
                        <p class="muted fs-notice" data-ft-filter-status="searching">
                          Searching files…
                        </p>
                      }
                    >
                      <Show
                        when={filterStatus() !== "error"}
                        fallback={
                          <div class="fs-notice" data-ft-filter-status="error">
                            <p class="error">{filterError()}</p>
                            <button
                              type="button"
                              data-ft-filter-retry
                              onClick={() => setFilterRetrySeq((n) => n + 1)}
                            >
                              Retry
                            </button>
                          </div>
                        }
                      >
                        <p class="muted fs-notice" data-ft-filter-status="empty">
                          No matching files
                        </p>
                      </Show>
                    </Show>
                  </Show>
                </Show>
              }
            >
              <Show when={virtualWindow().topPad > 0}>
                <div
                  style={{ height: `${virtualWindow().topPad}px` }}
                  aria-hidden="true"
                  data-ft-spacer-top
                />
              </Show>
              <For each={virtualWindow().slice}>
                {(row) => {
                  const isSelected = () => selectedKey() === row.key;
                  const isExpandable = row.kind === "dir" || row.kind === "group";
                  const guideDepths = () =>
                    row.depth > 0 ? Array.from({ length: row.depth }, (_, i) => i) : [];
                  const fileIcon = () =>
                    row.kind === "file" || row.kind === "symlink"
                      ? fileIconFor(row.relPath)
                      : null;
                  const vcsStatus = () =>
                    row.kind === "file" || row.kind === "symlink"
                      ? vcsStatusByPath().get(row.relPath)
                      : undefined;
                  const dirHasVcsChanges = () =>
                    isExpandable && vcsDirtyDirs().has(row.key);
                  return (
                    <Show
                      when={row.kind !== "error"}
                      fallback={
                        <div
                          class="ft-row ft-dir-error"
                          classList={{ selected: isSelected() }}
                          role="treeitem"
                          aria-level={row.depth + 1}
                          aria-setsize={row.setSize}
                          aria-posinset={row.posInSet}
                          aria-selected={isSelected()}
                          data-tree-key={row.key}
                          data-tree-kind="error"
                          data-tree-error-dir={row.relPath}
                          style={{ "padding-left": `${10 + row.depth * 14}px` }}
                          onClick={() => {
                            treeEl?.focus({ preventScroll: true });
                            setSelectedKey(row.key);
                          }}
                        >
                          <For each={guideDepths()}>
                            {(d) => (
                              <span
                                class="ft-guide"
                                aria-hidden="true"
                                style={{ left: `${10 + d * 14 + 7}px` }}
                              />
                            )}
                          </For>
                          <span class="error truncate" title={row.errorMessage}>{row.label}</span>
                          <button
                            type="button"
                            class="ft-retry-btn"
                            data-tree-retry={row.relPath}
                            onClick={(e) => {
                              e.stopPropagation();
                              treeEl?.focus({ preventScroll: true });
                              void fetchDir(row.relPath, loadSeq);
                            }}
                          >
                            Retry
                          </button>
                        </div>
                      }
                    >
                      <div
                        class="ft-row"
                        classList={{ selected: isSelected(), "ft-group": row.kind === "group", "ft-dir": row.kind === "dir" }}
                        role="treeitem"
                        aria-level={row.depth + 1}
                        aria-setsize={row.setSize}
                        aria-posinset={row.posInSet}
                        aria-selected={isSelected()}
                        aria-expanded={isExpandable ? row.expanded : undefined}
                        data-tree-key={row.key}
                        data-tree-kind={row.kind}
                        data-tree-path={row.relPath}
                        data-selected={isSelected() ? "true" : undefined}
                        data-workspaces-group={row.key === WORKSPACES_KEY ? "true" : undefined}
                        style={{ "padding-left": `${10 + row.depth * 14}px` }}
                        onClick={() => {
                          treeEl?.focus({ preventScroll: true });
                          setSelectedKey(row.key);
                          if (isExpandable) setDirExpanded(row, !row.expanded);
                          else p.onOpenFile(row.relPath, { pin: false });
                        }}
                        onDblClick={(e) => {
                          if (isExpandable) return;
                          e.preventDefault();
                          e.stopPropagation();
                          p.onOpenFile(row.relPath, { pin: true });
                        }}
                        onContextMenu={(e) => {
                          if (row.kind === "group") return;
                          e.preventDefault();
                          e.stopPropagation();
                          setSelectedKey(row.key);
                          setCtxMenu({
                            x: e.clientX,
                            y: e.clientY,
                            relPath: row.relPath,
                            kind: row.kind,
                          });
                        }}
                      >
                        <For each={guideDepths()}>
                          {(d) => (
                            <span
                              class="ft-guide"
                              aria-hidden="true"
                              style={{ left: `${10 + d * 14 + 7}px` }}
                            />
                          )}
                        </For>
                        <span class="ft-chev">
                          <Show when={isExpandable}>
                            <Show when={row.expanded} fallback={<ChevronRight />}><ChevronDown /></Show>
                          </Show>
                        </span>
                        <span
                          class="ft-icon"
                          classList={{ [`ft-icon-${fileIcon()?.kind ?? ""}`]: !!fileIcon() }}
                          data-file-icon={fileIcon()?.kind ?? (row.kind === "dir" ? "dir" : row.kind)}
                        >
                          <Show
                            when={row.kind === "group" || row.isWorkspaceRoot}
                            fallback={
                              <Show
                                when={row.kind === "dir"}
                                fallback={fileIcon()!.render()}
                              >
                                <Show when={row.expanded} fallback={<Folder />}><FolderOpen /></Show>
                              </Show>
                            }
                          >
                            <GitBranch />
                          </Show>
                        </span>
                        <span class="truncate">{row.label}</span>
                        <Show when={row.loading}>
                          <span class="ft-spinner" data-ft-loading-spinner aria-label="Loading" />
                        </Show>
                        <Show when={!row.loading && vcsStatus()}>
                          {(code) => (
                            <span
                              class={`ft-vcs-badge ft-vcs-${code().toLowerCase()} mono`}
                              data-ft-vcs-status={code()}
                              title={
                                code() === "A"
                                  ? "Added"
                                  : code() === "D"
                                    ? "Deleted"
                                    : code() === "U"
                                      ? "Untracked"
                                      : "Modified"
                              }
                            >
                              {code()}
                            </span>
                          )}
                        </Show>
                        <Show when={!row.loading && !vcsStatus() && dirHasVcsChanges()}>
                          <span
                            class="ft-vcs-dir-dot"
                            data-ft-vcs-dir-dot="true"
                            aria-hidden="true"
                          />
                        </Show>
                      </div>
                    </Show>
                  );
                }}
              </For>
              <Show when={virtualWindow().bottomPad > 0}>
                <div
                  style={{ height: `${virtualWindow().bottomPad}px` }}
                  aria-hidden="true"
                  data-ft-spacer-bottom
                />
              </Show>
            </Show>
          </div>
        </Show>
      </Show>
      <Show when={ctxMenu()}>
        {(menu) => {
          const items = (): ContextMenuItem[] => {
            const rel = menu().relPath;
            const info = targetSig();
            const list: ContextMenuItem[] = [
              {
                label: "Open in editor",
                icon: () => <ExternalLink />,
                disabled: isRemote() || !info.projectRoot,
                title: isRemote() ? "Not available over SSH yet" : "Open in editor",
                attrs: { "data-ft-open-in-editor": "" },
                onSelect: () => {
                  setActionError("");
                  void p.client
                    .call({
                      type: "open_in_editor",
                      host_id: info.hostId,
                      root: info.projectRoot,
                      rel_path: rel,
                    })
                    .catch((err) => {
                      setActionError(formatActionError("Couldn't open in editor", err));
                    });
                },
              },
              {
                label: "Open in terminal",
                icon: () => <Terminal />,
                disabled: isRemote() || !info.projectRoot,
                title: isRemote() ? "Not available over SSH yet" : "Open in terminal",
                attrs: { "data-ft-open-in-terminal": "" },
                onSelect: () => {
                  setActionError("");
                  void p.client
                    .call({
                      type: "open_in_terminal",
                      host_id: info.hostId,
                      root: info.projectRoot,
                      rel_path: rel,
                    })
                    .catch((err) => {
                      setActionError(formatActionError("Couldn't open in terminal", err));
                    });
                },
              },
              { kind: "separator" },
              {
                label: "Copy relative path",
                icon: () => <Copy />,
                attrs: { "data-ft-copy-path": "", "data-ft-copy-rel-path": "" },
                onSelect: () => {
                  void copyTextWithNotice(rel);
                },
              },
              {
                label: "Copy absolute path",
                icon: () => <Copy />,
                disabled: !info.projectRoot,
                attrs: { "data-ft-copy-abs-path": "" },
                onSelect: () => {
                  void copyTextWithNotice(absPathFor(rel));
                },
              },
            ];
            if (p.client.revealInFinder) {
              list.push(
                { kind: "separator" },
                {
                  label: "Reveal in Finder",
                  icon: () => <FolderOpen />,
                  disabled: isRemote() || !info.projectRoot,
                  title: isRemote() ? "Not available over SSH yet" : "Reveal in Finder",
                  attrs: { "data-ft-reveal-finder": "" },
                  onSelect: () => {
                    setActionError("");
                    void p.client.revealInFinder!(absPathFor(rel)).catch((err) => {
                      setActionError(formatActionError("Couldn't reveal in Finder", err));
                    });
                  },
                },
              );
            }
            return list;
          };
          return (
            <ContextMenu
              x={menu().x}
              y={menu().y}
              items={items()}
              invoker={treeEl}
              ariaLabel="File actions"
              attrs={{ "data-ft-context-menu": "" }}
              onClose={() => setCtxMenu(null)}
            />
          );
        }}
      </Show>
    </div>
  );
}
