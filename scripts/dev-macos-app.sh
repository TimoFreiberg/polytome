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

if HTML="$(curl -fsS --max-time 1 http://127.0.0.1:5173/ 2>/dev/null)"; then
  if [[ "$HTML" != *'name="pt-workspace" content="polytoken-gui"'* ]]; then
    echo "Error: http://127.0.0.1:5173/ is already occupied by an unknown server (missing pt-workspace=polytoken-gui marker). Refusing to attach privileged Tauri app to an unknown frontend." >&2
    exit 1
  fi
  echo "==> Reusing existing Vite dev server at http://127.0.0.1:5173"
else
  echo "==> Starting Vite dev server on http://127.0.0.1:5173 (PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
  PT_GUI_FEEDBACK="$FEEDBACK_FLAG" pnpm --dir "$ROOT/ui" dev --port 5173 --strictPort &
  VITE_PID=$!

  READY=0
  for _ in $(seq 1 50); do
    if ! kill -0 "$VITE_PID" 2>/dev/null; then
      echo "Error: Vite dev server exited unexpectedly (port 5173 may already be in use)." >&2
      exit 1
    fi
    if HTML="$(curl -fsS --max-time 1 http://127.0.0.1:5173/ 2>/dev/null)"; then
      if [[ "$HTML" != *'name="pt-workspace" content="polytoken-gui"'* ]]; then
        echo "Error: http://127.0.0.1:5173/ does not contain pt-workspace=polytoken-gui marker. Refusing to attach privileged Tauri app to an unknown frontend." >&2
        exit 1
      fi
      READY=1
      break
    fi
    sleep 0.1
  done

  if [[ "$READY" -ne 1 ]]; then
    echo "Error: Timed out after 5s waiting for Vite dev server at http://127.0.0.1:5173/." >&2
    exit 1
  fi
fi

echo "==> Launching Tauri app in dev HMR mode (PT_GUI_FEEDBACK=$FEEDBACK_FLAG)..."
PT_GUI_FEEDBACK="$FEEDBACK_FLAG" \
  TAURI_CONFIG="$(cat "$ROOT/crates/pt-tauri/tauri.dev.json")" \
  CARGO_TARGET_DIR="$TARGET_DIR" \
  cargo run -p pt-tauri --no-default-features
