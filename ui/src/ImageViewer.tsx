import { createResource, createSignal, onCleanup, Show } from "solid-js";
import type { SessionViewSnapshot } from "./bridge-contract";
import type { Live } from "./live";
import { fsTarget } from "./FileTree";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MIN_ZOOM = ZOOM_STEPS[0]!;
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

export function isImageRelPath(relPath: string): boolean {
  const clean = relPath.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  return dot >= 0 && IMAGE_EXTS.has(clean.slice(dot + 1).toLowerCase());
}

export function isUnsupportedRemoteError(err: unknown): boolean {
  const msg = String(err ?? "");
  return msg.includes("unsupported_remote") || msg.toLowerCase().includes("not available over ssh");
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ImageViewer(p: { client: Live; view: SessionViewSnapshot; relPath: string }) {
  const [mode, setMode] = createSignal<"fit" | "zoom">("fit");
  const [scale, setScale] = createSignal(1);
  const [fitScale, setFitScale] = createSignal<number | null>(null);
  const [dims, setDims] = createSignal<{ w: number; h: number } | null>(null);
  const [imgError, setImgError] = createSignal(false);
  const [checker, setChecker] = createSignal(true);
  const [panning, setPanning] = createSignal(false);
  let loadGen = 0;
  let viewerEl: HTMLDivElement | undefined;
  let stageEl: HTMLDivElement | undefined;
  let imgEl: HTMLImageElement | undefined;
  let imgResizeObs: ResizeObserver | null = null;
  let stopPanListeners: (() => void) | null = null;

  onCleanup(() => {
    stopPanListeners?.();
    stopPanListeners = null;
    imgResizeObs?.disconnect();
    imgResizeObs = null;
  });

  const measureFitScale = () => {
    if (mode() !== "fit" || !imgEl) return;
    if (imgEl.naturalWidth > 0) {
      const renderedW = imgEl.clientWidth;
      if (renderedW > 0) {
        setFitScale(renderedW / imgEl.naturalWidth);
        return;
      }
    }
    setFitScale(null);
  };

  const attachImgRef = (el: HTMLImageElement) => {
    imgEl = el;
    imgResizeObs?.disconnect();
    if (typeof ResizeObserver !== "undefined") {
      imgResizeObs = new ResizeObserver(() => measureFitScale());
      imgResizeObs.observe(el);
    }
    measureFitScale();
  };

  const getEffectiveScale = (): number => {
    if (mode() !== "fit") return scale();
    if (imgEl && imgEl.naturalWidth > 0) {
      const renderedW = imgEl.clientWidth;
      if (renderedW > 0) return renderedW / imgEl.naturalWidth;
    }
    return fitScale() ?? 1;
  };

  const [data, { refetch }] = createResource(
    () => ({ ...fsTarget(p.client, p.view), rel_path: p.relPath }),
    async (req) => {
      const gen = ++loadGen;
      setDims(null);
      setFitScale(null);
      setImgError(false);
      setMode("fit");
      setScale(1);
      const res = await p.client.call({ type: "fs_read_image", ...req });
      if (gen === loadGen) setImgError(false);
      return res;
    },
  );

  const loadedData = () => (data.state === "ready" ? data() : undefined);
  const currentScale = () => (mode() === "fit" ? (fitScale() ?? 1) : scale());
  const atMinZoom = () => currentScale() <= MIN_ZOOM + 0.001;
  const atMaxZoom = () => currentScale() >= MAX_ZOOM - 0.001;

  function stepZoom(dir: 1 | -1) {
    const cur = getEffectiveScale();
    if (dir < 0 && cur <= MIN_ZOOM + 0.001) return;
    if (dir > 0 && cur >= MAX_ZOOM - 0.001) return;
    const list = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
    const next = list.find((z) => (dir > 0 ? z > cur + 0.001 : z < cur - 0.001));
    setScale(next ?? (dir > 0 ? MAX_ZOOM : MIN_ZOOM));
    setMode("zoom");
  }

  function resetToFit() {
    setMode("fit");
    setScale(1);
    setFitScale(null);
    requestAnimationFrame(() => measureFitScale());
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target;
    if (
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      if (!atMaxZoom()) stepZoom(1);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      if (!atMinZoom()) stepZoom(-1);
    } else if (e.key === "0") {
      e.preventDefault();
      resetToFit();
    } else if (e.key === "1") {
      e.preventDefault();
      setScale(1);
      setMode("zoom");
    }
  }

  function handleWheel(e: WheelEvent) {
    if (!loadedData() || imgError()) return;
    if (e.deltaY === 0) return;
    e.preventDefault();
    if (e.deltaY < 0) {
      if (!atMaxZoom()) stepZoom(1);
    } else {
      if (!atMinZoom()) stepZoom(-1);
    }
  }

  function handleStagePointerDown(e: PointerEvent) {
    if (e.button !== 0 || mode() !== "zoom" || !stageEl) return;
    if (!loadedData() || imgError()) return;
    e.preventDefault();
    viewerEl?.focus({ preventScroll: true });
    const el = stageEl;
    const startX = e.clientX;
    const startY = e.clientY;
    const startLeft = el.scrollLeft;
    const startTop = el.scrollTop;
    setPanning(true);

    const onMove = (ev: PointerEvent) => {
      el.scrollLeft = startLeft - (ev.clientX - startX);
      el.scrollTop = startTop - (ev.clientY - startY);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      stopPanListeners = null;
      setPanning(false);
    };
    stopPanListeners?.();
    stopPanListeners = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }

  const imgStyle = () => {
    if (mode() === "fit") return undefined;
    const d = dims();
    if (d && d.w > 0 && d.h > 0) {
      return { width: `${Math.max(1, Math.round(d.w * scale()))}px`, height: `${Math.max(1, Math.round(d.h * scale()))}px` };
    }
    return { transform: `scale(${scale()})`, "transform-origin": "center center" };
  };

  return (
    <div
      ref={viewerEl}
      class="image-viewer"
      tabIndex={0}
      data-image-viewer
      data-image-path={p.relPath}
      onKeyDown={handleKeyDown}
    >
      <div class="file-bar img-bar">
        <span class="file-path mono truncate" title={p.relPath}>{p.relPath}</span>
        <Show when={loadedData()}>
          {(res) => (
            <span class="file-meta muted" data-image-meta>
              <Show when={dims()}>{(d) => `${d().w}×${d().h} · `}</Show>
              {formatFileSize(res().size)}
            </span>
          )}
        </Show>
        <div class="img-controls" role="toolbar" aria-label="Image zoom controls">
          <button
            type="button"
            data-img-zoom-out
            title="Zoom out (−)"
            aria-label="Zoom out"
            disabled={atMinZoom()}
            onClick={() => stepZoom(-1)}
          >
            −
          </button>
          <span class="img-zoom-label mono" data-img-zoom-label>
            {mode() === "fit" ? "Fit" : `${Math.round(scale() * 100)}%`}
          </span>
          <button
            type="button"
            data-img-zoom-in
            title="Zoom in (+)"
            aria-label="Zoom in"
            disabled={atMaxZoom()}
            onClick={() => stepZoom(1)}
          >
            +
          </button>
          <button
            type="button"
            classList={{ chosen: mode() === "zoom" && Math.abs(scale() - 1) < 0.001 }}
            data-img-actual
            title="Actual size (100%)"
            onClick={() => { setScale(1); setMode("zoom"); }}
          >
            100%
          </button>
          <button
            type="button"
            classList={{ chosen: mode() === "fit" }}
            data-img-fit
            title="Fit to view (0)"
            onClick={resetToFit}
          >
            Fit
          </button>
          <button
            type="button"
            class="img-checker-btn"
            classList={{ chosen: checker() }}
            data-img-checker
            aria-pressed={checker()}
            title="Toggle transparency checkerboard"
            aria-label="Toggle transparency checkerboard"
            onClick={() => setChecker((v) => !v)}
          >
            <span class="img-checker-swatch" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        ref={stageEl}
        class="img-stage scroll"
        classList={{
          "cursor-grab": mode() === "zoom" && !panning(),
          "cursor-grabbing": panning(),
        }}
        data-image-stage
        data-zoom-mode={mode()}
        onWheel={handleWheel}
        onPointerDown={handleStagePointerDown}
      >
        <Show
          when={!data.error}
          fallback={
            <div class="fs-notice" data-fs-error>
              <Show
                when={isUnsupportedRemoteError(data.error)}
                fallback={<><p class="error">{String(data.error)}</p><button type="button" onClick={() => void refetch()}>Retry</button></>}
              >
                <p class="muted" data-fs-remote-notice>Not available over SSH yet</p>
              </Show>
            </div>
          }
        >
          <Show when={loadedData()} fallback={<p class="muted fs-notice">Loading image…</p>}>
            {(res) => {
              const gen = loadGen;
              return (
                <Show
                  when={!imgError()}
                  fallback={
                    <div class="fs-notice" data-image-error>
                      <p class="error">Failed to render image</p>
                      <button
                        type="button"
                        data-image-retry
                        onClick={() => {
                          void refetch();
                        }}
                      >
                        Retry
                      </button>
                    </div>
                  }
                >
                  <img
                    ref={attachImgRef}
                    class="img-preview"
                    classList={{ fit: mode() === "fit", checker: checker() }}
                    src={`data:${res().mime};base64,${res().data_base64}`}
                    alt={p.relPath}
                    draggable={false}
                    style={imgStyle()}
                    data-image-el
                    onLoad={(e) => {
                      if (gen !== loadGen) return;
                      setImgError(false);
                      const el = e.currentTarget;
                      if (el.naturalWidth > 0 && el.naturalHeight > 0) setDims({ w: el.naturalWidth, h: el.naturalHeight });
                      measureFitScale();
                    }}
                    onError={() => {
                      if (gen !== loadGen) return;
                      setDims(null);
                      setFitScale(null);
                      setImgError(true);
                    }}
                  />
                </Show>
              );
            }}
          </Show>
        </Show>
      </div>
    </div>
  );
}
