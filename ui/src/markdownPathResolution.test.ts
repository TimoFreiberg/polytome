import { describe, expect, it, vi } from "vitest";
import {
  dirOf,
  normalizeAbsolutePath,
  parseRelativeLinkHref,
  resolveAndOpenMarkdownLink,
  resolveMarkdownTarget,
  type MarkdownFsTarget,
} from "./markdownPaths";

const mockTarget: MarkdownFsTarget = { session_key: "local:s-test" };

describe("dirOf", () => {
  it("handles project-relative and absolute paths including root files", () => {
    expect(dirOf("notes.md")).toBe("");
    expect(dirOf("docs/rich.md")).toBe("docs");
    expect(dirOf("/tmp/report/notes.md")).toBe("/tmp/report");
    expect(dirOf("/notes.md")).toBe("/");
    expect(dirOf("/")).toBe("/");
  });
});

describe("normalizeAbsolutePath", () => {
  it("resolves relative and absolute targets against an absolute base directory", () => {
    expect(normalizeAbsolutePath("/tmp/report", "./chart.png")).toBe("/tmp/report/chart.png");
    expect(normalizeAbsolutePath("/tmp/report", "chart.png")).toBe("/tmp/report/chart.png");
    expect(normalizeAbsolutePath("/tmp/report", "sub/chart.png")).toBe("/tmp/report/sub/chart.png");
    expect(normalizeAbsolutePath("/tmp/report", "../sibling.md")).toBe("/tmp/sibling.md");
    expect(normalizeAbsolutePath("/tmp/report", "/abs/other.md")).toBe("/abs/other.md");
    expect(normalizeAbsolutePath("/", "chart.png")).toBe("/chart.png");
  });

  it("rejects traversal past filesystem root and empty targets", () => {
    expect(normalizeAbsolutePath("/tmp/report", "../../../etc/passwd")).toBeNull();
    expect(normalizeAbsolutePath("/", "../etc/passwd")).toBeNull();
    expect(normalizeAbsolutePath("/tmp/report", "/../other.md")).toBeNull();
    expect(normalizeAbsolutePath("/tmp/report", "/")).toBeNull();
    expect(normalizeAbsolutePath("docs", "chart.png")).toBeNull();
  });
});

describe("resolveMarkdownTarget", () => {
  it("resolves external absolute document links and images strictly against the containing directory with no project fallback", () => {
    const doc = "/tmp/report/notes.md";

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("./chart.png")!)).toEqual({
      primary: "/tmp/report/chart.png",
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("chart.png")!)).toEqual({
      primary: "/tmp/report/chart.png",
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("./details.md#L12")!)).toEqual({
      primary: "/tmp/report/details.md",
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: 12,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("details.md:7")!)).toEqual({
      primary: "/tmp/report/details.md",
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: 7,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/abs/other.md")!)).toEqual({
      primary: "/abs/other.md",
      fallback: null,
      primaryIsAbsolute: true,
      fallbackIsAbsolute: false,
      line: undefined,
    });

    expect(
      resolveMarkdownTarget(doc, parseRelativeLinkHref("../../../etc/passwd")!),
    ).toBeNull();
  });

  it("preserves repo-relative resolution and supports leading-slash fallback for project-relative documents", () => {
    const doc = "docs/rich.md";

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("../assets/pixel.png")!)).toEqual({
      primary: "assets/pixel.png",
      fallback: null,
      primaryIsAbsolute: false,
      fallbackIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("src/modified.ts:2")!)).toEqual({
      primary: "docs/src/modified.ts",
      fallback: "src/modified.ts",
      primaryIsAbsolute: false,
      fallbackIsAbsolute: false,
      line: 2,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/tmp/report/notes.md")!)).toEqual({
      primary: "tmp/report/notes.md",
      fallback: "/tmp/report/notes.md",
      primaryIsAbsolute: false,
      fallbackIsAbsolute: true,
      line: undefined,
    });
  });
});

describe("resolveAndOpenMarkdownLink", () => {
  it("opens an existing external sibling via resolve_transcript_paths without calling fs_list", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      summary: () => ({ host_id: "local", project_path: "/repo" }),
      isDraft: () => false,
      call: vi.fn(async (req: Record<string, unknown>) => {
        calls.push(req);
        if (req.type === "resolve_transcript_paths") {
          return {
            matches: [
              {
                candidate: "/tmp/report/details.md",
                best: {
                  rel_path: "/tmp/report/details.md",
                  abs_path: "/tmp/report/details.md",
                  line: null,
                  col: null,
                  source: "explicit",
                  workspace: null,
                },
                alternatives: [],
                fallback_banner: null,
                deleted_workspace: null,
                retained_diff_preview: null,
              },
            ],
          };
        }
        throw new Error(`Unexpected RPC: ${String(req.type)}`);
      }),
    };
    const openFile = vi.fn();
    const onNotFound = vi.fn();

    const ok = await resolveAndOpenMarkdownLink({
      docPath: "/tmp/report/notes.md",
      rawHref: "details.md#L15",
      client: client as never,
      target: mockTarget,
      openFile,
      onNotFound,
    });

    expect(ok).toBe(true);
    expect(calls.map((c) => c.type)).toEqual(["resolve_transcript_paths"]);
    expect(calls[0]?.candidates).toEqual(["/tmp/report/details.md"]);
    expect(openFile).toHaveBeenCalledWith(
      "/tmp/report/details.md",
      expect.objectContaining({ line: 15 }),
    );
    expect(onNotFound).not.toHaveBeenCalled();
  });

  it("does not fall back to a same-named project file or call fs_list when an external sibling is missing", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      summary: () => ({ host_id: "local", project_path: "/repo" }),
      isDraft: () => false,
      call: vi.fn(async (req: Record<string, unknown>) => {
        calls.push(req);
        if (req.type === "resolve_transcript_paths") {
          return {
            matches: [
              {
                candidate: "/tmp/report/details.md",
                best: null,
                alternatives: [],
                fallback_banner: null,
                deleted_workspace: null,
                retained_diff_preview: null,
              },
            ],
          };
        }
        throw new Error(`Unexpected RPC: ${String(req.type)}`);
      }),
    };
    const openFile = vi.fn();
    const onNotFound = vi.fn();

    const ok = await resolveAndOpenMarkdownLink({
      docPath: "/tmp/report/notes.md",
      rawHref: "details.md",
      client: client as never,
      target: mockTarget,
      openFile,
      onNotFound,
    });

    expect(ok).toBe(false);
    expect(calls.map((c) => c.type)).toEqual(["resolve_transcript_paths"]);
    expect(openFile).not.toHaveBeenCalled();
    expect(onNotFound).toHaveBeenCalledWith("/tmp/report/details.md");
  });

  it("rejects root-escaping traversal from an external document without making any RPC calls", async () => {
    const call = vi.fn();
    const client = {
      summary: () => ({ host_id: "local", project_path: "/repo" }),
      isDraft: () => false,
      call,
    };
    const openFile = vi.fn();
    const onNotFound = vi.fn();

    const ok = await resolveAndOpenMarkdownLink({
      docPath: "/tmp/report/notes.md",
      rawHref: "../../../etc/passwd",
      client: client as never,
      target: mockTarget,
      openFile,
      onNotFound,
    });

    expect(ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(onNotFound).toHaveBeenCalledWith("../../../etc/passwd");
  });

  it("resolves leading-slash links in project documents against repo first and then absolute host path", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      summary: () => ({ host_id: "local", project_path: "/repo" }),
      isDraft: () => false,
      call: vi.fn(async (req: Record<string, unknown>) => {
        calls.push(req);
        if (req.type === "fs_list") {
          return { entries: [] };
        }
        if (req.type === "resolve_transcript_paths") {
          return {
            matches: [
              {
                candidate: "/tmp/report/notes.md",
                best: {
                  rel_path: "/tmp/report/notes.md",
                  abs_path: "/tmp/report/notes.md",
                  line: null,
                  col: null,
                  source: "explicit",
                  workspace: null,
                },
                alternatives: [],
                fallback_banner: null,
                deleted_workspace: null,
                retained_diff_preview: null,
              },
            ],
          };
        }
        throw new Error(`Unexpected RPC: ${String(req.type)}`);
      }),
    };
    const openFile = vi.fn();
    const onNotFound = vi.fn();

    const ok = await resolveAndOpenMarkdownLink({
      docPath: "docs/rich.md",
      rawHref: "/tmp/report/notes.md",
      client: client as never,
      target: mockTarget,
      openFile,
      onNotFound,
    });

    expect(ok).toBe(true);
    expect(calls.map((c) => c.type)).toEqual(["fs_list", "resolve_transcript_paths"]);
    expect(openFile).toHaveBeenCalledWith(
      "/tmp/report/notes.md",
      expect.objectContaining({ line: undefined }),
    );
    expect(onNotFound).not.toHaveBeenCalled();
  });
});
