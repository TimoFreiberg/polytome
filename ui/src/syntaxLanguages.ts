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
  | "toml"
  | "go"
  | "c"
  | "cpp"
  | "java"
  | "csharp"
  | "kotlin"
  | "scala"
  | "sql"
  | "swift"
  | "dockerfile"
  | "diff"
  | "properties"
  | "ruby"
  | "lua"
  | "cmake"
  | "protobuf"
  | "powershell"
  | "nginx";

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
    case "mk":
    case "makefile":
      return "shell";
    case "toml":
      return "toml";
    case "go":
    case "golang":
      return "go";
    case "c":
    case "h":
      return "c";
    case "cc":
    case "cpp":
    case "c++":
    case "cxx":
    case "hpp":
    case "hh":
    case "hxx":
      return "cpp";
    case "java":
      return "java";
    case "cs":
    case "csharp":
    case "c#":
      return "csharp";
    case "kt":
    case "kts":
    case "kotlin":
      return "kotlin";
    case "scala":
    case "sc":
      return "scala";
    case "sql":
    case "pgsql":
    case "postgres":
    case "postgresql":
    case "mysql":
    case "sqlite":
      return "sql";
    case "swift":
      return "swift";
    case "dockerfile":
    case "docker":
      return "dockerfile";
    case "diff":
    case "patch":
      return "diff";
    case "env":
    case "dotenv":
    case "ini":
    case "cfg":
    case "conf":
    case "properties":
    case "editorconfig":
    case "gitignore":
    case "dockerignore":
      return "properties";
    case "rb":
    case "ruby":
      return "ruby";
    case "lua":
      return "lua";
    case "cmake":
      return "cmake";
    case "proto":
    case "protobuf":
      return "protobuf";
    case "ps1":
    case "psm1":
    case "psd1":
    case "powershell":
    case "pwsh":
      return "powershell";
    case "nginx":
      return "nginx";
    default:
      return null;
  }
}

export function extensionOfPath(relPath: string): string {
  const base = relPath.split(/[\\/]/).pop() ?? relPath;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

export function languageKeyForPath(relPath: string): SyntaxLanguageKey | null {
  const base = relPath.split(/[\\/]/).pop() ?? relPath;
  const lower = base.toLowerCase();

  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".gitignore" ||
    lower === ".dockerignore" ||
    lower === ".editorconfig"
  ) {
    return "properties";
  }
  if (lower === "makefile" || lower === "gnumakefile") {
    return "shell";
  }
  if (lower === "cmakelists.txt") {
    return "cmake";
  }
  if (lower === "cargo.lock") {
    return "toml";
  }
  if (lower === "gemfile" || lower === "rakefile") {
    return "ruby";
  }
  if (lower === "nginx.conf") {
    return "nginx";
  }

  return normalizeSyntaxLanguage(extensionOfPath(relPath));
}

const LANGUAGE_LABELS: Record<SyntaxLanguageKey, string> = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  jsx: "JSX",
  tsx: "TSX",
  rust: "Rust",
  python: "Python",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  yaml: "YAML",
  markdown: "Markdown",
  shell: "Shell",
  toml: "TOML",
  go: "Go",
  c: "C",
  cpp: "C++",
  java: "Java",
  csharp: "C#",
  kotlin: "Kotlin",
  scala: "Scala",
  sql: "SQL",
  swift: "Swift",
  dockerfile: "Dockerfile",
  diff: "Diff",
  properties: "Properties / Env",
  ruby: "Ruby",
  lua: "Lua",
  cmake: "CMake",
  protobuf: "Protobuf",
  powershell: "PowerShell",
  nginx: "Nginx",
};

export function languageLabelForKey(key: SyntaxLanguageKey | null): string {
  return key ? LANGUAGE_LABELS[key] : "Plain text";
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
        case "go": {
          const { go } = await import("@codemirror/legacy-modes/mode/go");
          const lang = StreamLanguage.define(go);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "c": {
          const { c } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(c);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "cpp": {
          const { cpp } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(cpp);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "java": {
          const { java } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(java);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "csharp": {
          const { csharp } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(csharp);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "kotlin": {
          const { kotlin } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(kotlin);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "scala": {
          const { scala } = await import("@codemirror/legacy-modes/mode/clike");
          const lang = StreamLanguage.define(scala);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "sql": {
          const { standardSQL } = await import("@codemirror/legacy-modes/mode/sql");
          const lang = StreamLanguage.define(standardSQL);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "swift": {
          const { swift } = await import("@codemirror/legacy-modes/mode/swift");
          const lang = StreamLanguage.define(swift);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "dockerfile": {
          const { dockerFile } = await import("@codemirror/legacy-modes/mode/dockerfile");
          const lang = StreamLanguage.define(dockerFile);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "diff": {
          const { diff } = await import("@codemirror/legacy-modes/mode/diff");
          const lang = StreamLanguage.define(diff);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "properties": {
          const { properties } = await import("@codemirror/legacy-modes/mode/properties");
          const lang = StreamLanguage.define(properties);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "ruby": {
          const { ruby } = await import("@codemirror/legacy-modes/mode/ruby");
          const lang = StreamLanguage.define(ruby);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "lua": {
          const { lua } = await import("@codemirror/legacy-modes/mode/lua");
          const lang = StreamLanguage.define(lua);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "cmake": {
          const { cmake } = await import("@codemirror/legacy-modes/mode/cmake");
          const lang = StreamLanguage.define(cmake);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "protobuf": {
          const { protobuf } = await import("@codemirror/legacy-modes/mode/protobuf");
          const lang = StreamLanguage.define(protobuf);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "powershell": {
          const { powerShell } = await import("@codemirror/legacy-modes/mode/powershell");
          const lang = StreamLanguage.define(powerShell);
          loaded = { key, language: lang, extension: lang };
          break;
        }
        case "nginx": {
          const { nginx } = await import("@codemirror/legacy-modes/mode/nginx");
          const lang = StreamLanguage.define(nginx);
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
