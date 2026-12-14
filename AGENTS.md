# Polytoken GUI — Agent & Reviewer Guardrails

## UI Copy & Design Guardrails (Mandatory)
1. **Never echo feedback phrasing into UI copy.** User feedback notes explain *intent* or *examples* (e.g., "goal can be a paragraph", "↑↓ to navigate"); never transcribe explanatory asides or parenthetical instructions into user-facing placeholders, labels, or subtitles.
2. **Minimal, standalone copy.** Placeholders and labels must be terse and self-sufficient (e.g., `"Set a goal…"`, `"Filter models…"`). Only add secondary hint text when communicating a genuine operational constraint or irreversible side effect.
3. **No bespoke backwards compatibility.** Target the current Polytoken wire contract directly; surface unknown wire variants/fields as explicit diagnostics rather than dual-shape fallbacks.
4. **Never touch live operator sessions.** All automated tests (`cargo test`, Playwright) must run against isolated `TempDir` directories and `pt-sim`, never `~/.local/share/polytoken` or live daemons.
