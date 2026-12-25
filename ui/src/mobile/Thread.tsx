import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import type { PendingInterrogative, TranscriptItem } from "../bridge-contract";
import { writeClipboard } from "../model";
import { formatError } from "../formatError";
import { isTransportDisconnectError } from "../transport";
import { useM } from "./ctx";
import { ReconnectBanner } from "./Reconnect";
import { ArtifactCard } from "./Artifact";
import { Spinner, SteerIcon, StopIcon } from "./icons";
import { codeText, renderMarkdown } from "./markdown";
import {
  activeJobs,
  activeTurn,
  blockerOf,
  editedFiles,
  editedLabel,
  firstLine,
  interviewQuestions,
  interviewStorageKey,
  isAtLiveEdge,
  isPermissiveMode,
  nextWaiting,
  permissionDetails,
  runningAction,
  todoSummary,
  turnRuleLabel,
  type Turn,
} from "./state";

export function ThreadScreen(p: { id: string }) {
  const m = useM();
  onMount(() => {
    const unsub = m.client.subscribe(p.id);
    onCleanup(unsub);
  });
  const session = () => m.session(p.id);
  const view = () => m.client.view(p.id);
  const isDraft = () => p.id.startsWith("new:");
  const artifacts = () => view()?.attached.artifacts ?? [];
  const badge = () => activeJobs(view()?.attached.jobs ?? []).length + artifacts().length;

  return (
    <>
      <div class="top-chrome">
        <ReconnectBanner />
        <div class="nav-bar">
          <button
            type="button"
            class="icon-btn back-btn"
            aria-label="Sessions"
            data-back
            onClick={() => m.back()}
          >
            ‹
          </button>
          <div class="nav-title-block">
            <div class="nav-title" data-thread-title>
              {session()?.title || "Session"}
            </div>
            <div class="nav-sub" data-thread-sub>
              {session()?.project} · <span class="host-tag" data-thread-host>{session()?.host}</span>
              <Show when={isDraft()}>
                {" · "}
                <button
                  type="button"
                  class="link-btn"
                  data-retarget
                  onClick={() => m.openSheet({ type: "retarget" })}
                >
                  Change
                </button>
              </Show>
            </div>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="Overview"
            data-overview-btn
            disabled={isDraft()}
            onClick={() => m.openSheet({ type: "overview", tab: "changes" })}
          >
            <span>◫</span>
            <Show when={badge() > 0}>
              <span class="badge" data-overview-badge>{badge()}</span>
            </Show>
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="Session menu"
            data-thread-menu
            onClick={() => m.openSheet({ type: "thread-menu" })}
          >
            ⋯
          </button>
        </div>
      </div>
      <TranscriptPane id={p.id} />
      <Dock id={p.id} />
    </>
  );
}

function TranscriptPane(p: { id: string }) {
  const m = useM();
  const view = () => m.client.view(p.id);
  const [atEdge, setAtEdge] = createSignal(true);
  let scroller!: HTMLDivElement;
  let content!: HTMLDivElement;
  let anchor: { el: Element; top: number } | null = null;
  const scrollKey = "thread:" + p.id;

  function recordAnchor() {
    const top = scroller.getBoundingClientRect().top;
    anchor = null;
    for (const el of Array.from(content.querySelectorAll("[data-anchor]"))) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top + 1) {
        anchor = { el, top: r.top - top };
        return;
      }
    }
  }
  function toBottom() {
    scroller.scrollTop = scroller.scrollHeight;
  }
  let restorePending = false;
  function onScroll() {
    if (restorePending) return;
    const edge = isAtLiveEdge(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight);
    setAtEdge(edge);
    recordAnchor();
    m.rememberScroll(scrollKey, edge ? -1 : scroller.scrollTop);
  }
  onMount(() => {
    const saved = m.scrollMemory(scrollKey);
    restorePending = saved !== undefined && saved >= 0;
    const finishRestore = () => {
      restorePending = false;
      setAtEdge(isAtLiveEdge(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight));
      recordAnchor();
    };
    if (restorePending) {
      // Wait for the cached or resubscribed transcript to be tall enough.
      setAtEdge(false);
      if (scroller.scrollHeight - scroller.clientHeight >= saved!) {
        scroller.scrollTop = saved!;
        finishRestore();
      } else {
        const giveUp = setTimeout(() => restorePending && finishRestore(), 3000);
        onCleanup(() => clearTimeout(giveUp));
      }
    } else toBottom();
    recordAnchor();
    // Follow only at the live edge; otherwise keep the reading anchor fixed
    // while content above or below changes height (activity, turn completion,
    // keyboard). Safari has no native scroll anchoring.
    const ro = new ResizeObserver(() => {
      if (restorePending) {
        if (scroller.scrollHeight - scroller.clientHeight >= saved!) {
          scroller.scrollTop = saved!;
          finishRestore();
        }
        return;
      }
      if (atEdge()) {
        toBottom();
      } else if (anchor && anchor.el.isConnected) {
        const top = scroller.getBoundingClientRect().top;
        const delta = anchor.el.getBoundingClientRect().top - top - anchor.top;
        if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
      }
      recordAnchor();
    });
    ro.observe(content);
    ro.observe(scroller);
    onCleanup(() => ro.disconnect());
  });

  async function onClick(e: MouseEvent) {
    const t = e.target as HTMLElement;
    const wrapBtn = t.closest<HTMLElement>("[data-code-wrap]");
    if (wrapBtn) {
      const key = wrapBtn.dataset.codeWrap!;
      const card = wrapBtn.closest(".code-card");
      const on = !m.wrappedCode.has(key);
      if (on) m.wrappedCode.add(key);
      else m.wrappedCode.delete(key);
      card?.classList.toggle("wrapped", on);
      wrapBtn.textContent = on ? "Unwrap" : "Wrap";
      return;
    }
    const copyBtn = t.closest<HTMLElement>("[data-code-copy]");
    if (copyBtn) {
      const ok = await writeClipboard(codeText(copyBtn.closest(".code-card")));
      m.toast(ok ? "Copied" : "Couldn't copy");
    }
  }

  const items = () => view()?.transcript ?? [];
  const next = () => nextWaiting(m.rows(), p.id);

  return (
    <div class="transcript-wrap">
      <div class="transcript" ref={scroller} onScroll={onScroll} onClick={onClick} data-transcript>
        <div class="transcript-inner" ref={content}>
          <Show when={view()?.has_older_history && view()?.oldest_history_token}>
            <button
              type="button"
              class="load-older"
              disabled={m.offline() || m.client.olderHistoryLoading(p.id)}
              onClick={() => void m.client.loadOlderHistory(p.id)}
            >
              {m.client.olderHistoryLoading(p.id) ? "Loading…" : "Load earlier"}
            </button>
          </Show>
          <Show when={!p.id.startsWith("new:") && !view()}>
            <div class="empty-thread">{m.offline() ? "Waiting for connection…" : "Loading…"}</div>
          </Show>
          <Show when={p.id.startsWith("new:") && !items().length}>
            <div class="empty-thread" data-new-draft>
              New draft
            </div>
          </Show>
          <For each={items()}>{(item) => <ItemView item={item} sessionKey={p.id} />}</For>
          <InlineBlockers id={p.id} />
        </div>
      </div>
      <div class="thread-floaters">
        <Show when={m.justResolved() === p.id && next().count > 0}>
          <button
            type="button"
            class="floater-pill next-wait"
            data-next-waiting
            onClick={() => next().first && m.openSession(next().first!)}
          >
            Next waiting · {next().count} ›
          </button>
        </Show>
        <Show when={!atEdge()}>
          <button
            type="button"
            class="floater-pill"
            data-jump-latest
            onClick={() => {
              setAtEdge(true);
              toBottom();
            }}
          >
            ↓ Jump to latest
          </button>
        </Show>
      </div>
    </div>
  );
}

function ItemView(p: { item: TranscriptItem; sessionKey: string }) {
  return (
    <Switch>
      <Match when={p.item.kind === "turn" && (p.item as Turn)}>
        {(t) => <TurnView turn={t()} sessionKey={p.sessionKey} />}
      </Match>
      <Match when={p.item.kind === "lifecycle_marker" && p.item}>
        {(it) => (
          <div class="marker" data-anchor>
            {(it() as Extract<TranscriptItem, { kind: "lifecycle_marker" }>).label}
          </div>
        )}
      </Match>
      <Match when={p.item.kind === "unknown_wire" && p.item}>
        {(it) => {
          const d = (it() as Extract<TranscriptItem, { kind: "unknown_wire" }>).diagnostic;
          return (
            <details class="unknown-wire" data-anchor data-unknown-wire>
              <summary>
                Unknown message · {d.reason.replaceAll("_", " ")}
                {d.wire_type ? ` · ${d.wire_type}` : ""}
              </summary>
              <pre data-hscroll>{d.raw_json}</pre>
            </details>
          );
        }}
      </Match>
    </Switch>
  );
}

function TurnView(p: { turn: Turn; sessionKey: string }) {
  const m = useM();
  const open = () => m.expandedActivity().has(p.turn.turn_id);
  const rule = () => turnRuleLabel(p.turn, m.now());
  const live = () => p.turn.completion.state === "in_progress";
  const prose = () =>
    live() || !p.turn.final_answer_markdown
      ? p.turn.pre_answer_prose.join("\n\n")
      : p.turn.final_answer_markdown;
  const blocks = createMemo(() => renderMarkdown(prose(), "t:" + p.turn.turn_id, m.wrappedCode));
  const edits = createMemo(() => editedFiles(p.turn.activity_groups));
  const failure = () =>
    p.turn.completion.state === "failed" ? p.turn.completion.error_message : "";
  const hasAgent = () =>
    live() || !!prose().trim() || p.turn.activity_groups.length > 0 ||
    p.turn.completion.state !== "completed_collapsed";

  return (
    <div class="turn" data-turn={p.turn.turn_id}>
      <Show when={p.turn.user_prompt?.text}>
        <div class="msg-user-wrap" data-anchor>
          <div class="msg-user" data-user-bubble>
            {p.turn.user_prompt!.text}
          </div>
        </div>
      </Show>
      <Show when={hasAgent()}>
        <div class="msg-agent" data-anchor data-agent-msg>
          <button
            type="button"
            class="elapsed-rule"
            classList={{ failed: rule().tone === "failed", live: rule().tone === "live" }}
            aria-expanded={open()}
            data-elapsed-rule
            onClick={() => m.toggleActivity(p.turn.turn_id)}
          >
            <Show when={live()}>
              <Spinner />
            </Show>
            <span>
              {open() ? "▾" : "▸"} {rule().text}
            </span>
          </button>
          <Show when={open() && p.turn.activity_groups.length}>
            <div class="activity-box" data-activity>
              <For each={p.turn.activity_groups}>
                {(g) => (
                  <div class="act-line">
                    <span
                      class="act-tag"
                      classList={{ err: g.items.some((i) => i.status === "error") }}
                    >
                      {g.kind}
                    </span>
                    <span>
                      {g.label}
                      {g.metric ? ` · ${g.metric}` : ""}
                    </span>
                  </div>
                )}
              </For>
            </div>
          </Show>
          <For each={blocks()}>
            {(b) =>
              b.kind === "html" ? (
                <div class="md" innerHTML={b.html} />
              ) : (
                <ArtifactCard sessionKey={p.sessionKey} src={b.src} title={b.title} />
              )
            }
          </For>
          <Show when={failure()}>
            <p class="turn-error">{failure()}</p>
          </Show>
          <Show when={!live() && edits().length}>
            <button
              type="button"
              class="edited-card"
              data-edited-card
              onClick={() => m.openSheet({ type: "overview", tab: "changes" })}
            >
              <span class="edited-label">{editedLabel(edits())}</span>
              <span class="diff-stat">
                <span class="diff-add">+{edits().reduce((n, f) => n + f.add, 0)}</span>
                <span class="diff-del">-{edits().reduce((n, f) => n + f.del, 0)}</span>
              </span>
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function InlineBlockers(p: { id: string }) {
  const m = useM();
  const view = () => m.client.view(p.id);
  const pending = () => view()?.interrogatives ?? [];
  return (
    <>
      <For each={m.history(p.id)}>
        {(h) => (
          <div class="inline-blocker resolved" data-anchor data-history-card={h.kind}>
            <div class={"ib-top " + (h.tone === "denied" ? "denied" : "done")}>
              <span>{h.label}</span>
            </div>
            <Show when={h.detail}>
              <div class="ib-cmd">{h.detail}</div>
            </Show>
          </div>
        )}
      </For>
      <For each={pending()}>{(req) => <PendingCard req={req} sessionKey={p.id} />}</For>
    </>
  );
}

function PendingCard(p: { req: PendingInterrogative; sessionKey: string }) {
  const m = useM();
  const cwd = () => m.client.view(p.sessionKey)?.header.cwd ?? "";
  return (
    <Switch
      fallback={
        <div class="inline-blocker ask" data-anchor data-inline-request>
          <div class="ib-top ask">
            <span>? Needs input</span>
          </div>
          <div class="ib-text">{p.req.question || p.req.kind.replaceAll("_", " ")}</div>
        </div>
      }
    >
      <Match when={p.req.kind === "permission"}>
        <div class="inline-blocker perm" data-anchor data-inline-permission>
          <div class="ib-top perm">
            <span>🛡 Permission · {permissionDetails(p.req, cwd()).tool}</span>
          </div>
          <Show when={permissionDetails(p.req, cwd()).command}>
            <div class="ib-cmd">{permissionDetails(p.req, cwd()).command}</div>
          </Show>
        </div>
      </Match>
      <Match when={p.req.kind === "ask_user_question"}>
        <div class="inline-blocker ask" data-anchor data-inline-interview>
          <div class="ib-top ask">
            <span>
              ? {interviewQuestions(p.req).length}{" "}
              {interviewQuestions(p.req).length === 1 ? "question" : "questions"}
            </span>
          </div>
          <div class="ib-text">{interviewQuestions(p.req)[0]?.question}</div>
        </div>
      </Match>
    </Switch>
  );
}

// ─── Dock: todo bar, queue, blockers, running strip, composer ───────────────

function Dock(p: { id: string }) {
  const m = useM();
  const view = () => m.client.view(p.id);
  const todos = () => view()?.attached.todos ?? [];
  const queued = () => view()?.queued_inputs ?? [];
  const turn = () => activeTurn(view()?.transcript);
  const blocker = () => blockerOf(view()?.interrogatives);
  return (
    <div class="dock-area" data-dock>
      <Show when={todos().length}>
        <TodoBar id={p.id} />
      </Show>
      <Show when={queued().length}>
        <QueueBar id={p.id} />
      </Show>
      <Show when={blocker()}>{(b) => <ActionStrip id={p.id} req={b()} />}</Show>
      <Show when={turn()}>
        <RunningStrip id={p.id} />
      </Show>
      <Composer id={p.id} />
    </div>
  );
}

function TodoBar(p: { id: string }) {
  const m = useM();
  const [open, setOpen] = createSignal(false);
  const todos = () => m.client.view(p.id)?.attached.todos ?? [];
  const sum = () => todoSummary(todos());
  return (
    <div class="todo-bar" data-todo-bar>
      <button type="button" class="todo-toggle" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span class="todo-sum">
          <strong>
            {sum().done}/{sum().total}
          </strong>{" "}
          · {sum().current}
        </span>
        <span>{open() ? "▴" : "▾"}</span>
      </button>
      <Show when={open()}>
        <div class="todo-list" data-todo-list>
          <For each={todos()}>
            {(t) => (
              <div
                class="todo-item"
                classList={{ done: t.status === "done", doing: t.status === "in_progress" }}
              >
                <span>{t.status === "done" ? "✓" : t.status === "in_progress" ? "●" : "○"}</span>
                <span>{t.title}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function QueueBar(p: { id: string }) {
  const m = useM();
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const queued = () => m.client.view(p.id)?.queued_inputs ?? [];

  async function withdraw(mode: "edit" | "cancel") {
    if (busy() || m.offline()) return;
    setBusy(true);
    const recovered: string[] = [];
    try {
      // Dequeue newest first so each request names the exact item it expects.
      for (const item of [...queued()].reverse()) {
        const res = await m.client.call({
          type: "dequeue_newest_prompt",
          session_key: p.id,
          expected_item_id: item.id,
          expected_queue_revision: item.queue_revision ?? null,
        });
        if (res.dequeued_item) recovered.unshift(res.dequeued_item.content);
      }
      setOpen(false);
      m.toast(mode === "edit" ? "Moved to composer" : "Queue cleared");
    } catch (e) {
      m.toast("Queue changed. Check the session. " + formatError(e));
    } finally {
      if (mode === "edit" && recovered.length) {
        const cur = m.draft(p.id).trim();
        m.setDraft(p.id, [cur, ...recovered].filter(Boolean).join("\n\n"));
      }
      setBusy(false);
    }
  }

  return (
    <div class="queue-bar" data-queue-bar>
      <button type="button" class="queue-head" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <span>Queued ({queued().length})</span>
        <span class="queue-preview">{queued()[0]?.preview}</span>
        <span>{open() ? "▾" : "▴"}</span>
      </button>
      <Show when={open()}>
        <div class="queue-body">
          <div class="queue-block" data-queue-block>
            {queued().map((q) => q.preview).join("\n")}
          </div>
          <div class="queue-actions">
            <button
              type="button"
              class="q-btn"
              data-queue-edit
              disabled={m.offline() || busy()}
              onClick={() => void withdraw("edit")}
            >
              Edit
            </button>
            <button
              type="button"
              class="q-btn danger"
              data-queue-cancel
              disabled={m.offline() || busy()}
              onClick={() => void withdraw("cancel")}
            >
              Cancel queue
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}

function ActionStrip(p: { id: string; req: PendingInterrogative }) {
  const m = useM();
  const cwd = () => m.client.view(p.id)?.header.cwd ?? "";
  const hasProgress = () => {
    try {
      return !!localStorage.getItem(interviewStorageKey(p.id, p.req.id));
    } catch {
      return false;
    }
  };
  return (
    <Switch
      fallback={
        <div class="action-strip ask" data-action-strip="request">
          <div class="action-strip-text">
            <div class="action-strip-title">? Needs input</div>
            <Show when={p.req.question}>
              <div class="action-strip-sub">{firstLine(p.req.question!)}</div>
            </Show>
          </div>
          <button
            type="button"
            class="strip-cta ask"
            disabled={m.offline()}
            onClick={() => m.openSheet({ type: "request" })}
          >
            Open
          </button>
        </div>
      }
    >
      <Match when={p.req.kind === "permission"}>
        <div class="action-strip perm" data-action-strip="permission">
          <div class="action-strip-text">
            <div class="action-strip-title">🛡 Permission · {permissionDetails(p.req, cwd()).tool}</div>
            <div class="action-strip-sub">{firstLine(permissionDetails(p.req, cwd()).command)}</div>
          </div>
          <button
            type="button"
            class="strip-cta perm"
            data-review-permission
            disabled={m.offline()}
            onClick={() => m.openSheet({ type: "permission", step: "review" })}
          >
            Review
          </button>
        </div>
      </Match>
      <Match when={p.req.kind === "ask_user_question"}>
        <div class="action-strip ask" data-action-strip="interview">
          <div class="action-strip-text">
            <div class="action-strip-title">
              ? {interviewQuestions(p.req).length}{" "}
              {interviewQuestions(p.req).length === 1 ? "question" : "questions"}
            </div>
          </div>
          <button
            type="button"
            class="strip-cta ask"
            data-answer-interview
            disabled={m.offline()}
            onClick={() => m.push({ kind: "interview", id: p.id, requestId: p.req.id })}
          >
            {hasProgress() ? "Resume" : "Answer"}
          </button>
        </div>
      </Match>
    </Switch>
  );
}

function RunningStrip(p: { id: string }) {
  const m = useM();
  const [busy, setBusy] = createSignal(false);
  const view = () => m.client.view(p.id);
  const turn = () => activeTurn(view()?.transcript);
  const mode = () => runningAction(!!turn(), view()?.queued_inputs.length ?? 0);

  async function interrupt(kind: "stop" | "steer") {
    const t = turn();
    if (!t || busy() || m.offline()) return;
    setBusy(true);
    try {
      await m.client.call({
        type: "cancel_turn",
        session_key: p.id,
        generation: typeof t.generation === "number" ? t.generation : null,
        prompt_id: t.prompt_id?.trim() || null,
      });
      m.toast(kind === "steer" ? "Steered" : "Stopped");
    } catch (e) {
      m.toast(formatError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="running-strip" data-running-strip>
      <span class="running-label">
        <Spinner /> Running
      </span>
      <Show
        when={mode() === "steer"}
        fallback={
          <button
            type="button"
            class="stop-btn"
            data-stop
            disabled={m.offline() || busy()}
            onClick={() => void interrupt("stop")}
          >
            <StopIcon />
            <span>Stop</span>
          </button>
        }
      >
        <button
          type="button"
          class="steer-btn"
          data-steer
          disabled={m.offline() || busy()}
          onClick={() => void interrupt("steer")}
        >
          <SteerIcon />
          <span>Steer</span>
        </button>
      </Show>
    </div>
  );
}

function Composer(p: { id: string }) {
  const m = useM();
  const [sending, setSending] = createSignal(false);
  let ta!: HTMLTextAreaElement;
  const view = () => m.client.view(p.id);
  const running = () => !!activeTurn(view()?.transcript);
  const text = () => m.draft(p.id);
  const error = () => m.sendError(p.id);
  const failed = () => m.failedPrompt(p.id);
  const canSend = () => !!text().trim() && !m.offline() && !sending();

  function grow() {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 118) + "px";
  }
  createEffect(on(text, () => queueMicrotask(grow)));
  onMount(grow);

  async function copyFailedPrompt(promptText: string) {
    const ok = await writeClipboard(promptText);
    m.toast(ok ? "Copied" : "Couldn't copy");
  }

  async function send() {
    const body = text().trim();
    if (!body || m.offline() || sending()) return;
    setSending(true);
    const attemptId = m.nextSendAttempt();
    const client_draft_id = crypto.randomUUID();
    try {
      if (p.id.startsWith("new:")) {
        // The daemon starts on first send; live.ts reconciles draft revisions
        // and App.tsx replaces the draft id only where it is still on the stack.
        const res = await m.client.launchDraft(p.id, { text: body, images: [], client_draft_id });
        m.clearSendError(res.session_key, attemptId);
        if (res.disposition === "queued") m.toast("Queued");
        return;
      }
      const ack = await m.client.call({
        type: "send_prompt",
        session_key: p.id,
        client_draft_id,
        text: body,
      });
      if (ack.client_draft_id !== client_draft_id || !["accepted", "queued"].includes(ack.disposition))
        throw new Error("Unconfirmed prompt. Check the session before retrying.");
      m.clearSendError(p.id, attemptId);
      if (m.draft(p.id).trim() === body) m.setDraft(p.id, "");
      if (ack.disposition === "queued") m.toast("Queued");
    } catch (e) {
      // Never replay automatically: the host may have accepted it.
      m.setSendError(
        p.id,
        isTransportDisconnectError(e)
          ? "Not confirmed. Check the session before retrying."
          : formatError(e),
        attemptId,
      );
      if (p.id.startsWith("new:")) m.syncDraftFromStore(p.id);
    } finally {
      setSending(false);
    }
  }

  return (
    <div class="composer-wrap" data-composer-wrap>
      <Show when={isPermissiveMode(view()?.header.permission_monitor)}>
        <div class="composer-warn" data-permissive-warning>
          ⚠ Permissive mode
        </div>
      </Show>
      <Show when={error()}>
        <div class="composer-error" role="alert" data-composer-error>
          <span class="composer-error-text">{error()}</span>
          <button
            type="button"
            class="composer-error-dismiss"
            aria-label="Dismiss error"
            data-dismiss-send-error
            onClick={() => m.clearSendError(p.id)}
          >
            ✕
          </button>
        </div>
      </Show>
      <Show when={failed()}>
        {(fp) => (
          <div class="failed-prompt-card" role="status" data-failed-prompt>
            <div class="failed-prompt-head">
              <span class="failed-prompt-title" data-failed-prompt-title>
                {fp().uncertain ? "Saved first prompt" : "Unsent first prompt"}
              </span>
              <div class="failed-prompt-actions">
                <button
                  type="button"
                  class="failed-prompt-btn primary"
                  data-restore-failed-prompt
                  onClick={() => m.restoreFailedPrompt(p.id)}
                >
                  Restore
                </button>
                <button
                  type="button"
                  class="failed-prompt-btn"
                  data-copy-failed-prompt
                  onClick={() => void copyFailedPrompt(fp().text)}
                >
                  Copy
                </button>
                <button
                  type="button"
                  class="failed-prompt-btn"
                  aria-label="Dismiss saved prompt"
                  data-dismiss-failed-prompt
                  onClick={() => m.dismissFailedPrompt(p.id)}
                >
                  Dismiss
                </button>
              </div>
            </div>
            <Show when={fp().uncertain}>
              <div class="failed-prompt-note" data-failed-prompt-note>
                Delivery not confirmed. Check the session before retrying.
              </div>
            </Show>
            <div class="failed-prompt-text" data-failed-prompt-text>
              {fp().text}
            </div>
          </div>
        )}
      </Show>
      <div class="composer-box">
        <button
          type="button"
          class="composer-sliders"
          aria-label="Facet, model and permission mode"
          data-controls-btn
          onClick={() => m.openSheet({ type: "controls" })}
        >
          ⚙
        </button>
        <textarea
          ref={ta}
          class="composer-input"
          rows={1}
          data-mobile-composer
          aria-label="Message"
          placeholder={running() ? "Queue a follow-up…" : "Message…"}
          value={text()}
          enterkeyhint="enter"
          autocapitalize="sentences"
          onInput={(e) => {
            m.setDraft(p.id, e.currentTarget.value);
            grow();
          }}
        />
        <button
          type="button"
          class="send-btn"
          aria-label={running() ? "Queue" : "Send"}
          data-send
          disabled={!canSend()}
          onClick={() => void send()}
        >
          ↑
        </button>
      </div>
    </div>
  );
}
