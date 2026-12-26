import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import type { PendingInterrogative, ProjectCandidateEntry } from "../bridge-contract";
import { connectionState } from "../transport";
import { formatError } from "../formatError";
import { useM } from "./ctx";
import { focusableElements, trapSheetKeydown } from "./focus";
import {
  PERMISSION_MODES,
  archiveRiskText,
  fmtDuration,
  hostReloadView,
  hostUpdateView,
  permissionDetails,
  requestRace,
  type OverviewTab,
  type SheetState,
} from "./state";

export function SheetHost() {
  const m = useM();
  const threadId = () => {
    const s = m.stack();
    for (let i = s.length - 1; i >= 0; i--) {
      const x = s[i];
      if (x.kind !== "sessions") return x.id;
    }
    return undefined;
  };
  return (
    <Show when={m.sheet()} keyed>
      {(sheet) => <SheetSwitch sheet={sheet} threadId={threadId()} />}
    </Show>
  );
}

function SheetSwitch(p: { sheet: SheetState; threadId: string | undefined }) {
  const id = () =>
    (p.sheet.type === "archive-confirm" && p.sheet.id) || p.threadId || "";
  return (
    <Switch>
      <Match when={p.sheet.type === "new-session"}>
        <ProjectPicker mode="new" />
      </Match>
      <Match when={p.sheet.type === "host-info"}>
        <HostInfo />
      </Match>
      <Match when={!id()}>{null}</Match>
      <Match when={p.sheet.type === "permission"}>
        <PermissionSheet id={id()} step={(p.sheet as { step: "review" | "scope" }).step} />
      </Match>
      <Match when={p.sheet.type === "controls"}>
        <ControlsSheet id={id()} />
      </Match>
      <Match when={p.sheet.type === "overview"}>
        <OverviewSheet id={id()} tab={(p.sheet as { tab: OverviewTab }).tab} />
      </Match>
      <Match when={p.sheet.type === "thread-menu"}>
        <ThreadMenu id={id()} />
      </Match>
      <Match when={p.sheet.type === "manage"}>
        <ManageSheet id={id()} />
      </Match>
      <Match when={p.sheet.type === "archive-confirm"}>
        <ArchiveConfirm id={id()} />
      </Match>
      <Match when={p.sheet.type === "retarget"}>
        <ProjectPicker mode="retarget" id={id()} />
      </Match>
      <Match when={p.sheet.type === "request"}>
        <RequestSheet id={id()} />
      </Match>
    </Switch>
  );
}

function Sheet(p: {
  title: string;
  name: string;
  full?: boolean;
  children: JSX.Element;
  footer?: JSX.Element;
}) {
  const m = useM();
  const [open, setOpen] = createSignal(false);
  let sheetEl!: HTMLDivElement;
  onMount(() => {
    requestAnimationFrame(() => setOpen(true));
    if (!sheetEl.contains(document.activeElement)) {
      const first = focusableElements(sheetEl)[0] ?? sheetEl;
      first.focus({ preventScroll: true });
    }
    const onKeyDown = (e: KeyboardEvent) => trapSheetKeydown(e, sheetEl, () => m.closeSheet());
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget as Node | null;
      if (next && sheetEl.contains(next)) return;
      queueMicrotask(() => {
        if (!sheetEl.isConnected || !m.sheet()) return;
        if (!sheetEl.contains(document.activeElement)) {
          (focusableElements(sheetEl)[0] ?? sheetEl).focus({ preventScroll: true });
        }
      });
    };
    document.addEventListener("keydown", onKeyDown);
    sheetEl.addEventListener("focusout", onFocusOut);
    onCleanup(() => {
      document.removeEventListener("keydown", onKeyDown);
      sheetEl.removeEventListener("focusout", onFocusOut);
    });
  });
  return (
    <div
      class="sheet-backdrop"
      classList={{ open: open() }}
      data-sheet={p.name}
      onClick={(e) => {
        if (e.target === e.currentTarget) m.closeSheet();
      }}
    >
      <div
        ref={sheetEl}
        class="sheet"
        classList={{ full: p.full }}
        role="dialog"
        aria-modal="true"
        aria-label={p.title}
        tabIndex={-1}
      >
        <div class="sheet-handle" />
        <div class="sheet-head">
          <div class="sheet-title" data-sheet-title>
            {p.title}
          </div>
          <button type="button" class="sheet-close" aria-label="Close" data-sheet-close onClick={() => m.closeSheet()}>
            ✕
          </button>
        </div>
        <div class="sheet-body">{p.children}</div>
        <Show when={p.footer}>
          <div class="sheet-footer">{p.footer}</div>
        </Show>
      </div>
    </div>
  );
}

// ─── Permission ─────────────────────────────────────────────────────────────

function usePending(id: string, pick: (list: PendingInterrogative[]) => PendingInterrogative | undefined) {
  const m = useM();
  let last: PendingInterrogative | undefined;
  return createMemo(() => {
    const r = pick(m.client.view(id)?.interrogatives ?? []);
    if (r) last = r;
    return r ?? last;
  });
}

function PermissionSheet(p: { id: string; step: "review" | "scope" }) {
  const m = useM();
  const req = usePending(p.id, (l) => l.find((r) => r.kind === "permission"));
  const details = () =>
    req() ? permissionDetails(req()!, m.client.view(p.id)?.header.cwd ?? "") : undefined;
  const [scope, setScope] = createSignal("");
  const [error, setError] = createSignal("");
  const chosen = () => scope() || details()?.defaultScope || "";
  const chosenMeta = () => details()?.scopes.find((s) => s.target === chosen());
  const race = () =>
    req()
      ? requestRace(req()!.id, m.client.view(p.id)?.interrogatives, m.submitted(), m.submitting())
      : "already_answered";
  const locked = () => m.offline() || race() !== "pending";

  async function respond(granted: boolean, target: string | null) {
    const r = req();
    const d = details();
    if (!r || !d || locked()) return;
    setError("");
    m.beginSubmit(r.id);
    try {
      await m.client.call({
        type: "respond_interrogative",
        session_key: p.id,
        interrogative_id: r.id,
        response: { kind: "permission_answer", granted, persistence_target: target },
      });
      m.endSubmit(r.id, true);
      const label = !granted
        ? `✕ Denied · ${d.tool}`
        : target
          ? `✓ Allowed · ${chosenMeta()?.label ?? target} · ${d.tool}`
          : `✓ Allowed once · ${d.tool}`;
      m.addHistory(p.id, {
        id: r.id,
        kind: "permission",
        tone: granted ? "done" : "denied",
        label,
        detail: d.command,
      });
      m.setJustResolved(p.id);
      m.closeSheet();
      m.toast(granted ? "Approved" : "Denied");
    } catch (e) {
      m.endSubmit(r.id, false);
      setError(formatError(e));
    }
  }

  return (
    <Switch>
      <Match when={race() === "already_answered" || !details()}>
        <Sheet
          title="Review permission"
          name="permission"
          footer={
            <button type="button" class="btn" onClick={() => m.closeSheet()}>
              Close
            </button>
          }
        >
          <div class="inline-blocker resolved" data-already-answered>
            <div class="ib-top done">
              <span>Already answered</span>
            </div>
            <Show when={details()?.command}>
              <div class="ib-cmd">{details()!.command}</div>
            </Show>
          </div>
        </Sheet>
      </Match>
      <Match when={p.step === "scope"}>
        <Sheet
          title="Allow scope?"
          name="permission-scope"
          footer={
            <div class="btn-row">
              <button
                type="button"
                class="btn"
                data-perm-back
                onClick={() => m.openSheet({ type: "permission", step: "review" })}
              >
                Back
              </button>
              <button
                type="button"
                class="btn warn"
                data-perm-confirm-scope
                disabled={locked() || !chosen()}
                onClick={() => void respond(true, chosen())}
              >
                Confirm scope
              </button>
            </div>
          }
        >
          <div class="inline-blocker perm grant" data-scope-grant>
            <div class="grant-what">Allow {details()!.rule || details()!.tool}</div>
            <div class="grant-when" data-scope-duration>
              {chosenMeta()?.label} · {chosenMeta()?.duration}
            </div>
          </div>
          <div class="scope-list" role="radiogroup">
            <For each={details()!.scopes}>
              {(s) => (
                <button
                  type="button"
                  class="opt-card scope"
                  classList={{ selected: chosen() === s.target }}
                  role="radio"
                  aria-checked={chosen() === s.target}
                  data-scope={s.target}
                  onClick={() => setScope(s.target)}
                >
                  <span class="opt-radio" />
                  <div>
                    <div class="opt-label">{s.label}</div>
                    <div class="opt-desc">{s.duration}</div>
                  </div>
                </button>
              )}
            </For>
          </div>
          <Show when={details()!.cwd}>
            <div class="kv-grid">
              <div class="kv-k">Directory</div>
              <div class="kv-v">{details()!.cwd}</div>
            </div>
          </Show>
          <Show when={error()}>
            <div class="sheet-error" role="alert">
              {error()}
            </div>
          </Show>
        </Sheet>
      </Match>
      <Match when={true}>
        <Sheet
          title="Review permission"
          name="permission"
          footer={
            <>
              <div class="btn-row">
                <button
                  type="button"
                  class="btn danger"
                  data-perm-deny
                  disabled={locked()}
                  onClick={() => void respond(false, null)}
                >
                  Deny
                </button>
                <button
                  type="button"
                  class="btn warn"
                  data-perm-allow-once
                  disabled={locked()}
                  onClick={() => void respond(true, null)}
                >
                  Allow once
                </button>
              </div>
              <Show when={details()!.scopes.length}>
                <button
                  type="button"
                  class="btn"
                  data-perm-scope
                  disabled={locked()}
                  onClick={() => m.openSheet({ type: "permission", step: "scope" })}
                >
                  Allow scope…
                </button>
              </Show>
            </>
          }
        >
          <div class="kv-grid">
            <div class="kv-k">Tool</div>
            <div class="kv-v" data-perm-tool>
              {details()!.tool}
            </div>
            <Show when={details()!.cwd}>
              <div class="kv-k">Directory</div>
              <div class="kv-v" data-perm-cwd>
                {details()!.cwd}
              </div>
            </Show>
          </div>
          <Show when={details()!.summary}>
            <p class="perm-summary">{details()!.summary}</p>
          </Show>
          <Show when={details()!.command}>
            <div class="field-label">Command</div>
            <pre class="ib-cmd full" data-perm-command>
              {details()!.command}
            </pre>
          </Show>
          <Show when={error()}>
            <div class="sheet-error" role="alert">
              {error()}
            </div>
          </Show>
        </Sheet>
      </Match>
    </Switch>
  );
}

// ─── Generic requests (confirmation, plan handoff, …) ──────────────────────

function RequestSheet(p: { id: string }) {
  const m = useM();
  const req = usePending(
    p.id,
    (l) => l.find((r) => r.kind !== "permission" && r.kind !== "ask_user_question"),
  );
  const [text, setText] = createSignal("");
  const [error, setError] = createSignal("");
  const payload = () => (req()?.payload ?? {}) as Record<string, unknown>;
  const race = () =>
    req()
      ? requestRace(req()!.id, m.client.view(p.id)?.interrogatives, m.submitted(), m.submitting())
      : "already_answered";
  const question = () =>
    String(payload().question ?? req()?.question ?? payload().proposed_summary ?? payload().title ?? "");
  const labels = () => (payload().action_labels ?? {}) as Record<string, string>;
  const options = () => {
    const raw = payload().clarification_options;
    return Array.isArray(raw)
      ? raw.map((o: { label?: string; key?: string; id?: string }) => ({
          label: String(o.label ?? o.key ?? o.id ?? ""),
          key: String(o.key ?? o.id ?? o.label ?? ""),
        }))
      : [];
  };

  async function respond(response: unknown, label: string) {
    const r = req();
    if (!r || m.offline() || race() !== "pending") return;
    setError("");
    m.beginSubmit(r.id);
    try {
      await m.client.call({
        type: "respond_interrogative",
        session_key: p.id,
        interrogative_id: r.id,
        response,
      });
      m.endSubmit(r.id, true);
      m.addHistory(p.id, { id: r.id, kind: "request", tone: "done", label: "✓ " + label });
      m.setJustResolved(p.id);
      m.closeSheet();
    } catch (e) {
      m.endSubmit(r.id, false);
      setError(formatError(e));
    }
  }

  const dis = () => m.offline() || race() !== "pending";
  const actions = (): { label: string; response: unknown; tone?: string }[] => {
    const kind = req()?.kind;
    if (kind === "confirmation")
      return [
        { label: "Decline", response: { kind: "confirmation_answer", confirmed: false } },
        { label: "Confirm", response: { kind: "confirmation_answer", confirmed: true }, tone: "primary" },
      ];
    if (kind === "capability")
      return [
        { label: "Deny", response: { kind: "capability_answer", granted: false }, tone: "danger" },
        { label: "Allow", response: { kind: "capability_answer", granted: true }, tone: "warn" },
      ];
    if (kind === "goal_proposal")
      return [
        { label: labels().reject || "Reject", response: { kind: "goal_proposal_answer", accepted: false } },
        { label: labels().accept || "Accept", response: { kind: "goal_proposal_answer", accepted: true }, tone: "primary" },
      ];
    if (kind === "plan_handoff")
      return [
        { label: labels().cancel || "Cancel", response: { kind: "plan_handoff_answer", decision: "cancel" } },
        {
          label: labels().implement_current_context || "Implement here",
          response: { kind: "plan_handoff_answer", decision: "implement_current_context" },
        },
        {
          label: labels().implement_new_context || "Implement in new context",
          response: { kind: "plan_handoff_answer", decision: "implement_new_context" },
          tone: "primary",
        },
      ];
    if (kind === "clarification")
      return options().map((o) => ({
        label: o.label,
        response: { kind: "clarification_choice", choice: o.key },
      }));
    return [{ label: "Cancel request", response: { kind: "cancel" }, tone: "danger" }];
  };

  return (
    <Sheet
      title={race() === "already_answered" ? "Already answered" : "Needs input"}
      name="request"
      footer={
        <Show
          when={race() === "pending"}
          fallback={
            <button type="button" class="btn" onClick={() => m.closeSheet()}>
              Close
            </button>
          }
        >
          <div class="btn-col">
            <For each={actions()}>
              {(a) => (
                <button
                  type="button"
                  class={"btn " + (a.tone ?? "")}
                  disabled={dis()}
                  onClick={() => void respond(a.response, a.label)}
                >
                  {a.label}
                </button>
              )}
            </For>
          </div>
        </Show>
      }
    >
      <Show when={question()}>
        <p class="request-question">{question()}</p>
      </Show>
      <Show when={req()?.kind === "plan_handoff" && typeof payload().plan_text === "string"}>
        <pre class="ib-cmd full">{String(payload().plan_text)}</pre>
      </Show>
      <Show when={req()?.kind === "clarification"}>
        <textarea
          class="custom-ta"
          placeholder="Type an answer…"
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <button
          type="button"
          class="btn"
          style={{ "margin-top": "8px", width: "100%" }}
          disabled={dis() || !text().trim()}
          onClick={() => void respond({ kind: "clarification_text", text: text().trim() }, "Answered")}
        >
          Send answer
        </button>
      </Show>
      <Show when={req()?.kind === "unknown"}>
        <pre class="ib-cmd full">{JSON.stringify(req()?.payload, null, 2)}</pre>
      </Show>
      <Show when={error()}>
        <div class="sheet-error" role="alert">
          {error()}
        </div>
      </Show>
    </Sheet>
  );
}

// ─── Controls ───────────────────────────────────────────────────────────────

function ControlsSheet(p: { id: string }) {
  const m = useM();
  const view = () => m.client.view(p.id);
  const header = () => view()?.header;
  const [error, setError] = createSignal("");
  const disabled = () => m.offline() || !view() || p.id.startsWith("new:");
  async function run(req: Parameters<typeof m.client.call>[0]) {
    setError("");
    try {
      await m.client.call(req);
    } catch (e) {
      setError(formatError(e));
    }
  }
  return (
    <Sheet
      title="Session controls"
      name="controls"
      footer={
        <button type="button" class="btn" onClick={() => m.closeSheet()}>
          Done
        </button>
      }
    >
      <Show when={p.id.startsWith("new:")}>
        <p class="muted-note">Available after the first message.</p>
      </Show>
      <div class="field-label">Facet</div>
      <div class="seg wrap" data-controls-facets>
        <For each={view()?.catalog.facets ?? []}>
          {(f) => (
            <button
              type="button"
              classList={{ active: header()?.active_facet === f.name }}
              disabled={disabled()}
              onClick={() => void run({ type: "set_facet", session_key: p.id, facet: f.name })}
            >
              {f.name}
            </button>
          )}
        </For>
      </div>
      <div class="field-label">Model</div>
      <div class="seg wrap" data-controls-models>
        <For each={view()?.catalog.models ?? []}>
          {(model) => (
            <button
              type="button"
              classList={{ active: header()?.active_model === model.locator }}
              disabled={disabled()}
              onClick={() => void run({ type: "set_model", session_key: p.id, model: model.locator })}
            >
              {model.locator.split("/").pop()}
            </button>
          )}
        </For>
      </div>
      <div class="field-label">Permission mode</div>
      <div class="seg wrap" data-controls-permission>
        <For each={PERMISSION_MODES}>
          {(mode) => (
            <button
              type="button"
              classList={{ active: header()?.permission_monitor === mode.id }}
              data-permission-mode={mode.id}
              disabled={disabled()}
              onClick={() =>
                void run({ type: "set_permission_monitor", session_key: p.id, mode: mode.id })
              }
            >
              {mode.label}
            </button>
          )}
        </For>
      </div>
      <Show when={error()}>
        <div class="sheet-error" role="alert">
          {error()}
        </div>
      </Show>
    </Sheet>
  );
}

// ─── Overview (read-only) ───────────────────────────────────────────────────

function OverviewSheet(p: { id: string; tab: OverviewTab }) {
  const m = useM();
  const view = () => m.client.view(p.id);
  const jobs = () => view()?.attached.jobs ?? [];
  const artifacts = () => view()?.attached.artifacts ?? [];
  const setTab = (tab: OverviewTab) => m.openSheet({ type: "overview", tab });
  const [diff] = createResource(
    () => (p.tab === "changes" && !m.offline() ? p.id : false),
    (id) =>
      m.client.call({
        type: "get_vcs_diff",
        session_key: id,
        spec: { kind: "working_copy" },
      }),
  );
  const tabs: { id: OverviewTab; label: () => string }[] = [
    { id: "changes", label: () => "Changes" },
    { id: "jobs", label: () => `Jobs (${jobs().length})` },
    { id: "artifacts", label: () => `Artifacts (${artifacts().length})` },
  ];
  return (
    <Sheet title="Overview" name="overview" full>
      <div class="seg" role="tablist" data-overview-tabs>
        <For each={tabs}>
          {(t) => (
            <button
              type="button"
              role="tab"
              aria-selected={p.tab === t.id}
              classList={{ active: p.tab === t.id }}
              data-overview-tab={t.id}
              onClick={() => setTab(t.id)}
            >
              {t.label()}
            </button>
          )}
        </For>
      </div>
      <Switch>
        <Match when={p.tab === "changes"}>
          <div data-overview-changes>
            <Show when={!diff.loading} fallback={<div class="muted-note">Loading…</div>}>
              <Show
                when={!diff.error}
                fallback={<div class="sheet-error">{formatError(diff.error)}</div>}
              >
                <Show
                  when={diff()?.files.length}
                  fallback={<div class="muted-note">{m.offline() ? "Offline" : "No changes."}</div>}
                >
                  <For each={diff()!.files}>
                    {(f) => (
                      <div class="diff-file" data-diff-file={f.path}>
                        <div class="diff-file-head">
                          <span class="diff-path">{f.path}</span>
                          <span>
                            <span class="diff-add">+{f.additions}</span>{" "}
                            <span class="diff-del">-{f.deletions}</span>
                          </span>
                        </div>
                        <For each={f.hunks}>
                          {(h) => (
                            <div class="diff-lines" data-hscroll>
                              <span class="dl-hunk">{h.header}</span>
                              <For each={h.lines.slice(0, 400)}>
                                {(l) => (
                                  <span class={l.kind === "add" ? "dl-add" : l.kind === "del" ? "dl-del" : "dl-ctx"}>
                                    {(l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ") + l.text}
                                  </span>
                                )}
                              </For>
                            </div>
                          )}
                        </For>
                      </div>
                    )}
                  </For>
                </Show>
              </Show>
            </Show>
          </div>
        </Match>
        <Match when={p.tab === "jobs"}>
          <Show when={jobs().length} fallback={<div class="muted-note">No jobs.</div>}>
            <For each={jobs()}>
              {(j) => (
                <div class="review-item" data-job={j.handle}>
                  <div class="review-item-head">
                    <span class="job-label">{j.label || j.handle}</span>
                    <span class={"job-status " + j.status}>
                      {j.status}
                      {j.duration_ms ? ` · ${fmtDuration(j.duration_ms)}` : ""}
                    </span>
                  </div>
                  <Show when={j.command_or_model}>
                    <div class="job-cmd">{j.command_or_model}</div>
                  </Show>
                </div>
              )}
            </For>
          </Show>
        </Match>
        <Match when={p.tab === "artifacts"}>
          <Show when={artifacts().length} fallback={<div class="muted-note">No artifacts.</div>}>
            <For each={artifacts()}>
              {(a) => (
                <button
                  type="button"
                  class="menu-item"
                  data-overview-artifact={a.path}
                  onClick={() => m.push({ kind: "artifact", id: p.id, path: a.path, title: a.title || a.path })}
                >
                  <div class="menu-main">
                    <div class="menu-title">{a.title || a.path.split("/").pop()}</div>
                    <div class="menu-sub">{a.path}</div>
                  </div>
                  <span class="chev">›</span>
                </button>
              )}
            </For>
          </Show>
        </Match>
      </Switch>
    </Sheet>
  );
}

// ─── Thread menu, manage, archive ───────────────────────────────────────────

function ThreadMenu(p: { id: string }) {
  const m = useM();
  const s = () => m.session(p.id);
  const h = () => m.client.view(p.id)?.header;
  return (
    <Sheet title="Session menu" name="thread-menu">
      <button type="button" class="menu-item" onClick={() => m.openSheet({ type: "controls" })}>
        <span>Facet, model &amp; permissions</span>
        <span class="menu-val">
          {[h()?.active_facet, h()?.active_model?.split("/").pop()].filter(Boolean).join(" · ")} ›
        </span>
      </button>
      <Show when={!p.id.startsWith("new:")}>
        <button
          type="button"
          class="menu-item"
          data-toggle-star
          disabled={m.offline()}
          onClick={async () => {
            m.closeSheet();
            try {
              const starred = await m.client.toggleStar?.(p.id);
              m.toast(starred ? "Starred" : "Unstarred");
            } catch (e) {
              m.toast(formatError(e));
            }
          }}
        >
          <span>{s()?.starred ? "Unstar" : "Star"}</span>
          <span class="menu-val">{s()?.starred ? "★" : "☆"}</span>
        </button>
      </Show>
      <button type="button" class="menu-item" data-manage-session onClick={() => m.openSheet({ type: "manage" })}>
        <span>Manage session</span>
        <span class="menu-val">Archive… ›</span>
      </button>
    </Sheet>
  );
}

function ManageSheet(p: { id: string }) {
  const m = useM();
  const s = () => m.session(p.id);
  const row = () => m.rows().find((r) => r.session.id === p.id);
  return (
    <Sheet
      title="Manage session"
      name="manage"
      footer={
        <button type="button" class="btn" onClick={() => m.closeSheet()}>
          Close
        </button>
      }
    >
      <div class="kv-grid">
        <div class="kv-k">Project</div>
        <div class="kv-v">{s()?.projectPath || s()?.project}</div>
        <div class="kv-k">State</div>
        <div class="kv-v">{row()?.state}</div>
      </div>
      <button
        type="button"
        class="menu-item danger"
        data-open-archive
        onClick={() => m.openSheet({ type: "archive-confirm" })}
      >
        <span>Archive session…</span>
        <span class="menu-val">Stops daemon ›</span>
      </button>
    </Sheet>
  );
}

function ArchiveConfirm(p: { id: string }) {
  const m = useM();
  const [step, setStep] = createSignal<0 | 1>(0);
  const [busy, setBusy] = createSignal(false);
  const s = () => m.session(p.id);
  async function confirm() {
    if (step() === 0) {
      setStep(1);
      return;
    }
    if (busy() || m.offline()) return;
    setBusy(true);
    try {
      await m.client.archive(p.id, true);
      m.navigate([{ kind: "sessions" }]);
      m.toast("Archived");
    } catch (e) {
      m.toast("Couldn't archive: " + formatError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Sheet
      title="Archive session?"
      name="archive-confirm"
      footer={
        <div class="btn-row">
          <button type="button" class="btn" onClick={() => m.closeSheet()}>
            Cancel
          </button>
          <button
            type="button"
            class={"btn " + (step() === 1 ? "danger-solid" : "danger")}
            data-confirm-archive
            disabled={m.offline() || busy()}
            onClick={() => void confirm()}
          >
            {step() === 1 ? "Confirm archive" : "Stop and archive"}
          </button>
        </div>
      }
    >
      <div class="inline-blocker danger-box" data-archive-risk>
        <div class="danger-title">Stops this session everywhere</div>
        <div class="danger-text">{archiveRiskText(s()?.title ?? "this session", s()?.risk)}</div>
      </div>
    </Sheet>
  );
}

// ─── New session / retarget ─────────────────────────────────────────────────

function ProjectPicker(p: { mode: "new" | "retarget"; id?: string }) {
  const m = useM();
  const [projects] = createResource(async () => {
    if (!m.client.projects) return [] as ProjectCandidateEntry[];
    const res = await m.client.projects();
    const seen = new Set<string>();
    return [...res.projects]
      .sort((a, b) => (b.last_used_at_ms ?? 0) - (a.last_used_at_ms ?? 0))
      .filter((x) => {
        const k = x.host_id + "\0" + x.project_path;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
  });
  function pick(pr: ProjectCandidateEntry) {
    const dest = {
      hostId: pr.host_id,
      hostLabel: pr.remote_host_label || (pr.host_id === "local" ? "local" : pr.host_id.replace(/^ssh:/, "")),
      projectPath: pr.project_path,
      projectName: pr.project_name,
    };
    if (p.mode === "retarget" && p.id) {
      // The draft id stays the same, so the typed text carries over.
      if (m.client.retargetDraft?.(p.id, dest)) m.closeSheet();
      else m.toast("Couldn't change project");
      return;
    }
    const id = m.client.createDraft?.(dest);
    if (id) m.openSession(id);
  }
  return (
    <Sheet
      title={p.mode === "retarget" ? "Change project" : "New session"}
      name={p.mode === "retarget" ? "retarget" : "new-session"}
      footer={
        <button type="button" class="btn" onClick={() => m.closeSheet()}>
          Cancel
        </button>
      }
    >
      <Show when={!projects.loading} fallback={<div class="muted-note">Loading…</div>}>
        <Show when={!projects.error} fallback={<div class="sheet-error">{formatError(projects.error)}</div>}>
          <Show when={projects()?.length} fallback={<div class="muted-note">No projects.</div>}>
            <For each={projects()}>
              {(pr) => (
                <button
                  type="button"
                  class="menu-item"
                  data-pick-project={pr.project_path}
                  data-pick-host={pr.host_id}
                  onClick={() => pick(pr)}
                >
                  <div class="menu-main">
                    <div class="menu-title">
                      {pr.project_name}{" "}
                      <span class="host-badge">
                        {pr.remote_host_label || (pr.host_id === "local" ? "local" : pr.host_id.replace(/^ssh:/, ""))}
                      </span>
                    </div>
                    <div class="menu-sub mono">{pr.project_path}</div>
                  </div>
                  <span class="chev">›</span>
                </button>
              )}
            </For>
          </Show>
        </Show>
      </Show>
    </Sheet>
  );
}

function HostInfo() {
  const m = useM();
  return (
    <Sheet
      title="Remote host"
      name="host-info"
      footer={
        <button type="button" class="btn" onClick={() => m.closeSheet()}>
          Done
        </button>
      }
    >
      <div class="kv-grid">
        <div class="kv-k">Origin</div>
        <div class="kv-v">{location.origin}</div>
        <div class="kv-k">Bridge</div>
        <div class="kv-v" data-bridge-status>
          {connectionState().status}
        </div>
        <For each={m.client.hosts?.() ?? []}>
          {(h) => (
            <>
              <div class="kv-k">{h.label || h.host_id}</div>
              <div class="kv-v">{h.connection_state}</div>
            </>
          )}
        </For>
      </div>
      <Show when={m.updateState()}>
        {(snap) => {
          const view = () => hostUpdateView(snap(), m.updateBusy(), m.updateError());
          return (
            <div class="host-update" data-host-update data-update-status={snap().status}>
              <div class="host-update-head">
                <div class="host-update-meta">
                  <div class="host-update-label">Host software</div>
                  <div class="host-update-version" data-host-version>
                    {view().version}
                  </div>
                </div>
                <Show when={view().action}>
                  {(action) => (
                    <div class="host-update-actions">
                      <Show when={view().secondaryAction}>
                        {(sec) => (
                          <button
                            type="button"
                            class="host-update-btn"
                            data-host-update-action={sec().kind}
                            disabled={m.offline() || sec().disabled}
                            onClick={() => void m.abortHostUpdate()}
                          >
                            {sec().label}
                          </button>
                        )}
                      </Show>
                      <button
                        type="button"
                        class={"host-update-btn" + (action().tone === "primary" ? " primary" : "")}
                        data-host-update-action={action().kind}
                        disabled={m.offline() || action().disabled}
                        onClick={() => {
                          if (action().kind === "install") void m.installHostUpdate();
                          else if (action().kind === "check") void m.checkForHostUpdate();
                        }}
                      >
                        {action().label}
                      </button>
                    </div>
                  )}
                </Show>
              </div>
              <Show when={view().error}>
                <div class="host-update-error" role="alert" data-host-update-error>
                  {view().error}
                </div>
              </Show>
            </div>
          );
        }}
      </Show>
      <Show when={hostReloadView(m.reloadPending(), m.reloadError(), m.offline()).visible}>
        {(() => {
          const reload = () => hostReloadView(m.reloadPending(), m.reloadError(), m.offline());
          return (
            <div class="host-update" data-host-update-reload-section>
              <div class="host-update-reload">
                <span>{reload().message}</span>
                <button
                  type="button"
                  class="host-update-btn primary"
                  data-host-update-reload
                  disabled={reload().disabled}
                  onClick={() => m.reloadForHostUpdate()}
                >
                  {reload().actionLabel}
                </button>
              </div>
              <Show when={reload().error}>
                <div class="host-update-error" role="alert" data-host-update-reload-error>
                  {reload().error}
                </div>
              </Show>
            </div>
          );
        })()}
      </Show>
    </Sheet>
  );
}
