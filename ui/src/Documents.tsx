import {
  createEffect,
  createMemo,
  createSignal,
  createResource,
  For,
  Show,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import type { Live } from "./live";
import type { Pane } from "./model";
import type { WorkbenchActions } from "./Workbench";
import type {
  DiffPreviewSummary,
  FsWatchEvent,
  ResolvedFileTarget,
  ResolvedTranscriptPath,
  SessionViewSnapshot,
  JjDiffSpec,
} from "./bridge-contract";
import { Transcript, Markdown, Json } from "./Transcript";
import { TerminalPane } from "./TerminalPane";
import { Code2, Eye, RefreshCw, Save, Square, X } from "lucide-solid";
import { FileTree, fsTarget } from "./FileTree";
import { CodeEditor, type CodeEditorHandle } from "./CodeEditor";
import { MarkdownView, isMarkdownRelPath } from "./MarkdownView";
import {
  ImageViewer,
  formatFileSize,
  isImageRelPath,
  isUnsupportedRemoteError,
} from "./ImageViewer";
import { subscribeStream, type StreamSubscription } from "./transport";

export type DocumentProps = {
  view: SessionViewSnapshot;
  pane: Pane;
  client: Live;
  api?: () => WorkbenchActions;
};

export function isHtmlRelPath(relPath: string): boolean {
  return /\.(?:html?|xhtml)$/i.test(relPath);
}

const [htmlSourceMode, setHtmlSourceModeMap] = createSignal<
  Record<string, boolean>
>({});

export function setHtmlSourceMode(
  sessionKey: string,
  paneId: string,
  source: boolean,
) {
  const key = `${sessionKey}\0${paneId}`;
  setHtmlSourceModeMap((prev) => {
    if (!!prev[key] === source) return prev;
    if (!source) {
      const { [key]: _, ...rest } = prev;
      return rest;
    }
    return { ...prev, [key]: true };
  });
}

type FileJumpTarget = { line: number; seq: number };
const [fileJumpMap, setFileJumpMap] = createSignal<
  Record<string, FileJumpTarget>
>({});
let fileJumpSeq = 0;

export function setFileJumpLine(
  sessionKey: string,
  paneId: string,
  line?: number,
) {
  if (!line || !Number.isFinite(line) || line < 1) return;
  const key = `${sessionKey}\0${paneId}`;
  setFileJumpMap((prev) => ({
    ...prev,
    [key]: { line: Math.floor(line), seq: ++fileJumpSeq },
  }));
}

function consumeFileJumpLine(key: string, seq: number) {
  setFileJumpMap((prev) => {
    const cur = prev[key];
    if (!cur || cur.seq !== seq) return prev;
    const { [key]: _, ...rest } = prev;
    return rest;
  });
}

export type SaveConflictState = {
  diskContent: string;
  currentHash: string | null;
  deleted?: boolean;
};

export type FileBufferEntry = {
  content: string;
  baseSha256: string;
  diskContent: string;
  dirty: boolean;
  relPath: string;
  conflict?: SaveConflictState;
  saveError?: string;
  save?: (
    content: string,
    expectedSha256: string | null,
  ) => Promise<{ rel_path: string; sha256: string; size: number }>;
  readLatest?: () => Promise<{ content: string; sha256: string } | null>;
};

export type FileResolutionMeta = ResolvedTranscriptPath & { seq: number };
const [fileResolutionMap, setFileResolutionMap] = createSignal<
  Record<string, FileResolutionMeta>
>({});
let fileResolutionSeq = 0;

export function setFileResolution(
  sessionKey: string,
  paneId: string,
  resolution?: ResolvedTranscriptPath | null,
) {
  const key = `${sessionKey}\0${paneId}`;
  setFileResolutionMap((prev) => {
    if (!resolution) {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    }
    return { ...prev, [key]: { ...resolution, seq: ++fileResolutionSeq } };
  });
}

export function openResolvedFileLink(
  match: ResolvedTranscriptPath | undefined,
  openFile: (
    relPath: string,
    opts?: {
      line?: number;
      pin?: boolean;
      resolution?: ResolvedTranscriptPath | null;
    },
  ) => void,
  projectPath?: string | null,
): boolean {
  if (!match) return false;
  if (match.best) {
    openFile(match.best.rel_path, {
      line: match.best.line ?? undefined,
      resolution: match,
    });
    return true;
  }
  if (
    match.fallback_banner ||
    match.retained_diff_preview ||
    match.deleted_workspace
  ) {
    let raw =
      match.rel_path ||
      match.retained_diff_preview?.new_path ||
      match.candidate
        .trim()
        .replace(/^[`"'<]+|[`"'>]+$/g, "")
        .replace(/:\d+(?::\d+)?$/, "");
    const normProject = projectPath?.replace(/\/+$/, "");
    if (normProject && raw.startsWith(`${normProject}/`)) {
      raw = raw.slice(normProject.length + 1);
    }
    const clean = raw.replace(/^\.\//, "").replace(/^\/+/, "");
    if (clean) {
      openFile(clean, { resolution: match });
      return true;
    }
  }
  return false;
}

function workspaceNameForRel(rel: string): string | null {
  if (!rel.startsWith(".workspaces/")) return null;
  const rest = rel.slice(".workspaces/".length);
  const slash = rest.indexOf("/");
  return slash > 0 ? rest.slice(0, slash) : null;
}
const [dirtyFiles, setDirtyFiles] = createSignal<Record<string, boolean>>({});
const [fileBuffers, setFileBuffers] = createSignal<Record<string, FileBufferEntry>>({});

export const fileStateKey = (sessionKey: string, paneOrPath: string) =>
  `${sessionKey}\0${paneOrPath}`;
export const isFileDirty = (key: string) => {
  const entry = fileBuffers()[key];
  return !!entry?.dirty || !!entry?.conflict || !!dirtyFiles()[key];
};
export function setFileDirty(key: string, dirty: boolean): void {
  setDirtyFiles((prev) => {
    if (!!prev[key] === dirty) return prev;
    if (!dirty) {
      const { [key]: _, ...rest } = prev;
      return rest;
    }
    return { ...prev, [key]: true };
  });
}

export function isTabDirty(sessionKey: string, paneId: string): boolean {
  if (isFileDirty(fileStateKey(sessionKey, paneId))) return true;
  if (paneId.startsWith("fs:")) {
    const rel = paneId.slice(3);
    return isFileDirty(fileStateKey(sessionKey, rel)) || isFileDirty(rel);
  }
  return false;
}

export function getDirtyFilesForSession(sessionKey: string): string[] {
  const prefix = `${sessionKey}\0`;
  const names = new Set<string>();
  for (const [key, entry] of Object.entries(fileBuffers())) {
    if (key.startsWith(prefix) && (entry.dirty || !!entry.conflict)) {
      names.add(entry.relPath.split("/").at(-1) || entry.relPath);
    }
  }
  for (const [key, dirty] of Object.entries(dirtyFiles())) {
    if (dirty && key.startsWith(prefix)) {
      const rest = key.slice(prefix.length).replace(/^fs:/, "");
      names.add(rest.split("/").at(-1) || rest);
    }
  }
  return [...names];
}

export function clearFileBuffer(sessionKey: string, paneId: string): void {
  const key = fileStateKey(sessionKey, paneId);
  setFileBuffers((prev) => {
    if (!(key in prev)) return prev;
    const { [key]: _, ...rest } = prev;
    return rest;
  });
  setFileDirty(key, false);
  if (paneId.startsWith("fs:")) {
    const rel = paneId.slice(3);
    setFileDirty(fileStateKey(sessionKey, rel), false);
    setFileDirty(rel, false);
  }
}

export function clearSessionFileBuffers(sessionKey: string): void {
  const prefix = `${sessionKey}\0`;
  setFileBuffers((prev) => {
    let changed = false;
    const next: Record<string, FileBufferEntry> = {};
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith(prefix)) changed = true;
      else next[k] = v;
    }
    return changed ? next : prev;
  });
  setDirtyFiles((prev) => {
    let changed = false;
    const next: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith(prefix)) changed = true;
      else next[k] = v;
    }
    return changed ? next : prev;
  });
}

function isFileConflictError(err: unknown): boolean {
  return String(err ?? "").includes("file_conflict");
}

export async function saveFileBuffer(
  sessionKey: string,
  paneId: string,
): Promise<"saved" | "conflict" | "error"> {
  const key = fileStateKey(sessionKey, paneId);
  const entry = untrack(() => fileBuffers()[key]);
  if (!entry || (!entry.dirty && !entry.conflict) || !entry.save) {
    clearFileBuffer(sessionKey, paneId);
    return "saved";
  }
  if (entry.saveError) {
    setFileBuffers((prev) => {
      const cur = prev[key];
      if (!cur || !cur.saveError) return prev;
      const { saveError: _, ...rest } = cur;
      return { ...prev, [key]: rest };
    });
  }
  try {
    await entry.save(entry.content, entry.baseSha256);
    clearFileBuffer(sessionKey, paneId);
    return "saved";
  } catch (err) {
    if (isFileConflictError(err)) {
      let conflict: SaveConflictState = { diskContent: "", currentHash: null, deleted: true };
      try {
        const latest = await entry.readLatest?.();
        if (latest) {
          conflict = { diskContent: latest.content, currentHash: latest.sha256, deleted: false };
        }
      } catch {
        // Keep deleted/unknown conflict fallback so user can inspect or reload.
      }
      setFileBuffers((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        const { saveError: _, ...rest } = cur;
        return { ...prev, [key]: { ...rest, dirty: true, conflict } };
      });
      return "conflict";
    }
    const message = String(err ?? "Save failed");
    setFileBuffers((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      return { ...prev, [key]: { ...cur, saveError: message } };
    });
    return "error";
  }
}

type DiffRow = { kind: "ctx" | "del" | "add"; text: string };

function computeLineDiff(diskText: string, bufferText: string): DiffRow[] {
  const a = diskText.split("\n");
  const b = bufferText.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const rows: DiffRow[] = [];
  const ctxBefore = Math.max(0, start - 3);
  for (let i = ctxBefore; i < start; i += 1) rows.push({ kind: "ctx", text: a[i] });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const m = midA.length;
  const n = midB.length;
  if (m === 0 && n === 0) {
    return rows;
  }
  if (m * n <= 200_000) {
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] =
          midA[i] === midB[j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: "ctx", text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rows.push({ kind: "del", text: midA[i] });
        i += 1;
      } else {
        rows.push({ kind: "add", text: midB[j] });
        j += 1;
      }
    }
    while (i < m) rows.push({ kind: "del", text: midA[i++] });
    while (j < n) rows.push({ kind: "add", text: midB[j++] });
  } else {
    for (const line of midA) rows.push({ kind: "del", text: line });
    for (const line of midB) rows.push({ kind: "add", text: line });
  }

  const ctxAfter = Math.min(a.length, endA + 3);
  for (let i = endA; i < ctxAfter; i += 1) rows.push({ kind: "ctx", text: a[i] });
  return rows;
}

const savedPaneScroll = new Map<
  string,
  { top: number; follow: boolean }
>();

type PaneScrollListener = (
  sessionKey: string,
  paneId: string,
  scrollTop: number,
) => void;
const scrollListeners = new Set<PaneScrollListener>();

export function seedPaneScroll(
  sessionKey: string,
  paneId: string,
  scrollTop: number,
) {
  if (!(scrollTop > 0)) return;
  const baseKey = `${sessionKey}\0${paneId}`;
  if (!savedPaneScroll.has(baseKey)) {
    savedPaneScroll.set(baseKey, { top: scrollTop, follow: false });
  }
  if (paneId.startsWith("job:")) {
    const stdoutKey = `${baseKey}:stdout`;
    if (!savedPaneScroll.has(stdoutKey)) {
      savedPaneScroll.set(stdoutKey, { top: scrollTop, follow: false });
    }
  }
}

export function subscribePaneScroll(listener: PaneScrollListener): () => void {
  scrollListeners.add(listener);
  return () => {
    scrollListeners.delete(listener);
  };
}

function notifyPaneScroll(key: string, top: number) {
  const sep = key.indexOf("\0");
  if (sep <= 0) return;
  const sessionKey = key.slice(0, sep);
  let paneId = key.slice(sep + 1);
  if (paneId.endsWith(":stdout") || paneId.endsWith(":stderr")) {
    paneId = paneId.slice(0, paneId.lastIndexOf(":"));
  }
  for (const listener of scrollListeners) {
    listener(sessionKey, paneId, top);
  }
}

const scrollLockClearers = new Map<string, () => void>();
function clearPaneScrollLock(key: string) {
  scrollLockClearers.get(key)?.();
}

function usePaneScrollMemory(
  getEl: () => HTMLElement | undefined,
  getKey: () => string,
  autoFollowDefault: boolean,
) {
  createEffect(() => {
    const el = getEl();
    const key = getKey();
    if (!el || !key) return;
    const saved = savedPaneScroll.get(key);
    const hasPendingJump = !!untrack(() => fileJumpMap()[key]);
    let follow = saved ? saved.follow : autoFollowDefault;
    let lockedTop: number | null =
      saved && !saved.follow && !hasPendingJump ? saved.top : null;

    const applyInitial = () => {
      if (!el.isConnected) return;
      if (lockedTop !== null) {
        el.scrollTop = lockedTop;
      } else if (follow && autoFollowDefault) {
        el.scrollTop = el.scrollHeight;
      } else if (saved && !hasPendingJump) {
        el.scrollTop = saved.top;
      }
    };
    applyInitial();
    requestAnimationFrame(applyInitial);

    const onUserIntent = () => {
      lockedTop = null;
    };
    scrollLockClearers.set(key, onUserIntent);
    const onScroll = () => {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (lockedTop !== null) {
        if (maxScroll < lockedTop - 2) {
          return;
        }
        if (Math.abs(el.scrollTop - lockedTop) > 4) {
          lockedTop = null;
        }
      }
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
      follow = autoFollowDefault ? atBottom : false;
      savedPaneScroll.set(key, { top: el.scrollTop, follow });
      notifyPaneScroll(key, el.scrollTop);
    };
    const observer = new ResizeObserver(() => {
      if (lockedTop !== null) {
        el.scrollTop = lockedTop;
        return;
      }
      if (autoFollowDefault && follow) {
        el.scrollTop = el.scrollHeight;
        savedPaneScroll.set(key, { top: el.scrollTop, follow: true });
      }
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener("wheel", onUserIntent, { passive: true });
    el.addEventListener("pointerdown", onUserIntent, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    onCleanup(() => {
      if (scrollLockClearers.get(key) === onUserIntent) {
        scrollLockClearers.delete(key);
      }
      observer.disconnect();
      el.removeEventListener("wheel", onUserIntent);
      el.removeEventListener("pointerdown", onUserIntent);
      el.removeEventListener("scroll", onScroll);
    });
  });
}

function Diff(p: DocumentProps) {
  let scroller: HTMLDivElement | undefined;
  const [revision, edit] = createSignal("@"),
    [spec, apply] = createSignal<JjDiffSpec>({ kind: "working_copy" }),
    [commentingKey, setCommentingKey] = createSignal<string | null>(null),
    [commentText, setCommentText] = createSignal("");
  const [data] = createResource(spec, (spec) =>
    p.client.call({
      type: "get_jj_diff",
      session_key: p.view.session_key,
      spec,
    }),
  );
  usePaneScrollMemory(
    () => scroller,
    () => `${p.view.session_key}\0${p.pane.id}`,
    false,
  );
  function submit(e: Event) {
    e.preventDefault();
    const rev = revision().trim(),
      [from, to] = rev.split("..");
    apply(
      rev === "@"
        ? { kind: "working_copy" }
        : to
          ? { kind: "range", from, to }
          : { kind: "revision", rev },
    );
  }
  return (
    <div class="scroll document" ref={scroller}>
      <div class="doc-inner">
        <form class="row" onSubmit={submit}>
        <input
          class="mono jj-rev-input"
          aria-label="JJ revision or range"
          value={revision()}
          onInput={(e) => edit(e.currentTarget.value)}
          placeholder="@ or base..tip"
          required
        />
        <button class="primary">Compare</button>
      </form>
      <Show
        when={!data.error}
        fallback={<p class="error">{String(data.error)}</p>}
      >
        <Show when={data()}>
          {(d) => (
            <>
              <p>{d().spec_label}</p>
              <For each={d().files} fallback={<p>No differences</p>}>
                {(f) => (
                  <details open>
                    <summary>
                      {f.path}{" "}
                      <span class="diff-add">+{f.additions}</span>{" "}
                      <span class="diff-del">−{f.deletions}</span>
                    </summary>
                    <For each={f.hunks}>
                      {(h) => (
                        <pre data-origin={f.path + " " + h.header}>
                          <span class="muted">{h.header}</span>
                          <For each={h.lines}>
                            {(l, li) => {
                              const side =
                                l.kind === "del"
                                  ? "old"
                                  : l.kind === "add"
                                    ? "new"
                                    : "ctx";
                              const lineNum =
                                l.kind === "del"
                                  ? l.old_line
                                  : (l.new_line ?? l.old_line);
                              const revLabel = d().spec_label;
                              const origin =
                                `${revLabel} · ${f.path} ${side}` +
                                (lineNum != null ? ` L${lineNum}` : "");
                              const shortLabel =
                                `${f.path} (${side}` +
                                (lineNum != null ? ` L${lineNum}` : "") +
                                ` · ${revLabel})`;
                              const lineKey = `${revLabel}:${f.path}:${h.header}:${side}:${li()}`;
                              const isCommenting = () =>
                                commentingKey() === lineKey;
                              return (
                                <>
                                  <div
                                    class={`diff-line ${l.kind}`}
                                    data-origin={origin}
                                    data-diff-side={side}
                                    data-diff-line={lineNum ?? ""}
                                  >
                                    <button
                                      type="button"
                                      class="diff-comment-btn"
                                      data-diff-comment-btn
                                      title={`Comment on ${shortLabel}`}
                                      aria-label={`Comment on ${shortLabel}`}
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        if (isCommenting()) {
                                          setCommentingKey(null);
                                          setCommentText("");
                                        } else {
                                          setCommentingKey(lineKey);
                                          setCommentText("");
                                          window.dispatchEvent(
                                            new CustomEvent("pt-pin-tab", {
                                              detail: {
                                                session_key: p.view.session_key,
                                                pane_id: p.pane.id,
                                              },
                                            }),
                                          );
                                        }
                                      }}
                                    >
                                      +
                                    </button>
                                    <span class="ln">
                                      {lineNum ?? ""}
                                    </span>
                                    <span class="sign">
                                      {l.kind === "add"
                                        ? "+"
                                        : l.kind === "del"
                                          ? "-"
                                          : " "}
                                    </span>
                                    <span class="diff-text">{l.text}</span>
                                  </div>
                                  <Show when={isCommenting()}>
                                    <form
                                      class="diff-comment-form row"
                                      data-diff-comment-form
                                      onSubmit={(ev) => {
                                        ev.preventDefault();
                                        const note = commentText().trim();
                                        if (!note) return;
                                        window.dispatchEvent(
                                          new CustomEvent(
                                            "pt-insert-reference",
                                            {
                                              detail: {
                                                session_key: p.view.session_key,
                                                reference: {
                                                  uid: crypto.randomUUID(),
                                                  title: shortLabel,
                                                  text: l.text,
                                                  note,
                                                  pane: p.pane.id,
                                                  anchor: origin,
                                                },
                                              },
                                            },
                                          ),
                                        );
                                        setCommentingKey(null);
                                        setCommentText("");
                                      }}
                                    >
                                      <input
                                        type="text"
                                        class="fill"
                                        aria-label={`Line comment for ${shortLabel}`}
                                        placeholder={`Comment on ${shortLabel}…`}
                                        value={commentText()}
                                        onInput={(ev) =>
                                          setCommentText(ev.currentTarget.value)
                                        }
                                        onKeyDown={(ev) => {
                                          if (ev.key === "Escape") {
                                            ev.preventDefault();
                                            ev.stopPropagation();
                                            setCommentingKey(null);
                                            setCommentText("");
                                          }
                                        }}
                                        autofocus
                                      />
                                      <button type="submit" class="primary">
                                        Add to prompt
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setCommentingKey(null);
                                          setCommentText("");
                                        }}
                                      >
                                        Cancel
                                      </button>
                                    </form>
                                  </Show>
                                </>
                              );
                            }}
                          </For>
                        </pre>
                      )}
                    </For>
                  </details>
                )}
              </For>
            </>
          )}
        </Show>
      </Show>
      </div>
    </div>
  );
}

function JobOutputScroller(p: {
  scrollKey: string;
  handle: string;
  stream: "stdout" | "stderr";
  content: () => string;
  loading: () => boolean;
}) {
  let preEl!: HTMLPreElement;
  let innerEl!: HTMLDivElement;
  onMount(() => {
    const saved = savedPaneScroll.get(p.scrollKey);
    let follow = saved ? saved.follow : true;
    let lockedTop: number | null = saved && !saved.follow ? saved.top : null;
    if (lockedTop !== null) {
      preEl.scrollTop = lockedTop;
    } else {
      preEl.scrollTop = preEl.scrollHeight;
    }
    const clearLock = () => {
      lockedTop = null;
    };
    const onScroll = () => {
      const maxScroll = Math.max(0, preEl.scrollHeight - preEl.clientHeight);
      if (lockedTop !== null) {
        if (maxScroll < lockedTop - 2) {
          return;
        }
        if (Math.abs(preEl.scrollTop - lockedTop) > 4) {
          lockedTop = null;
        }
      }
      follow = preEl.scrollHeight - preEl.scrollTop - preEl.clientHeight < 36;
      savedPaneScroll.set(p.scrollKey, { top: preEl.scrollTop, follow });
      notifyPaneScroll(p.scrollKey, preEl.scrollTop);
    };
    const observer = new ResizeObserver(() => {
      if (lockedTop !== null) {
        preEl.scrollTop = lockedTop;
        return;
      }
      if (follow) {
        preEl.scrollTop = preEl.scrollHeight;
        savedPaneScroll.set(p.scrollKey, {
          top: preEl.scrollTop,
          follow: true,
        });
      }
    });
    observer.observe(preEl);
    observer.observe(innerEl);
    preEl.addEventListener("wheel", clearLock, { passive: true });
    preEl.addEventListener("pointerdown", clearLock, { passive: true });
    preEl.addEventListener("scroll", onScroll, { passive: true });
    onCleanup(() => {
      observer.disconnect();
      preEl.removeEventListener("wheel", clearLock);
      preEl.removeEventListener("pointerdown", clearLock);
      preEl.removeEventListener("scroll", onScroll);
    });
  });
  return (
    <pre
      class="scroll"
      ref={preEl}
      data-job-scroller={p.stream}
      aria-busy={p.loading()}
    >
      <div ref={innerEl}>
        <For each={p.content().split("\n")}>
          {(line, i) => (
            <div
              data-origin={
                "Job " + p.handle + " " + p.stream + " L" + (i() + 1)
              }
            >
              {line || " "}
            </div>
          )}
        </For>
      </div>
    </pre>
  );
}

function Job(p: DocumentProps) {
  const handle = p.pane.id.slice(4),
    session_key = p.view.session_key,
    call = p.client.call;
  const [stream, select] = createSignal<"stdout" | "stderr">("stdout"),
    [error, fail] = createSignal(""),
    [sure, ask] = createSignal(false);
  const [data, { refetch }] = createResource(
    () => (p.pane.kind === "agent" ? ("agent" as const) : stream()),
    async (source) => {
      if (source === "agent") {
        const res = await call({
          type: "get_subagent_history",
          session_key,
          handle,
        });
        return { kind: "agent" as const, items: res.items };
      }
      const res = await call({
        type: "get_job_output",
        session_key,
        handle,
        stream: source,
      });
      return {
        kind: "job" as const,
        stream: res.stream ?? source,
        content: res.content,
      };
    },
  );
  const pendingStreamSwitch = () => {
    if (p.pane.kind !== "job") return false;
    const cur = data();
    return !!cur && cur.kind === "job" && cur.stream !== stream();
  };
  const job = () => p.view.attached.jobs.find((j) => j.handle === handle);
  const running = () => ["running", "queued"].includes(job()?.status ?? "");
  onMount(() => {
    const t = setInterval(() => {
      if (running() && !data.loading) void refetch();
    }, 1800);
    onCleanup(() => clearInterval(t));
  });
  return (
    <>
      <div class="document">
        <div class="row">
          <span class="fill">
            {job()?.status} · {handle}
          </span>
          <Show when={p.pane.kind === "job"}>
            <button
              onClick={() =>
                select(stream() === "stdout" ? "stderr" : "stdout")
              }
            >
              {stream()}
            </button>
          </Show>
          <button title="Refresh job" onClick={() => refetch()}>
            <RefreshCw />
          </button>
          <Show when={running()}>
            <button
              class="danger"
              onClick={async () => {
                if (!sure()) return ask(true);
                try {
                  await call({ type: "cancel_job", session_key, handle });
                } catch (e) {
                  fail(String(e));
                }
                ask(false);
              }}
            >
              <Square />
              {sure() ? "Confirm stop" : "Stop"}
            </button>
          </Show>
        </div>
        <code>{job()?.command_or_model}</code>
        <div class="error">{error()}</div>
      </div>
      <Show
        when={!data.error}
        fallback={<p class="error">{String(data.error)}</p>}
      >
        <Show
          when={!pendingStreamSwitch()}
          fallback={<p class="muted">Loading {stream()}…</p>}
        >
          <Show when={data()}>
            {(d) => (
              <Show
                when={d().kind === "job"}
                fallback={
                  <Transcript
                    sessionKey={`${session_key}\0${p.pane.id}`}
                    items={
                      (
                        d() as Extract<
                          NonNullable<ReturnType<typeof data>>,
                          { kind: "agent" }
                        >
                      ).items
                    }
                    onResolveFileLink={async ({ candidate }) => {
                      try {
                        const res = await p.client.call({
                          type: "resolve_transcript_paths",
                          session_key,
                          candidates: [candidate],
                        });
                        const projectPath =
                          p.view.header.project_cwd ||
                          p.view.header.cwd ||
                          p.client.summary(session_key)?.project_path;
                        openResolvedFileLink(
                          res.matches[0],
                          (rel_path, opts) => {
                            window.dispatchEvent(
                              new CustomEvent("pt-open-file", {
                                detail: {
                                  session_key,
                                  rel_path,
                                  line: opts?.line,
                                  resolution: opts?.resolution ?? null,
                                },
                              }),
                            );
                          },
                          projectPath,
                        );
                      } catch {
                        // Ignore unresolvable or remote-unsupported links.
                      }
                    }}
                  />
                }
              >
                <Show when={stream()} keyed>
                  {(activeStream) => (
                    <JobOutputScroller
                      scrollKey={`${session_key}\0${p.pane.id}:${activeStream}`}
                      handle={handle}
                      stream={activeStream}
                      loading={() => data.loading}
                      content={() => {
                        const cur = d();
                        return cur.kind === "job" ? cur.content : "";
                      }}
                    />
                  )}
                </Show>
              </Show>
            )}
          </Show>
        </Show>
      </Show>
    </>
  );
}

function Artifact(
  p: DocumentProps & { relPath?: string; onViewSource?: () => void },
) {
  let frameEl: HTMLIFrameElement | undefined;
  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;
  const attachedFile = () =>
    p.view.attached.artifacts.find((x) => "file:" + x.artifact_key === p.pane.id);
  const attachedSurface = () =>
    p.view.attached.surfaces.find(
      (x) => "surface:" + x.plugin + ":" + x.surface_id === p.pane.id,
    );
  const artifactPath = () => p.relPath ?? attachedFile()?.path ?? "";
  const sourceRelPath = () => {
    if (p.relPath) return p.relPath;
    const raw = attachedFile()?.path;
    if (!raw || !isHtmlRelPath(raw)) return null;
    const projectPath = (
      p.view.header.project_cwd ||
      p.view.header.cwd ||
      p.client.summary(p.view.session_key)?.project_path ||
      ""
    ).replace(/\/+$/, "");
    if (!raw.startsWith("/")) return raw.replace(/^\.\//, "");
    if (projectPath && raw.startsWith(`${projectPath}/`)) {
      return raw.slice(projectPath.length + 1);
    }
    return null;
  };
  const targetKey = () => {
    const s = attachedSurface();
    if (s) return `surface:${s.plugin}:${s.surface_id}:${s.http_path}`;
    const path = artifactPath();
    return path ? `file:${path}` : null;
  };
  const [ticket, { refetch }] = createResource(targetKey, async () => {
    const s = attachedSurface();
    const path = artifactPath();
    if (!s && !path) throw Error("Artifact unavailable");
    const target = s
      ? {
          kind: "plugin_surface" as const,
          plugin: s.plugin,
          surface_id: s.surface_id,
          http_path: s.http_path,
        }
      : { kind: "file" as const, path };
    const t = await p.client.call({
      type: "open_artifact_ticket",
      session_key: p.view.session_key,
      target,
      enable_pointing_overlay: true,
    });
    const u = new URL(t.sandbox_url);
    if (
      u.origin === location.origin ||
      !(
        (u.protocol === "http:" && u.hostname === "127.0.0.1") ||
        (u.protocol === "pt-sandbox:" && u.hostname === "localhost")
      )
    )
      throw Error("Unisolated artifact refused");
    return t;
  });
  onMount(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frameEl || e.source !== frameEl.contentWindow) return;
      if (
        e.data?.kind === "pt_sandbox_scroll" &&
        frameEl.dataset.nonce &&
        e.data.frame_nonce === frameEl.dataset.nonce
      ) {
        const key = scrollKey();
        const top = Number(e.data.top) || 0;
        savedPaneScroll.set(key, {
          top,
          follow: !!e.data.follow,
        });
        notifyPaneScroll(key, top);
      }
    };
    window.addEventListener("message", onMessage);
    onCleanup(() => window.removeEventListener("message", onMessage));
  });
  const canViewSource = () =>
    !!p.onViewSource || (!!sourceRelPath() && !!p.api);
  function handleViewSource() {
    if (p.onViewSource) {
      p.onViewSource();
      return;
    }
    const rel = sourceRelPath();
    if (rel && p.api) {
      p.api().openFile(rel, { line: 1 });
    }
  }
  return (
    <div
      class="artifact-viewer"
      data-artifact-viewer
      data-artifact-path={artifactPath() || undefined}
    >
      <div class="file-bar artifact-bar">
        <span
          class="file-path mono truncate"
          title={artifactPath() || p.pane.title}
        >
          {artifactPath() || p.pane.title}
        </span>
        <Show when={canViewSource()}>
          <button
            type="button"
            class="artifact-toggle-btn"
            data-artifact-view-source
            title="View HTML source in editor"
            onClick={handleViewSource}
          >
            <Code2 />
            <span>View source</span>
          </button>
        </Show>
        <button
          type="button"
          class="artifact-refresh-btn"
          data-artifact-refresh
          title="Refresh artifact from disk"
          onClick={() => void refetch()}
        >
          <RefreshCw />
          <span>Refresh</span>
        </button>
      </div>
      <Show
        when={!ticket.error}
        fallback={<p class="error fs-notice">{String(ticket.error)}</p>}
      >
        <Show when={ticket()}>
          {(t) => (
            <iframe
              ref={frameEl}
              title={p.pane.title}
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
              class="fill"
              data-artifact-frame
              data-nonce={t().frame_nonce}
              src={t().sandbox_url}
              onLoad={() => {
                const saved = savedPaneScroll.get(scrollKey());
                if (saved && saved.top > 0) {
                  frameEl?.contentWindow?.postMessage(
                    {
                      kind: "pt_restore_scroll",
                      frame_nonce: t().frame_nonce,
                      top: saved.top,
                    },
                    "*",
                  );
                }
                if (document.body.classList.contains("pointing")) {
                  frameEl?.contentWindow?.postMessage(
                    {
                      kind: "pt_point_mode",
                      enabled: true,
                      frame_nonce: t().frame_nonce,
                    },
                    "*",
                  );
                }
              }}
            />
          )}
        </Show>
      </Show>
    </div>
  );
}

function PlanDoc(p: DocumentProps) {
  let scroller: HTMLDivElement | undefined;
  usePaneScrollMemory(
    () => scroller,
    () => `${p.view.session_key}\0${p.pane.id}`,
    false,
  );
  return (
    <div class="scroll document" ref={scroller} data-origin="Active plan">
      <div class="doc-inner">
        <Markdown text={p.view.attached.active_plan?.content || ""} />
      </div>
    </div>
  );
}

function TodosDoc(p: DocumentProps) {
  let scroller: HTMLDivElement | undefined;
  usePaneScrollMemory(
    () => scroller,
    () => `${p.view.session_key}\0${p.pane.id}`,
    false,
  );
  return (
    <div class="scroll document" ref={scroller}>
      <div class="doc-inner">
        <For each={p.view.attached.todos}>
          {(t) => (
            <p data-origin={"Todo " + t.id}>
              {t.title} · {t.status}
            </p>
          )}
        </For>
      </div>
    </div>
  );
}

function countFileLines(content: string): number {
  if (!content) return 1;
  let count = 1;
  const end =
    content.endsWith("\n") && content.length > 1
      ? content.length - 1
      : content.length;
  for (let i = 0; i < end; i += 1) {
    if (content.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function formatFileReadError(err: unknown, relPath: string): string {
  const msg = String(err ?? "");
  if (msg.includes("binary_file")) {
    return `Binary file cannot be displayed as text: ${relPath}`;
  }
  if (msg.includes("not_found")) {
    return `File not found: ${relPath}`;
  }
  if (msg.includes("file_too_large")) {
    return msg.replace(/^Error:\s*file_too_large\s*·\s*/, "");
  }
  return msg;
}

function RetainedDiffPreviewView(p: { preview: DiffPreviewSummary }) {
  return (
    <div class="retained-diff-preview" data-retained-diff-preview>
      <div class="retained-diff-head">
        <span class="retained-diff-summary">{p.preview.summary}</span>
        <span class="retained-diff-counts mono">
          <span class="diff-add">+{p.preview.added_lines}</span>{" "}
          <span class="diff-del">−{p.preview.removed_lines}</span>
        </span>
      </div>
      <pre class="retained-diff-lines mono">
        <For each={p.preview.lines}>
          {(line) => {
            if (line.kind === "hunk") {
              return (
                <div class="diff-line hunk muted">
                  @@ -{line.old_start},{line.old_len} +{line.new_start},
                  {line.new_len} @@
                </div>
              );
            }
            const cls =
              line.kind === "added"
                ? "add"
                : line.kind === "removed"
                  ? "del"
                  : "ctx";
            const sign =
              line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " ";
            return (
              <div class={`diff-line ${cls}`} data-retained-diff-line={cls}>
                <span class="sign">{sign}</span>
                <span class="diff-text">{line.text}</span>
              </div>
            );
          }}
        </For>
      </pre>
      <Show when={p.preview.omitted_line_count > 0}>
        <p class="muted retained-diff-omitted">
          … {p.preview.omitted_line_count} more lines omitted
        </p>
      </Show>
    </div>
  );
}

function FileViewer(
  p: DocumentProps & { relPath: string; onPreviewArtifact?: () => void },
) {
  const [editorHandle, setEditorHandle] = createSignal<
    CodeEditorHandle | undefined
  >(undefined);
  const [mdScroller, setMdScroller] = createSignal<HTMLElement | undefined>(
    undefined,
  );
  const [mdMode, setMdMode] = createSignal<"read" | "source">("read");
  const [activeLine, setActiveLine] = createSignal<number | null>(null);
  const [gotoInput, setGotoInput] = createSignal("");
  const [externalChange, setExternalChange] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  const [compareOpen, setCompareOpen] = createSignal(false);
  const [altsOpen, setAltsOpen] = createSignal(false);
  const [bannerDismissed, setBannerDismissed] = createSignal(false);
  const [showRetainedDiff, setShowRetainedDiff] = createSignal(false);
  let altsWrapEl: HTMLDivElement | undefined;

  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;
  const resolution = () => fileResolutionMap()[scrollKey()];
  const isMissingFile = () => {
    const r = resolution();
    return !!r && !r.best;
  };
  const alternatives = () => resolution()?.alternatives ?? [];
  const isMarkdown = () => isMarkdownRelPath(p.relPath);
  const isReadMode = () => isMarkdown() && mdMode() === "read";

  createEffect(() => {
    void resolution()?.seq;
    void p.relPath;
    setAltsOpen(false);
    setBannerDismissed(false);
    setShowRetainedDiff(false);
  });

  createEffect(() => {
    if (!altsOpen()) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (altsWrapEl && !altsWrapEl.contains(ev.target as Node)) {
        setAltsOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setAltsOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  const requestKey = () =>
    isMissingFile()
      ? null
      : {
          ...fsTarget(p.client, p.view),
          rel_path: p.relPath,
        };

  const bufKey = () => fileStateKey(p.view.session_key, p.pane.id);
  const dirtyKey = () => fileStateKey(p.view.session_key, p.relPath);
  const buffer = () => fileBuffers()[bufKey()];
  const saveConflict = () => buffer()?.conflict ?? null;
  const displayedSaveError = () => saveError() || buffer()?.saveError || "";
  const isDirty = () =>
    !!buffer()?.dirty ||
    !!buffer()?.conflict ||
    isFileDirty(bufKey()) ||
    isFileDirty(dirtyKey()) ||
    isFileDirty(p.relPath);

  function clearSaveError() {
    setSaveError("");
    const key = untrack(bufKey);
    setFileBuffers((prev) => {
      const cur = prev[key];
      if (!cur || !cur.saveError) return prev;
      const { saveError: _, ...rest } = cur;
      return { ...prev, [key]: rest };
    });
  }

  const [data, { refetch, mutate }] = createResource(requestKey, (req) =>
    p.client.call({ type: "fs_read", ...req }),
  );

  const loadedData = () => (data.state === "ready" ? data() : undefined);
  const displayedContent = () => buffer()?.content ?? loadedData()?.content ?? "";

  const lineCount = createMemo(() => {
    const res = loadedData();
    return res ? countFileLines(displayedContent()) : 0;
  });

  const conflictDiff = createMemo(() => {
    const conflict = saveConflict();
    if (!conflict || !compareOpen()) return [];
    return computeLineDiff(conflict.diskContent, displayedContent());
  });

  usePaneScrollMemory(
    () => (isReadMode() ? mdScroller() : editorHandle()?.scroller),
    scrollKey,
    false,
  );

  const jumpTarget = () => fileJumpMap()[scrollKey()];

  function selectAlternative(alt: ResolvedFileTarget) {
    setAltsOpen(false);
    const cur = resolution();
    const prevBest: ResolvedFileTarget = cur?.best ?? {
      rel_path: p.relPath,
      abs_path: p.relPath,
      line: null,
      col: null,
      source: "catalog",
      workspace: workspaceNameForRel(p.relPath),
    };
    const seen = new Set<string>([alt.rel_path]);
    const nextAlts: ResolvedFileTarget[] = [];
    for (const item of [prevBest, ...(cur?.alternatives ?? [])]) {
      if (seen.has(item.rel_path)) continue;
      seen.add(item.rel_path);
      nextAlts.push(item);
    }
    const nextRes: ResolvedTranscriptPath = {
      candidate: cur?.candidate ?? alt.rel_path,
      best: alt,
      alternatives: nextAlts,
      fallback_banner: null,
      deleted_workspace: null,
      retained_diff_preview: null,
    };
    p.api?.().openFile(alt.rel_path, {
      line: alt.line ?? undefined,
      resolution: nextRes,
    });
  }

  function applyContentPreservingScroll(res: Awaited<ReturnType<typeof p.client.call<{ type: "fs_read"; rel_path: string }>>>) {
    const prevTop = editorHandle()?.scroller?.scrollTop ?? 0;
    mutate(res);
    requestAnimationFrame(() => {
      const scroller = editorHandle()?.scroller;
      if (!scroller) return;
      scroller.scrollTop = prevTop;
      savedPaneScroll.set(scrollKey(), { top: scroller.scrollTop, follow: false });
    });
  }

  function makeBufferHelpers() {
    const req = untrack(requestKey);
    if (!req) return {};
    return {
      save: (content: string, expectedSha256: string | null) =>
        p.client.call({
          type: "fs_write",
          ...req,
          content,
          expected_sha256: expectedSha256,
        }),
      readLatest: async () => {
        try {
          const latest = await p.client.call({ type: "fs_read", ...req });
          return { content: latest.content, sha256: latest.sha256 };
        } catch {
          return null;
        }
      },
    };
  }

  function pinThisTab() {
    if (p.api) {
      p.api().pinTab(p.pane.id);
    } else {
      window.dispatchEvent(
        new CustomEvent("pt-pin-tab", {
          detail: { session_key: p.view.session_key, pane_id: p.pane.id },
        }),
      );
    }
  }

  function handleEditorChange(nextText: string) {
    const disk = untrack(loadedData);
    if (!disk) return;
    const key = untrack(bufKey);
    const existing = untrack(buffer);
    const baseSha256 = existing?.baseSha256 ?? disk.sha256;
    const diskContent = existing?.diskContent ?? disk.content;
    const dirty = nextText !== diskContent;
    clearSaveError();
    if (!dirty && !existing?.conflict) {
      clearFileBuffer(p.view.session_key, p.pane.id);
      return;
    }
    const helpers = existing?.save ? { save: existing.save, readLatest: existing.readLatest } : makeBufferHelpers();
    setFileBuffers((prev) => ({
      ...prev,
      [key]: {
        content: nextText,
        baseSha256,
        diskContent,
        dirty: dirty || !!existing?.conflict,
        relPath: p.relPath,
        ...(existing?.conflict ? { conflict: existing.conflict } : {}),
        ...helpers,
      },
    }));
    if (dirty) pinThisTab();
  }

  async function refreshConflictFromDisk(key: string) {
    const req = untrack(requestKey);
    let conflict: SaveConflictState = { diskContent: "", currentHash: null, deleted: true };
    if (req) {
      try {
        const latest = await p.client.call({ type: "fs_read", ...req });
        conflict = { diskContent: latest.content, currentHash: latest.sha256, deleted: false };
      } catch {
        // File may have been deleted on disk.
      }
    }
    const curBuf = untrack(buffer);
    const disk = untrack(loadedData);
    const helpers = curBuf?.save ? { save: curBuf.save, readLatest: curBuf.readLatest } : makeBufferHelpers();
    setFileBuffers((prev) => ({
      ...prev,
      [key]: {
        content: curBuf?.content ?? disk?.content ?? "",
        baseSha256: curBuf?.baseSha256 ?? disk?.sha256 ?? "",
        diskContent: curBuf?.diskContent ?? disk?.content ?? "",
        dirty: true,
        relPath: p.relPath,
        conflict,
        ...helpers,
      },
    }));
    setExternalChange(false);
  }

  async function saveWithExpectedHash(expectedSha256: string | null) {
    if (untrack(saving)) return;
    const disk = untrack(loadedData);
    const curBuf = untrack(buffer);
    if (!disk && !curBuf) return;
    const content = curBuf?.content ?? disk?.content ?? "";
    const req = untrack(requestKey);
    if (!req) return;
    const key = untrack(bufKey);
    setSaving(true);
    clearSaveError();
    try {
      const res = await p.client.call({
        type: "fs_write",
        ...req,
        content,
        expected_sha256: expectedSha256,
      });
      mutate({
        rel_path: res.rel_path,
        content,
        sha256: res.sha256,
        size: res.size,
        truncated: false,
      });
      clearFileBuffer(p.view.session_key, p.pane.id);
      setExternalChange(false);
      setCompareOpen(false);
    } catch (err) {
      if (isFileConflictError(err)) {
        await refreshConflictFromDisk(key);
      } else {
        setSaveError(String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    if (!untrack(isDirty) || untrack(saving)) return;
    const curBuf = untrack(buffer);
    const disk = untrack(loadedData);
    const baseSha256 = curBuf?.baseSha256 ?? disk?.sha256 ?? null;
    await saveWithExpectedHash(baseSha256);
  }

  async function handleConflictOverwrite() {
    const conflict = untrack(saveConflict);
    if (!conflict || untrack(saving)) return;
    await saveWithExpectedHash(conflict.currentHash);
  }

  async function handleExternalChange() {
    const req = untrack(requestKey), current = untrack(loadedData);
    if (!req) return;
    const curBuf = untrack(buffer);
    const baselineSha = curBuf?.baseSha256 ?? current?.sha256;
    try {
      const fresh = await p.client.call({ type: "fs_read", ...req });
      if (baselineSha && fresh.sha256 === baselineSha && !untrack(saveConflict)) return;
      if (untrack(saveConflict)) {
        const key = untrack(bufKey);
        setFileBuffers((prev) => {
          const entry = prev[key];
          if (!entry) return prev;
          return {
            ...prev,
            [key]: {
              ...entry,
              conflict: { diskContent: fresh.content, currentHash: fresh.sha256, deleted: false },
            },
          };
        });
        return;
      }
      if (untrack(isDirty)) setExternalChange(true);
      else { setExternalChange(false); applyContentPreservingScroll(fresh); }
    } catch {
      if (untrack(isDirty)) setExternalChange(true);
      else { setExternalChange(false); void refetch(); }
    }
  }

  async function handleExternalReload() {
    const req = untrack(requestKey);
    if (!req) return;
    try { applyContentPreservingScroll(await p.client.call({ type: "fs_read", ...req })); }
    catch { void refetch(); }
    setExternalChange(false);
    setCompareOpen(false);
    setSaveError("");
    clearFileBuffer(p.view.session_key, p.pane.id);
  }

  onMount(() => {
    const onDirtyEvent = (ev: Event) => {
      const d = (ev as CustomEvent<{ key?: string; session_key?: string; rel_path?: string; dirty?: boolean }>).detail;
      if (!d) return;
      if (d.key) setFileDirty(d.key, !!d.dirty);
      else if (d.rel_path === p.relPath && (!d.session_key || d.session_key === p.view.session_key)) {
        setFileDirty(dirtyKey(), !!d.dirty);
      }
    };
    window.addEventListener("pt-set-file-dirty", onDirtyEvent);
    onCleanup(() => window.removeEventListener("pt-set-file-dirty", onDirtyEvent));
  });

  createEffect(() => {
    const req = requestKey();
    setExternalChange(false);
    if (!req) return;
    const { rel_path, ...target } = req;
    let disposed = false, watchId: string | null = null, sub: StreamSubscription | null = null;
    void p.client.call({ type: "fs_watch_start", ...target, paths: [rel_path] })
      .then((res) => {
        if (disposed) { void p.client.call({ type: "fs_watch_stop", watch_id: res.watch_id }).catch(() => {}); return; }
        watchId = res.watch_id;
        sub = subscribeStream(res.stream_name, (frame) => {
          if (disposed) return;
          if (frame.kind === "overflow") return void handleExternalChange();
          if (frame.kind !== "json") return;
          const ev = frame.data as FsWatchEvent | null;
          if (ev && (ev.kind === "rescan" || (Array.isArray(ev.paths) && ev.paths.includes(rel_path)))) {
            void handleExternalChange();
          }
        });
      })
      .catch(() => {});
    onCleanup(() => {
      disposed = true;
      sub?.unsubscribe();
      if (watchId) void p.client.call({ type: "fs_watch_stop", watch_id: watchId }).catch(() => {});
    });
  });

  function scrollToLine(line: number) {
    const handle = editorHandle();
    const total = handle ? handle.view.state.doc.lines : lineCount();
    if (!handle || total === 0) return;
    const clamped = Math.max(1, Math.min(total, Math.floor(line)));
    const key = scrollKey();
    clearPaneScrollLock(key);
    savedPaneScroll.delete(key);
    setActiveLine(clamped);
    setGotoInput(String(clamped));
    handle.scrollToLine(clamped);
    requestAnimationFrame(() => {
      if (!handle.scroller.isConnected) return;
      handle.scrollToLine(clamped);
      requestAnimationFrame(() => {
        if (!handle.scroller.isConnected) return;
        savedPaneScroll.set(key, {
          top: handle.scroller.scrollTop,
          follow: false,
        });
        notifyPaneScroll(key, handle.scroller.scrollTop);
      });
    });
  }

  createEffect(() => {
    const loaded = loadedData();
    const target = jumpTarget();
    if (!loaded || !target) return;
    if (isReadMode()) {
      setMdMode("source");
      return;
    }
    const handle = editorHandle();
    if (!handle) return;
    consumeFileJumpLine(scrollKey(), target.seq);
    scrollToLine(target.line);
  });

  function openLinkedFile(
    relPath: string,
    opts?: { line?: number; pin?: boolean },
  ) {
    if (p.api) {
      p.api().openFile(relPath, opts);
    } else {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: p.view.session_key,
            rel_path: relPath,
            line: opts?.line,
            pin: opts?.pin,
          },
        }),
      );
    }
  }

  function submitGoto(e: Event) {
    e.preventDefault();
    const n = Number(gotoInput().trim());
    if (!Number.isFinite(n) || n < 1) return;
    setFileJumpLine(p.view.session_key, p.pane.id, n);
  }

  return (
    <div
      class="file-viewer"
      data-file-viewer
      data-file-path={p.relPath}
      data-dirty={isDirty() ? "true" : undefined}
    >
      <div class="file-bar">
        <span class="file-path mono truncate" title={p.relPath}>
          {p.relPath}
        </span>
        <Show when={alternatives().length > 0}>
          <div class="file-alts" ref={altsWrapEl}>
            <button
              type="button"
              class="file-alts-toggle"
              data-file-alternatives-toggle
              aria-haspopup="menu"
              aria-expanded={altsOpen()}
              onClick={() => setAltsOpen((v) => !v)}
            >
              <span>
                {alternatives().length === 1
                  ? "1 other location"
                  : `${alternatives().length} other locations`}
              </span>
              <span aria-hidden="true">▾</span>
            </button>
            <Show when={altsOpen()}>
              <div
                class="file-alts-menu"
                data-file-alternatives-menu
                role="menu"
                aria-label="Other matching file locations"
              >
                <For each={alternatives()}>
                  {(alt) => {
                    const ws = alt.workspace ?? workspaceNameForRel(alt.rel_path);
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        class="file-alt-item"
                        data-file-alternative={alt.rel_path}
                        onClick={() => selectAlternative(alt)}
                      >
                        <span class="mono truncate">{alt.rel_path}</span>
                        <Show when={ws}>
                          {(w) => (
                            <span
                              class="file-ws-badge mono"
                              data-workspace-badge={w()}
                            >
                              .workspaces/{w()}
                            </span>
                          )}
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={!isMissingFile()}>
          <Show when={loadedData()}>
            {(res) => (
              <span class="file-meta muted">
                {lineCount()} lines · {formatFileSize(res().size)}
              </span>
            )}
          </Show>
          <Show when={isMarkdown()}>
            <div
              class="md-mode-switch"
              role="group"
              aria-label="Markdown view mode"
              data-md-mode-switch
            >
              <button
                type="button"
                class="md-mode-btn"
                classList={{ chosen: mdMode() === "read" }}
                aria-pressed={mdMode() === "read"}
                data-md-mode="read"
                onClick={() => setMdMode("read")}
              >
                Read
              </button>
              <button
                type="button"
                class="md-mode-btn"
                classList={{ chosen: mdMode() === "source" }}
                aria-pressed={mdMode() === "source"}
                data-md-mode="source"
                onClick={() => setMdMode("source")}
              >
                Source
              </button>
            </div>
          </Show>
          <Show when={!isReadMode()}>
            <form class="file-goto" data-file-goto-form onSubmit={submitGoto}>
              <input
                type="number"
                min="1"
                class="mono file-goto-input"
                data-file-goto-input
                aria-label="Go to line"
                placeholder="Line"
                value={gotoInput()}
                onInput={(e) => setGotoInput(e.currentTarget.value)}
              />
              <button type="submit" title="Jump to line">
                Go
              </button>
            </form>
          </Show>
          <Show when={p.onPreviewArtifact}>
            <button
              type="button"
              class="artifact-toggle-btn"
              data-artifact-preview
              title="Preview isolated HTML artifact"
              onClick={() => p.onPreviewArtifact?.()}
            >
              <Eye />
              <span>Preview artifact</span>
            </button>
          </Show>
          <Show when={!isReadMode() || isDirty()}>
            <button
              type="button"
              class="file-save-btn"
              classList={{ primary: isDirty() }}
              data-file-save
              disabled={!isDirty() || saving()}
              title="Save file (⌘S)"
              onClick={() => void handleSave()}
            >
              <Save />
              <span>{saving() ? "Saving…" : "Save"}</span>
            </button>
          </Show>
          <button
            type="button"
            class="ft-refresh"
            title="Refresh file"
            aria-label="Refresh file"
            onClick={() => {
              if (isDirty()) void handleExternalChange();
              else void refetch();
            }}
          >
            <RefreshCw />
          </button>
        </Show>
      </div>
      <Show
        when={
          !isMissingFile() &&
          resolution()?.fallback_banner &&
          !bannerDismissed()
        }
      >
        <div
          class="file-fallback-banner"
          data-workspace-fallback-banner
          role="status"
        >
          <span class="file-fallback-msg">{resolution()!.fallback_banner}</span>
          <Show when={resolution()?.deleted_workspace}>
            {(ws) => <span class="file-ws-badge mono">.workspaces/{ws()}</span>}
          </Show>
          <button
            type="button"
            class="file-banner-dismiss"
            data-dismiss-fallback-banner
            title="Dismiss notice"
            aria-label="Dismiss notice"
            onClick={() => setBannerDismissed(true)}
          >
            <X />
          </button>
        </div>
      </Show>
      <Show when={displayedSaveError()}>
        <div class="file-error-banner" data-save-error role="alert">
          <span class="error">{displayedSaveError()}</span>
          <button type="button" class="file-external-btn" onClick={clearSaveError}>
            Dismiss
          </button>
        </div>
      </Show>
      <Show when={saveConflict()}>
        <div class="file-conflict-banner" data-save-conflict-banner role="alert">
          <span class="file-external-msg">Changed on disk</span>
          <span class="muted">·</span>
          <button
            type="button"
            class="file-external-btn"
            data-conflict-reload
            disabled={saving()}
            onClick={() => void handleExternalReload()}
          >
            Reload
          </button>
          <span class="muted">·</span>
          <button
            type="button"
            class="file-external-btn"
            data-conflict-compare-btn
            onClick={() => setCompareOpen((v) => !v)}
          >
            Compare
          </button>
          <span class="muted">·</span>
          <button
            type="button"
            class="file-external-btn file-conflict-overwrite"
            data-conflict-overwrite
            disabled={saving()}
            onClick={() => void handleConflictOverwrite()}
          >
            Overwrite
          </button>
        </div>
      </Show>
      <Show when={saveConflict() && compareOpen()}>
        <div class="file-conflict-compare" data-conflict-compare>
          <div class="file-conflict-compare-head">
            <span>Disk (−) vs. unsaved buffer (+)</span>
            <button
              type="button"
              class="file-external-btn"
              data-conflict-compare-close
              aria-label="Close comparison"
              onClick={() => setCompareOpen(false)}
            >
              <X />
              Close
            </button>
          </div>
          <pre class="file-conflict-diff mono">
            <For each={conflictDiff()} fallback={<div class="diff-line ctx">No textual differences</div>}>
              {(row) => (
                <div class={`diff-line ${row.kind}`}>
                  <span class="sign">{row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}</span>
                  <span class="diff-text">{row.text}</span>
                </div>
              )}
            </For>
          </pre>
        </div>
      </Show>
      <Show when={!isMissingFile() && externalChange() && !saveConflict()}>
        <div class="file-external-banner" data-external-change-banner role="status">
          <span class="file-external-msg">Changed on disk</span>
          <span class="muted">·</span>
          <button type="button" class="file-external-btn" data-external-reload onClick={() => void handleExternalReload()}>Reload</button>
          <span class="muted">·</span>
          <button type="button" class="file-external-btn" data-external-keep onClick={() => setExternalChange(false)}>Keep mine</button>
        </div>
      </Show>
      <Show
        when={!isMissingFile()}
        fallback={
          <div class="scroll file-scroll">
            <div class="fs-notice file-missing-notice" data-file-missing-notice>
              <p class="file-missing-title">
                {resolution()?.fallback_banner || "File no longer exists"}
              </p>
              <Show when={resolution()?.deleted_workspace}>
                {(ws) => (
                  <p class="muted file-missing-sub">
                    Workspace <code class="mono">.workspaces/{ws()}</code> was
                    removed and no copy exists at the repository root.
                  </p>
                )}
              </Show>
              <Show when={resolution()?.retained_diff_preview}>
                {(preview) => (
                  <>
                    <button
                      type="button"
                      class="file-retained-diff-btn"
                      data-open-retained-diff
                      aria-expanded={showRetainedDiff()}
                      onClick={() => setShowRetainedDiff((v) => !v)}
                    >
                      {showRetainedDiff()
                        ? "Hide retained diff preview"
                        : "View retained diff preview"}
                    </button>
                    <Show when={showRetainedDiff()}>
                      <RetainedDiffPreviewView preview={preview()} />
                    </Show>
                  </>
                )}
              </Show>
            </div>
          </div>
        }
      >
        <Show
          when={!data.error}
          fallback={
            <div class="scroll file-scroll">
              <div class="fs-notice" data-fs-error>
                <Show
                  when={isUnsupportedRemoteError(data.error)}
                  fallback={
                    <>
                      <p class="error">
                        {formatFileReadError(data.error, p.relPath)}
                      </p>
                      <button type="button" onClick={() => void refetch()}>
                        Retry
                      </button>
                    </>
                  }
                >
                  <p class="muted" data-fs-remote-notice>
                    Not available over SSH yet
                  </p>
                </Show>
              </div>
            </div>
          }
        >
          <Show
            when={loadedData()}
            fallback={
              <div class="scroll file-scroll">
                <p class="muted fs-notice">Loading file…</p>
              </div>
            }
          >
            <Show
              when={isReadMode()}
              fallback={
                <CodeEditor
                  content={displayedContent()}
                  relPath={p.relPath}
                  readOnly={false}
                  activeLine={activeLine()}
                  onChange={handleEditorChange}
                  onSave={() => void handleSave()}
                  onReady={(handle) => setEditorHandle(handle)}
                  onCleanupView={() => setEditorHandle(undefined)}
                />
              }
            >
              <MarkdownView
                content={displayedContent()}
                relPath={p.relPath}
                client={p.client}
                view={p.view}
                onOpenFile={openLinkedFile}
                onScrollerReady={setMdScroller}
              />
            </Show>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

function HtmlArtifactPane(p: DocumentProps & { relPath: string }) {
  const key = () => `${p.view.session_key}\0${p.pane.id}`;
  const isSource = () => !!htmlSourceMode()[key()];
  const isMissing = () => {
    const res = fileResolutionMap()[key()];
    return !!res && !res.best;
  };
  const canPreview = () => !isMissing() && !p.client.isDraft(p.view.session_key);
  return (
    <Show
      when={!isSource() && canPreview()}
      fallback={
        <FileViewer
          {...p}
          relPath={p.relPath}
          onPreviewArtifact={
            canPreview()
              ? () => setHtmlSourceMode(p.view.session_key, p.pane.id, false)
              : undefined
          }
        />
      }
    >
      <Artifact
        {...p}
        relPath={p.relPath}
        onViewSource={() =>
          setHtmlSourceMode(p.view.session_key, p.pane.id, true)
        }
      />
    </Show>
  );
}

export function Document(p: DocumentProps) {
  switch (p.pane.kind) {
    case "plan":
      return <PlanDoc {...p} />;
    case "todos":
      return <TodosDoc {...p} />;
    case "job":
    case "agent":
      return <Job {...p} />;
    case "diff":
      return <Diff {...p} />;
    case "surface":
    case "artifact":
      if (p.pane.id.startsWith("fs:")) {
        return <HtmlArtifactPane {...p} relPath={p.pane.id.slice(3)} />;
      }
      return <Artifact {...p} />;
    case "file": {
      if (p.pane.id === "files") {
        return (
          <FileTree
            client={p.client}
            view={p.view}
            onOpenFile={(relPath, opts) => p.api?.().openFile(relPath, opts)}
          />
        );
      }
      if (p.pane.id.startsWith("fs:")) {
        const relPath = p.pane.id.slice(3);
        if (isHtmlRelPath(relPath)) {
          return <HtmlArtifactPane {...p} relPath={relPath} />;
        }
        const isMissing = () => {
          const res = fileResolutionMap()[`${p.view.session_key}\0${p.pane.id}`];
          return !!res && !res.best;
        };
        return (
          <Show
            when={isImageRelPath(relPath) && !isMissing()}
            fallback={<FileViewer {...p} relPath={relPath} />}
          >
            <ImageViewer client={p.client} view={p.view} relPath={relPath} />
          </Show>
        );
      }
      return <div class="document muted">Unsupported file pane ({p.pane.title})</div>;
    }
    case "terminal":
      return <TerminalPane client={p.client} view={p.view} pane={p.pane} />;
    default:
      return <Json value={p.pane} />;
  }
}
