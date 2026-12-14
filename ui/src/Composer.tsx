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
  Square,
  X,
  ImagePlus,
} from "lucide-solid";
import type { Live } from "./live";
import type { SessionViewSnapshot } from "./bridge-contract";
import { local } from "./model";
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
    initial = local<DraftPayload>(key, { parts: [], images: [] }),
    call = p.client.call,
    writeDraftStore = (sessionKey: string, value: DraftPayload | null) =>
      p.client.putStore("prompt_drafts", sessionKey, value);
  let el!: HTMLDivElement,
    file!: HTMLInputElement,
    range: Range | undefined;
  const [images, setImages] = createSignal<DraftImage[]>(initial.images),
    [status, info] = createSignal(""),
    [sending, wait] = createSignal(false),
    [suggestions, suggest] = createSignal<string[]>([]),
    [preview, peek] = createSignal(""),
    [content, update] = createSignal("");
  const active = () =>
    p.view.transcript.some(
      (t) => t.kind === "turn" && t.completion.state === "in_progress",
    );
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
  function chip(r: Reference) {
    refs.set(r.uid, r);
    const e = document.createElement("span");
    e.className = "chip";
    e.contentEditable = "false";
    e.dataset.uid = r.uid;
    const link = document.createElement("button");
    link.textContent = r.title + (r.note ? " · " + r.note : "");
    link.onclick = () => jump(r);
    link.onmouseenter = () => peek(serialize(r));
    link.onmouseleave = () => peek("");
    const x = document.createElement("button");
    x.title = "Remove reference";
    x.textContent = "×";
    x.onclick = () => {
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
      else {
        if (n.nodeName === "BR" || n.nodeName === "DIV") list.push("\n");
        n.childNodes.forEach(read);
      }
    }
    el.childNodes.forEach(read);
    return list;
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
    const value = syncContent();
    if (!recordDraftEdit(id, value, writeDraftStore))
      info("Could not save this draft locally. Keep this view open.");
  }
  function clearMounted() {
    if (el) el.replaceChildren();
    range = undefined;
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
    onCleanup(() => document.removeEventListener("selectionchange", remember));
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
  async function command(text: string) {
    const [raw, ...words] = text.split(/\s+/),
      arg = words.join(" "),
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
      case "/model":
        if (cmd === "/model" && arg) {
          await call({ type: "set_model", session_key, model: arg });
          break;
        }
      case "/goal":
      case "/permissions":
      case "/model-option":
      case "/mcp":
        p.api().open({ id: "controls", kind: "tools", title: "Settings" });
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
      case "/gui-feedback": {
        if (!arg) {
          info("Point at UI elements or add notes after /gui-feedback.");
          return false;
        }
        const saved = await call({
          type: "submit_gui_feedback",
          text: arg,
          context: id + " (" + (p.view.header.title || "session") + ")",
        });
        info("Sent to GUI builder inbox · " + saved.saved_path);
        break;
      }
      default:
        throw Error("Unsupported command " + raw);
    }
    return true;
  }
  async function sendGuiFeedback() {
    if (sending() || !p.client.boot.dev_ui_feedback_enabled) return;
    syncContent();
    const text = content().trim();
    if (!text) {
      info("Point at UI elements (⌘⇧C) or type notes first, then press ⌘⇧↵.");
      return;
    }
    const draft = crypto.randomUUID();
    recordDraftSubmission(id, draft);
    wait(true);
    info("");
    try {
      await call({
        type: "submit_gui_feedback",
        text,
        context: id + " (" + (p.view.header.title || "session") + ")",
      });
      reconcileAcceptedDraft(id, draft, writeDraftStore);
      info("Sent to GUI builder inbox");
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
    const text = content().trim();
    if (!text && !images().length) return;
    const draft = crypto.randomUUID();
    recordDraftSubmission(id, draft);
    wait(true);
    info("");
    try {
      if (text.startsWith("/")) {
        if (!(await command(text))) {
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
        <pre class="preview">{preview()}</pre>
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
        onInput={save}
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
            suggest([]);
            return;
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
        <button
          class="fill truncate"
          onClick={() =>
            p.api().open({ id: "controls", kind: "tools", title: "Settings" })
          }
        >
          {p.view.header.active_model} {p.view.header.reasoning_effort}
        </button>
        <Show when={active()}>
          <button
            title="Cancel turn"
            onClick={() =>
              call({ type: "cancel_turn", session_key: id }).catch((e) =>
                info(String(e)),
              )
            }
          >
            <Square />
          </button>
        </Show>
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
