import { createSignal, onMount, onCleanup, For, Show } from "solid-js";
import { local, persist } from "./model";
import type { PendingInterrogative } from "./bridge-contract";
type Question = {
  id: string;
  question: string;
  context?: string;
  mode: "single_select" | "multi_select" | "text";
  options?: {
    id: string;
    label: string;
    description?: string;
    justification?: string;
  }[];
  allow_free_text?: boolean;
};
type Answer = {
  question_id: string;
  selected_option_ids: string[];
  free_text: string | null;
};
type Props = {
  session: string;
  request: PendingInterrogative;
  submit: (value: unknown) => Promise<void>;
};
export function Interview(p: Props) {
  const data = p.request.payload as {
    questions?: Question[];
    clarification_options?: { label: string; id?: string }[];
    plan_text?: string;
    title?: string;
    command?: string;
    text?: string;
  };
  const list = data.questions ?? [],
    key = "interview:" + JSON.stringify([p.session, p.request.id]);
  const empty = {
    index: 0,
    answers: list.map<Answer>((q) => ({
      question_id: q.id,
      selected_option_ids: [],
      free_text: null,
    })),
  };
  const [draft, change] = createSignal(local(key, empty)),
    [error, fail] = createSignal(""),
    [pending, wait] = createSignal(false),
    [scope, setScope] = createSignal(""),
    [feedback, edit] = createSignal("");
  const i = () => draft().index,
    q = () => list[i()],
    a = () => draft().answers[i()];
  function save(value: typeof empty) {
    change(value);
    fail(persist(key, value) ? "" : "Draft storage unavailable");
  }
  function answer(patch: Partial<Answer>) {
    save({
      ...draft(),
      answers: draft().answers.map((a, j) =>
        i() === j ? { ...a, ...patch } : a,
      ),
    });
  }
  function select(n: number) {
    const option = q()?.options?.[n];
    if (!option || pending()) return;
    const selected = a().selected_option_ids;
    answer({
      selected_option_ids: selected.includes(option.id)
        ? selected.filter((x) => x !== option.id)
        : [...(q().mode === "multi_select" ? selected : []), option.id],
    });
  }
  function step(index: number) {
    save({ ...draft(), index });
  }
  async function submit(value: unknown) {
    if (pending()) return;
    wait(true);
    try {
      await p.submit(value);
      localStorage.removeItem("pt:" + key);
    } catch (e) {
      wait(false);
      fail(String(e));
    }
  }
  function next() {
    if (pending()) return;
    if (!q())
      return void submit({
        kind: "ask_user_question_answers",
        answers: draft().answers,
      });
    if (!(a().free_text?.trim() || a().selected_option_ids.length))
      return fail("Choose an option or enter an answer.");
    step(i() + 1);
  }
  function keypress(e: KeyboardEvent) {
    if (
      !list.length ||
      e.isComposing ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      document.querySelector(".overlay,.pin") ||
      document.querySelector(".interview")?.closest("[hidden]")
    )
      return;
    if ((e.target as Element).closest("textarea,input,[contenteditable=true]"))
      return;
    if (e.key === "Enter") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (!(e.target as Element).closest("button")) {
        e.preventDefault();
        next();
      }
    }
    if (!e.repeat && /^[1-9]$/.test(e.key)) select(Number(e.key) - 1);
  }
  onMount(() => {
    window.addEventListener("keydown", keypress);
    onCleanup(() => window.removeEventListener("keydown", keypress));
  });
  return (
    <div class="interview scroll">
      <Show
        when={list.length}
        fallback={
          <>
            <h2>{data.title || p.request.kind.replaceAll("_", " ")}</h2>
            <pre data-origin="Request details">
              {data.plan_text || data.text || JSON.stringify(data, null, 2)}
            </pre>
            <Show when={p.request.kind === "clarification"}>
              <For each={data.clarification_options}>
                {(o) => (
                  <button
                    onClick={() =>
                      submit({
                        kind: "clarification_choice",
                        choice: o.id ?? o.label,
                      })
                    }
                  >
                    {o.label}
                  </button>
                )}
              </For>
              <textarea
                aria-label="Clarification"
                onInput={(e) => edit(e.currentTarget.value)}
              />
              <button
                disabled={!feedback().trim()}
                onClick={() =>
                  submit({ kind: "clarification_text", text: feedback() })
                }
              >
                Reply
              </button>
            </Show>
            <Show
              when={
                p.request.kind === "confirmation" ||
                p.request.kind === "capability"
              }
            >
              <For each={[false, true]}>
                {(yes) => (
                  <button
                    onClick={() =>
                      submit(
                        p.request.kind === "confirmation"
                          ? { kind: "confirmation_answer", confirmed: yes }
                          : { kind: "capability_answer", granted: yes },
                      )
                    }
                  >
                    {yes ? "Yes" : "No"}
                  </button>
                )}
              </For>
            </Show>
            <Show when={p.request.kind === "permission"}>
              <select
                aria-label="Permission scope"
                value={scope()}
                onChange={(e) => setScope(e.currentTarget.value)}
              >
                <option value="">Once</option>
                <For
                  each={[
                    "session",
                    "project_local",
                    "project",
                    "user_local",
                    "user",
                  ]}
                >
                  {(t) => <option>{t}</option>}
                </For>
              </select>
              <div class="row">
                <button
                  onClick={() =>
                    submit({ kind: "permission_answer", granted: false })
                  }
                >
                  Deny
                </button>
                <button
                  class="primary"
                  onClick={() =>
                    submit({
                      kind: "permission_answer",
                      granted: true,
                      persistence_target: scope() || null,
                    })
                  }
                >
                  Allow
                </button>
              </div>
            </Show>
            <Show when={p.request.kind === "goal_proposal"}>
              <button
                onClick={() =>
                  submit({ kind: "goal_proposal_answer", accepted: false })
                }
              >
                Decline
              </button>
              <button
                class="primary"
                onClick={() =>
                  submit({ kind: "goal_proposal_answer", accepted: true })
                }
              >
                Accept goal
              </button>
            </Show>
            <Show when={p.request.kind === "plan_handoff"}>
              <textarea
                placeholder="Feedback on the plan"
                onInput={(e) => edit(e.currentTarget.value)}
              />
              <button
                disabled={!feedback().trim()}
                onClick={() =>
                  submit({
                    kind: "plan_handoff_answer",
                    decision: { refuse: { feedback: feedback() } },
                  })
                }
              >
                Request changes
              </button>
              <For
                each={["implement_current_context", "implement_new_context"]}
              >
                {(decision) => (
                  <button
                    onClick={() =>
                      submit({ kind: "plan_handoff_answer", decision })
                    }
                  >
                    {decision.replaceAll("_", " ")}
                  </button>
                )}
              </For>
            </Show>
          </>
        }
      >
        <Show
          when={q()}
          keyed
          fallback={
            <>
              <h2>Review answers</h2>
              <For each={list}>
                {(item, index) => {
                  let r = draft().answers[index()];
                  return (
                    <button class="option" onClick={() => step(index())}>
                      <span>
                        <b>{item.question}</b>
                        <br />
                        {[
                          ...(item.options || [])
                            .filter((o) => r.selected_option_ids.includes(o.id))
                            .map((o) => o.label),
                          r.free_text,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </button>
                  );
                }}
              </For>
            </>
          }
        >
          {(item) => (
            <>
              <small>
                Question {i() + 1} of {list.length}
              </small>
              <h2>{item.question}</h2>
              <p>{item.context}</p>
              <For each={item.options}>
                {(o, n) => (
                  <button
                    class="option"
                    aria-pressed={a().selected_option_ids.includes(o.id)}
                    classList={{
                      chosen: a().selected_option_ids.includes(o.id),
                    }}
                    onClick={() => select(n())}
                  >
                    <kbd>{n() + 1}</kbd>
                    <span>
                      {o.label}
                      <small>
                        {o.description} {o.justification}
                      </small>
                    </span>
                  </button>
                )}
              </For>
              <Show when={item.mode === "text" || item.allow_free_text}>
                <textarea
                  aria-label="Your answer"
                  value={a().free_text || ""}
                  onInput={(e) => answer({ free_text: e.currentTarget.value })}
                />
              </Show>
            </>
          )}
        </Show>
        <div class="row">
          <button
            disabled={i() === 0 || pending()}
            onClick={() => step(i() - 1)}
          >
            Previous
          </button>
          <span class="fill" />
          <button class="primary" disabled={pending()} onClick={next}>
            {!q()
              ? "Submit answers"
              : i() === list.length - 1
                ? "Review answers"
                : "Next"}
          </button>
        </div>
      </Show>
      <div class="error">{error()}</div>
      <button disabled={pending()} onClick={() => submit({ kind: "cancel" })}>
        Cancel request
      </button>
    </div>
  );
}
