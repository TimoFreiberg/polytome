import {
  createSignal,
  onMount,
  For,
  Show,
  onCleanup,
  createEffect,
} from "solid-js";
import {
  ArrowUp,
  MousePointer2,
  SendToBack,
  X,
  ImagePlus,
} from "lucide-solid";
import type { Live } from "./live";
import type { SessionViewSnapshot } from "./bridge-contract";
import { local, persist } from "./model";
import type { StripActions } from "./Strip";
import { Point, type Reference, serialize } from "./point";
import {
  cancelDraftSubmission,
  reconcileAcceptedDraft,
  recordDraftEdit,
  recordDraftSubmission,
  registerMountedDraftEditor,
  type DraftImage,
  type DraftPayload,
} from "./drafts";
export function Composer(p: {
  client: Live;
  view: SessionViewSnapshot;
  api: () => StripActions;
}) {
  const id = p.view.session_key,
    key = "draft:" + id,
    histKey = "prompt-history:" + id,
    initial = local<DraftPayload>(key, { parts: [], images: [] }),
    call = p.client.call,
    writeDraftStore = (sessionKey: string, value: DraftPayload | null) =>
      p.client.putStore("prompt_drafts", sessionKey, value);
  let el!: HTMLDivElement,
    file!: HTMLInputElement,
    range: Range | undefined,
    peekTimer: number | undefined,
    historyIdx = -1,
    stashedDraft: DraftPayload | null = null,
    applyingHistory = false;
  const [images, setImages] = createSignal<DraftImage[]>(initial.images),
    [localSent, setLocalSent] = createSignal<string[]>(
      local<string[]>(histKey, []),
    ),
    [status, info] = createSignal(""),
    [sending, wait] = createSignal(false),
    [suggestions, suggest] = createSignal<string[]>([]),
    [preview, peek] = createSignal(""),
    [content, update] = createSignal("");
  const activeTurn = () => {
    for (let i = p.view.transcript.length - 1; i >= 0; i -= 1) {
      const item = p.view.transcript[i];
      if (item.kind === "turn" && item.completion.state === "in_progress") {
        return item;
      }
    }
    return undefined;
  };
  const refs = new Map<string, Reference>();
  function jump(r: Reference) {
    p.api().open({ id: r.pane, title: r.title, kind: "details" });
    requestAnimationFrame(() => {
      let root = document.querySelector(
        '[data-pane="' + CSS.escape(r.pane) + '"]',
      );
      if (r.turn)
        root =
          root?.querySelector('[data-turn="' + CSS.escape(r.turn) + '"]') ||
          null;
      const node = r.anchor
        ? root?.querySelector('[data-origin="' + CSS.escape(r.anchor) + '"]')
        : root;
      if (!node) {
        info("Source unavailable. The quote is still in the draft.");
        return;
      }
      node.scrollIntoView({ block: "center", inline: "nearest" });
      node.classList.add("target");
      setTimeout(() => node.classList.remove("target"), 1600);
    });
  }
  function openPeek(text: string) {
    clearTimeout(peekTimer);
    peek(text);
  }
  function scheduleClosePeek() {
    clearTimeout(peekTimer);
    peekTimer = window.setTimeout(() => peek(""), 180);
  }
  onCleanup(() => clearTimeout(peekTimer));
  function chip(r: Reference) {
    refs.set(r.uid, r);
    const e = document.createElement("span");
    e.className = "chip";
    e.contentEditable = "false";
    e.dataset.uid = r.uid;
    const link = document.createElement("button");
    link.textContent = r.title + (r.note ? " · " + r.note : "");
    link.onclick = () => jump(r);
    link.onmouseenter = () => openPeek(serialize(r));
    link.onmouseleave = scheduleClosePeek;
    const x = document.createElement("button");
    x.title = "Remove reference";
    x.textContent = "×";
    x.onclick = () => {
      clearTimeout(peekTimer);
      peek("");
      e.remove();
      save();
    };
    e.append(link, x);
    return e;
  }
  function parts() {
    const list: DraftPayload["parts"] = [];
    function read(n: Node) {
      if (n.nodeType === 3) list.push(n.textContent || "");
      else if (
        n instanceof HTMLElement &&
        n.dataset.uid &&
        refs.has(n.dataset.uid)
      )
        list.push(refs.get(n.dataset.uid)!);
      else if (n.nodeName === "BR") list.push("\n");
      else if (n.nodeName === "DIV" || n.nodeName === "P") {
        if (list.length > 0) list.push("\n");
        if (n.childNodes.length === 1 && n.firstChild?.nodeName === "BR") {
          if (list.length === 0 && n.nextSibling) list.push("");
          return;
        }
        n.childNodes.forEach(read);
      } else {
        n.childNodes.forEach(read);
      }
    }
    el.childNodes.forEach(read);
    return list;
  }
  function promptHistory(): string[] {
    const out: string[] = [];
    const pushUnique = (raw: string | undefined | null) => {
      const text = raw?.trim();
      if (text && out[out.length - 1] !== text) out.push(text);
    };
    const transcriptPrompts: string[] = [];
    for (const item of p.view.transcript) {
      if (item.kind === "turn") {
        const text = item.user_prompt?.text?.trim();
        if (text) transcriptPrompts.push(text);
      }
    }
    const localItems = localSent();
    let localCursor = 0;
    for (const tp of transcriptPrompts) {
      const matchIdx = localItems.indexOf(tp, localCursor);
      if (matchIdx !== -1) {
        for (let i = localCursor; i < matchIdx; i += 1) {
          pushUnique(localItems[i]);
        }
        localCursor = matchIdx + 1;
      }
      pushUnique(tp);
    }
    for (let i = localCursor; i < localItems.length; i += 1) {
      pushUnique(localItems[i]);
    }
    return out;
  }
  function applyDraftToDom(payload: DraftPayload) {
    applyingHistory = true;
    try {
      el.replaceChildren();
      refs.clear();
      setImages(payload.images);
      for (const part of payload.parts) {
        el.append(
          typeof part === "string" ? document.createTextNode(part) : chip(part),
        );
      }
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      range = r.cloneRange();
      syncContent();
    } finally {
      applyingHistory = false;
    }
  }
  function hasLineBreakAroundCaret(dir: "before" | "after"): boolean {
    if (!content().includes("\n")) return false;
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return false;
    if (!sel.isCollapsed) return true;
    const caret = sel.getRangeAt(0);
    if (!el.contains(caret.startContainer)) return false;
    const slice = document.createRange();
    slice.selectNodeContents(el);
    if (dir === "before") {
      slice.setEnd(caret.startContainer, caret.startOffset);
    } else {
      slice.setStart(caret.endContainer, caret.endOffset);
    }
    const frag = slice.cloneContents();
    if (frag.querySelector("br, div, p")) {
      // An empty trailing wrapper with no text doesn't represent a line break.
      const text = frag.textContent || "";
      if (text.length > 0 || frag.querySelectorAll("br, div, p").length > 1)
        return true;
      const single = frag.querySelector("br, div, p");
      if (single?.nodeName === "BR") return true;
    }
    return (frag.textContent || "").includes("\n");
  }
  function stepPromptHistory(delta: -1 | 1): boolean {
    const entries = promptHistory();
    if (!entries.length) return false;
    if (delta === -1) {
      if (historyIdx < 0) {
        stashedDraft = { parts: parts(), images: [...images()] };
        historyIdx = entries.length - 1;
      } else if (historyIdx > 0) {
        historyIdx -= 1;
      } else {
        return true;
      }
      applyDraftToDom({ parts: [entries[historyIdx]], images: [] });
      return true;
    }
    if (historyIdx < 0) return false;
    if (historyIdx < entries.length - 1) {
      historyIdx += 1;
      applyDraftToDom({ parts: [entries[historyIdx]], images: [] });
      return true;
    }
    const restorePayload = stashedDraft ?? { parts: [], images: [] };
    historyIdx = -1;
    stashedDraft = null;
    applyDraftToDom(restorePayload);
    return true;
  }
  function syncContent(): DraftPayload {
    const value: DraftPayload = { parts: parts(), images: images() };
    update(
      value.parts
        .map((i) => (typeof i === "string" ? i : serialize(i)))
        .join(""),
    );
    return value;
  }
  function save() {
    if (!applyingHistory) {
      historyIdx = -1;
      stashedDraft = null;
    }
    const value = syncContent();
    if (!recordDraftEdit(id, value, writeDraftStore))
      info("Could not save this draft locally. Keep this view open.");
  }
  function clearMounted() {
    if (el) el.replaceChildren();
    range = undefined;
    historyIdx = -1;
    stashedDraft = null;
    refs.clear();
    setImages([]);
    update("");
  }
  function remember() {
    let sel = getSelection();
    if (
      sel?.rangeCount &&
      el.contains(sel.anchorNode) &&
      el.contains(sel.focusNode)
    )
      range = sel.getRangeAt(0).cloneRange();
  }
  function insert(value: Reference | string) {
    let n =
      typeof value === "string" ? document.createTextNode(value) : chip(value);
    const r =
      range && el.contains(range.startContainer)
        ? range
        : document.createRange();
    if (r !== range) {
      r.selectNodeContents(el);
      r.collapse(false);
    }
    r.deleteContents();
    r.insertNode(n);
    r.setStartAfter(n);
    r.collapse(true);
    range = r;
    save();
    if (el.closest("[hidden]")) p.api().action("composer");
    el.focus();
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    range = r.cloneRange();
  }
  onMount(() => {
    const unregister = registerMountedDraftEditor(id, clearMounted);
    onCleanup(unregister);
    const current = local<DraftPayload>(key, { parts: [], images: [] });
    setImages(current.images);
    for (let part of current.parts)
      el.append(
        typeof part === "string" ? document.createTextNode(part) : chip(part),
      );
    syncContent();
    document.addEventListener("selectionchange", remember);
    const onWindowKey = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        e.defaultPrevented ||
        e.repeat ||
        e.key !== "Escape"
      )
        return;
      if (
        document.querySelector(
          '.overlay, .toast, .pin, .context-menu, .foot-pop, [title="Close overview"], [title="Restore panes"]',
        )
      )
        return;
      if (
        e.target instanceof HTMLElement &&
        e.target.closest(".settings, input, textarea, select")
      )
        return;
      if (suggestions().length) {
        e.preventDefault();
        suggest([]);
        return;
      }
      const turn = activeTurn();
      if (turn) {
        const generation =
          typeof turn.generation === "number" ? turn.generation : null;
        const prompt_id = turn.prompt_id?.trim() || null;
        if (generation === null && prompt_id === null) return;
        e.preventDefault();
        void call({
          type: "cancel_turn",
          session_key: id,
          generation,
          prompt_id,
        }).catch((err) => info(String(err)));
      }
    };
    window.addEventListener("keydown", onWindowKey);
    onCleanup(() => {
      document.removeEventListener("selectionchange", remember);
      window.removeEventListener("keydown", onWindowKey);
    });
  });
  async function attach(files: FileList | null) {
    for (const f of Array.from(files || [])) {
      if (!f.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        setImages((img) => [
          ...img,
          {
            media_type: f.type,
            data_base64: String(reader.result).split(",")[1],
          },
        ]);
        save();
      };
      reader.readAsDataURL(f);
    }
  }
  createEffect(() => {
    const text = content(),
      word = text.split(/\s/).at(-1) || "";
    if (/^\/\S*$/.test(text)) {
      suggest(
        p.client.boot.slash_commands
          .map((s) => s.canonical)
          .filter((s) => s.startsWith(text))
          .slice(0, 7),
      );
      return;
    }
    suggest([]);
    if (word.startsWith("@")) {
      const timer = setTimeout(
        () =>
          void call({
            type: "search_session_files",
            session_key: id,
            query: word.slice(1),
            limit: 8,
          })
            .then((r) => {
              if (content() === text)
                suggest(r.entries.map((e) => "@" + e.path));
            })
            .catch((e) => info(String(e))),
        180,
      );
      onCleanup(() => clearTimeout(timer));
    }
  });
  function complete(name: string) {
    const last = content().split(/\s/).at(-1) || "";
    insert(name.slice(last.length) + " ");
    suggest([]);
  }
  async function deliverGuiFeedback(rawBody: string): Promise<boolean> {
    if (!p.client.boot.dev_ui_feedback_enabled) {
      throw Error("GUI feedback mode is disabled in this build.");
    }
    if (images().length > 0) {
      info(
        "Remove attached images before sending UI feedback, or send as a session prompt.",
      );
      return false;
    }
    const preserved = rawBody.replace(/^\n+|\s+$/g, "");
    if (!preserved) {
      info("Point at UI elements (⌘⇧C) or type notes first, then press ⌘⇧↵.");
      return false;
    }
    const saved = await call({
      type: "submit_gui_feedback",
      text: preserved,
      context: id + " (" + (p.view.header.title || "session") + ")",
    });
    info("Sent to GUI builder inbox · " + saved.saved_path);
    return true;
  }
  async function command(rawText: string) {
    const trimmed = rawText.trim(),
      [raw, ...words] = trimmed.split(/\s+/),
      arg = words.join(" "),
      rawBody = rawText.replace(/^\s*\S+[ \t]*\n?/, ""),
      cmd =
        p.client.boot.slash_commands.find(
          (s) => s.canonical === raw || s.aliases.includes(raw),
        )?.canonical || raw;
    const session_key = id;
    switch (cmd) {
      case "/clear":
        if (!confirm("Clear the working context?")) return false;
        await call({ type: "clear_context", session_key });
        break;
      case "/compact":
        await call({
          type: "compact_context",
          session_key,
          instructions: arg || null,
        });
        break;
      case "/title":
        await call({ type: "set_title", session_key, title: arg || null });
        break;
      case "/reset-shell":
        await call({ type: "reset_shell", session_key });
        break;
      case "/daemon-reload":
        await call({ type: "reload_daemon", session_key });
        break;
      case "/star-session":
        await call({ type: "toggle_star", session_key });
        break;
      case "/bg-shell":
        await call({ type: "background_current_tool", session_key });
        break;
      case "/export-session":
        info(
          (await call({ type: "export_session_html", session_key })).saved_path,
        );
        break;
      case "/version":
        info(p.client.boot.polytoken_binary_version);
        break;
      case "/fyi":
        info(p.view.fyi_updates.join("\n") || "No updates");
        break;
      case "/help":
        info(
          p.client.boot.slash_commands
            .map((x) => x.canonical + " " + x.description)
            .join("\n"),
        );
        break;
      case "/facet":
        if (arg) {
          await call({ type: "set_facet", session_key, facet: arg });
          break;
        }
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "facet" },
          }),
        );
        break;
      case "/model":
        if (arg) {
          await call({ type: "set_model", session_key, model: arg });
          break;
        }
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "model" },
          }),
        );
        break;
      case "/goal":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "goal" },
          }),
        );
        break;
      case "/permissions":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "permissions" },
          }),
        );
        break;
      case "/mcp":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "settings" },
          }),
        );
        break;
      case "/model-option":
        window.dispatchEvent(
          new CustomEvent("pt-session-popup", {
            detail: { session_key, kind: "advanced" },
          }),
        );
        break;
      case "/jobs": {
        const j =
          p.view.attached.jobs.find((j) => j.handle === arg) ||
          p.view.attached.jobs[0];
        if (j)
          p.api().open({ id: "job:" + j.handle, kind: "job", title: j.label });
        else info("No jobs");
        break;
      }
      case "/todo":
        if (p.view.attached.todos.length)
          p.api().open({ id: "todos", kind: "todos", title: "Todos" });
        else info("No todos");
        break;
      case "/lsp":
        info(
          JSON.stringify(
            await call({ type: "lsp_status", session_key }),
            null,
            2,
          ),
        );
        break;
      case "/plugins":
        info(JSON.stringify(p.view.catalog.plugins, null, 2));
        break;
      case "/refresh":
        await p.client.refresh(id);
        break;
      case "/feedback": {
        const report = arg || prompt("Feedback to share with Polytoken");
        if (!report || !confirm("Send this feedback report to Polytoken?"))
          return false;
        await call({
          type: "submit_feedback_report",
          session_key,
          message: report,
          artifact_ids: [],
        });
        info("Report submitted");
        break;
      }
      case "/theme":
        document
          .querySelector<HTMLButtonElement>('[title="Appearance"]')
          ?.click();
        break;
      case "/quit":
        document
          .querySelector<HTMLButtonElement>(".session.chosen .archive")
          ?.click();
        return false;
      case "/detach":
        info("Switch sessions to detach. Archive stops the daemon.");
        break;
      case "/license":
        info(
          "Run polytoken --help or see https://docs.polytoken.dev for license information.",
        );
        break;
      case "/inputdebug":
        info(
          "Input · " +
            (el.isContentEditable ? "editable" : "read-only") +
            " · " +
            navigator.platform,
        );
        break;
      case "/rewind":
        info("Use Rewind on the prompt to return to.");
        break;
      case "/gui-feedback":
        return await deliverGuiFeedback(rawBody);
      default:
        throw Error("Unsupported command " + raw);
    }
    return true;
  }
  async function sendGuiFeedback() {
    if (sending() || !p.client.boot.dev_ui_feedback_enabled) return;
    syncContent();
    const raw = content();
    const draft = crypto.randomUUID();
    recordDraftSubmission(id, draft);
    wait(true);
    info("");
    try {
      if (!(await deliverGuiFeedback(raw))) {
        cancelDraftSubmission(id, draft);
        return;
      }
      historyIdx = -1;
      stashedDraft = null;
      reconcileAcceptedDraft(id, draft, writeDraftStore);
    } catch (e) {
      cancelDraftSubmission(id, draft);
      info(String(e));
    } finally {
      wait(false);
    }
  }
  async function send() {
    if (sending()) return;
    syncContent();
    const raw = content(),
      text = raw.trim();
    if (!text && !images().length) return;
    const draft = crypto.randomUUID();
    recordDraftSubmission(id, draft);
    wait(true);
    info("");
    try {
      if (text.startsWith("/")) {
        if (!(await command(raw))) {
          cancelDraftSubmission(id, draft);
          return;
        }
      } else if (text.startsWith("!")) {
        let result = await call({
          type: "run_local_shell",
          session_key: id,
          command: text.slice(1),
        });
        info(result.stdout + result.stderr);
      } else {
        const ack = await call({
          type: "send_prompt",
          session_key: id,
          client_draft_id: draft,
          text,
          images: images(),
        });
        if (
          ack.client_draft_id !== draft ||
          !["accepted", "queued"].includes(ack.disposition)
        ) {
          cancelDraftSubmission(id, draft);
          throw Error("Unconfirmed prompt. Check the session before retrying.");
        }
      }
      if (text && !/^\/gui-feedback(?:\s|$)/.test(text)) {
        const nextHistory = [
          ...localSent().filter((_, i, a) => i < a.length - 1 || a[i] !== text),
          text,
        ].slice(-100);
        setLocalSent(nextHistory);
        persist(histKey, nextHistory);
      }
      historyIdx = -1;
      stashedDraft = null;
      reconcileAcceptedDraft(id, draft, writeDraftStore);
    } catch (e) {
      cancelDraftSubmission(id, draft);
      info(String(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div class="compose">
      <Point client={p.client} insert={insert} />
      <Show when={preview()}>
        <pre
          class="preview"
          onMouseEnter={() => clearTimeout(peekTimer)}
          onMouseLeave={scheduleClosePeek}
        >
          {preview()}
        </pre>
      </Show>
      <Show when={suggestions().length}>
        <div class="suggestions">
          <For each={suggestions()}>
            {(s) => (
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => complete(s)}
              >
                {s}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={status()}>
        <div class="notice">
          <button title="Dismiss message" onClick={() => info("")}>
            <X />
          </button>
          {status()}
        </div>
      </Show>
      <For each={p.view.queued_inputs}>
        {(item, i) => (
          <div class="row">
            <span class="fill truncate">{item.preview}</span>
            <Show when={i() === p.view.queued_inputs.length - 1}>
              <button
                onClick={() =>
                  call({
                    type: "dequeue_newest_prompt",
                    session_key: id,
                  }).catch((e) => info(String(e)))
                }
              >
                Withdraw
              </button>
            </Show>
          </div>
        )}
      </For>
      <div class="row">
        <For each={images()}>
          {(img, i) => (
            <button
              title="Remove image"
              onClick={() => {
                setImages(images().filter((x) => x !== img));
                save();
              }}
            >
              <img
                width="34"
                src={"data:" + img.media_type + ";base64," + img.data_base64}
              />
              <X />
            </button>
          )}
        </For>
      </div>
      <div
        data-composer
        contenteditable="true"
        role="textbox"
        aria-label="Message session"
        ref={el}
        onInput={() => {
          if (!applyingHistory) {
            historyIdx = -1;
            stashedDraft = null;
          }
          save();
        }}
        onDrop={(e) => e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault();
          if (e.clipboardData?.files.length) void attach(e.clipboardData.files);
          else
            document.execCommand(
              "insertText",
              false,
              e.clipboardData?.getData("text/plain") || "",
            );
        }}
        onKeyDown={(e) => {
          if (e.isComposing) return;
          if (e.key === "Escape") {
            if (suggestions().length) {
              e.preventDefault();
              e.stopPropagation();
              suggest([]);
            }
            return;
          }
          if (
            !e.metaKey &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.shiftKey &&
            !suggestions().length
          ) {
            if (e.key === "ArrowUp" && !hasLineBreakAroundCaret("before")) {
              if (stepPromptHistory(-1)) {
                e.preventDefault();
                return;
              }
            }
            if (
              e.key === "ArrowDown" &&
              historyIdx >= 0 &&
              !hasLineBreakAroundCaret("after")
            ) {
              if (stepPromptHistory(1)) {
                e.preventDefault();
                return;
              }
            }
          }
          if (e.key === "Tab" && suggestions().length) {
            e.preventDefault();
            complete(suggestions()[0]);
          }
          if (
            e.key === "Enter" &&
            (e.metaKey || e.ctrlKey) &&
            e.shiftKey &&
            p.client.boot.dev_ui_feedback_enabled
          ) {
            e.preventDefault();
            if (!e.repeat) void sendGuiFeedback();
            return;
          }
          if (e.key === "Enter" && !e.shiftKey && e.target === el) {
            e.preventDefault();
            if (!e.repeat) void send();
          }
        }}
      />
      <div class="row">
        <button
          title="Point and comment"
          data-point
          onClick={() => window.dispatchEvent(new Event("pt-point"))}
        >
          <MousePointer2 />
        </button>
        <Show when={p.client.boot.dev_ui_feedback_enabled}>
          <button
            title="Send UI feedback to builder (⌘⇧↵)"
            data-gui-feedback
            disabled={sending()}
            onClick={() => void sendGuiFeedback()}
          >
            <SendToBack />
          </button>
        </Show>
        <input
          type="file"
          accept="image/*"
          hidden
          multiple
          ref={file}
          onChange={() => {
            void attach(file.files);
            file.value = "";
          }}
        />
        <button title="Attach image" onClick={() => file.click()}>
          <ImagePlus />
        </button>
        <span class="fill" />
        <button
          class="primary"
          disabled={sending()}
          title="Send"
          onClick={send}
        >
          <ArrowUp />
        </button>
      </div>
    </div>
  );
}
