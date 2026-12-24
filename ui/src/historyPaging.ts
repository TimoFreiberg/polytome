export const OLDER_HISTORY_AUTO_TOP_PX = 120;
export const OLDER_HISTORY_BOTTOM_GUARD_PX = 24;

export function shouldAutoPageOlderHistory(metrics: {
  scrollTop: number;
  prevScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  requireUpwardScroll?: boolean;
}): boolean {
  const { scrollTop, prevScrollTop, scrollHeight, clientHeight } = metrics;
  if (scrollTop >= OLDER_HISTORY_AUTO_TOP_PX) return false;
  const distFromBottom = scrollHeight - scrollTop - clientHeight;
  if (distFromBottom <= OLDER_HISTORY_BOTTOM_GUARD_PX) return false;
  if (metrics.requireUpwardScroll && scrollTop >= prevScrollTop - 0.5) {
    return false;
  }
  return true;
}
