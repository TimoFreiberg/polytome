import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
  ErrorBoundary,
} from "solid-js";
import {
  ChevronDown,
  CircleAlert,
  Folder,
  LoaderCircle,
  PowerOff,
  Upload,
} from "lucide-solid";
import { useSessionEvidence } from "./sessionEvidence";
import type { Live } from "./live";
import type { StripActions } from "./Workbench";
import type { LoadOlderHistoryStatus, Pane } from "./model";
import type { Rpc } from "./transport";
import { registerCommandHandlers } from "./keys";
import { shouldAutoPageOlderHistory } from "./historyPaging";
import { hasDraggedFiles } from "./imageAttachments";
import { Composer } from "./Composer";
import { Transcript } from "./Transcript";
import { openResolvedFileLink } from "./Documents";
import { fsTarget } from "./FileTree";
import { fileUriPath } from "./links";
import { normalizeRepoPath } from "./MarkdownView";
import { Interview } from "./Interview";
import { interviewRequestFingerprint } from "./drafts";
import { Document } from "./Documents";
import { OverviewPopover } from "./OverviewPopover";
import { TodoBar } from "./TodoBar";
import { SshHelperBanner } from "./SshHelperBanner";
import { DiagnosticErrorFallback } from "./DiagnosticErrorFallback";
import { formatError } from "./formatError";

const inFlightResumes = new WeakMap<Live, Map<string, Promise<void>>>();

const [overviewPrefs, setOverviewPrefs] = createSignal<
  Record<string, boolean | undefined>
>({});

function getOverviewPref(sessionKey: string): boolean | undefined {
  return overviewPrefs()[sessionKey];
}

function setOverviewPref(sessionKey: string, value: boolean | undefined) {
  setOverviewPrefs((prev) => {
    if (prev[sessionKey] === value) return prev;
    return { ...prev, [sessionKey]: value };
  });
}
function SessionSkeleton() {
  return (
    <div
      class="session-skeleton"
      data-session-skeleton
      role="status"
      aria-label="Loading session"
    >
      <div class="session-skeleton-thread" aria-hidden="true">
        <div class="pt-skeleton pt-skeleton-card is-user" />
        <div class="pt-skeleton pt-skeleton-line" />
        <div class="pt-skeleton pt-skeleton-line is-medium" />
        <div class="pt-skeleton pt-skeleton-line is-short" />
      </div>
      <div class="session-skeleton-composer" aria-hidden="true">
        <div class="pt-skeleton pt-skeleton-compose-box" />
      </div>
    </div>
  );
}
export function SessionPane(p: {
  client: Live;
  id: string;
  pane: Pane;
  api: () => StripActions;
  active?: () => boolean;
  autoResumeSeq?: () => number;
}) {
  const c = p.client,
    session_key = p.id;
  const footerCall: Rpc = (async (req: Record<string, unknown>) => {
    if (session_key.startsWith("new:")) {
      if (req.type === "set_model") {
        c.setDraftControl(session_key, {
          model: String(req.model ?? ""),
          reasoning_effort:
            req.reasoning_effort === undefined
              ? undefined
              : (req.reasoning_effort as string | null),
        });
        return { applied: true };
      }
      if (req.type === "set_facet") {
        c.setDraftControl(session_key, { facet: String(req.facet ?? "") });
        return { applied: true };
      }
      if (req.type === "set_title") {
        c.setDraftControl(session_key, {
          title: (req.title as string | null) ?? null,
        });
        return { applied: true };
      }
      throw Error("Send a first prompt to start this session before changing runtime daemon settings.");
    }
    return c.call(req as never);
  }) as Rpc;
  if (p.pane.id === "chat") {
    onCleanup(c.subscribe(session_key));
    const openPopup = (kind: "facet" | "model") => {
      window.dispatchEvent(
        new CustomEvent("pt-session-popup", {
          detail: { session_key, kind, toggle: true },
        }),
      );
    };
    onCleanup(
      registerCommandHandlers({
        facetMenu: () => {
          openPopup("facet");
        },
        modelMenu: () => {
          openPopup("model");
        },
        annotate: () => {
          window.dispatchEvent(new CustomEvent("pt-point"));
        },
      }),
    );
  }
  const [resuming, setResuming] = createSignal(false),
    [resumeError, setResumeError] = createSignal(""),
    [dropOverlay, setDropOverlay] = createSignal(false),
    [loadingOlderHistory, setLoadingOlderHistory] = createSignal(false),
    [olderHistoryBarEl, setOlderHistoryBarEl] = createSignal<
      HTMLDivElement | undefined
    >();
  let olderHistoryAutoTimer: number | undefined;

  function clearOlderHistoryAutoTimer() {
    if (olderHistoryAutoTimer !== undefined) {
      window.clearTimeout(olderHistoryAutoTimer);
      olderHistoryAutoTimer = undefined;
    }
  }

  const isLoadingOlderHistory = () =>
    Boolean(c.olderHistoryLoading?.(session_key)) || loadingOlderHistory();
  const olderHistoryErrorMsg = () => c.olderHistoryError?.(session_key) ?? "";

  async function triggerLoadOlderHistory(): Promise<LoadOlderHistoryStatus> {
    clearOlderHistoryAutoTimer();
    const view = c.view(session_key);
    if (!view?.has_older_history || !view.oldest_history_token) {
      return "exhausted";
    }
    if (isLoadingOlderHistory()) {
      return await c.loadOlderHistory(session_key);
    }
    setLoadingOlderHistory(true);
    window.dispatchEvent(
      new CustomEvent("pt-prepare-history-prepend", {
        detail: { session_key },
      }),
    );
    try {
      return await c.loadOlderHistory(session_key);
    } finally {
      if (!sessionDisposed) setLoadingOlderHistory(false);
    }
  }

  createEffect(() => {
    const barEl = olderHistoryBarEl();
    const stage = chatStageEl();
    if (!barEl) return;
    const threadEl =
      barEl.closest<HTMLElement>(".thread") ??
      stage?.querySelector<HTMLElement>(".thread") ??
      null;
    if (!threadEl) return;
    let lastScrollTop = threadEl.scrollTop;
    const onScroll = () => {
      const nextScrollTop = threadEl.scrollTop;
      const prevScrollTop = lastScrollTop;
      lastScrollTop = nextScrollTop;
      if (
        !shouldAutoPageOlderHistory({
          scrollTop: nextScrollTop,
          prevScrollTop,
          scrollHeight: threadEl.scrollHeight,
          clientHeight: threadEl.clientHeight,
          requireUpwardScroll: false,
        }) ||
        nextScrollTop > prevScrollTop + 0.5
      ) {
        clearOlderHistoryAutoTimer();
        return;
      }
      if (nextScrollTop >= prevScrollTop - 0.5) {
        return;
      }
      const view = c.view(session_key);
      if (
        !view?.has_older_history ||
        !view.oldest_history_token ||
        isLoadingOlderHistory() ||
        olderHistoryErrorMsg()
      ) {
        return;
      }
      if (olderHistoryAutoTimer !== undefined) return;
      olderHistoryAutoTimer = window.setTimeout(() => {
        olderHistoryAutoTimer = undefined;
        if (
          sessionDisposed ||
          !shouldAutoPageOlderHistory({
            scrollTop: threadEl.scrollTop,
            prevScrollTop: threadEl.scrollTop,
            scrollHeight: threadEl.scrollHeight,
            clientHeight: threadEl.clientHeight,
            requireUpwardScroll: false,
          })
        ) {
          return;
        }
        const latest = c.view(session_key);
        if (
          !latest?.has_older_history ||
          !latest.oldest_history_token ||
          isLoadingOlderHistory() ||
          olderHistoryErrorMsg()
        ) {
          return;
        }
        void triggerLoadOlderHistory();
      }, 120);
    };
    threadEl.addEventListener("scroll", onScroll, { passive: true });
    onCleanup(() => {
      clearOlderHistoryAutoTimer();
      threadEl.removeEventListener("scroll", onScroll);
    });
  });
  const hasSubagent = createMemo(() => {
    const jobs = c.view(session_key)?.attached.jobs ?? [];
    return jobs.some((j) => j.job_kind === "subagent");
  });
  const overviewOpen = createMemo(() => {
    const pref = getOverviewPref(session_key);
    if (pref !== undefined) return pref;
    return hasSubagent();
  });
  let composerDropHandler: ((e: DragEvent) => Promise<void>) | null = null;
  let dragDepth = 0;

  function resetDropOverlay() {
    dragDepth = 0;
    setDropOverlay(false);
  }

  function bindChatDropZone(el: HTMLDivElement) {
    const onDragEnterCapture = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      dragDepth += 1;
      setDropOverlay(true);
    };
    const onDragOverCapture = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      if (!dropOverlay()) setDropOverlay(true);
    };
    const onDragLeaveCapture = (e: DragEvent) => {
      if (!hasDraggedFiles(e.dataTransfer) && dragDepth === 0) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropOverlay(false);
    };
    const onDropCapture = () => {
      resetDropOverlay();
    };
    const onDropBubble = (e: DragEvent) => {
      resetDropOverlay();
      if (e.defaultPrevented || !hasDraggedFiles(e.dataTransfer)) return;
      if (composerDropHandler && !c.view(session_key)?.interrogatives[0]) {
        void composerDropHandler(e);
      } else {
        e.preventDefault();
      }
    };
    el.addEventListener("dragenter", onDragEnterCapture, true);
    el.addEventListener("dragover", onDragOverCapture, true);
    el.addEventListener("dragleave", onDragLeaveCapture, true);
    el.addEventListener("drop", onDropCapture, true);
    el.addEventListener("drop", onDropBubble, false);
    window.addEventListener("blur", resetDropOverlay);
    window.addEventListener("dragend", resetDropOverlay);
    onCleanup(() => {
      el.removeEventListener("dragenter", onDragEnterCapture, true);
      el.removeEventListener("dragover", onDragOverCapture, true);
      el.removeEventListener("dragleave", onDragLeaveCapture, true);
      el.removeEventListener("drop", onDropCapture, true);
      el.removeEventListener("drop", onDropBubble, false);
      window.removeEventListener("blur", resetDropOverlay);
      window.removeEventListener("dragend", resetDropOverlay);
      resetDropOverlay();
    });
  }

  const [chatStageEl, setChatStageEl] = createSignal<HTMLDivElement | undefined>();

  createEffect(() => {
    const stage = chatStageEl();
    if (!stage || !overviewOpen()) {
      stage?.style.removeProperty("--pt-find-bar-bottom");
      return;
    }
    let observedFindBar: HTMLElement | null = null;
    let observedThreadWrap: HTMLElement | null = null;
    let observedBannerEls: Element[] = [];
    const updateOverviewBounds = () => {
      const composer = stage.querySelector(".compose-wrap");
      const stageRect = stage.getBoundingClientRect();
      const bottom = composer ? Math.ceil(stageRect.bottom - composer.getBoundingClientRect().top) : 0;
      stage.style.setProperty("--overview-bottom", `${bottom + 8}px`);
      const findBar = stage.querySelector<HTMLElement>("[data-find-bar]");
      if (!findBar) {
        stage.style.removeProperty("--pt-find-bar-bottom");
        return;
      }
      const findRect = findBar.getBoundingClientRect();
      const offset = Math.max(
        0,
        Math.ceil(findRect.bottom - stageRect.top) + 8,
      );
      stage.style.setProperty("--pt-find-bar-bottom", `${offset}px`);
    };
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => updateOverviewBounds())
        : null;
    const threadWrapMo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => syncObserved())
        : null;
    const syncObserved = () => {
      const nextThreadWrap = stage.querySelector<HTMLElement>(".thread-wrap");
      if (nextThreadWrap !== observedThreadWrap) {
        if (ro && observedThreadWrap) ro.unobserve(observedThreadWrap);
        threadWrapMo?.disconnect();
        observedThreadWrap = nextThreadWrap;
        if (observedThreadWrap) {
          ro?.observe(observedThreadWrap);
          threadWrapMo?.observe(observedThreadWrap, { childList: true });
        }
      }
      if (ro) {
        if (observedFindBar) ro.unobserve(observedFindBar);
        for (const el of observedBannerEls) ro.unobserve(el);
        observedFindBar = stage.querySelector<HTMLElement>("[data-find-bar]");
        observedBannerEls = Array.from(
          stage.querySelectorAll(".stopped-banner, .fyi-banner, .compose-wrap"),
        );
        if (observedFindBar) ro.observe(observedFindBar);
        for (const el of observedBannerEls) ro.observe(el);
      }
      updateOverviewBounds();
    };
    ro?.observe(stage);
    const stageMo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => syncObserved())
        : null;
    stageMo?.observe(stage, { childList: true });
    syncObserved();
    onCleanup(() => {
      stageMo?.disconnect();
      threadWrapMo?.disconnect();
      ro?.disconnect();
      stage.style.removeProperty("--overview-bottom");
      stage.style.removeProperty("--pt-find-bar-bottom");
    });
  });

  function setOverview(next: boolean, restoreFocus = false) {
    setOverviewPref(session_key, next);
    if (next) {
      requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(
            '[data-pane="chat"] [data-overview-popover]',
          )
          ?.focus({ preventScroll: true });
      });
    } else if (restoreFocus) {
      requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(
            '[data-pane="chat"] [data-overview-trigger]',
          )
          ?.focus();
      });
    }
  }

  if (p.pane.id === "chat") {
    createEffect(() => {
      if (hasSubagent() && getOverviewPref(session_key) === undefined) {
        setOverviewPref(session_key, true);
      }
    });
    createEffect(() => {
      window.dispatchEvent(
        new CustomEvent("pt-session-overview-state", {
          detail: { session_key, open: overviewOpen() },
        }),
      );
    });
    const onOverviewEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          session_key?: string;
          open?: boolean;
          toggle?: boolean;
        }>
      ).detail;
      if (detail?.session_key && detail.session_key !== session_key) return;
      const next = detail?.toggle
        ? !overviewOpen()
        : Boolean(detail?.open ?? !overviewOpen());
      setOverview(next, !next);
    };
    window.addEventListener("pt-session-overview", onOverviewEvent);
    onCleanup(() => {
      window.removeEventListener("pt-session-overview", onOverviewEvent);
    });
  }
  const stopped = () => c.summary(session_key)?.lifecycle === "stopped";
  const sessionHost = createMemo(() => {
    const hostId = c.summary(session_key)?.host_id;
    if (!hostId || hostId === "local") return undefined;
    return c.hosts?.().find((h) => h.host_id === hostId);
  });

  const evidence = p.pane.kind === "conversation"
    ? useSessionEvidence(c, session_key)
    : undefined;

  const linkOrigin = createMemo(() => {
    const view = c.view(session_key);
    const summary = c.summary(session_key);
    return {
      host: summary?.host_id ?? "local",
      root: summary?.project_path,
      path: view?.header.project_cwd || view?.header.cwd || summary?.project_path,
    };
  }, undefined, {
    equals: (a, b) => a?.host === b.host && a.root === b.root && a.path === b.path,
  });

  async function resolveAndOpenFileLink(opts: {
    candidate: string;
    turnIndex?: number;
    promptId?: string;
    fallbackRelPath?: string;
  }) {
    const api = p.api();
    const origin = linkOrigin();
    const projectPath = origin.path;
    const current = () =>
      !sessionDisposed && p.id === session_key && p.api() === api && linkOrigin() === origin;
    const isDraft = session_key.startsWith("new:");
    try {
      const res = await c.call({
        type: "resolve_transcript_paths",
        ...(isDraft
          ? {
              host_id: origin.host,
              project_root: projectPath,
            }
          : { session_key }),
        turn_index: opts.turnIndex,
        prompt_id: opts.promptId,
        candidates: [opts.candidate],
      });
      if (!current()) return;
      if (
        !openResolvedFileLink(res.matches[0], api.openFile, projectPath) &&
        opts.fallbackRelPath
      ) {
        api.openFile(opts.fallbackRelPath);
      }
    } catch {
      if (current() && opts.fallbackRelPath) api.openFile(opts.fallbackRelPath);
    }
  }

  let sessionDisposed = false;
  onCleanup(() => {
    sessionDisposed = true;
  });

  async function resumeStopped() {
    const summary = c.summary(session_key);
    if (!summary || !c.resume || resuming()) return;
    let clientMap = inFlightResumes.get(c);
    if (!clientMap) {
      clientMap = new Map();
      inFlightResumes.set(c, clientMap);
    }
    const existing = clientMap.get(session_key);
    if (existing) {
      setResuming(true);
      setResumeError("");
      try {
        await existing;
      } catch (e) {
        if (!sessionDisposed) {
          setResumeError(formatError(e, "Failed to resume session."));
        }
      } finally {
        if (!sessionDisposed) setResuming(false);
      }
      return;
    }
    setResuming(true);
    setResumeError("");
    const op = (async () => {
      await c.resume!(summary.host_id, summary.session_id);
      await c.refresh(session_key);
    })();
    clientMap.set(session_key, op);
    try {
      await op;
    } catch (e) {
      if (!sessionDisposed) {
        setResumeError(formatError(e, "Failed to resume session."));
      }
    } finally {
      if (clientMap.get(session_key) === op) {
        clientMap.delete(session_key);
      }
      if (!sessionDisposed) setResuming(false);
    }
  }

  let handledAutoResumeSeq = 0;
  createEffect(() => {
    if (p.pane.kind !== "conversation" || session_key.startsWith("new:")) return;
    const seq = p.autoResumeSeq?.() ?? 0;
    if (!seq || seq === handledAutoResumeSeq) return;
    const summary = c.summary(session_key);
    if (!summary) return;
    handledAutoResumeSeq = seq;
    if (summary.lifecycle !== "stopped") return;
    if (
      resuming() ||
      !c.resume ||
      c.archived().some((a) => a.id === session_key)
    ) {
      return;
    }
    void resumeStopped();
  });
  return (
    <ErrorBoundary
      fallback={(e, retry) => (
        <DiagnosticErrorFallback
          error={e}
          reset={retry}
          context={{
            scope: "pane",
            sessionKey: session_key,
            hostStates: (c.hosts?.() ?? []).map((h) => ({
              host_id: h.host_id,
              connection_state: h.connection_state,
            })),
          }}
        />
      )}
    >
      <Show
        when={c.view(session_key)}
        fallback={<SessionSkeleton />}
      >
        {(v) => {
          const isEmptySession = () =>
            v().transcript.length === 0 &&
            !v().has_older_history &&
            !v().interrogatives[0];
          const landingMeta = () => {
            const sum = c.summary(session_key);
            const path =
              sum?.project_path ||
              v().header.project_cwd ||
              v().header.cwd ||
              "";
            const name =
              sum?.project_name ||
              path.split("/").filter(Boolean).at(-1) ||
              path ||
              "Project";
            const hostId = sum?.host_id || "local";
            const remoteHostShort =
              sum?.remote_host_label ||
              (hostId.startsWith("ssh:") ? hostId.slice(4) : "");
            const hostLabel =
              hostId === "local"
                ? "Local"
                : `SSH · ${remoteHostShort}`;
            return {
              path,
              name,
              hostLabel,
              remoteHostShort,
              isRemote: hostId !== "local",
            };
          };
          const isDraftEmptyLanding = () =>
            isEmptySession() &&
            c.isDraft(session_key) &&
            Boolean(landingMeta().path || landingMeta().name);
          return (
          <Show
            when={p.pane.kind === "conversation"}
            fallback={
              <Document
                client={c}
                view={v()}
                pane={p.pane}
                api={p.api}
                active={p.active}
              />
            }
          >
            <div
              class="chat"
              classList={{ "is-empty-session": isEmptySession() }}
              data-empty-session={isEmptySession() ? "true" : undefined}
              ref={bindChatDropZone}
            >
              <Show when={dropOverlay()}>
                <div
                  class="chat-drop-overlay"
                  data-drop-overlay
                  ref={(el) => {
                    el.inert = true;
                    el.setAttribute("inert", "");
                  }}
                  aria-hidden="true"
                >
                  <div class="chat-drop-card">
                    <div class="chat-drop-icon">
                      <Upload size={22} />
                    </div>
                    <div class="chat-drop-title">Drop files or images to attach</div>
                    <div class="chat-drop-subtitle">
                      Images and text files will be added to your prompt
                    </div>
                  </div>
                </div>
              </Show>
              <div
                ref={setChatStageEl}
                class="chat-stage"
                classList={{ "has-overview-open": overviewOpen() }}
              >
              <OverviewPopover
                open={overviewOpen()}
                view={v()}
                evidence={evidence?.entries() ?? []}
                projectPath={
                  v().header.project_cwd ||
                  v().header.cwd ||
                  c.summary(session_key)?.project_path
                }
                onClose={(opts) => setOverview(false, !!opts?.restoreFocus)}
                onOpenChangeFile={(file) => {
                  void resolveAndOpenFileLink({
                    candidate: file.absPath,
                    fallbackRelPath: file.relPath,
                  });
                }}
                onOpenDiff={({ paths, workspace }) => {
                  p.api().openDiff({
                    filterPaths: paths,
                    filterBanner: "Working copy · may include other edits",
                    workspace,
                    turnScope: "agent_all",
                  });
                }}
                onOpenJob={(job) => {
                  p.api().open({
                    id: "job:" + job.handle,
                    kind: job.job_kind === "subagent" ? "agent" : "job",
                    title: job.label || job.handle,
                  });
                }}
                onOpenPlan={() => {
                  p.api().open({
                    id: "plan",
                    kind: "plan",
                    title: "Plan",
                    body: v().attached.active_plan?.content,
                  });
                }}
                onOpenAttachedArtifact={(artifact) => {
                  p.api().open({
                    id: "file:" + artifact.artifact_key,
                    kind: "artifact",
                    title: artifact.title || artifact.path,
                  });
                }}
                onOpenHtmlFile={(relPath) => {
                  p.api().openFile(relPath);
                }}
                onOpenSurface={(surface) => {
                  p.api().open({
                    id: "surface:" + surface.plugin + ":" + surface.surface_id,
                    kind: "surface",
                    title: surface.surface_id,
                  });
                }}
              />
              <Show when={stopped()}>
                <div class="stopped-banner">
                  <Show
                    when={!resuming()}
                    fallback={
                      <>
                        <LoaderCircle
                          class="spin stopped-banner-icon"
                          aria-hidden="true"
                        />
                        <span>Starting session…</span>
                      </>
                    }
                  >
                    <Show
                      when={resumeError()}
                      fallback={
                        <PowerOff
                          class="stopped-banner-icon"
                          aria-hidden="true"
                        />
                      }
                    >
                      <CircleAlert
                        class="stopped-banner-icon error"
                        aria-hidden="true"
                      />
                    </Show>
                    <span>Session stopped</span>
                    <Show when={resumeError()}>
                      <small class="error">{resumeError()}</small>
                    </Show>
                    <Show when={c.resume}>
                      <button
                        class="primary"
                        disabled={resuming()}
                        onClick={() => void resumeStopped()}
                      >
                        {resumeError() ? "Retry" : "Resume"}
                      </button>
                    </Show>
                  </Show>
                </div>
              </Show>
              <Show when={sessionHost()}>
                {(host) => (
                  <SshHelperBanner
                    host={host()}
                    onInstall={async (hostId) => {
                      if (c.installSshHelper) {
                        await c.installSshHelper(hostId);
                      } else {
                        await c.call({ type: "install_ssh_helper", host_id: hostId });
                      }
                    }}
                    onRecheck={async (hostId) => {
                      if (c.recheckSshHelper) {
                        await c.recheckSshHelper(hostId);
                      } else {
                        await c.call({ type: "recheck_ssh_helper", host_id: hostId });
                      }
                    }}
                  />
                )}
              </Show>
              <Show when={v().fyi_updates.at(-1)}>
                {(f) => (
                  <div class="fyi-banner muted note" data-fyi-banner>
                    {f()}
                  </div>
                )}
              </Show>
              <Transcript
                onCancelCompact={(compaction_id) =>
                  c.call({ type: "cancel_compact", session_key, compaction_id })
                }
                sessionKey={session_key}
                items={v().transcript}
                relocateRoutineNotices
                subscriptionReady={
                  session_key.startsWith("new:")
                    ? true
                    : c.isSubscriptionReady
                      ? c.isSubscriptionReady(session_key)
                      : true
                }
                hasOlderHistory={Boolean(
                  v().has_older_history && v().oldest_history_token,
                )}
                olderHistoryToken={v().oldest_history_token}
                onLoadOlderHistory={() => triggerLoadOlderHistory()}
                evidence={evidence?.entries() ?? []}
                readAttachment={(artifact_id, offset) =>
                  c.call({
                    type: "read_attachment",
                    session_key,
                    artifact_id,
                    offset,
                  })
                }
                projectPath={
                  v().header.project_cwd ||
                  v().header.cwd ||
                  c.summary(session_key)?.project_path
                }
                onViewWorkingCopyDiff={({ paths, workspace, turnScope }) => {
                  p.api().openDiff({
                    filterPaths: paths,
                    filterBanner: "Working copy · may include other edits",
                    workspace,
                    turnScope,
                  });
                }}
                onResolveFileLink={(req) => resolveAndOpenFileLink(req)}
                onOpenJob={(handle) => {
                  const job = v().attached.jobs.find((j) => j.handle === handle);
                  p.api().open({
                    id: "job:" + handle,
                    kind: job?.job_kind === "subagent" ? "agent" : "job",
                    title: job?.label || handle,
                  });
                }}
                loadLocalImage={async (rawSrc) => {
                  const projectRoot = (
                    v().header.project_cwd ||
                    v().header.cwd ||
                    c.summary(session_key)?.project_path ||
                    ""
                  ).replace(/\/+$/, "");
                  const trimmed = rawSrc.trim();
                  let clean = trimmed;
                  if (/^file:/i.test(trimmed)) {
                    const parsed = fileUriPath(trimmed);
                    if (!parsed) return null;
                    clean = parsed;
                  }
                  if (projectRoot && clean.startsWith(`${projectRoot}/`)) {
                    clean = clean.slice(projectRoot.length + 1);
                  }
                  const relPath = normalizeRepoPath("", clean);
                  if (!relPath) return null;
                  try {
                    const res = await c.call({
                      type: "fs_read_image",
                      ...fsTarget(c, v()),
                      rel_path: relPath,
                    });
                    if (
                      res.mime &&
                      /^image\/(png|jpe?g|gif|webp)$/i.test(res.mime) &&
                      res.data_base64
                    ) {
                      return `data:${res.mime};base64,${res.data_base64}`;
                    }
                  } catch {
                    // Ignore missing/unreadable local image.
                  }
                  return null;
                }}
                openArtifactTicket={(path) =>
                  c.call({
                    type: "open_artifact_ticket",
                    session_key,
                    target: { kind: "file", path },
                    enable_pointing_overlay: true,
                    inline_embed: true,
                  })
                }
                revokeArtifactTicket={(sandbox_url) =>
                  void c
                    .call({ type: "revoke_artifact_ticket", sandbox_url })
                    .catch(() => {})
                }
                onOpenEmbedInSidebar={(src) => {
                  p.api().openFile(src);
                }}
                rewind={async (target_id) => {
                  await c.call({
                    type: "rewind_session",
                    session_key,
                    target_id,
                  });
                }}
              >
                <Show
                  when={v().has_older_history && v().oldest_history_token}
                >
                  <div
                    class="row load-older-bar"
                    data-load-older-bar
                    ref={(el) => {
                      setOlderHistoryBarEl(el);
                      onCleanup(() => setOlderHistoryBarEl(undefined));
                    }}
                    style={{
                      display: "flex",
                      "justify-content": "center",
                      "align-items": "center",
                      gap: "8px",
                      padding: "8px 0 12px",
                    }}
                  >
                    <Show when={!isLoadingOlderHistory() && olderHistoryErrorMsg()}>
                      {(errMsg) => (
                        <span
                          class="error"
                          role="alert"
                          data-older-history-error
                        >
                          {errMsg()}
                        </span>
                      )}
                    </Show>
                    <button
                      type="button"
                      disabled={isLoadingOlderHistory()}
                      aria-busy={isLoadingOlderHistory() ? "true" : undefined}
                      data-load-older-history=""
                      data-retry-older-history={
                        !isLoadingOlderHistory() && olderHistoryErrorMsg()
                          ? ""
                          : undefined
                      }
                      style={{
                        display: "inline-flex",
                        "align-items": "center",
                        gap: "6px",
                        "font-size": "12px",
                        padding: "5px 12px",
                      }}
                      onClick={() => void triggerLoadOlderHistory()}
                    >
                      <Show when={isLoadingOlderHistory()}>
                        <LoaderCircle class="spin" size={12} aria-hidden="true" />
                      </Show>
                      {isLoadingOlderHistory()
                        ? "Loading…"
                        : olderHistoryErrorMsg()
                          ? "Retry"
                          : "Load older history"}
                    </button>
                  </div>
                </Show>
              </Transcript>
              <TodoBar
                todos={v().attached.todos}
                turnInFlight={
                  !!c.summary(session_key)?.activity?.turn_in_flight ||
                  v().transcript.some(
                    (item) =>
                      item.kind === "turn" &&
                      item.completion.state === "in_progress",
                  )
                }
              />
              <Show when={isEmptySession()}>
                <div
                  class="empty-session-landing"
                  data-empty-session-landing
                >
                  <Show
                    when={isDraftEmptyLanding()}
                    fallback={
                      <div class="empty-session-badge">
                        <Folder aria-hidden="true" />
                        <span class="empty-session-project">
                          {landingMeta().name}
                        </span>
                        <span
                          class="empty-session-host"
                          data-remote={landingMeta().isRemote ? "true" : undefined}
                          title={landingMeta().hostLabel}
                        >
                          {landingMeta().hostLabel}
                        </span>
                      </div>
                    }
                  >
                    <div class="empty-session-badge">
                      <button
                        type="button"
                        class="empty-session-picker"
                        data-composer-project
                        aria-haspopup="dialog"
                        title={
                          (landingMeta().remoteHostShort
                            ? landingMeta().remoteHostShort + ":"
                            : "") + (landingMeta().path || landingMeta().name)
                        }
                        onClick={() =>
                          window.dispatchEvent(new Event("pt-open-project-picker"))
                        }
                      >
                        <Folder aria-hidden="true" />
                        <span class="empty-session-project truncate">
                          {landingMeta().name}
                          {landingMeta().remoteHostShort
                            ? " · " + landingMeta().remoteHostShort
                            : ""}
                        </span>
                        <ChevronDown
                          class="composer-project-chevron"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </Show>
                  <Show when={landingMeta().path}>
                    <div class="empty-session-path truncate" title={landingMeta().path}>
                      {landingMeta().path}
                    </div>
                  </Show>
                </div>
              </Show>
              <Show
                when={
                  v().interrogatives[0]
                    ? `${v().interrogatives[0].id}\0${interviewRequestFingerprint(v().interrogatives[0])}`
                    : undefined
                }
                keyed
              >
                {(_key) => {
                  const req = v().interrogatives[0];
                  if (!req) return null;
                  return (
                    <Interview
                      session={session_key}
                      request={req}
                      contextClearDisabled={
                        v().catalog?.context_clear_disabled
                      }
                      submit={async (response) => {
                        const ack = await c.call({
                          type: "respond_interrogative",
                          session_key,
                          interrogative_id: req.id,
                          response,
                        });
                        if (!ack.applied)
                          throw Error("Response not acknowledged");
                      }}
                    />
                  );
                }}
              </Show>
              <Composer
                view={v()}
                client={c}
                api={p.api}
                footerCall={footerCall}
                warmCache={() => c.summary(session_key)?.warm_cache}
                hideDraftProjectBar={isDraftEmptyLanding()}
                onRegisterDropHandler={(handler) => {
                  composerDropHandler = handler;
                }}
              />
              </div>
            </div>
          </Show>
          );
        }}
      </Show>
    </ErrorBoundary>
  );
}
