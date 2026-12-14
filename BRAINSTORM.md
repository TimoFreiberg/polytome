# 6.3 Astra:

I think the interesting opportunity here is **designing an interface for working with several agents while retaining the intimacy of working with one.**

Most agent desktop apps are essentially messaging clients with a file browser bolted on. Polytoken has enough information available through its protocol to do something considerably better, without inventing another orchestration layer.

I've read the [client protocol](https://docs.polytoken.dev/reference/client-protocol/), related session, job, subagent and plugin documentation, inspected the locally installed OpenAPI and event schemas, the tool inventory, TUI commands, and [Lavish](https://github.com/kunchenguid/lavish-axi).

## 1. Two starting points

Here's a first interactive sketch. I'm deliberately exploring the spatial arrangement before getting precious about typography, colors or iconography.

Try opening `startup.html`, pointing at a chart row, and clicking **1 waiting**. Switch between the two layouts using the controls below.

These are simulated interactions with illustrative session data. I syntax-checked the sketch but haven't verified its rendering in a browser.

My inclination is to combine these into a single interface that naturally transitions between the two arrangements.

## 2. Three possible organizing principles

### A. Conversation-first

The familiar Codex/Claude Desktop approach.

- Project and session sidebar.
- Centered, comfortably readable conversation.
- Composer anchored at the bottom.
- Optional right-hand inspector for jobs, changes, artifacts, and so on.

This is an excellent baseline. It's especially good when you're actively thinking through a problem with an agent.

The weakness becomes apparent when you have five agents running, three of which have questions, and you're trying to remember which one produced the thing you wanted to inspect.

### B. Workbench-first

The primary space belongs to whatever you're currently working on.

That might be an HTML artifact, a diff, a plan, a long agent response, a running job's output, or a subagent conversation. The conversation with the main agent lives alongside it.

I'd make the transition between conversation and workbench completely fluid.

- Click an artifact and the conversation moves aside.
- Click a job and its output occupies the same space.
- Expand a particularly substantial agent response into a reading view.
- Escape takes you back.
- Keep something open while continuing the conversation.

This is probably where I'd spend the most UX design effort. A surprisingly large portion of working with coding agents consists of **reading and referring to things while composing a response**. Chat interfaces are usually terrible at that.

### C. Attention-first

This is the more adventurous direction, and potentially the most valuable one for you specifically.

Imagine that when you return to your computer after an hour, the app can immediately answer four questions.

- What needs my input?
- What has finished since I last looked?
- What went wrong?
- What's still happening?

You could work through pending decisions across sessions with a keyboard shortcut, without individually opening every conversation and scrolling to the bottom.

Polytoken already exposes `attention`, `busy`, activity revisions and history information through `/sync/summary`. That makes a substantial part of this possible with relatively little client-side machinery. [Client protocol](https://docs.polytoken.dev/reference/client-protocol/)

I'd resist turning this into a dashboard. A small, unobtrusive attention indicator and a really good switcher could be enough.

**My preferred combination is A as the resting state, B as the working state, and C as a global interaction available everywhere.**

## 3. The conversation itself

This is where I'd diverge quite significantly from existing desktop agent apps.

### Keep the information density of a good TUI

I dislike the tendency for every tool invocation to become its own large rounded rectangle with an icon, heading, subtitle, and multiple lines of padding.

I'd aim for something closer to a beautifully typeset terminal transcript.

- Normal prose in a highly readable proportional font.
- Commands, paths, identifiers and technical output in monospace.
- Small, consistent indentation for hierarchical relationships.
- Very restrained use of color.
- No assistant avatars.
- Minimal chat bubbles, possibly none.
- Selectable text everywhere.
- Excellent keyboard navigation.

Routine activity should take very little vertical space.

```text
I'll check how the session is restored after a reconnect.

  › Read     sync.rs, session.rs, replay.rs
  › Search   "cursor_too_old"                  7 matches
  › Edited   replay.rs                         +24 −8
  ◌ Shell    cargo test replay                 12s

The daemon already handles the expired cursor case…
```

Every one of those rows should be expandable into the full underlying information.

I'd also experiment with three levels of disclosure for the entire transcript.

| Level | What's visible |
|---|---|
| Reading | Prose, decisions, meaningful results, compact activity summaries |
| Working | Individual tool calls, arguments, important output, diffs |
| Inspecting | Complete tool inputs, outputs, metadata and protocol details |

A keyboard shortcut could cycle the density globally. Individual expansions would remain possible at any level.

Crucially, I wouldn't introduce an LLM-powered summarizer here. Group adjacent operations deterministically and preserve access to everything.

### Treat long-running work as live objects

Polytoken already distinguishes goals, todos, subagents, shells, services and tool flows. Its Jobs viewer supports hierarchical background work. [Managing work](https://docs.polytoken.dev/using-polytoken/managing-work/)

I would preserve those semantics.

A subagent invocation in the transcript could expand into its own live conversation. A shell invocation could expand into streaming output. Either could be opened in the workbench.

There should be exactly one conceptual representation of a job, accessible from multiple places. Clicking it in the transcript or the jobs list should open the same view.

### Make time navigable

Something I'd particularly like to explore is a **conversation minimap**.

A thin vertical strip alongside the scrollbar, with subtle marks representing your prompts, errors, permission requests, artifacts and significant changes.

Hovering a mark previews the corresponding prompt or event. Clicking jumps there.

I frequently find myself wanting to return to *that thing the agent said about ten minutes ago*, and ordinary text search isn't always a good solution.

This could also give rewind a particularly nice interaction.

## 4. The composer deserves disproportionate attention

I'd consider this the single most important control in the whole application.

It should be small when empty, grow naturally, and become a genuinely comfortable editor for substantial prompts.

I would keep Polytoken's existing interaction vocabulary wherever possible.

- Slash commands.
- File references and completions.
- Facet and model selection.
- Reasoning effort.
- Image and clipboard support.
- Prompt history.
- Queued input and withdrawal.
- Backgrounding a foreground tool.
- External editor support.

The GUI-specific improvement I'd introduce is **references to anything you can see**.

Select some text in an earlier answer, a line of tool output, a diff hunk, a job, or an HTML element. Add it to the composer as a compact reference.

You could end up with a prompt resembling:

> `[replay.rs +24 −8]` `[failed test output]`
>
> I think these two are related. Can you investigate?

Or:

> `[startup.html → Plugin discovery]`
>
> Make this a stacked bar and show the absolute delta.

Underneath, these references can initially just serialize into ordinary prompt content and supported attachments. No new daemon protocol required.

That interaction is more interesting to me than limiting the Lavish idea to HTML.

## 5. Artifacts and feedback

There's a particularly nice discovery here. **Polytoken already has a concept of plugin surfaces.**

The [plugin surfaces documentation](https://docs.polytoken.dev/extending-polytoken/plugin-surfaces/) describes plugin-owned HTML pages, interactive actions, streamed updates and a sample HTML surface plugin. The installed sync schema also contains surface types.

I'd distinguish three things in the UI.

| Content | Intended behavior |
|---|---|
| HTML file | Open an agent-produced document or prototype |
| Plugin surface | Display a live interactive view supplied by Polytoken |
| GUI itself | Enable element-level feedback in development mode |

All three could share the same feedback interaction.

### The feedback workflow I'd want

1. Hold a modifier or activate a pointing tool.
2. Hover an element to highlight it.
3. Click and type a comment.
4. Repeat on other elements.
5. Review the collected comments and send them together.

Each comment could include the relevant element identity, selected text, surrounding content, bounding box and optionally a screenshot crop.

For the GUI's own development mode, we could additionally include source component names and locations where available.

I'd love to get to the point where you can click on the composer and write *“This is about 8px too tall when empty, and the border is too prominent”*, then click a tool row and write *“Make the filename the primary visual element here”*, and submit both to the implementing agent.

That should be available early in development. It would materially improve our ability to iterate on the app itself.

One architectural constraint worth flagging now is that agent-generated HTML needs isolation from the privileged application and its daemon credentials. That's independent of which GUI framework we choose.

## 6. Multiple sessions and machines

I'd make machines almost invisible during ordinary use.

Something like this:

```text
  Search or switch                         ⌘K

  Needs attention                           2

  ▾ polytoken-gui
      Protocol implementation              ◌
      Explore visual directions            ?
      Review architecture

  ▾ rex
      Investigate reconnect                ◌
      Linux integration tests       buildbox

  ▾ personal
      Research notes
```

The project is the primary grouping. A remote host appears as secondary information when relevant.

You should be able to open multiple native windows, drag sessions between them if practical, and return to the exact scroll position, draft and open artifact of each session.

I would avoid adding worktree management, repository abstractions, custom task management or a separate concept of an agent team unless a concrete need emerges.

The daemon owns the session. The GUI owns presentation, navigation, drafts and local preferences.

## 7. Aesthetic direction

I'd like to explore three visual families before settling.

| Direction | Character |
|---|---|
| **Quiet desktop** | Warm neutrals, restrained borders, generous reading space, familiar macOS typography |
| **Precision instrument** | Denser, sharper, more monospace, very deliberate alignment, subtle operational status colors |
| **Editorial workbench** | More distinctive typography, strong reading hierarchy, almost document-like agent answers, large artifact surfaces |

My personal preference for this project is somewhere between the first two, borrowing the reading experience of the third.

I'd like it to feel like an exceptionally well-designed developer tool. Calm when idle, information-rich when busy.

I would actively avoid gradients, glass effects everywhere, oversized cards, glowing AI indicators, excessive animation, and permanently visible controls for things you do twice a week.

## 8. Some engineering findings that affect UX

We can defer the actual stack discussion, but a few findings are relevant already.

- **Direct daemon connections are entirely reasonable.** The protocol supports authenticated snapshots, ordered replay, and recovering from interrupted commands. Outpost is another option for fleet discovery and remote access.
- **There is a good foundation for exhaustive coverage.** The CLI exports OpenAPI, event schemas, sync schemas, tool metadata, slash commands and TUI action metadata. We can make coverage mechanically testable.
- **Unknown messages should be conspicuous and inspectable.** I'd render a compact error at the relevant location, with expandable raw data. An unknown message shouldn't destroy the rest of the session.
- **A web view doesn't commit us to Electron.** A Rust application using the system web view is a serious contender. We'll have an interesting discussion there.
- **The protocol lends itself to deterministic replay testing.** I'd make that central to our eventual testing strategy, including running recorded sessions through the actual GUI.

One discrepancy I found is that your installed binary identifies itself as **0.9.11**, while the published documentation advertises **0.10.2**. I haven't changed anything. I'd follow your preference for a single target version, no runtime version gating and no compatibility machinery.

I also couldn't access Rex's control socket from this sandbox, so my understanding of the TUI comes from its documentation and locally exported command metadata. I'd still like to see your actual TUI setup before finalizing the visual design.

---

## What I'd like to discuss first

There are five questions that I think will have the largest effect on the design.

**1. How do you actually work with agents?**

Are you typically deeply engaged with one session, occasionally checking others? Or are you constantly dispatching work to five or ten sessions and cycling between them? How often do you leave them working unattended?

**2. How much do you enjoy watching the agent work?**

Do you normally read the individual tool calls as they happen, or mostly care about the reasoning, intermediate conclusions and final result? This will strongly influence the default transcript density.

**3. Do you want this to become your primary working environment?**

For example, would you want to review diffs, inspect files, read plans and look at running command output entirely within this GUI? Or do you prefer jumping into your existing editor and Rex for most of that?

**4. How do you feel about the workbench idea?**

Particularly the idea that a conversation can temporarily become secondary to a document, artifact, diff or subagent you're inspecting, while remaining immediately accessible.

**5. Aesthetically, which direction appeals to you most?**

I'd be particularly interested in whether you want something that feels like a highly polished native Mac application, or something more like a sophisticated, dense, keyboard-driven developer environment with its own visual identity.

My strongest opinion at this stage is that **the ability to point at anything in the application and bring it into a conversation** could be the defining feature of this GUI. It's useful for everyday agent work, useful for artifacts, and useful for building the application itself. It also seems achievable without adding much conceptual complexity to Polytoken.

# Me:

1: in the first mockup (atlas/startup report), the two layouts didn't seem to change any actual layout, they just switched between two separate states of the same layout?
I saw the feature of like showing an artifact, being able to comment on it with a conversation sidebar being visible. And that seemed fine


2: If I understand correctly, your idea of workbench first is mostly extra features on top of conversation first, kind of? Allowing me to change the defaults presentation of like showing the conversation over to showing some kind of artifact, Which still keeps the same session, like as the chosen session and any input still is still sent to the same agent. It seems like a good refinement of the conversation first approach. That's like not revolutionary different from the familiar conversation first one, but like that might be just the right size of change. Also seems to me a little bit like Albedo's Canvas 2D map kind of thing, but with like everything being full screen. I guess you could also refine the Workbench first thing as having things be like split views by default. And then you have kind of the, you could like make like a scrolling window manager style variant on the 2D map canvas thing. Kind of like niri or PaperWM instead of a floating window manager. 

I think making it very nice to switch between sessions, and like jumping to ones that need input , filter/highlight the right sessions on the left sidebar in a well-designed way, on top of the like visualization affordances of option B could get me the benefits of option C. seems like a good middle ground of familiar but valuable evolution 

3: I like what you're saying about Making a routine session take variable vertical space. I think that's though what existing desktop agent apps actually do, like Polytoken shows some output for every tool call. For some of them the output is collapsed by default, for some of them the output is actually expanded by default. I always skip this. I have previously actually worked on a GUI first for the Py coding agent. And then when I moved to Polytoken, I re-aimed that GUI on top of Polytoken and it got way too sloppy. And getting it working was like, I kind of bogged myself down and then went just TUI only. So for example, a Codex feature that I really like and that I want to port unless I have an even better idea, is that the output of the agent while the turn is running is Fully displayed and streamed in while the turn is running, but then as soon as the final message arrives, depending on whether that's unambiguous from the protocol, either as soon as the final result starts being streamed in or as soon as the final result is finished, as soon as it's clear from the API messages that the final result is there. All of that mid-turn output is completely hidden in a collapsed but expandable little line that just shows how long the turn worked. And I really love that because for most of my sessions I have some kind of task and while it's running, it is good to see where it's currently going. And like if I'm curious why it's taking so long, seeing what has happened so far and what it's currently doing is valuable. But when it's done, I mostly want to see the summary, the final message of the agent, being able to peek at the contents of the turn is good, but I don't need all of the intermediate output. I do agree keyboard navigation good, selectable text everywhere, yes. A restrained design, no avatars or chat bubbles. I don't need like playful eye candy, but I want it to be pretty but like, you know, I guess in a well-designed way
One thing I also do want is that while tool calls and stuff are being streamed in, I do want them to be summarized like, I don't know, I do prefer red X amount of files. It's fine if the file names are displayed. If there aren't that many, but if like 50 files are being read, it's fine if there's like read 50 files. We don't need to even, we can't show like the amount of edits and like the file names if they're less than like a few. But otherwise we can show the total diff, I guess, and the amount of commands that have been ran and like, I don't know. If there's an ongoing command, show it somehow. There's a few, probably talking features like the shell service tool that should be shown, that should have like a bespoke place in the GUI, for example. I do agree that all of the rows, like tool call summaries should be expandable. Like I want to be able to see all of the details if I want to. But it should be hidden and like very unobtrusive by default. For example, I also don't want a bunch of extra texts like click this to expand. It should be clean by default and then I can show a little bit of help on hover if the help is in any way needed. Like expand/collapse chevrons don't need an explanation in the pop-up. Ähm  it's not a bad idea to have different levels of disclosure that you could cycle through. But I think we can only, we can just implement the most collapsed, the most succinct level of disclosure because this tool is going to be for me and I never need to look at the internals. I read the summary of the agent and if I have a question, I usually ask it again or I actually read the diff of what it did. Most of my workflows also incorporate an automatic commit at the end of the agent turn or definitely the agent session. So we don't need to build a diff. Like we don't need a core featured to show the diff. But like being able to review commits is valuable. So having some kind of shortcut for being able to get a diff visualization in place is maybe not a bad idea. Continuing with reading your response, I agree no LLM powered summarizer. I want to like not needlessly waste tokens. So anything we can do deterministically without losing a lot should be done deterministically. I don't need like an explanation of what the current command does. I can just have the command being be printed as is

Yes, to  having long running work be visible in some way. We do need something kind of similar to what the polytalking TUI does in that it if there's a long running task currently going, you can click on it and see its output and how long it ran and the full command. Similar with subagent. We don't necessarily need to offer showing the subagent's transcript in the full as its own full conversation view. But I mean, I guess we could. I don't know, I don't really care if it's the like displayed as a same kind of live conversation, but I do want to be able to view the subagent transcript. Polytalking TUI also does that. Same with shell invocations, as long as they're like longer running. I think Polytalking has some kind of heuristics there, like if it takes too long, it gets backgrounded and then it's shown as a background job. It would be neat if there was a way to point at stuff in these visualizations and tell the main session, like send a message to the main session with the GUI we're designing here, adding a clear reference to what I was pointing at. So I could ask, hey, why did this job, why is this job taking so long? Or look at this, like this line of the output of that job seems suspicious to me. Please do something about it or whatever. Like that would be a thing that the GUI would make much more doable than like TUI couldn't really do that well. And that could be a killer feature. Like rarely needed, but really nice if it's available. Conversation mini map sounds good. Codex has that. I like it. Or at least Codex has that. I currently don't see it actually. Maybe because I only have one prompt. Polytalking has a feature to go back in time like rewind the conversation to a thing, to a previous message. That should be a button on my prompts in the chat history. That would probably need like an extra confirm click because it's a destructive operation. Yes to making the composer nice, to making it like auto grow in a sensible way, like not waste space but offer enough space so I can properly read what I typed or dictated, I guess. Yes to use the exact same Polytoken interaction styles, especially that pretty much all of the references are done with at slash commands are for actual internal plumbing, like controlling the daemon or maybe the client state in some cases. Pretty much nothing else. Yes, references to anything you can see. I could envision a thing where if you highlight something, either click a hotkey or like if something's highlighted, a little button appears next to it. And if I click that button or press a hotkey, then a little text appears in the prompt. Yeah, like you said, there is like a reference with a highlighted background, a little bit of text that indicates that a link to some thing is in there. I could maybe press that. Like click on the body of that link in the composer and that would jump the view to the place I referenced. So if I'm like constructing a response referencing three things and I need to check what the thing was again, like what the context of the first part of it was again, I can just click the link and move the GUI display to that place. There would be a little X on the top right that appears if I hover over it, so I could delete a reference. And maybe if I hover over it longer or like there's a little pop-up that can like move my mouse into and then it like gets larger. Like be able to get the full, the full contents, I guess, of what the text is actually gonna end up being. And that would be like stuff that's only built in the GUI and like what's sent to the daemon would just be text. And we will define the internal reference like the reference or internal session links in a way that like any reasonable agent will understand what I'm talking about. That's a great idea. I was just coming, also coming up with it while I read the paragraph before you actually said that. So great idea Yes, to artifacts. That sounds great. Pretty much what I see Lavish doing. I know that the author of Polytalkin is a big fan of Lavish and said that they're also working on a GUI. They're just taking so long that I just want to try if I can maybe get a usable one working in my hands before they open theirs up for beta testing. So it makes sense that they're gonna make stuff compatible with a Lavish feedback convenient style workflow. Yeah, your feedback thing is exactly how I see it pretty much. Yes, that's exactly the point I want to go to. I want to be able to click on a like debug mode build of the GUI and be able to give comments on the thing. Either debug mode that has like the commentability enabled for all of its UI elements or maybe we just have all the UI elements of the GUI like available as artifacts, like all of the UI elements get are like easily artifactable when we're building in the repo

multiple sessions? Yeah, that sounds nice. Yeah, I don't want worktree management. We don't need repository abstractions. That's all stuff that I do with hooks and mostly with, actually with agent skills. Like the agents are just instructed to, like I start my agent sessions in a repo and then there's a skill or just an agents MD that instructs them to do all their work in a worktree. The agent creates the worktree by itself and handles everything worktree related.

aesthetic direction seems reasonable.

re polytoken version note and rex, i gave you full access during your turn, might have come too late.
my polytoken binary should be at /Users/timo/.nix-profile/bin/polytoken . 

answers:

1: I both have more exploratory or planning or debugging sessions where I like do interactive stuff or start with a rough high-level question And how the session proceeds depends on the answer of the agent
But specifically implementation sessions are usually started with either a reference to a ticket or a short-ish description of the task. And then I do an in-depth interviewing using the ask user question tool. That leads to a plan and that hands off to an implementation session using an orchestrator pattern with implementer sub-agents and then several rounds of reviews. So straightforward implementation sessions are usually long running, completely unattended. I also have permissions fully bypassed. 

2: not at all. i don't read individual tool calls. I never read reasoning. I usually only read the final message (sometimes skimmed, tbh), unless the session is still in progress and i want to know what's happening right now.

3: yes, as much as is reasonable. review diffs, yeah gladly if it easily fits (tbh we can have a peek at github.com/timofreiberg/lavish-hub where i was experimenting with a unified... hub for all lavish artifacts created on the same machine, with built-in diff viewer and markdown renderer+editor. rarely used it, but i'm gonna want to look at diffs occasionally. It's going to be hard to deterministically tie the diff to the session somehow because I am both gonna be able to want to look at diffs that the agent produced earlier in the session and has since committed and in a separate workspace and it's left that workspace. So we would need some way to know what commit range belongs to the session. Sometimes it could be the in-progress uncommitted changes in the current workspace. By the way, side note, I use JJ VCS system everywhere instead of Git. And sometimes the diffs I want to review are actually like changes from colleagues that I let the agent review for correctness findings, but I also want to peek at the diff. So, yeah. Not fully obvious how to do this from code. Of course, doing it in a way where like there's a tool or something that the agent can call to register a diff freehand would work, but it's not easy. Like if I could pop up a shell within the tool we're building and or just have a like commit range selector in the GUI, that would work. But feels not very clean design-wise

4: Yeah, that seems absolutely reasonable. Like it, that seems pretty much like I can just make different parts attached to the session be displayed full screen. Like that seems very obviously good to me

5: I do like highly polished. I do like it being dense in a way where we don't waste space, but we don't need to show stuff that's not important to show. Like I don't want a needlessly busy UI. Keyboard driven is always good, but where it makes sense, like the mouse should also be able to do everything. Visual identity is welcome, but we don't need to force one. It can be a bit bland at first. I would prefer to first go for polished and accept that it's still a bit bland before I make it like a super unique visual identity

And yeah, the, the like lavish feature of pointing at stuff and referring to that, the thing I pointed at in the conversation seems to me the one new thing bringing to, to bring to the table. Like I would like that, absolutely

One more thing, overnight while just like letting this soak in the back of my head, I had this idea of maybe it would be great if I could, I'm assuming, I'm imagining that by default the sessions are going to be sorted and organized, like grouped by repo. And I had this idea that maybe you could actually like show the entire repo full screen and then there would be like a mini map of all the sessions, like showing a summary somehow, like kind of like a multi-session supervisor view. But then I was thinking like how much could this actually, how usable could this actually be? Because agent responses are usually verbose enough that just showing like three lines is just not going to be helpful. So I'm mentioning this just so either maybe it unblocks you somehow and helps you have good ideas. I assume this won't actually be practical. So I think I don't even want to try it because I just assume like if we have like a bigger like 2D visualization of a bunch of cards for each session, each of these cards is going to be pretty useless. Like I guess we could theoretically have like a 2D like selector for all the sessions. But I'm not sure it's actually going to be helpful. And we can just skip it immediately, I think. But if you have any good ideas about this, then go ahead.


# Carbon

I explored the client protocol and related docs, inspected the local `polytoken` (`0.10.3`) OpenAPI/event/tool/command/theme schemas via `polytoken print`, checked your live `0ge5z3-crate` TUI session via `rex capture`, and reviewed both **Lavish (`lavish-axi`)** and **Albedo**.

### Quick Recon Takeaways (What Shapes the UX)
1. **Polytoken’s protocol is already clean GUI plumbing:**
   - Cursor-replayed ordered sync (`GET /sync` + `GET /events?after=<cursor>`, 39 `SyncRecordKindV1` variants), checkpointed paginated history (`GET /history`), rich live telemetry (`DaemonEvent`, 82 variants), sanitized capability catalog (`GET /daemon-state`), VFS (`GET /vfs*` including themes/skills/facets), `/local-image`, `/jobs*`, `/subagent/{handle}/history`, and first-class **Plugin Surfaces** (`/plugins/{name}/http/{path}`).
   - Because `polytoken print` dumps machine-readable JSON Schemas and OpenAPI specs, we can enforce your **"zero bespoke back-compat / loud error card on unknown message"** rule directly at the deserialization boundary—any unknown variant renders an explicit red `Unknown Protocol Message` card with the raw JSON payload.
2. **Polytoken is not a generic chat bot—it’s an orchestration harness:**
   - Looking at its primitives (and your `rex` session): **Facets** (`plan` → `handoff_plan` → `execute` / `orchestrate`), **Goals** (up to 50 autonomous continuations with fuel + autodrain), **Subagent batches/forks/messaging** sharing `scratch/`, **Tool flows**, **Decision agents** (probability distributions), and **4 kinds of blocking Interrogatives** (permissions with classifier risk/permissiveness reports, `ask_user_question`, `handoff_plan`, goal proposals).
3. **Remote access nuance worth noting early:**
   - Mosh is UDP terminal screen-sync so it can't tunnel HTTP/SSE, *but* Polytoken’s cursor-based `/events?after=<cursor>` journal (`8,192` records / `5 min`, falling back to `GET /sync`) gives us Mosh-like roam resilience for free over auto-reconnecting **SSH local-forwards** (discovering remote `sessions-v1/*/record.json` + reading `credential_file_path` over SSH), alongside optional **Outpost** support.

---

## High-Level UX Proposal: "Instrument Workbench, Not Chat Wrapper"

Let’s look at the spectrum between **Claude/Codex Desktop**, **Albedo’s 2D Canvas**, and a purpose-built **Polytoken Workbench**:

- **Why pure Chat Desktop falls short:** Linear single-chat apps choke when you run 5 sessions across MacBook + Mac Mini, when `orchestrate` spawns 4 parallel subagents, or when `handoff_plan` / an HTML artifact needs surgical review.
- **Why pure 2D Infinite Canvas (Albedo-style) hurts daily productivity:** Panning/zooming 2D space to read dense monospace tool output, diffs, and markdown adds constant trackpad window-management tax and breaks pure-keyboard flow.

Instead, here are **5 UX bets** that keep the TUI’s density and muscle memory where it already shines, while making huge leaps where pixels and a WebView genuinely beat a terminal:

### 1. Spatial Model: **Causal Column Strip (PaperWM / Niri-style Tiling)** vs. **Classic Split Stage**
Keep the core **Session Column** very close to the Polytoken TUI: dense flat cards (zero chat bubbles), keyboard card nav (`Up/Down`, `Left/Right` fold, `Ctrl+R` rewind), pinned `/fyi` (`conversation_update`) band, and the familiar bottom composer + status strip (`cwd`, `jj` change, `facet`, `model(reasoning)`, `perms`, `% context left`, `/`, `@`, `!`).

Where we break free of TUI modals (`/jobs`, `/todo`, plan popups):
- **Option A — Classic 2-Pane Split (Safe, Zed/Antigravity-like):** `[Left Session Rail] | [Main Transcript] | [Context Stage / Sidebar]`. Clicking a subagent, plan, diff, or HTML artifact opens it in the right Stage pane (with tabs).
- **Option B — Causal Column Strip (The "Albedo-without-2D-tax" Moonshot):** Horizontal keyboard-scrollable tiling columns (`Cmd+Opt+←/→`). Opening a subagent from the parent session opens its live card stream as the **next column to the right**; clicking a `scratch/` HTML artifact or diff that subagent touched opens **one column further right**:
  `[Parent: orchestrate] ➔ [Subagent: researcher-2] ➔ [Artifact: arch-plan.html]`
  Zero 2D dragging, deterministic keyboard focus, fits 1–3 columns depending on window width, and mirrors how agent delegation actually branches.

### 2. Multi-Session & Multi-Host: **The "Needs You" Triage Deck**
When running multiple local + remote SSH sessions concurrently (especially with `Goals` and `Autonomous` permissions):
- A compact left rail lists active/saved sessions grouped by **Host / Project**, showing live micro-telemetry (turn running spinner, active subagent count, goal fuel bar, or idle/cache-warm timer).
- Pinned at the top (and bound to a global **"Jump to Next Blocked"** chord, e.g. `Cmd+J`): an **Attention Queue** of every session across all machines currently waiting on an **Interrogative** (`handoff_plan`, permission escalation, `ask_user_question`, blocked goal) or newly idle. You can cycle through blocked sessions, unblock them with `1..6` / `Y` / `N` or inline notes, and keep the whole fleet moving.

### 3. Unified "Lavish-Inside" Surgical Annotation (One Primitive, Four Surfaces)
What makes `lavish-axi` great is replacing *"let me screenshot and describe paragraph 3"* with **anchored pointer/selection annotations sent as a single token-efficient batch**. Because our GUI *is* the Polytoken client, we can make **Point → Comment → Batch Send** a native primitive across four places:
1. **HTML & Mermaid Artifacts (and Plugin Surfaces):** Any `.html` file written/flagged by the agent (e.g. in `scratch/`), standalone Mermaid block, or Polytoken `Plugin Surface` mounts in a sandboxed WebView stage. Click any DOM element, select a text range, or click a Mermaid node → attach margin pins → **Send Batch** formats concise structured selectors/quotes directly into `POST /prompt` (and we can still let agents use `lavish-axi` skills or auto-detect `scratch/*.html`).
2. **Plan Handoff (`handoff_plan`) Upgrade:** In the TUI, refusing a plan gives you one flat feedback box. In the GUI, `handoff_plan` opens the plan document with **Gerrit/Google-Docs-style line & section margin comments**. Drop 5 surgical notes on specific lines, then hit **"Refuse with 5 inline notes"** (serialized cleanly into `POST /interrogative/{id}/respond`) or **"Approve → New Context"**.
3. **Diffs & Flagged Files:** Inline diff cards (`DiffPreviewContent`) and `flag_important` files open for line-anchored comments that queue straight into your prompt composer draft.
4. **In-Vivo Self-Polish Mode ("Meta-Lavish" on the GUI itself):**
   Hit a dev hotkey (e.g. `Cmd+Shift+I`) to enter **UI Critique Mode** over the Polytoken GUI itself. Hovering any widget highlights its box and captures its **component ID, source file path (`data-source`), computed theme tokens, dimensions, and the raw Polytoken state/event backing it**. Drop 4 pins on the live app ("tighten card header padding to 4px", "dim exit_code=0 badge", "move fuel bar left") and send that structured bundle **directly into a Polytoken session running inside the app** on the GUI’s repo.

### 4. Surfacing Polytoken’s Hidden Engine State (High-Signal Instrument Chrome)
Things Polytoken emits on the wire that a GUI can make effortlessly legible:
- **Turn & Context Spine (Visual Rewind + Cache Warmth):** A thin timeline rail/scrubber marking user turns, `facet` switches, `compaction` boundaries, current context fill %, and **prompt-cache warmth** (`cache_warm_result_v1` / `cache_warming_paused_v1`—so you see at a glance if a paused session’s cache went cold). Hovering any marker highlights every card + todo change that `POST /rewind` would roll back.
- **First-Class Tool Cards:** Native micro-renderers for Polytoken’s specific tools—unified/split syntax-highlighted diffs for `file_edit_*`/`patch_edit`, Tufte probability sparkbars for `decision_agent` distributions, live stdout/stderr tail + `Ctrl+B` background button for `shell_exec`/`shell_service`, nested step trace for `tool_flow`, and risk/permissiveness badges on `Autonomous` permission escalations.

### 5. Visual Aesthetic
- **Industrial / Instrument Minimalism:** Hairline `1px` borders, zero rounded speech bubbles, zero drop-shadow clutter, ultra-fast keyboard command palette, monospace-forward typography (with optional clean sans for prose blocks), and **direct CSS variable mapping from `polytoken theme tokens`** (`default`, `boringcyberpunk`, `rose-pine`, plus custom user themes via `/vfs`).

---

## Decisions to Riff On First (UX Direction)

Before we lock UX and move to the Rust/WebView architecture & overnight verification harness, where do your instincts land on these?

1. **Workspace Geometry:** Do you prefer **Classic Split Stage** (transcript + 1 tabbed right inspector/artifact stage), **Causal Column Strip** (PaperWM-style keyboard-scrollable horizontal panes for `[Parent] → [Subagent] → [Artifact]`), or free tiling splits (tmux/Rex-style arbitrary splits inside the window)?
2. **Multi-Session Workflow:** How many sessions/machines do you typically drive at once—do you want a persistent **Left Fleet Rail + "Needs You" Attention Queue**, or an ultra-minimal single-session window by default (like the TUI) with a quick switcher / multi-window OS model?
3. **HTML Artifacts Contract:** For rich artifacts, do you want:
   - **(a)** Zero-ceremony auto-detection (any `.html` written to `scratch/` or flagged with `flag_important`, plus fenced HTML/Mermaid blocks and Polytoken Plugin Surfaces, opens/updates live in the Stage with built-in Lavish-style element/text/Mermaid annotation),
   - **(b)** Compatibility with actual `lavish-axi` CLI sessions (either embedding its local URL or speaking a lightweight CLI helper so existing `lavish` skills work unmodified), or both?
4. **Aesthetic & Density:** Should the default visual rhythm feel closer to **Zed / Linear** (crisp dark UI chrome, proportional font for assistant prose, monospace for tools/code) or **Retina Terminal / Teenage Engineering** (more tabular/monospace-heavy, high-contrast status strips, closer to a supercharged GUI version of `Boring Cyberpunk` / `Polytoken Default`)?
5. **Scope Check on TUI Configurator (`polytoken config ui`):** Should the GUI focus strictly on **driving & supervising sessions** (delegating provider/auth/config editing to `polytoken config` / raw config files for v1), or do you want provider/MCP/model-group configuration UI inside the app too?


# Me:

re 1:
Yeah, I could Absolutely. Imagine showing extra things I opened manually as a horizontally scrollable sequence of nearly full-screen things that I could scroll through. I could imagine that I would still want a short sidebar window available that shows me all of the extra context things. It could maybe minimize by default as soon as I have more than one expanded thing, but I could always expand the sidebar to see all the sub-agents and all the artifacts and open another one and scroll through three sub-agents and five artifacts or something. That seems very reasonable to me. I would be totally willing to try that. 

2: I don't think we actually need to build an attention queue because I want to archive all the sessions I'm actually done with, kind of like how I do it in my terminal setup. I just exit out of the sessions that I'm done with. I'm going to do a similar thing likely with a GUI, and so I should have less than 20 sessions actually visible at once. If there's three or four waiting for me somehow, if they're all at the top or if they're scattered across the sidebar but with a good visual highlight, that's going to be both totally fine. And we can have a hotkey that gives me a well-designed session switcher, and that could list the ones requiring attention at the top. 

3:
Yes to HTML and awesome-mermaid and also markdown artifacts, absolutely. Hand-off plan, I am absolutely in favor of making that use the lavish style annotating thing. A diff viewer with the same kind of feature is absolutely also something I would like. And yeah, a meta-lavish on the GUI, I would really like that. That's exactly how I imagine it being nice to polish the GUI itself. 

4: That's very interesting. I didn't actually know that prompt cache state is accessible from the daemon. Absolutely, I want a timeline rail, like a minimap visualization, to be able to easily navigate between my prompts. My previous prompts in the history should have a button that is displayed once I hover over it that allows me to rewind to that prompt. Agreed, making the session history visible in a clean, visible, but elegant way. And if we can make the prompt cache state visible, that's going to be awesome. I don't disagree with displaying tools, but I think the default view should be that all tool calls within a turn are shown as summarized and collapsed as possible. If I click on it to expand it, then we can add nice rendering. That's also a low priority because I mostly don't read tool results. I read the final response of an agent most of the time, and I pretty much only look at the in-progress state if I am waiting for a session to finish and I check on it and I see that it's still in progress and I see what it's currently doing. Seeing that it edited some files is usually enough for me. I pretty much never interfere with an agent while it's running. If it did it wrong, I either tell it to fix something once it's done, or I just stop the session and start a retry or undo session separately afterwards, but I don't micromanage agents while they're running. 

5: That all seems reasonable to me. Having the Polytoken theme be the way to theme the GUI would be a great integration. The rest all sounds like a reasonable default. I'm going to need an actual mockup at some point. I think actual prose output should use a non-monospace font though. It should use a clean sans. Most of the text that's displayed is going to be prose, so monospace forward is not gonna actually happen.

decisions:

1: I think I would like a causal column strip that happens to look like a classic split if I only have two things being displayed, but as soon as I display the third thing, I will notice it actually scrolls horizontally. I think I would like the splits to be reorderable if I wanted to. Maybe we could do a thing where there's a hotkey that zooms out and shows me an overview so I can drag and drop them in a different order. If I have seven open, zoom out and click the second one is faster than pressing the jump to previous hotkey five times, but that's a detail. 

2: I usually have up to five sessions in progress at once, and it is unfortunately common for me to still have something to read or some decision to do once a session is done. That's why I usually have a bunch of finished sessions open. So I think I do want a persistent left sidebar containing all of the sessions that the GUI knows about. I don't know if I need an attention queue. I think we could just have all sessions visible with a stable order and just have indicators and colors show me which ones need my input. They're all going to fit on one page, so that's not going to be an issue that way. 

3: I think it would be neat if we could make something that behaves like Lavish be just a first-class citizen, so I could just tell the agent to make me an HTML whatever I currently need. Polytoken's existing instructions would cause any agent to write it from scratch, and then the GUI could just auto-detect that and offer auto-open or at least offer opening it, or just a right sidebar or a side window listing stuff attached to the session, like long-running shell processes or sub-agents could then also list artifacts and I could click on it as soon as it appears. 

4: I haven't used Zed's agent stuff, but I like the default style of Zed. I want crisp dark UI, definitely proportional font, monospace for tools/code, and I want it more towards the minimalist direction. 

5: The GUI can omit the config stuff for now. I do most of my config changes via agent. We do need to offer turning MCP on and off in the GUI, but my requirement of offering all of the in-session commands that the TUI offers makes that clear already. It would be good to offer the entire polytoken CLI surface in the GUI at some point, but I don't use the config in the CLI, so we can just defer that for now. 

