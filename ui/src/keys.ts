import { createSignal } from "solid-js";

export type CommandCategory =
  | "Navigation"
  | "Session"
  | "Workspace"
  | "Controls"
  | "Annotations"
  | "General";

export interface CommandContext {
  readonly hasSession: boolean;
  readonly inEditable: boolean;
  readonly modalOpen: boolean;
  readonly event?: KeyboardEvent;
}

export type CommandWhen = (ctx: CommandContext) => boolean;
export type CommandHandler = (ctx: CommandContext) => boolean | void;

export interface CommandSpec<Id extends string = string> {
  readonly id: Id;
  readonly title: string;
  readonly category: CommandCategory;
  readonly keywords?: string;
  readonly defaultKeys: readonly string[];
  readonly when?: CommandWhen;
  readonly handler?: CommandHandler;
}

export interface RegisteredCommand {
  readonly id: string;
  readonly title: string;
  readonly category: CommandCategory;
  readonly keywords?: string;
  readonly defaultKeys: readonly string[];
  readonly keys: readonly string[];
  readonly rebindable: boolean;
  readonly when?: CommandWhen;
  readonly handler?: CommandHandler;
}

export interface KeymapConflict {
  readonly chord: string;
  readonly existingId: string;
  readonly conflictingId: string;
}

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

const primaryMod = isMacPlatform ? "Meta" : "Ctrl";

const requiresSession: CommandWhen = (ctx) => ctx.hasSession;

const canArchiveFromKeyboard: CommandWhen = (ctx) =>
  ctx.hasSession &&
  (!ctx.inEditable || !ctx.event || ctx.event.metaKey || ctx.event.ctrlKey);

export const BUILTIN_COMMANDS = [
  { id: "search", title: "Search sessions", category: "Navigation", defaultKeys: [`${primaryMod}+KeyK`] },
  { id: "projectPicker", title: "Open project", category: "Navigation", defaultKeys: [`${primaryMod}+KeyP`] },
  { id: "newSession", title: "New session", category: "Session", defaultKeys: [`${primaryMod}+KeyN`] },
  {
    id: "newTab",
    title: "New tab",
    category: "Workspace",
    keywords: "launcher open pane tab",
    defaultKeys: [`${primaryMod}+KeyT`],
    when: requiresSession,
  },
  {
    id: "closeTab",
    title: "Close tab or transcript",
    category: "Session",
    defaultKeys: [`${primaryMod}+KeyW`],
  },
  { id: "find", title: "Find in focused pane", category: "Navigation", keywords: "search find text filter", defaultKeys: [`${primaryMod}+KeyF`], when: requiresSession },
  { id: "archive", title: "Stop & archive session", category: "Session", defaultKeys: [], when: canArchiveFromKeyboard },
  { id: "restoreArchived", title: "Reopen closed tab or archived session", category: "Session", defaultKeys: [`${primaryMod}+Shift+KeyT`] },
  { id: "toggleUnread", title: "Mark session read/unread", category: "Session", keywords: "unread read notification badge dot", defaultKeys: [`${primaryMod}+Shift+KeyU`], when: requiresSession },
  { id: "togglePin", title: "Pin or unpin session", category: "Session", keywords: "pin unpin star favorite", defaultKeys: [`${primaryMod}+Alt+KeyP`], when: requiresSession },
  { id: "renameSession", title: "Rename session", category: "Session", keywords: "rename title", defaultKeys: [`${primaryMod}+Alt+KeyR`], when: requiresSession },
  { id: "toggleActivityView", title: "Toggle activity view", category: "Navigation", keywords: "activity unread waiting priority filter", defaultKeys: [`${primaryMod}+Alt+KeyU`] },
  { id: "nextWaiting", title: "Next waiting session", category: "Navigation", defaultKeys: [], when: requiresSession },
  { id: "nextUnread", title: "Next unread session", category: "Navigation", defaultKeys: [], when: requiresSession },
  { id: "back", title: "Navigate back", category: "Navigation", defaultKeys: [`${primaryMod}+BracketLeft`], when: requiresSession },
  { id: "forward", title: "Navigate forward", category: "Navigation", defaultKeys: [`${primaryMod}+BracketRight`], when: requiresSession },
  { id: "prevSession", title: "Previous session", category: "Navigation", defaultKeys: [`${primaryMod}+Alt+BracketLeft`], when: requiresSession },
  { id: "nextSession", title: "Next session", category: "Navigation", defaultKeys: [`${primaryMod}+Alt+BracketRight`], when: requiresSession },
  { id: "prevPrompt", title: "Previous prompt", category: "Navigation", keywords: "turn jump scroll up", defaultKeys: [], when: requiresSession },
  { id: "nextPrompt", title: "Next prompt", category: "Navigation", keywords: "turn jump scroll down", defaultKeys: [], when: requiresSession },
  { id: "overview", title: "Toggle pane overview", category: "Workspace", defaultKeys: [`${primaryMod}+Shift+KeyO`], when: requiresSession },
  { id: "zoom", title: "Maximize or restore pane", category: "Workspace", defaultKeys: [], when: requiresSession },
  { id: "nextPane", title: "Next tab", category: "Workspace", defaultKeys: [`${primaryMod}+Shift+BracketRight`, "Ctrl+Tab"], when: requiresSession },
  { id: "prevPane", title: "Previous tab", category: "Workspace", defaultKeys: [`${primaryMod}+Shift+BracketLeft`, "Ctrl+Shift+Tab"], when: requiresSession },
  { id: "toggleSidebar", title: "Toggle sidebar", category: "Workspace", defaultKeys: [`${primaryMod}+KeyB`, `${primaryMod}+Backslash`] },
  { id: "toggleDrawer", title: "Toggle drawer", category: "Workspace", defaultKeys: [`${primaryMod}+Shift+KeyB`], when: requiresSession },
  { id: "openFiles", title: "Open files", category: "Workspace", keywords: "files tree explorer browse", defaultKeys: [`${primaryMod}+Shift+KeyE`], when: requiresSession },
  { id: "openReview", title: "Open review", category: "Workspace", keywords: "review diff changes jj git", defaultKeys: [`${primaryMod}+Alt+KeyB`], when: requiresSession },
  { id: "toggleTerminal", title: "Toggle terminal", category: "Workspace", defaultKeys: [`${primaryMod}+KeyJ`, "Ctrl+Backquote"], when: requiresSession },
  { id: "annotate", title: "Toggle pointing mode", category: "Annotations", defaultKeys: [`${primaryMod}+Shift+KeyA`], when: requiresSession },
  { id: "refer", title: "Add selection reference", category: "Annotations", keywords: "refer to selection quote terminal", defaultKeys: [], when: requiresSession },
  { id: "composer", title: "Focus composer", category: "Workspace", defaultKeys: [`${primaryMod}+KeyL`], when: requiresSession },
  { id: "attachImage", title: "Attach image", category: "Controls", keywords: "upload image picture file", defaultKeys: [`${primaryMod}+KeyU`], when: requiresSession },
  { id: "facetMenu", title: "Switch facet", category: "Controls", defaultKeys: [`${primaryMod}+Shift+KeyF`], when: requiresSession },
  { id: "modelMenu", title: "Switch model & effort", category: "Controls", defaultKeys: [`${primaryMod}+Shift+KeyM`], when: requiresSession },
  {
    id: "mcpMenu",
    title: "Session info",
    category: "Workspace",
    keywords:
      "session info mcp servers plugins skills lsp effective tools diagnostics settings advanced",
    defaultKeys: [`${primaryMod}+Shift+KeyS`],
    when: requiresSession,
  },
  { id: "openAppearance", title: "Appearance & theme", category: "General", keywords: "preferences settings colors dark light", defaultKeys: [`${primaryMod}+Comma`] },
  { id: "checkForUpdates", title: "Check for updates", category: "General", keywords: "update upgrade version release", defaultKeys: [] },
  { id: "shortcuts", title: "Keyboard shortcuts", category: "General", defaultKeys: [`${primaryMod}+Slash`] },
  { id: "zoomIn", title: "Increase font size", category: "General", defaultKeys: [`${primaryMod}+Equal`, `${primaryMod}+Shift+Equal`, `${primaryMod}+NumpadAdd`] },
  { id: "zoomOut", title: "Decrease font size", category: "General", defaultKeys: [`${primaryMod}+Minus`, `${primaryMod}+NumpadSubtract`] },
  { id: "zoomReset", title: "Reset font size", category: "General", defaultKeys: [`${primaryMod}+Digit0`, `${primaryMod}+Numpad0`] },
] as const satisfies readonly CommandSpec[];

export type Action = (typeof BUILTIN_COMMANDS)[number]["id"];

type KeyMap = Record<Action, string>;
type Modifier = "Meta" | "Ctrl" | "Alt" | "Shift";

interface ParsedChord {
  modifiers: Modifier[];
  code: string;
}

export const defaults = Object.fromEntries(
  BUILTIN_COMMANDS.map((cmd) => [cmd.id, cmd.defaultKeys[0] ?? ""]),
) as { readonly [K in Action]: string };

const POINTING_RESERVED_CHORDS = [
  "Meta+Alt+Shift+KeyP",
  "Ctrl+Alt+Shift+KeyP",
  "Meta+Ctrl+Alt+Shift+KeyP",
] as const;

const SESSION_SELECT_RESERVED_CHORDS = [
  "Meta+Digit1",
  "Meta+Digit2",
  "Meta+Digit3",
  "Meta+Digit4",
  "Meta+Digit5",
  "Meta+Digit6",
  "Meta+Digit7",
  "Meta+Digit8",
  "Meta+Digit9",
] as const;

const HISTORY_NAV_RESERVED_CHORDS = [
  "Alt+ArrowLeft",
  "Alt+ArrowRight",
] as const;

export const RESERVED_CHORDS = [
  ...POINTING_RESERVED_CHORDS,
  ...SESSION_SELECT_RESERVED_CHORDS,
  ...HISTORY_NAV_RESERVED_CHORDS,
] as const;

const RESERVED_CHORD_OWNERS: ReadonlyMap<string, string> = new Map([
  ...POINTING_RESERVED_CHORDS.map((chord) => [chord, "annotate"] as const),
  ...SESSION_SELECT_RESERVED_CHORDS.map(
    (chord) => [chord, "selectSession"] as const,
  ),
  ["Alt+ArrowLeft", "back"],
  ["Alt+ArrowRight", "forward"],
]);

const RESERVED_OWNER_TITLES: ReadonlyMap<string, string> = new Map([
  ["selectSession", "Select visible session 1–9"],
]);

const STORAGE_KEY = "keys.bindings.v1";
const ACTIONS: readonly Action[] = BUILTIN_COMMANDS.map((cmd) => cmd.id);
const ACTION_SET = new Set<string>(ACTIONS);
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

export function isReservedChord(chord: string): boolean {
  const normalized = normalizeChord(chord);
  return normalized !== null && RESERVED_CHORD_OWNERS.has(normalized);
}

export function reservedChordOwner(chord: string): string | undefined {
  const normalized = normalizeChord(chord);
  return normalized === null ? undefined : RESERVED_CHORD_OWNERS.get(normalized);
}

export function reservedChordTitle(chord: string): string | undefined {
  const owner = reservedChordOwner(chord);
  if (owner === undefined) return undefined;
  return (
    getCommand(owner)?.title ?? RESERVED_OWNER_TITLES.get(owner) ?? owner
  );
}

export function findDuplicateBindings(
  specs: readonly Pick<CommandSpec, "id" | "defaultKeys">[],
): KeymapConflict[] {
  const seen = new Map<string, string>();
  const conflicts: KeymapConflict[] = [];
  for (const spec of specs) {
    for (const raw of spec.defaultKeys) {
      const normalized = normalizeChord(raw);
      if (normalized === null) {
        throw new Error(
          `Invalid default keybinding "${raw}" for command "${spec.id}"`,
        );
      }
      const reservedOwner = RESERVED_CHORD_OWNERS.get(normalized);
      if (reservedOwner !== undefined) {
        conflicts.push({
          chord: normalized,
          existingId: reservedOwner,
          conflictingId: spec.id,
        });
        continue;
      }
      const existingId = seen.get(normalized);
      if (existingId !== undefined) {
        conflicts.push({
          chord: normalized,
          existingId,
          conflictingId: spec.id,
        });
      } else {
        seen.set(normalized, spec.id);
      }
    }
  }
  return conflicts;
}

export function assertUniqueDefaultBindings(
  specs: readonly Pick<CommandSpec, "id" | "defaultKeys">[],
): void {
  const conflicts = findDuplicateBindings(specs);
  if (conflicts.length > 0) {
    const first = conflicts[0]!;
    if (RESERVED_CHORD_OWNERS.has(first.chord)) {
      throw new Error(
        `Reserved keybinding "${first.chord}" (owned by "${first.existingId}") cannot be bound by "${first.conflictingId}"`,
      );
    }
    throw new Error(
      `Duplicate default keybinding "${first.chord}" shared by "${first.existingId}" and "${first.conflictingId}"`,
    );
  }
}

assertUniqueDefaultBindings(BUILTIN_COMMANDS);

export function isBuiltInCommand(id: string): id is Action {
  return ACTION_SET.has(id);
}

function isAction(id: string): id is Action {
  return isBuiltInCommand(id);
}

const [recordingShortcutSignal, setRecordingShortcutSignal] =
  createSignal(false);

export function isRecordingShortcut(): boolean {
  return recordingShortcutSignal();
}

export function setRecordingShortcut(active: boolean): void {
  setRecordingShortcutSignal(active);
}

/**
 * Snapshot of live bindings for syncing to native macOS menu accelerators.
 * Returns an empty map while recording a shortcut so native AppKit menu
 * equivalents cannot hijack key capture in Settings -> Shortcuts.
 */
export function menuAcceleratorsSnapshot(): Record<string, string> {
  if (recordingShortcutSignal()) return {};
  const current = keys();
  const out: Record<string, string> = {};
  for (const action of ACTIONS) {
    out[action] = current[action] ?? "";
  }
  return out;
}

function readStoredKeys(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

const LEGACY_PREVIOUS_DEFAULTS: Partial<Record<Action, readonly string[]>> = {
  newSession: ["Alt+KeyN"],
  archive: ["Alt+KeyA"],
  nextWaiting: ["Alt+KeyW"],
  nextUnread: ["Alt+KeyU"],
  overview: ["Alt+KeyO"],
  zoom: ["Alt+KeyZ"],
  refer: ["Alt+KeyR"],
  composer: ["Alt+KeyM"],
  nextPane: ["Alt+ArrowRight", "Meta+Alt+ArrowRight", "Ctrl+Alt+ArrowRight"],
  prevPane: ["Alt+ArrowLeft", "Meta+Alt+ArrowLeft", "Ctrl+Alt+ArrowLeft"],
  prevSession: ["Meta+Shift+BracketLeft", "Ctrl+Shift+BracketLeft"],
  nextSession: ["Meta+Shift+BracketRight", "Ctrl+Shift+BracketRight"],
  prevPrompt: ["Meta+Alt+BracketLeft", "Ctrl+Alt+BracketLeft"],
  nextPrompt: ["Meta+Alt+BracketRight", "Ctrl+Alt+BracketRight"],
  toggleDrawer: ["Meta+Shift+KeyD", "Ctrl+Shift+KeyD"],
  toggleSidebar: ["Meta+Backslash", "Ctrl+Backslash"],
  ...(!isMacPlatform
    ? {
        search: ["Meta+KeyK"],
        projectPicker: ["Meta+KeyP"],
        restoreArchived: ["Meta+Shift+KeyT"],
        back: ["Meta+BracketLeft"],
        forward: ["Meta+BracketRight"],
        prevSession: ["Meta+Shift+BracketLeft"],
        nextSession: ["Meta+Shift+BracketRight"],
        toggleTerminal: ["Meta+KeyJ"],
        annotate: ["Meta+Shift+KeyA"],
        facetMenu: ["Meta+Shift+KeyF"],
        modelMenu: ["Meta+Shift+KeyM"],
        mcpMenu: ["Meta+Shift+KeyS"],
        shortcuts: ["Meta+Slash"],
        zoomIn: ["Meta+Equal"],
        zoomOut: ["Meta+Minus"],
        zoomReset: ["Meta+Digit0"],
      }
    : {}),
};

const [extraCommands, setExtraCommands] = createSignal<readonly CommandSpec[]>(
  [],
);

function cloneOverrides(
  overrides: Record<string, string[]>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [action, chords] of Object.entries(overrides)) {
    out[action] = [...chords];
  }
  return out;
}

function persistOverrides(overrides: Record<string, string[]>): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    }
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

function resolveKeyMap(overrides: Record<string, string[]> | undefined): {
  map: KeyMap;
  normalizedOverrides: Record<string, string[]>;
} {
  const next = {} as KeyMap;
  const normalizedOverrides: Record<string, string[]> = {};
  const assigned = new Set<Action>();
  const used = new Set<string>();
  const extraChords = new Set(
    extraCommands().flatMap((cmd) => cmd.defaultKeys),
  );

  // Pass 1: reserve valid explicit user overrides (including explicit
  // unbinding `[]`) first so defaults cannot silently discard saved overrides.
  for (const action of ACTIONS) {
    const raw = overrides?.[action];
    if (raw === undefined) continue;
    if (Array.isArray(raw) && raw.length === 0) {
      next[action] = "";
      assigned.add(action);
      if (defaults[action] !== "") {
        normalizedOverrides[action] = [];
      }
      continue;
    }
    const chord = Array.isArray(raw) ? raw[0] : undefined;
    const normalized = typeof chord === "string" ? normalizeChord(chord) : null;
    if (
      normalized !== null &&
      !RESERVED_CHORD_OWNERS.has(normalized) &&
      !used.has(normalized) &&
      !extraChords.has(normalized)
    ) {
      next[action] = normalized;
      used.add(normalized);
      assigned.add(action);
      if (normalized !== defaults[action]) {
        normalizedOverrides[action] = [normalized];
      }
    }
  }

  // Pass 2: fill unclaimed defaults; displace defaults whose chord was claimed
  // by an explicit user override.
  for (const action of ACTIONS) {
    if (assigned.has(action)) continue;
    const def = defaults[action];
    if (def && !used.has(def) && !extraChords.has(def)) {
      next[action] = def;
      used.add(def);
    } else {
      next[action] = "";
    }
  }

  return { map: next, normalizedOverrides };
}

function sanitizeKeys(raw: unknown): {
  map: KeyMap;
  overrides: Record<string, string[]>;
  needsRewrite: boolean;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { map: cloneDefaults(), overrides: {}, needsRewrite: true };
  }

  const record = raw as Record<string, unknown>;
  const parsedOverrides: Record<string, string[]> = {};
  const used = new Set<string>();
  let needsRewrite = false;

  // Validate stored entries and migrate legacy full-keymap default records.
  for (const action of ACTIONS) {
    const rawValue = record[action];
    if (rawValue === undefined) continue;

    if (Array.isArray(rawValue) && rawValue.length === 0) {
      parsedOverrides[action] = [];
      continue;
    }

    let rawChord: string;
    let isLegacyString = false;
    if (typeof rawValue === "string") {
      rawChord = rawValue;
      isLegacyString = true;
      needsRewrite = true;
    } else if (
      Array.isArray(rawValue) &&
      typeof rawValue[0] === "string"
    ) {
      rawChord = rawValue[0];
      if (rawValue.length > 1) needsRewrite = true;
    } else {
      return { map: cloneDefaults(), overrides: {}, needsRewrite: true };
    }

    const normalized = normalizeChord(rawChord);
    if (normalized === null) {
      return { map: cloneDefaults(), overrides: {}, needsRewrite: true };
    }

    if (
      isLegacyString &&
      LEGACY_PREVIOUS_DEFAULTS[action]?.includes(normalized)
    ) {
      continue;
    }

    if (RESERVED_CHORD_OWNERS.has(normalized) || used.has(normalized)) {
      return { map: cloneDefaults(), overrides: {}, needsRewrite: true };
    }

    if (normalized === defaults[action]) {
      needsRewrite = true;
    } else {
      parsedOverrides[action] = [normalized];
    }

    used.add(normalized);
  }

  const { map, normalizedOverrides } = resolveKeyMap(parsedOverrides);
  return { map, overrides: normalizedOverrides, needsRewrite };
}

function loadKeys(): { map: KeyMap; overrides: Record<string, string[]> } {
  const stored = readStoredKeys();
  if (stored === null) return { map: cloneDefaults(), overrides: {} };

  try {
    const { map, overrides, needsRewrite } = sanitizeKeys(JSON.parse(stored));
    if (needsRewrite) {
      persistOverrides(overrides);
    }
    return { map, overrides };
  } catch {
    clearStoredKeys();
    return { map: cloneDefaults(), overrides: {} };
  }
}

const initialKeys = loadKeys();
let persistedOverrides: Record<string, string[]> = initialKeys.overrides;
const [keys, setKeys] = createSignal<KeyMap>(initialKeys.map);

interface HandlerEntry {
  readonly token: symbol;
  readonly handler: CommandHandler;
}

const handlerStacks = new Map<string, HandlerEntry[]>();
const declinedEvents = new WeakMap<KeyboardEvent, Set<string>>();

function markDeclined(event: KeyboardEvent | undefined, id: string): void {
  if (!event) return;
  let ids = declinedEvents.get(event);
  if (!ids) {
    ids = new Set();
    declinedEvents.set(event, ids);
  }
  ids.add(id);
}

function topHandler(id: string): CommandHandler | undefined {
  const stack = handlerStacks.get(id);
  if (!stack || stack.length === 0) return undefined;
  return stack[stack.length - 1]?.handler;
}

function activeKeysForSpec(spec: CommandSpec, current: KeyMap): readonly string[] {
  if (isAction(spec.id)) {
    const primary = current[spec.id];
    if (!primary) return [];
    if (spec.defaultKeys.length <= 1 || primary !== defaults[spec.id]) {
      return [primary];
    }
    const secondaries = spec.defaultKeys.slice(1).filter(
      (chord) =>
        chord !== primary &&
        !ACTIONS.some((other) => other !== spec.id && current[other] === chord),
    );
    return secondaries.length > 0 ? [primary, ...secondaries] : [primary];
  }
  return spec.defaultKeys;
}

export function activeKeysFor(action: Action): readonly string[] {
  const spec = BUILTIN_COMMANDS.find((cmd) => cmd.id === action);
  return spec ? activeKeysForSpec(spec, keys()) : [];
}

/**
 * Build a chord-to-action map for an explicit allowlist of action->command pairs
 * using the live active keymap (reactively tracks keymap changes).
 */
export function buildChordActionMap(
  actionToCommand: ReadonlyMap<string, Action>,
): Record<string, string> {
  const keymap: Record<string, string> = {};
  for (const [sandboxAction, commandId] of actionToCommand) {
    for (const chord of activeKeysFor(commandId)) {
      keymap[chord] = sandboxAction;
    }
  }
  return keymap;
}

function allCommandSpecs(): readonly CommandSpec[] {
  const extra = extraCommands();
  return extra.length === 0
    ? BUILTIN_COMMANDS
    : [...BUILTIN_COMMANDS, ...extra];
}

export function registerCommand(spec: CommandSpec): () => void {
  const existing = allCommandSpecs();
  if (existing.some((cmd) => cmd.id === spec.id)) {
    throw new Error(`Duplicate command id "${spec.id}"`);
  }

  const normalizedKeys: string[] = [];
  const seenInSpec = new Set<string>();
  const current = keys();
  for (const raw of spec.defaultKeys) {
    const normalized = normalizeChord(raw);
    if (normalized === null) {
      throw new Error(
        `Invalid default keybinding "${raw}" for command "${spec.id}"`,
      );
    }
    const reservedOwner = RESERVED_CHORD_OWNERS.get(normalized);
    if (reservedOwner !== undefined) {
      throw new Error(
        `Reserved keybinding "${normalized}" (owned by "${reservedOwner}") cannot be bound by "${spec.id}"`,
      );
    }
    if (seenInSpec.has(normalized)) {
      throw new Error(
        `Duplicate default keybinding "${normalized}" in command "${spec.id}"`,
      );
    }
    seenInSpec.add(normalized);
    for (const cmd of existing) {
      if (
        cmd.defaultKeys.includes(normalized) ||
        activeKeysForSpec(cmd, current).includes(normalized)
      ) {
        throw new Error(
          `Duplicate keybinding "${normalized}" shared by "${cmd.id}" and "${spec.id}"`,
        );
      }
    }
    normalizedKeys.push(normalized);
  }

  const normalizedSpec: CommandSpec = {
    ...spec,
    defaultKeys: normalizedKeys,
  };
  setExtraCommands((prev) => [...prev, normalizedSpec]);
  const disposeHandler = spec.handler
    ? registerCommandHandlers({ [spec.id]: spec.handler })
    : undefined;

  return () => {
    disposeHandler?.();
    setExtraCommands((prev) => prev.filter((cmd) => cmd !== normalizedSpec));
  };
}

export function registerCommandHandlers(
  handlers: Partial<Record<Action, CommandHandler>> &
    Record<string, CommandHandler | undefined>,
): () => void {
  const entries: Array<{ id: string; token: symbol }> = [];
  for (const [id, handler] of Object.entries(handlers)) {
    if (!handler) continue;
    const token = Symbol(id);
    const stack = handlerStacks.get(id) ?? [];
    stack.push({ token, handler });
    handlerStacks.set(id, stack);
    entries.push({ id, token });
  }

  return () => {
    for (const { id, token } of entries) {
      const stack = handlerStacks.get(id);
      if (!stack) continue;
      const idx = stack.findIndex((entry) => entry.token === token);
      if (idx >= 0) stack.splice(idx, 1);
      if (stack.length === 0) handlerStacks.delete(id);
    }
  };
}

export function listCommands(ctx?: CommandContext): RegisteredCommand[] {
  const current = keys();
  const out: RegisteredCommand[] = [];
  for (const spec of allCommandSpecs()) {
    if (ctx && spec.when && !spec.when(ctx)) continue;
    out.push({
      id: spec.id,
      title: spec.title,
      category: spec.category,
      keywords: spec.keywords,
      defaultKeys: spec.defaultKeys,
      keys: activeKeysForSpec(spec, current),
      rebindable: isAction(spec.id),
      when: spec.when,
      handler: topHandler(spec.id),
    });
  }
  return out;
}

export function getCommand(id: string): RegisteredCommand | undefined {
  const spec = allCommandSpecs().find((cmd) => cmd.id === id);
  if (!spec) return undefined;
  return {
    id: spec.id,
    title: spec.title,
    category: spec.category,
    keywords: spec.keywords,
    defaultKeys: spec.defaultKeys,
    keys: activeKeysForSpec(spec, keys()),
    rebindable: isAction(spec.id),
    when: spec.when,
    handler: topHandler(spec.id),
  };
}

export function canExecuteCommand(id: string, ctx: CommandContext): boolean {
  const spec = allCommandSpecs().find((cmd) => cmd.id === id);
  if (!spec) return false;
  if (spec.when && !spec.when(ctx)) return false;
  return topHandler(id) !== undefined;
}

export function executeCommand(id: string, ctx: CommandContext): boolean {
  const spec = allCommandSpecs().find((cmd) => cmd.id === id);
  if (!spec) return false;
  if (spec.when && !spec.when(ctx)) return false;
  const handler = topHandler(id);
  if (!handler) return false;
  if (handler(ctx) === false) {
    markDeclined(ctx.event, id);
    return false;
  }
  return true;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !!target.closest(
      'textarea, input, select, [contenteditable="true"], [contenteditable=""]',
    )
  );
}

export function isEditableEditingKey(event: KeyboardEvent): boolean {
  return (
    isEditableTarget(event.target) &&
    !event.metaKey &&
    !event.ctrlKey &&
    (event.code.startsWith("Arrow") ||
      event.code === "Backspace" ||
      event.code === "Delete" ||
      event.code === "Home" ||
      event.code === "End" ||
      event.code === "PageUp" ||
      event.code === "PageDown")
  );
}

type KeySync = (overrides: Record<string, string[]>) => void;
let keySync: KeySync | undefined;

/** Expose only the bindings that differ from defaults as override arrays. */
export function keyOverrides(): Record<string, string[]> {
  return cloneOverrides(persistedOverrides);
}

/** Apply durable keymap overrides loaded from the client store. */
export function applyKeyOverrides(
  overrides: Record<string, string[]> | undefined,
): void {
  const { map, normalizedOverrides } = resolveKeyMap(overrides);
  persistedOverrides = normalizedOverrides;
  setKeys(map);
  persistOverrides(normalizedOverrides);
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

export function isImeEvent(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

export function matchCommand(
  event: KeyboardEvent,
): RegisteredCommand | undefined {
  if (event.repeat || isImeEvent(event)) return undefined;

  const chord = chordOf(event);
  if (chord === "") return undefined;

  const current = keys();
  for (const spec of allCommandSpecs()) {
    const active = activeKeysForSpec(spec, current);
    if (active.includes(chord)) {
      return {
        id: spec.id,
        title: spec.title,
        category: spec.category,
        defaultKeys: spec.defaultKeys,
        keys: active,
        rebindable: isAction(spec.id),
        when: spec.when,
        handler: topHandler(spec.id),
      };
    }
  }

  return undefined;
}

export function keyAction(event: KeyboardEvent): Action | undefined {
  const matched = matchCommand(event);
  if (!matched || !isAction(matched.id)) return undefined;
  return matched.id;
}

export function mouseNavAction(
  event: MouseEvent,
): "back" | "forward" | undefined {
  if (event.button === 3) return "back";
  if (event.button === 4) return "forward";
  return undefined;
}

export function dispatchMouseNav(
  event: MouseEvent,
  ctx: CommandContext,
): boolean {
  if (event.defaultPrevented || ctx.modalOpen) return false;
  const action = mouseNavAction(event);
  if (!action) return false;
  if (!executeCommand(action, ctx)) return false;
  event.preventDefault();
  return true;
}

export function dispatchCommandKey(
  event: KeyboardEvent,
  ctx: CommandContext,
): boolean {
  if (event.defaultPrevented) return false;
  if (isEditableEditingKey(event)) return false;
  const matched = matchCommand(event);
  if (!matched) return false;
  if (declinedEvents.get(event)?.has(matched.id)) return false;
  const ctxWithEvent: CommandContext = ctx.event ? ctx : { ...ctx, event };
  if (
    matched.id === "archive" &&
    (ctxWithEvent.inEditable || isEditableTarget(event.target)) &&
    !event.metaKey &&
    !event.ctrlKey
  ) {
    return false;
  }
  const builtIn = matched.rebindable && isBuiltInCommand(matched.id);
  if (matched.when && !matched.when(ctxWithEvent)) {
    if (builtIn) event.preventDefault();
    return false;
  }
  if (!matched.handler) {
    if (matched.id === "refer" && ctxWithEvent.hasSession) return false;
    if (builtIn) event.preventDefault();
    return false;
  }
  if (matched.handler(ctxWithEvent) === false) {
    markDeclined(event, matched.id);
    return false;
  }
  event.preventDefault();
  return true;
}

export function binding(action: Action): string {
  return keys()[action];
}

export function findBindingConflict(
  action: Action,
  chord: string,
): string | undefined {
  const normalized = normalizeChord(chord);
  if (normalized === null) return undefined;

  const reservedOwner = RESERVED_CHORD_OWNERS.get(normalized);
  if (reservedOwner !== undefined) return reservedOwner;

  const current = keys();
  for (const spec of allCommandSpecs()) {
    if (spec.id === action) continue;
    if (activeKeysForSpec(spec, current).includes(normalized)) return spec.id;
  }
  return undefined;
}

export function rebind(action: Action, chord: string): boolean {
  if (!isAction(action)) return false;

  const normalized = normalizeChord(chord);
  if (normalized === null) return false;

  if (findBindingConflict(action, normalized) !== undefined) return false;

  const current = keys();
  if (current[action] === normalized) return true;

  const nextOverrides = cloneOverrides(persistedOverrides);
  if (normalized === defaults[action]) {
    delete nextOverrides[action];
  } else {
    nextOverrides[action] = [normalized];
  }
  const { map, normalizedOverrides } = resolveKeyMap(nextOverrides);
  persistedOverrides = normalizedOverrides;
  setKeys(map);
  persistOverrides(normalizedOverrides);
  keySync?.(keyOverrides());
  return true;
}

export function unbind(action: Action): boolean {
  if (!isAction(action)) return false;
  const nextOverrides = cloneOverrides(persistedOverrides);
  if (defaults[action] === "") {
    delete nextOverrides[action];
  } else {
    nextOverrides[action] = [];
  }
  const { map, normalizedOverrides } = resolveKeyMap(nextOverrides);
  persistedOverrides = normalizedOverrides;
  setKeys(map);
  persistOverrides(normalizedOverrides);
  keySync?.(keyOverrides());
  return true;
}

export function rebindReplace(action: Action, chord: string): boolean {
  if (!isAction(action)) return false;
  const normalized = normalizeChord(chord);
  if (normalized === null) return false;
  if (RESERVED_CHORD_OWNERS.has(normalized)) return false;

  const conflictId = findBindingConflict(action, normalized);
  if (conflictId !== undefined && !isAction(conflictId)) return false;

  const nextOverrides = cloneOverrides(persistedOverrides);
  if (conflictId !== undefined && isAction(conflictId)) {
    if (defaults[conflictId] === "") {
      delete nextOverrides[conflictId];
    } else {
      nextOverrides[conflictId] = [];
    }
  }
  if (normalized === defaults[action]) {
    delete nextOverrides[action];
  } else {
    nextOverrides[action] = [normalized];
  }
  const { map, normalizedOverrides } = resolveKeyMap(nextOverrides);
  persistedOverrides = normalizedOverrides;
  setKeys(map);
  persistOverrides(normalizedOverrides);
  keySync?.(keyOverrides());
  return true;
}

export function resetKeys(): void {
  const { map, normalizedOverrides } = resolveKeyMap({});
  persistedOverrides = normalizedOverrides;
  setKeys(map);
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
