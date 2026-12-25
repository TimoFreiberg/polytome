import { For, Show } from "solid-js";

export function NoticeDetail(p: {
  detail: unknown;
  label: string;
  preClass?: string;
}) {
  const formatted = () => {
    const detail = p.detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const rec = detail as Record<string, unknown>;
      if (typeof rec.body === "string" && rec.body.trim().length > 0) {
        const meta = [rec.reason, rec.slug]
          .filter(
            (v): v is string =>
              typeof v === "string" && v.length > 0 && v !== p.label,
          )
          .join(" · ");
        return { kind: "body" as const, meta, text: rec.body };
      }
      if (
        typeof rec.text === "string" &&
        rec.text.trim().length > 0 &&
        rec.text !== p.label
      ) {
        return { kind: "text" as const, text: rec.text };
      }
    }
    if (detail !== undefined && detail !== null) {
      return { kind: "json" as const, text: JSON.stringify(detail, null, 2) };
    }
    return null;
  };

  return (
    <Show when={formatted()}>
      {(f) => (
        <>
          <Show when={f().kind === "body" && f().meta}>
            <small class="muted">
              {(f() as { kind: "body"; meta: string; text: string }).meta}
            </small>
          </Show>
          <pre class={p.preClass}>{f().text}</pre>
        </>
      )}
    </Show>
  );
}


export function CompactionDetail(p: {
  text: string;
  tags: string[];
  note: string;
}) {
  return (
    <div class="compact-body">
      <p>{p.text}</p>
      <Show when={p.note}><div>{p.note}</div></Show>
      <Show when={p.tags.length}>
        <div class="compact-tags">
          <For each={p.tags}>{(tag) => <span>{tag}</span>}</For>
        </div>
      </Show>
    </div>
  );
}
