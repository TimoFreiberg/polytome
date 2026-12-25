import { expect, test } from "vitest";
import type { Session } from "./model";
import {
  movePin,
  orderProjects,
  orderSessions,
  projectGroup,
} from "./sidebarOrder";

const row = (id: string, attrs: Partial<Session>): Session => ({
  id,
  title: id,
  project: "proj",
  host: "local",
  running: true,
  attachments: [],
  ...attrs,
});
const ids = (rows: Session[], pins: string[] = []) =>
  orderSessions(rows, pins).map((s) => s.id);

test("prompt time precedes start and activity, ties use session ID", () => {
  expect(
    ids([
      row("b", { lastUserPromptAtMs: 1, startedAtMs: 10, lastActiveAtMs: 20 }),
      row("c", { startedAtMs: 2, lastActiveAtMs: 15 }),
      row("a", { lastUserPromptAtMs: 1 }),
      row("d", { lastActiveAtMs: 3 }),
    ]),
  ).toEqual(["d", "c", "a", "b"]);
});

test("new stars by recency, saved stars, newest drafts, then ordinary sessions", () => {
  expect(
    ids(
      [
        row("normal", { lastUserPromptAtMs: 100 }),
        row("old", { isDraft: true, createdAtMs: 5 }),
        row("new", { isDraft: true, createdAtMs: 6 }),
        ...["a", "b", "c", "d"].map((id, i) =>
          row(id, { starred: true, lastUserPromptAtMs: i }),
        ),
      ],
      ["b", "a"],
    ),
  ).toEqual(["d", "c", "b", "a", "new", "old", "normal"]);
});

test("project pins preserve colons in paths and reject incomplete hosts", () => {
  expect(projectGroup("local:/a:b")).toBe("local\0/a:b");
  expect(projectGroup("ssh:mini:/a:b")).toBe("ssh:mini\0/a:b");
  expect(projectGroup("ssh:mini")).toBeUndefined();
  expect(projectGroup("ssh::/a")).toBeUndefined();
});

test("empty pins precede case-insensitive names with path and host tie breaks", () => {
  const names = new Map([
    ["local\0/z", "Beta"],
    ["ssh:b\0/a", "alpha"],
    ["local\0/b", "Alpha"],
    ["local\0/a", "alpha"],
  ]);
  expect(orderProjects(names, ["ssh:x:/z", "local:/c"])).toEqual([
    "ssh:x\0/z",
    "local\0/c",
    "local\0/a",
    "ssh:b\0/a",
    "local\0/b",
    "local\0/z",
  ]);
});

test("pin movement is limited to the supplied section", () => {
  expect(movePin(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
  expect(movePin(["a", "b"], "b", "c")).toBeUndefined();
});
