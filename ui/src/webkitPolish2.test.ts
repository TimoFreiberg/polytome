import { describe, expect, it } from "vitest";
import {
  displayDiffFilePath,
  splitDiffDisplayPath,
  splitDiffFilePath,
} from "./diffHelpers";

describe("webkit polish #12: diff file path splitting", () => {
  it("formats display paths for modified, renamed, and copied entries", () => {
    expect(
      displayDiffFilePath({
        status: "modified",
        path: "crates/pt-core/src/loader.rs",
      }),
    ).toBe("crates/pt-core/src/loader.rs");
    expect(
      displayDiffFilePath({
        status: "renamed",
        old_path: "a/old.rs",
        path: "b/new.rs",
      }),
    ).toBe("a/old.rs → b/new.rs");
  });
  it("splits nested paths into directory prefix and filename", () => {
    expect(splitDiffFilePath("crates/pt-core/src/loader.rs")).toEqual({
      dir: "crates/pt-core/src/",
      name: "loader.rs",
    });
  });

  it("handles root-level files without a directory prefix", () => {
    expect(splitDiffFilePath("Cargo.toml")).toEqual({
      dir: "",
      name: "Cargo.toml",
    });
  });

  it("preserves target filename for renamed files in nested directories", () => {
    expect(
      splitDiffDisplayPath({
        status: "renamed",
        old_path: "crates/pt-core/src/old_loader.rs",
        path: "crates/pt-core/src/new_loader.rs",
      }),
    ).toEqual({
      dir: "crates/pt-core/src/old_loader.rs → crates/pt-core/src/",
      name: "new_loader.rs",
      full: "crates/pt-core/src/old_loader.rs → crates/pt-core/src/new_loader.rs",
    });
  });

  it("preserves target filename for renamed files moved to root", () => {
    expect(
      splitDiffDisplayPath({
        status: "renamed",
        old_path: "src/old.ts",
        path: "new.ts",
      }),
    ).toEqual({
      dir: "src/old.ts → ",
      name: "new.ts",
      full: "src/old.ts → new.ts",
    });
  });

  it("handles copied files and unchanged-path renames", () => {
    expect(
      splitDiffDisplayPath({
        status: "copied",
        old_path: "ui/src/a.tsx",
        path: "ui/src/b.tsx",
      }),
    ).toEqual({
      dir: "ui/src/a.tsx → ui/src/",
      name: "b.tsx",
      full: "ui/src/a.tsx → ui/src/b.tsx",
    });

    expect(
      splitDiffDisplayPath({
        status: "modified",
        old_path: "ui/src/a.tsx",
        path: "ui/src/a.tsx",
      }),
    ).toEqual({
      dir: "ui/src/",
      name: "a.tsx",
      full: "ui/src/a.tsx",
    });
  });
});
