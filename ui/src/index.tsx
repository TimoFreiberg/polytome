import { render } from "solid-js/web";
import { Shell } from "./Shell";
import "./style.css";
import { ErrorBoundary, Show } from "solid-js";
import { ArrowUp, ChevronRight, MousePointer2 } from "lucide-solid";
import { DiagnosticErrorFallback } from "./DiagnosticErrorFallback";
import { local } from "./model";
const root = document.getElementById("app")!;
import { live } from "./live";
import { SessionPane } from "./Session";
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
              <div class="chat">
                <div class="thread scroll">
                  <div class="prose">
                    <div class="operator">{s.prompt}</div>
                    <Show when={s.answer}>
                      <div class="duration">
                        <ChevronRight />
                        Worked for 2m 14s
                      </div>
                      <p>{s.answer}</p>
                    </Show>
                  </div>
                </div>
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
    const client = await live();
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
          <>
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
            <Show when={client.failure()}>
              <div role="alert" class="toast error">
                {client.failure()}
                <button onClick={() => location.reload()}>Reconnect</button>
              </div>
            </Show>
          </>
        </ErrorBoundary>
      ),
      root,
    );
  }
}
void start().catch((e) => {
  root.textContent = String(e);
});
