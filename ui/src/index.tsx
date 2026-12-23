import { render } from "solid-js/web";
import { Shell } from "./Shell";
import "./style.css";
import { ErrorBoundary, Show } from "solid-js";
import { ArrowUp, ChevronRight, Folder, MousePointer2 } from "lucide-solid";
import { DiagnosticErrorFallback } from "./DiagnosticErrorFallback";
import { local } from "./model";
const root = document.getElementById("app")!;
import { live } from "./live";
import { SessionPane } from "./Session";

function initialBootVariant(): "dark" | "light" {
  const raw = local<unknown>("theme-variant", "auto");
  const pref = typeof raw === "string" ? raw.toLowerCase() : "auto";
  if (pref === "light" || pref === "dark") return pref;
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: light)").matches
  ) {
    return "light";
  }
  return "dark";
}

function AppBootSkeleton() {
  return (
    <div
      class="shell boot-skeleton"
      data-boot-skeleton
      data-variant={initialBootVariant()}
      role="status"
      aria-label="Loading Polytome"
    >
      <aside class="sidebar boot-skeleton-sidebar" aria-hidden="true">
        <div class="sidebar-drag" />
        <div class="pt-skeleton pt-skeleton-btn" />
        <div class="pt-skeleton pt-skeleton-btn" />
        <div class="boot-skeleton-group">
          <div class="pt-skeleton pt-skeleton-heading" />
          <div class="pt-skeleton pt-skeleton-row" />
          <div class="pt-skeleton pt-skeleton-row is-short" />
          <div class="pt-skeleton pt-skeleton-row" />
        </div>
        <div class="boot-skeleton-group">
          <div class="pt-skeleton pt-skeleton-heading" />
          <div class="pt-skeleton pt-skeleton-row is-short" />
          <div class="pt-skeleton pt-skeleton-row" />
        </div>
      </aside>
      <div class="boot-skeleton-main" aria-hidden="true">
        <div class="boot-skeleton-topbar">
          <div class="pt-skeleton pt-skeleton-title" />
        </div>
        <div class="boot-skeleton-body">
          <div class="pt-skeleton pt-skeleton-card is-user" />
          <div class="pt-skeleton pt-skeleton-line" />
          <div class="pt-skeleton pt-skeleton-line is-medium" />
          <div class="pt-skeleton pt-skeleton-line is-short" />
        </div>
        <div class="boot-skeleton-composer">
          <div class="pt-skeleton pt-skeleton-compose-box" />
        </div>
      </div>
    </div>
  );
}

async function start() {
  if (import.meta.env.DEV && location.search === "?demo") {
    const { demo } = await import("./demo");
    render(
      () => (
        <ErrorBoundary
          fallback={(err, reset) => (
            <DiagnosticErrorFallback
              error={err}
              reset={reset}
              context={{
                scope: "app",
                sessionKey: local("last", "") || undefined,
              }}
            />
          )}
        >
          <Shell
            client={demo()}
            render={(s, x) =>
              x.kind === "conversation" ? (
                <div
                  class="chat"
                  classList={{ "is-empty-session": !s.prompt && !s.answer }}
                  data-empty-session={!s.prompt && !s.answer ? "true" : undefined}
                >
                  <div class="chat-stage">
                    <Show
                      when={s.prompt || s.answer}
                      fallback={
                        <div
                          class="empty-session-landing"
                          data-empty-session-landing
                        >
                          <div class="empty-session-badge">
                            <Folder />
                            <span class="empty-session-project">{s.project}</span>
                            <span class="empty-session-host">
                              {s.host && s.host !== "local"
                                ? `SSH · ${s.host}`
                                : "Local"}
                            </span>
                          </div>
                          <p class="empty-session-hint">
                            Start a conversation in {s.project}
                          </p>
                        </div>
                      }
                    >
                      <div class="thread scroll">
                        <div class="prose">
                          <Show when={s.prompt}>
                            <div class="operator">{s.prompt}</div>
                          </Show>
                          <Show when={s.answer}>
                            <div class="duration">
                              <ChevronRight />
                              Worked for 2m 14s
                            </div>
                            <p>{s.answer}</p>
                          </Show>
                        </div>
                      </div>
                    </Show>
                    <div class="compose-wrap">
                      <div class="compose">
                        <textarea
                          data-composer
                          placeholder="Message session…"
                          aria-label="Message session"
                        />
                        <div class="row">
                          <MousePointer2 />
                          GPT-6.1 · High
                          <span class="fill" />
                          <button class="primary" title="Fixture" disabled>
                            <ArrowUp />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <pre>{x.body}</pre>
              )
            }
          />
        </ErrorBoundary>
      ),
      root,
    );
  } else {
    const disposeBootSkeleton = render(() => <AppBootSkeleton />, root);
    let client: Awaited<ReturnType<typeof live>>;
    try {
      client = await live();
    } catch (e) {
      disposeBootSkeleton();
      root.replaceChildren();
      throw e;
    }
    disposeBootSkeleton();
    root.replaceChildren();
    render(
      () => (
        <ErrorBoundary
          fallback={(err, reset) => (
            <DiagnosticErrorFallback
              error={err}
              reset={reset}
              context={{
                scope: "app",
                sessionKey: local("last", "") || undefined,
                hostStates: (client.hosts?.() ?? []).map((h) => ({
                  host_id: h.host_id,
                  connection_state: h.connection_state,
                })),
              }}
            />
          )}
        >
          <Shell
            client={client}
            render={(session, pane, api, opts) => (
              <SessionPane
                client={client}
                id={session.id}
                pane={pane}
                api={api}
                active={opts?.active}
                autoResumeSeq={opts?.autoResumeSeq}
              />
            )}
          />
        </ErrorBoundary>
      ),
      root,
    );
  }
}
void start().catch((e) => {
  root.replaceChildren();
  render(
    () => (
      <DiagnosticErrorFallback
        error={e}
        reset={() => window.location.reload()}
        context={{
          scope: "app",
          sessionKey: local("last", "") || undefined,
        }}
      />
    ),
    root,
  );
});
