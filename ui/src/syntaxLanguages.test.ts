import { describe, expect, it } from "vitest";
import {
  languageKeyForPath,
  languageLabelForKey,
  loadSyntaxLanguage,
  normalizeSyntaxLanguage,
  type SyntaxLanguageKey,
} from "./syntaxLanguages";

describe("syntaxLanguages", () => {
  it("detects basename-specific files including dotfiles before extension fallback", () => {
    expect(languageKeyForPath("Dockerfile")).toBe("dockerfile");
    expect(languageKeyForPath("deploy/Dockerfile.prod")).toBe("dockerfile");
    expect(languageKeyForPath("images/app.dockerfile")).toBe("dockerfile");
    expect(languageKeyForPath(".env")).toBe("properties");
    expect(languageKeyForPath("config/.env.local")).toBe("properties");
    expect(languageKeyForPath(".gitignore")).toBe("properties");
    expect(languageKeyForPath(".dockerignore")).toBe("properties");
    expect(languageKeyForPath(".editorconfig")).toBe("properties");
    expect(languageKeyForPath("Makefile")).toBe("shell");
    expect(languageKeyForPath("GNUmakefile")).toBe("shell");
    expect(languageKeyForPath("rules/build.mk")).toBe("shell");
    expect(languageKeyForPath("CMakeLists.txt")).toBe("cmake");
    expect(languageKeyForPath("cmake/FindFoo.cmake")).toBe("cmake");
    expect(languageKeyForPath("Cargo.lock")).toBe("toml");
    expect(languageKeyForPath("Gemfile")).toBe("ruby");
    expect(languageKeyForPath("Rakefile")).toBe("ruby");
    expect(languageKeyForPath("etc/nginx.conf")).toBe("nginx");
  });

  it("detects expanded legacy-mode extensions", () => {
    expect(languageKeyForPath("cmd/server/main.go")).toBe("go");
    expect(languageKeyForPath("src/util.c")).toBe("c");
    expect(languageKeyForPath("include/util.h")).toBe("c");
    expect(languageKeyForPath("src/engine.cpp")).toBe("cpp");
    expect(languageKeyForPath("src/engine.cc")).toBe("cpp");
    expect(languageKeyForPath("src/engine.cxx")).toBe("cpp");
    expect(languageKeyForPath("src/engine.hpp")).toBe("cpp");
    expect(languageKeyForPath("src/engine.hh")).toBe("cpp");
    expect(languageKeyForPath("App.java")).toBe("java");
    expect(languageKeyForPath("Program.cs")).toBe("csharp");
    expect(languageKeyForPath("Main.kt")).toBe("kotlin");
    expect(languageKeyForPath("build.gradle.kts")).toBe("kotlin");
    expect(languageKeyForPath("Core.scala")).toBe("scala");
    expect(languageKeyForPath("migrations/001.sql")).toBe("sql");
    expect(languageKeyForPath("Sources/App.swift")).toBe("swift");
    expect(languageKeyForPath("changes.diff")).toBe("diff");
    expect(languageKeyForPath("fix.patch")).toBe("diff");
    expect(languageKeyForPath("settings.ini")).toBe("properties");
    expect(languageKeyForPath("app.cfg")).toBe("properties");
    expect(languageKeyForPath("service.conf")).toBe("properties");
    expect(languageKeyForPath("messages.properties")).toBe("properties");
    expect(languageKeyForPath("script.rb")).toBe("ruby");
    expect(languageKeyForPath("init.lua")).toBe("lua");
    expect(languageKeyForPath("api/v1/service.proto")).toBe("protobuf");
    expect(languageKeyForPath("deploy.ps1")).toBe("powershell");
    expect(languageKeyForPath("module.psm1")).toBe("powershell");
    expect(languageKeyForPath("README.unknownext")).toBeNull();
  });

  it("formats clean display labels for language pills", () => {
    expect(languageLabelForKey("rust")).toBe("Rust");
    expect(languageLabelForKey("css")).toBe("CSS");
    expect(languageLabelForKey("tsx")).toBe("TSX");
    expect(languageLabelForKey("properties")).toBe("Properties / Env");
    expect(languageLabelForKey("dockerfile")).toBe("Dockerfile");
    expect(languageLabelForKey("go")).toBe("Go");
    expect(languageLabelForKey(null)).toBe("Plain text");
  });

  it("normalizes fenced code language names", () => {
    expect(normalizeSyntaxLanguage("golang")).toBe("go");
    expect(normalizeSyntaxLanguage("c++")).toBe("cpp");
    expect(normalizeSyntaxLanguage("c#")).toBe("csharp");
    expect(normalizeSyntaxLanguage("dotenv")).toBe("properties");
    expect(normalizeSyntaxLanguage("pwsh")).toBe("powershell");
    expect(normalizeSyntaxLanguage("docker")).toBe("dockerfile");
  });

  it("loads all newly wired legacy-mode languages cleanly", async () => {
    const keys: SyntaxLanguageKey[] = [
      "go",
      "c",
      "cpp",
      "java",
      "csharp",
      "kotlin",
      "scala",
      "sql",
      "swift",
      "dockerfile",
      "diff",
      "properties",
      "ruby",
      "lua",
      "cmake",
      "protobuf",
      "powershell",
      "nginx",
    ];
    for (const key of keys) {
      const loaded = await loadSyntaxLanguage(key);
      expect(loaded, `expected ${key} to load`).not.toBeNull();
      expect(loaded!.key).toBe(key);
      expect(loaded!.language.parser).toBeDefined();
    }
  });
});
