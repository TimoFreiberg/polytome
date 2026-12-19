import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import {
  ChevronDown, ChevronRight, Copy, ExternalLink, FileCode2, Folder, FolderOpen, GitBranch,
  Image as ImageIcon, RefreshCw, Terminal,
} from "lucide-solid";
import type { FsWatchEvent, SessionViewSnapshot } from "./bridge-contract";
import type { FsEntry } from "./responses";
import type { Live } from "./live";
import { writeClipboard } from "./model";
import { isImageRelPath, isUnsupportedRemoteError } from "./ImageViewer";
import { subscribeStream, type StreamSubscription } from "./transport";

export type FsRpcTarget = { session_key?: string; host_id?: string; project_root?: string };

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
};

const HIDDEN_VCS_DIRS = new Set([".git", ".jj"]);
const WORKSPACES_KEY = "__workspaces__";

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
  const detail = err instanceof Error && err.message ? err.message : String(err);
  return detail ? `${action}: ${detail}` : action;
}

const savedTreeState = new Map<
  string,
  { expanded: Record<string, boolean>; selectedKey: string | null }
>();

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
  const initialSaved = savedTreeState.get(getTargetInfo().sig);
  const [entriesByDir, setEntriesByDir] = createSignal<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>(
    initialSaved ? { ...initialSaved.expanded } : { [WORKSPACES_KEY]: true },
  );
  const [loadingDirs, setLoadingDirs] = createSignal<Record<string, boolean>>({});
  const [dirErrors, setDirErrors] = createSignal<Record<string, string>>({});
  const [selectedKey, setSelectedKey] = createSignal<string | null>(
    initialSaved?.selectedKey ?? null,
  );
  const [hasWorkspaces, setHasWorkspaces] = createSignal(false);
  const [remoteUnsupported, setRemoteUnsupported] = createSignal(false);
  const [rootError, setRootError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [watchId, setWatchId] = createSignal<string | null>(null);
  const [watchPaused, setWatchPaused] = createSignal(false);
  const [watchRetrySeq, setWatchRetrySeq] = createSignal(0);
  const [ctxMenu, setCtxMenu] = createSignal<{
    x: number;
    y: number;
    relPath: string;
    kind: TreeRow["kind"];
  } | null>(null);

  let treeEl: HTMLDivElement | undefined;
  let ctxMenuEl: HTMLDivElement | undefined;
  let loadSeq = 0;

  const targetSig = createMemo(getTargetInfo);
  const isRemote = () => targetSig().hostId !== "local";

  createEffect(() => {
    const menu = ctxMenu();
    if (!menu) return;
    const clampPosition = () => {
      if (!ctxMenuEl) return;
      const rect = ctxMenuEl.getBoundingClientRect();
      const margin = 8;
      const maxX = Math.max(margin, window.innerWidth - rect.width - margin);
      const maxY = Math.max(margin, window.innerHeight - rect.height - margin);
      const clampedX = Math.max(margin, Math.min(menu.x, maxX));
      const clampedY = Math.max(margin, Math.min(menu.y, maxY));
      ctxMenuEl.style.left = `${clampedX}px`;
      ctxMenuEl.style.top = `${clampedY}px`;
    };
    clampPosition();
    const onPointerDown = (ev: MouseEvent) => {
      if (ctxMenuEl && !ctxMenuEl.contains(ev.target as Node)) {
        setCtxMenu(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setCtxMenu(null);
      }
    };
    const onScroll = (ev: Event) => {
      if (ctxMenuEl && ev.target instanceof Node && ctxMenuEl.contains(ev.target)) {
        return;
      }
      setCtxMenu(null);
    };
    const onResize = () => clampPosition();
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    });
  });

  function absPathFor(relPath: string): string {
    const root = targetSig().projectRoot.replace(/\/+$/, "");
    if (!relPath) return root;
    return root ? `${root}/${relPath}` : relPath;
  }

  const watchedPaths = createMemo<string[]>(() => {
    const exp = expanded();
    const map = entriesByDir();
    const set = new Set<string>([""]);
    if (hasWorkspaces() && exp[WORKSPACES_KEY] !== false) set.add(".workspaces");
    for (const [key, isOpen] of Object.entries(exp)) {
      if (isOpen && key !== WORKSPACES_KEY && key !== ".workspaces" && map[key]) {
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
    setLoadingDirs((prev) => ({ ...prev, [relPath]: true }));
    try {
      const res = await p.client.call({ type: "fs_list", ...targetSig().target, rel_path: relPath });
      if (seq !== loadSeq) return null;
      const liveChildDirs = new Set(
        res.entries.filter((e) => e.kind === "dir").map((e) => e.rel_path),
      );
      setEntriesByDir((prev) => {
        const next: Record<string, FsEntry[]> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!isStaleDescendant(relPath, k, liveChildDirs)) next[k] = v;
        }
        next[relPath] = res.entries;
        return next;
      });
      setExpanded((prev) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (isStaleDescendant(relPath, k, liveChildDirs)) changed = true;
          else next[k] = v;
        }
        return changed ? next : prev;
      });
      setDirErrors((prev) => {
        let changed = false;
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k === relPath || isStaleDescendant(relPath, k, liveChildDirs)) changed = true;
          else next[k] = v;
        }
        return changed ? next : prev;
      });
      return res.entries;
    } catch (err) {
      if (seq !== loadSeq) return null;
      if (isUnsupportedRemoteError(err)) setRemoteUnsupported(true);
      else if (relPath === "") setRootError(String(err));
      else setDirErrors((prev) => ({ ...prev, [relPath]: String(err) }));
      return null;
    } finally {
      if (seq === loadSeq) {
        setLoadingDirs((prev) => {
          if (!prev[relPath]) return prev;
          const { [relPath]: _, ...rest } = prev;
          return rest;
        });
      }
    }
  }

  async function loadRoot(preserveExpanded = false) {
    const seq = ++loadSeq;
    const saved = savedTreeState.get(targetSig().sig);
    const nextExpanded = preserveExpanded
      ? untrack(() => expanded())
      : saved
        ? { ...saved.expanded }
        : { [WORKSPACES_KEY]: true };
    setRemoteUnsupported(false);
    setRootError("");
    setActionError("");
    setLoadingDirs({});
    setDirErrors({});
    if (!preserveExpanded) {
      setEntriesByDir({});
      setExpanded(nextExpanded);
      setSelectedKey(saved?.selectedKey ?? null);
      setHasWorkspaces(false);
    }
    const rootEntries = await fetchDir("", seq);
    if (seq !== loadSeq || !rootEntries) return;
    const wsDir = rootEntries.find((e) => e.name === ".workspaces" && e.kind === "dir");
    setHasWorkspaces(!!wsDir);
    if (wsDir && nextExpanded[WORKSPACES_KEY] !== false) {
      await fetchDir(".workspaces", seq);
    }
    for (const [key, isOpen] of Object.entries(nextExpanded)) {
      if (isOpen && key !== WORKSPACES_KEY && key !== ".workspaces") void fetchDir(key, seq);
    }
  }

  createEffect(() => {
    targetSig().sig;
    void loadRoot(false);
  });

  createEffect(() => {
    const sig = targetSig().sig;
    savedTreeState.set(sig, { expanded: expanded(), selectedKey: selectedKey() });
  });

  async function refreshWatchedDir(dir: string) {
    const seq = loadSeq;
    const entries = await fetchDir(dir, seq);
    if (seq !== loadSeq || !entries) return;
    if (dir === "") {
      const wsDir = entries.find((e) => e.name === ".workspaces" && e.kind === "dir");
      setHasWorkspaces(!!wsDir);
      if (wsDir && untrack(() => expanded())[WORKSPACES_KEY] !== false) void fetchDir(".workspaces", seq);
    }
  }

  createEffect(() => {
    const info = targetSig();
    watchRetrySeq();
    setWatchPaused(false);
    if (remoteUnsupported() || !info.projectRoot) { setWatchId(null); return; }
    let disposed = false, activeId: string | null = null, sub: StreamSubscription | null = null;
    void p.client.call({ type: "fs_watch_start", ...info.target, paths: untrack(watchedPaths) })
      .then((res) => {
        if (disposed) { void p.client.call({ type: "fs_watch_stop", watch_id: res.watch_id }).catch(() => {}); return; }
        activeId = res.watch_id;
        setWatchId(res.watch_id);
        setWatchPaused(false);
        sub = subscribeStream(res.stream_name, (frame) => {
          if (disposed) return;
          if (frame.kind === "overflow") return void loadRoot(true);
          if (frame.kind !== "json") return;
          const ev = frame.data as FsWatchEvent | null;
          if (!ev || ev.kind === "rescan" || !Array.isArray(ev.paths) || ev.paths.length === 0) return void loadRoot(true);
          const dirs = new Set<string>(), exp = untrack(() => expanded());
          for (const rel of ev.paths) {
            const slash = rel.lastIndexOf("/");
            const parent = slash === -1 ? "" : rel.slice(0, slash);
            if (parent === "" || (parent === ".workspaces" && exp[WORKSPACES_KEY] !== false) || exp[parent]) dirs.add(parent);
            if (exp[rel]) dirs.add(rel);
          }
          for (const dir of dirs) void refreshWatchedDir(dir);
        });
      })
      .catch((err) => {
        if (disposed) return;
        if (!isUnsupportedRemoteError(err)) setWatchPaused(true);
      });
    onCleanup(() => {
      disposed = true;
      sub?.unsubscribe();
      setWatchId((cur) => (cur === activeId ? null : cur));
      if (activeId) void p.client.call({ type: "fs_watch_stop", watch_id: activeId }).catch(() => {});
    });
  });

  createEffect(() => {
    const id = watchId(), paths = watchedPaths();
    if (id) {
      void p.client.call({ type: "fs_watch_update", watch_id: id, paths }).catch((err) => {
        console.warn("fs_watch_update failed:", err);
      });
    }
  });

  const rows = createMemo<TreeRow[]>(() => {
    const map = entriesByDir(), exp = expanded(), loading = loadingDirs(), errors = dirErrors();
    const out: TreeRow[] = [];
    const pushDirError = (dirPath: string, depth: number, parentKey: string) => {
      const msg = errors[dirPath];
      if (!msg || loading[dirPath]) return false;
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
      for (const entry of map[dirPath] ?? []) {
        if (HIDDEN_VCS_DIRS.has(entry.name) || (skipWs && entry.name === ".workspaces")) continue;
        const isOpen = entry.kind === "dir" && !!exp[entry.rel_path];
        out.push({
          key: entry.rel_path, label: entry.name, relPath: entry.rel_path,
          kind: entry.kind, depth, parentKey, expanded: isOpen, loading: !!loading[entry.rel_path],
        });
        if (isOpen) walk(entry.rel_path, depth + 1, entry.rel_path, false);
      }
    };
    walk("", 0, null, true);
    if (hasWorkspaces()) {
      const wsOpen = !!exp[WORKSPACES_KEY];
      out.push({
        key: WORKSPACES_KEY, label: "Workspaces", relPath: ".workspaces",
        kind: "group", depth: 0, parentKey: null, expanded: wsOpen, loading: !!loading[".workspaces"],
      });
      if (wsOpen && !pushDirError(".workspaces", 1, WORKSPACES_KEY)) {
        for (const ws of (map[".workspaces"] ?? []).filter((e) => e.kind === "dir" && !HIDDEN_VCS_DIRS.has(e.name))) {
          const isOpen = !!exp[ws.rel_path];
          out.push({
            key: ws.rel_path, label: ws.name, relPath: ws.rel_path, kind: "dir",
            depth: 1, parentKey: WORKSPACES_KEY, expanded: isOpen, loading: !!loading[ws.rel_path],
            isWorkspaceRoot: true,
          });
          if (isOpen) walk(ws.rel_path, 2, ws.rel_path, false);
        }
      }
    }
    return out;
  });

  function selectRow(key: string) {
    setSelectedKey(key);
    requestAnimationFrame(() => {
      treeEl?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function setDirExpanded(row: TreeRow, open: boolean) {
    setExpanded((prev) => ({ ...prev, [row.key]: open }));
    if (open) {
      const dir = row.kind === "group" ? ".workspaces" : row.relPath;
      if ((!entriesByDir()[dir] || dirErrors()[dir]) && !loadingDirs()[dir]) void fetchDir(dir, loadSeq);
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
        <button type="button" class="ft-refresh" title="Refresh files" aria-label="Refresh files" onClick={() => void loadRoot(true)}>
          <RefreshCw />
        </button>
      </div>
      <Show
        when={!remoteUnsupported()}
        fallback={<div class="fs-notice" data-fs-remote-notice><p class="muted">Not available over SSH yet</p></div>}
      >
        <Show
          when={!rootError()}
          fallback={<div class="fs-notice" data-fs-error><p class="error">{rootError()}</p><button type="button" onClick={() => void loadRoot(false)}>Retry</button></div>}
        >
          <Show when={watchPaused()}>
            <div class="watch-paused-notice" data-watch-paused-notice role="status">
              <span class="muted">Watch paused</span>
              <span class="muted">·</span>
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
          <div class="file-tree scroll" ref={treeEl} role="tree" tabIndex={0} aria-label="Project files" data-file-tree onKeyDown={onTreeKeyDown}>
            <Show when={rows().length > 0} fallback={<p class="muted fs-notice">{loadingDirs()[""] ? "Loading files…" : "No files"}</p>}>
              <For each={rows()}>
                {(row) => {
                  const isSelected = () => selectedKey() === row.key;
                  const isExpandable = row.kind === "dir" || row.kind === "group";
                  return (
                    <Show
                      when={row.kind !== "error"}
                      fallback={
                        <div
                          class="ft-row ft-dir-error"
                          classList={{ selected: isSelected() }}
                          role="treeitem"
                          aria-level={row.depth + 1}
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
                        <span class="ft-chev">
                          <Show when={isExpandable}>
                            <Show when={row.expanded} fallback={<ChevronRight />}><ChevronDown /></Show>
                          </Show>
                        </span>
                        <span class="ft-icon">
                          <Show
                            when={row.kind === "group" || row.isWorkspaceRoot}
                            fallback={
                              <Show
                                when={row.kind === "dir"}
                                fallback={<Show when={isImageRelPath(row.relPath)} fallback={<FileCode2 />}><ImageIcon /></Show>}
                              >
                                <Show when={row.expanded} fallback={<Folder />}><FolderOpen /></Show>
                              </Show>
                            }
                          >
                            <GitBranch />
                          </Show>
                        </span>
                        <span class="truncate">{row.label}</span>
                        <Show when={row.loading}><span class="muted ft-loading">…</span></Show>
                      </div>
                    </Show>
                  );
                }}
              </For>
            </Show>
          </div>
        </Show>
      </Show>
      <Show when={ctxMenu()}>
        {(menu) => (
          <div
            ref={ctxMenuEl}
            class="context-menu ft-context-menu"
            data-ft-context-menu
            role="menu"
            style={{ left: menu().x + "px", top: menu().y + "px" }}
          >
            <button
              type="button"
              role="menuitem"
              data-ft-open-in-editor
              disabled={isRemote() || !targetSig().projectRoot}
              title={isRemote() ? "Not available over SSH yet" : "Open in editor"}
              onClick={() => {
                const rel = menu().relPath;
                const info = targetSig();
                setCtxMenu(null);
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
              }}
            >
              <ExternalLink />
              Open in editor
            </button>
            <button
              type="button"
              role="menuitem"
              data-ft-open-in-terminal
              disabled={isRemote() || !targetSig().projectRoot}
              title={isRemote() ? "Not available over SSH yet" : "Open in terminal"}
              onClick={() => {
                const rel = menu().relPath;
                const info = targetSig();
                setCtxMenu(null);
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
              }}
            >
              <Terminal />
              Open in terminal
            </button>
            <button
              type="button"
              role="menuitem"
              data-ft-copy-path
              onClick={() => {
                const rel = menu().relPath;
                setCtxMenu(null);
                void writeClipboard(rel);
              }}
            >
              <Copy />
              Copy path
            </button>
            <Show when={p.client.revealInFinder}>
              <button
                type="button"
                role="menuitem"
                data-ft-reveal-finder
                disabled={isRemote() || !targetSig().projectRoot}
                title={isRemote() ? "Not available over SSH yet" : "Reveal in Finder"}
                onClick={() => {
                  const full = absPathFor(menu().relPath);
                  setCtxMenu(null);
                  setActionError("");
                  void p.client.revealInFinder!(full).catch((err) => {
                    setActionError(formatActionError("Couldn't reveal in Finder", err));
                  });
                }}
              >
                <FolderOpen />
                Reveal in Finder
              </button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
