import { render } from "solid-js/web";
import { ErrorBoundary } from "solid-js";
import { live } from "../live";
import { formatError } from "../formatError";
import { MobileApp } from "./App";
import "./mobile.css";

const root = document.getElementById("app")!;

function Fatal(p: { error: unknown; retry: () => void }) {
  return (
    <div class="m-app m-fatal" role="alert">
      <div class="fatal-card">
        <div class="fatal-title">Couldn't reach Polytome</div>
        <div class="fatal-detail">{formatError(p.error)}</div>
        <button type="button" class="btn primary" onClick={p.retry}>
          Retry
        </button>
      </div>
    </div>
  );
}

async function start() {
  const disposeBoot = render(
    () => (
      <div class="m-app m-boot" role="status" aria-label="Loading Polytome">
        <div class="boot-title">Polytome</div>
      </div>
    ),
    root,
  );
  let client;
  try {
    client = await live();
  } finally {
    disposeBoot();
    root.replaceChildren();
  }
  render(
    () => (
      <ErrorBoundary fallback={(err, reset) => <Fatal error={err} retry={reset} />}>
        <MobileApp client={client} />
      </ErrorBoundary>
    ),
    root,
  );
}

void start().catch((e) => {
  root.replaceChildren();
  render(() => <Fatal error={e} retry={() => location.reload()} />, root);
});
