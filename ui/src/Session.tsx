import { createSignal, onCleanup, Show, ErrorBoundary } from "solid-js";
import type { Live } from "./live";
import type { StripActions } from "./Workbench";
import type { Pane } from "./model";
import type { Rpc } from "./transport";
import { registerCommandHandlers } from "./keys";
import { Composer } from "./Composer";
import { SessionFooter } from "./Controls";
import { Transcript } from "./Transcript";
import { Interview } from "./Interview";
import { Document } from "./Documents";
export function SessionPane(p: {
  client: Live;
  id: string;
  pane: Pane;
  api: () => StripActions;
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
    const openPopup = (kind: "facet" | "model" | "settings") => {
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
        mcpMenu: () => {
          openPopup("settings");
        },
        annotate: () => {
          window.dispatchEvent(new CustomEvent("pt-point"));
        },
      }),
    );
  }
  const [browse, toggle] = createSignal(false),
    [resuming, setResuming] = createSignal(false),
    [resumeError, setResumeError] = createSignal("");
  const stopped = () => c.summary(session_key)?.lifecycle === "stopped";
  async function resumeStopped() {
    const summary = c.summary(session_key);
    if (!summary || !c.resume || resuming()) return;
    setResuming(true);
    setResumeError("");
    try {
      await c.resume(summary.host_id, summary.session_id);
      await c.refresh(session_key);
    } catch (e) {
      setResumeError(String(e));
    } finally {
      setResuming(false);
    }
  }
  return (
    <ErrorBoundary
      fallback={(e, retry) => (
        <div class="document error">
          {String(e)}
          <button onClick={retry}>Retry</button>
        </div>
      )}
    >
      <Show
        when={c.view(session_key)}
        fallback={<div class="document">Loading session…</div>}
      >
        {(v) => (
          <Show
            when={p.pane.kind === "conversation"}
            fallback={<Document client={c} view={v()} pane={p.pane} api={p.api} />}
          >
            <div class="chat">
              <Show when={stopped()}>
                <div class="stopped-banner">
                  <span>Session stopped</span>
                  <button
                    class="primary"
                    disabled={resuming() || !c.resume}
                    onClick={() => void resumeStopped()}
                  >
                    Resume
                  </button>
                  <Show when={resumeError()}>
                    <small class="error">{resumeError()}</small>
                  </Show>
                </div>
              </Show>
              <Show when={v().interrogatives[0]}>
                {(q) => (
                  <button class="gold" onClick={() => toggle(!browse())}>
                    {browse() ? "Return to request" : "View conversation"} ·{" "}
                    {q().kind.replaceAll("_", " ")}
                  </button>
                )}
              </Show>
              <Show
                when={!browse() && v().interrogatives[0]}
                keyed
                fallback={
                  <>
                    <Show when={v().fyi_updates.at(-1)}>
                      {(f) => (
                        <div class="fyi-banner muted note" data-fyi-banner>
                          {f()}
                        </div>
                      )}
                    </Show>
                    <Transcript
                      sessionKey={session_key}
                      items={v().transcript}
                      onResolveFileLink={async ({
                        candidate,
                        turnIndex,
                        promptId,
                      }) => {
                        try {
                          const summary = c.summary(session_key);
                          const isDraft = session_key.startsWith("new:");
                          const res = await c.call({
                            type: "resolve_transcript_paths",
                            ...(isDraft
                              ? {
                                  host_id: summary?.host_id ?? "local",
                                  project_root:
                                    v().header.project_cwd ||
                                    v().header.cwd ||
                                    summary?.project_path,
                                }
                              : { session_key }),
                            turn_index: turnIndex,
                            prompt_id: promptId,
                            candidates: [candidate],
                          });
                          const best = res.matches[0]?.best;
                          if (best) {
                            p.api().openFile(best.rel_path, {
                              line: best.line ?? undefined,
                            });
                          }
                        } catch {
                          // Ignore unresolvable or remote-unsupported links silently in E2.
                        }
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
                        <button onClick={() => c.older(session_key)}>
                          Load older history
                        </button>
                      </Show>
                    </Transcript>
                    <Composer view={v()} client={c} api={p.api} />
                    <SessionFooter
                      view={v()}
                      call={footerCall}
                      warmCache={() => c.summary(session_key)?.warm_cache}
                    />
                  </>
                }
              >
                {(q) => (
                  <Interview
                    session={session_key}
                    request={q}
                    contextClearDisabled={v().catalog?.context_clear_disabled}
                    saveDraft={(value) => {
                      void c
                        .putStore(
                          "interview_drafts",
                          session_key + ":" + q.id,
                          value,
                        )
                        .catch(() => {});
                    }}
                    submit={async (response) => {
                      const ack = await c.call({
                        type: "respond_interrogative",
                        session_key,
                        interrogative_id: q.id,
                        response,
                      });
                      if (!ack.applied)
                        throw Error("Response not acknowledged");
                    }}
                  />
                )}
              </Show>
            </div>
          </Show>
        )}
      </Show>
    </ErrorBoundary>
  );
}
