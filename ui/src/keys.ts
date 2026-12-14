import { createSignal } from "solid-js";

export const defaults = {
  search: "Meta+KeyK",
  projectPicker: "Meta+KeyP",
  newSession: "Alt+KeyN",
  archive: "Alt+KeyA",
  restoreArchived: "Meta+Shift+KeyT",
  nextWaiting: "Alt+KeyW",
  nextUnread: "Alt+KeyU",
  back: "Meta+BracketLeft",
  forward: "Meta+BracketRight",
  prevSession: "Meta+Shift+BracketLeft",
  nextSession: "Meta+Shift+BracketRight",
  overview: "Alt+KeyO",
  zoom: "Alt+KeyZ",
  nextPane: "Meta+Alt+ArrowRight",
  prevPane: "Meta+Alt+ArrowLeft",
  toggleSidebar: "Meta+Backslash",
  toggleDrawer: "Meta+Shift+KeyD",
  annotate: "Meta+Shift+KeyA",
  refer: "Alt+KeyR",
  composer: "Alt+KeyM",
  facetMenu: "Meta+Shift+KeyF",
  modelMenu: "Meta+Shift+KeyM",
  mcpMenu: "Meta+Shift+KeyS",
  shortcuts: "Meta+Slash",
} as const;

export type Action = keyof typeof defaults;

type KeyMap = Record<Action, string>;
type Modifier = "Meta" | "Ctrl" | "Alt" | "Shift";

interface ParsedChord {
  modifiers: Modifier[];
  code: string;
}

const STORAGE_KEY = "keys.bindings.v1";
const ACTIONS = Object.keys(defaults) as Action[];
const MODIFIER_ORDER: readonly Modifier[] = ["Meta", "Ctrl", "Alt", "Shift"];

const MODIFIER_CODES = new Set([
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
]);

const NAMED_CODES = new Set([
  "Backquote",
  "Minus",
  "Equal",
  "BracketLeft",
  "BracketRight",
  "Backslash",
  "Semicolon",
  "Quote",
  "Comma",
  "Period",
  "Slash",
  "IntlBackslash",
  "IntlRo",
  "IntlYen",
  "Enter",
  "Escape",
  "Tab",
  "Space",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "CapsLock",
  "ContextMenu",
  "PrintScreen",
  "ScrollLock",
  "Pause",
  "NumLock",
  "NumpadAdd",
  "NumpadSubtract",
  "NumpadMultiply",
  "NumpadDivide",
  "NumpadDecimal",
  "NumpadEnter",
  "NumpadEqual",
  "NumpadComma",
  "MediaPlayPause",
  "MediaStop",
  "MediaTrackNext",
  "MediaTrackPrevious",
  "AudioVolumeUp",
  "AudioVolumeDown",
  "AudioVolumeMute",
  "BrowserBack",
  "BrowserForward",
  "BrowserRefresh",
  "BrowserStop",
  "BrowserSearch",
  "BrowserFavorites",
  "BrowserHome",
  "LaunchMail",
  "LaunchApp1",
  "LaunchApp2",
  "Select",
  "Convert",
  "NonConvert",
  "KanaMode",
  "Lang1",
  "Lang2",
  "Lang3",
  "Lang4",
  "Lang5",
  "Fn",
  "FnLock",
  "Help",
  "Undo",
  "Redo",
  "Copy",
  "Paste",
  "Cut",
  "Open",
  "Find",
  "Again",
  "Props",
  "ZoomToggle",
  "Hiragana",
  "Katakana",
  "Kanji",
  "Hankaku",
  "Zenkaku",
]);

const ALNUM_CODE_PATTERN =
  /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Numpad[0-9])$/;

const KEY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "↵",
  Escape: "⎋",
  Tab: "⇥",
  Space: "Space",
  Backspace: "⌫",
  Delete: "⌦",
  Insert: "Ins",
  Home: "↖",
  End: "↘",
  PageUp: "⇞",
  PageDown: "⇟",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  NumpadAdd: "+",
  NumpadSubtract: "−",
  NumpadMultiply: "×",
  NumpadDivide: "÷",
  NumpadDecimal: ".",
  NumpadEnter: "↵",
  NumpadEqual: "=",
  NumpadComma: ",",
};

const MODIFIER_GLYPHS: Record<Modifier, string> = {
  Meta: "⌘",
  Ctrl: "⌃",
  Alt: "⌥",
  Shift: "⇧",
};

function isModifier(value: string): value is Modifier {
  return (
    value === "Meta" || value === "Ctrl" || value === "Alt" || value === "Shift"
  );
}

function isKeyCode(code: string): boolean {
  if (code === "") return false;
  if (ALNUM_CODE_PATTERN.test(code)) return true;
  return NAMED_CODES.has(code);
}

function formatChord(modifiers: readonly Modifier[], code: string): string {
  const ordered = MODIFIER_ORDER.filter((modifier) =>
    modifiers.includes(modifier),
  );
  return [...ordered, code].join("+");
}

function parseChord(chord: string): ParsedChord | null {
  const parts = chord.split("+").map((part) => part.trim());
  if (parts.length < 2) return null;

  const code = parts[parts.length - 1] ?? "";
  if (code === "" || !isKeyCode(code)) return null;

  const modifiers: Modifier[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index] ?? "";
    if (!isModifier(part) || modifiers.includes(part)) return null;
    modifiers.push(part);
  }

  const hasPrimaryModifier = modifiers.some(
    (modifier) =>
      modifier === "Meta" || modifier === "Ctrl" || modifier === "Alt",
  );
  if (!hasPrimaryModifier) return null;

  const ordered = MODIFIER_ORDER.filter((modifier) =>
    modifiers.includes(modifier),
  );
  return { modifiers: ordered, code };
}

function normalizeChord(chord: string): string | null {
  const parsed = parseChord(chord);
  if (parsed === null) return null;
  return formatChord(parsed.modifiers, parsed.code);
}

function readStoredKeys(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistKeys(keys: KeyMap): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Storage may be unavailable or full; in-memory bindings still apply.
  }
}

function clearStoredKeys(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage may be unavailable.
  }
}

function cloneDefaults(): KeyMap {
  return { ...defaults };
}

function sanitizeKeys(raw: unknown): KeyMap {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return cloneDefaults();
  }

  const record = raw as Record<string, unknown>;
  const sanitized = cloneDefaults();
  const used = new Set<string>();

  for (const action of ACTIONS) {
    const rawValue = record[action];
    let candidate =
      typeof rawValue === "string" ? rawValue : defaults[action];
    if (
      (action === "nextPane" && candidate === "Alt+ArrowRight") ||
      (action === "prevPane" && candidate === "Alt+ArrowLeft")
    ) {
      candidate = defaults[action];
    }

    const normalized = normalizeChord(candidate);
    if (normalized === null || used.has(normalized)) {
      return cloneDefaults();
    }

    used.add(normalized);
    sanitized[action] = normalized;
  }

  return sanitized;
}

function loadKeys(): KeyMap {
  const stored = readStoredKeys();
  if (stored === null) return cloneDefaults();

  try {
    return sanitizeKeys(JSON.parse(stored));
  } catch {
    return cloneDefaults();
  }
}

const [keys, setKeys] = createSignal<KeyMap>(loadKeys());

type KeySync = (overrides: Record<string, string[]>) => void;
let keySync: KeySync | undefined;

/** Expose only the bindings that differ from defaults as override arrays. */
export function keyOverrides(): Record<string, string[]> {
  const current = keys();
  const overrides: Record<string, string[]> = {};
  for (const action of ACTIONS) {
    if (current[action] !== defaults[action]) overrides[action] = [current[action]];
  }
  return overrides;
}

/** Apply durable keymap overrides loaded from the client store. */
export function applyKeyOverrides(
  overrides: Record<string, string[]> | undefined,
): void {
  const next = cloneDefaults();
  const used = new Set<string>();
  for (const action of ACTIONS) {
    const chord = overrides?.[action]?.[0];
    const normalized = chord ? normalizeChord(chord) : null;
    if (
      normalized !== null &&
      !used.has(normalized) &&
      !ACTIONS.some(
        (other) => other !== action && next[other] === normalized,
      )
    ) {
      next[action] = normalized;
      used.add(normalized);
    }
  }
  setKeys(next);
  persistKeys(next);
}

export function setKeySync(sync: KeySync | undefined): void {
  keySync = sync;
}

export function chordOf(event: KeyboardEvent): string {
  const code = event.code;
  if (!code || MODIFIER_CODES.has(code)) return "";
  if (!event.metaKey && !event.ctrlKey && !event.altKey) return "";
  if (!isKeyCode(code)) return "";

  const modifiers: Modifier[] = [];
  if (event.metaKey) modifiers.push("Meta");
  if (event.ctrlKey) modifiers.push("Ctrl");
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");

  return formatChord(modifiers, code);
}

export function keyAction(event: KeyboardEvent): Action | undefined {
  if (event.repeat || event.isComposing) return undefined;

  const chord = chordOf(event);
  if (chord === "") return undefined;

  const current = keys();
  for (const action of ACTIONS) {
    if (current[action] === chord) return action;
  }

  return undefined;
}

export function binding(action: Action): string {
  return keys()[action];
}

export function rebind(action: Action, chord: string): boolean {
  if (!ACTIONS.includes(action)) return false;

  const normalized = normalizeChord(chord);
  if (normalized === null) return false;

  const current = keys();
  for (const other of ACTIONS) {
    if (other !== action && current[other] === normalized) return false;
  }

  if (current[action] === normalized) return true;

  const next: KeyMap = { ...current };
  next[action] = normalized;
  setKeys(next);
  persistKeys(next);
  keySync?.(keyOverrides());
  return true;
}

export function resetKeys(): void {
  setKeys(cloneDefaults());
  clearStoredKeys();
  keySync?.({});
}

function keyLabel(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (/^Numpad[0-9]$/.test(code)) return `Num ${code.slice(6)}`;

  const label = KEY_LABELS[code];
  return label ?? code;
}

export function pretty(chord: string): string {
  const parsed = parseChord(chord);
  if (parsed === null) return chord;

  const glyphs = parsed.modifiers
    .map((modifier) => MODIFIER_GLYPHS[modifier])
    .join("");

  return `${glyphs}${keyLabel(parsed.code)}`;
}
