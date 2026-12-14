import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Target,
  X,
} from "lucide-solid";
import type {
  BridgeRequest,
  ContextUsageGauge,
  SessionViewSnapshot,
} from "./bridge-contract";

export type SessionPopupKind =
  | ""
  | "facet"
  | "model"
  | "permissions"
  | "goal"
  | "context"
  | "settings"
  | "advanced";

const PERMISSION_MODES = [
  { id: "standard", label: "Standard", desc: "Prompt for each permission" },
  { id: "bypass", label: "Bypass", desc: "Auto-approve all permissions" },
  {
    id: "bypass_plus",
    label: "Bypass+",
    desc: "Auto-approve except deny rules",
  },
  {
    id: "autonomous",
    label: "Autonomous",
    desc: "Classifier-driven auto-approval",
  },
] as const;

function permissionLabel(mode: string): string {
  return PERMISSION_MODES.find((m) => m.id === mode)?.label ?? mode;
}

function fmtTokens(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString("en-US");
}

function computeUsageMetrics(u?: ContextUsageGauge | null) {
  if (!u) return null;
  const budget = u.effective_limit_tokens || u.limit_tokens || 0;
  const overhead =
    typeof u.fixed_overhead_tokens === "number"
      ? u.fixed_overhead_tokens
      : null;
  const totalUsed =
    overhead !== null && !u.usage_includes_fixed_overhead
      ? u.used_tokens + overhead
      : u.used_tokens;
  const pctUsed =
    budget > 0 ? Math.min(100, Math.round((100 * totalUsed) / budget)) : 0;
  const pctLeft = Math.max(0, 100 - pctUsed);
  const clampedOverhead =
    overhead !== null ? Math.min(overhead, totalUsed) : null;
  const conversation =
    clampedOverhead !== null ? Math.max(0, totalUsed - clampedOverhead) : null;
  const reserve =
    u.effective_limit_tokens && u.effective_limit_tokens < u.limit_tokens
      ? u.limit_tokens - u.effective_limit_tokens
      : null;
  return {
    budget,
    totalUsed,
    pctUsed,
    pctLeft,
    overhead: clampedOverhead,
    conversation,
    reserve,
    physicalLimit: u.limit_tokens,
    source: u.source,
  };
}

function ContextRingSvg(p: { pctUsed: number }) {
  const r = 5.5;
  const circ = 2 * Math.PI * r;
  const dash = () => (Math.min(100, Math.max(0, p.pctUsed)) / 100) * circ;
  return (
    <svg
      class="ctx-ring"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        stroke-opacity="0.24"
        stroke-width="2"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-dasharray={`${dash()} ${circ}`}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export function SessionFooter(p: {
  view: SessionViewSnapshot;
  call: (req: BridgeRequest) => Promise<unknown>;
}) {
  const key = () => p.view.session_key;
  const h = () => p.view.header;
  const c = () => p.view.catalog;

  let rootEl!: HTMLDivElement,
    goalArea: HTMLTextAreaElement | undefined,
    modelFilterEl: HTMLInputElement | undefined;

  const [popup, setPopup] = createSignal<SessionPopupKind>("");
  const [busy, setBusy] = createSignal<string | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [out, setOut] = createSignal<string | null>(null);
  const [modelQuery, setModelQuery] = createSignal("");
  const [goalDraft, setGoalDraft] = createSignal("");
  const [instr, setInstr] = createSignal("");
  const [armedCompact, setArmedCompact] = createSignal(false);
  const [armedClear, setArmedClear] = createSignal(false);
  const [title, setTitle] = createSignal(h().title);
  const [starredOverride, setStarredOverride] = createSignal<boolean | null>(
    null,
  );
  const [monitor, setMonitor] = createSignal(h().permission_monitor);
  const [optKey, setOptKey] = createSignal("");
  const [optJson, setOptJson] = createSignal("null");
  const [vfsPath, setVfsPath] = createSignal("polytoken://themes");
  const [cbs, setCbs] = createSignal<Record<string, string>>({});

  let compactTimer: number | undefined, clearTimer: number | undefined;

  function disarmContext() {
    clearTimeout(compactTimer);
    clearTimeout(clearTimer);
    setArmedCompact(false);
    setArmedClear(false);
  }

  function openPopup(next: SessionPopupKind) {
    disarmContext();
    setErr(null);
    setOut(null);
    if (next === "goal") {
      setGoalDraft(h().current_goal?.text ?? "");
      setPopup("goal");
      requestAnimationFrame(() => goalArea?.focus());
      return;
    }
    if (next === "model") {
      setModelQuery("");
      setPopup("model");
      requestAnimationFrame(() => modelFilterEl?.focus());
      return;
    }
    if (next === "settings") {
      setTitle(h().title);
      setMonitor(h().permission_monitor);
    }
    if (next === "advanced") {
      setMonitor(h().permission_monitor);
    }
    setPopup(next);
  }

  function togglePopup(kind: SessionPopupKind) {
    if (
      popup() === kind ||
      (kind === "settings" && popup() === "advanced")
    ) {
      openPopup("");
    } else {
      openPopup(kind);
    }
  }

  createEffect(() => {
    key();
    setTitle(h().title);
    setMonitor(h().permission_monitor);
    setStarredOverride(null);
  });

  onMount(() => {
    const onOutside = (e: PointerEvent) => {
      if (!popup()) return;
      if (e.target instanceof Node && rootEl?.contains(e.target)) return;
      openPopup("");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && popup()) {
        e.preventDefault();
        e.stopPropagation();
        openPopup("");
      }
    };
    const onOpenEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ session_key?: string; kind?: SessionPopupKind }>
      ).detail;
      if (detail?.session_key && detail.session_key !== key()) return;
      if (detail?.kind) openPopup(detail.kind);
    };
    window.addEventListener("pointerdown", onOutside);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pt-session-popup", onOpenEvent);
    onCleanup(() => {
      disarmContext();
      window.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pt-session-popup", onOpenEvent);
    });
  });

  const run = async (
    id: string,
    req: BridgeRequest,
    closeOnSuccess = false,
  ) => {
    if (busy() !== null) return;
    setBusy(id);
    setErr(null);
    setOut(null);
    try {
      const res = await p.call(req);
      if (closeOnSuccess) {
        openPopup("");
      } else {
        setOut(`${id}: ${res === undefined ? "ok" : JSON.stringify(res)}`);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const off = () => busy() !== null;
  const efforts = createMemo(
    () =>
      c().models.find((m) => m.locator === h().active_model)
        ?.reasoning_efforts ?? [],
  );
  const filteredModels = createMemo(() => {
    const q = modelQuery().trim().toLowerCase();
    if (!q) return c().models;
    return c().models.filter((m) =>
      `${m.locator} ${m.provider ?? ""} ${m.family ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  });
  const usageMetrics = createMemo(() => computeUsageMetrics(h().context_usage));

  const goalReq = (
    action: "pause" | "resume" | "clear" | { kind: "set"; text: string },
  ): BridgeRequest => ({
    type: "goal_control",
    session_key: key(),
    action: typeof action === "string" ? { kind: action } : action,
  });

  const mcpReq = (
    server_name: string,
    action:
      | "enable"
      | "disable"
      | "reconnect"
      | "disconnect"
      | "oauth_start"
      | "oauth_callback",
    callback_url?: string,
  ): BridgeRequest => ({
    type: "mcp_control",
    session_key: key(),
    server_name,
    action,
    ...(callback_url ? { callback_url } : {}),
  });

  const submitGoal = () => {
    const text = goalDraft().trim();
    if (!text || off()) return;
    void run("goal-set", goalReq({ kind: "set", text }), true);
  };

  const onCompactClick = () => {
    if (off()) return;
    if (armedCompact()) {
      disarmContext();
      void run(
        "compact",
        {
          type: "compact_context",
          session_key: key(),
          instructions: instr().trim() || null,
        },
        true,
      );
      setInstr("");
    } else {
      clearTimeout(clearTimer);
      setArmedClear(false);
      setArmedCompact(true);
      compactTimer = window.setTimeout(() => setArmedCompact(false), 3000);
    }
  };

  const onClearClick = () => {
    if (off() || c().context_clear_disabled) return;
    if (armedClear()) {
      disarmContext();
      void run("clear", { type: "clear_context", session_key: key() }, true);
    } else {
      clearTimeout(compactTimer);
      setArmedCompact(false);
      setArmedClear(true);
      clearTimer = window.setTimeout(() => setArmedClear(false), 3000);
    }
  };

  const saveOption = () => {
    const k = optKey().trim();
    if (!k) return;
    let value: unknown;
    try {
      value = JSON.parse(optJson());
    } catch (e) {
      setErr(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    void run(`option:${k}`, {
      type: "set_model_option",
      session_key: key(),
      key: k,
      value,
    });
  };

  return (
    <div class="foot row" ref={rootEl}>
      <Show when={popup() === "facet"}>
        <div
          class="foot-pop left"
          role="dialog"
          aria-label="Switch facet"
          data-session-popup="facet"
        >
          <div class="pop-head row">
            <span class="fill">Facet</span>
            <small class="muted">Resets context on next prompt</small>
          </div>
          <For
            each={c().facets}
            fallback={<div class="muted">No facets reported.</div>}
          >
            {(f) => (
              <button
                type="button"
                class="pop-item"
                classList={{ chosen: f.name === h().active_facet }}
                disabled={off()}
                onClick={() => {
                  if (f.name === h().active_facet) {
                    openPopup("");
                    return;
                  }
                  void run(
                    "facet",
                    {
                      type: "set_facet",
                      session_key: key(),
                      facet: f.name,
                    },
                    true,
                  );
                }}
              >
                <div class="fill truncate">
                  <div>{f.name}</div>
                  <Show when={f.description}>
                    <small class="muted truncate">{f.description}</small>
                  </Show>
                </div>
                <Show when={f.name === h().active_facet}>
                  <Check />
                </Show>
              </button>
            )}
          </For>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "model"}>
        <div
          class="foot-pop left wide"
          role="dialog"
          aria-label="Switch model"
          data-session-popup="model"
        >
          <div class="pop-head row">
            <span class="fill">Model</span>
            <button
              type="button"
              title="Close"
              onClick={() => openPopup("")}
            >
              <X />
            </button>
          </div>
          <Show when={efforts().length > 0}>
            <div class="effort-bar row">
              <small class="muted">Effort</small>
              <div class="effort-pills row">
                <button
                  type="button"
                  classList={{ chosen: !h().reasoning_effort }}
                  disabled={off()}
                  onClick={() =>
                    void run("effort", {
                      type: "set_model",
                      session_key: key(),
                      model: h().active_model,
                      reasoning_effort: null,
                    })
                  }
                >
                  default
                </button>
                <For each={efforts()}>
                  {(level) => (
                    <button
                      type="button"
                      classList={{ chosen: h().reasoning_effort === level }}
                      disabled={off()}
                      onClick={() =>
                        void run("effort", {
                          type: "set_model",
                          session_key: key(),
                          model: h().active_model,
                          reasoning_effort: level,
                        })
                      }
                    >
                      {level}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
          <Show when={c().models.length > 4}>
            <input
              ref={modelFilterEl}
              type="text"
              aria-label="Filter models"
              placeholder="Filter models…"
              value={modelQuery()}
              onInput={(e) => setModelQuery(e.currentTarget.value)}
            />
          </Show>
          <div class="pop-list scroll">
            <For
              each={filteredModels()}
              fallback={<div class="muted">No matching models.</div>}
            >
              {(m) => (
                <button
                  type="button"
                  class="pop-item"
                  classList={{ chosen: m.locator === h().active_model }}
                  disabled={off()}
                  onClick={() =>
                    void run(
                      "model",
                      {
                        type: "set_model",
                        session_key: key(),
                        model: m.locator,
                        reasoning_effort: null,
                      },
                      true,
                    )
                  }
                >
                  <span class="fill truncate">{m.locator}</span>
                  <Show when={m.provider}>
                    <small class="muted">{m.provider}</small>
                  </Show>
                  <Show when={m.locator === h().active_model}>
                    <Check />
                  </Show>
                </button>
              )}
            </For>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "permissions"}>
        <div
          class="foot-pop left"
          role="dialog"
          aria-label="Permission mode"
          data-session-popup="permissions"
        >
          <div class="pop-head row">
            <span class="fill">Permission mode</span>
          </div>
          <For each={PERMISSION_MODES}>
            {(opt) => (
              <button
                type="button"
                class="pop-item"
                classList={{ chosen: h().permission_monitor === opt.id }}
                disabled={off()}
                onClick={() => {
                  if (h().permission_monitor === opt.id) {
                    openPopup("");
                    return;
                  }
                  void run(
                    "monitor",
                    {
                      type: "set_permission_monitor",
                      session_key: key(),
                      mode: opt.id,
                    },
                    true,
                  );
                }}
              >
                <div class="fill">
                  <div>{opt.label}</div>
                  <small class="muted">{opt.desc}</small>
                </div>
                <Show when={h().permission_monitor === opt.id}>
                  <Check />
                </Show>
              </button>
            )}
          </For>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "goal"}>
        <div
          class="foot-pop left wide"
          role="dialog"
          aria-label="Session goal"
          data-session-popup="goal"
        >
          <div class="pop-head row">
            <span class="fill">Session goal</span>
            <Show when={h().current_goal}>
              {(g) => (
                <small class="muted">
                  {g().lifecycle}
                  {g().continuations_used !== undefined
                    ? ` · ${g().continuations_used}/${g().continuations_max ?? "?"}`
                    : ""}
                  {g().queued_control ? ` · queued ${g().queued_control}` : ""}
                </small>
              )}
            </Show>
            <button
              type="button"
              title="Close"
              onClick={() => openPopup("")}
            >
              <X />
            </button>
          </div>
          <textarea
            ref={goalArea}
            rows={5}
            aria-label="Goal description"
            placeholder="Describe what this session should accomplish (can be a full paragraph)…"
            value={goalDraft()}
            onInput={(e) => setGoalDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                submitGoal();
              }
            }}
          />
          <div class="row">
            <Show when={h().current_goal}>
              {(g) => (
                <>
                  <Show
                    when={g().lifecycle === "paused"}
                    fallback={
                      <button
                        type="button"
                        disabled={off()}
                        onClick={() =>
                          void run("goal-pause", goalReq("pause"), true)
                        }
                      >
                        Pause
                      </button>
                    }
                  >
                    <button
                      type="button"
                      disabled={off()}
                      onClick={() =>
                        void run("goal-resume", goalReq("resume"), true)
                      }
                    >
                      Resume
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="danger"
                    disabled={off()}
                    onClick={() => {
                      setGoalDraft("");
                      void run("goal-clear", goalReq("clear"), true);
                    }}
                  >
                    Clear goal
                  </button>
                </>
              )}
            </Show>
            <span class="fill" />
            <button
              type="button"
              class="primary"
              disabled={off() || !goalDraft().trim()}
              onClick={submitGoal}
            >
              {h().current_goal ? "Update goal" : "Set goal"}
            </button>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "context"}>
        <div
          class="foot-pop right"
          role="dialog"
          aria-label="Context window"
          data-session-popup="context"
        >
          <div class="pop-head row">
            <span class="fill">Context window</span>
            <Show when={usageMetrics()}>
              {(m) => (
                <small class="muted">
                  {m().source === "provider" ? "telemetry" : m().source}
                </small>
              )}
            </Show>
          </div>
          <Show
            when={usageMetrics()}
            fallback={
              <div class="muted">
                Context size pending — computed after the first response.
              </div>
            }
          >
            {(m) => (
              <>
                <div class="ctx-numbers">
                  {fmtTokens(m().totalUsed)} / {fmtTokens(m().budget)} tokens
                </div>
                <div
                  class="ctx-bar"
                  classList={{
                    warn: m().pctUsed >= 80 && m().pctUsed < 90,
                    danger: m().pctUsed >= 90,
                  }}
                >
                  <div
                    class="ctx-bar-fill"
                    style={{ width: `${m().pctUsed}%` }}
                  />
                </div>
                <div class="muted">
                  {m().pctUsed}% of window · {m().pctLeft}% left
                </div>
                <Show when={m().overhead !== null && m().conversation !== null}>
                  <div class="ctx-breakdown">
                    <div class="row">
                      <span class="fill muted">System &amp; tools</span>
                      <span>{fmtTokens(m().overhead!)}</span>
                    </div>
                    <div class="row">
                      <span class="fill muted">Conversation</span>
                      <span>{fmtTokens(m().conversation!)}</span>
                    </div>
                    <Show when={m().reserve !== null}>
                      <div class="row">
                        <span class="fill muted">Output reserve</span>
                        <span>{fmtTokens(m().reserve!)}</span>
                      </div>
                    </Show>
                  </div>
                </Show>
              </>
            )}
          </Show>
          <div class="ctx-actions">
            <input
              type="text"
              aria-label="Compact instructions"
              placeholder="Compact instructions (optional)…"
              value={instr()}
              onInput={(e) => setInstr(e.currentTarget.value)}
            />
            <div class="row">
              <button
                type="button"
                class="fill"
                classList={{
                  primary: !armedCompact(),
                  danger: armedCompact(),
                }}
                data-compact-btn
                disabled={off()}
                onClick={onCompactClick}
              >
                {armedCompact() ? "Click again" : "Compact"}
              </button>
              <button
                type="button"
                class="fill danger"
                data-clear-context-btn
                disabled={off() || c().context_clear_disabled}
                onClick={onClearClick}
              >
                {armedClear() ? "Click again" : "Clear context"}
              </button>
            </div>
          </div>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        </div>
      </Show>

      <Show when={popup() === "settings" || popup() === "advanced"}>
        <div
          class="foot-pop right wide scroll"
          role="dialog"
          aria-label="Session settings"
          data-settings-popover
        >
          <Show
            when={popup() === "advanced"}
            fallback={
              <>
                <div class="pop-head row">
                  <span class="fill">Session &amp; MCP</span>
                  <button
                    type="button"
                    onClick={() => openPopup("advanced")}
                  >
                    Advanced
                    <ChevronRight />
                  </button>
                  <button
                    type="button"
                    title="Close"
                    onClick={() => openPopup("")}
                  >
                    <X />
                  </button>
                </div>
                <div class="row">
                  <label class="fill">
                    <span class="sr-only">Title</span>
                    <input
                      type="text"
                      aria-label="Title"
                      placeholder="Session title"
                      value={title()}
                      onInput={(e) => setTitle(e.currentTarget.value)}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={off() || title() === h().title}
                    onClick={() =>
                      void run("title", {
                        type: "set_title",
                        session_key: key(),
                        title: title().trim() || null,
                      })
                    }
                  >
                    Set title
                  </button>
                  <button
                    type="button"
                    disabled={off()}
                    onClick={async () => {
                      if (off()) return;
                      setBusy("star");
                      setErr(null);
                      try {
                        const result = (await p.call({
                          type: "toggle_star",
                          session_key: key(),
                        })) as { starred?: boolean } | undefined;
                        setStarredOverride(!!result?.starred);
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : String(e));
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    {(starredOverride() ?? h().starred) ? "Unstar" : "Star"}
                  </button>
                </div>
                <div class="pop-section">MCP servers</div>
                <For
                  each={c().mcp_servers}
                  fallback={
                    <div class="muted">No MCP servers configured.</div>
                  }
                >
                  {(s) => (
                    <div class="mcp-item">
                      <div class="row">
                        <span class="fill truncate">
                          {s.name}{" "}
                          <small class="muted">
                            · {s.enabled ? s.state : "disabled"}
                            {s.tool_count !== undefined
                              ? ` · ${s.tool_count} tools`
                              : ""}
                          </small>
                        </span>
                        <button
                          type="button"
                          disabled={off()}
                          onClick={() =>
                            void run(
                              `mcp:${s.name}:${s.enabled ? "disable" : "enable"}`,
                              mcpReq(s.name, s.enabled ? "disable" : "enable"),
                            )
                          }
                        >
                          {s.enabled ? "Disable" : "Enable"}
                        </button>
                        <Show when={s.enabled}>
                          <button
                            type="button"
                            disabled={off()}
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:reconnect`,
                                mcpReq(s.name, "reconnect"),
                              )
                            }
                          >
                            Reconnect
                          </button>
                        </Show>
                      </div>
                      <Show when={s.oauth_required}>
                        <div class="row">
                          <button
                            type="button"
                            disabled={off()}
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:oauth`,
                                mcpReq(s.name, "oauth_start"),
                              )
                            }
                          >
                            Start OAuth
                          </button>
                          <input
                            class="fill"
                            type="text"
                            placeholder="callback URL"
                            value={cbs()[s.name] ?? ""}
                            onInput={(e) =>
                              setCbs({
                                ...cbs(),
                                [s.name]: e.currentTarget.value,
                              })
                            }
                          />
                          <button
                            type="button"
                            disabled={
                              off() || (cbs()[s.name] ?? "").trim() === ""
                            }
                            onClick={() =>
                              void run(
                                `mcp:${s.name}:callback`,
                                mcpReq(
                                  s.name,
                                  "oauth_callback",
                                  (cbs()[s.name] ?? "").trim(),
                                ),
                              )
                            }
                          >
                            Complete OAuth
                          </button>
                        </div>
                      </Show>
                    </div>
                  )}
                </For>
              </>
            }
          >
            <div class="pop-head row">
              <button type="button" onClick={() => openPopup("settings")}>
                <ChevronLeft />
                Back
              </button>
              <span class="fill">Advanced</span>
              <button
                type="button"
                title="Close"
                onClick={() => openPopup("")}
              >
                <X />
              </button>
            </div>
            <div class="row">
              <label class="row fill">
                <input
                  type="checkbox"
                  checked={h().notification_autodrain}
                  disabled={off()}
                  onChange={(e) =>
                    void run("autodrain", {
                      type: "set_autodrain",
                      session_key: key(),
                      enabled: e.currentTarget.checked,
                    })
                  }
                />
                Notification autodrain
              </label>
              <button
                type="button"
                disabled={off()}
                onClick={() =>
                  void run("reload", {
                    type: "reload_daemon",
                    session_key: key(),
                  })
                }
              >
                Reload daemon
              </button>
              <button
                type="button"
                disabled={off()}
                onClick={() =>
                  void run("reset-shell", {
                    type: "reset_shell",
                    session_key: key(),
                  })
                }
              >
                Reset shell
              </button>
            </div>
            <div class="pop-section">Permission monitor</div>
            <div class="row">
              <input
                class="fill"
                type="text"
                aria-label="Permission monitor"
                value={monitor()}
                onInput={(e) => setMonitor(e.currentTarget.value)}
              />
              <button
                type="button"
                disabled={off() || monitor().trim() === h().permission_monitor}
                onClick={() =>
                  void run("monitor", {
                    type: "set_permission_monitor",
                    session_key: key(),
                    mode: monitor().trim(),
                  })
                }
              >
                Save monitor
              </button>
            </div>
            <details>
              <summary>Model options</summary>
              <pre class="muted">
                {JSON.stringify(h().model_options, null, 2)}
              </pre>
              <div class="row">
                <input
                  class="fill"
                  type="text"
                  aria-label="Option key"
                  placeholder="Option key"
                  value={optKey()}
                  onInput={(e) => setOptKey(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="primary"
                  disabled={off() || optKey().trim() === ""}
                  onClick={saveOption}
                >
                  Set option
                </button>
              </div>
              <textarea
                rows={2}
                aria-label="Option JSON value"
                value={optJson()}
                onInput={(e) => setOptJson(e.currentTarget.value)}
              />
            </details>
            <div class="pop-section">VFS</div>
            <div class="row">
              <input
                class="fill"
                aria-label="VFS path"
                value={vfsPath()}
                onInput={(e) => setVfsPath(e.currentTarget.value)}
              />
              <button
                type="button"
                disabled={off()}
                onClick={() =>
                  void run("vfs", {
                    type: "read_vfs",
                    session_key: key(),
                    path: vfsPath().trim(),
                  })
                }
              >
                Inspect VFS
              </button>
            </div>
            <details>
              <summary>Extensions &amp; diagnostics</summary>
              <div class="row">
                <button
                  type="button"
                  onClick={() =>
                    void run("tools", {
                      type: "get_effective_tools",
                      session_key: key(),
                    })
                  }
                >
                  Effective tools
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void run("lsp", {
                      type: "lsp_status",
                      session_key: key(),
                    })
                  }
                >
                  Language servers
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void run("export", {
                      type: "export_session_html",
                      session_key: key(),
                    })
                  }
                >
                  Export session
                </button>
              </div>
              <pre class="muted">{JSON.stringify(c().plugins, null, 2)}</pre>
            </details>
          </Show>
          <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
          <Show when={out()}>{(m) => <pre class="muted">{m()}</pre>}</Show>
        </div>
      </Show>

      <button
        type="button"
        class="foot-pill"
        classList={{
          chosen: popup() === "facet",
          gold: h().active_facet === "plan",
        }}
        data-popup-trigger="facet"
        title="Switch facet"
        onClick={() => togglePopup("facet")}
      >
        {h().active_facet}
      </button>

      <button
        type="button"
        class="foot-pill truncate"
        classList={{ chosen: popup() === "model" }}
        style={{ "max-width": "240px" }}
        data-popup-trigger="model"
        title="Switch model & effort"
        onClick={() => togglePopup("model")}
      >
        <span class="truncate">
          {h().active_model}
          {h().reasoning_effort ? " · " + h().reasoning_effort : ""}
        </span>
      </button>

      <button
        type="button"
        class="foot-pill"
        classList={{
          chosen: popup() === "permissions",
          gold: h().permission_monitor !== "standard",
        }}
        data-popup-trigger="permissions"
        title="Switch permission mode"
        onClick={() => togglePopup("permissions")}
      >
        {permissionLabel(h().permission_monitor)}
      </button>

      <button
        type="button"
        class="foot-pill"
        classList={{
          chosen: popup() === "goal",
          gold: h().current_goal?.lifecycle === "active",
          error: h().current_goal?.lifecycle === "blocked",
        }}
        style={{ "max-width": "200px" }}
        data-popup-trigger="goal"
        title={
          h().current_goal
            ? `Goal (${h().current_goal!.lifecycle}): ${h().current_goal!.text}`
            : "Set session goal (/goal)"
        }
        onClick={() => togglePopup("goal")}
      >
        <Target />
        <span class="truncate">
          {h().current_goal ? h().current_goal!.text : "Goal"}
        </span>
      </button>

      <span class="fill" />

      <button
        type="button"
        class="foot-pill"
        classList={{
          chosen: popup() === "settings" || popup() === "advanced",
        }}
        data-popup-trigger="settings"
        title="Open Session settings"
        onClick={() => togglePopup("settings")}
      >
        <SlidersHorizontal />
        <Show when={c().mcp_servers.length > 0}>
          <span>MCP</span>
        </Show>
      </button>

      <button
        type="button"
        class="foot-pill"
        classList={{
          chosen: popup() === "context",
          gold:
            (usageMetrics()?.pctUsed ?? 0) >= 80 &&
            (usageMetrics()?.pctUsed ?? 0) < 90,
          error: (usageMetrics()?.pctUsed ?? 0) >= 90,
        }}
        data-popup-trigger="context"
        title="Context window usage & compaction"
        onClick={() => togglePopup("context")}
      >
        <ContextRingSvg pctUsed={usageMetrics()?.pctUsed ?? 0} />
        <span>
          {usageMetrics() ? `${usageMetrics()!.pctLeft}% left` : "Context"}
        </span>
      </button>
    </div>
  );
}

export function Controls(p: {
  view: SessionViewSnapshot;
  call: (req: BridgeRequest) => Promise<unknown>;
}) {
  return <SessionFooter view={p.view} call={p.call} />;
}
