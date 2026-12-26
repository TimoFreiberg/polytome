import {
  createSignal,
  onMount,
  For,
  Show,
  onCleanup,
  createEffect,
  untrack,
} from "solid-js";
import {
  AlertTriangle,
  ArrowUp,
  Bot,
  ChevronDown,
  CornerUpRight,
  Cpu,
  File,
  FileCode,
  FileImage,
  FileJson,
  FileText,
  Folder,
  Layers,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-solid";
import { requestDaemonReload, type Live } from "./live";
import { formatError } from "./formatError";
import type {
  BridgeRequest,
  SessionViewSnapshot,
  WarmCacheStatus,
} from "./bridge-contract";
import {
  formatFileSuggestion,
  fuzzyMatchSpans,
  fuzzyScore,
  hasReferenceToken,
  isLikelySecretFilePath,
  matchCatalogSuggestions,
  mergeMixedSuggestions,
  parseAtToken,
  sliceHighlightSpans,
  substringMatchSpans,
  type AtCategory,
  type HighlightSpan,
} from "./at-complete";
import { SessionFooter } from "./Controls";
import { fileUriPath } from "./links";
import { local, persist } from "./model";
import { binding, isImeEvent, pretty, registerCommandHandlers } from "./keys";
import { createPointerHoverGuard } from "./pointerHover";
import type { StripActions } from "./Workbench";
import { Point } from "./point";
import {
  clearSessionReferences,
  getReferenceByUid,
  getSessionReferences,
  removeReference,
  serializeReference,
  syncSessionReferencesFromDraft,
  type ReferenceItem,
} from "./references";
import { focusLiveTerminal, isTerminalAlive } from "./TerminalPane";
import {
  hasDraggedFiles,
  isImageCandidateFile,
  normalizeSafeImageMime,
  prepareImageAttachment,
} from "./imageAttachments";
import {
  addPendingFileAttachments,
  formatFileSize,
  getPendingFileAttachments,
  insertAttachmentRefs,
  isAttachmentSendInFlight,
  isAttachmentUploadInFlight,
  releaseAttachmentSend,
  removePendingFileAttachment,
  removePendingFileAttachmentsByIds,
  reserveAttachmentSend,
  uploadPendingAttachments,
  type AttachmentSendReservation,
  type PendingFileAttachment,
} from "./fileAttachments";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { Modal, hasOpenModal } from "./Modal";
import {
  isRetryableRpcError,
  isRpcError,
  isTransportDisconnectError,
} from "./transport";
import {
  RECALL_RECOVERY_STORE_PREFIX,
  acquireSessionQueueRecall,
  awaitDraftPersistence,
  beginPromptRecall,
  cancelDraftSubmission,
  clearRecallRecoveryPayload,
  clearQueueWithdrawal,
  prepareQueueWithdrawal,
  cloneDraftBasePayload,
  cloneRejectedFirstPrompt,
  combineDraftPayloads,
  finishPromptRecallPastNewest,
  getLatestDraftWriteOpId,
  getLatestDraftWriteSeq,
  getPromptDraft,
  getQueuedItemPayload,
  getRecallProtectedQueueIds,
  getRecallRecoveryPayload,
  getSessionDraftWriteFailure,
  isBaseDraftPayloadNonEmpty,
  isDraftPayloadNonEmpty,
  isMountedDraftEditorActive,
  isPasteBlock,
  isSessionRecallingQueue,
  markRecallProtectionAmbiguous,
  protectRecallQueueItems,
  pruneQueuedItemPayloads,
  reconcileAcceptedDraft,
  recordDraftEdit,
  recordDraftSubmission,
  registerMountedDraftEditor,
  registerPendingRecallCleanup,
  removeQueuedItemPayload,
  restoreRecoveredPrompt,
  restoreRejectedFirstPromptPayload,
  retrySessionDraftWrite,
  swapStashedRecallDraft,
  saveQueuedItemPayload,
  saveRecallRecoveryPayload,
  unprotectRecallQueueItems,
  type DraftBasePayload,
  type DraftImage,
  type DraftPart,
  type DraftPayload,
  type PasteBlock,
  type RejectedFirstPrompt,
} from "./drafts";

function isAmbiguousDequeueError(err: unknown): boolean {
  if (isTransportDisconnectError(err) || isRetryableRpcError(err)) {
    return true;
  }
  if (isRpcError(err)) {
    return (
      err.code === "timeout" ||
      err.code === "request_timeout" ||
      err.code === "gateway_timeout" ||
      err.code === "unavailable" ||
      err.httpStatus === 408 ||
      err.httpStatus === 504
    );
  }
  const detail = err instanceof Error ? err.message : String(err ?? "");
  return /timed?\s*out|no response/i.test(detail);
}

const LARGE_PASTE_LINE_THRESHOLD = 12;
const LARGE_PASTE_CHAR_THRESHOLD = 900;

function shouldFoldPaste(text: string): boolean {
  if (text.length >= LARGE_PASTE_CHAR_THRESHOLD) return true;
  let nl = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      nl += 1;
      if (nl + 1 >= LARGE_PASTE_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

function countLines(text: string): number {
  if (!text) return 1;
  return text.split("\n").length;
}

type CodeBlockSegment =
  | { kind: "text"; text: string }
  | { kind: "code"; lang: string; code: string };

const CODE_FENCE_OPEN_RE = /^(`{3,})([A-Za-z0-9_+#.-]*)[ \t]*$/;
const CODE_FENCE_TRIGGER_RE = /(^|[\n\r\t \u00a0])```([A-Za-z0-9_+#.-]*)$/;

function longestBacktickRun(text: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 96) {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function formatCodeBlockMarkdown(lang: string, code: string): string {
  const safeLang = lang.trim();
  const fence = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `${fence}${safeLang}\n${code}\n${fence}`;
}

function splitMarkdownCodeBlocks(raw: string): CodeBlockSegment[] {
  if (!raw.includes("```")) {
    return raw ? [{ kind: "text", text: raw }] : [];
  }
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines: { text: string; start: number; end: number }[] = [];
  let pos = 0;
  while (pos <= normalized.length) {
    const nl = normalized.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({
        text: normalized.slice(pos),
        start: pos,
        end: normalized.length,
      });
      break;
    }
    lines.push({ text: normalized.slice(pos, nl), start: pos, end: nl });
    pos = nl + 1;
  }

  const segments: CodeBlockSegment[] = [];
  let textStart = 0;
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].text.match(CODE_FENCE_OPEN_RE);
    if (openMatch) {
      const fenceLen = openMatch[1].length;
      const lang = openMatch[2] || "";
      let closeIdx = -1;
      const closeRe = new RegExp(`^\`{${fenceLen},}[ \\t]*$`);
      for (let j = i + 1; j < lines.length; j += 1) {
        if (closeRe.test(lines[j].text)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        if (lines[i].start > textStart) {
          segments.push({
            kind: "text",
            text: normalized.slice(textStart, lines[i].start),
          });
        }
        const code = lines
          .slice(i + 1, closeIdx)
          .map((l) => l.text)
          .join("\n");
        segments.push({ kind: "code", lang, code });
        textStart = lines[closeIdx].end;
        i = closeIdx + 1;
        continue;
      }
    }
    i += 1;
  }
  if (textStart < normalized.length) {
    segments.push({ kind: "text", text: normalized.slice(textStart) });
  }
  return segments;
}

const TEXT_DROP_EXT_RE =
  /\.(?:txt|md|markdown|json|jsonl|toml|yaml|yml|rs|ts|tsx|js|jsx|mjs|cjs|py|sh|zsh|bash|css|html|svg|xml|sql|go|c|h|cc|cpp|java|kt|swift|rb|nix|lock|log|csv)$/i;

const CODE_FILE_EXT_RE =
  /\.(?:rs|ts|tsx|js|jsx|mjs|cjs|py|sh|zsh|bash|css|scss|html|sql|go|c|h|cc|cpp|hpp|java|kt|swift|rb|nix|lua|zig|vue|svelte)$/i;
const JSON_FILE_EXT_RE = /\.(?:json|jsonl|yaml|yml|toml|xml|ini|env)$/i;
const DOC_FILE_EXT_RE = /\.(?:md|markdown|txt|log|csv|rst)$/i;
const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;

const IME_COMPOSITION_GRACE_MS = 50;

function createPasteSvg(kind: "file-text" | "chevron-right"): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute(
    "class",
    kind === "file-text"
      ? "lucide paste-chip-icon"
      : "lucide paste-chip-chevron",
  );
  if (kind === "file-text") {
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute(
      "d",
      "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
    );
    const p2 = document.createElementNS(ns, "path");
    p2.setAttribute("d", "M14 2v4a2 2 0 0 0 2 2h4");
    const p3 = document.createElementNS(ns, "path");
    p3.setAttribute("d", "M10 9H8");
    const p4 = document.createElementNS(ns, "path");
    p4.setAttribute("d", "M16 13H8");
    const p5 = document.createElementNS(ns, "path");
    p5.setAttribute("d", "M16 17H8");
    svg.append(p1, p2, p3, p4, p5);
  } else {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", "m9 18 6-6-6-6");
    svg.append(p);
  }
  return svg;
}

function HighlightedSpans(props: { spans: HighlightSpan[]; markClass: string }) {
  return (
    <For each={props.spans}>
      {(span) =>
        span.match ? (
          <mark class={props.markClass}>{span.text}</mark>
        ) : (
          <>{span.text}</>
        )
      }
    </For>
  );
}

function SuggestionIcon(props: { item: SuggestionItem }) {
  const badge = props.item.badge;
  if (badge === "skill") return <Sparkles size={14} aria-hidden="true" />;
  if (badge === "subagent") return <Bot size={14} aria-hidden="true" />;
  if (badge === "model") return <Cpu size={14} aria-hidden="true" />;
  if (badge === "group") return <Layers size={14} aria-hidden="true" />;
  if (badge === "file") {
    const path = props.item.value.replace(/^@/, "");
    if (path.endsWith("/")) return <Folder size={14} aria-hidden="true" />;
    if (IMAGE_FILE_EXT_RE.test(path)) {
      return <FileImage size={14} aria-hidden="true" />;
    }
    if (JSON_FILE_EXT_RE.test(path)) {
      return <FileJson size={14} aria-hidden="true" />;
    }
    if (CODE_FILE_EXT_RE.test(path)) {
      return <FileCode size={14} aria-hidden="true" />;
    }
    if (DOC_FILE_EXT_RE.test(path)) {
      return <FileText size={14} aria-hidden="true" />;
    }
    return <File size={14} aria-hidden="true" />;
  }
  if (props.item.value.startsWith("/") || props.item.category === "choice") {
    return <Terminal size={14} aria-hidden="true" />;
  }
  return <File size={14} aria-hidden="true" />;
}

function draftSignature(payload: DraftPayload): string {
  const canonicalParts: DraftPart[] = [];
  for (const part of payload.parts) {
    if (typeof part === "string") {
      if (part.length === 0) continue;
      const prev = canonicalParts[canonicalParts.length - 1];
      if (typeof prev === "string") {
        canonicalParts[canonicalParts.length - 1] = prev + part;
      } else {
        canonicalParts.push(part);
      }
    } else {
      canonicalParts.push(part);
    }
  }
  return JSON.stringify({
    parts: canonicalParts,
    images: payload.images.map((i) => `${i.media_type}:${i.data_base64.length}:${i.data_base64.slice(0, 24)}`),
  });
}

type SuggestionItem = {
  id: string;
  value: string;
  label: string;
  pathDir?: string;
  pathBase?: string;
  description?: string;
  aliases?: string[];
  category?: string;
  badge?: AtCategory;
};

const SLASH_ARG_CHOICES: Record<
  string,
  Array<{ value: string; label: string; description: string }>
> = {
  "/export-session": [
    {
      value: "html",
      label: "html",
      description: "Standalone HTML transcript",
    },
    {
      value: "tar",
      label: "tar",
      description:
        "Gzip tar archive of the session directory (restorable with polytoken import-session)",
    },
  ],
};

type ComposerDialogState = {
  kind: "clear" | "feedback";
  sessionKey: string;
  draftId: string;
  submittedText: string;
  histKey: string;
  pending: boolean;
  settled: boolean;
  cancelled: boolean;
};

export function Composer(p: {
  client: Live;
  view: SessionViewSnapshot;
  api: () => StripActions;
  footerCall: (req: BridgeRequest) => Promise<unknown>;
  warmCache?: () => WarmCacheStatus | undefined;
  hideDraftProjectBar?: boolean;
  onRegisterDropHandler?: (handler: ((e: DragEvent) => Promise<void>) | null) => void;
}) {
  const id = p.view.session_key,
    histKey = "prompt-history:" + id,
    initial = getPromptDraft(id) ?? { parts: [], images: [] },
    call = p.client.call,
    writeDraftStore = (sessionKey: string, value: unknown | null) =>
      p.client.putStore("prompt_drafts", sessionKey, value);
  let el!: HTMLDivElement,
    surface: ReturnType<
      typeof import("./composerHighlight").mountComposerHighlight
    > | undefined,
    composeEl!: HTMLDivElement,
    suggestionsEl: HTMLDivElement | undefined,
    file!: HTMLInputElement,
    historySearchInputEl: HTMLInputElement | undefined,
    historyPreviewEl: HTMLDivElement | undefined,
    clearCancelBtnEl: HTMLButtonElement | undefined,
    feedbackTextareaEl: HTMLTextAreaElement | undefined,
    range: Range | undefined,
    peekTimer: number | undefined,
    historyIdx = -1,
    createdRecallStashThisWalk = false,
    isMounted = true,
    disposed = false,
    draftGeneration = 0,
    reverseSearchStash: DraftBasePayload | null = null,
    reverseSearchReqSeq = 0,
    compositionEndedAt = 0,
    applyingHistory = false;
  const [images, setImages] = createSignal<DraftImage[]>(initial.images),
    [pendingImageCount, setPendingImageCount] = createSignal(0),
    [pendingFileImportCount, setPendingFileImportCount] = createSignal(0),
    [composing, setComposing] = createSignal(false),
    [localSent, setLocalSent] = createSignal<string[]>(
      local<string[]>(histKey, []),
    ),
    [sharedHistoryState, setSharedHistoryState] = createSignal<{
      identity: string;
      entries: string[];
    }>({ identity: "", entries: [] }),
    [reverseSearchOpen, setReverseSearchOpen] = createSignal(false),
    [reverseSearchQuery, setReverseSearchQuery] = createSignal(""),
    [reverseSearchIdx, setReverseSearchIdx] = createSignal(0),
    [historyNotice, setHistoryNotice] = createSignal<string | null>(null),
    [status, setStatus] = createSignal(""),
    [statusTone, setStatusTone] = createSignal<"info" | "error">("info"),
    [sending, wait] = createSignal(false),
    [cancelling, setCancelling] = createSignal(false),
    [suggestions, suggest] = createSignal<SuggestionItem[]>([]),
    [sugQuery, setSugQuery] = createSignal(""),
    [includeIgnored, setIncludeIgnored] = createSignal(false),
    [atFileMode, setAtFileMode] = createSignal(false),
    [atFileOnlyMode, setAtFileOnlyMode] = createSignal(false),
    [fileSearchPending, setFileSearchPending] = createSignal(false),
    [secretNotice, setSecretNotice] = createSignal<{
      token: string;
      node: Text | null;
      start: number;
      left: number;
      bottom: number;
    } | null>(null),
    [sugPlacement, setSugPlacement] = createSignal<"top" | "bottom">("top"),
    [sugMaxHeight, setSugMaxHeight] = createSignal(230),
    [sugIdx, setSugIdx] = createSignal(0),
    [sugMoved, setSugMoved] = createSignal(false),
    sugHover = createPointerHoverGuard(),
    [suppressSuggest, setSuppressSuggest] = createSignal(false),
    [caretTick, bumpCaret] = createSignal(0),
    [dropping, setDropping] = createSignal(false),
    recallingQueue = () => isSessionRecallingQueue(id),
    [stashedForRecall, setStashedForRecall] =
      createSignal<DraftBasePayload | null>(
        initial.recall_stash
          ? cloneDraftBasePayload(initial.recall_stash)
          : null,
      ),
    [rejectedFirstPrompt, setRejectedFirstPrompt] =
      createSignal<RejectedFirstPrompt | null>(
        cloneRejectedFirstPrompt(initial.failed_prompt),
      ),
    [preview, peek] = createSignal(""),
    [snapshotPreview, setSnapshotPreview] = createSignal<ReferenceItem | null>(
      null,
    ),
    [previewImageIndex, setPreviewImageIndex] = createSignal<number | null>(
      null,
    ),
    [previewImageOpener, setPreviewImageOpener] =
      createSignal<HTMLElement | null>(null),
    [activeDialog, setActiveDialog] = createSignal<ComposerDialogState | null>(
      null,
    ),
    [feedbackText, setFeedbackText] = createSignal(""),
    [dialogPending, setDialogPending] = createSignal(false),
    [dialogError, setDialogError] = createSignal<string | null>(null),
    [content, update] = createSignal(""),
    [composerVisuallyEmpty, setComposerVisuallyEmpty] = createSignal(
      !initial.parts.some((part) =>
        typeof part === "string" ? part.length > 0 : true,
      ),
    );
  const CARET_ANCHOR_CHAR = "\u200B";
  const caretAnchorNodes = new WeakMap<Text, "start" | "end">();
  const pendingRetireCaretAnchors = new Set<Text>();
  function updateCaretAnchorSideFromRange(
    startContainer: Node | null | undefined,
    startOffset: number,
    endContainer: Node | null | undefined,
    endOffset: number,
  ) {
    pendingRetireCaretAnchors.clear();
    if (!startContainer || !endContainer) return;
    const collapsed =
      startContainer === endContainer && startOffset === endOffset;
    if (collapsed) {
      if (startContainer.nodeType !== Node.TEXT_NODE) return;
      const node = startContainer as Text;
      if (!caretAnchorNodes.has(node) || node.data !== CARET_ANCHOR_CHAR) {
        return;
      }
      caretAnchorNodes.set(node, startOffset === 0 ? "end" : "start");
      return;
    }
    if (startContainer.nodeType === Node.TEXT_NODE) {
      const node = startContainer as Text;
      if (
        caretAnchorNodes.has(node) &&
        node.data === CARET_ANCHOR_CHAR &&
        startOffset === 0 &&
        (endContainer !== node || endOffset >= 1)
      ) {
        pendingRetireCaretAnchors.add(node);
      }
    }
    if (
      endContainer !== startContainer &&
      endContainer.nodeType === Node.TEXT_NODE
    ) {
      const node = endContainer as Text;
      if (
        caretAnchorNodes.has(node) &&
        node.data === CARET_ANCHOR_CHAR &&
        endOffset >= 1
      ) {
        pendingRetireCaretAnchors.add(node);
      }
    }
  }
  function updateCaretAnchorSide(e?: InputEvent) {
    const targetRange = e?.getTargetRanges?.()[0];
    if (targetRange) {
      updateCaretAnchorSideFromRange(
        targetRange.startContainer,
        targetRange.startOffset,
        targetRange.endContainer,
        targetRange.endOffset,
      );
      return;
    }
    const sel = getSelection();
    if (!sel || !sel.rangeCount) {
      pendingRetireCaretAnchors.clear();
      return;
    }
    const r = sel.getRangeAt(0);
    updateCaretAnchorSideFromRange(
      r.startContainer,
      r.startOffset,
      r.endContainer,
      r.endOffset,
    );
  }
  function caretAnchorCharIndex(node: Text): number {
    const side = caretAnchorNodes.get(node);
    if (!side) return -1;
    const data = node.data;
    if (side === "end") {
      if (data.endsWith(CARET_ANCHOR_CHAR)) return data.length - 1;
      if (data.startsWith(CARET_ANCHOR_CHAR)) return 0;
      return -1;
    }
    if (data.startsWith(CARET_ANCHOR_CHAR)) return 0;
    if (data.endsWith(CARET_ANCHOR_CHAR)) return data.length - 1;
    return -1;
  }
  function textWithoutCaretAnchor(node: Text): string {
    const idx = caretAnchorCharIndex(node);
    if (idx < 0) return node.data;
    return node.data.slice(0, idx) + node.data.slice(idx + 1);
  }
  function hasNonAnchorText(): boolean {
    if (!el) return false;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      if (textWithoutCaretAnchor(node).length > 0) return true;
    }
    return false;
  }
  const dialogIdPrefix =
    "composer-dialog-" + Math.random().toString(36).slice(2, 9);

  function invalidateActiveDialog() {
    const d = untrack(activeDialog);
    if (!d) return;
    if (!d.pending) {
      d.cancelled = true;
      cancelDraftSubmission(d.sessionKey, d.draftId);
    }
    setActiveDialog(null);
    setDialogPending(false);
    setDialogError(null);
    setFeedbackText("");
  }

  function cancelActiveDialog() {
    const d = untrack(activeDialog);
    if (!d || d.pending) return;
    invalidateActiveDialog();
  }

  const editorToken = Symbol("composer-draft-editor");
  function invalidateDraftGeneration() {
    draftGeneration += 1;
    setPendingImageCount(0);
    setPendingFileImportCount(0);
  }
  const isDraftGenerationActive = (gen: number) =>
    !disposed &&
    isMounted &&
    gen === draftGeneration &&
    p.view.session_key === id &&
    !!el &&
    el.isConnected;

  createEffect(() => {
    const currentKey = p.view.session_key;
    if (currentKey !== id) {
      invalidateDraftGeneration();
      setSnapshotPreview(null);
    }
    const d = untrack(activeDialog);
    if (d && d.sessionKey !== currentKey) {
      invalidateActiveDialog();
    }
  });
  onCleanup(() => {
    disposed = true;
    isMounted = false;
    draftHydrated = false;
    pendingRetireCaretAnchors.clear();
    invalidateDraftGeneration();
    invalidateActiveDialog();
  });
  const composerLightboxImages = (): LightboxImage[] =>
    images().flatMap((img, idx) => {
      const mime = normalizeSafeImageMime(img.media_type);
      if (!mime || !img.data_base64) return [];
      return [
        {
          src: `data:${mime};base64,${img.data_base64}`,
          alt: `Attached image ${idx + 1}`,
        },
      ];
    });
  createEffect(() => {
    const idx = sugIdx();
    const len = suggestions().length;
    const maxH = sugMaxHeight();
    if (!len) return;
    void idx;
    void maxH;
    queueMicrotask(() => {
      const active = suggestionsEl?.querySelector<HTMLElement>(
        '[role="option"][aria-selected="true"]',
      );
      active?.scrollIntoView({ block: "nearest" });
    });
  });
  type ComposerSelectionSnapshot = {
    anchor: number;
    focus: number;
  };
  type DraftUndoEntry = {
    before: DraftPayload;
    beforeSig: string;
    beforeSelection: ComposerSelectionSnapshot | null;
    after: DraftPayload;
    afterSig: string;
    afterSelection: ComposerSelectionSnapshot | null;
  };
  let pasteUndoStack: DraftUndoEntry[] = [];
  let pasteRedoStack: DraftUndoEntry[] = [];
  function clearPasteUndoHistory() {
    pasteUndoStack = [];
    pasteRedoStack = [];
  }
  const isComposingOrGrace = () =>
    composing() ||
    (compositionEndedAt > 0 &&
      performance.now() - compositionEndedAt < IME_COMPOSITION_GRACE_MS);
  const activeTurn = () => {
    for (let i = p.view.transcript.length - 1; i >= 0; i -= 1) {
      const item = p.view.transcript[i];
      if (item.kind === "turn" && item.completion.state === "in_progress") {
        return item;
      }
    }
    return undefined;
  };
  const cancellableTurn = () => {
    const turn = activeTurn();
    if (!turn) return undefined;
    const generation =
      typeof turn.generation === "number" ? turn.generation : null;
    const prompt_id = turn.prompt_id?.trim() || null;
    if (generation === null && prompt_id === null) return undefined;
    return { generation, prompt_id };
  };
  const pendingFiles = () => getPendingFileAttachments(id);
  const attachmentsLocked = () => sending() || isAttachmentSendInFlight(id);
  const hasPendingImages = () => pendingImageCount() > 0;
  const hasPendingFileImports = () => pendingFileImportCount() > 0;
  const hasPendingUploads = () => hasPendingImages() || hasPendingFileImports();
  const hasDraft = () =>
    content().trim().length > 0 ||
    images().length > 0 ||
    pendingFiles().length > 0;
  const hasDraftOrPendingImages = () => hasDraft() || hasPendingUploads();
  const isInterruptBlocked = () =>
    cancelling() || recallingQueue() || sending() || !!activeDialog();
  const isSubmissionBlocked = () =>
    hasPendingUploads() || isInterruptBlocked() || isAttachmentSendInFlight(id);
  const canSubmit = () => hasDraft() && !isSubmissionBlocked();
  const showStop = () => !hasDraftOrPendingImages() && !!cancellableTurn();
  const willQueueSubmission = () => {
    if (!activeTurn() || p.client.isDraft(id)) return false;
    const text = content().trim();
    if (text.startsWith("/") || text.startsWith("!")) return false;
    return true;
  };
  const submitLabel = () => {
    if (hasPendingImages()) {
      return pendingImageCount() === 1
        ? "Preparing image…"
        : "Preparing images…";
    }
    if (hasPendingFileImports()) {
      return "Importing file…";
    }
    if (isAttachmentUploadInFlight(id)) {
      return "Uploading…";
    }
    if (isAttachmentSendInFlight(id)) {
      return "Sending…";
    }
    return willQueueSubmission() ? "Queue" : "Send";
  };
  type SendTarget = NonNullable<ReturnType<typeof cancellableTurn>>;
  function cancelTarget(target: SendTarget) {
    return call({
      type: "cancel_turn",
      session_key: id,
      generation: target.generation,
      prompt_id: target.prompt_id,
    });
  }
  function info(message: string, tone: "info" | "error" = "info") {
    setStatus(message);
    setStatusTone(message ? tone : "info");
  }
  async function cancelActiveTurn(): Promise<boolean> {
    const target = cancellableTurn();
    if (!target || isInterruptBlocked()) return false;
    setCancelling(true);
    try {
      await cancelTarget(target);
      return true;
    } catch (err) {
      info(formatError(err), "error");
      return false;
    } finally {
      setCancelling(false);
    }
  }
  const projectMeta = () => {
    const sum = p.client.summary(id);
    const path =
      sum?.project_path ||
      p.view.header.project_cwd ||
      p.view.header.cwd ||
      "";
    const name =
      sum?.project_name ||
      path.split("/").filter(Boolean).at(-1) ||
      path ||
      "Project";
    const hostId = sum?.host_id || "local";
    const hostLabel =
      sum?.remote_host_label ||
      (hostId.startsWith("ssh:") ? hostId.slice(4) : "");
    return { path, name, hostId, hostLabel };
  };
  const pastes = new Map<string, PasteBlock>();
  let syncingFromStore = false;
  let draftHydrated = false;
  function jump(r: ReferenceItem) {
    if (r.source === "terminal") {
      const termSessionKey = r.terminal?.sessionKey ?? id;
      const termId = r.terminal?.terminalId ?? null;
      if (
        termSessionKey === id &&
        isTerminalAlive(termSessionKey, termId) &&
        p.api().focusTerminal()
      ) {
        setSnapshotPreview(null);
        requestAnimationFrame(() => {
          focusLiveTerminal(termSessionKey, termId);
        });
        return;
      }
      clearTimeout(peekTimer);
      peek("");
      setSnapshotPreview(r);
      return;
    }
    p.api().open({ id: r.pane, title: r.title, kind: "details" });
    if (r.source === "diff" && r.diff) {
      requestAnimationFrame(() => {
        window.dispatchEvent(
          new CustomEvent("pt-diff-jump-ref", {
            detail: { session_key: id, uid: r.uid },
          }),
        );
      });
      return;
    }
    requestAnimationFrame(() => {
      const paneRoot = document.querySelector<HTMLElement>(
        '[data-pane="' + CSS.escape(r.pane) + '"]',
      );
      const turnRoot = r.turn
        ? paneRoot?.querySelector<HTMLElement>(
            '[data-turn="' + CSS.escape(r.turn) + '"]',
          ) || null
        : paneRoot;
      const findAnchor = () =>
        r.anchor
          ? (turnRoot ?? paneRoot)?.querySelector<HTMLElement>(
              '[data-origin="' + CSS.escape(r.anchor) + '"]',
            ) || null
          : turnRoot;
      if (turnRoot && (r.inActivity || (r.anchor && !findAnchor()))) {
        turnRoot
          .querySelector<HTMLButtonElement>('.duration[aria-expanded="false"]')
          ?.click();
      }
      let anchorRoot = findAnchor();
      if (!anchorRoot) {
        info("Source unavailable. The quote is still in the draft.");
        return;
      }
      if (anchorRoot.classList.contains("prompt-folded")) {
        turnRoot
          ?.querySelector<HTMLButtonElement>(
            '.prompt-toggle[aria-expanded="false"]',
          )
          ?.click();
        anchorRoot = findAnchor() ?? anchorRoot;
      }
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const wanted = norm(r.text || "");
      let node: HTMLElement = anchorRoot;
      if (r.subpath?.length) {
        let cur: HTMLElement | null = anchorRoot;
        for (const idx of r.subpath) {
          const child: Element | null | undefined = cur?.children.item(idx);
          cur = child instanceof HTMLElement ? child : null;
          if (!cur) break;
        }
        if (
          cur &&
          (!wanted ||
            norm(cur.innerText || cur.textContent || "").includes(wanted))
        ) {
          node = cur;
        }
      }
      if (node === anchorRoot && wanted) {
        const candidates = Array.from(
          anchorRoot.querySelectorAll<HTMLElement>(
            "p, li, pre, td, h1, h2, h3, summary, .tool-head",
          ),
        ).filter((cand) =>
          norm(cand.innerText || cand.textContent || "").includes(wanted),
        );
        if (candidates.length) {
          candidates.sort(
            (a, b) =>
              (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0),
          );
          node = candidates[0];
        }
      }
      let anc: HTMLElement | null = node;
      while (anc && anc !== paneRoot) {
        if (anc instanceof HTMLDetailsElement && !anc.open) anc.open = true;
        anc = anc.parentElement;
      }
      const reveal = () => {
        if (!node.isConnected) return;
        node.scrollIntoView({ block: "center", inline: "nearest" });
      };
      reveal();
      requestAnimationFrame(reveal);
      node.classList.add("target");
      setTimeout(() => node.classList.remove("target"), 1600);
    });
  }
  function openPeek(text: string) {
    clearTimeout(peekTimer);
    peek(text);
  }
  function scheduleClosePeek() {
    clearTimeout(peekTimer);
    peekTimer = window.setTimeout(() => peek(""), 180);
  }
  onCleanup(() => clearTimeout(peekTimer));
  function updateChipElement(e: HTMLElement, r: ReferenceItem) {
    e.classList.toggle("stale", !!r.stale);
    if (r.stale) e.dataset.refStale = "true";
    else delete e.dataset.refStale;
    if (r.truncated) e.dataset.refTruncated = "true";
    else delete e.dataset.refTruncated;
    const removeBtn = e.querySelector<HTMLButtonElement>("[data-chip-remove]");
    if (removeBtn) {
      removeBtn.setAttribute("aria-label", `Remove reference: ${r.title}`);
    }
    const link = e.querySelector<HTMLButtonElement>("[data-chip-link]");
    if (!link) return;
    const labelText = r.title + (r.note ? " · " + r.note : "");
    const nextSig = `${labelText}\0${r.stale ? "1" : "0"}\0${r.truncated ? "1" : "0"}`;
    if (link.dataset.sig === nextSig) return;
    link.dataset.sig = nextSig;
    if (r.truncated) {
      link.title = "Reference content was truncated to fit the size limit";
      link.setAttribute("aria-label", `${labelText} (truncated)`);
    } else {
      link.removeAttribute("title");
      link.removeAttribute("aria-label");
    }
    link.replaceChildren(document.createTextNode(labelText));
    if (r.stale) {
      const badge = document.createElement("span");
      badge.className = "chip-stale-badge";
      badge.setAttribute("data-chip-stale-badge", "true");
      badge.textContent = "Stale";
      link.append(" ", badge);
    }
  }
  // Only accept a move from this mounted composer. Keep the widget itself
  // (including its listeners and any expanded paste editor) out of drag data.
  let draggedChip: HTMLElement | null = null;
  function enableChipMove(widget: HTMLElement) {
    widget.draggable = true;
    widget.ondragstart = (event) => {
      if (!event.dataTransfer || event.target !== widget) return;
      draggedChip = widget;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-polytome-chip", "move");
    };
    widget.ondragend = () => {
      draggedChip = null;
    };
  }
  function chip(r: ReferenceItem) {
    const e = document.createElement("span");
    e.className = "chip";
    e.contentEditable = "false";
    enableChipMove(e);
    e.dataset.uid = r.uid;
    const link = document.createElement("button");
    link.type = "button";
    link.setAttribute("data-chip-link", "true");
    link.onclick = () => {
      const latest = untrack(() => getReferenceByUid(id, r.uid)) ?? r;
      jump(latest);
    };
    link.onmouseenter = () => {
      const latest = untrack(() => getReferenceByUid(id, r.uid)) ?? r;
      openPeek(serializeReference(latest));
    };
    link.onmouseleave = scheduleClosePeek;
    const x = document.createElement("button");
    x.type = "button";
    x.setAttribute("data-chip-remove", "true");
    x.title = "Remove reference";
    x.setAttribute("aria-label", `Remove reference: ${r.title}`);
    x.textContent = "×";
    x.onclick = () => {
      clearTimeout(peekTimer);
      peek("");
      if (untrack(snapshotPreview)?.uid === r.uid) {
        setSnapshotPreview(null);
      }
      e.remove();
      stripStaleCaretAnchors();
      removeReference(id, r.uid);
      save();
    };
    e.append(link, x);
    updateChipElement(e, r);
    return e;
  }
  function pasteChip(block: PasteBlock) {
    const entry: PasteBlock = {
      kind: "paste",
      uid: block.uid,
      text: block.text,
      lines: countLines(block.text),
    };
    pastes.set(entry.uid, entry);
    const wrap = document.createElement("span");
    wrap.className = "chip paste-chip";
    wrap.contentEditable = "false";
    enableChipMove(wrap);
    wrap.dataset.pasteUid = entry.uid;
    wrap.setAttribute("data-paste-chip", "true");

    const head = document.createElement("span");
    head.className = "paste-chip-head";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "paste-chip-toggle";
    toggle.setAttribute("data-paste-toggle", "true");
    const fileIcon = createPasteSvg("file-text");
    const labelSpan = document.createElement("span");
    labelSpan.className = "paste-chip-label";
    const chevronIcon = createPasteSvg("chevron-right");
    toggle.append(fileIcon, labelSpan, chevronIcon);
    const updateLabel = () => {
      const n = entry.lines;
      labelSpan.textContent = `Pasted text · ${n} ${n === 1 ? "line" : "lines"}`;
    };
    updateLabel();
    toggle.onmouseenter = () => {
      if (wrap.classList.contains("expanded")) return;
      const snippet =
        entry.text.length > 400 ? entry.text.slice(0, 400) + "…" : entry.text;
      openPeek(snippet);
    };
    toggle.onmouseleave = scheduleClosePeek;

    let editorWrap: HTMLDivElement | null = null;
    toggle.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearTimeout(peekTimer);
      peek("");
      if (editorWrap) {
        editorWrap.remove();
        editorWrap = null;
        wrap.classList.remove("expanded");
        return;
      }
      wrap.classList.add("expanded");
      editorWrap = document.createElement("div");
      editorWrap.className = "paste-editor-wrap";
      const ta = document.createElement("textarea");
      ta.className = "paste-editor";
      ta.setAttribute("data-paste-editor", "true");
      ta.setAttribute("aria-label", "Edit pasted text");
      ta.rows = Math.min(14, Math.max(4, entry.lines));
      ta.value = entry.text;
      ta.oninput = () => {
        clearPasteUndoHistory();
        entry.text = ta.value;
        entry.lines = countLines(entry.text);
        updateLabel();
        save();
      };
      ta.onkeydown = (ke) => {
        if (ke.defaultPrevented || isImeEvent(ke)) return;
        ke.stopPropagation();
        if (ke.key === "Escape") {
          ke.preventDefault();
          editorWrap?.remove();
          editorWrap = null;
          wrap.classList.remove("expanded");
          el.focus();
        }
      };
      editorWrap.append(ta);
      wrap.append(editorWrap);
      requestAnimationFrame(() => ta.focus());
    };

    const unfoldBtn = document.createElement("button");
    unfoldBtn.type = "button";
    unfoldBtn.className = "paste-chip-unfold";
    unfoldBtn.setAttribute("data-paste-unfold", "true");
    unfoldBtn.title = "Unfold pasted text into composer";
    unfoldBtn.textContent = "Unfold";
    unfoldBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearTimeout(peekTimer);
      peek("");
      const before = snapshotDraftPayload();
      const beforeSelection = captureComposerSelection();
      pastes.delete(entry.uid);
      const frag = document.createDocumentFragment();
      let lastInserted: Node | null = null;
      const segments = splitMarkdownCodeBlocks(entry.text);
      if (segments.length) {
        for (const seg of segments) {
          const node =
            seg.kind === "code"
              ? codeBlockNode(seg.lang, seg.code)
              : document.createTextNode(seg.text);
          frag.append(node);
          lastInserted = node;
        }
      } else {
        const node = document.createTextNode(entry.text);
        frag.append(node);
        lastInserted = node;
      }
      wrap.replaceWith(frag);
      if (lastInserted) {
        const r = document.createRange();
        if (lastInserted.nodeType === Node.TEXT_NODE) {
          r.setStart(lastInserted, (lastInserted as Text).data.length);
        } else {
          r.setStartAfter(lastInserted);
        }
        r.collapse(true);
        range = r.cloneRange();
        el.focus({ preventScroll: true });
        const sel = getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
      save();
      pushPasteUndo(before, beforeSelection);
    };

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.setAttribute("data-paste-remove", "true");
    removeBtn.title = "Remove pasted text";
    removeBtn.textContent = "×";
    removeBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearTimeout(peekTimer);
      peek("");
      const before = snapshotDraftPayload();
      const beforeSelection = captureComposerSelection();
      pastes.delete(entry.uid);
      wrap.remove();
      save();
      pushPasteUndo(before, beforeSelection);
    };

    head.append(toggle, unfoldBtn, removeBtn);
    wrap.append(head);
    return wrap;
  }
  function snapshotDraftPayload(): DraftPayload {
    return {
      parts: parts().map((pt) =>
        isPasteBlock(pt) ? { ...pt } : typeof pt === "string" ? pt : { ...pt },
      ),
      images: [...images()],
    };
  }
  function measureComposerOffset(
    targetNode: Node,
    targetOffset: number,
  ): number | null {
    if (!el || !el.contains(targetNode)) return null;
    // Walk the live editor DOM directly (including decorated [data-composer-run]
    // spans) rather than mapping through surface.sourcePoint, which returns the
    // detached original Text node before surface.prepare() unwraps it.
    let total = 0;
    let found = false;
    function walk(node: Node): boolean {
      if (node === targetNode) {
        if (node.nodeType === Node.TEXT_NODE) {
          total += Math.min(targetOffset, (node as Text).data.length);
          found = true;
          return true;
        }
        const limit = Math.min(targetOffset, node.childNodes.length);
        for (let i = 0; i < limit; i += 1) {
          if (walk(node.childNodes[i])) return true;
        }
        found = true;
        return true;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        total += (node as Text).data.length;
        return false;
      }
      if (node instanceof HTMLElement) {
        if (node.matches(".chip, [data-composer-code-block]")) {
          if (node.contains(targetNode)) return true;
          total += 1;
          return false;
        }
        if (node.nodeName === "BR") {
          total += 1;
          return false;
        }
        if (
          (node.nodeName === "DIV" || node.nodeName === "P") &&
          total > 0 &&
          !(
            node.hasAttribute("data-composer-after-block") &&
            (node.textContent || "").length === 0 &&
            !node.querySelector(".chip, [data-composer-code-block]")
          )
        ) {
          total += 1;
        }
      }
      for (let i = 0; i < node.childNodes.length; i += 1) {
        if (walk(node.childNodes[i])) return true;
      }
      return false;
    }
    walk(el);
    return found ? total : null;
  }
  function captureComposerSelection(): ComposerSelectionSnapshot | null {
    if (!el) return null;
    const sel = getSelection();
    if (
      sel &&
      sel.rangeCount > 0 &&
      sel.anchorNode &&
      sel.focusNode &&
      el.contains(sel.anchorNode) &&
      el.contains(sel.focusNode)
    ) {
      const anchor = measureComposerOffset(sel.anchorNode, sel.anchorOffset);
      const focus = measureComposerOffset(sel.focusNode, sel.focusOffset);
      if (anchor !== null && focus !== null) return { anchor, focus };
    }
    if (
      range &&
      range.startContainer.isConnected &&
      range.endContainer.isConnected &&
      el.contains(range.startContainer) &&
      el.contains(range.endContainer)
    ) {
      const anchor = measureComposerOffset(
        range.startContainer,
        range.startOffset,
      );
      const focus = measureComposerOffset(range.endContainer, range.endOffset);
      if (anchor !== null && focus !== null) return { anchor, focus };
    }
    return null;
  }
  function resolveComposerOffset(offset: number): [Node, number] {
    let rem = Math.max(0, offset);
    for (let i = 0; i < el.childNodes.length; i += 1) {
      const child = el.childNodes[i];
      if (child.nodeType === Node.TEXT_NODE) {
        const len = (child as Text).data.length;
        if (rem <= len) return [child, rem];
        rem -= len;
      } else if (
        child instanceof HTMLElement &&
        child.matches(".chip, [data-composer-code-block]")
      ) {
        if (rem === 0) return [el, i];
        if (rem === 1) return [el, i + 1];
        rem -= 1;
      }
    }
    return [el, el.childNodes.length];
  }
  function restoreComposerSelection(
    snap: ComposerSelectionSnapshot | null | undefined,
  ) {
    if (!snap || !el) return;
    const [anchorNode, anchorOffset] = resolveComposerOffset(snap.anchor);
    const [focusNode, focusOffset] = resolveComposerOffset(snap.focus);
    const sel = getSelection();
    if (sel) {
      sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      if (sel.rangeCount) {
        range = sel.getRangeAt(0).cloneRange();
      }
    } else {
      const r = document.createRange();
      r.setStart(anchorNode, anchorOffset);
      r.collapse(true);
      range = r;
    }
  }
  function pushPasteUndo(
    before: DraftPayload,
    beforeSelection: ComposerSelectionSnapshot | null = null,
  ) {
    const beforeSig = draftSignature(before);
    const after = snapshotDraftPayload();
    const afterSig = draftSignature(after);
    if (beforeSig === afterSig) return;
    pasteRedoStack = [];
    pasteUndoStack.push({
      before,
      beforeSig,
      beforeSelection,
      after,
      afterSig,
      afterSelection: captureComposerSelection(),
    });
    if (pasteUndoStack.length > 25) pasteUndoStack.shift();
  }
  function placeComposerSelection(
    focusNode: Node,
    focusOffset: number,
    extend: boolean,
  ) {
    if (!el) return;
    const sel = getSelection();
    const anchorNode = sel?.anchorNode ?? null;
    const anchorEl =
      anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement;
    if (
      extend &&
      sel &&
      anchorNode &&
      anchorNode.isConnected &&
      el.contains(anchorNode) &&
      !anchorEl?.closest("[data-composer-code-block]")
    ) {
      if (document.activeElement !== el) {
        const anchorOffset = sel.anchorOffset;
        el.focus({ preventScroll: true });
        sel.collapse(anchorNode, anchorOffset);
      }
      sel.extend(focusNode, focusOffset);
      if (sel.rangeCount > 0) {
        range = sel.getRangeAt(0).cloneRange();
      }
      return;
    }
    const r = document.createRange();
    r.setStart(focusNode, focusOffset);
    r.collapse(true);
    el.focus({ preventScroll: true });
    sel?.removeAllRanges();
    sel?.addRange(r);
    range = r.cloneRange();
  }
  function exitCodeBlock(
    blockEl: HTMLElement,
    side: "before" | "after",
    extend = false,
  ) {
    if (!el || !blockEl.isConnected) return;
    const isNonEditable = (node: HTMLElement) =>
      node.contentEditable === "false" || !node.isContentEditable;
    const r = document.createRange();
    if (side === "after") {
      let next = blockEl.nextSibling;
      if (next && next.nodeType === Node.TEXT_NODE && !(next as Text).data) {
        next.remove();
        next = blockEl.nextSibling;
      }
      if (!next) {
        const line = document.createElement("div");
        line.setAttribute("data-composer-after-block", "true");
        line.append(document.createElement("br"));
        blockEl.after(line);
        r.setStart(line, 0);
      } else if (next.nodeType === Node.TEXT_NODE) {
        r.setStart(next, 0);
      } else if (next instanceof HTMLElement) {
        if (isNonEditable(next)) {
          if (next.hasAttribute("data-composer-code-block")) {
            const line = document.createElement("div");
            line.setAttribute("data-composer-after-block", "true");
            line.append(document.createElement("br"));
            blockEl.after(line);
            r.setStart(line, 0);
          } else {
            r.setStartAfter(blockEl);
          }
        } else {
          r.setStart(next, 0);
        }
      } else {
        r.setStartAfter(blockEl);
      }
    } else {
      let prev = blockEl.previousSibling;
      if (prev && prev.nodeType === Node.TEXT_NODE && !(prev as Text).data) {
        prev.remove();
        prev = blockEl.previousSibling;
      }
      if (!prev) {
        const line = document.createElement("div");
        line.setAttribute("data-composer-after-block", "true");
        line.append(document.createElement("br"));
        blockEl.before(line);
        r.setStart(line, 0);
      } else if (prev.nodeType === Node.TEXT_NODE) {
        r.setStart(prev, (prev as Text).data.length);
      } else if (prev instanceof HTMLElement) {
        if (isNonEditable(prev)) {
          if (prev.hasAttribute("data-composer-code-block")) {
            const line = document.createElement("div");
            line.setAttribute("data-composer-after-block", "true");
            line.append(document.createElement("br"));
            blockEl.before(line);
            r.setStart(line, 0);
          } else {
            r.setStartBefore(blockEl);
          }
        } else {
          r.selectNodeContents(prev);
          r.collapse(false);
        }
      } else {
        r.setStartBefore(blockEl);
      }
    }
    placeComposerSelection(r.startContainer, r.startOffset, extend);
  }
  function removeCodeBlock(blockEl: HTMLElement) {
    if (!el || !blockEl.isConnected) return;
    const prev = blockEl.previousSibling;
    const next = blockEl.nextSibling;
    blockEl.remove();
    const r = document.createRange();
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      r.setStart(prev, (prev as Text).data.length);
    } else if (next && next.nodeType === Node.TEXT_NODE) {
      r.setStart(next, 0);
    } else if (prev) {
      r.setStartAfter(prev);
    } else if (next) {
      r.setStartBefore(next);
    } else {
      r.selectNodeContents(el);
      r.collapse(true);
    }
    r.collapse(true);
    save();
    el.focus({ preventScroll: true });
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    range = r.cloneRange();
  }
  function codeBlockNode(lang: string, initialCode = "") {
    const safeLang = lang.trim();
    const wrap = document.createElement("div");
    wrap.className = "composer-code-block";
    wrap.contentEditable = "false";
    wrap.setAttribute("data-composer-code-block", "true");
    wrap.dataset.lang = safeLang;

    const head = document.createElement("div");
    head.className = "composer-code-block-head";

    const langInput = document.createElement("input");
    langInput.type = "text";
    langInput.className = "composer-code-lang" + (safeLang ? "" : " muted");
    langInput.setAttribute("data-composer-code-lang", "true");
    langInput.setAttribute("aria-label", "Code block language");
    langInput.placeholder = "code";
    langInput.spellcheck = false;
    langInput.autocomplete = "off";
    langInput.autocapitalize = "off";
    langInput.value = safeLang;
    langInput.dataset.lang = safeLang;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "composer-code-remove";
    removeBtn.setAttribute("data-composer-code-remove", "true");
    removeBtn.title = "Remove code block";
    removeBtn.setAttribute("aria-label", "Remove code block");
    removeBtn.textContent = "×";
    removeBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      removeCodeBlock(wrap);
    };

    head.append(langInput, removeBtn);

    const ta = document.createElement("textarea");
    ta.className = "composer-code-input";
    ta.setAttribute("data-composer-code-input", "true");
    ta.setAttribute(
      "aria-label",
      safeLang ? `${safeLang} code block` : "Code block",
    );
    ta.placeholder = "Code…";
    ta.spellcheck = false;
    ta.autocomplete = "off";
    ta.autocapitalize = "off";
    ta.rows = Math.max(1, countLines(initialCode));
    ta.value = initialCode;

    langInput.oninput = (ev) => {
      ev.stopPropagation();
      const cleaned = langInput.value.replace(/[^A-Za-z0-9_+#.-]/g, "");
      if (cleaned !== langInput.value) langInput.value = cleaned;
      wrap.dataset.lang = cleaned;
      langInput.dataset.lang = cleaned;
      langInput.classList.toggle("muted", !cleaned);
      ta.setAttribute(
        "aria-label",
        cleaned ? `${cleaned} code block` : "Code block",
      );
      clearPasteUndoHistory();
      save();
    };
    langInput.onpaste = (ev) => {
      ev.stopPropagation();
    };
    langInput.onkeydown = (ke) => {
      if (ke.defaultPrevented || isImeEvent(ke)) return;
      ke.stopPropagation();
      if (
        ke.key === "Enter" &&
        (ke.metaKey || ke.ctrlKey) &&
        !ke.shiftKey &&
        !ke.altKey
      ) {
        ke.preventDefault();
        if (!ke.repeat) void send();
        return;
      }
      if (ke.key === "Enter" || ke.key === "ArrowDown" || ke.key === "Escape") {
        ke.preventDefault();
        ta.focus();
      }
    };

    const resize = () => {
      ta.rows = Math.max(1, countLines(ta.value));
      ta.style.height = "auto";
      if (ta.scrollHeight > 0) {
        ta.style.height = `${ta.scrollHeight}px`;
      }
    };

    ta.oninput = (ev) => {
      ev.stopPropagation();
      clearPasteUndoHistory();
      resize();
      save();
    };
    ta.onpaste = (ev) => {
      ev.stopPropagation();
    };
    ta.onkeydown = (ke) => {
      if (ke.defaultPrevented || isImeEvent(ke)) return;
      ke.stopPropagation();
      if (
        ke.key === "Enter" &&
        (ke.metaKey || ke.ctrlKey) &&
        !ke.shiftKey &&
        !ke.altKey
      ) {
        ke.preventDefault();
        if (!ke.repeat) void send();
        return;
      }
      if (
        ke.key === "Tab" &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey
      ) {
        ke.preventDefault();
        const val = ta.value;
        const start = ta.selectionStart ?? val.length;
        const end = ta.selectionEnd ?? val.length;
        if (start === end) {
          if (!ke.shiftKey) {
            ta.value = val.slice(0, start) + "  " + val.slice(end);
            ta.selectionStart = ta.selectionEnd = start + 2;
          } else {
            const lineStart =
              start === 0 ? 0 : val.lastIndexOf("\n", start - 1) + 1;
            const leading = val.slice(lineStart, lineStart + 2);
            const removeLen = leading.startsWith("  ")
              ? 2
              : leading.startsWith(" ") || leading.startsWith("\t")
                ? 1
                : 0;
            if (removeLen > 0) {
              ta.value =
                val.slice(0, lineStart) + val.slice(lineStart + removeLen);
              ta.selectionStart = Math.max(lineStart, start - removeLen);
              ta.selectionEnd = Math.max(lineStart, end - removeLen);
            }
          }
        } else {
          const blockStart =
            start === 0 ? 0 : val.lastIndexOf("\n", start - 1) + 1;
          const effectiveEnd =
            end > start && val[end - 1] === "\n" ? end - 1 : end;
          const nextNl = val.indexOf("\n", effectiveEnd);
          const blockEnd = nextNl === -1 ? val.length : nextNl;
          const lines = val.slice(blockStart, blockEnd).split("\n");
          if (!ke.shiftKey) {
            const indented = lines.map((line) => "  " + line).join("\n");
            ta.value =
              val.slice(0, blockStart) + indented + val.slice(blockEnd);
            ta.selectionStart = start === blockStart ? blockStart : start + 2;
            ta.selectionEnd = end + lines.length * 2;
          } else {
            let firstRemoved = 0;
            let lastRemoved = 0;
            let totalRemoved = 0;
            const outdented = lines.map((line, idx) => {
              const removeLen = line.startsWith("  ")
                ? 2
                : line.startsWith(" ") || line.startsWith("\t")
                  ? 1
                  : 0;
              if (idx === 0) firstRemoved = removeLen;
              if (idx === lines.length - 1) lastRemoved = removeLen;
              totalRemoved += removeLen;
              return line.slice(removeLen);
            });
            if (totalRemoved > 0) {
              ta.value =
                val.slice(0, blockStart) +
                outdented.join("\n") +
                val.slice(blockEnd);
              const newStart = Math.max(blockStart, start - firstRemoved);
              let newEnd: number;
              if (end > blockEnd) {
                newEnd = end - totalRemoved;
              } else {
                const lastLineOrigStart =
                  blockEnd - lines[lines.length - 1].length;
                const lastLineNewStart =
                  lastLineOrigStart - (totalRemoved - lastRemoved);
                newEnd = Math.max(
                  newStart,
                  Math.max(lastLineNewStart, end - totalRemoved),
                );
              }
              ta.selectionStart = newStart;
              ta.selectionEnd = newEnd;
            }
          }
        }
        resize();
        save();
        return;
      }
      if (
        ke.key === "Backspace" &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey &&
        ta.value === ""
      ) {
        ke.preventDefault();
        removeCodeBlock(wrap);
        return;
      }
      if (ke.key === "Escape") {
        ke.preventDefault();
        exitCodeBlock(wrap, "after");
        return;
      }
      if (
        ke.key === "ArrowDown" &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey &&
        !ke.shiftKey &&
        ta.selectionStart === ta.selectionEnd
      ) {
        const after = ta.value.slice(ta.selectionEnd);
        if (!after.includes("\n")) {
          ke.preventDefault();
          exitCodeBlock(wrap, "after");
          return;
        }
      }
      if (
        ke.key === "ArrowUp" &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey &&
        !ke.shiftKey &&
        ta.selectionStart === ta.selectionEnd
      ) {
        const before = ta.value.slice(0, ta.selectionStart);
        if (!before.includes("\n")) {
          ke.preventDefault();
          exitCodeBlock(wrap, "before");
          return;
        }
      }
      if (
        ke.key === "Enter" &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey &&
        !ke.shiftKey &&
        ta.selectionStart === ta.selectionEnd
      ) {
        const caretPos = ta.selectionStart;
        const lineStart = ta.value.lastIndexOf("\n", Math.max(0, caretPos - 1)) + 1;
        const lineEndIdx = ta.value.indexOf("\n", caretPos);
        const lineEnd = lineEndIdx === -1 ? ta.value.length : lineEndIdx;
        const lineText = ta.value.slice(lineStart, lineEnd);
        if (caretPos === lineEnd && /^[ \t]*`{3,}[ \t]*$/.test(lineText)) {
          ke.preventDefault();
          let nextVal: string;
          if (lineStart > 0) {
            nextVal = ta.value.slice(0, lineStart - 1) + ta.value.slice(lineEnd);
          } else if (lineEnd < ta.value.length) {
            nextVal = ta.value.slice(lineEnd + 1);
          } else {
            nextVal = "";
          }
          ta.value = nextVal;
          resize();
          save();
          exitCodeBlock(wrap, "after");
          return;
        }
      }
    };

    wrap.onclick = (ev) => {
      if (ev.target === removeBtn || ev.target === langInput) return;
      if (document.activeElement !== ta) {
        ta.focus();
      }
    };

    wrap.append(head, ta);
    requestAnimationFrame(resize);
    return wrap;
  }
  function domNodeForPart(part: DraftPart): Node {
    if (typeof part === "string") return document.createTextNode(part);
    if (isPasteBlock(part)) return pasteChip(part);
    return chip(part);
  }
  function appendDraftPartsToDom(draftParts: DraftPart[]) {
    let stringBuf = "";
    const flushStrings = () => {
      if (!stringBuf) return;
      const segments = splitMarkdownCodeBlocks(stringBuf);
      for (const seg of segments) {
        if (seg.kind === "code") {
          el.append(codeBlockNode(seg.lang, seg.code));
        } else if (seg.text) {
          el.append(document.createTextNode(seg.text));
        }
      }
      stringBuf = "";
    };
    for (const part of draftParts) {
      if (typeof part === "string") {
        stringBuf += part;
      } else {
        flushStrings();
        el.append(domNodeForPart(part));
      }
    }
    flushStrings();
  }
  function parts() {
    const list: DraftPayload["parts"] = [];
    let afterCodeBlock = false;
    function endsWithNewline(): boolean {
      if (list.length === 0) return true;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        if (typeof item === "string") {
          if (item.length === 0) continue;
          return item.endsWith("\n");
        }
        return false;
      }
      return false;
    }
    function read(n: Node) {
      if (
        n.nodeType === Node.TEXT_NODE ||
        (n instanceof HTMLElement && n.hasAttribute("data-composer-run"))
      ) {
        const txt =
          n.nodeType === Node.TEXT_NODE
            ? textWithoutCaretAnchor(n as Text)
            : n.textContent || "";
        if (txt.length === 0) return;
        if (afterCodeBlock) {
          if (!txt.startsWith("\n")) list.push("\n");
          afterCodeBlock = false;
        }
        list.push(txt);
      } else if (
        n instanceof HTMLElement &&
        n.hasAttribute("data-composer-code-block")
      ) {
        const lang = n.dataset.lang || "";
        const ta = n.querySelector<HTMLTextAreaElement>(
          "[data-composer-code-input]",
        );
        const code = ta ? ta.value : "";
        if (!endsWithNewline()) list.push("\n");
        list.push(formatCodeBlockMarkdown(lang, code));
        afterCodeBlock = true;
      } else if (
        n instanceof HTMLElement &&
        n.dataset.pasteUid &&
        pastes.has(n.dataset.pasteUid)
      ) {
        if (afterCodeBlock) {
          list.push("\n");
          afterCodeBlock = false;
        }
        list.push({ ...pastes.get(n.dataset.pasteUid)! });
      } else if (n instanceof HTMLElement && n.dataset.uid) {
        const refItem = untrack(() => getReferenceByUid(id, n.dataset.uid!));
        if (refItem) {
          if (afterCodeBlock) {
            list.push("\n");
            afterCodeBlock = false;
          }
          list.push(refItem);
        }
      } else if (n.nodeName === "BR") {
        afterCodeBlock = false;
        list.push("\n");
      } else if (n.nodeName === "DIV" || n.nodeName === "P") {
        if (
          n instanceof HTMLElement &&
          n.hasAttribute("data-composer-after-block")
        ) {
          const isEmptySentinel =
            (n.textContent || "").length === 0 &&
            !n.querySelector(".chip, [data-composer-code-block]");
          if (isEmptySentinel) return;
        }
        if (list.length > 0) list.push("\n");
        afterCodeBlock = false;
        if (n.childNodes.length === 1 && n.firstChild?.nodeName === "BR") {
          if (list.length === 0 && n.nextSibling) list.push("");
          return;
        }
        n.childNodes.forEach(read);
      } else {
        n.childNodes.forEach(read);
      }
    }
    el.childNodes.forEach(read);
    return list;
  }
  function promptHistory(): string[] {
    const out: string[] = [];
    const pushUnique = (raw: string | undefined | null) => {
      const text = raw?.trim();
      if (text && out[out.length - 1] !== text) out.push(text);
    };
    const transcriptPrompts: string[] = [];
    for (const item of p.view.transcript) {
      if (item.kind === "turn") {
        const text = item.user_prompt?.text?.trim();
        if (text) transcriptPrompts.push(text);
      }
    }
    const localItems = localSent();
    let localCursor = 0;
    for (const tp of transcriptPrompts) {
      const matchIdx = localItems.indexOf(tp, localCursor);
      if (matchIdx !== -1) {
        for (let i = localCursor; i < matchIdx; i += 1) {
          pushUnique(localItems[i]);
        }
        localCursor = matchIdx + 1;
      }
      pushUnique(tp);
    }
    for (let i = localCursor; i < localItems.length; i += 1) {
      pushUnique(localItems[i]);
    }
    return out;
  }
  function sharedHistoryIdentity(pm = projectMeta()): string {
    return JSON.stringify([pm.hostId, pm.path]);
  }
  function sharedHistory(): string[] {
    const state = sharedHistoryState();
    return state.identity === sharedHistoryIdentity() ? state.entries : [];
  }
  let lastSharedHistoryIdentity = sharedHistoryIdentity();
  function reverseSearchEntries(): string[] {
    const ordered = [...sharedHistory(), ...promptHistory()];
    const seen = new Set<string>();
    const newestFirst: string[] = [];
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const text = ordered[i]?.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      newestFirst.push(text);
    }
    return newestFirst;
  }
  function reverseSearchMatches(): string[] {
    const q = reverseSearchQuery().trim().toLowerCase();
    const all = reverseSearchEntries();
    if (!q) return all;
    return all.filter((entry) => entry.toLowerCase().includes(q));
  }
  function currentReverseMatch(): string | undefined {
    const matches = reverseSearchMatches();
    if (!matches.length) return undefined;
    const idx = Math.min(reverseSearchIdx(), matches.length - 1);
    return matches[idx];
  }
  function cycleReverseSearch(step: 1 | -1) {
    const matches = reverseSearchMatches();
    if (!matches.length) return;
    setReverseSearchIdx((idx) => (idx + step + matches.length) % matches.length);
  }
  function mergedPromptHistory(): string[] {
    return reverseSearchEntries().reverse();
  }
  function loadSharedHistory(
    pm = projectMeta(),
    identity = sharedHistoryIdentity(pm),
  ) {
    const reqSeq = ++reverseSearchReqSeq;
    if (pm.path) {
      void call({
        type: "get_prompt_history",
        project_path: pm.path,
        host_id: pm.hostId,
      })
        .then((res) => {
          if (
            !isMounted ||
            reqSeq !== reverseSearchReqSeq ||
            sharedHistoryIdentity() !== identity
          ) {
            return;
          }
          setSharedHistoryState({ identity, entries: res.entries ?? [] });
          setHistoryNotice(res.notice ?? null);
        })
        .catch(() => {
          if (
            !isMounted ||
            reqSeq !== reverseSearchReqSeq ||
            sharedHistoryIdentity() !== identity
          ) {
            return;
          }
          setSharedHistoryState({ identity, entries: [] });
          setHistoryNotice(null);
        });
    } else {
      setSharedHistoryState({ identity, entries: [] });
      setHistoryNotice(null);
    }
  }
  createEffect(() => {
    const pm = projectMeta();
    const identity = sharedHistoryIdentity(pm);
    if (identity !== lastSharedHistoryIdentity) {
      lastSharedHistoryIdentity = identity;
      setSharedHistoryState({ identity, entries: [] });
      historyIdx = -1;
      createdRecallStashThisWalk = false;
      resetReverseSearchState();
    }
    loadSharedHistory(pm, identity);
  });
  createEffect(() => {
    if (!reverseSearchOpen()) return;
    const q = reverseSearchQuery().trim();
    void reverseSearchIdx();
    void currentReverseMatch();
    if (!q) return;
    queueMicrotask(() => {
      const firstMark = historyPreviewEl?.querySelector<HTMLElement>("mark");
      firstMark?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });
  function openReverseSearch() {
    if (isSubmissionBlocked()) return;
    if (reverseSearchOpen()) {
      cycleReverseSearch(1);
      requestAnimationFrame(() => historySearchInputEl?.focus());
      return;
    }
    reverseSearchStash = cloneDraftBasePayload({
      parts: parts(),
      images: images(),
    });
    dismissSuggestions();
    setReverseSearchQuery("");
    setReverseSearchIdx(0);
    setHistoryNotice(null);
    setReverseSearchOpen(true);
    requestAnimationFrame(() => historySearchInputEl?.focus());
    loadSharedHistory();
  }
  function resetReverseSearchState() {
    reverseSearchReqSeq += 1;
    reverseSearchStash = null;
    setReverseSearchOpen(false);
    setReverseSearchQuery("");
    setReverseSearchIdx(0);
    setHistoryNotice(null);
  }
  function acceptReverseSearch() {
    if (isSubmissionBlocked()) return;
    const matched = currentReverseMatch();
    const stash = reverseSearchStash;
    resetReverseSearchState();
    if (matched !== undefined) {
      const existingStash = stashedForRecall();
      const failed = rejectedFirstPrompt();
      const currentForRecall: DraftPayload = {
        parts: stash ? cloneDraftBasePayload(stash).parts : parts(),
        images: stash ? cloneDraftBasePayload(stash).images : [...images()],
        recall_stash: existingStash
          ? cloneDraftBasePayload(existingStash)
          : null,
        failed_prompt: cloneRejectedFirstPrompt(failed),
      };
      const res = beginPromptRecall(currentForRecall, matched);
      if (!res.accepted) {
        info("Send or restore your stashed draft first.");
        requestAnimationFrame(() => el?.focus());
        return;
      }
      historyIdx = -1;
      createdRecallStashThisWalk = false;
      setStashedForRecall(
        res.next.recall_stash
          ? cloneDraftBasePayload(res.next.recall_stash)
          : null,
      );
      applyDraftToDom(res.next, true);
      save();
    } else if (stash) {
      applyDraftToDom(stash, false);
      save();
    }
    requestAnimationFrame(() => el?.focus());
  }
  function cancelReverseSearch() {
    const stash = reverseSearchStash;
    resetReverseSearchState();
    if (stash && !isSubmissionBlocked()) {
      applyDraftToDom(stash, false);
      save();
    }
    requestAnimationFrame(() => el?.focus());
  }
  function extractDraftRefs(draftParts: DraftPart[]): ReferenceItem[] {
    const out: ReferenceItem[] = [];
    for (const part of draftParts) {
      if (typeof part !== "string" && !isPasteBlock(part)) {
        out.push(part);
      }
    }
    return out;
  }
  function applyDraftToDom(payload: DraftPayload, suppressAutocomplete = true) {
    applyingHistory = true;
    setSuppressSuggest(suppressAutocomplete);
    try {
      const draftRefs = extractDraftRefs(payload.parts ?? []);
      syncSessionReferencesFromDraft(id, draftRefs);
      el.replaceChildren();
      pastes.clear();
      setImages(payload.images);
      appendDraftPartsToDom(payload.parts);
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      range = r.cloneRange();
      syncContent();
    } finally {
      applyingHistory = false;
    }
  }
  function hasHardBreakAroundCaret(dir: "before" | "after"): boolean {
    if (!content().includes("\n")) return false;
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return false;
    const caret = sel.getRangeAt(0);
    if (!el.contains(caret.startContainer)) return false;
    const slice = document.createRange();
    slice.selectNodeContents(el);
    if (dir === "before") {
      slice.setEnd(caret.startContainer, caret.startOffset);
    } else {
      slice.setStart(caret.endContainer, caret.endOffset);
    }
    const frag = slice.cloneContents();
    if (frag.querySelector("br, div, p")) {
      const text = frag.textContent || "";
      if (text.length > 0 || frag.querySelectorAll("br, div, p").length > 1)
        return true;
      const single = frag.querySelector("br, div, p");
      if (single?.nodeName === "BR") return true;
    }
    return (frag.textContent || "").includes("\n");
  }
  function isCaretOnVisualEdge(edge: "first" | "last"): boolean {
    const sel = getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) return false;
    if (isElVisuallyEmpty()) return true;
    if (!sel || !sel.rangeCount) return false;
    const caret = sel.getRangeAt(0);
    if (!el.contains(caret.startContainer)) return false;
    if (hasHardBreakAroundCaret(edge === "first" ? "before" : "after"))
      return false;
    const all = document.createRange();
    all.selectNodeContents(el);
    const rects = Array.from(all.getClientRects()).filter(
      (r) => r.height > 0 && r.width >= 0,
    );
    if (!rects.length) return true;
    let minTop = Infinity,
      maxBottom = -Infinity;
    for (const r of rects) {
      if (r.top < minTop) minTop = r.top;
      if (r.bottom > maxBottom) maxBottom = r.bottom;
    }
    const caretRects = Array.from(caret.getClientRects()).filter(
      (r) => r.height > 0,
    );
    let caretRect: DOMRect | undefined = caretRects[caretRects.length - 1];
    if (!caretRect && caret.startContainer.nodeType === Node.TEXT_NODE) {
      const tn = caret.startContainer as Text;
      if (tn.data.length > 0) {
        const probe = document.createRange();
        if (caret.startOffset < tn.data.length) {
          probe.setStart(tn, caret.startOffset);
          probe.setEnd(tn, caret.startOffset + 1);
        } else {
          probe.setStart(tn, tn.data.length - 1);
          probe.setEnd(tn, tn.data.length);
        }
        caretRect = probe.getClientRects()[0];
      }
    } else if (!caretRect && caret.startContainer === el) {
      if (caret.startOffset === 0) {
        if (edge === "first") return true;
        caretRect = rects[0];
      } else {
        caretRect = rects[rects.length - 1];
      }
    }
    if (!caretRect || caretRect.height === 0) return true;
    const tol = Math.max(6, caretRect.height * 0.45);
    return edge === "first"
      ? caretRect.top <= minTop + tol
      : caretRect.bottom >= maxBottom - tol;
  }
  function persistHistoryStep() {
    if (
      !isDraftGenerationActive(draftGeneration) ||
      !isMountedDraftEditorActive(id, editorToken)
    ) {
      return;
    }
    const value = syncContent();
    recordDraftEdit(id, value, writeDraftStore, { editorToken });
  }
  function stepPromptHistory(delta: -1 | 1): boolean {
    if (isSubmissionBlocked()) return false;
    const entries = mergedPromptHistory();
    if (!entries.length) return false;
    if (delta === -1) {
      if (historyIdx < 0) {
        const res = beginPromptRecall(
          syncContent(),
          entries[entries.length - 1],
        );
        if (!res.accepted) {
          return false;
        }
        createdRecallStashThisWalk = res.createdStash;
        historyIdx = entries.length - 1;
        setStashedForRecall(
          res.next.recall_stash
            ? cloneDraftBasePayload(res.next.recall_stash)
            : null,
        );
        applyDraftToDom(res.next);
        persistHistoryStep();
        return true;
      } else if (historyIdx > 0) {
        historyIdx -= 1;
      } else {
        return true;
      }
      applyDraftToDom({ parts: [entries[historyIdx]], images: [] });
      persistHistoryStep();
      return true;
    }
    if (historyIdx < 0) return false;
    if (historyIdx < entries.length - 1) {
      historyIdx += 1;
      applyDraftToDom({ parts: [entries[historyIdx]], images: [] });
      persistHistoryStep();
      return true;
    }
    const restorePayload = finishPromptRecallPastNewest(
      syncContent(),
      createdRecallStashThisWalk,
    );
    historyIdx = -1;
    createdRecallStashThisWalk = false;
    setStashedForRecall(
      restorePayload.recall_stash
        ? cloneDraftBasePayload(restorePayload.recall_stash)
        : null,
    );
    applyDraftToDom(restorePayload);
    persistHistoryStep();
    return true;
  }
  function isElVisuallyEmpty(): boolean {
    if (!el) return true;
    if (el.querySelector(".chip, [data-composer-code-block]")) return false;
    return !hasNonAnchorText();
  }
  function stripStaleCaretAnchors(opts?: { retirePending?: boolean }) {
    const retirePending = opts?.retirePending === true;
    if (!el) {
      pendingRetireCaretAnchors.clear();
      return;
    }
    const sel = getSelection();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const toUpdate: Array<{ node: Text; anchorIdx: number }> = [];
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      if (!caretAnchorNodes.has(node)) continue;
      if (retirePending && pendingRetireCaretAnchors.has(node)) {
        caretAnchorNodes.delete(node);
        continue;
      }
      const anchorIdx = caretAnchorCharIndex(node);
      if (anchorIdx < 0) {
        caretAnchorNodes.delete(node);
        continue;
      }
      const isPureAnchorAfterChip =
        node.data === CARET_ANCHOR_CHAR &&
        node.previousSibling instanceof HTMLElement &&
        node.previousSibling.classList.contains("chip");
      if (!isPureAnchorAfterChip) {
        toUpdate.push({ node, anchorIdx });
      }
    }
    pendingRetireCaretAnchors.clear();
    if (!toUpdate.length) return;
    let anchorNode = sel?.anchorNode ?? null;
    let anchorOffset = sel?.anchorOffset ?? 0;
    let focusNode = sel?.focusNode ?? null;
    let focusOffset = sel?.focusOffset ?? 0;
    let selAdjusted = false;
    for (const { node: tn, anchorIdx } of toUpdate) {
      caretAnchorNodes.delete(tn);
      const before = tn.data;
      const next = before.slice(0, anchorIdx) + before.slice(anchorIdx + 1);
      if (anchorNode === tn) {
        if (anchorOffset > anchorIdx) anchorOffset -= 1;
        selAdjusted = true;
      }
      if (focusNode === tn) {
        if (focusOffset > anchorIdx) focusOffset -= 1;
        selAdjusted = true;
      }
      if (next.length === 0) {
        const parent = tn.parentNode;
        const idx = parent
          ? Array.prototype.indexOf.call(parent.childNodes, tn)
          : -1;
        if (parent && idx >= 0) {
          if (anchorNode === tn) {
            anchorNode = parent;
            anchorOffset = idx;
            selAdjusted = true;
          }
          if (focusNode === tn) {
            focusNode = parent;
            focusOffset = idx;
            selAdjusted = true;
          }
        }
        tn.remove();
      } else {
        tn.data = next;
      }
    }
    if (selAdjusted && sel && anchorNode && focusNode) {
      try {
        sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
        if (sel.rangeCount > 0) {
          range = sel.getRangeAt(0).cloneRange();
        }
      } catch {
        // Ignore selection restoration errors on detached nodes.
      }
    }
  }
  function syncContent(): DraftPayload {
    const stash = stashedForRecall();
    const failed = rejectedFirstPrompt();
    const value: DraftPayload = {
      parts: parts(),
      images: images(),
      recall_stash: stash ? cloneDraftBasePayload(stash) : null,
      failed_prompt: cloneRejectedFirstPrompt(failed),
    };
    update(
      value.parts
        .map((i) =>
          typeof i === "string"
            ? i
            : isPasteBlock(i)
              ? i.text
              : serializeReference(i),
        )
        .join(""),
    );
    setComposerVisuallyEmpty(isElVisuallyEmpty());
    return value;
  }
  function save(expectedGeneration?: number) {
    if (
      !isDraftGenerationActive(expectedGeneration ?? draftGeneration) ||
      !isMountedDraftEditorActive(id, editorToken)
    ) {
      return;
    }
    if (!applyingHistory) {
      historyIdx = -1;
      createdRecallStashThisWalk = false;
    }
    if (!syncingFromStore && !applyingHistory && historyIdx < 0 && el) {
      const presentUids = new Set<string>();
      el.querySelectorAll<HTMLElement>(".chip[data-uid]").forEach((node) => {
        if (node.dataset.uid) presentUids.add(node.dataset.uid);
      });
      const currentStoreRefs = untrack(() => getSessionReferences(id));
      for (const item of currentStoreRefs) {
        if (!presentUids.has(item.uid)) {
          removeReference(id, item.uid);
        }
      }
    }
    const value = syncContent();
    recordDraftEdit(id, value, writeDraftStore, { editorToken });
  }
  function clearMounted() {
    invalidateDraftGeneration();
    setSnapshotPreview(null);
    if (el) el.replaceChildren();
    range = undefined;
    historyIdx = -1;
    createdRecallStashThisWalk = false;
    setStashedForRecall(null);
    resetReverseSearchState();
    clearPasteUndoHistory();
    setSuppressSuggest(false);
    clearSessionReferences(id);
    pastes.clear();
    setImages([]);
    update("");
    setComposerVisuallyEmpty(true);
  }
  function remember() {
    let sel = getSelection();
    if (
      sel?.rangeCount &&
      el.contains(sel.anchorNode) &&
      el.contains(sel.focusNode)
    ) {
      const anchorEl =
        sel.anchorNode instanceof HTMLElement
          ? sel.anchorNode
          : sel.anchorNode?.parentElement;
      if (
        !anchorEl?.closest(
          ".chip, [data-composer-code-block], [data-paste-chip]",
        )
      ) {
        range = sel.getRangeAt(0).cloneRange();
      }
      bumpCaret((n) => n + 1);
    } else if (activeCompletionCtx || suggestions().length) {
      dismissSuggestions();
    }
  }
  function insert(value: DraftPart) {
    surface?.prepare();
    const prevScrollTop = el.scrollTop;
    let n = domNodeForPart(value);
    const hasValidRange =
      !!range &&
      range.startContainer.isConnected &&
      range.endContainer.isConnected &&
      el.contains(range.startContainer) &&
      el.contains(range.endContainer);
    const r = hasValidRange ? range!.cloneRange() : document.createRange();
    if (!hasValidRange) {
      r.selectNodeContents(el);
      r.collapse(false);
    }
    r.deleteContents();
    r.insertNode(n);
    r.setStartAfter(n);
    r.collapse(true);
    range = r.cloneRange();
    save();
    if (el.closest("[hidden]")) p.api().action("composer");
    el.focus({ preventScroll: true });
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    range = r.cloneRange();
    el.scrollTop = prevScrollTop;
  }
  function insertReferenceChipIntoDom(item: ReferenceItem): Range {
    surface?.prepare();
    const prevScrollTop = el.scrollTop;
    const n = chip(item);
    const hasValidRange =
      !!range &&
      range.startContainer.isConnected &&
      range.endContainer.isConnected &&
      el.contains(range.startContainer) &&
      el.contains(range.endContainer);
    const r = hasValidRange ? range!.cloneRange() : document.createRange();
    if (!hasValidRange) {
      r.selectNodeContents(el);
      r.collapse(false);
    }
    if (
      r.collapsed &&
      r.startContainer.nodeType === Node.TEXT_NODE &&
      caretAnchorNodes.has(r.startContainer as Text) &&
      (r.startContainer as Text).data === CARET_ANCHOR_CHAR
    ) {
      const prevAnchor = r.startContainer as Text;
      r.setStartAfter(prevAnchor);
      r.collapse(true);
      caretAnchorNodes.delete(prevAnchor);
      prevAnchor.remove();
    }
    r.deleteContents();
    r.insertNode(n);
    const next = n.nextSibling;
    if (
      next &&
      next.nodeType === Node.TEXT_NODE &&
      (next as Text).data.length > 0
    ) {
      const nextText = next as Text;
      const isPureAnchor =
        caretAnchorNodes.has(nextText) && nextText.data === CARET_ANCHOR_CHAR;
      if (isPureAnchor) {
        caretAnchorNodes.set(nextText, "start");
      }
      r.setStart(nextText, isPureAnchor ? 1 : 0);
      r.collapse(true);
    } else {
      let anchor: Text;
      if (next && next.nodeType === Node.TEXT_NODE) {
        anchor = next as Text;
        anchor.data = CARET_ANCHOR_CHAR;
      } else {
        anchor = document.createTextNode(CARET_ANCHOR_CHAR);
        n.after(anchor);
      }
      caretAnchorNodes.set(anchor, "start");
      r.setStart(anchor, anchor.data.length);
      r.collapse(true);
    }
    range = r.cloneRange();
    el.scrollTop = prevScrollTop;
    return r;
  }
  function reconcileDomWithStoreRefs(
    storeRefs: ReferenceItem[],
    shouldSave: boolean,
  ) {
    if (
      disposed ||
      !isMounted ||
      !el ||
      !el.isConnected ||
      applyingHistory
    )
      return;
    const prevScrollTop = el.scrollTop;
    syncingFromStore = true;
    let changed = false;
    let insertedCaretRange: Range | null = null;
    try {
      const byUid = new Map<string, ReferenceItem>();
      for (const item of storeRefs) {
        byUid.set(item.uid, item);
      }
      const seen = new Set<string>();
      el.querySelectorAll<HTMLElement>(".chip[data-uid]").forEach((node) => {
        const uid = node.dataset.uid;
        if (!uid) return;
        const item = byUid.get(uid);
        if (!item) {
          node.remove();
          changed = true;
        } else {
          const link = node.querySelector<HTMLButtonElement>("[data-chip-link]");
          const prevSig = link?.dataset.sig ?? "";
          updateChipElement(node, item);
          const nextSig = link?.dataset.sig ?? "";
          if (prevSig !== nextSig) changed = true;
          seen.add(uid);
        }
      });
      for (const item of storeRefs) {
        if (!seen.has(item.uid)) {
          insertedCaretRange = insertReferenceChipIntoDom(item);
          changed = true;
        }
      }
      if (changed) {
        stripStaleCaretAnchors();
      }
    } finally {
      syncingFromStore = false;
    }
    if (changed) {
      if (shouldSave) {
        save();
      } else {
        syncContent();
      }
    }
    if (
      shouldSave &&
      insertedCaretRange &&
      !el.closest("[hidden]") &&
      insertedCaretRange.startContainer.isConnected &&
      el.contains(insertedCaretRange.startContainer)
    ) {
      el.focus({ preventScroll: true });
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(insertedCaretRange);
      range = insertedCaretRange.cloneRange();
      el.scrollTop = prevScrollTop;
    }
  }
  createEffect(() => {
    const storeRefs = getSessionReferences(id);
    if (!draftHydrated) return;
    reconcileDomWithStoreRefs(storeRefs, true);
  });
  onMount(() => {
    void import("./composerHighlight")
      .then(({ mountComposerHighlight }) => {
        if (disposed) return;
        surface = mountComposerHighlight(el, composing(), () => range);
      })
      .catch((error) => console.warn("Composer highlighting unavailable", error));
    onCleanup(() => surface?.destroy());
    const restoreMounted = (
      next: DraftPayload,
      opts?: { notice?: string; preserveDom?: boolean },
    ) => {
      if (!isMounted || !el) return;
      setRejectedFirstPrompt(cloneRejectedFirstPrompt(next.failed_prompt));
      setStashedForRecall(
        next.recall_stash ? cloneDraftBasePayload(next.recall_stash) : null,
      );
      if (next.recall_stash) {
        createdRecallStashThisWalk = false;
      }
      if (opts?.notice) {
        info(opts.notice);
      }
      if (!opts?.preserveDom) {
        invalidateDraftGeneration();
        historyIdx = -1;
        createdRecallStashThisWalk = false;
        resetReverseSearchState();
        clearPasteUndoHistory();
        setSuppressSuggest(false);
        applyDraftToDom(next, false);
        syncContent();
      }
    };
    const readMounted = (): DraftPayload | null => {
      if (!isMounted || !el) return null;
      const stash = stashedForRecall();
      const failed = rejectedFirstPrompt();
      return {
        parts: parts(),
        images: images().map((img) => ({ ...img })),
        recall_stash: stash ? cloneDraftBasePayload(stash) : null,
        failed_prompt: cloneRejectedFirstPrompt(failed),
      };
    };
    const current = getPromptDraft(id) ?? { parts: [], images: [] };
    setImages(current.images ?? []);
    setStashedForRecall(
      current.recall_stash ? cloneDraftBasePayload(current.recall_stash) : null,
    );
    setRejectedFirstPrompt(cloneRejectedFirstPrompt(current.failed_prompt));
    const initialDraftRefs = extractDraftRefs(current.parts ?? []);
    syncSessionReferencesFromDraft(id, initialDraftRefs);
    appendDraftPartsToDom(current.parts ?? []);
    syncContent();
    // Reconcile persisted references once after draft restoration without saving during init.
    reconcileDomWithStoreRefs(
      untrack(() => getSessionReferences(id)),
      false,
    );
    const unregister = registerMountedDraftEditor(
      id,
      clearMounted,
      restoreMounted,
      readMounted,
      editorToken,
    );
    draftHydrated = true;
    p.onRegisterDropHandler?.(handleDrop);
    onCleanup(() => {
      disposed = true;
      draftHydrated = false;
      isMounted = false;
      invalidateDraftGeneration();
      p.onRegisterDropHandler?.(null);
      unregister();
    });
    if (p.client.isDraft(id)) {
      requestAnimationFrame(() => {
        if (el && el.isConnected && !document.querySelector(".overlay")) {
          el.focus();
        }
      });
    }
    document.addEventListener("selectionchange", remember);
    const onWindowKey = (e: KeyboardEvent) => {
      if (
        isImeEvent(e) ||
        e.defaultPrevented ||
        e.repeat ||
        e.key !== "Escape" ||
        hasOpenModal()
      )
        return;
      if (
        document.querySelector(
          '.overlay, .toast, .pin, .context-menu, .foot-pop, [data-floating-composer="true"], [data-workbench-layout="full"], [data-reload-status-popover]',
        )
      )
        return;
      if (
        e.target instanceof HTMLElement &&
        e.target.closest(
          '.settings, input, textarea, select, [data-right-sidebar], aside.sidebar, [contenteditable="true"]:not([data-composer]), .diff-comment-form, [data-rewind-confirm], .rewind-popover, [data-reload-status-popover]',
        )
      )
        return;
      if (reverseSearchOpen()) {
        e.preventDefault();
        cancelReverseSearch();
        return;
      }
      if (suggestions().length || isPickerVisible()) {
        e.preventDefault();
        dismissSuggestions({ rememberToken: true });
        return;
      }
      dismissSuggestions({ rememberToken: true });
      const active = document.activeElement;
      if (
        document.querySelector("[data-overview-popover]") &&
        active instanceof Element &&
        active.closest("[data-overview-popover], [data-overview-trigger]")
      ) {
        return;
      }
      if (
        (el?.closest(".chat") ?? document).querySelector(
          "[data-interview-expanded]",
        )
      ) {
        return;
      }
      if (cancellableTurn()) {
        e.preventDefault();
        void cancelActiveTurn();
      }
    };
    window.addEventListener("keydown", onWindowKey);
    const disposeCommands = registerCommandHandlers({
      attachImage: () => {
        if (attachmentsLocked()) return;
        file?.click();
      },
    });
    onCleanup(() => {
      disposeCommands();
      document.removeEventListener("selectionchange", remember);
      window.removeEventListener("keydown", onWindowKey);
    });
  });
  async function attach(
    files: FileList | File[] | null,
    opts?: { strictImages?: boolean; suppressNotice?: boolean },
  ): Promise<string[]> {
    const list = Array.from(files || []);
    const candidates = list.filter(
      (f) => opts?.strictImages || isImageCandidateFile(f),
    );
    if (!candidates.length) return [];
    const gen = draftGeneration;
    if (!isDraftGenerationActive(gen)) return [];
    let added = false;
    const errors: string[] = [];
    let remaining = candidates.length;
    setPendingImageCount((n) => n + remaining);
    try {
      for (const f of candidates) {
        if (!isDraftGenerationActive(gen)) return [];
        let img: DraftImage;
        try {
          img = await prepareImageAttachment(f);
        } catch (err) {
          if (!isDraftGenerationActive(gen)) return [];
          const msg = formatError(err);
          if (msg && !errors.includes(msg)) errors.push(msg);
          continue;
        } finally {
          remaining -= 1;
          if (isDraftGenerationActive(gen)) {
            setPendingImageCount((n) => Math.max(0, n - 1));
          }
        }
        if (!isDraftGenerationActive(gen)) return [];
        if (!img.data_base64) continue;
        setImages((prev) => {
          if (
            prev.some(
              (x) =>
                x.media_type === img.media_type &&
                x.data_base64 === img.data_base64,
            )
          ) {
            return prev;
          }
          added = true;
          return [...prev, img];
        });
      }
      if (!isDraftGenerationActive(gen)) return [];
      if (added) {
        clearPasteUndoHistory();
        save(gen);
      }
      if (errors.length && !opts?.suppressNotice) {
        info(errors.join(" "), "error");
      }
      return errors;
    } finally {
      if (remaining > 0 && isDraftGenerationActive(gen)) {
        setPendingImageCount((n) => Math.max(0, n - remaining));
      }
    }
  }
  function insertPastedText(raw: string) {
    if (!raw) return;
    surface?.prepare();
    if (shouldFoldPaste(raw)) {
      const before = snapshotDraftPayload();
      const beforeSelection = captureComposerSelection();
      insert({
        kind: "paste",
        uid: crypto.randomUUID(),
        text: raw,
        lines: countLines(raw),
      });
      pushPasteUndo(before, beforeSelection);
      return;
    }
    const segments = splitMarkdownCodeBlocks(raw);
    if (segments.some((s) => s.kind === "code")) {
      const before = snapshotDraftPayload();
      const beforeSelection = captureComposerSelection();
      const prevScrollTop = el.scrollTop;
      const hasValidRange =
        !!range &&
        range.startContainer.isConnected &&
        range.endContainer.isConnected &&
        el.contains(range.startContainer) &&
        el.contains(range.endContainer);
      const r = hasValidRange ? range!.cloneRange() : document.createRange();
      if (!hasValidRange) {
        r.selectNodeContents(el);
        r.collapse(false);
      }
      r.deleteContents();
      let lastNode: Node | null = null;
      for (const seg of segments) {
        const node =
          seg.kind === "code"
            ? codeBlockNode(seg.lang, seg.code)
            : document.createTextNode(seg.text);
        if (!lastNode) {
          r.insertNode(node);
        } else if (lastNode instanceof Element || lastNode instanceof CharacterData) {
          lastNode.after(node);
        } else {
          r.insertNode(node);
        }
        lastNode = node;
      }
      if (lastNode) {
        const nextRange = document.createRange();
        if (lastNode.nodeType === Node.TEXT_NODE) {
          nextRange.setStart(lastNode, (lastNode as Text).data.length);
        } else {
          nextRange.setStartAfter(lastNode);
        }
        nextRange.collapse(true);
        range = nextRange.cloneRange();
        el.focus({ preventScroll: true });
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(nextRange);
      }
      el.scrollTop = prevScrollTop;
      save();
      pushPasteUndo(before, beforeSelection);
      return;
    }
    updateCaretAnchorSide();
    const ok = document.execCommand("insertText", false, raw);
    if (!ok) insert(raw);
  }
  function placeCaretAtPoint(clientX: number, clientY: number) {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    };
    let dropRange: Range | null = null;
    if (doc.caretRangeFromPoint) {
      dropRange = doc.caretRangeFromPoint(clientX, clientY);
    } else if (doc.caretPositionFromPoint) {
      const pos = doc.caretPositionFromPoint(clientX, clientY);
      if (pos) {
        dropRange = document.createRange();
        dropRange.setStart(pos.offsetNode, pos.offset);
        dropRange.collapse(true);
      }
    }
    if (dropRange && el.contains(dropRange.startContainer)) {
      const node = dropRange.startContainer;
      const widget = (node instanceof Element ? node : node.parentElement)
        ?.closest(".chip, [data-composer-code-block]");
      if (widget) {
        const after = document.createRange();
        after.setStartAfter(widget);
        after.collapse(true);
        range = after;
      } else {
        dropRange.collapse(true);
        range = dropRange;
      }
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      return true;
    }
    return false;
  }
  type ParsedFileUriList =
    | { kind: "empty"; paths: string[] }
    | { kind: "non_file"; paths: string[] }
    | { kind: "invalid"; paths: string[] }
    | { kind: "ok"; paths: string[] };

  function parseFileUriList(raw: string | null | undefined): ParsedFileUriList {
    const uriList = raw?.trim();
    if (!uriList) return { kind: "empty", paths: [] };
    const entries: string[] = [];
    let hasFileScheme = false;
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (/^file:/i.test(line)) hasFileScheme = true;
      entries.push(line);
    }
    if (!entries.length) return { kind: "empty", paths: [] };
    if (!hasFileScheme) return { kind: "non_file", paths: [] };
    const paths: string[] = [];
    for (const line of entries) {
      if (!/^file:/i.test(line)) return { kind: "invalid", paths: [] };
      const decoded = fileUriPath(line);
      if (!decoded) return { kind: "invalid", paths: [] };
      paths.push(decoded);
    }
    return { kind: "ok", paths };
  }
  function pathBasename(p: string): string {
    const trimmed = p.replace(/\/+$/, "");
    const idx = trimmed.lastIndexOf("/");
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  }
  function matchDroppedUriPaths(
    files: File[],
    uriPaths: string[],
  ): Array<string | undefined> {
    if (!files.length || uriPaths.length !== files.length) {
      return files.map(() => undefined);
    }
    const uriBasenames = uriPaths.map(pathBasename);
    const fileNameCounts = new Map<string, number>();
    const uriNameCounts = new Map<string, number>();
    for (let i = 0; i < files.length; i += 1) {
      const fileName = files[i].name;
      const uriName = uriBasenames[i];
      if (!fileName || !uriName || fileName !== uriName) {
        return files.map(() => undefined);
      }
      fileNameCounts.set(fileName, (fileNameCounts.get(fileName) ?? 0) + 1);
      uriNameCounts.set(uriName, (uriNameCounts.get(uriName) ?? 0) + 1);
    }
    return files.map((file, i) => {
      const name = file.name;
      if (fileNameCounts.get(name) !== 1 || uriNameCounts.get(name) !== 1) {
        return undefined;
      }
      return uriPaths[i];
    });
  }
  function isLocalSession(): boolean {
    const hostId = projectMeta().hostId;
    return !hostId || hostId === "local";
  }
  function formatLocalProjectRef(
    localPath: string,
    source: "drop" | "paste",
  ): string | null {
    if (!isLocalSession()) return null;
    const trimmed = localPath.trim();
    if (!trimmed) return null;
    const pm = projectMeta();
    const rootPrefix = pm.path ? pm.path.replace(/\/+$/, "") + "/" : "";
    if (rootPrefix && trimmed.startsWith(rootPrefix)) {
      return trimmed.slice(rootPrefix.length);
    }
    if (source === "paste") {
      return null;
    }
    return trimmed;
  }
  function resolveDroppedProjectRef(
    f: File,
    source: "drop" | "paste",
    uriPath?: string,
  ): string | null {
    const nativePath =
      (f as File & { path?: string }).path?.trim() || uriPath?.trim();
    if (!nativePath) return null;
    return formatLocalProjectRef(nativePath, source);
  }
  function insertFileRefToken(refPath: string) {
    const tok = "@" + refPath;
    if (content().split(/\s+/).includes(tok)) return;
    const hasValidRange =
      !!range &&
      range.startContainer.isConnected &&
      range.endContainer.isConnected &&
      el.contains(range.startContainer) &&
      el.contains(range.endContainer);
    let beforeText: string;
    let afterText: string;
    let precedingBr = false;
    if (hasValidRange) {
      const beforeRange = document.createRange();
      beforeRange.selectNodeContents(el);
      beforeRange.setEnd(range!.startContainer, range!.startOffset);
      beforeText = beforeRange.toString();
      precedingBr =
        range!.startContainer.nodeType === Node.ELEMENT_NODE &&
        range!.startOffset > 0 &&
        range!.startContainer.childNodes[range!.startOffset - 1]?.nodeName ===
          "BR";

      const afterRange = document.createRange();
      afterRange.selectNodeContents(el);
      afterRange.setStart(range!.endContainer, range!.endOffset);
      afterText = afterRange.toString();
    } else {
      beforeText = content();
      afterText = "";
    }
    const needsLead =
      !precedingBr && beforeText.length > 0 && !/\s$/.test(beforeText)
        ? " "
        : "";
    const needsTrail =
      afterText.length === 0 || !/^\s/.test(afterText) ? " " : "";
    insert(needsLead + tok + needsTrail);
  }
  async function processIncomingFiles(
    files: File[],
    source: "drop" | "paste" | "picker",
    uriPaths?: string[],
  ) {
    const gen = draftGeneration;
    if (!isDraftGenerationActive(gen)) return;
    if (attachmentsLocked()) return;
    if (!files.length) return;
    setPendingFileImportCount((n) => n + 1);
    try {
      const imageFiles = files.filter((f) => isImageCandidateFile(f));
      const imageErrors = imageFiles.length
        ? await attach(imageFiles, { suppressNotice: true })
        : [];
      if (!isDraftGenerationActive(gen)) return;

      const otherFiles = files.filter((file) => !imageFiles.includes(file));
      const fileErrors: string[] = [];
      if (otherFiles.length > 0) {
        const res = addPendingFileAttachments(id, otherFiles);
        fileErrors.push(...res.errors);
      }
      if (!isDraftGenerationActive(gen)) return;
      const notices = [...imageErrors, ...fileErrors];
      if (notices.length) {
        info(notices.join(" "));
      }
      void source;
      void uriPaths;
    } finally {
      if (gen === draftGeneration && !disposed) {
        setPendingFileImportCount((n) => Math.max(0, n - 1));
      }
    }
  }
  async function handleDrop(e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    setDropping(false);
    if (!isDraftGenerationActive(draftGeneration)) return;
    const dt = e.dataTransfer;
    if (!dt) return;
    if (draggedChip && el.contains(draggedChip)) {
      const widget = draggedChip;
      draggedChip = null;
      if (!(e.target instanceof Element) || !el.contains(e.target)) return;
      const target = e.target.closest(".chip");
      if (target === widget) return;
      const before = snapshotDraftPayload();
      const beforeSelection = captureComposerSelection();
      if (target) {
        const rect = target.getBoundingClientRect();
        range = document.createRange();
        if (e.clientX < rect.left + rect.width / 2) range.setStartBefore(target);
        else range.setStartAfter(target);
        range.collapse(true);
      } else if (!placeCaretAtPoint(e.clientX, e.clientY) || !range) {
        return;
      }
      surface?.prepare();
      range.insertNode(widget);
      range.setStartAfter(widget);
      range.collapse(true);
      placeComposerSelection(range.startContainer, range.startOffset, false);
      save();
      pushPasteUndo(before, beforeSelection);
      return;
    }
    placeCaretAtPoint(e.clientX, e.clientY);
    const files = Array.from(dt.files || []);
    if (files.length && attachmentsLocked()) return;
    const parsedUris = parseFileUriList(dt.getData("text/uri-list"));
    if (!files.length) {
      if (parsedUris.kind === "invalid") {
        info("Unsupported dropped file URI.");
        return;
      }
      if (parsedUris.kind === "ok") {
        if (!isLocalSession()) {
          info("Cannot attach local file path to a remote session.");
          return;
        }
        for (const decoded of parsedUris.paths) {
          const refPath = formatLocalProjectRef(decoded, "drop");
          if (refPath) insertFileRefToken(refPath);
        }
        return;
      }
      const plain = dt.getData("text/plain");
      if (plain) insertPastedText(plain);
      return;
    }
    const uriPaths = parsedUris.kind === "ok" ? parsedUris.paths : [];
    await processIncomingFiles(files, "drop", uriPaths);
  }
  createEffect(() => {
    const activeIds = p.view.queued_inputs.map((q) => q.id);
    const protectedIds = getRecallProtectedQueueIds(id);
    pruneQueuedItemPayloads(id, activeIds, writeDraftStore, protectedIds);
  });
  async function restoreQueuedPrompt(
    restored: DraftBasePayload,
    notice?: string,
  ): Promise<{ persisted: boolean; writeSeq: number }> {
    if (isMounted) {
      save();
    }
    restoreRecoveredPrompt(id, restored, writeDraftStore, notice);
    const writeSeq = getLatestDraftWriteSeq("prompt_drafts", id);
    if (isMounted) {
      el.focus();
    }
    const persisted = await awaitDraftPersistence(id, writeSeq);
    if (persisted) {
      await clearRecallRecoveryPayload(id, writeDraftStore).catch(() => {});
    }
    return { persisted, writeSeq };
  }

  const queueBusy = () => recallingQueue() || sending() || cancelling();
  const unifiedQueuedText = () =>
    p.view.queued_inputs.map((item) => item.preview).join("\n");
  const totalQueuedImages = () =>
    p.view.queued_inputs.reduce(
      (sum, item) => sum + (item.image_count ?? 0),
      0,
    );

  async function submitPrompt(
    draft: string,
    text: string,
    images: DraftImage[],
    submittedBasePayload: DraftBasePayload,
  ) {
    const ack = await call({
      type: "send_prompt",
      session_key: id,
      client_draft_id: draft,
      text,
      images,
    });
    if (
      ack.client_draft_id !== draft ||
      !["accepted", "queued"].includes(ack.disposition)
    ) {
      throw Error("Unconfirmed prompt. Check the session before retrying.");
    }
    if (ack.disposition === "queued" && ack.queue_item_id) {
      saveQueuedItemPayload(
        id,
        ack.queue_item_id,
        submittedBasePayload,
        writeDraftStore,
      );
    }
    return ack;
  }

  async function withdrawQueuedPrompt(mode: "edit" | "cancel") {
    if (queueBusy()) return;
    if (mode === "edit" && isSubmissionBlocked()) return;
    const items = p.view.queued_inputs.map((item) => ({
      id: item.id,
      preview: item.preview,
      image_count: item.image_count,
      queue_revision: item.queue_revision,
    }));
    const newest = items.at(-1);
    if (!newest) return;
    if (typeof newest.queue_revision !== "number") {
      info("Queue revision unavailable. Refresh the session.");
      return;
    }
    if (
      mode === "edit" &&
      stashedForRecall() &&
      isBaseDraftPayloadNonEmpty(syncContent())
    ) {
      info("Send or restore your stashed draft first.");
      return;
    }
    const releaseRecallLock = acquireSessionQueueRecall(id);
    if (!releaseRecallLock) return;
    let expectedRevision = newest.queue_revision;
    const priorRecoveryPayload =
      mode === "edit" ? getRecallRecoveryPayload(id) : null;
    const withdrawnPayloads: DraftBasePayload[] = [];
    const participatingIds = mode === "edit" ? items.map((item) => item.id) : [];
    const unpersistedWithdrawnIds = new Set<string>();
    const ambiguousQueueIds = new Set<string>();
    const withdrawalTxIds = new Map<string, string>();
    const remainingProtectedIds = new Set<string>(participatingIds);
    const protectionToken =
      participatingIds.length > 0
        ? protectRecallQueueItems(id, participatingIds)
        : undefined;
    let lastRecoveryWriteOpId: number | undefined;
    let lastDraftWriteSeq: number | undefined;
    let lastDraftPersisted = false;
    const releasePersistedWithdrawnIds = () => {
      if (unpersistedWithdrawnIds.size === 0) return;
      const released = Array.from(unpersistedWithdrawnIds);
      for (const wid of released) {
        clearQueueWithdrawal(
          id,
          wid,
          writeDraftStore,
          withdrawalTxIds.get(wid),
        );
        removeQueuedItemPayload(id, wid, writeDraftStore);
        remainingProtectedIds.delete(wid);
      }
      unpersistedWithdrawnIds.clear();
      if (protectionToken) {
        unprotectRecallQueueItems(id, released, protectionToken);
      }
    };
    info("");
    try {
      for (let idx = items.length - 1; idx >= 0; idx -= 1) {
        const target = items[idx];
        const rawCached =
          mode === "edit" ? getQueuedItemPayload(id, target.id) : null;
        const cached = rawCached ? cloneDraftBasePayload(rawCached) : null;
        if (mode === "edit") {
          const txId = await prepareQueueWithdrawal(
            id,
            target.id,
            items,
            writeDraftStore,
          );
          withdrawalTxIds.set(target.id, txId);
        }
        let removed:
          | { id: string; content: string; images: DraftImage[] }
          | null
          | undefined;
        try {
          const res = await call({
            type: "dequeue_newest_prompt",
            session_key: id,
            expected_item_id: target.id,
            expected_queue_revision: expectedRevision,
          });
          removed = res.dequeued_item;
        } catch (err) {
          if (mode === "edit") {
            const stillInQueue = p.view.queued_inputs.some(
              (item) => item.id === target.id,
            );
            if (!stillInQueue || isAmbiguousDequeueError(err)) {
              ambiguousQueueIds.add(target.id);
            } else {
              clearQueueWithdrawal(
                id,
                target.id,
                writeDraftStore,
                withdrawalTxIds.get(target.id),
              );
            }
          }
          throw err;
        }
        if (removed?.id !== target.id) {
          if (mode === "edit") {
            ambiguousQueueIds.add(target.id);
          }
          throw Error("Withdrawal unconfirmed. Check the queue.");
        }
        expectedRevision += 1;
        if (mode === "edit") {
          const payload: DraftBasePayload = cached
            ? cloneDraftBasePayload(cached)
            : {
                parts: [removed.content],
                images: removed.images.map((img) => ({ ...img })),
              };
          withdrawnPayloads.unshift(payload);
          unpersistedWithdrawnIds.add(target.id);
          const recoveryPayload = priorRecoveryPayload
            ? combineDraftPayloads([priorRecoveryPayload, ...withdrawnPayloads])
            : combineDraftPayloads(withdrawnPayloads);
          const recoveryPromise = saveRecallRecoveryPayload(
            id,
            recoveryPayload,
            writeDraftStore,
          );
          const recOpId = getLatestDraftWriteOpId(
            "prompt_drafts",
            RECALL_RECOVERY_STORE_PREFIX + id,
          );
          if (recOpId > 0) lastRecoveryWriteOpId = recOpId;
          const recoveryPersisted = await recoveryPromise.then(
            () => true,
            () => false,
          );
          if (recoveryPersisted) {
            releasePersistedWithdrawnIds();
          }
        } else {
          removeQueuedItemPayload(id, target.id, writeDraftStore);
        }
      }
      if (mode === "edit" && withdrawnPayloads.length > 0) {
        const { persisted: draftPersisted, writeSeq } =
          await restoreQueuedPrompt(combineDraftPayloads(withdrawnPayloads));
        if (writeSeq > 0) lastDraftWriteSeq = writeSeq;
        lastDraftPersisted = draftPersisted;
        if (draftPersisted) {
          releasePersistedWithdrawnIds();
        }
      }
    } catch (err) {
      if (mode === "edit" && withdrawnPayloads.length > 0) {
        const { persisted: draftPersisted, writeSeq } =
          await restoreQueuedPrompt(
            combineDraftPayloads(withdrawnPayloads),
            "Could not withdraw all queued prompts. " + formatError(err),
          );
        if (writeSeq > 0) lastDraftWriteSeq = writeSeq;
        lastDraftPersisted = draftPersisted;
        if (draftPersisted) {
          releasePersistedWithdrawnIds();
        }
      } else if (isMounted) {
        info(
          (mode === "cancel"
            ? "Could not cancel queued prompt. "
            : "Could not withdraw queued prompt. ") + formatError(err),
          "error",
        );
      }
    } finally {
      if (protectionToken) {
        const toRelease: string[] = [];
        for (const pid of remainingProtectedIds) {
          if (
            !unpersistedWithdrawnIds.has(pid) &&
            !ambiguousQueueIds.has(pid)
          ) {
            toRelease.push(pid);
          }
        }
        if (toRelease.length > 0) {
          unprotectRecallQueueItems(id, toRelease, protectionToken);
        }
        if (ambiguousQueueIds.size > 0) {
          const ambToken = protectRecallQueueItems(id, ambiguousQueueIds);
          const ambWithdrawals: Record<string, string> = {};
          for (const qid of ambiguousQueueIds) {
            const txId = withdrawalTxIds.get(qid);
            if (txId) ambWithdrawals[qid] = txId;
          }
          markRecallProtectionAmbiguous(id, ambToken, {
            queueRevision: expectedRevision,
            withdrawalTransactions: ambWithdrawals,
            writeStore: writeDraftStore,
          });
          unprotectRecallQueueItems(id, ambiguousQueueIds, protectionToken);
        }
        const needsRecoveryCleanup =
          lastRecoveryWriteOpId !== undefined &&
          lastDraftWriteSeq !== undefined &&
          !lastDraftPersisted;
        if (unpersistedWithdrawnIds.size > 0 || needsRecoveryCleanup) {
          const pendingWithdrawals: Record<string, string> = {};
          for (const wid of unpersistedWithdrawnIds) {
            const txId = withdrawalTxIds.get(wid);
            if (txId) pendingWithdrawals[wid] = txId;
          }
          registerPendingRecallCleanup(
            id,
            Array.from(unpersistedWithdrawnIds),
            {
              ownerToken:
                unpersistedWithdrawnIds.size > 0 ? protectionToken : undefined,
              minDraftWriteSeq: lastDraftWriteSeq,
              recoveryWriteOpId: lastRecoveryWriteOpId,
              withdrawalTransactions: pendingWithdrawals,
              writeStore: writeDraftStore,
            },
          );
        }
      }
      releaseRecallLock();
    }
  }

  async function submitQueuedNow(target: SendTarget) {
    if (isInterruptBlocked()) return;
    if (p.view.queued_inputs.length === 0) return;
    const current = cancellableTurn();
    if (
      !current ||
      current.generation !== target.generation ||
      current.prompt_id !== target.prompt_id
    ) {
      info("The running turn changed. Check the session before submitting.");
      return;
    }
    setCancelling(true);
    info("");
    try {
      await cancelTarget({
        generation: target.generation,
        prompt_id: target.prompt_id,
      });
    } catch (err) {
      if (isMounted) {
        info("Could not submit queued prompt. " + formatError(err), "error");
      }
    } finally {
      if (isMounted) setCancelling(false);
    }
  }
  function restoreStashedRecallDraft() {
    if (isSubmissionBlocked()) return;
    const next = swapStashedRecallDraft(syncContent());
    if (!next) return;
    historyIdx = -1;
    createdRecallStashThisWalk = false;
    setStashedForRecall(
      next.recall_stash ? cloneDraftBasePayload(next.recall_stash) : null,
    );
    applyDraftToDom(next, false);
    save();
    el.focus();
  }
  type CodeFenceMatch = {
    node: Text;
    fenceStart: number;
    fenceEnd: number;
    lang: string;
  };
  function matchCodeFenceBeforeCaret(): CodeFenceMatch | null {
    if (!el) return null;
    const sel = getSelection();
    const r =
      sel?.rangeCount && el.contains(sel.anchorNode)
        ? sel.getRangeAt(0)
        : null;
    if (!r || !r.collapsed) return null;
    let node: Text | null = null;
    let offset = 0;
    if (r.startContainer.nodeType === Node.TEXT_NODE) {
      node = r.startContainer as Text;
      offset = r.startOffset;
    } else if (r.startContainer instanceof HTMLElement && r.startOffset > 0) {
      const prev = r.startContainer.childNodes[r.startOffset - 1];
      if (prev?.nodeType === Node.TEXT_NODE) {
        node = prev as Text;
        offset = node.data.length;
      }
    }
    if (!node) return null;
    if (
      node.parentElement?.closest(
        "[data-composer-code-block], [data-paste-chip], .chip",
      )
    ) {
      return null;
    }
    const before = node.data.slice(0, offset);
    const match = before.match(CODE_FENCE_TRIGGER_RE);
    if (!match) return null;
    const prefix = match[1];
    const lang = match[2] || "";
    const fenceStart = offset - (3 + lang.length);
    if (prefix === "" && fenceStart === 0) {
      const prevSib = node.previousSibling;
      if (
        prevSib?.nodeType === Node.TEXT_NODE &&
        /\S$/.test(prevSib.textContent || "")
      ) {
        return null;
      }
    }
    return { node, fenceStart, fenceEnd: offset, lang };
  }
  function triggerCodeBlockFromFence(): boolean {
    const m = matchCodeFenceBeforeCaret();
    if (!m) return false;
    const { node, fenceStart, fenceEnd, lang } = m;
    const afterText = node.data.slice(fenceEnd);
    node.deleteData(fenceStart, node.data.length - fenceStart);

    const blockEl = codeBlockNode(lang, "");
    const parent = node.parentNode;

    if (parent === el) {
      if (node.data.length > 0) {
        node.after(blockEl);
      } else {
        node.replaceWith(blockEl);
      }
      if (afterText) {
        blockEl.after(document.createTextNode(afterText));
      }
    } else if (
      parent instanceof HTMLElement &&
      parent.parentNode === el &&
      (parent.nodeName === "DIV" || parent.nodeName === "P")
    ) {
      const trailingNodes: Node[] = [];
      let sib = node.nextSibling;
      while (sib) {
        const next = sib.nextSibling;
        trailingNodes.push(sib);
        sib = next;
      }
      if (node.data.length === 0) node.remove();

      let suffixEl: HTMLElement | null = null;
      const isSingleTrailingBr =
        !afterText &&
        trailingNodes.length === 1 &&
        trailingNodes[0].nodeName === "BR";
      if (isSingleTrailingBr) {
        trailingNodes[0].parentNode?.removeChild(trailingNodes[0]);
      } else if (afterText || trailingNodes.length > 0) {
        suffixEl = document.createElement(parent.nodeName.toLowerCase());
        if (afterText) suffixEl.append(document.createTextNode(afterText));
        for (const trailing of trailingNodes) {
          suffixEl.append(trailing);
        }
      }

      const parentEmpty =
        (parent.textContent || "").length === 0 &&
        !parent.querySelector(".chip, [data-composer-code-block]");
      if (parentEmpty) {
        parent.replaceWith(blockEl);
      } else {
        parent.after(blockEl);
      }
      if (suffixEl) {
        blockEl.after(suffixEl);
      }
    } else {
      const r = document.createRange();
      r.setStart(node, node.data.length);
      r.collapse(true);
      r.insertNode(blockEl);
      if (afterText) {
        blockEl.after(document.createTextNode(afterText));
      }
    }

    dismissSuggestions();
    save();
    const ta = blockEl.querySelector<HTMLTextAreaElement>(
      "[data-composer-code-input]",
    );
    ta?.focus();
    return true;
  }
  type CaretToken = {
    node: Text;
    start: number;
    end: number;
    token: string;
  };
  function findCaretTextToken(liveOnly = false): CaretToken | null {
    if (!el) return null;
    const sel = getSelection();
    let r: Range | null = null;
    if (sel && sel.rangeCount > 0) {
      if (!el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) {
        return null;
      }
      r = sel.getRangeAt(0);
    } else if (
      !liveOnly &&
      range &&
      range.startContainer.isConnected &&
      el.contains(range.startContainer) &&
      el.contains(range.endContainer)
    ) {
      r = range;
    }
    if (!r || !r.collapsed) return null;
    if (!r.startContainer.isConnected || !el.contains(r.startContainer)) {
      return null;
    }
    const containerEl =
      r.startContainer instanceof Element
        ? r.startContainer
        : r.startContainer.parentElement;
    if (
      containerEl?.closest(
        ".chip, [data-composer-code-block], [data-paste-chip]",
      )
    ) {
      return null;
    }
    let node: Text | null = null;
    let offset = 0;
    if (r.startContainer.nodeType === Node.TEXT_NODE) {
      node = r.startContainer as Text;
      offset = r.startOffset;
    } else if (r.startContainer instanceof HTMLElement) {
      if (r.startOffset > 0) {
        const prev = r.startContainer.childNodes[r.startOffset - 1];
        if (prev?.nodeType === Node.TEXT_NODE) {
          node = prev as Text;
          offset = node.data.length;
        }
      } else if (
        r.startContainer === el &&
        el.childNodes.length === 1 &&
        el.childNodes[0]?.nodeType === Node.TEXT_NODE
      ) {
        node = el.childNodes[0] as Text;
        offset = 0;
      }
    }
    if (!node) return null;
    if (
      node.parentElement?.closest(
        ".chip, [data-composer-code-block], [data-paste-chip]",
      )
    ) {
      return null;
    }
    if (surface) {
      [node, offset] = surface.sourcePoint(node, offset);
    }
    const data = node.data;
    let start = offset;
    while (start > 0 && !/\s/.test(data[start - 1])) start -= 1;
    let end = offset;
    while (end < data.length && !/\s/.test(data[end])) end += 1;
    return { node, start, end, token: data.slice(start, end) };
  }
  function computeSuggestionLayout(): {
    placement: "top" | "bottom";
    maxHeight: number;
  } {
    const rect = composeEl?.getBoundingClientRect();
    if (!rect) return { placement: "top", maxHeight: 230 };
    let topBound = 8;
    const chatTop = composeEl
      ?.closest<HTMLElement>(".chat")
      ?.getBoundingClientRect().top;
    if (typeof chatTop === "number" && chatTop > 0) {
      topBound = Math.max(topBound, chatTop + 8);
    }
    for (const sel of [".topbar-left", ".workbench-bar"]) {
      const bar = document.querySelector<HTMLElement>(sel);
      if (!bar) continue;
      const br = bar.getBoundingClientRect();
      if (br.height > 0 && br.bottom > 0 && br.bottom <= rect.top) {
        topBound = Math.max(topBound, br.bottom + 2);
      }
    }
    const spaceAbove = Math.max(0, rect.top - topBound - 4);
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 12);
    const placement: "top" | "bottom" =
      spaceAbove >= 160 || spaceAbove >= spaceBelow ? "top" : "bottom";
    const chosenSpace = placement === "top" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(72, Math.min(230, Math.floor(chosenSpace)));
    return { placement, maxHeight };
  }
  function updateSuggestionsPlacement() {
    const layout = computeSuggestionLayout();
    setSugPlacement(layout.placement);
    setSugMaxHeight(layout.maxHeight);
  }
  function updateSuggestions(
    next: SuggestionItem[],
    opts?: { preserveSelection?: boolean },
  ) {
    const prev = untrack(suggestions);
    const prevIdx = untrack(sugIdx);
    const moved = untrack(sugMoved);
    const same =
      prev.length === next.length &&
      prev.every(
        (v, i) =>
          v.id === next[i].id &&
          v.value === next[i].value &&
          v.description === next[i].description &&
          v.badge === next[i].badge &&
          (v.aliases?.join(",") ?? "") === (next[i].aliases?.join(",") ?? ""),
      );
    if (!same) {
      sugHover.reset();
      suggest(next);
      if (next.length === 0) {
        setSugIdx(0);
        setSugMoved(false);
      } else if (opts?.preserveSelection && moved) {
        const prevSelected = prev[prevIdx];
        const nextIdx = prevSelected
          ? next.findIndex((item) => item.id === prevSelected.id)
          : -1;
        if (nextIdx >= 0) {
          setSugIdx(nextIdx);
          setSugMoved(true);
        } else {
          setSugIdx(0);
          setSugMoved(false);
        }
      } else {
        setSugIdx(0);
        setSugMoved(false);
      }
    }
    if (next.length > 0) {
      updateSuggestionsPlacement();
    }
  }
  const isPickerVisible = () =>
    suggestions().length > 0 || (atFileMode() && fileSearchAvailable());
  const isAtFilePickerOpen = () => atFileMode() && isPickerVisible();
  const fileSearchAvailable = () => {
    const sessionKey = p.view.session_key;
    if (!p.client.isDraft(sessionKey)) return true;
    const pm = projectMeta();
    return Boolean(pm.path);
  };
  let secretNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  function dismissSecretNotice() {
    if (secretNoticeTimer !== undefined) {
      clearTimeout(secretNoticeTimer);
      secretNoticeTimer = undefined;
    }
    setSecretNotice(null);
  }
  function findTokenRangeInComposer(
    token: string,
    preferredNode?: Text | null,
    preferredStart?: number,
  ): { node: Text; start: number } | null {
    if (!el || !token) return null;
    if (
      preferredNode &&
      preferredNode.isConnected &&
      el.contains(preferredNode) &&
      typeof preferredStart === "number" &&
      preferredStart >= 0 &&
      preferredNode.data.slice(preferredStart, preferredStart + token.length) ===
        token
    ) {
      return { node: preferredNode, start: preferredStart };
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let cur = walker.nextNode() as Text | null;
    while (cur) {
      if (
        !cur.parentElement?.closest(
          ".chip, [data-composer-code-block], [data-paste-chip]",
        )
      ) {
        let idx = cur.data.indexOf(token);
        while (idx !== -1) {
          const beforeOk = idx === 0 || /\s/.test(cur.data[idx - 1]);
          const afterIdx = idx + token.length;
          const afterOk =
            afterIdx === cur.data.length || /\s/.test(cur.data[afterIdx]);
          if (beforeOk && afterOk) {
            return { node: cur, start: idx };
          }
          idx = cur.data.indexOf(token, idx + 1);
        }
      }
      cur = walker.nextNode() as Text | null;
    }
    return null;
  }
  function computeSecretNoticePosition(
    token: string,
    preferredNode?: Text | null,
    preferredStart?: number,
  ): { node: Text | null; start: number; left: number; bottom: number } {
    let left = 12;
    let bottom = (composeEl?.getBoundingClientRect().height ?? 48) + 6;
    const found = findTokenRangeInComposer(token, preferredNode, preferredStart);
    if (composeEl && found) {
      try {
        const refRange = document.createRange();
        refRange.setStart(found.node, found.start);
        refRange.setEnd(
          found.node,
          Math.min(found.node.length, found.start + token.length),
        );
        const refRect = refRange.getBoundingClientRect();
        const composeRect = composeEl.getBoundingClientRect();
        const editorRect = el?.getBoundingClientRect() ?? composeRect;
        if (refRect.width > 0 || refRect.height > 0) {
          const clampedTop = Math.max(
            editorRect.top,
            Math.min(refRect.top, editorRect.bottom),
          );
          left = Math.max(
            8,
            Math.min(
              refRect.left - composeRect.left,
              Math.max(8, composeRect.width - 180),
            ),
          );
          bottom = Math.max(0, composeRect.bottom - clampedTop + 6);
        }
      } catch {
        // Fallback to default composer-anchored coordinates.
      }
    }
    return {
      node: found?.node ?? preferredNode ?? null,
      start: found?.start ?? preferredStart ?? 0,
      left,
      bottom,
    };
  }
  function showSecretNoticeForToken(token: string, node: Text, start: number) {
    dismissSecretNotice();
    const pos = computeSecretNoticePosition(token, node, start);
    setSecretNotice({ token, ...pos });
    secretNoticeTimer = setTimeout(() => {
      secretNoticeTimer = undefined;
      setSecretNotice(null);
    }, 4000);
  }
  function updateSecretNoticePosition() {
    const active = untrack(secretNotice);
    if (!active) return;
    const pos = computeSecretNoticePosition(
      active.token,
      active.node,
      active.start,
    );
    if (
      Math.abs(pos.left - active.left) > 0.5 ||
      Math.abs(pos.bottom - active.bottom) > 0.5 ||
      pos.node !== active.node ||
      pos.start !== active.start
    ) {
      setSecretNotice({ token: active.token, ...pos });
    }
  }
  createEffect(() => {
    const currentText = content();
    const active = secretNotice();
    if (!active) return;
    if (!hasReferenceToken(currentText, active.token)) {
      dismissSecretNotice();
      return;
    }
    updateSecretNoticePosition();
    const onReflow = () => updateSecretNoticePosition();
    el?.addEventListener("scroll", onReflow, { passive: true });
    window.addEventListener("resize", onReflow);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && composeEl) {
      ro = new ResizeObserver(onReflow);
      ro.observe(composeEl);
      if (el) ro.observe(el);
    }
    onCleanup(() => {
      el?.removeEventListener("scroll", onReflow);
      window.removeEventListener("resize", onReflow);
      ro?.disconnect();
    });
  });
  let lastSessionKey = p.view.session_key;
  createEffect(() => {
    const sk = p.view.session_key;
    if (sk !== lastSessionKey) {
      lastSessionKey = sk;
      dismissSuggestions();
      dismissSecretNotice();
    }
  });
  createEffect(() => {
    if (!isPickerVisible()) return;
    content();
    updateSuggestionsPlacement();
    const onResize = () => updateSuggestionsPlacement();
    window.addEventListener("resize", onResize);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && composeEl) {
      ro = new ResizeObserver(() => updateSuggestionsPlacement());
      ro.observe(composeEl);
    }
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    });
  });
  let searchSeq = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  type TokenOccurrence = {
    sessionKey: string;
    token: string;
    node: Text;
    start: number;
    end: number;
  };
  let activeCompletionCtx: (TokenOccurrence & {
    mode: "slash" | "slash_arg" | "typed" | "file_only" | "mixed";
    fileEntries: Array<{ path: string }> | null;
  }) | null = null;
  let dismissedCompletion: TokenOccurrence | null = null;
  function matchesOccurrence(
    occ: TokenOccurrence | null | undefined,
    sessionKey: string,
    tok: CaretToken,
  ): boolean {
    return (
      !!occ &&
      occ.sessionKey === sessionKey &&
      occ.token === tok.token &&
      occ.node === tok.node &&
      occ.start === tok.start &&
      occ.end === tok.end
    );
  }
  function invalidatePendingSearch() {
    searchSeq += 1;
    if (searchTimer !== undefined) {
      clearTimeout(searchTimer);
      searchTimer = undefined;
    }
    setFileSearchPending(false);
  }
  function dismissSuggestions(opts?: { rememberToken?: boolean }) {
    if (opts?.rememberToken) {
      const liveTok = findCaretTextToken();
      const occ =
        liveTok && liveTok.token
          ? {
              sessionKey: p.view.session_key,
              token: liveTok.token,
              node: liveTok.node,
              start: liveTok.start,
              end: liveTok.end,
            }
          : activeCompletionCtx
            ? {
                sessionKey: activeCompletionCtx.sessionKey,
                token: activeCompletionCtx.token,
                node: activeCompletionCtx.node,
                start: activeCompletionCtx.start,
                end: activeCompletionCtx.end,
              }
            : null;
      if (occ) {
        dismissedCompletion = occ;
      }
    } else {
      dismissedCompletion = null;
    }
    invalidatePendingSearch();
    activeCompletionCtx = null;
    setIncludeIgnored(false);
    setAtFileMode(false);
    setAtFileOnlyMode(false);
    setSugQuery("");
    updateSuggestions([]);
  }
  onCleanup(() => {
    invalidatePendingSearch();
    dismissSecretNotice();
    activeCompletionCtx = null;
    dismissedCompletion = null;
  });
  function dispatchAtFileSearch(
    sessionKey: string,
    tok: CaretToken,
    parsedAt: Extract<ReturnType<typeof parseAtToken>, { mode: "file_only" | "mixed" }>,
    includeIgnoredFlag: boolean,
    delayMs: number,
  ) {
    invalidatePendingSearch();
    if (!fileSearchAvailable()) {
      return;
    }
    const seq = searchSeq;
    const query = parsedAt.query;
    const pm = projectMeta();
    setFileSearchPending(true);
    const run = () => {
      searchTimer = undefined;
      if (seq !== searchSeq || !isMounted) return;
      void (p.client.isDraft(sessionKey)
        ? call({
            type: "search_project_files",
            host_id: pm.hostId,
            project_path: pm.path,
            query,
            include_ignored: includeIgnoredFlag,
            limit: 8,
          })
        : call({
            type: "search_session_files",
            session_key: sessionKey,
            query,
            include_ignored: includeIgnoredFlag,
            limit: 8,
          })
      )
        .then((r) => {
          const liveTok = findCaretTextToken(true);
          if (
            seq !== searchSeq ||
            !isMounted ||
            !liveTok ||
            !matchesOccurrence(activeCompletionCtx, sessionKey, liveTok) ||
            !matchesOccurrence(activeCompletionCtx, sessionKey, tok) ||
            activeCompletionCtx?.mode !== parsedAt.mode
          ) {
            return;
          }
          setFileSearchPending(false);
          activeCompletionCtx.fileEntries = r.entries;
          if (parsedAt.mode === "mixed") {
            const liveCatalogItems = matchCatalogSuggestions(
              p.view.catalog,
              parsedAt,
              12,
            );
            updateSuggestions(
              mergeMixedSuggestions(r.entries, liveCatalogItems, query, 12),
              { preserveSelection: true },
            );
          } else {
            updateSuggestions(
              r.entries.map((e) => formatFileSuggestion(e.path, query)),
              { preserveSelection: true },
            );
          }
        })
        .catch((e) => {
          if (seq !== searchSeq || !isMounted) return;
          setFileSearchPending(false);
          if (
            activeCompletionCtx &&
            matchesOccurrence(activeCompletionCtx, sessionKey, tok) &&
            activeCompletionCtx.mode === parsedAt.mode
          ) {
            if (parsedAt.mode === "mixed") {
              updateSuggestions(
                matchCatalogSuggestions(p.view.catalog, parsedAt, 12),
                { preserveSelection: true },
              );
            } else {
              updateSuggestions([], { preserveSelection: false });
            }
          }
          info(formatError(e), "error");
        });
    };
    if (delayMs > 0) {
      searchTimer = setTimeout(run, delayMs);
    } else {
      run();
    }
  }
  function toggleIncludeIgnored() {
    if (!fileSearchAvailable()) return;
    const ctx = activeCompletionCtx;
    if (!ctx || (ctx.mode !== "file_only" && ctx.mode !== "mixed")) return;
    const liveTok = findCaretTextToken(true);
    if (!liveTok || !matchesOccurrence(ctx, p.view.session_key, liveTok)) {
      return;
    }
    const parsedAt = parseAtToken(liveTok.token);
    if (!parsedAt || parsedAt.mode === "typed") return;
    const next = !includeIgnored();
    setIncludeIgnored(next);
    ctx.fileEntries = null;
    const prevFileItems = untrack(suggestions).filter(
      (s) => s.badge === "file",
    );
    if (parsedAt.mode === "mixed") {
      const liveCatalogItems = matchCatalogSuggestions(
        p.view.catalog,
        parsedAt,
        12,
      );
      const merged = prevFileItems.length
        ? [
            ...liveCatalogItems,
            ...prevFileItems.filter(
              (f) => !liveCatalogItems.some((c) => c.id === f.id),
            ),
          ]
        : liveCatalogItems;
      updateSuggestions(merged, { preserveSelection: true });
    } else if (!prevFileItems.length) {
      updateSuggestions([], { preserveSelection: false });
    }
    dispatchAtFileSearch(p.view.session_key, liveTok, parsedAt, next, 0);
    el?.focus({ preventScroll: true });
  }
  createEffect(() => {
    const sessionKey = p.view.session_key;
    const text = content();
    caretTick();
    if (composing()) {
      invalidatePendingSearch();
      activeCompletionCtx = null;
      return;
    }
    if (suppressSuggest()) {
      dismissSuggestions();
      return;
    }
    const tok = findCaretTextToken(true);
    if (!tok) {
      dismissSuggestions();
      return;
    }
    if (dismissedCompletion) {
      if (matchesOccurrence(dismissedCompletion, sessionKey, tok)) {
        return;
      }
      dismissedCompletion = null;
    }
    if (!/\n/.test(text) && !el?.querySelector(".chip")) {
      const argMatch = text.match(/^\s*(\/\S+)\s+(\S*)$/);
      if (argMatch) {
        const [, rawCmd, argQuery] = argMatch;
        const canonical =
          p.client.boot.slash_commands.find(
            (s) => s.canonical === rawCmd || s.aliases.includes(rawCmd),
          )?.canonical || rawCmd;
        const choices = SLASH_ARG_CHOICES[canonical];
        if (
          choices &&
          tok.token === argQuery &&
          tok.start > 0 &&
          /\s/.test(tok.node.data[tok.start - 1])
        ) {
          const sameContext =
            matchesOccurrence(activeCompletionCtx, sessionKey, tok) &&
            activeCompletionCtx?.mode === "slash_arg";
          invalidatePendingSearch();
          setIncludeIgnored(false);
          setAtFileMode(false);
          setAtFileOnlyMode(false);
          setSugQuery(argQuery);
          activeCompletionCtx = {
            sessionKey,
            mode: "slash_arg",
            token: tok.token,
            node: tok.node,
            start: tok.start,
            end: tok.end,
            fileEntries: null,
          };
          const rankedChoices: Array<{ item: SuggestionItem; score: number }> =
            [];
          for (const choice of choices) {
            const score = fuzzyScore(argQuery, choice.label);
            if (score === null) continue;
            rankedChoices.push({
              score,
              item: {
                id: `slash-arg:${canonical}:${choice.value}`,
                value: choice.value,
                label: choice.label,
                description: choice.description,
                category: "choice",
              },
            });
          }
          rankedChoices.sort(
            (a, b) =>
              b.score - a.score ||
              a.item.label.localeCompare(b.item.label) ||
              a.item.id.localeCompare(b.item.id),
          );
          updateSuggestions(
            rankedChoices.map((r) => r.item),
            { preserveSelection: sameContext },
          );
          return;
        }
      }
    }
    if (!tok.token) {
      dismissSuggestions();
      return;
    }
    if (
      /^\s*\/\S*$/.test(text) &&
      !el?.querySelector(".chip") &&
      tok.token.startsWith("/")
    ) {
      const q = text.trim();
      const slashQuery = q.slice(1);
      const sameContext =
        matchesOccurrence(activeCompletionCtx, sessionKey, tok) &&
        activeCompletionCtx?.mode === "slash";
      invalidatePendingSearch();
      setIncludeIgnored(false);
      setAtFileMode(false);
      setAtFileOnlyMode(false);
      setSugQuery(slashQuery);
      activeCompletionCtx = {
        sessionKey,
        mode: "slash",
        token: tok.token,
        node: tok.node,
        start: tok.start,
        end: tok.end,
        fileEntries: null,
      };
      const rankedSlash: Array<{ item: SuggestionItem; score: number }> = [];
      for (const s of p.client.boot.slash_commands) {
        const canonicalTarget = s.canonical.replace(/^\//, "");
        let best = fuzzyScore(slashQuery, canonicalTarget);
        for (const alias of s.aliases ?? []) {
          const aliasScore = fuzzyScore(slashQuery, alias.replace(/^\//, ""));
          if (aliasScore !== null && (best === null || aliasScore > best)) {
            best = aliasScore;
          }
        }
        if (best === null) continue;
        rankedSlash.push({
          score: best,
          item: {
            id: `slash:${s.canonical}`,
            value: s.canonical,
            label: s.canonical,
            description: s.description || undefined,
            aliases: s.aliases?.length ? s.aliases : undefined,
            category: s.category || undefined,
          },
        });
      }
      rankedSlash.sort(
        (a, b) =>
          b.score - a.score ||
          a.item.label.localeCompare(b.item.label) ||
          a.item.id.localeCompare(b.item.id),
      );
      updateSuggestions(
        rankedSlash.map((r) => r.item),
        { preserveSelection: sameContext },
      );
      return;
    }
    const word = tok.token;
    const parsedAt = parseAtToken(word);
    if (parsedAt) {
      const sameContext =
        matchesOccurrence(activeCompletionCtx, sessionKey, tok) &&
        activeCompletionCtx?.mode === parsedAt.mode;
      const catalog = p.view.catalog;
      setSugQuery(parsedAt.query);
      if (parsedAt.mode === "typed") {
        invalidatePendingSearch();
        setIncludeIgnored(false);
        setAtFileMode(false);
        setAtFileOnlyMode(false);
        activeCompletionCtx = {
          sessionKey,
          mode: parsedAt.mode,
          token: word,
          node: tok.node,
          start: tok.start,
          end: tok.end,
          fileEntries: null,
        };
        updateSuggestions(matchCatalogSuggestions(catalog, parsedAt, 12), {
          preserveSelection: sameContext,
        });
        return;
      }
      const wasAtFileMode = untrack(atFileMode);
      const prevFileItems =
        wasAtFileMode && fileSearchAvailable()
          ? untrack(suggestions).filter((s) => s.badge === "file")
          : [];
      setAtFileMode(true);
      setAtFileOnlyMode(parsedAt.mode === "file_only");
      const catalogItems =
        parsedAt.mode === "mixed"
          ? matchCatalogSuggestions(catalog, parsedAt, 12)
          : [];
      if (sameContext && activeCompletionCtx) {
        if (parsedAt.mode === "mixed") {
          if (activeCompletionCtx.fileEntries !== null) {
            updateSuggestions(
              mergeMixedSuggestions(
                activeCompletionCtx.fileEntries,
                catalogItems,
                parsedAt.query,
                12,
              ),
              { preserveSelection: true },
            );
          } else {
            const retained = prevFileItems.length
              ? [
                  ...catalogItems,
                  ...prevFileItems.filter(
                    (f) => !catalogItems.some((c) => c.id === f.id),
                  ),
                ]
              : catalogItems;
            updateSuggestions(retained, { preserveSelection: true });
          }
        }
        return;
      }
      const includeIgnoredFlag = untrack(includeIgnored);
      activeCompletionCtx = {
        sessionKey,
        mode: parsedAt.mode,
        token: word,
        node: tok.node,
        start: tok.start,
        end: tok.end,
        fileEntries: null,
      };
      if (parsedAt.mode === "file_only") {
        updateSuggestions(prevFileItems, { preserveSelection: false });
      } else {
        const retained = prevFileItems.length
          ? [
              ...catalogItems,
              ...prevFileItems.filter(
                (f) => !catalogItems.some((c) => c.id === f.id),
              ),
            ]
          : catalogItems;
        updateSuggestions(retained, { preserveSelection: false });
      }
      dispatchAtFileSearch(sessionKey, tok, parsedAt, includeIgnoredFlag, 40);
      return;
    }
    dismissSuggestions();
  });
  function complete(name: string, badge?: AtCategory) {
    const ctx = activeCompletionCtx;
    const tok = findCaretTextToken(true);
    const matchesPrefix =
      !!tok &&
      (ctx?.mode === "slash_arg" ||
        (name.startsWith("@") && tok.token.startsWith("@")) ||
        (name.startsWith("/") && tok.token.startsWith("/")));
    const matchesContext =
      !!ctx &&
      !!tok &&
      matchesOccurrence(ctx, p.view.session_key, tok) &&
      (ctx.mode === "slash" || ctx.mode === "slash_arg"
        ? !el?.querySelector(".chip")
        : parseAtToken(tok.token)?.mode === ctx.mode);
    if (!tok || !matchesPrefix || !matchesContext) {
      dismissSuggestions();
      return;
    }
    const replacement = ctx.mode === "slash_arg" ? name : name + " ";
    surface?.prepare();
    tok.node.replaceData(tok.start, tok.end - tok.start, replacement);
    const nextOffset = tok.start + replacement.length;
    const r = document.createRange();
    r.setStart(tok.node, nextOffset);
    r.collapse(true);
    range = r.cloneRange();
    save();
    el.focus();
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    bumpCaret((n) => n + 1);
    const isFileInsert =
      badge === "file" ||
      (!badge &&
        (ctx.mode === "file_only" || ctx.mode === "mixed") &&
        name.startsWith("@"));
    if (isFileInsert && isLikelySecretFilePath(name)) {
      showSecretNoticeForToken(name, tok.node, tok.start);
    }
    dismissSuggestions(
      ctx.mode === "slash_arg" ? { rememberToken: true } : undefined,
    );
  }
  async function command(rawText: string) {
    const trimmed = rawText.trim(),
      [raw, ...words] = trimmed.split(/\s+/),
      arg = words.join(" "),
      cmd =
        p.client.boot.slash_commands.find(
          (s) => s.canonical === raw || s.aliases.includes(raw),
        )?.canonical || raw;
    const session_key = id;
    if (p.client.isDraft(id)) {
      if (cmd === "/facet" && arg) {
        p.client.setDraftControl(id, { facet: arg });
        return true;
      }
      if (cmd === "/model" && arg) {
        p.client.setDraftControl(id, { model: arg });
        return true;
      }
      if (cmd === "/title") {
        p.client.setDraftControl(id, { title: arg || null });
        return true;
      }
      if (
        ![
          "/help",
          "/version",
          "/theme",
          "/quit",
          "/inputdebug",
          "/facet",
          "/model",
        ].includes(cmd)
      ) {
        info("Send a message to start this session first.");
        return false;
      }
    }
    switch (cmd) {
      case "/clear":
      case "/feedback":
        return false;
      case "/compact":
        await call({
          type: "compact_context",
          session_key,
          instructions: arg || null,
        });
        break;
      case "/title":
        await call({ type: "set_title", session_key, title: arg || null });
        break;
      case "/reset-shell":
        await call({ type: "reset_shell", session_key });
        break;
      case "/daemon-reload":
        await requestDaemonReload(call, session_key);
        break;
      case "/star-session":
        await call({ type: "toggle_star", session_key });
        break;
      case "/bg-shell":
        await call({ type: "background_current_tool", session_key });
        break;
      case "/export-session": {
        const format = arg.trim().toLowerCase();
        if (!format) {
          el.textContent = "/export-session ";
          const node = el.firstChild;
          if (node && node.nodeType === Node.TEXT_NODE) {
            const r = document.createRange();
            r.setStart(node, (node as Text).data.length);
            r.collapse(true);
            range = r.cloneRange();
            const sel = getSelection();
            sel?.removeAllRanges();
            sel?.addRange(r);
          }
          dismissedCompletion = null;
          setSuppressSuggest(false);
          save();
          bumpCaret((n) => n + 1);
          el.focus();
          return false;
        }
        if (format !== "html" && format !== "tar") {
          info("Choose a format: /export-session html or /export-session tar");
          return false;
        }
        const exported = await call({
          type: "export_session",
          session_key,
          format,
        });
        info(
          exported.format === "tar"
            ? `Exported session archive to ${exported.saved_path}`
            : `Exported HTML transcript to ${exported.saved_path}`,
        );
        break;
      }
      case "/version":
        info(p.client.boot.polytoken_binary_version);
        break;
      case "/fyi":
        info(p.view.fyi_updates.join("\n") || "No updates");
        break;
      case "/help":
        info(
          p.client.boot.slash_commands
            .map((x) => x.canonical + " " + x.description)
            .join("\n"),
        );
        break;
      case "/facet":
        if (arg) {
          await call({ type: "set_facet", session_key, facet: arg });
          break;
        }
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "facet" },
          }),
        );
        break;
      case "/model":
        if (arg) {
          await call({ type: "set_model", session_key, model: arg });
          break;
        }
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "model" },
          }),
        );
        break;
      case "/goal":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "goal" },
          }),
        );
        break;
      case "/permissions":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "permissions" },
          }),
        );
        break;
      case "/mcp":
      case "/model-option":
      case "/lsp":
      case "/plugins":
        p.api().open(
          { id: "session_info", kind: "session_info", title: "Session Info" },
          { pin: true },
        );
        break;
      case "/jobs": {
        const j =
          p.view.attached.jobs.find((j) => j.handle === arg) ||
          p.view.attached.jobs[0];
        if (j)
          p.api().open({ id: "job:" + j.handle, kind: "job", title: j.label });
        else info("No jobs");
        break;
      }
      case "/todo":
        if (p.view.attached.todos.length)
          p.api().open({ id: "todos", kind: "todos", title: "Todos" });
        else info("No todos");
        break;
      case "/refresh":
        await p.client.refresh(id);
        break;
      case "/theme":
        window.dispatchEvent(
          new CustomEvent("pt-ui-command", {
            detail: { cmd: "theme", arg },
          }),
        );
        break;
      case "/quit":
        window.dispatchEvent(
          new CustomEvent("pt-ui-command", {
            detail: { cmd: "archive-active" },
          }),
        );
        return false;
      case "/detach":
        info("Switch sessions to detach. Archive stops the daemon.");
        break;
      case "/license":
        info(
          "Run polytoken --help or see https://docs.polytoken.dev for license information.",
        );
        break;
      case "/inputdebug":
        info(
          "Input · " +
            (el.isContentEditable ? "editable" : "read-only") +
            " · " +
            navigator.platform,
        );
        break;
      case "/rewind":
        info("Use Rewind on the prompt to return to.");
        break;
      default:
        throw Error("Unsupported command " + raw);
    }
    return true;
  }
  async function submitActiveDialog() {
    const d = untrack(activeDialog);
    if (
      !d ||
      d.pending ||
      d.settled ||
      d.cancelled ||
      !isMounted ||
      p.view.session_key !== d.sessionKey
    ) {
      return;
    }
    let message = "";
    if (d.kind === "feedback") {
      message = untrack(feedbackText).trim();
      if (!message) return;
    }
    d.pending = true;
    setDialogPending(true);
    setDialogError(null);
    try {
      if (d.kind === "clear") {
        await call({ type: "clear_context", session_key: d.sessionKey });
      } else {
        await call({
          type: "submit_feedback_report",
          session_key: d.sessionKey,
          message,
          artifact_ids: [],
        });
      }
      if (d.cancelled || d.settled) return;
      d.settled = true;
      const isCurrentDialog =
        isMounted &&
        p.view.session_key === d.sessionKey &&
        untrack(activeDialog) === d;
      if (d.submittedText) {
        const prevHist =
          d.histKey === histKey && isCurrentDialog
            ? untrack(localSent)
            : local<string[]>(d.histKey, []);
        const nextHistory = [
          ...prevHist.filter(
            (_, i, a) => i < a.length - 1 || a[i] !== d.submittedText,
          ),
          d.submittedText,
        ].slice(-100);
        if (d.histKey === histKey && isCurrentDialog) {
          setLocalSent(nextHistory);
        }
        persist(d.histKey, nextHistory);
      }
      reconcileAcceptedDraft(d.sessionKey, d.draftId, writeDraftStore);
      if (isCurrentDialog) {
        historyIdx = -1;
        createdRecallStashThisWalk = false;
        resetReverseSearchState();
        clearPasteUndoHistory();
        if (d.kind === "feedback") {
          info("Report submitted");
        }
        setActiveDialog(null);
        setDialogPending(false);
        setDialogError(null);
        setFeedbackText("");
      }
    } catch (err) {
      d.pending = false;
      const isCurrentDialog =
        !d.cancelled &&
        isMounted &&
        p.view.session_key === d.sessionKey &&
        untrack(activeDialog) === d;
      if (!isCurrentDialog) {
        cancelDraftSubmission(d.sessionKey, d.draftId);
        return;
      }
      setDialogPending(false);
      setDialogError(formatError(err));
    }
  }
  async function send() {
    if (isSubmissionBlocked()) return;
    resetReverseSearchState();
    syncContent();
    if (!canSubmit()) return;
    const raw = content(),
      text = raw.trim();
    if (text.startsWith("/")) {
      const [rawCmd] = text.split(/\s+/);
      const cmd =
        p.client.boot.slash_commands.find(
          (s) => s.canonical === rawCmd || s.aliases.includes(rawCmd),
        )?.canonical || rawCmd;
      if (cmd === "/clear" || cmd === "/feedback") {
        if (p.client.isDraft(id)) {
          info("Send a message to start this session first.");
          return;
        }
        const draft = crypto.randomUUID();
        recordDraftSubmission(id, draft);
        info("");
        setDialogPending(false);
        setDialogError(null);
        if (cmd === "/feedback") {
          const rawBody = raw.replace(/^\s*\S+[ \t]*\n?/, "");
          setFeedbackText(rawBody);
        } else {
          setFeedbackText("");
        }
        setActiveDialog({
          kind: cmd === "/clear" ? "clear" : "feedback",
          sessionKey: id,
          draftId: draft,
          submittedText: text,
          histKey,
          pending: false,
          settled: false,
          cancelled: false,
        });
        return;
      }
    }
    const draft = crypto.randomUUID();
    recordDraftSubmission(id, draft);
    if (!text.startsWith("/")) {
      window.dispatchEvent(
        new CustomEvent("pt-resume-follow", { detail: { session_key: id } }),
      );
    }
    wait(true);
    info("");
    try {
      let targetHistKey = histKey;
      let targetSessionKey = id;
      if (text.startsWith("/")) {
        if (!(await command(raw))) {
          cancelDraftSubmission(id, draft);
          return;
        }
      } else if (p.client.isDraft(id)) {
        if (text.startsWith("!")) {
          cancelDraftSubmission(id, draft);
          info("Send a message to start this session before running shell commands.");
          return;
        }
        const launched = await p.client.launchDraft(id, {
          text,
          images: images(),
          files: pendingFiles(),
          client_draft_id: draft,
        });
        targetSessionKey = launched.session_key;
        targetHistKey = "prompt-history:" + launched.session_key;
      } else if (text.startsWith("!")) {
        let result = await call({
          type: "run_local_shell",
          session_key: id,
          command: text.slice(1),
        });
        info(result.stdout + result.stderr);
      } else {
        const filesToUpload = pendingFiles();
        let reservation: AttachmentSendReservation | null = null;
        let reservedFiles: PendingFileAttachment[] = [];
        let finalText = text;
        try {
          if (filesToUpload.length > 0) {
            const res = reserveAttachmentSend(id, filesToUpload);
            reservation = res.reservation;
            reservedFiles = res.reserved;
            if (reservedFiles.length > 0) {
              const uploadedRelPaths = await uploadPendingAttachments(
                call,
                id,
                reservedFiles,
              );
              finalText = insertAttachmentRefs(text, uploadedRelPaths);
            }
          }
          const submittedBasePayload = cloneDraftBasePayload({
            parts: parts(),
            images: images(),
          });
          await submitPrompt(draft, finalText, images(), submittedBasePayload);
          if (reservedFiles.length > 0) {
            removePendingFileAttachmentsByIds(
              id,
              reservedFiles.map((f) => f.id),
            );
          }
        } finally {
          releaseAttachmentSend(reservation);
        }
      }
      if (text) {
        const prevHist =
          targetHistKey === histKey
            ? localSent()
            : local<string[]>(targetHistKey, []);
        const nextHistory = [
          ...prevHist.filter((_, i, a) => i < a.length - 1 || a[i] !== text),
          text,
        ].slice(-100);
        if (targetHistKey === histKey) setLocalSent(nextHistory);
        persist(targetHistKey, nextHistory);
      }
      historyIdx = -1;
      createdRecallStashThisWalk = false;
      resetReverseSearchState();
      clearPasteUndoHistory();
      reconcileAcceptedDraft(id, draft, writeDraftStore);
      if (!text.startsWith("/")) {
        window.dispatchEvent(
          new CustomEvent("pt-resume-follow", {
            detail: { session_key: targetSessionKey, if_following: true },
          }),
        );
      }
    } catch (e) {
      cancelDraftSubmission(id, draft);
      info(formatError(e), "error");
    } finally {
      wait(false);
    }
  }
  return (
    <div class="compose-wrap">
      <Show
        when={
          !p.hideDraftProjectBar &&
          p.client.isDraft(p.view.session_key) &&
          (projectMeta().path || projectMeta().name)
        }
      >
        <div class="compose-draft-bar" data-composer-draft-project-bar>
          <button
            type="button"
            class="composer-project"
            data-composer-project
            title={
              (projectMeta().hostLabel
                ? projectMeta().hostLabel + ":"
                : "") + (projectMeta().path || projectMeta().name)
            }
            onClick={() =>
              window.dispatchEvent(new Event("pt-open-project-picker"))
            }
          >
            <Folder />
            <span class="truncate">
              {projectMeta().name}
              {projectMeta().hostLabel ? " · " + projectMeta().hostLabel : ""}
            </span>
            <ChevronDown class="composer-project-chevron" aria-hidden="true" />
          </button>
        </div>
      </Show>
      <Show when={p.view.queued_inputs.length}>
        <div
          class="queued-tray prompt-queue"
          data-queued-tray
          role="region"
          aria-label="Queued prompt"
        >
          <div class="queued-tray-head">
            <div class="queued-tray-meta">
              <span class="queued-tray-label">Queued</span>
              <Show when={totalQueuedImages() > 0}>
                <span
                  class="queued-image-badge"
                  data-queued-image-badge
                  title={`${totalQueuedImages()} attached image${totalQueuedImages() === 1 ? "" : "s"}`}
                >
                  {totalQueuedImages()} image
                  {totalQueuedImages() === 1 ? "" : "s"}
                </span>
              </Show>
            </div>
            <div class="queued-tray-actions">
              <button
                type="button"
                data-recall-queued
                title="Withdraw and edit in the composer (↑)"
                aria-label="Edit queued prompt"
                disabled={queueBusy() || isSubmissionBlocked()}
                onClick={() => void withdrawQueuedPrompt("edit")}
              >
                <Pencil size={14} />
                <span>Edit</span>
              </button>
              <button
                type="button"
                data-withdraw-queued
                title="Cancel queued prompt"
                aria-label="Cancel queued prompt"
                disabled={queueBusy()}
                onClick={() => void withdrawQueuedPrompt("cancel")}
              >
                <span>Cancel</span>
              </button>
            </div>
          </div>
          <div class="queued-tray-body" data-queued-prompt>
            {unifiedQueuedText()}
          </div>
        </div>
      </Show>
      <div
        ref={composeEl}
        class="compose"
        classList={{ "drop-target": dropping() }}
      onDragOver={(e) => {
        if (draggedChip && el.contains(e.target)) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        } else if (hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
          setDropping(true);
        }
      }}
      onDragLeave={(e) => {
        if (
          !(e.relatedTarget instanceof Node) ||
          !e.currentTarget.contains(e.relatedTarget)
        ) {
          setDropping(false);
        }
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      <Point client={p.client} sessionKey={id} />
      <Show when={preview()}>
        <pre
          class="preview"
          onMouseEnter={() => clearTimeout(peekTimer)}
          onMouseLeave={scheduleClosePeek}
        >
          {preview()}
        </pre>
      </Show>
      <Show when={snapshotPreview()}>
        {(snap) => (
          <div
            class="preview terminal-snapshot-preview"
            data-terminal-snapshot-preview
            role="region"
            aria-label="Terminal selection snapshot"
          >
            <div class="terminal-snapshot-head">
              <strong class="truncate">{snap().title}</strong>
              <span class="terminal-snapshot-badge">Terminal closed</span>
              <button
                type="button"
                class="terminal-snapshot-close"
                data-terminal-snapshot-close
                title="Close snapshot"
                aria-label="Close snapshot preview"
                onClick={() => setSnapshotPreview(null)}
              >
                <X size={14} />
              </button>
            </div>
            <pre class="terminal-snapshot-text" data-terminal-snapshot-text>
              {snap().text}
            </pre>
            <Show when={snap().note}>
              <div class="terminal-snapshot-note">{snap().note}</div>
            </Show>
          </div>
        )}
      </Show>
      <Show when={secretNotice()}>
        {(sn) => (
          <div
            class="secret-ref-notice"
            data-secret-notice
            role="status"
            aria-live="polite"
            aria-atomic="true"
            style={{
              left: `${sn().left}px`,
              bottom: `${sn().bottom}px`,
            }}
          >
            <AlertTriangle size={14} aria-hidden="true" />
            <span>May contain secrets</span>
          </div>
        )}
      </Show>
      <Show when={isPickerVisible()}>
        <div
          class="suggestions-popover"
          data-placement={sugPlacement()}
          style={{ "max-height": `${sugMaxHeight()}px` }}
        >
          <div
            ref={suggestionsEl}
            id={`${dialogIdPrefix}-suggestions`}
            class="suggestions"
            classList={{
              "is-stale": fileSearchPending() && suggestions().length > 0,
              "is-empty": suggestions().length === 0,
            }}
            data-suggestions-stale={
              fileSearchPending() && suggestions().length > 0
                ? "true"
                : undefined
            }
            role="listbox"
            aria-label="Suggestions"
            aria-busy={fileSearchPending() ? "true" : undefined}
            data-placement={sugPlacement()}
          >
            <Show
              when={suggestions().length}
              fallback={
                <div
                  class="suggestions-empty"
                  data-suggestions-empty
                  role="status"
                  aria-live="polite"
                >
                  <Show when={fileSearchPending()}>
                    <Loader2 class="spin" size={14} aria-hidden="true" />
                  </Show>
                  <span>
                    {fileSearchPending()
                      ? "Searching files…"
                      : "No matching files"}
                  </span>
                </div>
              }
            >
              <For each={suggestions()}>
                {(s, i) => {
                  const fileSpans = () => {
                    const q = sugQuery();
                    const dir = s.pathDir ?? "";
                    const base = s.pathBase ?? s.label;
                    if (!q) {
                      return {
                        dir: dir ? [{ text: dir, match: false }] : [],
                        base: [{ text: base, match: false }],
                      };
                    }
                    const baseMatches = fuzzyMatchSpans(q, base);
                    if (
                      !q.includes("/") &&
                      baseMatches.some((sp) => sp.match)
                    ) {
                      return {
                        dir: dir ? [{ text: dir, match: false }] : [],
                        base: baseMatches,
                      };
                    }
                    const fullSpans = fuzzyMatchSpans(q, dir + base);
                    const [dSpans, bSpans] = sliceHighlightSpans(
                      fullSpans,
                      dir.length,
                    );
                    return { dir: dSpans, base: bSpans };
                  };
                  const labelSpans = () => {
                    const q = sugQuery();
                    if (!q) return [{ text: s.label, match: false }];
                    const colonIdx = s.label.indexOf(":");
                    const prefixLen = s.label.startsWith("/")
                      ? 1
                      : colonIdx >= 0
                        ? colonIdx + 1
                        : 0;
                    if (prefixLen > 0) {
                      const prefix = s.label.slice(0, prefixLen);
                      const rest = s.label.slice(prefixLen);
                      return [
                        { text: prefix, match: false },
                        ...fuzzyMatchSpans(q, rest),
                      ];
                    }
                    return fuzzyMatchSpans(q, s.label);
                  };
                  const stale = () => fileSearchPending() && s.badge === "file";
                  const active = () => !stale() && i() === sugIdx();
                  return (
                    <button
                      type="button"
                      id={`${dialogIdPrefix}-suggestion-${i()}`}
                      role="option"
                      class="suggestion-row"
                      classList={{
                        active: active(),
                        "is-stale-file": stale(),
                      }}
                      aria-selected={active()}
                      aria-disabled={stale() ? "true" : undefined}
                      data-suggestion-category={s.badge}
                      onMouseMove={(e) => {
                        if (stale()) return;
                        sugHover.onMove(e, () => {
                          setSugIdx(i());
                          setSugMoved(true);
                        });
                      }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        if (stale()) return;
                        complete(s.value, s.badge);
                      }}
                    >
                      <span class="suggestion-main">
                        <span class="suggestion-icon" aria-hidden="true">
                          <SuggestionIcon item={s} />
                        </span>
                        <Show
                          when={s.pathBase}
                          fallback={
                            <span class="suggestion-name">
                              <HighlightedSpans
                                spans={labelSpans()}
                                markClass="suggestion-match"
                              />
                            </span>
                          }
                        >
                          <span
                            class="suggestion-name suggestion-file-path"
                            title={s.label}
                          >
                            <Show when={s.pathDir}>
                              <span class="suggestion-file-dir">
                                <HighlightedSpans
                                  spans={fileSpans().dir}
                                  markClass="suggestion-match"
                                />
                              </span>
                            </Show>
                            <span class="suggestion-file-base">
                              <HighlightedSpans
                                spans={fileSpans().base}
                                markClass="suggestion-match"
                              />
                            </span>
                          </span>
                        </Show>
                        <Show when={s.aliases?.length}>
                          <span
                            class="suggestion-aliases"
                            data-suggestion-aliases
                          >
                            {s.aliases!.join(", ")}
                          </span>
                        </Show>
                        <Show
                          when={
                            s.badge &&
                            !(s.badge === "file" && atFileOnlyMode())
                          }
                        >
                          <span
                            class="suggestion-badge"
                            data-suggestion-badge={s.badge}
                          >
                            {s.badge}
                          </span>
                        </Show>
                      </span>
                      <Show when={s.description}>
                        <span class="suggestion-desc" data-suggestion-desc>
                          {s.description}
                        </span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
          <Show when={atFileMode()}>
            <div class="suggestions-footer">
              <button
                type="button"
                class="suggestions-toggle"
                data-include-ignored-toggle
                aria-pressed={includeIgnored() ? "true" : "false"}
                disabled={!fileSearchAvailable()}
                title={
                  fileSearchAvailable()
                    ? "Include ignored files (Shift+Tab)"
                    : "File search unavailable for remote drafts"
                }
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => toggleIncludeIgnored()}
              >
                <span class="suggestions-toggle-label">
                  <span>Include ignored files</span>
                  <Show when={fileSearchPending()}>
                    <span
                      class="suggestions-pending"
                      data-suggestions-spinner
                      aria-label="Searching files"
                    >
                      <Loader2 class="spin" size={12} aria-hidden="true" />
                    </span>
                  </Show>
                </span>
                <kbd class="suggestions-shortcut">⇧Tab</kbd>
              </button>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={getSessionDraftWriteFailure(id)}>
        {(failure) => (
          <div class="row stashed-draft-bar" data-draft-save-error role="alert">
            <span class="fill truncate">
              Could not save draft: {failure().error}
            </span>
            <button
              type="button"
              data-retry-draft-save
              onClick={() => {
                void retrySessionDraftWrite(id, writeDraftStore);
              }}
            >
              Retry save
            </button>
          </div>
        )}
      </Show>
      <Show when={status()}>
        <div
          class="notice"
          classList={{ "notice-error": statusTone() === "error" }}
          role={statusTone() === "error" ? "alert" : undefined}
        >
          <button
            type="button"
            title="Dismiss message"
            aria-label="Dismiss message"
            onClick={() => info("")}
          >
            <X />
          </button>
          {status()}
        </div>
      </Show>
      <Show when={rejectedFirstPrompt()}>
        {(rej) => (
          <div class="row stashed-draft-bar" data-rejected-first-prompt>
            <span class="fill truncate">{rej().error}</span>
            <button
              type="button"
              data-restore-rejected-prompt
              disabled={isSubmissionBlocked()}
              onClick={() => {
                if (isSubmissionBlocked()) return;
                const next = restoreRejectedFirstPromptPayload(syncContent());
                if (!next) return;
                setStashedForRecall(
                  next.recall_stash
                    ? cloneDraftBasePayload(next.recall_stash)
                    : null,
                );
                setRejectedFirstPrompt(
                  cloneRejectedFirstPrompt(next.failed_prompt),
                );
                applyDraftToDom(next, false);
                save();
                el.focus();
              }}
            >
              Restore rejected prompt
            </button>
            <button
              type="button"
              data-dismiss-rejected-prompt
              onClick={() => {
                setRejectedFirstPrompt(null);
                save();
              }}
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>
      <Show when={stashedForRecall()}>
        <div class="row stashed-draft-bar" data-stashed-draft>
          <span class="fill truncate muted">
            Previous draft saved while editing recalled prompt
          </span>
          <button
            type="button"
            data-restore-stashed-draft
            disabled={isSubmissionBlocked()}
            onClick={restoreStashedRecallDraft}
          >
            Restore draft
          </button>
        </div>
      </Show>
      <Show
        when={
          images().length > 0 ||
          pendingImageCount() > 0 ||
          pendingFiles().length > 0
        }
      >
        <div class="row compose-attachments" data-composer-attachments>
          <For each={images()}>
            {(img, i) => {
              const safeMime = () => normalizeSafeImageMime(img.media_type);
              const src = () => {
                const mime = safeMime();
                return mime && img.data_base64
                  ? "data:" + mime + ";base64," + img.data_base64
                  : "";
              };
              return (
                <div class="compose-thumb" data-composer-image>
                  <button
                    type="button"
                    class="compose-thumb-preview"
                    data-composer-image-preview
                    title="Preview image"
                    aria-label={`Preview attached image ${i() + 1}`}
                    onClick={(e) => {
                      const currentSrc = src();
                      if (!currentSrc) return;
                      const list = composerLightboxImages();
                      const matchIdx = list.findIndex(
                        (entry) => entry.src === currentSrc,
                      );
                      setPreviewImageOpener(e.currentTarget);
                      setPreviewImageIndex(matchIdx >= 0 ? matchIdx : 0);
                    }}
                  >
                    <Show
                      when={src()}
                      fallback={<span class="compose-thumb-fallback">Image</span>}
                    >
                      <img src={src()} alt={`Attached image ${i() + 1}`} />
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="compose-thumb-remove"
                    data-composer-image-remove
                    title="Remove image"
                    aria-label={`Remove attached image ${i() + 1}`}
                    disabled={attachmentsLocked()}
                    onClick={() => {
                      if (attachmentsLocked()) return;
                      const next = images().filter((x) => x !== img);
                      setImages(next);
                      clearPasteUndoHistory();
                      save();
                      const openIdx = previewImageIndex();
                      if (openIdx !== null) {
                        if (next.length === 0) setPreviewImageIndex(null);
                        else if (openIdx >= next.length) {
                          setPreviewImageIndex(next.length - 1);
                        }
                      }
                    }}
                  >
                    <X />
                  </button>
                </div>
              );
            }}
          </For>
          <For each={Array.from({ length: pendingImageCount() })}>
            {() => (
              <div
                class="compose-thumb compose-thumb-pending"
                data-composer-image-pending
                role="status"
                aria-label="Preparing image attachment"
              >
                <Loader2 class="spin" size={18} aria-hidden="true" />
              </div>
            )}
          </For>
          <For each={pendingFiles()}>
            {(att) => (
              <div class="compose-file-chip" data-composer-file>
                <FileText size={14} aria-hidden="true" />
                <span class="compose-file-chip-name" title={att.name}>
                  {att.name}
                </span>
                <span class="compose-file-chip-size">
                  {formatFileSize(att.size)}
                </span>
                <button
                  type="button"
                  class="compose-file-chip-remove"
                  data-composer-file-remove
                  title="Remove file"
                  aria-label={`Remove attached file ${att.name}`}
                  disabled={attachmentsLocked()}
                  onClick={() => {
                    if (attachmentsLocked()) return;
                    removePendingFileAttachment(id, att.id);
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={previewImageIndex() !== null}>
        <ImageLightbox
          images={composerLightboxImages()}
          index={previewImageIndex()!}
          opener={previewImageOpener()}
          onIndexChange={setPreviewImageIndex}
          onClose={() => {
            setPreviewImageIndex(null);
            setPreviewImageOpener(null);
          }}
        />
      </Show>
      <Show when={activeDialog()}>
        {(dlg) => (
          <Modal
            onClose={cancelActiveDialog}
            ariaLabelledBy={`${dialogIdPrefix}-title`}
            ariaDescribedBy={`${dialogIdPrefix}-desc`}
            backdropClass="overlay"
            dialogClass="modal composer-dialog"
            closeOnBackdropClick={!dialogPending()}
            initialFocus={() =>
              dlg().kind === "clear" ? clearCancelBtnEl : feedbackTextareaEl
            }
            restoreFocus={() => el}
            fallbackFocus={() =>
              document.querySelector<HTMLElement>("[data-composer]")
            }
          >
            <div
              class="composer-dialog-content"
              data-composer-dialog={dlg().kind}
            >
              <Show
                when={dlg().kind === "clear"}
                fallback={
                  <>
                    <h3
                      id={`${dialogIdPrefix}-title`}
                      class="composer-dialog-title"
                    >
                      Send feedback to Polytoken
                    </h3>
                    <p
                      id={`${dialogIdPrefix}-desc`}
                      class="composer-dialog-desc"
                    >
                      Share a bug report or suggestion for this session with
                      Polytoken. No artifacts are attached.
                    </p>
                    <textarea
                      ref={(node) => {
                        feedbackTextareaEl = node;
                        queueMicrotask(() => {
                          if (node.isConnected) {
                            const len = node.value.length;
                            node.setSelectionRange(len, len);
                          }
                        });
                      }}
                      class="composer-feedback-input"
                      data-composer-feedback-input
                      aria-label="Feedback report"
                      placeholder="Describe what happened or what you expected…"
                      rows={5}
                      value={feedbackText()}
                      disabled={dialogPending()}
                      onInput={(e) => {
                        setFeedbackText(e.currentTarget.value);
                        if (dialogError()) setDialogError(null);
                      }}
                    />
                  </>
                }
              >
                <h3
                  id={`${dialogIdPrefix}-title`}
                  class="composer-dialog-title"
                >
                  Clear working context?
                </h3>
                <p id={`${dialogIdPrefix}-desc`} class="composer-dialog-desc">
                  Clears the model&apos;s working context for this session.
                  Prior transcript messages stay visible, but future turns start
                  without that context.
                </p>
              </Show>
              <Show when={dialogError()}>
                {(err) => (
                  <div
                    class="composer-dialog-error"
                    role="alert"
                    data-composer-dialog-error
                  >
                    {err()}
                  </div>
                )}
              </Show>
              <div class="composer-dialog-actions">
                <button
                  ref={clearCancelBtnEl}
                  type="button"
                  data-composer-dialog-cancel
                  disabled={dialogPending()}
                  onClick={cancelActiveDialog}
                >
                  Cancel
                </button>
                <Show
                  when={dlg().kind === "clear"}
                  fallback={
                    <button
                      type="button"
                      class="primary"
                      data-composer-dialog-confirm
                      disabled={dialogPending() || !feedbackText().trim()}
                      onClick={() => void submitActiveDialog()}
                    >
                      {dialogPending() ? "Sending…" : "Send"}
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="danger"
                    data-composer-dialog-confirm
                    disabled={dialogPending()}
                    onClick={() => void submitActiveDialog()}
                  >
                    {dialogPending() ? "Clearing…" : "Clear context"}
                  </button>
                </Show>
              </div>
            </div>
          </Modal>
        )}
      </Show>
      <Show when={reverseSearchOpen()}>
        <div
          class="prompt-history-search"
          data-prompt-history-search
          role="region"
          aria-label="Prompt history search"
        >
          <div class="prompt-history-search-row">
            <span class="prompt-history-label">History</span>
            <input
              ref={historySearchInputEl}
              type="text"
              class="prompt-history-input"
              data-prompt-history-input
              aria-label="Search prompt history"
              placeholder="Filter previous prompts…"
              value={reverseSearchQuery()}
              onInput={(e) => {
                setReverseSearchQuery(e.currentTarget.value);
                setReverseSearchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.defaultPrevented || isImeEvent(e)) return;
                if (
                  e.ctrlKey &&
                  !e.metaKey &&
                  !e.altKey &&
                  !e.shiftKey &&
                  e.code === "KeyR"
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  cycleReverseSearch(1);
                  return;
                }
                if (
                  e.ctrlKey &&
                  !e.metaKey &&
                  !e.altKey &&
                  !e.shiftKey &&
                  e.code === "KeyS"
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  cycleReverseSearch(-1);
                  return;
                }
                if (
                  e.key === "Escape" ||
                  (e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey &&
                    !e.shiftKey &&
                    (e.code === "KeyG" || e.code === "KeyC"))
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelReverseSearch();
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  cycleReverseSearch(1);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  cycleReverseSearch(-1);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  e.stopPropagation();
                  acceptReverseSearch();
                  return;
                }
                if (
                  e.key === "ArrowRight" &&
                  e.currentTarget.selectionStart === e.currentTarget.value.length &&
                  e.currentTarget.selectionEnd === e.currentTarget.value.length
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  acceptReverseSearch();
                }
              }}
            />
            <span class="prompt-history-count muted" data-prompt-history-count>
              {(() => {
                const total = reverseSearchMatches().length;
                if (!total) return "0/0";
                const idx = Math.min(reverseSearchIdx(), total - 1);
                return `${idx + 1}/${total}`;
              })()}
            </span>
            <button
              type="button"
              title="Accept match (Enter)"
              data-prompt-history-accept
              disabled={currentReverseMatch() === undefined}
              onClick={acceptReverseSearch}
            >
              Use
            </button>
            <button
              type="button"
              title="Cancel and restore draft (Esc)"
              aria-label="Cancel history search"
              data-prompt-history-cancel
              onClick={cancelReverseSearch}
            >
              <X />
            </button>
          </div>
          <Show when={historyNotice()}>
            {(notice) => (
              <div
                class="prompt-history-notice"
                data-prompt-history-notice
                title={notice()}
              >
                {notice()}
              </div>
            )}
          </Show>
          <div
            ref={historyPreviewEl}
            class="prompt-history-preview"
            data-prompt-history-preview
            classList={{ muted: currentReverseMatch() === undefined }}
            onClick={() => {
              if (currentReverseMatch() !== undefined) acceptReverseSearch();
            }}
          >
            <Show
              when={currentReverseMatch()}
              fallback={"No matching prompts"}
            >
              {(match) => (
                <HighlightedSpans
                  spans={substringMatchSpans(reverseSearchQuery(), match())}
                  markClass="prompt-history-match"
                />
              )}
            </Show>
          </div>
        </div>
      </Show>
      <div class="composer-source">
      <div
        data-composer
        data-composer-has-draft={hasDraftOrPendingImages() ? "true" : undefined}
        contenteditable="true"
        role="combobox"
        aria-multiline="true"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={isPickerVisible()}
        aria-controls={
          isPickerVisible() ? `${dialogIdPrefix}-suggestions` : undefined
        }
        aria-activedescendant={
          isPickerVisible() &&
          suggestions().length > 0 &&
          sugIdx() >= 0 &&
          sugIdx() < suggestions().length
            ? `${dialogIdPrefix}-suggestion-${sugIdx()}`
            : undefined
        }
        aria-label="Message session"
        ref={el}
        onBeforeInput={(e) => {
          if (!composing() && !e.isComposing) {
            updateCaretAnchorSide(e);
          }
        }}
        onCompositionStart={(e) => {
          if (e.target !== el) return;
          updateCaretAnchorSide();
          setComposing(true);
          compositionEndedAt = 0;
        }}
        onCompositionEnd={(e) => {
          if (e.target !== el) return;
          setComposing(false);
          compositionEndedAt = performance.now();
          surface?.prepare();
          stripStaleCaretAnchors({ retirePending: (e.data?.length ?? 0) > 0 });
          syncContent();
        }}
        onFocus={() => {
          if (!applyingHistory && reverseSearchOpen()) {
            resetReverseSearchState();
          }
        }}
        onInput={(e) => {
          dismissedCompletion = null;
          setSuppressSuggest(false);
          if (!applyingHistory) {
            clearPasteUndoHistory();
            if (reverseSearchOpen()) resetReverseSearchState();
            historyIdx = -1;
            createdRecallStashThisWalk = false;
          }
          if (!composing() && !e.isComposing) {
            stripStaleCaretAnchors({ retirePending: true });
          }
          save();
        }}
        onDrop={(e) => void handleDrop(e)}
        onPaste={(e) => {
          if (
            e.target instanceof HTMLElement &&
            e.target.closest("[data-composer-code-block], [data-paste-chip]")
          ) {
            return;
          }
          e.preventDefault();
          if (e.clipboardData?.files.length) {
            if (attachmentsLocked()) return;
            void processIncomingFiles(
              Array.from(e.clipboardData.files),
              "paste",
            );
          } else {
            insertPastedText(e.clipboardData?.getData("text/plain") || "");
          }
        }}
        onMouseDown={(e) => {
          if (
            e.button !== 0 ||
            e.target !== el ||
            e.metaKey ||
            e.ctrlKey ||
            e.altKey
          ) {
            return;
          }
          const blocks = el.querySelectorAll<HTMLElement>(
            "[data-composer-code-block]",
          );
          if (blocks.length) {
            const lastBlock = blocks[blocks.length - 1];
            const rect = lastBlock.getBoundingClientRect();
            if (e.clientY >= rect.bottom) {
              let hasTrailingAfterBlock = false;
              let cur: Node | null = lastBlock;
              while (cur && cur !== el && !hasTrailingAfterBlock) {
                let sib = cur.nextSibling;
                while (sib) {
                  if (sib.nodeType === Node.TEXT_NODE) {
                    if ((sib.textContent || "").length > 0) {
                      hasTrailingAfterBlock = true;
                      break;
                    }
                  } else if (sib instanceof HTMLElement) {
                    const isEmptySentinel =
                      sib.hasAttribute("data-composer-after-block") &&
                      (sib.textContent || "").length === 0 &&
                      !sib.querySelector(".chip, [data-composer-code-block]");
                    if (!isEmptySentinel) {
                      hasTrailingAfterBlock = true;
                      break;
                    }
                  } else {
                    hasTrailingAfterBlock = true;
                    break;
                  }
                  sib = sib.nextSibling;
                }
                cur = cur.parentNode;
              }
              if (!hasTrailingAfterBlock) {
                e.preventDefault();
                exitCodeBlock(lastBlock, "after", e.shiftKey);
                return;
              }
            }
          }
          const chips = el.querySelectorAll<HTMLElement>(".chip");
          if (!chips.length) return;
          const lastChip = chips[chips.length - 1];
          const lastChipRect = lastChip.getBoundingClientRect();
          if (e.clientY < lastChipRect.bottom) return;
          let cur: Node | null = lastChip;
          while (cur && cur !== el) {
            let sib = cur.nextSibling;
            while (sib) {
              if (sib.nodeType === Node.TEXT_NODE) {
                if ((sib.textContent || "").length > 0) {
                  const textRange = document.createRange();
                  textRange.selectNodeContents(sib);
                  const textRect = textRange.getBoundingClientRect();
                  if (textRect.height > 0 && e.clientY < textRect.bottom) {
                    return;
                  }
                }
              } else if (sib instanceof HTMLElement) {
                const sibRect = sib.getBoundingClientRect();
                if (sibRect.height > 0 && e.clientY < sibRect.bottom) {
                  return;
                }
              }
              sib = sib.nextSibling;
            }
            cur = cur.parentNode;
          }
          e.preventDefault();
          placeComposerSelection(el, el.childNodes.length, e.shiftKey);
        }}
        onKeyDown={(e) => {
          if (e.defaultPrevented || isImeEvent(e) || composing()) return;
          if (
            e.target instanceof HTMLElement &&
            e.target.closest("[data-composer-code-block], [data-paste-chip]")
          ) {
            return;
          }
          if (e.key === "Enter" && isComposingOrGrace()) {
            e.preventDefault();
            return;
          }
          if (
            e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            !e.shiftKey &&
            e.code === "KeyR"
          ) {
            e.preventDefault();
            e.stopPropagation();
            openReverseSearch();
            return;
          }
          if (
            (e.metaKey || e.ctrlKey) &&
            !e.shiftKey &&
            !e.altKey &&
            e.code === "KeyZ" &&
            pasteUndoStack.length > 0
          ) {
            const top = pasteUndoStack[pasteUndoStack.length - 1];
            const currentSig = draftSignature(syncContent());
            if (currentSig === top.afterSig) {
              e.preventDefault();
              pasteUndoStack.pop();
              pasteRedoStack.push(top);
              if (pasteRedoStack.length > 25) pasteRedoStack.shift();
              applyDraftToDom(top.before, false);
              restoreComposerSelection(top.beforeSelection);
              save();
              return;
            }
            clearPasteUndoHistory();
          }
          if (
            (((e.metaKey || e.ctrlKey) &&
              e.shiftKey &&
              !e.altKey &&
              e.code === "KeyZ") ||
              (e.ctrlKey &&
                !e.metaKey &&
                !e.shiftKey &&
                !e.altKey &&
                e.code === "KeyY")) &&
            pasteRedoStack.length > 0
          ) {
            const top = pasteRedoStack[pasteRedoStack.length - 1];
            const currentSig = draftSignature(syncContent());
            if (currentSig === top.beforeSig) {
              e.preventDefault();
              pasteRedoStack.pop();
              pasteUndoStack.push(top);
              if (pasteUndoStack.length > 25) pasteUndoStack.shift();
              applyDraftToDom(top.after, false);
              restoreComposerSelection(top.afterSelection);
              save();
              return;
            }
            pasteRedoStack = [];
          }
          const sugs = suggestions();
          if (e.key === "Escape") {
            if (sugs.length || isPickerVisible()) {
              e.preventDefault();
              e.stopPropagation();
              dismissSuggestions({ rememberToken: true });
            } else {
              dismissSuggestions({ rememberToken: true });
            }
            return;
          }
          if (
            e.key === "Tab" &&
            e.shiftKey &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            isAtFilePickerOpen()
          ) {
            e.preventDefault();
            e.stopPropagation();
            if (fileSearchAvailable()) {
              toggleIncludeIgnored();
            }
            return;
          }
          if (
            sugs.length &&
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey
          ) {
            const isStaleItem = (item: SuggestionItem) =>
              fileSearchPending() && item.badge === "file";
            const selectableIndices = sugs
              .map((item, idx) => (isStaleItem(item) ? -1 : idx))
              .filter((idx) => idx >= 0);
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (selectableIndices.length > 0) {
                const delta = e.key === "ArrowDown" ? 1 : -1;
                const curPos = selectableIndices.indexOf(sugIdx());
                const nextPos =
                  curPos >= 0
                    ? (curPos + delta + selectableIndices.length) %
                      selectableIndices.length
                    : delta > 0
                      ? 0
                      : selectableIndices.length - 1;
                sugHover.reset();
                setSugIdx(selectableIndices[nextPos]);
                setSugMoved(true);
              }
              return;
            }
            if (e.key === "Tab") {
              e.preventDefault();
              const cur = sugs[sugIdx()];
              const chosen =
                cur && !isStaleItem(cur)
                  ? cur
                  : selectableIndices.length > 0
                    ? sugs[selectableIndices[0]]
                    : undefined;
              if (chosen) {
                complete(chosen.value, chosen.badge);
              }
              return;
            }
            if (e.key === "Enter" && e.target === el) {
              const cur = sugs[sugIdx()];
              const chosen =
                cur && !isStaleItem(cur)
                  ? cur
                  : selectableIndices.length > 0
                    ? sugs[selectableIndices[0]]
                    : undefined;
              if (!chosen) {
                e.preventDefault();
                return;
              }
              const picked = chosen.value;
              const trimmed = content().trim();
              const isExactSlash =
                picked.startsWith("/") &&
                !sugMoved() &&
                p.client.boot.slash_commands.some(
                  (s) =>
                    s.canonical === trimmed || s.aliases.includes(trimmed),
                );
              const isExactSlashArg =
                activeCompletionCtx?.mode === "slash_arg" &&
                !sugMoved() &&
                activeCompletionCtx.token.toLowerCase() ===
                  picked.toLowerCase();
              if (!isExactSlash && !isExactSlashArg) {
                e.preventDefault();
                if (!e.repeat) complete(picked, chosen.badge);
                return;
              }
            }
          }
          if (
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey &&
            !sugs.length &&
            (e.key === "Enter" || e.key === " ")
          ) {
            if (triggerCodeBlockFromFence()) {
              e.preventDefault();
              return;
            }
          }
          if (
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey &&
            !sugs.length
          ) {
            if (e.key === "ArrowUp" && isCaretOnVisualEdge("first")) {
              if (
                historyIdx === -1 &&
                p.view.queued_inputs.length > 0 &&
                !queueBusy() &&
                !isSubmissionBlocked()
              ) {
                e.preventDefault();
                void withdrawQueuedPrompt("edit");
                return;
              }
              if (stepPromptHistory(-1)) {
                e.preventDefault();
                return;
              }
            }
            if (
              e.key === "ArrowDown" &&
              historyIdx >= 0 &&
              isCaretOnVisualEdge("last")
            ) {
              if (stepPromptHistory(1)) {
                e.preventDefault();
                return;
              }
            }
          }
          if (e.key === "Enter" && !e.shiftKey && e.target === el) {
            e.preventDefault();
            if (!e.repeat) {
              if (isSubmissionBlocked()) return;
              if (
                !hasDraftOrPendingImages() &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                p.view.queued_inputs.length > 0 &&
                !isInterruptBlocked()
              ) {
                const target = cancellableTurn();
                if (target) {
                  void submitQueuedNow(target);
                  return;
                }
              }
              void send();
            }
          }
        }}
      />
      <Show when={!composing() && composerVisuallyEmpty()}>
        <div class="composer-placeholder" aria-hidden="true">
          Message session… (@ to reference, / for commands)
        </div>
      </Show>
      </div>
      <SessionFooter
        view={p.view}
        call={p.footerCall}
        warmCache={p.warmCache}
        embedded
        leading={
          <>
            <input
              type="file"
              hidden
              multiple
              disabled={attachmentsLocked()}
              ref={file}
              onChange={() => {
                if (attachmentsLocked()) {
                  file.value = "";
                  return;
                }
                void processIncomingFiles(
                  Array.from(file.files || []),
                  "picker",
                );
                file.value = "";
              }}
            />
            <button
              type="button"
              class="compose-attach"
              data-composer-attach
              disabled={attachmentsLocked()}
              title={(() => {
                const chord = pretty(binding("attachImage"));
                return chord
                  ? `Attach file or image (${chord})`
                  : "Attach file or image";
              })()}
              aria-label="Attach file or image"
              onClick={() => {
                if (attachmentsLocked()) return;
                file.click();
              }}
            >
              <Plus />
            </button>
          </>
        }
        trailing={
          <Show
            when={showStop()}
            fallback={
              <>
                <Show when={cancellableTurn()}>
                  {(target) => (
                    <Show
                      when={p.view.queued_inputs.length > 0}
                      fallback={
                        <button
                          type="button"
                          class="compose-stop-compact"
                          data-composer-stop
                          data-composer-stop-compact
                          disabled={isInterruptBlocked()}
                          title="Stop (Esc)"
                          aria-label="Stop"
                          onClick={() => void cancelActiveTurn()}
                        >
                          <Square />
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="compose-steer-compact"
                        data-composer-steer
                        data-composer-steer-compact
                        disabled={isInterruptBlocked()}
                        title="Steer — interrupt turn and send queued prompt (Esc)"
                        aria-label="Steer"
                        onClick={() => void submitQueuedNow(target())}
                      >
                        <CornerUpRight aria-hidden="true" />
                      </button>
                    </Show>
                  )}
                </Show>
                <button
                  type="button"
                  class="primary compose-send"
                  data-composer-send
                  data-preparing-images={hasPendingImages() ? "true" : undefined}
                  data-importing-files={
                    hasPendingFileImports() ? "true" : undefined
                  }
                  disabled={!canSubmit()}
                  title={submitLabel()}
                  aria-label={submitLabel()}
                  onClick={send}
                >
                  <Show
                    when={hasPendingUploads() || isAttachmentSendInFlight(id)}
                    fallback={<ArrowUp />}
                  >
                    <Loader2 class="spin" size={16} aria-hidden="true" />
                  </Show>
                </button>
              </>
            }
          >
            <Show
              when={p.view.queued_inputs.length > 0 && cancellableTurn()}
              fallback={
                <button
                  type="button"
                  class="primary compose-send compose-stop"
                  data-composer-stop
                  disabled={isInterruptBlocked()}
                  title="Stop (Esc)"
                  aria-label="Stop"
                  onClick={() => void cancelActiveTurn()}
                >
                  <Square />
                </button>
              }
            >
              {(target) => (
                <button
                  type="button"
                  class="compose-steer"
                  data-composer-steer
                  disabled={isInterruptBlocked()}
                  title="Steer — interrupt turn and send queued prompt (Esc / ⏎)"
                  aria-label="Steer"
                  onClick={() => void submitQueuedNow(target())}
                >
                  <CornerUpRight aria-hidden="true" />
                  <span>Steer</span>
                </button>
              )}
            </Show>
          </Show>
        }
      />
      </div>
    </div>
  );
}
