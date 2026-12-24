import { StreamLanguage, type Language } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

export type SyntaxLanguageKey =
  | "javascript"
  | "typescript"
  | "jsx"
  | "tsx"
  | "rust"
  | "python"
  | "json"
  | "html"
  | "css"
  | "yaml"
  | "markdown"
  | "shell"
  | "toml";

export interface LoadedSyntaxLanguage {
  key: SyntaxLanguageKey;
  language: Language;
  extension: Extension;
}

export function normalizeSyntaxLanguage(raw: string): SyntaxLanguageKey | null {
  switch (raw.trim().toLowerCase()) {
    case "js":
    case "javascript":
    case "mjs":
    case "cjs":
      return "javascript";
    case "ts":
    case "typescript":
    case "mts":
    case "cts":
      return "typescript";
    case "jsx":
      return "jsx";
    case "tsx":
      return "tsx";
    case "rs":
    case "rust":
      return "rust";
    case "py":
    case "python":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "html":
    case "htm":
    case "xml":
    case "svg":
      return "html";
    case "css":
    case "scss":
      return "css";
    case "yml":
    case "yaml":
      return "yaml";
    case "md":
    case "markdown":
      return "markdown";
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
      return "shell";
    case "toml":
      return "toml";
    default:
      return null;
  }
}

export function extensionOfPath(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

export function languageKeyForPath(relPath: string): SyntaxLanguageKey | null {
  return normalizeSyntaxLanguage(extensionOfPath(relPath));
}

const loadedCache = new Map<SyntaxLanguageKey, LoadedSyntaxLanguage>();
const pendingLoads = new Map<SyntaxLanguageKey, Promise<LoadedSyntaxLanguage | null>>();

export function getCachedSyntaxLanguage(
  key: SyntaxLanguageKey,
): LoadedSyntaxLanguage | null {
  return loadedCache.get(key) ?? null;
}

export function loadSyntaxLanguage(
  key: SyntaxLanguageKey,
): Promise<LoadedSyntaxLanguage | null> {
  const cached = loadedCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingLoads.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<LoadedSyntaxLanguage | null> => {
    try {
      let loaded: LoadedSyntaxLanguage | null = null;
      switch (key) {
        case "javascript": {
          const support = (await import("@codemirror/lang-javascript")).javascript();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "typescript": {
          const support = (await import("@codemirror/lang-javascript")).javascript({
            typescript: true,
          });
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "jsx": {
          const support = (await import("@codemirror/lang-javascript")).javascript({
            jsx: true,
          });
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "tsx": {
          const support = (await import("@codemirror/lang-javascript")).javascript({
            typescript: true,
            jsx: true,
          });
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "rust": {
          const support = (await import("@codemirror/lang-rust")).rust();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "python": {
          const support = (await import("@codemirror/lang-python")).python();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "json": {
          const support = (await import("@codemirror/lang-json")).json();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "html": {
          const support = (await import("@codemirror/lang-html")).html();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "css": {
          const support = (await import("@codemirror/lang-css")).css();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "yaml": {
          const support = (await import("@codemirror/lang-yaml")).yaml();
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "markdown": {
          const m = await import("@codemirror/lang-markdown");
          const support = m.markdown({ base: m.markdownLanguage });
          loaded = { key, language: support.language, extension: support };
          break;
        }
        case "shell": {
          const { shell } = await import("@codemirror/legacy-modes/mode/shell");
          const lang = StreamLanguage.define(shell);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "toml": {
          const { toml } = await import("@codemirror/legacy-modes/mode/toml");
          const lang = StreamLanguage.define(toml);
          loaded = { key, language: lang, extension: lang };
          break;
        }
      }
      if (loaded) loadedCache.set(key, loaded);
      return loaded;
    } catch {
      return null;
    } finally {
      pendingLoads.delete(key);
    }
  })();

  pendingLoads.set(key, task);
  return task;
}
