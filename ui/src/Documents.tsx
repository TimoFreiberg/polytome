import {
  createSignal,
  createResource,
  For,
  Show,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import type { Live } from "./live";
import type { Pane } from "./model";
import type {
  SessionViewSnapshot,
  JjDiffSpec,
  ArtifactSandboxTicket,
} from "./bridge-contract";
import { Transcript, Markdown, Json } from "./Transcript";
import { Controls } from "./Controls";
import { RefreshCw, Square } from "lucide-solid";
export type DocumentProps = {
  view: SessionViewSnapshot;
  pane: Pane;
  client: Live;
};
function Diff(p: DocumentProps) {
  const [revision, edit] = createSignal("@"),
    [spec, apply] = createSignal<JjDiffSpec>({ kind: "working_copy" });
  const [data] = createResource(spec, (spec) =>
    p.client.call({
      type: "get_jj_diff",
      session_key: p.view.session_key,
      spec,
    }),
  );
  function submit(e: Event) {
    e.preventDefault();
    const rev = revision().trim(),
      [from, to] = rev.split("..");
    apply(
      rev === "@"
        ? { kind: "working_copy" }
        : to
          ? { kind: "range", from, to }
          : { kind: "revision", rev },
    );
  }
  return (
    <div class="scroll document">
      <form class="row" onSubmit={submit}>
        <input
          aria-label="JJ revision or range"
          value={revision()}
          onInput={(e) => edit(e.currentTarget.value)}
          placeholder="@ or base..tip"
          required
        />
        <button class="primary">Compare</button>
      </form>
      <Show
        when={!data.error}
        fallback={<p class="error">{String(data.error)}</p>}
      >
        <Show when={data()}>
          {(d) => (
            <>
              <p>{d().spec_label}</p>
              <For each={d().files} fallback={<p>No differences</p>}>
                {(f) => (
                  <details open>
                    <summary>
                      {f.path}{" "}
                      <span class="diff-add">+{f.additions}</span>{" "}
                      <span class="diff-del">−{f.deletions}</span>
                    </summary>
                    <For each={f.hunks}>
                      {(h) => (
                        <pre data-origin={f.path + " " + h.header}>
                          <span class="muted">{h.header}</span>
                          <For each={h.lines}>
                            {(l) => (
                              <div
                                class={l.kind}
                                data-origin={
                                  f.path + " L" + (l.new_line ?? l.old_line)
                                }
                              >
                                <span class="ln">
                                  {l.new_line ?? l.old_line ?? ""}
                                </span>
                                <span class="sign">
                                  {l.kind === "add"
                                    ? "+"
                                    : l.kind === "del"
                                      ? "-"
                                      : " "}
                                </span>
                                {l.text}
                              </div>
                            )}
                          </For>
                        </pre>
                      )}
                    </For>
                  </details>
                )}
              </For>
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}
function Job(p: DocumentProps) {
  const handle = p.pane.id.slice(4),
    session_key = p.view.session_key,
    call = p.client.call;
  const [stream, select] = createSignal<"stdout" | "stderr">("stdout"),
    [error, fail] = createSignal(""),
    [sure, ask] = createSignal(false);
  const [data, { refetch }] = createResource(
    () => (p.pane.kind === "agent" ? ("agent" as const) : stream()),
    async (source) => {
      if (source === "agent") {
        const res = await call({
          type: "get_subagent_history",
          session_key,
          handle,
        });
        return { kind: "agent" as const, items: res.items };
      }
      const res = await call({
        type: "get_job_output",
        session_key,
        handle,
        stream: source,
      });
      return {
        kind: "job" as const,
        stream: res.stream ?? source,
        content: res.content,
      };
    },
  );
  const pendingStreamSwitch = () => {
    if (p.pane.kind !== "job") return false;
    const cur = data();
    return !!cur && cur.kind === "job" && cur.stream !== stream();
  };
  const job = () => p.view.attached.jobs.find((j) => j.handle === handle);
  const running = () => ["running", "queued"].includes(job()?.status ?? "");
  onMount(() => {
    const t = setInterval(() => {
      if (running() && !data.loading) void refetch();
    }, 1800);
    onCleanup(() => clearInterval(t));
  });
  return (
    <>
      <div class="document">
        <div class="row">
          <span class="fill">
            {job()?.status} · {handle}
          </span>
          <Show when={p.pane.kind === "job"}>
            <button
              onClick={() =>
                select(stream() === "stdout" ? "stderr" : "stdout")
              }
            >
              {stream()}
            </button>
          </Show>
          <button title="Refresh job" onClick={() => refetch()}>
            <RefreshCw />
          </button>
          <Show when={running()}>
            <button
              class="danger"
              onClick={async () => {
                if (!sure()) return ask(true);
                try {
                  await call({ type: "cancel_job", session_key, handle });
                } catch (e) {
                  fail(String(e));
                }
                ask(false);
              }}
            >
              <Square />
              {sure() ? "Confirm stop" : "Stop"}
            </button>
          </Show>
        </div>
        <code>{job()?.command_or_model}</code>
        <div class="error">{error()}</div>
      </div>
      <Show
        when={!data.error}
        fallback={<p class="error">{String(data.error)}</p>}
      >
        <Show
          when={!pendingStreamSwitch()}
          fallback={<p class="muted">Loading {stream()}…</p>}
        >
          <Show when={data()}>
            {(d) => (
              <Show
                when={d().kind === "job"}
                fallback={
                  <Transcript
                    items={
                      (
                        d() as Extract<
                          NonNullable<ReturnType<typeof data>>,
                          { kind: "agent" }
                        >
                      ).items
                    }
                  />
                }
              >
                <pre class="scroll" aria-busy={data.loading}>
                  <For
                    each={(
                      d() as Extract<
                        NonNullable<ReturnType<typeof data>>,
                        { kind: "job" }
                      >
                    ).content.split("\n")}
                  >
                    {(line, i) => (
                      <div
                        data-origin={
                          "Job " +
                          handle +
                          " " +
                          (
                            d() as Extract<
                              NonNullable<ReturnType<typeof data>>,
                              { kind: "job" }
                            >
                          ).stream +
                          " L" +
                          (i() + 1)
                        }
                      >
                        {line || " "}
                      </div>
                    )}
                  </For>
                </pre>
              </Show>
            )}
          </Show>
        </Show>
      </Show>
    </>
  );
}
function Artifact(p: DocumentProps) {
  const a = p.view.attached,
    f = a.artifacts.find((x) => "file:" + x.artifact_key === p.pane.id),
    s = a.surfaces.find(
      (x) => "surface:" + x.plugin + ":" + x.surface_id === p.pane.id,
    );
  const [ticket, { refetch }] = createResource(async () => {
    if (!s && !f) throw Error("Artifact unavailable");
    const target = s
      ? {
          kind: "plugin_surface" as const,
          plugin: s.plugin,
          surface_id: s.surface_id,
          http_path: s.http_path,
        }
      : { kind: "file" as const, path: f!.path };
    const t = await p.client.call({
      type: "open_artifact_ticket",
      session_key: p.view.session_key,
      target,
      enable_pointing_overlay: true,
    });
    const u = new URL(t.sandbox_url);
    if (
      u.origin === location.origin ||
      !(
        (u.protocol === "http:" && u.hostname === "127.0.0.1") ||
        (u.protocol === "pt-sandbox:" && u.hostname === "localhost")
      )
    )
      throw Error("Unisolated artifact refused");
    return t;
  });
  return (
    <>
      <button onClick={() => refetch()}>
        <RefreshCw />
        Refresh
      </button>
      <Show
        when={!ticket.error}
        fallback={<p class="error">{String(ticket.error)}</p>}
      >
        <Show when={ticket()}>
          {(t) => (
            <iframe
              title={p.pane.title}
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
              class="fill"
              data-nonce={t().frame_nonce}
              src={t().sandbox_url}
            />
          )}
        </Show>
      </Show>
    </>
  );
}
export function Document(p: DocumentProps) {
  switch (p.pane.kind) {
    case "tools":
      return <Controls view={p.view} call={p.client.call} />;
    case "plan":
      return (
        <div class="scroll document" data-origin="Active plan">
          <Markdown text={p.view.attached.active_plan?.content || ""} />
        </div>
      );
    case "todos":
      return (
        <div class="scroll document">
          <For each={p.view.attached.todos}>
            {(t) => (
              <p data-origin={"Todo " + t.id}>
                {t.title} · {t.status}
              </p>
            )}
          </For>
        </div>
      );
    case "job":
    case "agent":
      return <Job {...p} />;
    case "diff":
      return <Diff {...p} />;
    case "surface":
    case "artifact":
      return <Artifact {...p} />;
    default:
      return <Json value={p.pane} />;
  }
}
