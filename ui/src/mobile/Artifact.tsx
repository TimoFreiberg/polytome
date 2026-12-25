import { Show } from "solid-js";
import { SandboxFrame } from "../SandboxFrame";
import { useM } from "./ctx";
import { ReconnectBanner } from "./Reconnect";

function ticketFns(sessionKey: string, path: string, inline: boolean) {
  const m = useM();
  return {
    // Artifact HTML always loads from pt-remote-host's isolated sandbox origin.
    openTicket: () =>
      m.client.call({
        type: "open_artifact_ticket",
        session_key: sessionKey,
        target: { kind: "file", path },
        inline_embed: inline,
      }),
    revokeTicket: (sandbox_url: string) =>
      void m.client.call({ type: "revoke_artifact_ticket", sandbox_url }).catch(() => {}),
  };
}

export function ArtifactCard(p: { sessionKey: string; src: string; title: string }) {
  const m = useM();
  const fns = ticketFns(p.sessionKey, p.src, true);
  return (
    <div class="artifact-card" data-artifact-card={p.src}>
      <div class="artifact-head">
        <span class="artifact-title">{p.title}</span>
        <button
          type="button"
          class="artifact-expand-btn"
          data-artifact-expand
          onClick={() => m.push({ kind: "artifact", id: p.sessionKey, path: p.src, title: p.title })}
        >
          Expand
        </button>
      </div>
      <div class="artifact-body" data-no-swipe-back>
        <SandboxFrame
          sessionKey={p.sessionKey}
          path={p.src}
          title={p.title}
          inline
          openTicket={fns.openTicket}
          revokeTicket={fns.revokeTicket}
        />
      </div>
    </div>
  );
}

export function ArtifactViewer(p: { id: string; path: string; title: string }) {
  const m = useM();
  const fns = ticketFns(p.id, p.path, false);
  const name = () => p.path.split("/").pop() || p.path;
  return (
    <>
      <div class="top-chrome">
        <ReconnectBanner />
        <div class="nav-bar">
          <button type="button" class="icon-btn text-back" data-back onClick={() => m.back()}>
            ‹ Thread
          </button>
          <div class="nav-title-block">
            <div class="nav-title" data-artifact-title>
              {p.title}
            </div>
            <Show when={name() !== p.title}>
              <div class="nav-sub">{name()}</div>
            </Show>
          </div>
        </div>
      </div>
      <div class="artifact-view-body" data-artifact-viewer>
        <SandboxFrame
          sessionKey={p.id}
          path={p.path}
          title={p.title}
          openTicket={fns.openTicket}
          revokeTicket={fns.revokeTicket}
        />
        {/* Frames swallow touches; this strip keeps edge swipe-back working. */}
        <div class="edge-catcher" aria-hidden="true" />
      </div>
    </>
  );
}
