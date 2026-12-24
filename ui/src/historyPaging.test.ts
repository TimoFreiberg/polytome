import { describe, expect, it } from "vitest";
import {
  OLDER_HISTORY_AUTO_TOP_PX,
  OLDER_HISTORY_BOTTOM_GUARD_PX,
  shouldAutoPageOlderHistory,
} from "./historyPaging";

describe("shouldAutoPageOlderHistory (R80 #2)", () => {
  it("suppresses auto-paging when following the bottom of a short overflowing transcript", () => {
    // Transcript overflows by 60px (< 120px) and is pinned to the bottom (scrollTop === 60).
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: 60,
        prevScrollTop: 40,
        scrollHeight: 660,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(false);

    // Even if content shrinks while pinned to the bottom, distFromBottom === 0 blocks auto-paging.
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: 40,
        prevScrollTop: 60,
        scrollHeight: 640,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(false);

    // Within the bottom guard threshold (<= 24px from bottom) also suppresses auto-paging.
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: 40,
        prevScrollTop: 60,
        scrollHeight: 640 + OLDER_HISTORY_BOTTOM_GUARD_PX,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(false);
  });

  it("allows auto-paging only when explicitly scrolling upward near the top and away from the bottom", () => {
    // Scrolling upward into the top 120px zone on a tall transcript triggers auto-paging.
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: OLDER_HISTORY_AUTO_TOP_PX - 20,
        prevScrollTop: OLDER_HISTORY_AUTO_TOP_PX + 20,
        scrollHeight: 1600,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(true);

    // Scrolling downward while still < 120px from the top does NOT trigger auto-paging.
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: 80,
        prevScrollTop: 40,
        scrollHeight: 1600,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(false);

    // Above 120px from the top does NOT trigger auto-paging.
    expect(
      shouldAutoPageOlderHistory({
        scrollTop: OLDER_HISTORY_AUTO_TOP_PX,
        prevScrollTop: OLDER_HISTORY_AUTO_TOP_PX + 50,
        scrollHeight: 1600,
        clientHeight: 600,
        requireUpwardScroll: true,
      }),
    ).toBe(false);
  });
});
