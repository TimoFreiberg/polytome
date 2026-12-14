import { createSignal, onCleanup, Show, For, ErrorBoundary } from "solid-js";
import type { Live } from "./live";
import type { StripActions } from "./Strip";
import type { Pane } from "./model";
import { Composer } from "./Composer";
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
  if (p.pane.id === "chat") onCleanup(c.subscribe(session_key));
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
            fallback={<Document client={c} view={v()} pane={p.pane} />}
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
                    <Transcript
                      items={v().transcript}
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
                    <For each={v().fyi_updates}>
                      {(f) => <div class="muted note">{f}</div>}
                    </For>
                    <Composer view={v()} client={c} api={p.api} />
                    <div class="foot row">
                      <span>{v().header.active_facet}</span>
                      <span>{v().header.permission_monitor}</span>
                      <span class="fill" />
                      <Show when={v().header.context_usage}>
                        {(usage) => (
                          <span>
                            {Math.round(
                              100 *
                                (1 -
                                  usage().used_tokens /
                                    (usage().effective_limit_tokens ||
                                      usage().limit_tokens)),
                            )}
                            % left
                          </span>
                        )}
                      </Show>
                    </div>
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
