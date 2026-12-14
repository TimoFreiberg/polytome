import { createSignal, For, Show } from "solid-js";
import type { BridgeRequest, SessionViewSnapshot } from "./bridge-contract";

export function Controls(p: {
  view: SessionViewSnapshot;
  call: (req: BridgeRequest) => Promise<unknown>;
}) {
  const key = () => p.view.session_key;
  const h = () => p.view.header;
  const c = () => p.view.catalog;

  const [busy, setBusy] = createSignal<string | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [out, setOut] = createSignal<string | null>(null);
  const [confirm, setConfirm] = createSignal<"clear" | "compact" | null>(null);
  const [title, setTitle] = createSignal(h().title);
  const [starredOverride, setStarredOverride] = createSignal<boolean | null>(
    null,
  );
  const [monitor, setMonitor] = createSignal(h().permission_monitor);
  const [goal, setGoal] = createSignal("");
  const [optKey, setOptKey] = createSignal("");
  const [optJson, setOptJson] = createSignal("null");
  const [instr, setInstr] = createSignal("");
  const [vfsPath, setVfsPath] = createSignal("polytoken://themes");
  const [cbs, setCbs] = createSignal<Record<string, string>>({});

  const run = async (id: string, req: BridgeRequest) => {
    if (busy() !== null) return;
    setBusy(id);
    setErr(null);
    setOut(null);
    try {
      const res = await p.call(req);
      setOut(`${id}: ${res === undefined ? "ok" : JSON.stringify(res)}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const off = () => busy() !== null;
  const efforts = () =>
    c().models.find((m) => m.locator === h().active_model)?.reasoning_efforts ??
    [];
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
    <div class="scroll controls">
      <div class="settings">
        <div class="row">
          <label>
            Model
            <select
              class="fill"
              disabled={off()}
              value={h().active_model}
              onChange={(e) =>
                void run("model", {
                  type: "set_model",
                  session_key: key(),
                  model: e.currentTarget.value,
                  reasoning_effort: null,
                })
              }
            >
              <For each={c().models}>
                {(m) => <option value={m.locator}>{m.locator}</option>}
              </For>
            </select>
          </label>
          <label>
            Effort
            <select
              class="fill"
              disabled={off() || efforts().length === 0}
              value={h().reasoning_effort ?? ""}
              onChange={(e) =>
                void run("effort", {
                  type: "set_model",
                  session_key: key(),
                  model: h().active_model,
                  reasoning_effort: e.currentTarget.value || null,
                })
              }
            >
              <option value="">default</option>
              <For each={efforts()}>
                {(v) => <option value={v}>{v}</option>}
              </For>
            </select>
          </label>
        </div>
        <div class="row">
          <label>
            Facet
            <select
              class="fill"
              disabled={off()}
              value={h().active_facet}
              onChange={(e) =>
                void run("facet", {
                  type: "set_facet",
                  session_key: key(),
                  facet: e.currentTarget.value,
                })
              }
            >
              <For each={c().facets}>
                {(f) => <option value={f.name}>{f.name}</option>}
              </For>
            </select>
          </label>
          <label>
            Permission monitor
            <input
              class="fill"
              type="text"
              value={monitor()}
              onInput={(e) => setMonitor(e.currentTarget.value)}
            />
          </label>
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
        <div class="row">
          <label>
            Title
            <input
              class="fill"
              type="text"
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
                setOut("star: " + JSON.stringify(result));
              } catch (e) {
                setErr(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(null);
              }
            }}
          >
            {(starredOverride() ?? h().starred) ? "Unstar" : "Star"}
          </button>
          <Show when={h().title_is_manual}>
            <span class="muted">manual</span>
          </Show>
        </div>
        <details>
          <summary>Model options</summary>
          <pre class="muted">{JSON.stringify(h().model_options, null, 2)}</pre>
          <div class="row">
            <label>
              Key{" "}
              <input
                class="fill"
                type="text"
                value={optKey()}
                onInput={(e) => setOptKey(e.currentTarget.value)}
              />
            </label>
            <label>
              Value (JSON){" "}
              <textarea
                class="fill"
                rows={3}
                value={optJson()}
                onInput={(e) => setOptJson(e.currentTarget.value)}
              />
            </label>
            <button
              type="button"
              class="primary"
              disabled={off() || optKey().trim() === ""}
              onClick={saveOption}
            >
              Set option
            </button>
          </div>
        </details>
        <div class="row">
          <label>
            Goal{" "}
            <input
              class="fill"
              type="text"
              value={goal()}
              onInput={(e) => setGoal(e.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            class="primary"
            disabled={off() || goal().trim() === ""}
            onClick={() =>
              void run(
                "goal-set",
                goalReq({ kind: "set", text: goal().trim() }),
              )
            }
          >
            Set
          </button>
          <button
            type="button"
            disabled={off()}
            onClick={() => void run("goal-pause", goalReq("pause"))}
          >
            Pause
          </button>
          <button
            type="button"
            disabled={off()}
            onClick={() => void run("goal-resume", goalReq("resume"))}
          >
            Resume
          </button>
          <button
            type="button"
            class="danger"
            disabled={off()}
            onClick={() => void run("goal-clear", goalReq("clear"))}
          >
            Clear goal
          </button>
        </div>
        <Show when={h().current_goal}>
          {(g) => (
            <div class="muted">
              {g().lifecycle}: {g().text}
              <Show when={g().continuations_used !== undefined}>
                {" "}
                ({g().continuations_used}/{g().continuations_max ?? "?"})
              </Show>
              <Show when={g().queued_control}>
                {" "}
                · queued {g().queued_control}
              </Show>
            </div>
          )}
        </Show>
        <div class="row">
          <label>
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
              void run("reload", { type: "reload_daemon", session_key: key() })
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
        <div class="row">
          <button
            type="button"
            class="danger"
            disabled={off()}
            onClick={() => setConfirm(confirm() === "clear" ? null : "clear")}
          >
            Clear context
          </button>
          <Show when={confirm() === "clear"}>
            <span class="error">Clear all context?</span>
            <button
              type="button"
              class="danger"
              disabled={off() || c().context_clear_disabled}
              onClick={() => {
                setConfirm(null);
                void run("clear", {
                  type: "clear_context",
                  session_key: key(),
                });
              }}
            >
              Confirm clear
            </button>
            <button
              type="button"
              disabled={off()}
              onClick={() => setConfirm(null)}
            >
              Cancel
            </button>
          </Show>
        </div>
        <div class="row">
          <label>
            Compact instructions{" "}
            <input
              class="fill"
              type="text"
              value={instr()}
              onInput={(e) => setInstr(e.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            class="primary"
            disabled={off()}
            onClick={() =>
              setConfirm(confirm() === "compact" ? null : "compact")
            }
          >
            Compact context
          </button>
          <Show when={confirm() === "compact"}>
            <button
              type="button"
              class="primary"
              disabled={off()}
              onClick={() => {
                setConfirm(null);
                void run("compact", {
                  type: "compact_context",
                  session_key: key(),
                  instructions: instr().trim() || null,
                });
              }}
            >
              Confirm compact
            </button>
            <button
              type="button"
              disabled={off()}
              onClick={() => setConfirm(null)}
            >
              Cancel
            </button>
          </Show>
        </div>
        <h3>MCP servers</h3>
        <For each={c().mcp_servers}>
          {(s) => (
            <div class="row">
              <span>{s.name}</span>
              <span class="muted">
                {s.state}
                {s.enabled ? "" : " · disabled"}
                {s.tool_count !== undefined ? ` · ${s.tool_count} tools` : ""}
              </span>
              <button
                type="button"
                disabled={off() || !s.enabled}
                onClick={() =>
                  void run(`mcp:${s.name}:disable`, mcpReq(s.name, "disable"))
                }
              >
                Disable
              </button>
              <button
                type="button"
                disabled={off() || s.enabled}
                onClick={() =>
                  void run(`mcp:${s.name}:enable`, mcpReq(s.name, "enable"))
                }
              >
                Enable
              </button>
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
              <button
                type="button"
                disabled={off()}
                onClick={() =>
                  void run(
                    `mcp:${s.name}:disconnect`,
                    mcpReq(s.name, "disconnect"),
                  )
                }
              >
                Disconnect
              </button>
              <Show when={s.oauth_required}>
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
                    setCbs({ ...cbs(), [s.name]: e.currentTarget.value })
                  }
                />
                <button
                  type="button"
                  disabled={off() || (cbs()[s.name] ?? "").trim() === ""}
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
              </Show>
            </div>
          )}
        </For>
        <h3>VFS</h3>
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
          <summary>Extensions and diagnostics</summary>
          <pre>{JSON.stringify(c().plugins, null, 2)}</pre>
          <button
            onClick={() =>
              run("tools", { type: "get_effective_tools", session_key: key() })
            }
          >
            Effective tools
          </button>
          <button
            onClick={() =>
              run("lsp", { type: "lsp_status", session_key: key() })
            }
          >
            Language servers
          </button>
          <button
            onClick={() =>
              run("export", { type: "export_session_html", session_key: key() })
            }
          >
            Export session
          </button>
        </details>
        <Show when={err()}>{(m) => <div class="error">{m()}</div>}</Show>
        <Show when={out()}>{(m) => <pre class="muted">{m()}</pre>}</Show>
      </div>
    </div>
  );
}
