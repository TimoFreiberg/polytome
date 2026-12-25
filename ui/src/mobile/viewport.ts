// Keeps the app sized to the iOS visual viewport so the composer docks right
// above the software keyboard instead of being covered or jumping.

export interface ViewportVars {
  height: number;
  offsetTop: number;
  keyboard: boolean;
}

export const KEYBOARD_MIN_PX = 120;

export function computeViewport(
  innerHeight: number,
  vv: { height: number; offsetTop: number } | null | undefined,
): ViewportVars {
  if (!vv || !Number.isFinite(vv.height) || vv.height <= 0)
    return { height: innerHeight, offsetTop: 0, keyboard: false };
  const height = Math.round(vv.height);
  const offsetTop = Math.max(0, Math.round(vv.offsetTop));
  return {
    height,
    offsetTop,
    keyboard: innerHeight - height > KEYBOARD_MIN_PX,
  };
}

export function installViewport(root: HTMLElement): () => void {
  const vv = window.visualViewport;
  let frame = 0;
  const apply = () => {
    frame = 0;
    const v = computeViewport(window.innerHeight, vv);
    root.style.setProperty("--app-h", v.height + "px");
    root.style.setProperty("--app-top", v.offsetTop + "px");
    root.classList.toggle("kb-open", v.keyboard);
    // iOS scrolls the layout viewport when focusing inputs; pin it back.
    if (v.keyboard && window.scrollY !== 0) window.scrollTo(0, 0);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(apply);
  };
  apply();
  vv?.addEventListener("resize", schedule);
  vv?.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", schedule);
  return () => {
    if (frame) cancelAnimationFrame(frame);
    vv?.removeEventListener("resize", schedule);
    vv?.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("orientationchange", schedule);
  };
}
