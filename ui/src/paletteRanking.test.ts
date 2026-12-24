import { describe, expect, it } from "vitest";
import { fuzzyScore } from "./paletteRanking";

describe("palette ranking", () => {
  it.each([
    [
      "session info",
      "Session info",
      "Session recovery after infrastructure outage",
    ],
    ["font", "Increase font size", "Postgres migration for tenant accounts"],
  ])("excludes scattered session hits for %s", (query, command, session) => {
    expect(fuzzyScore(query, [{ text: command }], false)).toBeGreaterThan(0);
    expect(fuzzyScore(query, [{ text: session }])).toBeNull();
  });

  it("ranks stop & archive above a mix of title and keyword hits", () => {
    const query = "stop & archive";
    const archive = fuzzyScore(query, [{ text: "Stop & archive session" }]);
    const history = fuzzyScore(query, [
      { text: "Archived sessions & history" },
      { text: "stopped resume restore history", weight: 0.9 },
    ]);
    expect(archive).toBeGreaterThan(history!);
  });

  it("prefers title substrings to exact keywords and retains short fuzzy fallback", () => {
    const title = fuzzyScore("font", [{ text: "Increase font size" }]);
    const keyword = fuzzyScore("font", [
      { text: "Settings" },
      { text: "font" },
    ]);
    expect(title).toBeGreaterThan(keyword!);
    const terminal = [{ text: "Toggle terminal" }];
    expect(fuzzyScore("trm", terminal, false)).toBeNull();
    expect(fuzzyScore("trm", terminal)).toBeGreaterThan(0);
  });
});
