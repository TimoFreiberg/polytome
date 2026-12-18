import { For, Show, createEffect, createMemo, onCleanup } from "solid-js";
import { Bot, FileCode2, FileDiff, Globe, Terminal, X } from "lucide-solid";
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

type OverviewArtifactItem =
  | { key: string; source: "attached"; title: string; subtitle: string; entry: ArtifactEntry }
  | { key: string; source: "evidence"; title: string; subtitle: string; relPath: string };

function normalizePathKey(raw: string, projectPath?: string): string {
  const normRoot = projectPath?.replace(/\/+$/, "") || "";
  let s = raw.trim();
  if (normRoot && s.startsWith(`${normRoot}/`)) s = s.slice(normRoot.length + 1);
  return s.replace(/^\.\//, "").replace(/^\/+/, "");
}

const basenameOf = (path: string) => path.split("/").at(-1) || path;

export function OverviewPopover(p: {
  open: boolean;
  view: SessionViewSnapshot;
  evidence: EvidenceEntry[];
  projectPath?: string;
  onClose: (opts?: { restoreFocus?: boolean }) => void;
  onOpenChangeFile: (file: TurnEditFile) => void;
  onOpenDiff: (req: { paths: string[]; workspace: string | null }) => void;
  onOpenJob: (job: JobSummary) => void;
  onOpenAttachedArtifact: (artifact: ArtifactEntry) => void;
  onOpenHtmlFile: (relPath: string) => void;
  onOpenSurface: (surface: PluginSurfaceEntry) => void;
}) {
  let panelEl: HTMLDivElement | undefined;
  const changes = createMemo(() => buildTurnEdits(p.evidence ?? [], p.projectPath));
  const jobs = createMemo(() => p.view.attached.jobs ?? []);
  const surfaces = createMemo(() => p.view.attached.surfaces ?? []);

  const artifacts = createMemo<OverviewArtifactItem[]>(() => {
    const out: OverviewArtifactItem[] = [];
    const seen = new Set<string>();
    for (const entry of p.view.attached.artifacts ?? []) {
      const norm = normalizePathKey(entry.path, p.projectPath);
      if (norm) seen.add(norm);
      out.push({
        key: `attached:${entry.artifact_key}`,
        source: "attached",
        title: entry.title || basenameOf(entry.path),
        subtitle: entry.kind,
        entry,
      });
    }
    for (const file of changes()) {
      if (file.kind === "delete" || !isHtmlRelPath(file.relPath)) continue;
      const norm = normalizePathKey(file.relPath, p.projectPath);
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push({
        key: `evidence:${file.relPath}`,
        source: "evidence",
        title: basenameOf(file.relPath),
        subtitle: file.relPath,
        relPath: file.relPath,
      });
    }
    return out;
  });

  const isEmpty = createMemo(
    () => !changes().length && !jobs().length && !artifacts().length && !surfaces().length,
  );

  createEffect(() => {
    if (!p.open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev)) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        p.onClose({ restoreFocus: true });
      }
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (!target || panelEl?.contains(target) || target.closest("[data-overview-trigger]")) return;
      p.onClose({ restoreFocus: false });
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    });
  });

  return (
    <Show when={p.open}>
      <div ref={panelEl} class="overview-popover" role="dialog" aria-label="Session overview" data-overview-popover>
        <div class="overview-head">
          <span class="overview-title">Session overview</span>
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

        <Show when={!isEmpty()} fallback={<p class="overview-empty muted" data-overview-empty>Nothing attached yet</p>}>
          <div class="overview-body scroll">
            <Show when={changes().length > 0}>
              <section class="overview-group" data-overview-group="changes">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Changes <span class="overview-count">{changes().length}</span>
                  </span>
                  <button
                    type="button"
                    class="overview-group-action"
                    data-overview-open-diff
                    onClick={() => {
                      const list = changes();
                      p.onOpenDiff({ paths: list.map((f) => f.relPath), workspace: chooseDiffWorkspace(list) });
                      p.onClose({ restoreFocus: false });
                    }}
                  >
                    <FileDiff />
                    <span>Diff</span>
                  </button>
                </div>
                <ul class="overview-list">
                  <For each={changes()}>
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
                              p.onClose({ restoreFocus: false });
                            }}
                          >
                            <span class={`diff-status ${badge.cls}`} title={badge.label}>{badge.code}</span>
                            <span class="overview-row-main truncate">{file.displayPath}</span>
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

            <Show when={jobs().length > 0}>
              <section class="overview-group" data-overview-group="jobs">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Subagents / Jobs <span class="overview-count">{jobs().length}</span>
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
                            p.onClose({ restoreFocus: false });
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

            <Show when={artifacts().length > 0}>
              <section class="overview-group" data-overview-group="artifacts">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Artifacts <span class="overview-count">{artifacts().length}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={artifacts()}>
                    {(item) => (
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item={`artifact:${item.key}`}
                          onClick={() => {
                            if (item.source === "attached") p.onOpenAttachedArtifact(item.entry);
                            else p.onOpenHtmlFile(item.relPath);
                            p.onClose({ restoreFocus: false });
                          }}
                        >
                          <FileCode2 class="overview-icon" />
                          <span class="overview-row-main truncate">{item.title}</span>
                          <span class="overview-badge mono truncate">{item.subtitle}</span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>

            <Show when={surfaces().length > 0}>
              <section class="overview-group" data-overview-group="uploads">
                <div class="overview-group-head">
                  <span class="overview-group-title">
                    Uploads / Surfaces <span class="overview-count">{surfaces().length}</span>
                  </span>
                </div>
                <ul class="overview-list">
                  <For each={surfaces()}>
                    {(surface) => (
                      <li>
                        <button
                          type="button"
                          class="overview-row"
                          data-overview-item={`surface:${surface.plugin}:${surface.surface_id}`}
                          onClick={() => {
                            p.onOpenSurface(surface);
                            p.onClose({ restoreFocus: false });
                          }}
                        >
                          <Globe class="overview-icon" />
                          <span class="overview-row-main truncate">{surface.surface_id}</span>
                          <span class="overview-badge mono truncate">{surface.plugin}</span>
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
