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
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("chart.png")!)).toEqual({
      primary: "/tmp/report/chart.png",
      fallback: null,
      primaryIsAbsolute: true,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("./details.md#L12")!)).toEqual({
      primary: "/tmp/report/details.md",
      fallback: null,
      primaryIsAbsolute: true,
      line: 12,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("details.md:7")!)).toEqual({
      primary: "/tmp/report/details.md",
      fallback: null,
      primaryIsAbsolute: true,
      line: 7,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/abs/other.md")!)).toEqual({
      primary: "/abs/other.md",
      fallback: null,
      primaryIsAbsolute: true,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("report.md%3A12")!)).toEqual({
      primary: "/tmp/report/report.md:12",
      fallback: null,
      primaryIsAbsolute: true,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("report.md%3A12#L5")!)).toEqual({
      primary: "/tmp/report/report.md:12",
      fallback: null,
      primaryIsAbsolute: true,
      line: 5,
    });

    expect(
      resolveMarkdownTarget(doc, parseRelativeLinkHref("../../../etc/passwd")!),
    ).toBeNull();
  });

  it("keeps leading-slash and relative targets strictly repo-relative for project documents", () => {
    const doc = "docs/rich.md";

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("../assets/pixel.png")!)).toEqual({
      primary: "assets/pixel.png",
      fallback: null,
      primaryIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("src/modified.ts:2")!)).toEqual({
      primary: "docs/src/modified.ts",
      fallback: "src/modified.ts",
      primaryIsAbsolute: false,
      line: 2,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/tmp/report/notes.md")!)).toEqual({
      primary: "tmp/report/notes.md",
      fallback: null,
      primaryIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/tmp/chart.png")!)).toEqual({
      primary: "tmp/chart.png",
      fallback: null,
      primaryIsAbsolute: false,
      line: undefined,
    });

    expect(resolveMarkdownTarget(doc, parseRelativeLinkHref("/")!)).toBeNull();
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
    expect(calls[0]?.literal).toBe(true);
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

  it("keeps leading-slash links in project documents repo-only without issuing host-path lookups", async () => {
    const call = vi.fn();
    const client = {
      summary: () => ({ host_id: "local", project_path: "/repo" }),
      isDraft: () => false,
      call,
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
    expect(call).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith("tmp/report/notes.md", {
      line: undefined,
    });
    expect(onNotFound).not.toHaveBeenCalled();
  });

  it("resolves percent-encoded colon filenames in external documents with literal=true without falling back to :line", async () => {
    const makeClient = (existingFiles: Set<string>) => {
      const calls: Array<Record<string, unknown>> = [];
      const client = {
        call: vi.fn(async (req: Record<string, unknown>) => {
          calls.push(req);
          if (req.type === "resolve_transcript_paths") {
            const candidates = (req.candidates as string[]) ?? [];
            const literal = Boolean(req.literal);
            return {
              matches: candidates.map((candidate) => {
                if (literal) {
                  if (existingFiles.has(candidate)) {
                    return {
                      candidate,
                      best: {
                        rel_path: candidate,
                        abs_path: candidate,
                        line: null,
                        col: null,
                        source: "explicit",
                        workspace: null,
                      },
                      alternatives: [],
                      fallback_banner: null,
                      deleted_workspace: null,
                      retained_diff_preview: null,
                    };
                  }
                  return {
                    candidate,
                    best: null,
                    alternatives: [],
                    fallback_banner: null,
                    deleted_workspace: null,
                    retained_diff_preview: null,
                  };
                }
                const m = candidate.match(/^(.*):(\d+)$/);
                if (m && existingFiles.has(m[1])) {
                  return {
                    candidate,
                    best: {
                      rel_path: m[1],
                      abs_path: m[1],
                      line: Number(m[2]),
                      col: null,
                      source: "explicit",
                      workspace: null,
                    },
                    alternatives: [],
                    fallback_banner: null,
                    deleted_workspace: null,
                    retained_diff_preview: null,
                  };
                }
                return {
                  candidate,
                  best: null,
                  alternatives: [],
                  fallback_banner: null,
                  deleted_workspace: null,
                  retained_diff_preview: null,
                };
              }),
            };
          }
          throw new Error(`Unexpected RPC: ${String(req.type)}`);
        }),
      };
      return { client, calls };
    };

    // 1. Both report.md and report.md:12 exist -> opens report.md:12 (not report.md line 12).
    {
      const { client, calls } = makeClient(
        new Set(["/tmp/report/report.md", "/tmp/report/report.md:12"]),
      );
      const openFile = vi.fn();
      const onNotFound = vi.fn();
      const ok = await resolveAndOpenMarkdownLink({
        docPath: "/tmp/report/notes.md",
        rawHref: "report.md%3A12",
        client: client as never,
        target: mockTarget,
        openFile,
        onNotFound,
      });
      expect(ok).toBe(true);
      expect(calls[0]).toMatchObject({
        type: "resolve_transcript_paths",
        candidates: ["/tmp/report/report.md:12"],
        literal: true,
      });
      expect(openFile).toHaveBeenCalledWith(
        "/tmp/report/report.md:12",
        expect.objectContaining({ line: undefined }),
      );
      expect(onNotFound).not.toHaveBeenCalled();
    }

    // 2. Only report.md:12 exists -> opens report.md:12 (and preserves #L5 line metadata).
    {
      const { client } = makeClient(new Set(["/tmp/report/report.md:12"]));
      const openFile = vi.fn();
      const onNotFound = vi.fn();
      const ok = await resolveAndOpenMarkdownLink({
        docPath: "/tmp/report/notes.md",
        rawHref: "report.md%3A12#L5",
        client: client as never,
        target: mockTarget,
        openFile,
        onNotFound,
      });
      expect(ok).toBe(true);
      expect(openFile).toHaveBeenCalledWith(
        "/tmp/report/report.md:12",
        expect.objectContaining({ line: 5 }),
      );
      expect(onNotFound).not.toHaveBeenCalled();
    }

    // 3. Only report.md exists -> reports not found for report.md:12 instead of opening report.md line 12.
    {
      const { client } = makeClient(new Set(["/tmp/report/report.md"]));
      const openFile = vi.fn();
      const onNotFound = vi.fn();
      const ok = await resolveAndOpenMarkdownLink({
        docPath: "/tmp/report/notes.md",
        rawHref: "report.md%3A12",
        client: client as never,
        target: mockTarget,
        openFile,
        onNotFound,
      });
      expect(ok).toBe(false);
      expect(openFile).not.toHaveBeenCalled();
      expect(onNotFound).toHaveBeenCalledWith("/tmp/report/report.md:12");
    }
  });
});
