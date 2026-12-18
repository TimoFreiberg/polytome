import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Valid 1x1 RGBA PNG for image-viewer and binary-file fixture tests. */
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const VALID_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80">
  <rect width="120" height="80" rx="8" fill="#faf8f3" stroke="#b7ae9c" stroke-width="2" />
  <circle cx="36" cy="40" r="16" fill="#ca5038" />
  <rect x="64" y="26" width="38" height="28" rx="4" fill="#2f7d5a" />
</svg>
`;

const ARTIFACT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Fixture Artifact</title></head>
<body>
  <main>
    <h1>Fixture Interactive Artifact</h1>
    <button id="action-btn" type="button">Increment counter</button>
    <p id="status" data-count="0">Count: 0</p>
  </main>
  <script>
    const status = document.getElementById("status");
    let count = 0;
    document.getElementById("action-btn").addEventListener("click", () => {
      count += 1;
      status.dataset.count = String(count);
      status.textContent = "Count: " + count;
    });
  </script>
</body></html>
`;

const GFM_GUIDE_MD = `# Fixture Guide

Exercises **GFM Markdown** tables, task lists, inline \`code\`, and [root notes](../notes.md).

- [x] Create base repository commit
- [ ] Review workspace disambiguation
- [ ] Verify interactive HTML artifact

| Feature | Path | Status |
| --- | --- | --- |
| Workspace A | \`.workspaces/a/notes.md\` | Active |
| Workspace B | \`.workspaces/b/notes.md\` | Active |
| Artifact | \`artifact.html\` | Ready |
`;

function buildMultiHunk(updated: boolean): string {
  const s = updated ? "updated" : "base";
  const pad = (p: string) =>
    Array.from({ length: 14 }, (_, i) => `export const ${p}${i + 1} = ${i + 1};`);
  return [
    "// Multi-hunk fixture file",
    `export const SECTION_ONE = 'alpha-${s}';`,
    ...pad("padA"),
    `export const SECTION_TWO = 'beta-${s}';`,
    ...pad("padB"),
    `export const SECTION_THREE = 'gamma-${s}';`,
  ].join("\n") + "\n";
}

export interface FixtureRepoOptions {
  prefix?: string;
}

export interface FixtureRepo {
  root: string;
  repoDir: string;
  homeDir: string;
  xdgConfigDir: string;
  workspaces: { a: string; b: string };
  files: {
    rootNotes: string;
    nestedNotes: string;
    deepNotes: string;
    workspaceANotes: string;
    workspaceBNotes: string;
    gfmMarkdown: string;
    modified: string;
    deleted: string;
    added: string;
    multiHunk: string;
    artifactHtml: string;
    pngImage: string;
    svgImage: string;
  };
  jjEnv: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

function runJj(args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const res = spawnSync("jj", ["--no-pager", ...args], { cwd, env, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`jj ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

async function put(filePath: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

/**
 * Creates a disposable temporary `jj` repo with isolated HOME/XDG config,
 * nested folders, repeated filenames, `.workspaces/a` & `.workspaces/b`,
 * modified/deleted/added/multi-hunk changes, interactive HTML, GFM Markdown,
 * and valid PNG/SVG images.
 */
export async function createFixtureRepo(options: FixtureRepoOptions = {}): Promise<FixtureRepo> {
  const root = await mkdtemp(join(tmpdir(), options.prefix ?? "pt-fixture-repo-"));
  const homeDir = join(root, "home");
  const xdgConfigDir = join(root, "xdg-config");
  const repoDir = join(root, "repo");
  const jjEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfigDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    JJ_CONFIG: join(xdgConfigDir, "jj", "config.toml"),
    JJ_USER: "Polytoken Fixture",
    JJ_EMAIL: "fixture@example.com",
  };

  try {
    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(join(xdgConfigDir, "jj"), { recursive: true }),
      mkdir(repoDir, { recursive: true }),
    ]);
    runJj(["git", "init", "--colocate"], repoDir, jjEnv);

    const wsA = join(repoDir, ".workspaces", "a");
    const wsB = join(repoDir, ".workspaces", "b");
    const files = {
      rootNotes: join(repoDir, "notes.md"),
      nestedNotes: join(repoDir, "docs", "notes.md"),
      deepNotes: join(repoDir, "src", "deep", "nested", "notes.md"),
      workspaceANotes: join(wsA, "notes.md"),
      workspaceBNotes: join(wsB, "notes.md"),
      gfmMarkdown: join(repoDir, "docs", "guide.md"),
      modified: join(repoDir, "src", "modified.ts"),
      deleted: join(repoDir, "src", "obsolete.ts"),
      added: join(repoDir, "src", "added.ts"),
      multiHunk: join(repoDir, "src", "multi_hunk.ts"),
      artifactHtml: join(repoDir, "artifact.html"),
      pngImage: join(repoDir, "assets", "pixel.png"),
      svgImage: join(repoDir, "assets", "diagram.svg"),
    };

    await Promise.all([
      put(join(repoDir, ".gitignore"), ".workspaces/\nignored.log\n"),
      put(files.rootNotes, "# Notes (repo root)\n\n- [x] Root base\n- [ ] Pending\n"),
      put(files.nestedNotes, "# Notes (docs/notes.md)\n\nStatus: docs-nested\n"),
      put(files.deepNotes, "# Notes (src/deep/nested/notes.md)\n\nStatus: deep-nested\n"),
      put(files.gfmMarkdown, GFM_GUIDE_MD),
      put(files.modified, "export const version = 1;\nexport const label = 'base';\n"),
      put(files.deleted, "export const obsolete = true;\n"),
      put(files.multiHunk, buildMultiHunk(false)),
      put(files.artifactHtml, ARTIFACT_HTML),
      put(files.pngImage, Buffer.from(VALID_PNG_BASE64, "base64")),
      put(files.svgImage, VALID_SVG),
    ]);
    runJj(["commit", "-m", "fixture base"], repoDir, jjEnv);

    await mkdir(join(repoDir, ".workspaces"), { recursive: true });
    runJj(["workspace", "add", "--name", "a", wsA], repoDir, jjEnv);
    runJj(["workspace", "add", "--name", "b", wsB], repoDir, jjEnv);

    await Promise.all([
      put(files.workspaceANotes, "# Notes (workspace a)\n\nStatus: draft\n"),
      put(files.workspaceBNotes, "# Notes (workspace b)\n\nStatus: secondary\n"),
      put(files.modified, "export const version = 2;\nexport const label = 'modified';\n"),
      put(files.multiHunk, buildMultiHunk(true)),
      rm(files.deleted, { force: true }),
      put(files.added, "export const added = true;\n"),
    ]);

    return {
      root,
      repoDir,
      homeDir,
      xdgConfigDir,
      workspaces: { a: wsA, b: wsB },
      files,
      jjEnv,
      cleanup: async () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
