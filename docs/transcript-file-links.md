# Task · Transcript file links and search

Planned. Implements the [file browser and transcript UX](ux.md). These slices replace the resolution order and automatic fallback in [Phase 2 E2–E3](phase2-plan.md#e2--clickable-file-links--external-url-routing-in-transcript).

A turn can read a file in the default checkout and edit another copy through a shell in a temporary workspace. Even a single recorded touch can point to the wrong copy. Give the reader two predictable actions.

| Assistant text | Display | Action |
| --- | --- | --- |
| `/repo/.workspaces/a/src/lib.rs:42` | File icon and `lib.rs:42` | Open that live path at line 42 |
| `[lib.rs](/repo/src/lib.rs)` | File icon and `lib.rs` | Open the Markdown destination |
| `src/lib.rs`, `./src/lib.rs` or `lib.rs` with catalog matches | Search icon and original text | Prefill file search and wait for a choice |
| Relative reference without a match | Original text | Selection and ⌘K remain available |

## 1. Compact exact links

- [ ] Recognize absolute paths in assistant prose, inline code and Markdown destinations, including local `file://` URLs. Support `:line[:column]` and Markdown line anchors. Preserve meaningful custom link text. Show the full destination on hover and keyboard focus. Keep workspace badges out of prose. Copying transcript text preserves the original paths.
- [ ] Use a small file icon, accent and hover treatment. Open in the right sidebar without disturbing the draft. Leave fenced code and external HTTP(S) routing alone.
- [ ] Validate the exact destination in Rust at click time, including canonical containment and symlink checks. An absolute link points to the file currently at that path. If missing, show the original path and offer search and any retained diff. Never substitute the root copy. Surface access failures separately.
- [ ] Verify duplicate basenames, spaces and escaped Markdown targets, line navigation, copy, selection without accidental activation, and deletion between render and click. Exercise live and reopened transcripts.

## 2. Search for partial references

- [ ] Replace automatic resolution for relative paths and bare names with a visually distinct search action. Match complete path components against the cached project catalog. Avoid a filesystem walk per token. Preserve directory components in the query and handle line suffixes separately.
- [ ] Reuse the ⌘K palette. Capture selected transcript text before focus moves, including selections in code fences. Prefill the field and prioritize Files. Preserve normal ⌘K behavior without a selection. Use the same entry point for search links and missing destinations.
- [ ] Show enough directory and workspace context to distinguish results. Require a choice even with one match. Remove the automatic best-match and other-locations flow for transcript links. Keep tool evidence available for review.
- [ ] Verify that a root read followed by an unobserved workspace edit cannot cause an automatic open. Test zero, one and multiple results, Escape, keyboard selection and draft preservation.

## 3. Discover live workspaces

- [ ] Replace hardcoded `.workspaces/*` detection in the file catalog, browser and palette with registered roots. In Rust query `jj --ignore-working-copy workspace list` with an explicit template for name and root, or `git worktree list --porcelain -z` for Git. Use machine-safe delimiters. Prefer jj in colocated repos and avoid duplicate roots.
- [ ] Keep the project root usable if discovery fails or a root is unrecorded. Validate roots before traversal. Handle ignored nested roots independently and respect each root's own ignores. Refresh on workspace changes. Distinguish display names from physical paths.
- [ ] Keep access scoped to authorized roots. A discovered sibling requires explicit root identity and containment checks throughout open and save. Never widen access to the common parent. Route changes through pt-bridge, pt-core and ui/src/transport.ts.
- [ ] Use disposable jj and Git fixtures with arbitrary directory names, a workspace name different from its directory, duplicate files, and an ordinary directory named `.workspaces`. Forget a workspace and delete its directory while the root still contains an older copy. Verify the old link offers recovery without opening that copy.

Use isolated HOME, XDG and config state and pt-sim for session tests. No changes to agent instructions or Polytoken plugins. [Historical revisions](historical-file-references.md) are outside this task.
