import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Bot, ChevronDown, ChevronRight, FileCode2, FileDiff, FileText, Globe, Image, Paperclip, Terminal, X } from "lucide-solid";
import type {
  ArtifactEntry,
  EvidenceEntry,
  JobSummary,
  PluginSurfaceEntry,
  SessionViewSnapshot,
} from "./bridge-contract";
import { isHtmlRelPath } from "./Documents";
import { isImeEvent } from "./keys";
import { buildTurnEdits, chooseDiffWorkspace, editKindBadge, type TurnEditFile } from "./Transcript";

type OverviewFileItem =
  | {
      key: string;
      itemId: string;
      source: "attached_artifact";
      title: string;
      subtitle: string;
      entry: ArtifactEntry;
    }
  | {
      key: string;
      itemId: string;
      source: "evidence_html";
      title: string;
      pathSubtitle: string;
      relPath: string;
    }
  | {
      key: string;
      itemId: string;
      source: "file";
      title: string;
      pathSubtitle: string;
      mode?: string;
      relPath: string;
    }
  | {
      key: string;
      itemId: string;
      source: "surface";
      title: string;
      subtitle: string;
      entry: PluginSurfaceEntry;
    };

type OverviewUploadItem = {
  key: string;
  itemId: string;
  turnId: string;
  attachmentId?: string;
  attachmentIndex: number;
  title: string;
  subtitle: string;
  isImage: boolean;
  unavailable: boolean;
};

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMediaType(mediaType: string): string {
  const clean = mediaType.trim().toLowerCase();
  if (!clean) return "FILE";
  const slash = clean.indexOf("/");
  if (slash >= 0) return clean.slice(slash + 1).toUpperCase();
  return clean.toUpperCase();
}

function normalizePathKey(raw: string, projectPath?: string): string {
  if (!raw) return "";
  const isAbsolute = raw.startsWith("/");
  const collapsed = raw.replace(/\/{2,}/g, "/");
  if (isAbsolute) {
    const normRoot =
      projectPath?.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "";
    if (normRoot && collapsed.startsWith(`${normRoot}/`)) {
      return collapsed
        .slice(normRoot.length + 1)
        .replace(/^(?:\.\/)+/, "")
        .replace(/^\/+/, "");
    }
    return collapsed;
  }
  return collapsed.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

const basenameOf = (path: string) => path.split("/").at(-1) || path;

export function formatBoundaryWhitespace(text: string): string {
  if (!text || (!/^\s/.test(text) && !/\s$/.test(text))) return text;
  return text
    .replace(/^\s+/, (m) => m.replace(/ /g, "␣"))
    .replace(/\s+$/, (m) => m.replace(/ /g, "␣"));
}

export function OverviewPopover(p: {
  open: boolean;
  view: SessionViewSnapshot;
  evidence: EvidenceEntry[];
  projectPath?: string;
  onClose: (opts?: { restoreFocus?: boolean }) => void;
  onOpenChangeFile: (file: TurnEditFile) => void;
  onOpenDiff: (req: { paths: string[]; workspace: string | null }) => void;
  onOpenJob: (job: JobSummary) => void;
  onOpenPlan: () => void;
  onOpenAttachedArtifact: (artifact: ArtifactEntry) => void;
  onOpenHtmlFile: (relPath: string) => void;
  onOpenSurface: (surface: PluginSurfaceEntry) => void;
  onOpenUpload?: (upload: {
    turnId: string;
    itemId: string;
    attachmentId?: string;
    attachmentIndex: number;
  }) => void;
}) {
  const activePlan = createMemo(() => p.view.attached.active_plan ?? null);
  const reviewItems = createMemo(() => buildTurnEdits(p.evidence ?? [], p.projectPath));
  const jobs = createMemo(() => p.view.attached.jobs ?? []);
  const uploads = createMemo<OverviewUploadItem[]>(() => {
    const out: OverviewUploadItem[] = [];
    for (const item of p.view.transcript ?? []) {
      if (item.kind !== "turn" || !item.user_prompt) continue;
      const atts = item.user_prompt.attachments ?? [];
      if (atts.length > 0) {
        atts.forEach((att, idx) => {
          const id = att.attachment_id?.trim() || `${item.turn_id}:${idx}`;
          const isImage = att.media_type.trim().toLowerCase().startsWith("image/");
          const title =
            att.text_fallback?.trim() ||
            att.attachment_id?.trim() ||
            (isImage ? `Image ${idx + 1}` : `Attachment ${idx + 1}`);
          const typePart = formatMediaType(att.media_type);
          const sizePart =
            att.byte_length != null && att.byte_length > 0
              ? formatByteSize(att.byte_length)
              : "";
          out.push({
            key: `${item.turn_id}:${id}:${idx}`,
            itemId: `upload:${id}`,
            turnId: item.turn_id,
            attachmentId: att.attachment_id?.trim() || undefined,
            attachmentIndex: idx,
            title,
            subtitle: [typePart, sizePart].filter(Boolean).join(" · "),
            isImage,
            unavailable: att.availability === "unavailable",
          });
        });
      }
    }
    return out;
  });

  const [readsExpanded, setReadsExpanded] = createSignal(false);

  const fileGroups = createMemo<{ primary: OverviewFileItem[]; reads: Extract<OverviewFileItem, { source: "file" }>[] }>(() => {
    const primary: OverviewFileItem[] = [];
    const reads: Extract<OverviewFileItem, { source: "file" }>[] = [];
    const seenPaths = new Set<string>();

    for (const entry of p.view.attached.artifacts ?? []) {
      const norm = normalizePathKey(entry.path, p.projectPath);
      if (norm) seenPaths.add(norm);
      primary.push({
        key: `attached:${entry.artifact_key}`,
        itemId: `artifact:attached:${entry.artifact_key}`,
        source: "attached_artifact",
        title: entry.title || basenameOf(entry.path),
        subtitle: entry.kind,
        entry,
      });
    }

    for (const file of reviewItems()) {
      if (file.kind === "delete" || !isHtmlRelPath(file.relPath)) continue;
      const norm = normalizePathKey(file.relPath, p.projectPath);
      if (seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      primary.push({
        key: `evidence:${file.relPath}`,
        itemId: `artifact:evidence:${file.relPath}`,
        source: "evidence_html",
        title: basenameOf(file.relPath),
        pathSubtitle: file.relPath,
        relPath: file.relPath,
      });
    }

    for (const flag of p.view.attached.flags ?? []) {
      const norm = normalizePathKey(flag.path, p.projectPath);
      if (!norm || seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      const mode = flag.mode?.trim() || undefined;
      primary.push({
        key: `flag:${norm}`,
        itemId: `file:flag:${norm}`,
        source: "file",
        title: basenameOf(norm),
        pathSubtitle: norm,
        mode,
        relPath: norm,
      });
    }

    for (const ev of p.evidence ?? []) {
      if (ev.kind !== "read" || !ev.abs_path) continue;
      const norm = normalizePathKey(ev.abs_path, p.projectPath);
      if (!norm || seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      reads.push({
        key: `read:${norm}`,
        itemId: `file:read:${norm}`,
        source: "file",
        title: basenameOf(norm),
        pathSubtitle: norm,
        relPath: norm,
      });
    }

    for (const surface of p.view.attached.surfaces ?? []) {
      primary.push({
        key: `surface:${surface.plugin}:${surface.surface_id}`,
        itemId: `surface:${surface.plugin}:${surface.surface_id}`,
        source: "surface",
        title: surface.surface_id,
        subtitle: surface.plugin,
        entry: surface,
      });
    }

    return { primary, reads };
  });

  const primaryFiles = () => fileGroups().primary;
  const readFiles = () => fileGroups().reads;
  const totalFilesCount = () => primaryFiles().length + readFiles().length;

  const isEmpty = createMemo(
    () =>
      !activePlan() &&
      !reviewItems().length &&
      !totalFilesCount() &&
      !jobs().length &&
      !uploads().length,
  );

  createEffect(() => {
    if (!p.open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev)) return;
      if (ev.key !== "Escape") return;
      if (
        document.querySelector(
          ".suggestions-popover, .prompt-history-search, .foot-pop, .context-menu, .overlay, .pin",
        )
      ) {
        return;
      }
      const active = document.activeElement;
      if (
        !(active instanceof Element) ||
        (!active.closest("[data-overview-popover]") &&
          !active.closest("[data-overview-trigger]"))
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      p.onClose({ restoreFocus: true });
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  return (
    <Show when={p.open}>
      <div class="overview-popover" role="dialog" aria-label="Overview" data-overview-popover tabIndex={-1}>
        <div class="overview-head">
          <span class="overview-title">Overview</span>
          <button
            type="button"
            class="overview-close"
            data-overview-close
            title="Close overview (Esc)"
            aria-label="Close overview"
            onClick={() => p.onClose({ restoreFocus: true })}
          >
            <X />
          </button>
        </div>

        <Show when={!isEmpty()} fallback={<p class="overview-empty muted" data-overview-empty>Nothing in this session yet</p>}>
          <div class="overview-body scroll">
            <Show when={activePlan()}>
              {(plan) => {
                const planPath = () => normalizePathKey(plan().path || "", p.projectPath);
                return (
                  <section class="overview-group" data-overview-group="plan">
                    <div class="overview-group-head">
                      <span class="overview-group-title">Plan</span>
                    </div>
                    <ul class="overview-list">
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item="plan"
                          onClick={() => {
                            p.onOpenPlan();
                          }}
                        >
                          <FileText class="overview-icon" />
                          <Show
                            when={planPath()}
                            fallback={<span class="overview-row-main truncate">Active plan</span>}
                          >
                            {(path) => (
                              <span class="overview-row-stack">
                                <span class="overview-row-top">
                                  <span class="overview-row-main truncate preserve-space">
                                    {formatBoundaryWhitespace(basenameOf(path()))}
                                  </span>
                                </span>
                                <span class="overview-row-path mono" data-overview-path>
                                  {formatBoundaryWhitespace(path())}
                                </span>
                              </span>
                            )}
                          </Show>
                        </button>
                      </li>
                    </ul>
                  </section>
                );
              }}
            </Show>

            <Show when={reviewItems().length > 0}>
              <section class="overview-group" data-overview-group="review">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Review <span class="overview-count" data-overview-count="review">{reviewItems().length}</span>
                  </span>
                  <button
                    type="button"
                    class="overview-group-action"
                    data-overview-open-diff
                    onClick={() => {
                      const list = reviewItems();
                      p.onOpenDiff({ paths: list.map((f) => f.relPath), workspace: chooseDiffWorkspace(list) });
                    }}
                  >
                    <FileDiff />
                    <span>Diff</span>
                  </button>
                </div>
                <ul class="overview-list">
                  <For each={reviewItems()}>
                    {(file) => {
                      const badge = editKindBadge(file.kind);
                      return (
                        <li>
                          <button
                            type="button"
                            class="overview-row"
                            data-overview-item={`change:${file.relPath}`}
                            onClick={() => {
                              p.onOpenChangeFile(file);
                            }}
                          >
                            <span class={`diff-status ${badge.cls}`} title={badge.label}>{badge.code}</span>
                            <span class="overview-row-main truncate preserve-space">{formatBoundaryWhitespace(file.displayPath)}</span>
                            <Show when={file.workspace}>
                              {(ws) => <span class="overview-badge mono">.workspaces/{ws()}</span>}
                            </Show>
                            <Show when={file.hasCounts}>
                              <span class="diff-counts mono">
                                <span class="diff-add">+{file.addedLines}</span>{" "}
                                <span class="diff-del">−{file.removedLines}</span>
                              </span>
                            </Show>
                          </button>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </section>
            </Show>

            <Show when={totalFilesCount() > 0}>
              <section class="overview-group" data-overview-group="files">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Files <span class="overview-count" data-overview-count="files">{totalFilesCount()}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={primaryFiles()}>
                    {(item) => (
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item={item.itemId}
                          onClick={() => {
                            if (item.source === "attached_artifact") p.onOpenAttachedArtifact(item.entry);
                            else if (item.source === "evidence_html" || item.source === "file") p.onOpenHtmlFile(item.relPath);
                            else p.onOpenSurface(item.entry);
                          }}
                        >
                          <Show
                            when={item.source === "surface"}
                            fallback={
                              <Show
                                when={item.source === "file"}
                                fallback={<FileCode2 class="overview-icon" />}
                              >
                                <FileText class="overview-icon" />
                              </Show>
                            }
                          >
                            <Globe class="overview-icon" />
                          </Show>
                          <Show
                            when={item.source === "file" || item.source === "evidence_html"}
                            fallback={
                              <>
                                <span class="overview-row-main truncate preserve-space">{formatBoundaryWhitespace(item.title)}</span>
                                <span class="overview-badge mono truncate preserve-space">
                                  {formatBoundaryWhitespace("subtitle" in item ? item.subtitle : "")}
                                </span>
                              </>
                            }
                          >
                            <span class="overview-row-stack">
                              <span class="overview-row-top">
                                <span class="overview-row-main truncate preserve-space">{formatBoundaryWhitespace(item.title)}</span>
                                <Show when={item.source === "file" && item.mode}>
                                  <span class="overview-badge overview-mode-badge mono" data-overview-mode>
                                    {item.source === "file" ? item.mode : ""}
                                  </span>
                                </Show>
                              </span>
                              <span class="overview-row-path mono" data-overview-path>
                                {formatBoundaryWhitespace("pathSubtitle" in item ? item.pathSubtitle : "")}
                              </span>
                            </span>
                          </Show>
                        </button>
                      </li>
                    )}
                  </For>
                  <Show when={readFiles().length > 0}>
                    <li class="overview-read-group">
                      <button
                        type="button"
                        class="overview-row overview-read-toggle"
                        data-overview-read-toggle
                        aria-expanded={readsExpanded()}
                        onClick={() => setReadsExpanded((prev) => !prev)}
                      >
                        <Show
                          when={readsExpanded()}
                          fallback={<ChevronRight class="overview-icon" />}
                        >
                          <ChevronDown class="overview-icon" />
                        </Show>
                        <span class="overview-row-main truncate">
                          {readFiles().length === 1
                            ? "Read 1 file"
                            : `Read ${readFiles().length} files`}
                        </span>
                      </button>
                      <Show when={readsExpanded()}>
                        <ul class="overview-list overview-read-list" data-overview-read-list>
                          <For each={readFiles()}>
                            {(item) => (
                              <li>
                                <button
                                  type="button"
                                  class="overview-row"
                                  data-overview-item={item.itemId}
                                  onClick={() => p.onOpenHtmlFile(item.relPath)}
                                >
                                  <FileText class="overview-icon" />
                                  <span class="overview-row-stack">
                                    <span class="overview-row-top">
                                      <span class="overview-row-main truncate preserve-space">
                                        {formatBoundaryWhitespace(item.title)}
                                      </span>
                                    </span>
                                    <span class="overview-row-path mono" data-overview-path>
                                      {formatBoundaryWhitespace(item.pathSubtitle)}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </li>
                  </Show>
                </ul>
              </section>
            </Show>

            <Show when={jobs().length > 0}>
              <section class="overview-group" data-overview-group="jobs">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Jobs <span class="overview-count" data-overview-count="jobs">{jobs().length}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={jobs()}>
                    {(job) => (
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item={`job:${job.handle}`}
                          onClick={() => {
                            p.onOpenJob(job);
                          }}
                        >
                          <Show when={job.job_kind === "subagent"} fallback={<Terminal class="overview-icon" />}>
                            <Bot class="overview-icon" />
                          </Show>
                          <span class="overview-row-main truncate">{job.label || job.handle}</span>
                          <span class={`overview-status is-${job.status}`} data-overview-job-status={job.status}>
                            {job.status}
                          </span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>

            <Show when={uploads().length > 0}>
              <section class="overview-group" data-overview-group="uploads">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Uploads <span class="overview-count" data-overview-count="uploads">{uploads().length}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={uploads()}>
                    {(upload) => (
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item={upload.itemId}
                          onClick={() => {
                            p.onOpenUpload?.({
                              turnId: upload.turnId,
                              itemId: upload.itemId,
                              attachmentId: upload.attachmentId,
                              attachmentIndex: upload.attachmentIndex,
                            });
                          }}
                        >
                          <Show when={upload.isImage} fallback={<Paperclip class="overview-icon" />}>
                            <Image class="overview-icon" />
                          </Show>
                          <span class="overview-row-main truncate preserve-space">
                            {formatBoundaryWhitespace(upload.title)}
                          </span>
                          <Show when={upload.subtitle}>
                            <span class="overview-badge mono truncate">{upload.subtitle}</span>
                          </Show>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
