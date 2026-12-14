#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
FEEDBACK_FLAG="${PT_GUI_FEEDBACK:-1}"

VITE_PID=""
cleanup() {
  if [[ -n "$VITE_PID" ]] && kill -0 "$VITE_PID" 2>/dev/null; then
    kill "$VITE_PID" 2>/dev/null || true
    wait "$VITE_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# Always refuse an already-occupied port 5173 so a second JJ workspace or foreign server
# can never attach a privileged Tauri process to another checkout's frontend.
if (command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1) \
   || curl -fsS --max-time 0.5 http://127.0.0.1:5173/ >/dev/null 2>&1; then
  echo "Error: 127.0.0.1:5173 is already in use by another process or workspace. Stop it before launching dev HMR for $ROOT." >&2
  exit 1
fi

echo "==> Starting owned Vite dev server for $ROOT on http://127.0.0.1:5173 (PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
PT_GUI_FEEDBACK="$FEEDBACK_FLAG" pnpm --dir "$ROOT/ui" dev --port 5173 --strictPort &
VITE_PID=$!

READY=0
for _ in $(seq 1 50); do
  if ! kill -0 "$VITE_PID" 2>/dev/null; then
    echo "Error: Owned Vite dev server exited unexpectedly (port 5173 conflict or startup failure)." >&2
    exit 1
  fi
  if HTML="$(curl -fsS --max-time 1 http://127.0.0.1:5173/ 2>/dev/null)"; then
    if ! kill -0 "$VITE_PID" 2>/dev/null; then
      echo "Error: Owned Vite dev server exited while probing 127.0.0.1:5173." >&2
      exit 1
    fi
    if [[ "$HTML" != *'name="pt-workspace" content="polytoken-gui"'* ]]; then
      echo "Error: http://127.0.0.1:5173/ missing pt-workspace=polytoken-gui marker. Refusing to attach privileged Tauri app." >&2
      exit 1
    fi
    READY=1
    break
  fi
  sleep 0.1
done

if [[ "$READY" -ne 1 ]]; then
  echo "Error: Timed out after 5s waiting for owned Vite dev server at http://127.0.0.1:5173/." >&2
  exit 1
fi

echo "==> Launching Tauri app in dev HMR mode (PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
cd "$ROOT"
PT_GUI_FEEDBACK="$FEEDBACK_FLAG" \
  TAURI_CONFIG="$(cat "$ROOT/crates/pt-tauri/tauri.dev.json")" \
  CARGO_TARGET_DIR="$TARGET_DIR" \
  cargo run --manifest-path "$ROOT/Cargo.toml" -p pt-tauri --no-default-features
