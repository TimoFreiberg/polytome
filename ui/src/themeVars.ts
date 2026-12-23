type SandboxThemePayload = {
  variant: "dark" | "light";
  vars: Record<string, string>;
};

function readCssVar(styles: CSSStyleDeclaration, ...names: string[]): string {
  for (const name of names) {
    const val = styles.getPropertyValue(name).trim();
    if (val) return val;
  }
  return "";
}

export function themeRootOf(
  anchor: HTMLElement | null | undefined,
): HTMLElement {
  return (
    anchor?.closest<HTMLElement>(".shell") ??
    document.querySelector<HTMLElement>(".shell") ??
    anchor ??
    document.documentElement
  );
}

export function readSandboxTheme(
  anchor: HTMLElement | null | undefined,
): SandboxThemePayload {
  const root = themeRootOf(anchor);
  const s = getComputedStyle(root);
  const variant: "dark" | "light" =
    root.dataset.variant === "light" ? "light" : "dark";
  const light = variant === "light";

  const bg = readCssVar(s, "--bg") || (light ? "#ffffff" : "#181818");
  const rail = readCssVar(s, "--rail") || (light ? "#f5f5f7" : "#212121");
  const box = readCssVar(s, "--box") || (light ? "#eeeeee" : "#2d2d2d");
  const statusBg =
    readCssVar(s, "--status-bg") || (light ? "#e1e1e5" : "#303030");
  const fg = readCssVar(s, "--fg") || (light ? "#1e1e1e" : "#dcdcdc");
  const mut = readCssVar(s, "--mut") || (light ? "#6e6e73" : "#afafaf");
  const dim = readCssVar(s, "--dim") || (light ? "#787878" : "#9b9b9b");
  const line = readCssVar(s, "--line") || (light ? "#d0d0d6" : "#414141");
  const accent =
    readCssVar(s, "--accent", "--gold") || (light ? "#0064dc" : "#78c8ff");
  const link =
    readCssVar(s, "--link", "--info") || (light ? "#0050c8" : "#64b4ff");
  const codeFg =
    readCssVar(s, "--code-inline") || (light ? "#820050" : "#ff8cb4");
  const success =
    readCssVar(s, "--success", "--ok") || (light ? "#008200" : "#50dc50");
  const warning = readCssVar(s, "--warning") || (light ? "#b45a00" : "#ffb432");
  const error = readCssVar(s, "--error") || (light ? "#b40000" : "#ff6464");
  const chart4 =
    readCssVar(s, "--goal-accent", "--syn-number") ||
    (light ? "#8246c8" : "#c8a0ff");
  const chart5 =
    readCssVar(s, "--syn-type", "--monitor-bp") ||
    (light ? "#0082b4" : "#50c8dc");
  const chart6 =
    readCssVar(s, "--code-inline", "--ask-chrome") ||
    (light ? "#820050" : "#ff8cb4");

  return {
    variant,
    vars: {
      "--font-sans": readCssVar(s, "--sans") || "system-ui, sans-serif",
      "--font-mono": readCssVar(s, "--mono") || "ui-monospace, monospace",
      "--background": bg,
      "--content": bg,
      "--card": box,
      "--sidebar": rail,
      "--card-border": line,
      "--border": line,
      "--foreground": fg,
      "--muted-foreground": mut,
      "--placeholder": dim,
      "--code-foreground": codeFg,
      "--primary": accent,
      "--primary-foreground": light ? "#ffffff" : bg,
      "--secondary": statusBg,
      "--secondary-foreground": fg,
      "--accent": accent,
      "--link": link,
      "--success": success,
      "--warning": warning,
      "--error": error,
      "--chart-1": accent,
      "--chart-2": success,
      "--chart-3": warning,
      "--chart-4": chart4,
      "--chart-5": chart5,
      "--chart-6": chart6,
    },
  };
}
