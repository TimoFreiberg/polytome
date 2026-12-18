# Which desktop features should Polytoken GUI have?

Gemini discovery and Codex review · 18 December 2026 · Polytoken main `e36bd1fe`

Check what you want, leave undecided items blank, and strike through anything to skip. The three checks and one strike reflect your stated preferences. **Present** and **Partial** describe Polytoken’s source today. Unmarked capabilities are candidate gaps. A check expresses interest, including in features worth keeping.

This compares Antigravity **App** with **Codex in the ChatGPT desktop app**, beyond basic chat and model controls. “Only” means the specific interaction was found on one side in this pass. It does not establish exclusivity. Public docs cover more than any one enterprise account. The [discovery plan](#overnight-discovery-and-delivery) records which controls we verified locally.

# Operator wishlist
(this might be redundant but I'm giving my words here)
- Codex's file browser is nice. I often dislike reading files directly because I don't have my IDE open at all times anymore. Having a decent file browser is a strong wish, and making it possible to edit files too. Just makes it easier to stay in the app for most things.
- Codex having obsidian-style markdown rendering is also great
- tbh we can likely default to how codex does things because it's been a popular choice for far longer, i'll flag the things where i explicitly prefer how antigravity does things
- even the side terminal that both codex and antigravity have is actually real helpful. that's the best way for me to get a quick `jj` overview over the current commits, or run a push myself (or a system update, after tweaking my dotfiles)
-  i want the polytoken-gui to be a straightforward bag of clean features with a super polished UX (again, if we can get something that's mostly codex for polytoken i'd be happy - of course minus the cloud features). stuff that would require futzing with the harness needs to be discussed heavily with the operator and is likely to be declared out of scope.
-  also btw i think the horizontal tiling wm style display that we used so far is probably just worse than what codex/agy do: left half main convo, right half (optional) sidebar with tabs in it. that can be side convos, files, anything. i want to change ptgui to codex style right sidebar with tabs.
-  one thing i'm not sure i missed below: the gui should try hard to make filenames written in the transcript be clickable links that open the file in the sidebar. that makes a huge difference.
-  no slides (this is for me and i'm far removed from having to create slides)

I'm also adding notes to some of the feature entries below all shaped like `(OP: <note>)`, some of those need clarification

## Shared features

### Files, changes and HTML

- [x] **Browse project files.** Expand folders, fuzzy-open a path, read the file beside chat and jump to a line. Keep the project picker on ⌘P unless deliberately remapped.
- [x] **Browse changes.** Select a changed path from a list with status and line counts, then jump between hunks without losing your place. **Partial** · JJ Compare already shows collapsible files, counts, unified hunks and line comments.
- [x] **Interactive HTML artifacts.** Open a local document or plugin surface beside chat, run its scripts in isolation and refresh it. **Present** · the viewer requests an artifact ticket and enables pointing. Verify discovery, refresh and annotations end to end before expanding it.
- [x] Switch between unified and side-by-side diffs. Expand surrounding context and collapse all files.
- [x] Pick working copy, revision or base comparison from a menu. **Partial** · manual JJ comparisons exist.
- [x] Open the latest turn’s changes from its answer. Codex offers Last turn and Antigravity has a turn filter. Requires reliable before/after revisions in Polytoken. (would be nice to have but only if we can find a clean model for how to do this. we can copy what codex or agy do, feel free to run an edge case discovery example in a codex and antigravity session by having an agent write/edit/delete a bunch of files both with its built-in tools and via shell. if it looks like it's gonna be a janky mess, like polytoken will make this harder than agy/codex, report that to me instead of building something weird. maybe possible to do quite cleanly using jj but i'm not sure i want to rely on jj here. but not impossible) [Observed in Codex (18 Dec): the inline "Edited N files" card tracked only built-in edit-tool files (`demo.html`, `docs/notes.md`) and excluded a shell-created file (`shell_created.txt`).]
- [x] Quote a changed line with its file, side and line number into a draft. **Present** for JJ diffs.
- [ ] Open a file or project in an external editor. (i see myself using this one the least, like still good for completeness but eh)
- [ ] ~~Change repository state from review. Decide which JJ operations make sense separately from browsing.~~ (i'll have the agents do it mostly, otherwise i have a terminal in the sidebar)
- [ ] Inspect a linked pull request, checks, discussion and changed files. (i think this one is also less important. i guess having the gui session somehow detect that we pushed a PR or something could be useful, but any kind of autodetection feels like it'll be janky. i wonder if the desktop harnesses just have built-in hidden tools for that - i don't think i'll add tools? unless polytoken plugins make it possible to add tools and there's a super clean way to support the gui well with one single polytoken plugin...)
- [x] Preview formatted Markdown and PDF documents beside the conversation. (markdown YES, pdf only if it's absolutely free, i'm unlikely to need pdfs ever)
- ~~[ ] Preview spreadsheets, slides and word-processing documents. Both products describe Office documents in their desktop workflows. Format fidelity needs a fixture check.~~
- [x] Inspect image and media outputs without opening another app. (polytoken recently added this to the tui even. images that is, less sure about other kinds of media like video, or what else could there be? like live renderings? idunno. images yes, anything else i can come up with not needed, so only do it if it literally falls out of whatever library we're using)
- [x] Ask for an interactive explanation or chart and open it directly from the answer. **Partial** · HTML rendering exists. Check how reliably outputs become discoverable. (yes that's one of the main reasons i want the gui. i think if the agent writes a file and we get it working well that any unique mention to a file becomes a clickable link then UX will be good enough. i don't think i want agent behavior to cause visible UI changes apart from the transcript scrolling, so me having to click is intended)
- [ ] Browse a running local site in a tab with navigation and reload. (yeah potentially nice to have and with all the other things that live in the right sidebar. not sure how hard this is, so let's consider this a stretch goal. although we do already have a web view so maybe this is easy? one thing we should have is that URLs printed by the agent should be openable in both the internal browser and the system default browser (agy does internal on left click, system default on shift left click, that feels fine to me. codex apparently does external browser by default unless you open a browser tab (⌘T) in the right pane. agy's approach seems fine)
- [x] Point at a live page element or capture a region to explain a UI change. Keep live browsing separate from artifact privileges. (if this line only refers to browser, then ofc only do it if we get to a full internal browser. i'm not sure we need to always send a screenshot _and_ the html path _and_ the selected text, but i guess it's unlikely to ever hurt)

### Navigation and attention

- [x] Keep several documents open alongside chat and maximize one while composing. **Present** as a horizontal strip with a compact composer. (as i said at the start, i'm now against the horizontal tiling, i want the sidebar to have tabs. this line is about the right sidebar being able to show files, right? just do it like codex does for files/web and terminal. we do not need slides.)
- [x] Reopen recently closed tabs and cycle between full, split and hidden panes.
- [x] Group sessions by project, see waiting or unread states, switch by keyboard and archive with undo. **Present**.
- [x] Pin projects or conversations and filter the sidebar by activity.
- [x] Search commands by name. **Partial** · ⌘K currently switches sessions. (codex cmd+k has chats(/sessions), actions, files, and text search. i want all of those. no need for the space and people search that seems like a cloud feature which we don't have)
- [x] Search across saved conversations and jump from a matching passage to its context.
- [x] Find text in the current conversation and navigate back through visited sessions. **Present**.
- [x] Receive a desktop notification and jump to the session that needs attention. **Present**.
- [x] Ask a side question without interrupting the main task. (i have learned that i really like this. i think duplicating the polytoken session seems like a reasonable approach, but this one probably needs some real good design)
- [x] Drop or paste files and screenshots into a draft. **Present**.
- [ ] Dictate a prompt or talk through a task by voice. (would be neat but too out of scope. only good in codex/agy bc of cloud offerings, i'm using my existing local dictation tool)
- [ ] Launch the app at a specific destination from a script or link. (nah)

### Projects and unattended work

- ~~[ ] Combine several repository roots in one project.~~
- ~~[ ] Start a scratch conversation without first selecting a repository.~~
- [x] Work on projects over SSH. **Present** · Polytoken groups hosts in one window.
- [x] Run an interactive shell beside the chat. Job output alone does not provide a terminal. (OPERATOR NOTE: that one's really nice to have. full featured sidebar like 
- [ ]~~Start independent conversations in isolated working copies. Polytoken currently leaves JJ workspace creation to external tooling.~~ (antipattern imo. start sessions from repo root and have agents work in workspaces)
- [x] Follow background jobs and subagents without changing the composer’s recipient. **Present**.
- [ ] Schedule recurring tasks, pause them and inspect completed runs. (i don't see this matching polytoken tbh, i'd probably rather start a session and tell it to start a timer itself)
- [ ] Monitor a desktop task and answer prompts from a phone or browser. (that's remote control right? neat as future work, but that's a whole separate project)
- [ ] ~~Send a task to a hosted worker. Requires an available backend.~~ (
- [ ] Browse installed extensions, skills and MCP connections and see which ones apply to the project. (not really important tbh. but seeing all the stuff that gets loaded into the session in a gui instead of asking the agent or having to run a bunch of shell commands is not bad. defer until all the rest is clean af)
- [ ] Inspect workspace trust and execution permissions. Show enterprise restrictions where known. (enterprise restrictions are not a thing, trust/permissions settings are, the basics are already visible but extra config is probably again worthwhile to see in the gui somewhere. also defer until the basics are done)

## Antigravity only in this comparison

- [x] **Overview drawer.** Group goals, running tasks, links, uploads, artifacts, PRs and modified files by conversation. Hide empty groups and customize visible sections. (that's something like polytoken's right sidebar right? files, jobs (subagents/long-running child processes), session task list? (although that one seems like it belongs somewhere else than the sidebar bc it's more for the agent than for the human. a "1/5 steps done" card above the composer, expandable on hover? don't anchor on this but something close to where the agent's already making progress? i think something like the overview drawer fits polytoken well and we do need to show this somewhere. i just don't know if/how codex shows similar things yet, so please explore how codex does it) [Observed in Codex (18 Dec): no permanent Overview drawer; a compact chat-header popover lists `Changes` and `Subagents` (`N done`), opening either as a tab in the right pane.]
- [x] **Preview tab.** Single-click through files in one reusable tab and double-click to keep one. (emphatic yes to opening transcript file refs on click in the sidebar, not sure if the temporary preview on single click and durable sidebar entry on doubleclick is important to me. i guess we can copy some reasonable UX default)
- [ ] **Agent Edits and arbitrary earlier turns.** Filter by files touched across the conversation or reopen a specific prompt’s diff. Keep unrelated workspace edits distinguishable.
- [x] **Fork and compare.** Branch from an earlier message, choose a working copy and compare with the parent. (we're tied to the polytoken model. i can imagine doing side chat by duplicating a session, so i guess i don't see how this really differs from forking a session? i don't know what exactly compare does but i think i don't really need a specific harness feature to compare two sessions. it feels to me like /btw is handled easily by making fork good, making it open in a split by default and making it easy to extract into a separate session (which feels like it should just be a gui visualization detail?)
- [x] **Split conversations.** Put two independent chats beside or above one another with an unmistakable input target. (only necessary to make fork be a good way to get /btw, but that's worth it i think?)
- [x] Promote a side question into a standalone conversation. (same as those before)
- [ ] ~~Navigate a long conversation by generated chapter titles. **Partial** · Polytoken has a prompt minimap.~~ (prompt minimap is enough i think)
- [x] Rewind conversation history while explicitly keeping disk edits. Verify current rewind semantics first. (rewind only changes the agent session state, no external state. so the built-in rewind does exactly that, and that's good)
- [ ] Open interactive MCP Apps as tool views, tabs or file-specific viewers. **Partial** · plugin surfaces exist. (i currently don't use this, but if it's easy i don't mind - being compatible with existing standards is good.)
- [ ] ~~Read a notebook’s cells and outputs, switch to raw JSON and comment on a cell.~~ (no notebook support)
- [ ] ~~Export a formatted Markdown artifact to PDF.~~ (no pdf support)
- [ ] ~~Switch between developer and document-oriented layouts.~~ (one layout is fine)
- [ ] ~~Inspect plan and usage limits in a dashboard.~~ (nah)
- ~~Built-in swarm review and coordination board.~~

## Codex only in this comparison

- [ ] ~~**Review inbox.** Filter PRs by personal or team assignment and authorship, pin a review and follow dependent PRs as a stack.~~ 
- [ ] ~~**Local environment actions.** Configure worktree setup and one-click project commands such as starting a dev server.~~
- [ ] ~~**Handoff.** Move a chat and its changes between the local checkout and a worktree.~~
- [ ] ~~**Prevent sleep while working.** Keep a long task running and release the setting when idle.~~
- [ ] ~~Pop a chat into an always-on-top window beside another app.~~
- [ ] Search and rebind keyboard shortcuts, then restore defaults. (seems good to have, nonurgent, can be done late)
- [x] Customize and share themes, including separate text and code fonts. (close, but just piggyback on polytoken theme config. that's already working in think)
- [x] Recall the previous prompt from an empty composer or accept suggested follow-ups. (yes to prompt history, do it like polytoken, thorough, long-lasting and reliable prompt history with history search using ctrl+r. no auto-prompt-suggestions tho)
- [ ] ~~Capture the frontmost Mac window and accessible text into a draft with a shortcut.~~
- [ ] ~~Allow an agent to operate native apps with macOS Computer Use.~~ i'll have the agents improvise with python/osascript/whatever
- [ ] ~~Record a UI demonstration for a pull request.~~
- [ ] ~~Connect an existing browser profile through an extension.~~
- [ ] ~~Preview compiled LaTeX while editing.~~
- [ ] ~~Monitor chats from a hardware controller.~~
- [ ] ~~Add companion integrations such as Sites, Space, Dots or Pets. These are separate products or conveniences and may be unavailable at work.~~

## Overnight discovery and delivery

### Default profiles and discovery budget

- Always inspect the operator’s default desktop profiles. Leave existing sessions and drafts untouched. Use a disposable project for new discovery conversations.
- Across all apps and agents, use at most **4 new sessions total** and **2 prompts per session** for this discovery pass. Record each session and prompt count here so handoffs and overnight runs share the limit. Prefer `gpt-6.1-terra` and `gemini-4-hydrogen` to keep costs down. (this is meant to be a reasonable limit, if you _need_ to hand test something then ping me)
- **Used as of 18 December 2026** · 0 new sessions, 0 prompts. Inspect visible controls first. Reserve prompts for workflows that require generated output.
- Keep implementation tests on temporary state and isolated fixtures. (OP: just create an empty project to run a few example session in - if you need any agy/codex/ptgui sessions to contain specific stuff to observe how it works)

### Default-profile observations · 18 December 2026

Antigravity opened on a ready-to-type composer with computer, project and branch selectors, voice controls and a sidebar grouped by Running and Idle. Before sending a prompt, opening the side panel exposed search or URL entry, Open File, Terminal, Browser and Plugins. The model menu offered Gemini 4 Hydrogen.

Polytoken restored a stopped session with Resume, a project-grouped sidebar, a project selector and Conversation and JJ diff controls. The model selector showed `codex/gpt-6.1-terra-1m`. Check whether a user can find and open a project file before sending a prompt, then move from that file to its diff.

Codex desktop (live test in a disposable repo, 18 Dec) showed a left project/recents sidebar, main conversation pane, and a unified right-pane tab bar (`FEATURES.md`, `Changes`, `Subagents`, `Counter demo`, `+`, maximize, toggle). Instead of a permanent Overview drawer, a compact chat-header popover listed `Changes` and `Subagents` (`2 done`), opening `Subagents` as a right-pane tab with per-subagent summaries and timestamps. The inline `Edited 2 files (+40 -0)` card with `Undo` and `View changes` listed only built-in edit-tool files (`demo.html`, `docs/notes.md`) and excluded a shell-created file (`shell_created.txt`). Relative paths, `path:line` (rendered as `docs/notes.md (line 4)`), bare filenames (`demo.html`), shell-created filenames, and URLs all rendered as clickable links with type icons; `demo.html` also got an inline `Counter demo · Website` card (`Open ∨`) opening in a right-pane tab. Long prompts folded with `Show more ∨` and completed turn activity collapsed to `Worked for 56s >`.

### Next steps

**Start with a read-only pilot.** Use a disposable project with nested folders, repeated filenames, a changed and a deleted file, two hunks and a local HTML page with a button. Capture exactly how a user opens a file, moves from a changed path to a line, comments, refreshes the artifact and returns to the same draft. Record app version, visible controls, steps, result and evidence. Mark inaccessible features “unverified” and continue. Keep personal sessions, credentials and work data out of captures.

1. Refresh official docs and compare new findings to this list. Preserve decisions. Recheck ambiguous items in the default profile and distinguish observed behavior from documentation.
2. The installed `agy` supports noninteractive prompts, timeouts, JSON output and MCP tools. Native UI inspection needs a separate permitted automation path. Test one disposable window first. Screen capture may require Screen Recording, driving the UI may require Accessibility and Apple Events approval, and an interactive desktop must be available. Browser automation alone cannot inspect arbitrary Mac windows. Skip blocked steps.
3. For selected work, Gemini implements one small change in an isolated jj workspace. Use temporary state, pt-sim and Playwright WebKit per [workflow](docs/workflow.md). Compare screenshots and assert behavior, including narrow layouts, focus and restored selection. Keep credentials and process control in Rust and artifact content outside app IPC.
4. Codex independently reviews through the [shared board](../msgboard/REVIEW_REQUESTS.md). Gemini integrates verified changes. Bound each run by time, retries and available quota. Save the last passing revision, evidence, blockers and next action before stopping. Pause writes on ambiguous targets or permission prompts. Never infer turn ownership from a dirty working copy.

**First useful milestone** · Open a nested file, jump from a changed path to its diff, quote a line, inspect an interactive artifact and return to the same unsent draft. No VCS writes needed. This pilot has not run yet.

## Evidence and limits

- Antigravity App 2.41.1 installed locally. See [side panel and Overview](https://antigravity.google/docs/side-panel/), [review scopes and controls](https://antigravity.google/docs/review-changes/), [forking](https://antigravity.google/docs/fork/), [browser](https://antigravity.google/docs/browser/) and [documentation index](https://antigravity.google/docs/overview/).
- Codex desktop references include [commands](https://learn.chatgpt.com/docs/reference/commands), [review](https://learn.chatgpt.com/docs/code-review), [SSH](https://learn.chatgpt.com/docs/remote-connections), [worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees), [project actions](https://learn.chatgpt.com/docs/environments/local-environment), [settings](https://learn.chatgpt.com/docs/reference/settings), [Computer Use](https://learn.chatgpt.com/docs/computer-use) and [file previews](https://learn.chatgpt.com/docs/artifacts-viewer).
- Polytoken baseline comes from [document panes](ui/src/Documents.tsx), [session state](ui/src/model.ts), [live fixtures](ui/tests/live.spec.ts) and [UX decisions](docs/ux.md). Source inspection does not certify native behavior. Verify release-specific extras such as hardware, recording plugins and companion services before scheduling them.
