import { render } from "solid-js/web";
import { Shell } from "./Shell";
import "./style.css";
import { Show } from "solid-js";
import { ArrowUp, ChevronRight, MousePointer2 } from "lucide-solid";
const root = document.getElementById("app")!;
async function start() {
  if (import.meta.env.DEV && location.search === "?demo") {
    const { demo } = await import("./demo");
    render(
      () => (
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
      ),
      root,
    );
  } else root.textContent = "Connect to the desktop or headless host.";
}
void start();
