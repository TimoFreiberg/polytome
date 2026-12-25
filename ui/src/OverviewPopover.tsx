import { For, Show, createEffect, createMemo, onCleanup } from "solid-js";
import { Bot, FileCode2, FileDiff, FileText, Globe, Terminal, X } from "lucide-solid";
import type {
  ArtifactEntry,
  EvidenceEntry,
  JobSummary,
  PluginSurfaceEntry,
  SessionViewSnapshot,
} from "./bridge-contract";
import { isHtmlRelPath } from "./Documents";
import { overviewJobGroup } from "./jobStatus";
import { isImeEvent } from "./keys";
import { editKindBadge } from "./Transcript";
import {
  buildTurnEdits,
  chooseDiffWorkspace,
  resolveProjectRelativePath,
  type TurnEditFile,
} from "./turnDiff";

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

function formatPlanDisplayPath(raw: string, projectPath?: string): string {
  if (!raw) return "";
  return resolveProjectRelativePath(raw, projectPath) ?? raw.replace(/\/{2,}/g, "/");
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
}) {
  const activePlan = createMemo(() => p.view.attached.active_plan ?? null);
  const allEditedFiles = createMemo(() => buildTurnEdits(p.evidence ?? [], p.projectPath));
  const attachedArtifactPaths = createMemo(() => {
    const paths = new Set<string>();
    for (const entry of p.view.attached.artifacts ?? []) {
      const norm = resolveProjectRelativePath(entry.path, p.projectPath);
      if (norm) paths.add(norm);
    }
    return paths;
  });
  const reviewItems = createMemo(() => {
    const artifactPaths = attachedArtifactPaths();
    return allEditedFiles().filter((file) => {
      if (artifactPaths.has(file.relPath)) return false;
      if (file.kind !== "delete" && isHtmlRelPath(file.relPath)) return false;
      return true;
    });
  });
  const jobs = createMemo(() => {
    const groups: Record<ReturnType<typeof overviewJobGroup>, JobSummary[]> = {
      visible: [], failed: [], finished: [],
    };
    for (const job of p.view.attached.jobs ?? []) {
      groups[overviewJobGroup(job.status)].push(job);
    }
    return {
      visible: groups.visible,
      finished: [...groups.failed, ...groups.finished],
      failed: groups.failed.length,
    };
  });
  const jobCount = () => jobs().visible.length + jobs().finished.length;

  const fileItems = createMemo(() => {
    const other: Extract<OverviewFileItem, { source: "attached_artifact" }>[] = [];
    const plan = activePlan()?.path;
    const projectPlan = plan && resolveProjectRelativePath(plan, p.projectPath);
    const absolutePlan = plan?.startsWith("/") && resolveProjectRelativePath(plan, "/");
    const items: OverviewFileItem[] = [];
    const seenPaths = new Set<string>();
    if (projectPlan) seenPaths.add(projectPlan);
    const reviewPaths = new Set(reviewItems().map((file) => file.relPath));

    const artifacts = (p.view.attached.artifacts ?? []).filter(({ path }) => {
      if (projectPlan && resolveProjectRelativePath(path, p.projectPath) === projectPlan) return false;
      return !(absolutePlan && path.startsWith("/") && resolveProjectRelativePath(path, "/") === absolutePlan);
    });
    const names = new Map<string, number>();
    for (const entry of artifacts) {
      const name = basenameOf(entry.path);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const entry of artifacts) {
      const norm = resolveProjectRelativePath(entry.path, p.projectPath);
      if (norm) seenPaths.add(norm);
      const scratch = entry.source === "scratch";
      const target = scratch && !entry.mentioned ? other : items;
      target.push({
        key: `attached:${entry.artifact_key}`,
        itemId: `artifact:attached:${entry.artifact_key}`,
        source: "attached_artifact",
        title: scratch && (names.get(basenameOf(entry.path)) ?? 0) > 1
          ? entry.artifact_key
          : entry.title || basenameOf(entry.path),
        subtitle: entry.kind,
        entry,
      });
    }

    for (const file of allEditedFiles()) {
      if (file.kind === "delete" || !isHtmlRelPath(file.relPath)) continue;
      if (seenPaths.has(file.relPath)) continue;
      seenPaths.add(file.relPath);
      items.push({
        key: `evidence:${file.relPath}`,
        itemId: `artifact:evidence:${file.relPath}`,
        source: "evidence_html",
        title: basenameOf(file.relPath),
        pathSubtitle: file.relPath,
        relPath: file.relPath,
      });
    }

    for (const flag of p.view.attached.flags ?? []) {
      const norm = resolveProjectRelativePath(flag.path, p.projectPath);
      if (!norm || seenPaths.has(norm) || reviewPaths.has(norm)) continue;
      seenPaths.add(norm);
      const mode = flag.mode?.trim() || undefined;
      items.push({
        key: `flag:${norm}`,
        itemId: `file:flag:${norm}`,
        source: "file",
        title: basenameOf(norm),
        pathSubtitle: norm,
        mode,
        relPath: norm,
      });
    }

    for (const surface of p.view.attached.surfaces ?? []) {
      items.push({
        key: `surface:${surface.plugin}:${surface.surface_id}`,
        itemId: `surface:${surface.plugin}:${surface.surface_id}`,
        source: "surface",
        title: surface.surface_id,
        subtitle: surface.plugin,
        entry: surface,
      });
    }

    other.sort((a, b) => (b.entry.updated_at_ms ?? 0) - (a.entry.updated_at_ms ?? 0));
    return { visible: items, other };
  });
  const fileCount = () => fileItems().visible.length + fileItems().other.length;

  const fileRow = (item: OverviewFileItem) => (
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
  );

  const jobRow = (job: JobSummary) => (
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
  );

  const isEmpty = createMemo(
    () =>
      !activePlan() &&
      !reviewItems().length &&
      !fileCount() &&
      !jobCount(),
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
                const planPath = () => formatPlanDisplayPath(plan().path || "", p.projectPath);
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

            <Show when={fileCount() > 0}>
              <section class="overview-group" data-overview-group="files">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Files <span class="overview-count" data-overview-count="files">{fileCount()}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={fileItems().visible}>{fileRow}</For>
                </ul>
                <Show when={fileItems().other.length > 0}>
                  <details>
                    <summary class="overview-row">Other scratch files ({fileItems().other.length})</summary>
                    <ul class="overview-list">
                      <For each={fileItems().other}>{fileRow}</For>
                    </ul>
                  </details>
                </Show>
              </section>
            </Show>

            <Show when={jobCount() > 0}>
              <section class="overview-group" data-overview-group="jobs">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Jobs <span class="overview-count" data-overview-count="jobs">{jobCount()}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={jobs().visible}>{jobRow}</For>
                </ul>
                <Show when={jobs().finished.length > 0}>
                  <details>
                    <summary class="overview-row">Finished ({jobs().finished.length}{jobs().failed ? ` · ${jobs().failed} failed` : ""})</summary>
                    <ul class="overview-list">
                      <For each={jobs().finished}>{jobRow}</For>
                    </ul>
                  </details>
                </Show>
              </section>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
