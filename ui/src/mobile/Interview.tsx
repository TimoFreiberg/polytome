import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { PendingInterrogative } from "../bridge-contract";
import { writeClipboard } from "../model";
import { formatError } from "../formatError";
import { useM } from "./ctx";
import { ReconnectBanner } from "./Reconnect";
import { renderMarkdown } from "./markdown";
import {
  allowsText,
  answerSummary,
  buildAnswersResponse,
  draftAnswersText,
  interviewQuestions,
  interviewStorageKey,
  isAnswered,
  parseProgress,
  requestRace,
  selectOption,
  splitContext,
  type InterviewProgress,
} from "./state";

function useRequest(id: string, requestId: string) {
  const m = useM();
  let last: PendingInterrogative | undefined;
  const req = createMemo(() => {
    const r = m.client.view(id)?.interrogatives.find((x) => x.id === requestId);
    if (r) last = r;
    return r ?? last;
  });
  const race = () => {
    const v = m.client.view(id);
    // Without a loaded view (cold resume while offline) assume still pending.
    if (!v) return "pending" as const;
    return requestRace(requestId, v.interrogatives, m.submitted(), m.submitting());
  };
  return { req, race };
}

function readProgress(key: string, count: number) {
  try {
    return parseProgress(localStorage.getItem(key), count);
  } catch {
    return parseProgress(null, count);
  }
}

export function InterviewScreen(p: { id: string; requestId: string }) {
  const m = useM();
  const { req, race } = useRequest(p.id, p.requestId);
  const questions = () => interviewQuestions(req());
  const key = interviewStorageKey(p.id, p.requestId);
  const [progress, setProgress] = createSignal<InterviewProgress>(
    readProgress(key, 1000),
  );
  const [error, setError] = createSignal("");
  let body!: HTMLDivElement;

  // Save progress locally per request so backing out never loses answers.
  createEffect(() => {
    const value = progress();
    if (race() !== "pending") return;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage may be unavailable.
    }
  });
  onCleanup(() => {
    if (race() === "already_answered" || race() === "submitted") {
      try {
        localStorage.removeItem(key);
      } catch {
        // Best-effort cleanup.
      }
    }
  });

  const step = () => Math.min(progress().step, Math.max(0, questions().length - 1));
  const q = () => questions()[step()];
  const answer = () => (q() ? progress().answers[q()!.id] : undefined);
  const allAnswered = () => questions().every((x) => isAnswered(x, progress().answers[x.id]));
  const total = () => questions().length;

  function update(fn: (p: InterviewProgress) => InterviewProgress) {
    setProgress((cur) => fn(cur));
  }
  function goto(stepIdx: number, reviewing = false) {
    update((cur) => ({ ...cur, step: stepIdx, reviewing }));
    body?.scrollTo?.({ top: 0 });
  }

  async function submit() {
    const r = req();
    if (!r || m.offline() || race() !== "pending") return;
    setError("");
    m.beginSubmit(r.id);
    try {
      await m.client.call({
        type: "respond_interrogative",
        session_key: p.id,
        interrogative_id: r.id,
        response: buildAnswersResponse(questions(), progress()),
      });
      m.endSubmit(r.id, true);
      try {
        localStorage.removeItem(key);
      } catch {
        // Best-effort cleanup.
      }
      m.addHistory(p.id, {
        id: r.id,
        kind: "interview",
        tone: "done",
        label: `✓ Submitted ${total()} ${total() === 1 ? "answer" : "answers"}`,
      });
      m.setJustResolved(p.id);
      m.back();
      m.toast("Submitted");
    } catch (e) {
      m.endSubmit(r.id, false);
      setError(formatError(e));
    }
  }

  const title = () => {
    if (race() === "already_answered") return "Already answered";
    if (progress().reviewing) return "Review answers";
    return `Question ${step() + 1} of ${total()}`;
  };

  return (
    <>
      <div class="top-chrome">
        <ReconnectBanner />
        <div class="nav-bar">
          <button type="button" class="icon-btn text-back" data-back onClick={() => m.back()}>
            ‹ Thread
          </button>
          <div class="nav-title-block">
            <div class="nav-title" data-interview-title>
              {title()}
            </div>
          </div>
        </div>
      </div>
      <div class="scroll-body pad" ref={body} data-interview-body>
        <Switch>
          <Match when={race() === "already_answered"}>
            <div class="inline-blocker resolved" data-already-answered>
              <div class="ib-top done">
                <span>Already answered</span>
              </div>
            </div>
            <Show when={draftAnswersText(questions(), progress())}>
              <div class="draft-copy" data-local-draft>
                <For each={questions()}>
                  {(x, i) => (
                    <Show when={answerSummary(x, progress().answers[x.id])}>
                      <div class="review-item">
                        <div class="review-item-q">
                          Q{i() + 1} · {x.question}
                        </div>
                        <div class="review-item-a">{answerSummary(x, progress().answers[x.id])}</div>
                      </div>
                    </Show>
                  )}
                </For>
              </div>
            </Show>
          </Match>
          <Match when={progress().reviewing}>
            <For each={questions()}>
              {(x, i) => (
                <div class="review-item" data-review-item>
                  <div class="review-item-head">
                    <div class="review-item-q">
                      Q{i() + 1} · {x.question}
                    </div>
                    <button type="button" class="review-item-edit" onClick={() => goto(i())}>
                      Edit
                    </button>
                  </div>
                  <div
                    class="review-item-a"
                    classList={{ missing: !isAnswered(x, progress().answers[x.id]) }}
                  >
                    {answerSummary(x, progress().answers[x.id]) || "Unanswered"}
                  </div>
                </div>
              )}
            </For>
          </Match>
          <Match when={q()}>
            {(cur) => (
              <QuestionView
                id={p.id}
                requestId={p.requestId}
                step={step()}
                total={total()}
                question={cur()}
                answer={answer()}
                onSelect={(optId) =>
                  update((s) => ({
                    ...s,
                    answers: { ...s.answers, [cur().id]: selectOption(cur(), s.answers[cur().id], optId) },
                  }))
                }
                onText={(text) =>
                  update((s) => ({
                    ...s,
                    answers: {
                      ...s.answers,
                      [cur().id]: { optionIds: s.answers[cur().id]?.optionIds ?? [], text },
                    },
                  }))
                }
              />
            )}
          </Match>
        </Switch>
        <Show when={error()}>
          <div class="sheet-error" role="alert">
            {error()}
          </div>
        </Show>
      </div>
      <div class="interview-footer" data-interview-footer>
        <Switch>
          <Match when={race() === "already_answered"}>
            <div class="btn-row">
              <Show when={draftAnswersText(questions(), progress())}>
                <button
                  type="button"
                  class="btn"
                  data-copy-draft
                  onClick={async () =>
                    m.toast(
                      (await writeClipboard(draftAnswersText(questions(), progress())))
                        ? "Copied"
                        : "Couldn't copy",
                    )
                  }
                >
                  Copy answers
                </button>
              </Show>
              <button type="button" class="btn" onClick={() => m.back()}>
                Back to thread
              </button>
            </div>
          </Match>
          <Match when={progress().reviewing}>
            <div class="btn-row">
              <button type="button" class="btn" data-iv-prev onClick={() => goto(total() - 1)}>
                Previous
              </button>
              <button
                type="button"
                class="btn ask"
                data-iv-submit
                disabled={!allAnswered() || m.offline() || race() !== "pending"}
                onClick={() => void submit()}
              >
                Submit answers
              </button>
            </div>
          </Match>
          <Match when={true}>
            <div class="btn-row">
              <button
                type="button"
                class="btn"
                data-iv-prev
                disabled={step() === 0}
                onClick={() => goto(step() - 1)}
              >
                Previous
              </button>
              <button
                type="button"
                class="btn primary"
                data-iv-next
                onClick={() => (step() < total() - 1 ? goto(step() + 1) : goto(step(), true))}
              >
                {step() < total() - 1 ? "Next" : "Review answers"}
              </button>
            </div>
          </Match>
        </Switch>
      </div>
    </>
  );
}

function QuestionView(p: {
  id: string;
  requestId: string;
  step: number;
  total: number;
  question: ReturnType<typeof interviewQuestions>[number];
  answer: { optionIds: string[]; text: string } | undefined;
  onSelect: (id: string) => void;
  onText: (text: string) => void;
}) {
  const m = useM();
  const ctx = () => splitContext(p.question.context);
  const ctxHtml = createMemo(() => {
    const blocks = renderMarkdown(ctx().first, "ctx");
    return blocks.map((b) => (b.kind === "html" ? b.html : "")).join("");
  });
  const multi = () => p.question.mode === "multi_select";
  return (
    <div data-question={p.question.id}>
      <div class="interview-q-num">
        Question {p.step + 1} of {p.total}
      </div>
      <h2 class="interview-q-title" data-question-title>
        {p.question.question}
      </h2>
      <Show when={ctx().first}>
        <div class="context-snippet" data-context-snippet>
          <div class="md" innerHTML={ctxHtml()} />
          <Show when={ctx().hasMore}>
            <button
              type="button"
              data-read-context
              onClick={() =>
                m.push({ kind: "context", id: p.id, requestId: p.requestId, question: p.step })
              }
            >
              Read full context ›
            </button>
          </Show>
        </div>
      </Show>
      <div role={multi() ? "group" : "radiogroup"}>
        <For each={p.question.options ?? []}>
          {(opt) => (
            <button
              type="button"
              class="opt-card"
              classList={{ selected: !!p.answer?.optionIds.includes(opt.id), multi: multi() }}
              role={multi() ? "checkbox" : "radio"}
              aria-checked={!!p.answer?.optionIds.includes(opt.id)}
              data-option={opt.id}
              onClick={() => p.onSelect(opt.id)}
            >
              <span class="opt-radio" />
              <div>
                <div class="opt-label">{opt.label}</div>
                <Show when={opt.description}>
                  <div class="opt-desc">{opt.description}</div>
                </Show>
              </div>
            </button>
          )}
        </For>
      </div>
      <Show when={allowsText(p.question)}>
        <div class="custom-wrap">
          <label class="field-label" for={`iv-text-${p.question.id}`}>
            {p.question.options?.length ? "Custom answer" : "Answer"}
          </label>
          <textarea
            id={`iv-text-${p.question.id}`}
            class="custom-ta"
            data-custom-answer
            placeholder={p.question.options?.length ? "Type a custom answer…" : "Type your answer…"}
            value={p.answer?.text ?? ""}
            onInput={(e) => p.onText(e.currentTarget.value)}
          />
        </div>
      </Show>
    </div>
  );
}

export function ContextReader(p: { id: string; requestId: string; question: number }) {
  const m = useM();
  const { req } = useRequest(p.id, p.requestId);
  const q = () => interviewQuestions(req())[p.question];
  const blocks = createMemo(() => renderMarkdown(q()?.context ?? "", "ctxr"));
  const scrollKey = `context:${p.requestId}:${p.question}`;
  let body!: HTMLDivElement;
  onMount(() => {
    const top = m.scrollMemory(scrollKey);
    if (top) requestAnimationFrame(() => (body.scrollTop = top));
  });
  return (
    <>
      <div class="top-chrome">
        <ReconnectBanner />
        <div class="nav-bar">
          <button type="button" class="icon-btn text-back accent" data-back onClick={() => m.back()}>
            ‹ Back to question
          </button>
          <div class="nav-title-block">
            <div class="nav-title">Context</div>
            <div class="nav-sub">
              Question {p.question + 1} of {interviewQuestions(req()).length}
            </div>
          </div>
        </div>
      </div>
      <div
        class="scroll-body pad selectable"
        ref={body}
        data-context-reader
        onScroll={() => m.rememberScroll(scrollKey, body.scrollTop)}
      >
        <h3 class="reader-title">{q()?.question}</h3>
        <For each={blocks()}>{(b) => (b.kind === "html" ? <div class="md" innerHTML={b.html} /> : null)}</For>
        <div style={{ height: "24px" }} />
      </div>
    </>
  );
}
