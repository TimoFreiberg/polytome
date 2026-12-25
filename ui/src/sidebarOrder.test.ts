import { expect, test } from "vitest";
import type { Session } from "./model";
import {
  mergeVisiblePinOrder,
  movePin,
  movePinStep,
  orderProjects,
  orderSessions,
  prependStarredPin,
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

test("step movement moves one slot and respects section boundaries", () => {
  expect(movePinStep(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
  expect(movePinStep(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
  expect(movePinStep(["a", "b", "c"], "a", -1)).toBeUndefined();
  expect(movePinStep(["a", "b", "c"], "c", 1)).toBeUndefined();
  expect(movePinStep(["a"], "a", 1)).toBeUndefined();
  expect(movePinStep(["a", "b"], "z", 1)).toBeUndefined();
});

test("starring a session while another star is snoozed preserves full starred order", () => {
  const projectRows = [
    row("A", { starred: true, lastUserPromptAtMs: 1 }),
    row("B", { starred: true, lastUserPromptAtMs: 2 }), // snoozed in presentation
    row("C", { starred: true, lastUserPromptAtMs: 3 }),
    row("D", { starred: false, lastUserPromptAtMs: 4 }),
  ];
  expect(prependStarredPin(projectRows, ["A", "B", "C", "other"], "D")).toEqual([
    "D",
    "A",
    "B",
    "C",
  ]);
  // Also deduplicates if the session is already flagged starred in state.
  projectRows[3] = row("D", { starred: true, lastUserPromptAtMs: 4 });
  expect(prependStarredPin(projectRows, ["A", "B", "C", "other"], "D")).toEqual([
    "D",
    "A",
    "B",
    "C",
  ]);
});

test("reordering visible stars keeps snoozed stars in their relative slots", () => {
  // B is snoozed, so visible stars are [A, C]
  const dragged = movePin(["A", "C"], "C", "A")!;
  expect(mergeVisiblePinOrder(["A", "B", "C"], dragged)).toEqual([
    "C",
    "B",
    "A",
  ]);

  const stepped = movePinStep(["A", "C"], "C", -1)!;
  expect(mergeVisiblePinOrder(["A", "B", "C"], stepped)).toEqual([
    "C",
    "B",
    "A",
  ]);

  // With 4 stars [A, B(snoozed), C, D], dragging D above A keeps B at index 1.
  const draggedFour = movePin(["A", "C", "D"], "D", "A")!;
  expect(mergeVisiblePinOrder(["A", "B", "C", "D"], draggedFour)).toEqual([
    "D",
    "B",
    "A",
    "C",
  ]);
});
