import { SandboxFrame } from "./SandboxFrame";
import {
  batch,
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
import { formatError } from "./formatError";
import { writeClipboard, type Pane } from "./model";
import type { WorkbenchActions } from "./Workbench";
import type {
  ArtifactSandboxTicket,
  DiffPreviewSummary,
  FsWatchEvent,
  ResolvedFileTarget,
  ResolvedTranscriptPath,
  SessionViewSnapshot,
  TranscriptItem,
} from "./bridge-contract";
import { fetchSubagentHistoryPages } from "./subagentHistory";
import { isActiveJobStatus } from "./jobStatus";
import { Transcript, Markdown, Json, RetainedDiffPreviewView } from "./Transcript";
import { TerminalPane } from "./TerminalPane";
import { DiffViewer } from "./DiffViewer";
import { SessionInfo } from "./SessionInfo";
import {
  ArrowDown,
  Check,
  Code2,
  Copy,
  CornerDownRight,
  Ellipsis,
  ExternalLink,
  Eye,
  Link2,
  RefreshCw,
  Save,
  Search,
  Square,
  WrapText,
  X,
} from "lucide-solid";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { dispatchPaneFindEvent } from "./paneFind";
import {
  normalizeTodoStatus,
  TodoProgressRing,
  TodoStatusIcon,
} from "./TodoBar";
import { FileTree, fsTarget, revealTreeDir } from "./FileTree";
import { CodeEditor, type CodeEditorHandle } from "./CodeEditor";
import {
  MarkdownView,
  dirOf,
  isMarkdownRelPath,
  normalizeRepoPath,
  parseRelativeLinkHref,
} from "./MarkdownView";
import {
  ImageViewer,
  formatFileSize,
  isImageRelPath,
  isUnsupportedRemoteError,
} from "./ImageViewer";
import {
  openExternalUrl,
  subscribeStream,
  type BridgeConnectionState,
  type StreamSubscription,
} from "./transport";
import {
  beginFileRead,
  bumpEditRev,
  clearFileBuffer,
  clearSessionFileBuffers,
  discardAllDirtyBuffers,
  fileStateKey,
  getAllDirtyBuffers,
  getDirtyFilesForSession,
  getEditRev,
  getFileBuffer,
  getSavedSnapshot,
  hasActiveSave,
  hasAnyDirtyBuffers,
  hasPendingWriteContent,
  isFileDirty,
  isFileSaving,
  isTabDirty,
  loadWordWrapPref,
  releaseFileMetadataIfUnused,
  retainFileViewer,
  runQueuedSave,
  saveAllDirtyBuffers,
  saveFileBuffer,
  saveWordWrapPref,
  setFileBuffer,
  setFileDirty,
  updateFileBuffer,
  type DirtyBufferSummary,
  type FileBufferEntry,
  type SaveConflictState,
} from "./documentBuffers";

export {
  clearFileBuffer,
  clearSessionFileBuffers,
  discardAllDirtyBuffers,
  fileStateKey,
  getAllDirtyBuffers,
  getDirtyFilesForSession,
  hasAnyDirtyBuffers,
  isFileDirty,
  isTabDirty,
  releaseFileMetadataIfUnused,
  saveAllDirtyBuffers,
  saveFileBuffer,
  setFileDirty,
  type DirtyBufferSummary,
  type FileBufferEntry,
  type SaveConflictState,
};

export type DocumentProps = {
  view: SessionViewSnapshot;
  pane: Pane;
  client: Live;
  api?: () => WorkbenchActions;
  active?: () => boolean;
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
const TYPING_SYNC_DEFER_MS = 400;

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
export function clearPaneScrollLock(key: string) {
  scrollLockClearers.get(key)?.();
}

export function usePaneScrollMemory(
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
      if (el.clientHeight === 0 && el.scrollHeight === 0) return;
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
      if (el.clientHeight === 0 && el.scrollHeight === 0) return;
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

type AnsiStyle = {
  fg?: number;
  bg?: number;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
};

type AnsiSpan = {
  text: string;
  className: string;
};

type AnsiLine = {
  num: number;
  plain: string;
  spans: AnsiSpan[];
};

function ansiStyleClass(style: AnsiStyle): string {
  const cls: string[] = [];
  if (style.bold) cls.push("ansi-bold");
  if (style.dim) cls.push("ansi-dim");
  if (style.italic) cls.push("ansi-italic");
  if (style.underline) cls.push("ansi-underline");
  if (style.fg !== undefined) cls.push(`ansi-fg-${style.fg}`);
  if (style.bg !== undefined) cls.push(`ansi-bg-${style.bg}`);
  return cls.join(" ");
}

function applySgrParams(style: AnsiStyle, rawParams: string): void {
  const parts = rawParams === "" ? [0] : rawParams.split(";").map((s) => (s === "" ? 0 : Number(s)));
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i];
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      style.fg = undefined;
      style.bg = undefined;
      style.bold = false;
      style.dim = false;
      style.italic = false;
      style.underline = false;
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 3) {
      style.italic = true;
    } else if (code === 4) {
      style.underline = true;
    } else if (code === 22) {
      style.bold = false;
      style.dim = false;
    } else if (code === 23) {
      style.italic = false;
    } else if (code === 24) {
      style.underline = false;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      style.fg = code;
    } else if (code === 39) {
      style.fg = undefined;
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      style.bg = code;
    } else if (code === 49) {
      style.bg = undefined;
    } else if (code === 38 || code === 48) {
      // Skip extended 256-color (5;n) or truecolor (2;r;g;b) params safely.
      const mode = parts[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
    }
  }
}

const ANSI_CSI_RE = /\x1b\[([0-9;?]*)([ -/]*)([@-~])/g;

function parseAnsiLines(text: string): AnsiLine[] {
  const rawLines = text.split("\n");
  const style: AnsiStyle = {};
  return rawLines.map((rawLine, idx) => {
    const spans: AnsiSpan[] = [];
    let plain = "";
    let lastIndex = 0;
    ANSI_CSI_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ANSI_CSI_RE.exec(rawLine)) !== null) {
      if (match.index > lastIndex) {
        const chunk = rawLine.slice(lastIndex, match.index);
        plain += chunk;
        spans.push({ text: chunk, className: ansiStyleClass(style) });
      }
      if (match[3] === "m" && !match[1].includes("?") && match[2] === "") {
        applySgrParams(style, match[1]);
      }
      lastIndex = ANSI_CSI_RE.lastIndex;
    }
    if (lastIndex < rawLine.length) {
      const chunk = rawLine.slice(lastIndex);
      plain += chunk;
      spans.push({ text: chunk, className: ansiStyleClass(style) });
    }
    if (spans.length === 0) {
      spans.push({ text: " ", className: "" });
    }
    return { num: idx + 1, plain, spans };
  });
}

function formatJobElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec < 10 ? totalSec.toFixed(1) : Math.round(totalSec)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, "0")}m`;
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
  const [filter, setFilter] = createSignal("");
  const savedInit = savedPaneScroll.get(p.scrollKey);
  const [following, setFollowing] = createSignal(
    savedInit ? savedInit.follow : true,
  );
  const [canScroll, setCanScroll] = createSignal(false);

  const parsedLines = createMemo(() => parseAnsiLines(p.content()));
  const trimmedFilter = () => filter().trim().toLowerCase();
  const filteredLines = createMemo(() => {
    const q = trimmedFilter();
    const lines = parsedLines();
    if (!q) return lines;
    return lines.filter((line) => line.plain.toLowerCase().includes(q));
  });

  let followRef = savedInit ? savedInit.follow : true;
  let lockedTopRef: number | null =
    savedInit && !savedInit.follow ? savedInit.top : null;

  function updateScrollState() {
    if (!preEl || (preEl.clientHeight === 0 && preEl.scrollHeight === 0)) return;
    const maxScroll = Math.max(0, preEl.scrollHeight - preEl.clientHeight);
    const hasOverflow = maxScroll > 12;
    setCanScroll(hasOverflow);
    if (lockedTopRef !== null) {
      if (maxScroll < lockedTopRef - 2) {
        return;
      }
      if (Math.abs(preEl.scrollTop - lockedTopRef) > 4) {
        lockedTopRef = null;
      }
    }
    const atBottom = !hasOverflow || maxScroll - preEl.scrollTop < 36;
    followRef = atBottom;
    setFollowing(atBottom);
    savedPaneScroll.set(p.scrollKey, { top: preEl.scrollTop, follow: atBottom });
    notifyPaneScroll(p.scrollKey, preEl.scrollTop);
  }

  function jumpToTail() {
    if (!preEl) return;
    lockedTopRef = null;
    followRef = true;
    setFollowing(true);
    preEl.scrollTop = preEl.scrollHeight;
    savedPaneScroll.set(p.scrollKey, { top: preEl.scrollTop, follow: true });
    notifyPaneScroll(p.scrollKey, preEl.scrollTop);
  }

  onMount(() => {
    if (lockedTopRef !== null) {
      preEl.scrollTop = lockedTopRef;
    } else {
      preEl.scrollTop = preEl.scrollHeight;
    }
    const clearLock = () => {
      lockedTopRef = null;
    };
    const observer = new ResizeObserver(() => {
      if (preEl.clientHeight === 0 && preEl.scrollHeight === 0) return;
      const maxScroll = Math.max(0, preEl.scrollHeight - preEl.clientHeight);
      setCanScroll(maxScroll > 12);
      if (lockedTopRef !== null) {
        preEl.scrollTop = lockedTopRef;
        setFollowing(false);
        return;
      }
      if (followRef) {
        preEl.scrollTop = preEl.scrollHeight;
        setFollowing(true);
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
    preEl.addEventListener("scroll", updateScrollState, { passive: true });
    requestAnimationFrame(updateScrollState);
    onCleanup(() => {
      observer.disconnect();
      preEl.removeEventListener("wheel", clearLock);
      preEl.removeEventListener("pointerdown", clearLock);
      preEl.removeEventListener("scroll", updateScrollState);
    });
  });

  return (
    <div class="job-output-shell">
      <div class="job-filter-bar" data-job-filter-bar>
        <Search class="ft-filter-icon" aria-hidden="true" />
        <input
          type="text"
          class="ft-filter-input mono"
          data-job-filter-input
          aria-label={`Filter ${p.stream} output`}
          placeholder={`Filter ${p.stream}…`}
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <Show when={trimmedFilter()}>
          <span class="job-filter-count mono muted" data-job-filter-count>
            {filteredLines().length}/{parsedLines().length}
          </span>
          <button
            type="button"
            class="ft-filter-clear"
            data-job-filter-clear
            aria-label="Clear filter"
            title="Clear filter"
            onClick={() => setFilter("")}
          >
            <X />
          </button>
        </Show>
      </div>
      <div class="job-scroller-wrap">
        <pre
          class="scroll job-output-pre mono"
          ref={preEl}
          data-job-scroller={p.stream}
          aria-busy={p.loading()}
        >
          <div class="job-output-inner" ref={innerEl}>
            <For
              each={filteredLines()}
              fallback={
                <div class="job-filter-empty muted" data-job-filter-empty>
                  No lines match “{filter().trim()}”.
                </div>
              }
            >
              {(line) => (
                <div
                  class="job-line"
                  data-job-line={line.num}
                  data-origin={
                    "Job " + p.handle + " " + p.stream + " L" + line.num
                  }
                >
                  <span class="job-line-num" aria-hidden="true">
                    {line.num}
                  </span>
                  <span class="job-line-text">
                    <For each={line.spans}>
                      {(span) =>
                        span.className ? (
                          <span class={span.className}>{span.text}</span>
                        ) : (
                          <>{span.text}</>
                        )
                      }
                    </For>
                  </span>
                </div>
              )}
            </For>
          </div>
        </pre>
        <Show when={canScroll() && !following()}>
          <button
            type="button"
            class="job-follow-pill"
            data-job-follow-tail
            onClick={jumpToTail}
          >
            <ArrowDown />
            <span>Follow tail</span>
          </button>
        </Show>
      </div>
    </div>
  );
}

function Job(p: DocumentProps) {
  const handle = p.pane.id.slice(4),
    session_key = p.view.session_key,
    call = p.client.call;
  const [stream, select] = createSignal<"stdout" | "stderr">("stdout"),
    [error, fail] = createSignal(""),
    [sure, ask] = createSignal(false),
    [copied, setCopied] = createSignal(false),
    [nowMs, setNowMs] = createSignal(Date.now());
  let subagentItems: TranscriptItem[] = [];
  let subagentNextOffset = 0;
  let subagentFetchSeq = 0;
  let disposed = false;
  let latestFetchGen = 0;
  let inFlightLatestFetch = false;
  let pendingTerminalRefetch = false;
  onCleanup(() => {
    disposed = true;
    pendingTerminalRefetch = false;
  });
  const [data, { refetch }] = createResource(
    () => (p.pane.kind === "agent" ? ("agent" as const) : stream()),
    async (source) => {
      const fetchGen = ++latestFetchGen;
      inFlightLatestFetch = true;
      try {
        if (source === "agent") {
          const seq = ++subagentFetchSeq;
          const page = await fetchSubagentHistoryPages(
            (offset) =>
              call({
                type: "get_subagent_history",
                session_key,
                handle,
                ...(offset > 0 ? { offset } : {}),
              }),
            {
              initialItems: subagentItems,
              startOffset: subagentNextOffset,
            },
          );
          if (seq === subagentFetchSeq) {
            subagentItems = page.items;
            subagentNextOffset = page.nextOffset;
          }
          return {
            kind: "agent" as const,
            items: page.items,
            truncated: page.truncated,
            nonAdvancing: page.nonAdvancing,
            nextOffset: page.nextOffset,
          };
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
      } finally {
        if (fetchGen === latestFetchGen) {
          inFlightLatestFetch = false;
          if (!disposed && pendingTerminalRefetch) {
            pendingTerminalRefetch = false;
            queueMicrotask(() => {
              if (!disposed) void refetch();
            });
          }
        }
      }
    },
  );
  const pendingStreamSwitch = () => {
    if (p.pane.kind !== "job") return false;
    const cur = data();
    return !!cur && cur.kind === "job" && cur.stream !== stream();
  };
  const job = () => p.view.attached.jobs.find((j) => j.handle === handle);
  const running = () => isActiveJobStatus(job()?.status);
  const titleText = () => (job()?.label || "").trim() || handle;
  const elapsedLabel = createMemo(() => {
    const j = job();
    if (!j) return "";
    if (typeof j.duration_ms === "number" && Number.isFinite(j.duration_ms)) {
      return formatJobElapsed(j.duration_ms);
    }
    if (j.started_at) {
      const started = Date.parse(j.started_at);
      if (Number.isFinite(started)) {
        return formatJobElapsed(Math.max(0, nowMs() - started));
      }
    }
    return "";
  });

  onMount(() => {
    const poll = setInterval(() => {
      if (running() && !data.loading) void refetch();
    }, 1800);
    const tick = setInterval(() => {
      if (running()) setNowMs(Date.now());
    }, 1000);
    onCleanup(() => {
      clearInterval(poll);
      clearInterval(tick);
    });
  });

  let wasActive = false;
  createEffect(() => {
    const currentJob = job();
    const active = isActiveJobStatus(currentJob?.status);
    if (wasActive && !active && currentJob) {
      if (inFlightLatestFetch || untrack(() => data.loading)) {
        pendingTerminalRefetch = true;
      } else {
        void refetch();
      }
    } else if (active) {
      pendingTerminalRefetch = false;
    }
    wasActive = active;
  });

  createEffect(() => {
    if (!running() && sure()) {
      ask(false);
    }
  });

  createEffect(() => {
    if (!sure()) return;
    const timer = setTimeout(() => ask(false), 3000);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ask(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  const canCopyJobText = () => {
    if (p.pane.kind !== "job") return true;
    if (data.loading || data.error) return false;
    const cur = data();
    return !!cur && cur.kind === "job" && cur.stream === stream();
  };

  async function copyJobText() {
    if (!canCopyJobText()) return;
    const cur = data();
    const text =
      p.pane.kind === "job"
        ? cur && cur.kind === "job" && cur.stream === stream()
          ? cur.content
          : null
        : job()?.command_or_model || titleText();
    if (text === null) return;
    const ok = await writeClipboard(text);
    if (!ok) {
      setCopied(false);
      fail("Clipboard copy failed.");
      return;
    }
    fail("");
    setCopied(true);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div class="job-pane" data-job-pane={handle}>
      <div class="pane-head job-pane-head" data-job-header>
        <div class="pane-head-row">
          <div class="pane-head-title-group">
            <span
              class="pane-head-title truncate"
              data-job-title
              title={
                job()?.label && job()?.label !== handle
                  ? `${job()!.label} (${handle})`
                  : handle
              }
            >
              {titleText()}
            </span>
            <Show when={job()?.status}>
              {(st) => (
                <span
                  class={`rs-bg-task-status is-${st()}`}
                  data-job-status={st()}
                >
                  {st()}
                </span>
              )}
            </Show>
            <Show when={elapsedLabel()}>
              {(el) => (
                <span class="job-elapsed mono" data-job-elapsed>
                  {el()}
                </span>
              )}
            </Show>
          </div>
          <div class="pane-head-actions">
            <Show when={p.pane.kind === "job"}>
              <div
                class="md-mode-switch job-stream-switch"
                role="group"
                aria-label="Job output stream"
                data-job-stream-switch
              >
                <button
                  type="button"
                  class="md-mode-btn"
                  classList={{ chosen: stream() === "stdout" }}
                  aria-pressed={stream() === "stdout"}
                  data-job-stream="stdout"
                  onClick={() => select("stdout")}
                >
                  stdout
                </button>
                <button
                  type="button"
                  class="md-mode-btn"
                  classList={{ chosen: stream() === "stderr" }}
                  aria-pressed={stream() === "stderr"}
                  data-job-stream="stderr"
                  onClick={() => select("stderr")}
                >
                  stderr
                </button>
              </div>
            </Show>
            <button
              type="button"
              class="file-icon-btn"
              data-job-copy
              disabled={!canCopyJobText()}
              title={
                copied()
                  ? "Copied"
                  : p.pane.kind === "job"
                    ? `Copy ${stream()}`
                    : "Copy command"
              }
              aria-label={
                p.pane.kind === "job" ? `Copy ${stream()}` : "Copy command"
              }
              onClick={() => void copyJobText()}
            >
              <Show when={copied()} fallback={<Copy />}>
                <Check />
              </Show>
            </button>
            <button
              type="button"
              class="file-icon-btn"
              data-job-refresh
              title="Refresh job"
              aria-label="Refresh job"
              onClick={() => {
                pendingTerminalRefetch = false;
                if (p.pane.kind === "agent") {
                  subagentItems = [];
                  subagentNextOffset = 0;
                  subagentFetchSeq += 1;
                }
                void refetch();
              }}
            >
              <RefreshCw />
            </button>
            <Show when={running()}>
              <button
                type="button"
                class="pane-head-btn danger job-stop-btn"
                classList={{ armed: sure() }}
                data-job-stop
                data-job-stop-armed={sure() ? "true" : undefined}
                title={
                  sure()
                    ? "Click again to stop (Esc or wait 3s to cancel)"
                    : "Stop job"
                }
                onClick={async () => {
                  if (!sure()) {
                    ask(true);
                    return;
                  }
                  try {
                    await call({ type: "cancel_job", session_key, handle });
                    fail("");
                  } catch (e) {
                    fail(formatError(e));
                  }
                  ask(false);
                }}
              >
                <Square />
                <span>{sure() ? "Confirm stop" : "Stop"}</span>
              </button>
            </Show>
          </div>
        </div>
        <Show when={job()?.command_or_model}>
          {(cmd) => (
            <code
              class="pane-head-sub mono truncate"
              data-job-command
              title={cmd()}
            >
              {cmd()}
            </code>
          )}
        </Show>
        <Show when={error()}>
          <div class="job-head-error error" data-job-error>{error()}</div>
        </Show>
      </div>
      <Show
        when={!data.error}
        fallback={<p class="error job-pane-msg">{formatError(data.error)}</p>}
      >
        <Show
          when={!pendingStreamSwitch()}
          fallback={<p class="muted job-pane-msg">Loading {stream()}…</p>}
        >
          <Show when={data()}>
            {(d) => (
              <Show
                when={d().kind === "job"}
                fallback={(() => {
                  const agentData = () =>
                    d() as Extract<
                      NonNullable<ReturnType<typeof data>>,
                      { kind: "agent" }
                    >;
                  return (
                    <>
                      <Show when={agentData().nonAdvancing}>
                        <div
                          class="job-history-banner is-error"
                          role="alert"
                          data-subagent-pagination-error
                        >
                          <span>
                            History pagination stalled at message{" "}
                            {agentData().nextOffset}: server reported more
                            messages without advancing offset.
                          </span>
                          <button
                            type="button"
                            class="pane-head-btn"
                            data-subagent-load-more
                            disabled={data.loading}
                            onClick={() => void refetch()}
                          >
                            {data.loading ? "Loading…" : "Retry"}
                          </button>
                        </div>
                      </Show>
                      <Show
                        when={
                          agentData().truncated && !agentData().nonAdvancing
                        }
                      >
                        <div
                          class="job-history-banner"
                          data-subagent-truncated
                        >
                          <span>
                            Showing first {agentData().nextOffset} messages —
                            more history is available.
                          </span>
                          <button
                            type="button"
                            class="pane-head-btn"
                            data-subagent-load-more
                            disabled={data.loading}
                            onClick={() => void refetch()}
                          >
                            {data.loading ? "Loading…" : "Load more"}
                          </button>
                        </div>
                      </Show>
                      <Transcript
                        sessionKey={`${session_key}\0${p.pane.id}`}
                        readAttachment={(artifact_id, offset) =>
                          p.client.call({
                            type: "read_attachment",
                            session_key,
                            artifact_id,
                            offset,
                          })
                        }
                        items={agentData().items}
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
                    </>
                  );
                })()}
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
    </div>
  );
}

function Artifact(
  p: DocumentProps & { relPath?: string; onViewSource?: () => void },
) {
  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;
  const attachedFile = () =>
    p.view.attached.artifacts.find((x) => "file:" + x.artifact_key === p.pane.id);
  const attachedSurface = () =>
    p.view.attached.surfaces.find(
      (x) => "surface:" + x.plugin + ":" + x.surface_id === p.pane.id,
    );
  const artifactPath = () => p.relPath ?? attachedFile()?.path ?? "";
  const targetKey = () => {
    const s = attachedSurface();
    if (s) return `surface:${s.plugin}:${s.surface_id}:${s.http_path}`;
    const path = artifactPath();
    return path ? `file:${path}` : null;
  };
  const [resolvedTicket, setResolvedTicket] =
    createSignal<ArtifactSandboxTicket | null>(null);
  let ticketGen = 0;
  createEffect(() => {
    targetKey();
    ticketGen += 1;
    setResolvedTicket(null);
  });
  const watchRelPath = createMemo(() => {
    const ticket = resolvedTicket();
    if (!ticket || ticket.is_scratch) return null;
    return ticket.project_rel_path ?? null;
  });
  const sourceRelPath = createMemo(() => {
    const ticket = resolvedTicket();
    if (!ticket || ticket.is_scratch || ticket.content_kind !== "html") {
      return null;
    }
    return ticket.project_rel_path ?? null;
  });
  const [refresh, setRefresh] = createSignal(0);
  const refetch = () => {
    ticketGen += 1;
    setRefresh((n) => n + 1);
  };
  onCleanup(() => {
    ticketGen += 1;
  });
  async function openTicket() {
    const reqGen = ++ticketGen;
    const expectedKey = targetKey();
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
    const ticket = await p.client.call({
      type: "open_artifact_ticket",
      session_key: p.view.session_key,
      target,
      enable_pointing_overlay: true,
    });
    if (reqGen === ticketGen && targetKey() === expectedKey) {
      setResolvedTicket(ticket);
    }
    return ticket;
  }
  async function openFile(candidate: string) {
    const res = await p.client.call({
      type: "resolve_transcript_paths", ...fsTarget(p.client, p.view), candidates: [candidate],
    });
    if (p.api && res.matches[0]?.best) openResolvedFileLink(res.matches[0], p.api().openFile);
  }
  const [watchPaused, setWatchPaused] = createSignal(false);
  const [watchPauseReason, setWatchPauseReason] = createSignal<string | null>(null);
  const [watchRetrySeq, setWatchRetrySeq] = createSignal(0);

  let prevBridgeState: BridgeConnectionState | undefined;
  let pendingReconnectRefresh = false;
  createEffect(() => {
    const state = p.client.bridgeState?.();
    if (!state) return;
    if (
      prevBridgeState &&
      prevBridgeState !== "connected" &&
      state === "connected"
    ) {
      if (untrack(watchRelPath)) {
        pendingReconnectRefresh = true;
        setWatchRetrySeq((n) => n + 1);
      } else {
        refetch();
      }
    }
    prevBridgeState = state;
  });

  createEffect(() => {
    const path = watchRelPath();
    const target = fsTarget(p.client, p.view);
    watchRetrySeq();
    const shouldRefreshAfterReady = pendingReconnectRefresh;
    pendingReconnectRefresh = false;
    setWatchPaused(false);
    setWatchPauseReason(null);
    if (!path) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let watchId: string | null = null;
    let sub: StreamSubscription | null = null;
    const retireWatch = () => {
      const retiredSub = sub;
      sub = null;
      retiredSub?.unsubscribe();
      const retiredWatchId = watchId;
      watchId = null;
      if (retiredWatchId) {
        void p.client.call({ type: "fs_watch_stop", watch_id: retiredWatchId }).catch(() => {});
      }
    };
    const pauseWatch = (reason?: string | null) => {
      if (disposed) return;
      retireWatch();
      setWatchPauseReason(reason?.trim() || null);
      setWatchPaused(true);
    };
    void (async () => {
      try {
        const { watch_id, stream_name } = await p.client.call({
          type: "fs_watch_start",
          ...target,
          paths: [path],
        });
        if (disposed) {
          void p.client.call({ type: "fs_watch_stop", watch_id }).catch(() => {});
          return;
        }
        watchId = watch_id;
        let streamClosed = false;
        const nextSub = subscribeStream(stream_name, (frame) => {
          if (disposed || streamClosed) return;
          if (frame.kind === "closed") {
            streamClosed = true;
            pauseWatch(frame.reason);
            return;
          }
          const ev = frame.kind === "json" ? (frame.data as FsWatchEvent) : null;
          if (frame.kind === "overflow" || ev?.kind === "rescan" || ev?.paths?.includes(path)) {
            clearTimeout(timer);
            timer = setTimeout(refetch, 200);
          }
        });
        if (streamClosed || disposed) {
          nextSub.unsubscribe();
          retireWatch();
          return;
        }
        sub = nextSub;
        if (nextSub.ready) {
          await nextSub.ready;
          if (disposed || streamClosed || sub !== nextSub) return;
        }
        setWatchPaused(false);
        setWatchPauseReason(null);
        if (shouldRefreshAfterReady) {
          refetch();
        }
      } catch (err) {
        if (disposed) {
          retireWatch();
          return;
        }
        retireWatch();
        if (!isUnsupportedRemoteError(err)) {
          const reason = formatError(err, "");
          setWatchPauseReason(reason || null);
          setWatchPaused(true);
        }
        if (shouldRefreshAfterReady) {
          refetch();
        }
      }
    })();
    onCleanup(() => {
      disposed = true;
      clearTimeout(timer);
      retireWatch();
    });
  });
  const canViewSource = () => {
    const rel = sourceRelPath();
    if (!rel) return false;
    return !!p.onViewSource || !!p.api;
  };
  function handleViewSource() {
    const rel = sourceRelPath();
    if (!rel) return;
    if (p.onViewSource && rel === p.relPath) {
      p.onViewSource();
      return;
    }
    if (p.api) {
      p.api().openFile(rel, { line: 1 });
    }
  }
  return (
    <div
      class="artifact-viewer"
      data-artifact-viewer
      data-artifact-path={artifactPath() || undefined}
    >
      <div class="file-bar file-toolbar artifact-bar">
        <div class="file-head">
          <span
            class="file-path mono truncate"
            title={artifactPath() || p.pane.title}
          >
            {artifactPath() || p.pane.title}
          </span>
        </div>
        <div class="file-actions">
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
            title={
              attachedSurface()
                ? "Refresh surface"
                : "Refresh artifact from disk"
            }
            onClick={() => {
              if (watchPaused()) setWatchRetrySeq((n) => n + 1);
              void refetch();
            }}
          >
            <RefreshCw />
            <span>Refresh</span>
          </button>
        </div>
      </div>
      <Show when={watchPaused()}>
        <div
          class="watch-paused-notice"
          data-watch-paused-notice
          data-watch-pause-reason={watchPauseReason() ?? undefined}
          title={watchPauseReason() ?? undefined}
          role="status"
        >
          <span class="muted">
            {watchPauseReason()
              ? `Auto-refresh paused: ${watchPauseReason()}`
              : "Auto-refresh paused"}
          </span>
          <button
            type="button"
            class="file-external-btn"
            data-watch-paused-refresh
            onClick={() => {
              setWatchRetrySeq((n) => n + 1);
              void refetch();
            }}
          >
            Refresh
          </button>
        </div>
      </Show>
      <SandboxFrame
        sessionKey={p.view.session_key}
        path={targetKey() ?? ""}
        title={p.pane.title}
        refresh={refresh()}
        openTicket={openTicket}
        revokeTicket={(sandbox_url) =>
          void p.client
            .call({ type: "revoke_artifact_ticket", sandbox_url })
            .catch(() => {})
        }
        scrollTop={savedPaneScroll.get(scrollKey())?.top}
        onScroll={(top, follow) => {
          savedPaneScroll.set(scrollKey(), { top, follow });
          notifyPaneScroll(scrollKey(), top);
        }}
        onOpenFile={candidate => void openFile(candidate).catch(console.warn)}
      />
    </div>
  );
}

function PlanDoc(p: DocumentProps) {
  let scroller: HTMLDivElement | undefined;
  const [copied, setCopied] = createSignal(false);
  const [copyError, setCopyError] = createSignal("");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  usePaneScrollMemory(
    () => scroller,
    () => `${p.view.session_key}\0${p.pane.id}`,
    false,
  );

  const plan = () => p.view.attached.active_plan;
  const planPath = () => (plan()?.path ?? "").trim();
  const planContent = () => plan()?.content ?? "";
  const hasContent = () => planContent().trim().length > 0;

  async function copyMarkdown() {
    if (!hasContent()) return;
    const ok = await writeClipboard(planContent());
    if (!ok) {
      setCopied(false);
      setCopyError("Clipboard copy failed.");
      return;
    }
    setCopyError("");
    setCopied(true);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div class="plan-pane" data-plan-pane>
      <div class="pane-head plan-pane-head" data-plan-header>
        <div class="pane-head-row">
          <div class="pane-head-title-group">
            <span
              class="plan-path mono truncate"
              data-plan-path
              title={planPath() || "Active plan"}
            >
              {planPath() || "Active plan"}
            </span>
          </div>
          <div class="pane-head-actions">
            <button
              type="button"
              class="pane-head-btn"
              data-plan-copy
              disabled={!hasContent()}
              title={copied() ? "Copied Markdown" : "Copy Markdown"}
              onClick={() => void copyMarkdown()}
            >
              <Show when={copied()} fallback={<Copy />}>
                <Check />
              </Show>
              <span>{copied() ? "Copied" : "Copy Markdown"}</span>
            </button>
          </div>
        </div>
        <Show when={copyError()}>
          <div class="job-head-error error" data-plan-copy-error>
            {copyError()}
          </div>
        </Show>
      </div>
      <div
        class="scroll document plan-scroll"
        ref={scroller}
        data-origin="Active plan"
      >
        <Show
          when={hasContent()}
          fallback={
            <div class="pane-empty plan-empty muted" data-plan-empty>
              No active plan yet.
            </div>
          }
        >
          <div class="doc-inner plan-body" data-plan-body>
            <Markdown text={planContent()} />
          </div>
        </Show>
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

  const turnInFlight = () =>
    !!p.client.summary(p.view.session_key)?.activity.turn_in_flight;

  const items = createMemo(() =>
    (p.view.attached.todos ?? []).map((entry) => ({
      id: entry.id,
      title: (entry.title || entry.id || "").trim(),
      status: normalizeTodoStatus(entry.status),
      rawStatus: (entry.status ?? "").trim() || "(empty)",
      dependsOn: Array.isArray(entry.depends_on)
        ? entry.depends_on.filter(Boolean)
        : [],
    })),
  );
  const titleById = createMemo(() => {
    const map = new Map<string, string>();
    for (const item of items()) {
      map.set(item.id, item.title);
    }
    return map;
  });
  const completedCount = createMemo(
    () => items().filter((t) => t.status === "completed").length,
  );
  const totalCount = () => items().length;
  const progressPct = createMemo(() =>
    totalCount() ? Math.round((completedCount() / totalCount()) * 100) : 0,
  );

  return (
    <div class="todos-pane" data-todos-pane>
      <div class="pane-head todos-pane-head" data-todos-header>
        <div class="pane-head-row">
          <div class="pane-head-title-group">
            <TodoProgressRing
              pct={progressPct()}
              complete={totalCount() > 0 && completedCount() === totalCount()}
            />
            <span class="pane-head-title">Todos</span>
            <span class="todos-doc-count mono" data-todos-doc-count>
              {completedCount()}/{totalCount()} steps
            </span>
          </div>
        </div>
      </div>
      <div class="scroll document todos-scroll" ref={scroller}>
        <Show
          when={totalCount() > 0}
          fallback={
            <div class="pane-empty todos-empty muted" data-todos-empty>
              No todos yet.
            </div>
          }
        >
          <div class="doc-inner todos-doc-inner">
            <ul class="todos-doc-list" data-todos-doc-list>
              <For each={items()}>
                {(item) => (
                  <li
                    class={`todo-bar-item todos-doc-item is-${item.status}`}
                    data-origin={"Todo " + item.id}
                    data-todo-doc-item={item.id}
                    data-todo-status={item.status}
                  >
                    <TodoStatusIcon
                      status={item.status}
                      rawStatus={item.rawStatus}
                      turnInFlight={turnInFlight()}
                    />
                    <div class="todos-doc-main">
                      <div class="todos-doc-title-row">
                        <span class="todo-item-title">{item.title}</span>
                        <Show when={item.status === "unknown"}>
                          <span
                            class="todo-status-unknown-badge mono"
                            data-todo-unknown-status={item.rawStatus}
                          >
                            {item.rawStatus}
                          </span>
                        </Show>
                      </div>
                      <Show when={item.dependsOn.length > 0}>
                        <div class="todo-deps" data-todo-deps>
                          <For each={item.dependsOn}>
                            {(dep) => {
                              const resolved = () => titleById().get(dep);
                              return (
                                <span
                                  class="todo-dep-chip mono"
                                  data-todo-dep={dep}
                                  title={
                                    resolved()
                                      ? `Depends on ${dep}: ${resolved()}`
                                      : `Depends on ${dep}`
                                  }
                                >
                                  <Link2 aria-hidden="true" />
                                  <span>{dep}</span>
                                </span>
                              );
                            }}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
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

function isFileTooLargeError(err: unknown): boolean {
  return String(err ?? "").includes("file_too_large");
}

function formatFileReadError(err: unknown, relPath: string): string {
  const raw = String(err ?? "");
  if (raw.includes("binary_file")) {
    return `Binary file cannot be displayed as text: ${relPath}`;
  }
  if (raw.includes("not_found")) {
    return `File not found: ${relPath}`;
  }
  return formatError(err);
}

function fsTargetIdentity(
  req:
    | { session_key?: string; host_id?: string; project_root?: string }
    | null
    | undefined,
): string {
  if (!req) return "";
  if (req.session_key) return `session:${req.session_key}`;
  return `draft:${req.host_id ?? "local"}\0${(req.project_root ?? "").replace(/\/+$/, "")}`;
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
  const [mdMode, setMdMode] = createSignal<"read" | "live" | "source">("live");
  const [activeLine, setActiveLine] = createSignal<number | null>(null);
  const [gotoInput, setGotoInput] = createSignal("");
  const [gotoOpen, setGotoOpen] = createSignal(false);
  const [wordWrap, setWordWrap] = createSignal(
    loadWordWrapPref(isMarkdownRelPath(p.relPath)),
  );
  const [externalChange, setExternalChange] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  const [compareOpen, setCompareOpen] = createSignal(false);
  const [reloadRev, setReloadRev] = createSignal(0);
  const [altsOpen, setAltsOpen] = createSignal(false);
  const [bannerDismissed, setBannerDismissed] = createSignal(false);
  const [showRetainedDiff, setShowRetainedDiff] = createSignal(false);
  const [copiedPath, setCopiedPath] = createSignal(false);
  const [toolbarWidth, setToolbarWidth] = createSignal(0);
  const [overflowMenu, setOverflowMenu] = createSignal<{ x: number; y: number } | null>(null);
  let viewerEl: HTMLDivElement | undefined;
  let toolbarEl: HTMLDivElement | undefined;
  let overflowBtnEl: HTMLButtonElement | undefined;
  let altsToggleEl: HTMLButtonElement | undefined;
  let gotoPopoverEl: HTMLFormElement | undefined;
  let gotoInputEl: HTMLInputElement | undefined;
  type FsReadResult = Awaited<
    ReturnType<typeof p.client.call<{ type: "fs_read"; rel_path: string }>>
  >;
  let readGen = 0;
  let adoptedReadGen = 0;
  let activeReadTarget = "";
  let latestAdoptedRead: FsReadResult | undefined;
  let lastEditAt = 0;
  let deferredSyncTimer: ReturnType<typeof setTimeout> | undefined;

  function syncReadTarget(targetId: string): void {
    if (activeReadTarget !== targetId) {
      activeReadTarget = targetId;
      readGen += 1;
      adoptedReadGen = 0;
      latestAdoptedRead = undefined;
    }
  }

  const isActive = () => (p.active ? p.active() : true);
  const hostId = () => p.client.summary(p.view.session_key)?.host_id ?? "local";
  const isRemote = () => hostId() !== "local";
  const projectRoot = () =>
    p.client.summary(p.view.session_key)?.project_path ||
    p.view.header.project_cwd ||
    p.view.header.cwd ||
    "";
  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;
  const resolution = () => fileResolutionMap()[scrollKey()];
  const isMissingFile = () => {
    const r = resolution();
    return !!r && !r.best;
  };
  const alternatives = () => resolution()?.alternatives ?? [];
  const isMarkdown = () => isMarkdownRelPath(p.relPath);
  let lastWrapIsMarkdown = isMarkdownRelPath(p.relPath);
  createEffect(() => {
    const md = isMarkdown();
    if (md !== lastWrapIsMarkdown) {
      lastWrapIsMarkdown = md;
      setWordWrap(loadWordWrapPref(md));
    }
  });
  function toggleWordWrap(): void {
    const md = isMarkdown();
    setWordWrap((prev) => {
      const next = !prev;
      saveWordWrapPref(md, next);
      return next;
    });
  }
  const isReadMode = () => isMarkdown() && mdMode() === "read";
  const compactToolbar = () => {
    const w = toolbarWidth();
    if (w <= 0) return false;
    if (isMarkdown() || p.onPreviewArtifact) return w < 440;
    return w < 360;
  };
  const iconOnlySave = () => {
    const w = toolbarWidth();
    if (w <= 0) return false;
    return isMarkdown() ? w < 310 : w < 260;
  };
  const hideDirCrumbs = () => {
    const w = toolbarWidth();
    return w > 0 && w < 310;
  };
  const pathBreadcrumbs = createMemo(() => {
    const parts = p.relPath.split("/").filter(Boolean);
    if (parts.length === 0) {
      return { dirs: [] as Array<{ label: string; path: string }>, file: p.relPath };
    }
    const file = parts[parts.length - 1];
    const dirs = parts.slice(0, -1).map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join("/"),
    }));
    return { dirs, file };
  });

  function openBreadcrumbDir(dirPath: string) {
    revealTreeDir(p.view.session_key, dirPath);
    p.api?.().action("openFiles");
  }

  createEffect(() => {
    if (!isActive()) {
      setAltsOpen(false);
      setGotoOpen(false);
      setOverflowMenu(null);
    }
  });

  createEffect(() => {
    if (isReadMode()) {
      setGotoOpen(false);
    }
  });

  createEffect(() => {
    if (!gotoOpen()) return;
    requestAnimationFrame(() => {
      gotoInputEl?.focus();
      gotoInputEl?.select();
    });
    const onPointerDown = (ev: MouseEvent) => {
      if (gotoPopoverEl && !gotoPopoverEl.contains(ev.target as Node)) {
        setGotoOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setGotoOpen(false);
        editorHandle()?.view.focus();
      }
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  createEffect(() => {
    void resolution()?.seq;
    void p.relPath;
    setAltsOpen(false);
    setBannerDismissed(false);
    setShowRetainedDiff(false);
  });

  const requestKey = () =>
    isMissingFile()
      ? null
      : {
          ...fsTarget(p.client, p.view),
          rel_path: p.relPath,
        };
  const currentTargetKey = () => fsTargetIdentity(requestKey());

  const bufKey = () => fileStateKey(p.view.session_key, p.pane.id);
  const dirtyKey = () => fileStateKey(p.view.session_key, p.relPath);
  createEffect(() => {
    const releaseViewer = retainFileViewer(bufKey());
    onCleanup(releaseViewer);
  });
  const buffer = () => {
    const entry = getFileBuffer(bufKey());
    if (!entry) return undefined;
    const curTarget = currentTargetKey();
    if (entry.targetKey && curTarget && entry.targetKey !== curTarget) {
      return undefined;
    }
    return entry;
  };
  const savedSnapshot = () => {
    const snap = getSavedSnapshot(bufKey());
    if (!snap) return undefined;
    const curTarget = currentTargetKey();
    if (snap.targetKey && curTarget && snap.targetKey !== curTarget) {
      return undefined;
    }
    return snap;
  };
  const [baselineSaveSeq, setBaselineSaveSeq] = createSignal(
    untrack(() => savedSnapshot()?.seq ?? 0),
  );
  let lastAppliedSaveSeq = untrack(baselineSaveSeq);
  const saving = () => isFileSaving(bufKey());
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
    updateFileBuffer(key, (cur) => {
      if (!cur.saveError) return cur;
      const { saveError: _, ...rest } = cur;
      return rest;
    });
  }

  async function openInExternalEditor() {
    const root = projectRoot();
    if (!root || isRemote()) return;
    const line = activeLine() ?? jumpTarget()?.line ?? undefined;
    try {
      await p.client.call({
        type: "open_in_editor",
        host_id: hostId(),
        root,
        rel_path: p.relPath,
        ...(line && line > 0 ? { line } : {}),
      });
    } catch (err) {
      setSaveError(formatError(err));
    }
  }

  async function copyFilePath() {
    const ok = await writeClipboard(p.relPath);
    if (ok) {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    }
  }

  function advanceBaselineTo(seq: number) {
    setBaselineSaveSeq((prev) => Math.max(prev, seq));
    lastAppliedSaveSeq = Math.max(lastAppliedSaveSeq, seq);
  }

  function adoptFetchedRead<
    T extends {
      rel_path: string;
      content: string;
      sha256: string;
      size: number;
      truncated: boolean;
    },
  >(
    key: string,
    reqTargetKey: string,
    preReadSeq: number,
    res: T,
  ): T {
    const postSnap = untrack(() => getSavedSnapshot(key));
    const snapMatchesTarget =
      !postSnap?.targetKey || !reqTargetKey || postSnap.targetKey === reqTargetKey;
    if (postSnap && snapMatchesTarget && postSnap.seq > preReadSeq) {
      return {
        ...res,
        rel_path: postSnap.rel_path,
        content: postSnap.content,
        sha256: postSnap.sha256,
        size: postSnap.size,
        truncated: false,
      };
    }
    if (
      untrack(bufKey) === key &&
      untrack(currentTargetKey) === reqTargetKey
    ) {
      advanceBaselineTo(preReadSeq);
    }
    return res;
  }

  const [data, { refetch, mutate }] = createResource(requestKey, async (req) => {
    const key = untrack(bufKey);
    const reqTargetKey = fsTargetIdentity(req);
    const targetId = `${reqTargetKey}\0${req.rel_path}`;
    syncReadTarget(targetId);
    const gen = ++readGen;
    const preReadSeq = untrack(() => {
      const snap = getSavedSnapshot(key);
      if (!snap) return 0;
      if (snap.targetKey && reqTargetKey && snap.targetKey !== reqTargetKey) {
        return 0;
      }
      return snap.seq;
    });
    const endRead = beginFileRead(key);
    try {
      const res = await p.client.call({ type: "fs_read", ...req });
      if (activeReadTarget !== targetId || gen < adoptedReadGen) {
        return latestAdoptedRead ?? res;
      }
      const adopted = adoptFetchedRead(key, reqTargetKey, preReadSeq, res);
      adoptedReadGen = gen;
      latestAdoptedRead = adopted;
      return adopted;
    } finally {
      endRead();
    }
  });

  createEffect(() => {
    const req = requestKey();
    syncReadTarget(req ? `${fsTargetIdentity(req)}\0${req.rel_path}` : "");
    const curSeq = untrack(() => savedSnapshot()?.seq ?? 0);
    setBaselineSaveSeq(curSeq);
    lastAppliedSaveSeq = curSeq;
    setCompareOpen(false);
    setSaveError("");
  });

  // Rebind migrated draft buffers (which had targetKey cleared on promotion)
  // and hydrated hot-exit recovery buffers (which lack live RPC helpers) to the current target.
  createEffect(() => {
    const key = bufKey();
    const req = requestKey();
    if (!req) return;
    const curTarget = fsTargetIdentity(req);
    const entry = getFileBuffer(key);
    if (!entry) return;
    if (entry.targetKey && entry.targetKey !== curTarget) return;
    if (entry.targetKey && entry.save && entry.readLatest) return;
    const helpers = makeBufferHelpers();
    if (!helpers) return;
    updateFileBuffer(key, (cur) => {
      if (cur.targetKey && cur.targetKey !== curTarget) return cur;
      if (cur.targetKey && cur.save && cur.readLatest) return cur;
      return {
        ...cur,
        targetKey: cur.targetKey || curTarget,
        ...helpers,
      };
    });
  });

  // Reconcile hydrated hot-exit buffers against freshly loaded disk state while preserving baseSha256.
  createEffect(() => {
    const disk = loadedData();
    const entry = buffer();
    if (!disk || !entry?.hydrated) return;
    const key = untrack(bufKey);
    if (disk.sha256 === entry.baseSha256) {
      updateFileBuffer(key, (cur) => {
        if (!cur.hydrated) return cur;
        const { hydrated: _h, ...rest } = cur;
        return {
          ...rest,
          diskContent: disk.content,
          dirty: cur.content !== disk.content || !!cur.conflict,
        };
      });
    } else {
      setExternalChange(true);
      updateFileBuffer(key, (cur) => {
        if (!cur.hydrated) return cur;
        const { hydrated: _h, ...rest } = cur;
        return rest;
      });
    }
  });

  createEffect(() => {
    const snap = savedSnapshot();
    if (!snap || snap.seq <= lastAppliedSaveSeq) return;
    lastAppliedSaveSeq = snap.seq;
    const gen = ++readGen;
    adoptedReadGen = gen;
    const nextRead: FsReadResult = {
      rel_path: snap.rel_path,
      content: snap.content,
      sha256: snap.sha256,
      size: snap.size,
      truncated: false,
    };
    latestAdoptedRead = nextRead;
    batch(() => {
      mutate(nextRead);
      setExternalChange(false);
      setCompareOpen(false);
      setSaveError("");
    });
  });

  const loadedData = () => {
    const snap = savedSnapshot();
    if (snap && snap.seq > baselineSaveSeq()) {
      return {
        rel_path: snap.rel_path,
        content: snap.content,
        sha256: snap.sha256,
        size: snap.size,
        truncated: false,
      };
    }
    return data.state === "ready" ? data() : undefined;
  };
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
    if (!req) return undefined;
    return {
      save: (content: string, expectedSha256: string | null) =>
        p.client.call({
          type: "fs_write",
          ...req,
          content,
          expected_sha256: expectedSha256,
        }),
      readLatest: async () => {
        const latest = await p.client.call({ type: "fs_read", ...req });
        return {
          rel_path: latest.rel_path,
          content: latest.content,
          sha256: latest.sha256,
          size: latest.size,
        };
      },
    };
  }

  function clearDeferredSyncTimer() {
    if (deferredSyncTimer !== undefined) {
      clearTimeout(deferredSyncTimer);
      deferredSyncTimer = undefined;
    }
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
    lastEditAt = Date.now();
    const key = untrack(bufKey);
    const curTargetKey = untrack(currentTargetKey);
    const editRev = bumpEditRev(key);
    const existing = untrack(buffer);
    const baseSha256 = existing?.baseSha256 ?? disk.sha256;
    const diskContent =
      existing && (!existing.hydrated || disk.sha256 !== existing.baseSha256)
        ? existing.diskContent
        : disk.content;
    const dirty =
      existing && existing.baseSha256 !== disk.sha256
        ? true
        : nextText !== diskContent;
    const inFlightSave = hasActiveSave(key);
    clearSaveError();
    if (!dirty && !existing?.conflict && !inFlightSave) {
      clearFileBuffer(p.view.session_key, p.pane.id);
      return;
    }
    const helpers =
      existing?.save && existing.targetKey === curTargetKey
        ? {
            save: existing.save,
            readLatest: existing.readLatest,
          }
        : (makeBufferHelpers() ?? {});
    setFileBuffer(key, {
      content: nextText,
      baseSha256,
      diskContent,
      dirty: dirty || !!existing?.conflict || inFlightSave,
      relPath: p.relPath,
      targetKey: curTargetKey,
      editRev,
      ...(existing?.conflict ? { conflict: existing.conflict } : {}),
      ...helpers,
    });
    if (dirty) pinThisTab();
  }

  async function saveWithExpectedHash(
    expectedSha256: string | null,
    explicitExpected = false,
  ) {
    const disk = untrack(loadedData);
    const curBuf = untrack(buffer);
    if (!disk && !curBuf) return;
    const helpers = makeBufferHelpers();
    if (!helpers) return;
    const curTargetKey = untrack(currentTargetKey);
    clearSaveError();
    await runQueuedSave(p.view.session_key, p.pane.id, {
      expectedSha256,
      hasExpectedSha256: explicitExpected,
      expectedTargetKey: curTargetKey,
      fallbackContent: curBuf?.content ?? disk?.content ?? "",
      fallbackBaseSha256: curBuf?.baseSha256 ?? disk?.sha256 ?? null,
      fallbackRelPath: p.relPath,
      fallbackHelpers: helpers,
      onConflict: () => setExternalChange(false),
      onError: (msg) => setSaveError(msg),
    });
  }

  async function handleSave() {
    const key = untrack(bufKey);
    if (!untrack(isDirty) && !hasActiveSave(key)) return;
    const curBuf = untrack(buffer);
    const disk = untrack(loadedData);
    const baseSha256 = curBuf?.baseSha256 ?? disk?.sha256 ?? null;
    await saveWithExpectedHash(baseSha256, false);
  }

  async function handleConflictOverwrite() {
    const conflict = untrack(saveConflict);
    if (!conflict) return;
    await saveWithExpectedHash(conflict.currentHash, true);
  }

  function scheduleExternalChange() {
    const elapsed = Date.now() - lastEditAt;
    if (lastEditAt > 0 && elapsed < TYPING_SYNC_DEFER_MS) {
      clearDeferredSyncTimer();
      deferredSyncTimer = setTimeout(() => {
        deferredSyncTimer = undefined;
        scheduleExternalChange();
      }, TYPING_SYNC_DEFER_MS - elapsed);
      return;
    }
    clearDeferredSyncTimer();
    void handleExternalChange();
  }

  async function handleExternalChange() {
    const req = untrack(requestKey);
    if (!req) return;
    const key = untrack(bufKey);
    const reqTargetKey = fsTargetIdentity(req);
    const targetId = `${reqTargetKey}\0${req.rel_path}`;
    syncReadTarget(targetId);
    const preReadSeq = untrack(() => savedSnapshot()?.seq ?? 0);
    const gen = ++readGen;
    const endRead = beginFileRead(key);
    try {
      const fresh = await p.client.call({ type: "fs_read", ...req });
      if (
        activeReadTarget !== targetId ||
        gen !== readGen ||
        gen < adoptedReadGen ||
        untrack(currentTargetKey) !== reqTargetKey
      ) {
        return;
      }
      const postSnap = untrack(() => savedSnapshot());
      if (postSnap && postSnap.seq > preReadSeq) return;
      const curBuf = untrack(buffer);
      const current = untrack(loadedData);
      const baselineSha = curBuf?.baseSha256 ?? current?.sha256;
      if (baselineSha && fresh.sha256 === baselineSha && !untrack(saveConflict)) {
        adoptedReadGen = gen;
        latestAdoptedRead = fresh;
        advanceBaselineTo(preReadSeq);
        return;
      }
      if (hasPendingWriteContent(key, fresh.content)) {
        adoptedReadGen = gen;
        latestAdoptedRead = fresh;
        batch(() => {
          advanceBaselineTo(preReadSeq);
          mutate(fresh);
          setExternalChange(false);
          if (curBuf) {
            if (
              !hasActiveSave(key) &&
              !curBuf.conflict &&
              curBuf.content === fresh.content
            ) {
              clearFileBuffer(p.view.session_key, p.pane.id);
            } else {
              updateFileBuffer(key, (live) => ({
                ...live,
                baseSha256: fresh.sha256,
                diskContent: fresh.content,
              }));
            }
          }
        });
        return;
      }
      if (untrack(saveConflict)) {
        adoptedReadGen = gen;
        updateFileBuffer(key, (entry) => ({
          ...entry,
          conflict: {
            diskContent: fresh.content,
            currentHash: fresh.sha256,
            deleted: false,
          },
        }));
        return;
      }
      if (untrack(isDirty)) setExternalChange(true);
      else {
        adoptedReadGen = gen;
        latestAdoptedRead = fresh;
        batch(() => {
          advanceBaselineTo(preReadSeq);
          setExternalChange(false);
          applyContentPreservingScroll(fresh);
          setReloadRev((n) => n + 1);
        });
      }
    } catch {
      if (
        activeReadTarget !== targetId ||
        gen !== readGen ||
        untrack(currentTargetKey) !== reqTargetKey
      ) {
        return;
      }
      if (untrack(isDirty)) setExternalChange(true);
      else {
        setExternalChange(false);
        const refetchPromise = Promise.resolve(refetch());
        const refetchGen = readGen;
        void refetchPromise.then((res) => {
          if (
            activeReadTarget !== targetId ||
            readGen !== refetchGen ||
            untrack(currentTargetKey) !== reqTargetKey
          ) {
            return;
          }
          if (res !== undefined) setReloadRev((n) => n + 1);
        });
      }
    } finally {
      endRead();
    }
  }

  async function handleExternalReload() {
    const req = untrack(requestKey);
    if (!req) return;
    clearDeferredSyncTimer();
    const key = untrack(bufKey);
    const reqTargetKey = fsTargetIdentity(req);
    const targetId = `${reqTargetKey}\0${req.rel_path}`;
    syncReadTarget(targetId);
    const preReadSeq = untrack(() => savedSnapshot()?.seq ?? 0);
    const startEditRev = getEditRev(key);
    const gen = ++readGen;
    const endRead = beginFileRead(key);
    try {
      const fresh = await p.client.call({ type: "fs_read", ...req });
      if (
        activeReadTarget !== targetId ||
        gen !== readGen ||
        gen < adoptedReadGen ||
        untrack(currentTargetKey) !== reqTargetKey
      ) {
        return;
      }
      const postSnap = untrack(() => savedSnapshot());
      if (postSnap && postSnap.seq > preReadSeq) return;
      if (getEditRev(key) !== startEditRev && untrack(isDirty)) {
        const curBuf = untrack(buffer);
        batch(() => {
          if (curBuf?.conflict) {
            updateFileBuffer(key, (entry) => ({
              ...entry,
              conflict: {
                diskContent: fresh.content,
                currentHash: fresh.sha256,
                deleted: false,
              },
            }));
          } else {
            setExternalChange(true);
          }
        });
        return;
      }
      adoptedReadGen = gen;
      latestAdoptedRead = fresh;
      batch(() => {
        clearFileBuffer(p.view.session_key, p.pane.id);
        advanceBaselineTo(preReadSeq);
        applyContentPreservingScroll(fresh);
        setExternalChange(false);
        setCompareOpen(false);
        setSaveError("");
        setReloadRev((n) => n + 1);
      });
    } catch (err) {
      if (
        activeReadTarget !== targetId ||
        gen !== readGen ||
        untrack(currentTargetKey) !== reqTargetKey
      ) {
        return;
      }
      const message = formatFileReadError(err, p.relPath) || "Reload failed";
      batch(() => {
        setSaveError(message);
        updateFileBuffer(key, (entry) => ({
          ...entry,
          saveError: message,
        }));
      });
    } finally {
      endRead();
    }
  }

  onMount(() => {
    let ro: ResizeObserver | undefined;
    if (toolbarEl) {
      setToolbarWidth(toolbarEl.clientWidth);
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver((entries) => {
          const entry = entries[0];
          const next = entry ? Math.round(entry.contentRect.width) : (toolbarEl?.clientWidth ?? 0);
          setToolbarWidth(next);
          if (next >= 440) setOverflowMenu(null);
        });
        ro.observe(toolbarEl);
      }
    }

    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing || !untrack(isActive)) {
        return;
      }
      const target = ev.target as Node | null;
      const inScope =
        !target ||
        target === document.body ||
        target === document.documentElement ||
        !!(viewerEl && viewerEl.contains(target));
      if (!inScope) return;

      if (
        (ev.metaKey || ev.ctrlKey) &&
        !ev.shiftKey &&
        !ev.altKey &&
        ev.code === "KeyS"
      ) {
        ev.preventDefault();
        ev.stopPropagation();
        void handleSave();
      } else if (
        ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        !ev.shiftKey &&
        ev.key.toLowerCase() === "g" &&
        !untrack(isReadMode) &&
        !untrack(isMissingFile)
      ) {
        ev.preventDefault();
        ev.stopPropagation();
        setGotoOpen(true);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    onCleanup(() => {
      ro?.disconnect();
      window.removeEventListener("keydown", onWindowKeyDown, true);
    });
  });

  const [watchPaused, setWatchPaused] = createSignal(false);
  const [watchPauseReason, setWatchPauseReason] = createSignal<string | null>(null);
  const [watchRetrySeq, setWatchRetrySeq] = createSignal(0);

  let prevBridgeState: BridgeConnectionState | undefined;
  let pendingReconnectCheck = false;
  createEffect(() => {
    const state = p.client.bridgeState?.();
    if (!state) return;
    if (
      prevBridgeState &&
      prevBridgeState !== "connected" &&
      state === "connected"
    ) {
      if (untrack(requestKey)) {
        pendingReconnectCheck = true;
        setWatchRetrySeq((n) => n + 1);
      }
    }
    prevBridgeState = state;
  });

  createEffect(() => {
    const req = requestKey();
    watchRetrySeq();
    const shouldCheckFreshness = pendingReconnectCheck;
    pendingReconnectCheck = false;
    clearDeferredSyncTimer();
    if (!shouldCheckFreshness) {
      setExternalChange(false);
    }
    setWatchPaused(false);
    setWatchPauseReason(null);
    if (!req) return;
    const { rel_path, ...target } = req;
    let disposed = false, watchId: string | null = null, sub: StreamSubscription | null = null;
    const retireWatch = () => {
      const retiredSub = sub;
      sub = null;
      retiredSub?.unsubscribe();
      const retiredWatchId = watchId;
      watchId = null;
      if (retiredWatchId) {
        void p.client.call({ type: "fs_watch_stop", watch_id: retiredWatchId }).catch(() => {});
      }
    };
    const pauseWatch = (reason?: string | null) => {
      if (disposed) return;
      retireWatch();
      setWatchPauseReason(reason?.trim() || null);
      setWatchPaused(true);
    };
    void (async () => {
      try {
        const res = await p.client.call({ type: "fs_watch_start", ...target, paths: [rel_path] });
        if (disposed) {
          void p.client.call({ type: "fs_watch_stop", watch_id: res.watch_id }).catch(() => {});
          return;
        }
        watchId = res.watch_id;
        let streamClosed = false;
        const nextSub = subscribeStream(res.stream_name, (frame) => {
          if (disposed || streamClosed) return;
          if (frame.kind === "closed") {
            streamClosed = true;
            pauseWatch(frame.reason);
            return;
          }
          if (frame.kind === "overflow") return scheduleExternalChange();
          if (frame.kind !== "json") return;
          const ev = frame.data as FsWatchEvent | null;
          if (ev && (ev.kind === "rescan" || (Array.isArray(ev.paths) && ev.paths.includes(rel_path)))) {
            scheduleExternalChange();
          }
        });
        if (streamClosed || disposed) {
          nextSub.unsubscribe();
          retireWatch();
          return;
        }
        sub = nextSub;
        if (nextSub.ready) {
          await nextSub.ready;
          if (disposed || streamClosed || sub !== nextSub) return;
        }
        setWatchPaused(false);
        setWatchPauseReason(null);
        if (shouldCheckFreshness) {
          scheduleExternalChange();
        }
      } catch (err) {
        if (disposed) {
          retireWatch();
          return;
        }
        retireWatch();
        if (!isUnsupportedRemoteError(err)) {
          const reason = formatError(err, "");
          setWatchPauseReason(reason || null);
          setWatchPaused(true);
        }
        if (shouldCheckFreshness) {
          scheduleExternalChange();
        }
      }
    })();
    onCleanup(() => {
      disposed = true;
      clearDeferredSyncTimer();
      retireWatch();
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
      setMdMode("live");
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

  async function openMarkdownRelativeLink(rawHref: string) {
    const parsed = parseRelativeLinkHref(rawHref);
    if (!parsed) return;
    const baseDir = dirOf(p.relPath);
    const primary = normalizeRepoPath(baseDir, parsed.rawPath);
    const fallback =
      !parsed.explicitRelative && !parsed.explicitRoot && baseDir
        ? normalizeRepoPath("", parsed.rawPath)
        : null;
    if (!primary && !fallback) return;
    if (!fallback || primary === fallback) {
      openLinkedFile(primary ?? fallback!, { line: parsed.line });
      return;
    }
    try {
      const list = await p.client.call({
        type: "fs_list",
        ...fsTarget(p.client, p.view),
        rel_path: dirOf(primary!),
      });
      if (list.entries.some((entry) => entry.rel_path === primary)) {
        openLinkedFile(primary!, { line: parsed.line });
        return;
      }
    } catch {
      // Fall back to repo root.
    }
    openLinkedFile(fallback, { line: parsed.line });
  }

  async function loadMarkdownImage(
    rawSrc: string,
  ): Promise<{ dataUrl: string; resolvedPath: string } | null> {
    const parsed = parseRelativeLinkHref(rawSrc);
    if (!parsed) return null;
    const baseDir = dirOf(p.relPath);
    const primary = normalizeRepoPath(baseDir, parsed.rawPath);
    const fallback =
      !parsed.explicitRelative && !parsed.explicitRoot && baseDir
        ? normalizeRepoPath("", parsed.rawPath)
        : null;
    const paths = [primary, fallback].filter(
      (x, i, a): x is string => !!x && a.indexOf(x) === i,
    );
    const target = fsTarget(p.client, p.view);
    for (const candidate of paths) {
      try {
        const res = await p.client.call({
          type: "fs_read_image",
          ...target,
          rel_path: candidate,
        });
        if (res.mime && /^image\//i.test(res.mime) && res.data_base64) {
          return {
            dataUrl: `data:${res.mime};base64,${res.data_base64}`,
            resolvedPath: candidate,
          };
        }
      } catch {
        // Try fallback path.
      }
    }
    return null;
  }

  function submitGoto(e: Event) {
    e.preventDefault();
    const n = Number(gotoInput().trim());
    if (!Number.isFinite(n) || n < 1) return;
    setGotoOpen(false);
    setFileJumpLine(p.view.session_key, p.pane.id, n);
    editorHandle()?.view.focus();
  }

  function refreshFile() {
    if (isDirty()) void handleExternalChange();
    else {
      void Promise.resolve(refetch()).then((res) => {
        if (res !== undefined) setReloadRev((n) => n + 1);
      });
    }
  }

  function triggerReadFind() {
    const paneEl = viewerEl?.closest("[data-pane]") ?? viewerEl;
    dispatchPaneFindEvent(paneEl ?? window, {
      pane: paneEl ?? "markdown",
      paneId: p.pane.id,
      pane_id: p.pane.id,
      sessionKey: p.view.session_key,
      session_key: p.view.session_key,
    });
  }

  const overflowItems = createMemo((): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (p.onPreviewArtifact) {
      items.push({
        label: "Preview artifact",
        icon: () => <Eye />,
        attrs: { "data-artifact-preview": "" },
        onSelect: () => p.onPreviewArtifact?.(),
      });
    }
    if (!isReadMode()) {
      items.push(
        {
          label: wordWrap() ? "Disable word wrap" : "Enable word wrap",
          icon: () => <WrapText />,
          attrs: { "data-file-word-wrap": "" },
          onSelect: toggleWordWrap,
        },
        {
          label: "Go to line",
          icon: () => <CornerDownRight />,
          shortcut: "⌃G",
          attrs: { "data-file-goto-trigger": "" },
          onSelect: () => setGotoOpen(true),
        },
      );
    } else {
      items.push({
        label: "Find in document",
        icon: () => <Search />,
        shortcut: "⌘F",
        attrs: { "data-md-find-trigger": "" },
        onSelect: triggerReadFind,
      });
    }
    items.push(
      { kind: "separator" },
      {
        label: copiedPath() ? "Copied path" : "Copy path",
        icon: () => (copiedPath() ? <Check /> : <Copy />),
        attrs: { "data-copy-file-path": "" },
        onSelect: () => void copyFilePath(),
      },
      {
        label: "Open in editor",
        icon: () => <ExternalLink />,
        disabled: isRemote() || !projectRoot(),
        title: isRemote() ? "Not available over SSH yet" : "Open in editor",
        attrs: { "data-open-in-editor": "" },
        onSelect: () => void openInExternalEditor(),
      },
      {
        label: "Refresh file",
        icon: () => <RefreshCw />,
        attrs: { "data-file-refresh": "" },
        onSelect: refreshFile,
      },
    );
    return items;
  });

  function toggleOverflowMenu() {
    if (overflowMenu()) {
      setOverflowMenu(null);
      return;
    }
    const rect = overflowBtnEl?.getBoundingClientRect();
    if (!rect) return;
    setOverflowMenu({ x: rect.right, y: rect.bottom + 4 });
  }

  return (
    <div
      class="file-viewer"
      ref={viewerEl}
      data-file-viewer
      data-file-path={p.relPath}
      data-dirty={isDirty() ? "true" : undefined}
    >
      <div
        class="file-bar file-toolbar"
        classList={{ "file-toolbar-compact": compactToolbar() }}
        ref={toolbarEl}
      >
        <div class="file-head">
          <nav
            class="file-breadcrumbs mono"
            aria-label="File path"
            data-file-breadcrumbs
            title={p.relPath}
          >
            <Show when={!hideDirCrumbs()}>
              <For each={pathBreadcrumbs().dirs}>
                {(dir) => (
                  <>
                    <button
                      type="button"
                      class="file-crumb-dir"
                      data-file-crumb-dir={dir.path}
                      title={`Reveal ${dir.path} in file tree`}
                      onClick={() => openBreadcrumbDir(dir.path)}
                    >
                      {dir.label}
                    </button>
                    <span class="file-crumb-sep" aria-hidden="true">/</span>
                  </>
                )}
              </For>
            </Show>
            <span class="file-crumb-name" data-file-crumb-name>
              {pathBreadcrumbs().file}
            </span>
          </nav>
          <Show when={alternatives().length > 0}>
            <div class="file-alts">
              <button
                ref={altsToggleEl}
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
                <ContextMenu
                  anchor={altsToggleEl}
                  placement="bottom-end"
                  gap={4}
                  invoker={altsToggleEl}
                  class="file-alts-menu"
                  attrs={{ "data-file-alternatives-menu": "" }}
                  ariaLabel="Other matching file locations"
                  items={alternatives().map((alt): ContextMenuItem => {
                    const ws =
                      alt.workspace ?? workspaceNameForRel(alt.rel_path);
                    return {
                      label: alt.rel_path,
                      labelClass: "mono",
                      itemClass: "file-alt-item",
                      attrs: { "data-file-alternative": alt.rel_path },
                      trailing: ws
                        ? () => (
                            <span
                              class="file-ws-badge mono"
                              data-workspace-badge={ws}
                            >
                              .workspaces/{ws}
                            </span>
                          )
                        : undefined,
                      onSelect: () => selectAlternative(alt),
                    };
                  })}
                  onClose={() => setAltsOpen(false)}
                />
              </Show>
            </div>
          </Show>
          <Show when={!isMissingFile() && loadedData()}>
            {(res) => (
              <span class="file-meta muted">
                {lineCount()} {lineCount() === 1 ? "line" : "lines"} · {formatFileSize(res().size)}
              </span>
            )}
          </Show>
        </div>
        <Show when={!isMissingFile()}>
          <div class="file-actions">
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
                  classList={{ chosen: mdMode() === "live" }}
                  aria-pressed={mdMode() === "live"}
                  data-md-mode="live"
                  onClick={() => setMdMode("live")}
                >
                  Live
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
            <Show when={p.onPreviewArtifact && !compactToolbar()}>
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
                classList={{
                  primary: isDirty(),
                  "file-save-icon-only": iconOnlySave(),
                }}
                data-file-save
                disabled={!isDirty() || saving()}
                title="Save file (⌘S)"
                aria-label={saving() ? "Saving…" : "Save file"}
                onClick={() => void handleSave()}
              >
                <Save />
                <Show when={!iconOnlySave()}>
                  <span>{saving() ? "Saving…" : "Save"}</span>
                </Show>
              </button>
            </Show>
            <Show
              when={!compactToolbar()}
              fallback={
                <button
                  type="button"
                  ref={overflowBtnEl}
                  class="file-icon-btn"
                  classList={{ active: !!overflowMenu() }}
                  data-file-toolbar-overflow
                  aria-haspopup="menu"
                  aria-expanded={!!overflowMenu()}
                  aria-label="More file actions"
                  title="More file actions"
                  onClick={toggleOverflowMenu}
                >
                  <Ellipsis />
                </button>
              }
            >
              <Show when={!isReadMode()}>
                <button
                  type="button"
                  class="file-icon-btn"
                  classList={{ active: wordWrap() }}
                  data-file-word-wrap
                  aria-pressed={wordWrap()}
                  title={wordWrap() ? "Disable word wrap" : "Enable word wrap"}
                  aria-label="Toggle word wrap"
                  onClick={toggleWordWrap}
                >
                  <WrapText />
                </button>
                <button
                  type="button"
                  class="file-icon-btn"
                  data-file-goto-trigger
                  title="Go to line (⌃G)"
                  aria-label="Go to line"
                  onClick={() => setGotoOpen(true)}
                >
                  <CornerDownRight />
                </button>
              </Show>
              <button
                type="button"
                class="file-icon-btn"
                data-copy-file-path
                title={copiedPath() ? "Copied path" : "Copy path"}
                aria-label="Copy path"
                onClick={() => void copyFilePath()}
              >
                <Show when={copiedPath()} fallback={<Copy />}>
                  <Check />
                </Show>
              </button>
              <button
                type="button"
                class="file-icon-btn"
                data-open-in-editor
                disabled={isRemote() || !projectRoot()}
                title={isRemote() ? "Not available over SSH yet" : "Open in editor"}
                aria-label="Open in editor"
                onClick={() => void openInExternalEditor()}
              >
                <ExternalLink />
              </button>
              <button
                type="button"
                class="file-icon-btn ft-refresh"
                data-file-refresh
                title="Refresh file"
                aria-label="Refresh file"
                onClick={refreshFile}
              >
                <RefreshCw />
              </button>
            </Show>
          </div>
        </Show>
      </div>
      <Show when={overflowMenu()}>
        {(pos) => (
          <ContextMenu
            x={pos().x}
            y={pos().y}
            items={overflowItems()}
            invoker={overflowBtnEl}
            ariaLabel="File actions"
            attrs={{ "data-file-toolbar-overflow-menu": "" }}
            onClose={() => setOverflowMenu(null)}
          />
        )}
      </Show>
      <Show when={gotoOpen() && !isReadMode() && !isMissingFile()}>
        <form
          ref={gotoPopoverEl}
          class="file-goto-popover"
          data-file-goto-popover
          onSubmit={submitGoto}
        >
          <label class="file-goto-label" for={`goto-${p.pane.id}`}>
            Go to line
          </label>
          <input
            id={`goto-${p.pane.id}`}
            ref={gotoInputEl}
            type="number"
            min="1"
            max={lineCount() || undefined}
            class="mono file-goto-input"
            data-file-goto-input
            aria-label="Go to line"
            placeholder={lineCount() ? `1–${lineCount()}` : "Line"}
            value={gotoInput()}
            onInput={(e) => setGotoInput(e.currentTarget.value)}
          />
          <button type="submit" class="file-goto-submit" title="Jump to line">
            Go
          </button>
        </form>
      </Show>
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
        {(conflict) => (
          <div class="file-conflict-banner" data-save-conflict-banner role="alert">
            <span class="file-external-msg">
              {conflict().deleted ? "Deleted on disk" : "Changed on disk"}
            </span>
            <button
              type="button"
              class="file-external-btn"
              data-conflict-reload
              disabled={saving()}
              onClick={() => void handleExternalReload()}
            >
              Reload
            </button>
            <button
              type="button"
              class="file-external-btn"
              data-conflict-compare-btn
              onClick={() => setCompareOpen((v) => !v)}
            >
              Compare
            </button>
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
        )}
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
      <Show when={!isMissingFile() && watchPaused()}>
        <div
          class="watch-paused-notice"
          data-watch-paused-notice
          data-watch-pause-reason={watchPauseReason() ?? undefined}
          title={watchPauseReason() ?? undefined}
          role="status"
        >
          <span class="muted">
            {watchPauseReason()
              ? `Auto-refresh paused: ${watchPauseReason()}`
              : "Auto-refresh paused"}
          </span>
          <button
            type="button"
            class="file-external-btn"
            data-watch-paused-refresh
            onClick={() => {
              setWatchRetrySeq((n) => n + 1);
              void handleExternalChange();
            }}
          >
            Refresh
          </button>
        </div>
      </Show>
      <Show when={!isMissingFile() && externalChange() && !saveConflict()}>
        <div class="file-external-banner" data-external-change-banner role="status">
          <span class="file-external-msg">Changed on disk</span>
          <button type="button" class="file-external-btn" data-external-reload onClick={() => void handleExternalReload()}>Reload</button>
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
                      <div class="fs-notice-actions">
                        <Show when={isFileTooLargeError(data.error)}>
                          <button
                            type="button"
                            class="primary"
                            data-open-in-editor
                            data-oversized-open-in-editor
                            disabled={isRemote() || !projectRoot()}
                            title={
                              isRemote()
                                ? "Not available over SSH yet"
                                : "Open in editor"
                            }
                            onClick={() => void openInExternalEditor()}
                          >
                            Open in editor
                          </button>
                        </Show>
                        <button type="button" onClick={() => void refetch()}>
                          Retry
                        </button>
                      </div>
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
            <Show when={isReadMode()}>
              <MarkdownView
                content={displayedContent()}
                relPath={p.relPath}
                client={p.client}
                view={p.view}
                active={isActive()}
                paneId={p.pane.id}
                onOpenFile={openLinkedFile}
                onScrollerReady={setMdScroller}
              />
            </Show>
            <CodeEditor
              hidden={isReadMode()}
              visible={isActive() && !isReadMode()}
              paneId={p.pane.id}
              sessionKey={p.view.session_key}
              content={displayedContent()}
              relPath={p.relPath}
              readOnly={false}
              activeLine={activeLine()}
              reloadRevision={reloadRev()}
              wordWrap={wordWrap()}
              markdownMode={mdMode() === "live" ? "live" : "source"}
              onOpenFile={(href) => void openMarkdownRelativeLink(href)}
              onOpenExternalUrl={(url) => openExternalUrl(url)}
              loadImage={loadMarkdownImage}
              onChange={handleEditorChange}
              onReady={(handle) => setEditorHandle(handle)}
              onCleanupView={() => setEditorHandle(undefined)}
            />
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
      return <DiffViewer {...p} />;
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
      return (
        <TerminalPane
          client={p.client}
          view={p.view}
          pane={p.pane}
        />
      );
    case "session_info":
      return (
        <SessionInfo
          client={p.client}
          view={p.view}
          active={p.active}
        />
      );
    default:
      return <Json value={p.pane} />;
  }
}
