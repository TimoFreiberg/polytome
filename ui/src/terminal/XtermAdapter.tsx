import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { activeKeysFor, isImeEvent } from "../keys";
import { writeClipboard } from "../model";
import { themeRootOf } from "../themeVars";
import { openExternalUrl } from "../transport";

export function isSafeExternalUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalSearchResults {
  resultIndex: number;
  resultCount: number;
}

export interface TerminalHandle {
  mount(container: HTMLElement): void;
  unmount(): void;
  write(data: Uint8Array | string): void;
  focus(): void;
  fit(): TerminalSize | null;
  updateTheme(): void;
  clear(): void;
  clearScrollback(): void;
  findNext(query: string, opts?: { caseSensitive?: boolean; incremental?: boolean }): boolean;
  findPrevious(query: string, opts?: { caseSensitive?: boolean }): boolean;
  clearSearch(): void;
  onSearchResults(cb: (res: TerminalSearchResults) => void): () => void;
  getSelection(): string;
  getText(): string;
  getSize(): TerminalSize;
  onData(cb: (data: string) => void): () => void;
  onResize(cb: (size: TerminalSize) => void): () => void;
  onSelectionChange(cb: (selection: string) => void): () => void;
  onClipboardError(cb: (message: string) => void): () => void;
  dispose(): void;
}

const DEFAULT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace';

function cssVar(styles: CSSStyleDeclaration, ...names: string[]): string {
  for (const name of names) {
    const val = styles.getPropertyValue(name).trim();
    if (val) return val;
  }
  return "";
}

function shiftLuminance(color: string, amount: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return color;
  const n = Number.parseInt(m[1]!, 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  const target = amount >= 0 ? 255 : 0;
  const t = Math.min(1, Math.abs(amount));
  const mix = (c: number) => Math.round(c + (target - c) * t);
  const hex = (c: number) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, "0");
  return `#${hex(mix(r))}${hex(mix(g))}${hex(mix(b))}`;
}

function readThemeOptions(anchor: HTMLElement | null): {
  theme: ITheme;
  fontFamily: string;
  fontSize: number;
  light: boolean;
} {
  const root = themeRootOf(anchor);
  const s = getComputedStyle(root);
  const light = root.dataset.variant === "light";
  const bg = cssVar(s, "--bg") || (light ? "#ffffff" : "#181818");
  const fg = cssVar(s, "--fg", "--ink") || (light ? "#1e1e1e" : "#dcdcdc");
  const accent = cssVar(s, "--accent", "--gold") || (light ? "#0064dc" : "#78c8ff");
  const red = cssVar(s, "--error") || (light ? "#b40000" : "#ff6464");
  const green = cssVar(s, "--success", "--ok") || (light ? "#008200" : "#50dc50");
  const yellow = cssVar(s, "--warning", "--syn-function") || (light ? "#b45a00" : "#ffb432");
  const blue = cssVar(s, "--info", "--link") || (light ? "#005ac8" : "#64b4ff");
  const magenta = cssVar(s, "--syn-number") || (light ? "#9a348e" : "#dc78dc");
  const cyan = cssVar(s, "--syn-type", "--accent") || (light ? "#007c91" : "#50c8dc");
  const brightDelta = light ? -0.14 : 0.22;
  const rawScale = Number.parseFloat(cssVar(s, "--pt-font-scale"));
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
  const fontSize = Math.max(10, Math.min(24, Math.round(13 * scale)));
  return {
    light,
    fontFamily: cssVar(s, "--mono", "--font-mono") || DEFAULT_MONO,
    fontSize,
    theme: {
      background: bg,
      foreground: fg,
      cursor: accent,
      cursorAccent: bg,
      selectionBackground: cssVar(s, "--sel") || (light ? "#c7ddf7" : "#2c3d59"),
      black: light ? fg : (cssVar(s, "--rail", "--bg") || "#212121"),
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white: fg,
      brightBlack: cssVar(s, "--dim", "--mut", "--muted") || (light ? "#6e6e73" : "#9b9b9b"),
      brightRed: shiftLuminance(red, brightDelta),
      brightGreen: shiftLuminance(green, brightDelta),
      brightYellow: shiftLuminance(yellow, brightDelta),
      brightBlue: accent,
      brightMagenta: shiftLuminance(magenta, brightDelta),
      brightCyan: shiftLuminance(cyan, brightDelta),
      brightWhite: light ? "#000000" : "#ffffff",
    },
  };
}

export function createTerminalHandle(): TerminalHandle {
  let currentLight = false;
  const init = readThemeOptions(null);
  currentLight = init.light;
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    scrollback: 10_000,
    convertEol: false,
    minimumContrastRatio: 4.5,
    fontFamily: init.fontFamily,
    fontSize: init.fontSize,
    lineHeight: 1.35,
    macOptionIsMeta: true,
    theme: init.theme,
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);

  let linkTooltipEl: HTMLDivElement | null = null;

  function hideLinkTooltip() {
    if (linkTooltipEl) {
      linkTooltipEl.remove();
      linkTooltipEl = null;
    }
  }

  function showLinkTooltip(clientX: number, clientY: number) {
    if (!linkTooltipEl) {
      linkTooltipEl = document.createElement("div");
      linkTooltipEl.className = "pt-tooltip term-link-tooltip";
      linkTooltipEl.setAttribute("data-terminal-link-tooltip", "");
      linkTooltipEl.setAttribute("role", "tooltip");
      linkTooltipEl.textContent = "⌘+click to open";
      themeRootOf(containerEl ?? hostEl).appendChild(linkTooltipEl);
    }
    const pad = 10;
    const rect = linkTooltipEl.getBoundingClientRect();
    const x = Math.min(Math.max(pad, clientX + 12), Math.max(pad, window.innerWidth - rect.width - pad));
    const y = clientY - rect.height - 10 >= pad ? clientY - rect.height - 10 : clientY + 16;
    linkTooltipEl.style.left = `${Math.round(x)}px`;
    linkTooltipEl.style.top = `${Math.round(y)}px`;
  }

  term.loadAddon(
    new WebLinksAddon(
      (event, uri) => {
        if (!(event.metaKey || event.ctrlKey)) return;
        if (!isSafeExternalUrl(uri)) return;
        event.preventDefault();
        hideLinkTooltip();
        openExternalUrl(uri);
      },
      {
        hover(event, uri) {
          if (disposed || !isSafeExternalUrl(uri)) {
            hideLinkTooltip();
            return;
          }
          showLinkTooltip(event.clientX, event.clientY);
        },
        leave() {
          hideLinkTooltip();
        },
      },
    ),
  );

  const clipboardErrorCbs = new Set<(message: string) => void>();
  const searchResultCbs = new Set<(res: TerminalSearchResults) => void>();
  const searchDisp = searchAddon.onDidChangeResults((ev) => {
    searchResultCbs.forEach((cb) => cb({ resultIndex: ev.resultIndex, resultCount: ev.resultCount }));
  });

  function searchDecorations(): NonNullable<ISearchOptions["decorations"]> {
    const root = themeRootOf(containerEl ?? hostEl);
    const s = getComputedStyle(root);
    const light = root.dataset.variant === "light" || currentLight;
    const isXtermColor = (v: string) =>
      /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$|^rgba?\(/i.test(v);
    const rawSel = cssVar(s, "--sel");
    const rawAccent = cssVar(s, "--accent", "--gold");
    const sel = isXtermColor(rawSel) ? rawSel : light ? "#c7ddf7" : "#2c3d59";
    const accent = isXtermColor(rawAccent)
      ? rawAccent
      : light
        ? "#0064dc"
        : "#78c8ff";
    return {
      matchBackground: sel,
      matchOverviewRuler: shiftLuminance(sel, light ? -0.18 : 0.25),
      activeMatchBackground: shiftLuminance(accent, light ? 0.18 : -0.35),
      activeMatchColorOverviewRuler: accent,
    };
  }

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type === "keypress") {
      if (ev.isComposing || ev.key === "Process") {
        // Reject composing keypress events so xterm's _keyPress() cannot
        // independently emit PTY bytes after keydown was suppressed.
        // Do not check keyCode === 229 here: on keypress, 229 is printable
        // U+00E5 ('å'), not the keydown IME sentinel.
        return false;
      }
      return true;
    }
    if (ev.type !== "keydown") return true;
    if (isImeEvent(ev)) {
      // Never forward composing keydowns (e.g. Backspace/8, Enter/13, ArrowLeft/37,
      // ArrowRight/39 on WebKit/macOS) to xterm's keyDown PTY encoder; native
      // textarea composition events still commit text independently.
      // For non-composing keyCode 229 (IME initiation without compositionstart),
      // let xterm's CompositionHelper observe textarea changes.
      return ev.keyCode === 229 && !ev.isComposing && !ev.altKey;
    }
    if (ev.defaultPrevented) return false;
    const isCopyShortcut =
      (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && ev.code === "KeyC") ||
      (ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey && ev.code === "KeyC");
    if (isCopyShortcut && term.hasSelection()) {
      ev.preventDefault();
      const selection = term.getSelection();
      if (selection) {
        void writeClipboard(selection).then((ok) => {
          if (!ok) {
            clipboardErrorCbs.forEach((cb) => cb("Could not copy selection to clipboard"));
          }
        });
      }
      return false;
    }
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
      if (ev.code === "KeyA") {
        ev.preventDefault();
        term.selectAll();
        return false;
      }
      if (ev.code === "ArrowLeft") {
        ev.preventDefault();
        term.input("\x01", true);
        return false;
      }
      if (ev.code === "ArrowRight") {
        ev.preventDefault();
        term.input("\x05", true);
        return false;
      }
      if (ev.code === "Backspace") {
        ev.preventDefault();
        term.input("\x15", true);
        return false;
      }
    }
    // Let macOS copy/paste and app Meta shortcuts (⌘F, ⌘J, ⌘K, ⌘P, ⇧⌘B, ⌘1-9) bubble.
    if (ev.metaKey && !ev.ctrlKey) {
      if (!ev.altKey && !ev.shiftKey && ev.code === "KeyC" && !term.hasSelection()) {
        return true;
      }
      return false;
    }
    // Let Ctrl+` bubble when toggleTerminal is actively bound to it.
    if (
      ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      !ev.shiftKey &&
      ev.code === "Backquote" &&
      activeKeysFor("toggleTerminal").includes("Ctrl+Backquote")
    ) {
      return false;
    }
    // Let Ctrl+Tab / Ctrl+Shift+Tab bubble when tab cycling is bound to them.
    if (
      ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      ev.code === "Tab" &&
      (ev.shiftKey
        ? activeKeysFor("prevPane").includes("Ctrl+Shift+Tab")
        : activeKeysFor("nextPane").includes("Ctrl+Tab"))
    ) {
      return false;
    }
    return true;
  });

  const hostEl = document.createElement("div");
  hostEl.className = "pt-xterm-host";

  let opened = false;
  let disposed = false;
  let webgl: WebglAddon | null = null;
  let containerEl: HTMLElement | null = null;
  let ro: ResizeObserver | null = null;
  let mo: MutationObserver | null = null;
  let fitRaf = 0;
  let dragFitTimer = 0;
  let lastCols = term.cols;
  let lastRows = term.rows;

  const dataCbs = new Set<(data: string) => void>();
  const resizeCbs = new Set<(size: TerminalSize) => void>();
  const selectionChangeCbs = new Set<(selection: string) => void>();
  const dataDisp = term.onData((d) => dataCbs.forEach((cb) => cb(d)));
  const resizeDisp = term.onResize(({ cols, rows }) => {
    if (cols === lastCols && rows === lastRows) return;
    lastCols = cols;
    lastRows = rows;
    resizeCbs.forEach((cb) => cb({ cols, rows }));
  });
  const selectionDisp = term.onSelectionChange(() => {
    const sel = disposed ? "" : term.getSelection();
    selectionChangeCbs.forEach((cb) => cb(sel));
  });

  function unloadWebgl() {
    if (!webgl) return;
    const addon = webgl;
    webgl = null;
    try { addon.dispose(); } catch { /* ignore */ }
  }

  function tryLoadWebgl() {
    if (webgl || disposed) return;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        try { addon.dispose(); } catch { /* ignore */ }
        if (webgl === addon) webgl = null;
      });
      term.loadAddon(addon);
      webgl = addon;
    } catch {
      webgl = null;
    }
  }

  function updateTheme() {
    if (disposed) return;
    const opts = readThemeOptions(containerEl ?? hostEl);
    currentLight = opts.light;
    term.options.theme = opts.theme;
    term.options.fontFamily = opts.fontFamily;
    term.options.fontSize = opts.fontSize;
  }

  function fit(): TerminalSize | null {
    if (disposed || !opened || !containerEl?.isConnected) return null;
    if (containerEl.clientWidth < 16 || containerEl.clientHeight < 16) return null;
    try {
      fitAddon.fit();
      return { cols: term.cols, rows: term.rows };
    } catch {
      return null;
    }
  }

  function scheduleFit() {
    if (fitRaf) cancelAnimationFrame(fitRaf);
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      fit();
    });
  }

  function scheduleResizeFit() {
    if (containerEl?.closest('[data-resizing="true"]')) {
      if (dragFitTimer) clearTimeout(dragFitTimer);
      dragFitTimer = window.setTimeout(() => {
        dragFitTimer = 0;
        scheduleFit();
      }, 150);
      return;
    }
    scheduleFit();
  }

  function onResizeEnd() {
    if (dragFitTimer) {
      clearTimeout(dragFitTimer);
      dragFitTimer = 0;
    }
    scheduleFit();
  }

  function stopObservers() {
    if (fitRaf) {
      cancelAnimationFrame(fitRaf);
      fitRaf = 0;
    }
    if (dragFitTimer) {
      clearTimeout(dragFitTimer);
      dragFitTimer = 0;
    }
    window.removeEventListener("pt-resize-end", onResizeEnd);
    ro?.disconnect();
    ro = null;
    mo?.disconnect();
    mo = null;
  }

  return {
    mount(container: HTMLElement) {
      if (disposed) return;
      stopObservers();
      containerEl = container;
      if (hostEl.parentElement !== container) container.replaceChildren(hostEl);
      if (!opened) {
        opened = true;
        term.open(hostEl);
      }
      tryLoadWebgl();
      if (term.rows > 0) {
        term.refresh(0, term.rows - 1);
      }
      updateTheme();
      fit();
      scheduleFit();
      window.addEventListener("pt-resize-end", onResizeEnd);
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(scheduleResizeFit);
        ro.observe(container);
      }
      if (typeof MutationObserver !== "undefined") {
        mo = new MutationObserver(() => {
          updateTheme();
          scheduleFit();
        });
        const themeRoot = themeRootOf(container);
        mo.observe(themeRoot, {
          attributes: true,
          attributeFilter: ["style", "data-variant", "data-theme"],
        });
        if (themeRoot !== document.documentElement) {
          mo.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["style"],
          });
        }
      }
    },
    unmount() {
      stopObservers();
      hideLinkTooltip();
      unloadWebgl();
      containerEl = null;
      hostEl.remove();
    },
    write(data) {
      if (!disposed) term.write(data);
    },
    focus() {
      if (!disposed && opened) term.focus();
    },
    fit,
    updateTheme,
    clear() {
      if (!disposed) term.reset();
    },
    clearScrollback() {
      if (!disposed) term.clear();
    },
    findNext(query, opts) {
      if (disposed) return false;
      if (!query) {
        searchAddon.clearDecorations();
        return false;
      }
      return searchAddon.findNext(query, {
        caseSensitive: !!opts?.caseSensitive,
        incremental: !!opts?.incremental,
        decorations: searchDecorations(),
      });
    },
    findPrevious(query, opts) {
      if (disposed) return false;
      if (!query) {
        searchAddon.clearDecorations();
        return false;
      }
      return searchAddon.findPrevious(query, {
        caseSensitive: !!opts?.caseSensitive,
        decorations: searchDecorations(),
      });
    },
    clearSearch() {
      if (!disposed) searchAddon.clearDecorations();
    },
    onSearchResults(cb) {
      searchResultCbs.add(cb);
      return () => searchResultCbs.delete(cb);
    },
    getSelection() {
      if (disposed) return "";
      return term.getSelection();
    },
    getText() {
      if (disposed) return "";
      const buf = term.buffer.active;
      const out: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) out.push(line.translateToString(true));
      }
      while (out.length > 0 && out[out.length - 1] === "") out.pop();
      return out.join("\n");
    },
    getSize: () => ({ cols: term.cols, rows: term.rows }),
    onData(cb) {
      dataCbs.add(cb);
      return () => dataCbs.delete(cb);
    },
    onResize(cb) {
      resizeCbs.add(cb);
      return () => resizeCbs.delete(cb);
    },
    onSelectionChange(cb) {
      selectionChangeCbs.add(cb);
      return () => selectionChangeCbs.delete(cb);
    },
    onClipboardError(cb) {
      clipboardErrorCbs.add(cb);
      return () => clipboardErrorCbs.delete(cb);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopObservers();
      hideLinkTooltip();
      dataCbs.clear();
      resizeCbs.clear();
      selectionChangeCbs.clear();
      clipboardErrorCbs.clear();
      searchResultCbs.clear();
      dataDisp.dispose();
      resizeDisp.dispose();
      selectionDisp.dispose();
      searchDisp.dispose();
      unloadWebgl();
      hostEl.remove();
      term.dispose();
    },
  };
}
