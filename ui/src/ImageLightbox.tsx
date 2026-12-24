import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { ChevronLeft, ChevronRight, X } from "lucide-solid";
import { Modal } from "./Modal";
export { normalizeSafeImageMime } from "./imageAttachments";

export interface LightboxImage {
  src: string;
  alt: string;
  label?: string;
}

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MIN_ZOOM = ZOOM_STEPS[0]!;
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

export function ImageLightbox(p: {
  images: LightboxImage[];
  index: number;
  opener?: HTMLElement | null;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}) {
  let closeBtnEl: HTMLButtonElement | undefined;
  let imgEl: HTMLImageElement | undefined;
  let imgResizeObs: ResizeObserver | null = null;
  let stopPanListeners: (() => void) | null = null;

  const [mode, setMode] = createSignal<"fit" | "zoom">("fit");
  const [scale, setScale] = createSignal(1);
  const [fitScale, setFitScale] = createSignal<number | null>(null);
  const [pan, setPan] = createSignal({ x: 0, y: 0 });
  const [panning, setPanning] = createSignal(false);
  const [checker, setChecker] = createSignal(true);
  const [decodeState, setDecodeState] = createSignal<
    "loading" | "decoded" | "failed"
  >("loading");
  const [retryNonce, setRetryNonce] = createSignal(0);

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
    if (el.complete && el.getAttribute("src")) {
      if (el.naturalWidth > 0) {
        setDecodeState("decoded");
        measureFitScale();
      } else {
        setDecodeState("failed");
      }
    } else {
      measureFitScale();
    }
  };

  const getEffectiveScale = (): number => {
    if (mode() !== "fit") return scale();
    if (imgEl && imgEl.naturalWidth > 0) {
      const renderedW = imgEl.clientWidth;
      if (renderedW > 0) return renderedW / imgEl.naturalWidth;
    }
    return fitScale() ?? 1;
  };

  const clampedIndex = createMemo(() => {
    const len = p.images.length;
    if (len === 0) return -1;
    return Math.max(0, Math.min(p.index, len - 1));
  });

  const current = createMemo(() => {
    const idx = clampedIndex();
    return idx >= 0 ? p.images[idx] : null;
  });

  const hasMultiple = () => p.images.length > 1;
  const isDecoded = () => decodeState() === "decoded";
  const currentScale = () => (mode() === "fit" ? (fitScale() ?? 1) : scale());
  const atMinZoom = () => !isDecoded() || currentScale() <= MIN_ZOOM + 0.001;
  const atMaxZoom = () => !isDecoded() || currentScale() >= MAX_ZOOM - 0.001;

  const resetToFit = () => {
    setMode("fit");
    setScale(1);
    setFitScale(null);
    setPan({ x: 0, y: 0 });
    requestAnimationFrame(() => measureFitScale());
  };

  const stepZoom = (dir: 1 | -1) => {
    const cur = getEffectiveScale();
    if (dir < 0 && cur <= MIN_ZOOM + 0.001) return;
    if (dir > 0 && cur >= MAX_ZOOM - 0.001) return;
    const list = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
    const next = list.find((z) => (dir > 0 ? z > cur + 0.001 : z < cur - 0.001));
    setScale(next ?? (dir > 0 ? MAX_ZOOM : MIN_ZOOM));
    setMode("zoom");
  };

  const toggleActualOrFit = () => {
    if (mode() === "fit") {
      setScale(1);
      setPan({ x: 0, y: 0 });
      setMode("zoom");
    } else {
      resetToFit();
    }
  };

  const goPrev = () => {
    const len = p.images.length;
    if (len <= 1) return;
    const idx = clampedIndex();
    p.onIndexChange((idx - 1 + len) % len);
  };

  const goNext = () => {
    const len = p.images.length;
    if (len <= 1) return;
    const idx = clampedIndex();
    p.onIndexChange((idx + 1) % len);
  };

  createEffect(() => {
    clampedIndex();
    current()?.src;
    setDecodeState("loading");
    setRetryNonce(0);
    resetToFit();
  });

  createEffect(() => {
    if (p.images.length === 0) {
      p.onClose();
    }
  });

  const handleImgPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !isDecoded()) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const startPan = pan();
    const isZoomed = mode() === "zoom";
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 4) {
        moved = true;
        if (isZoomed) setPanning(true);
      }
      if (moved && isZoomed) {
        setPan({ x: startPan.x + dx, y: startPan.y + dy });
      }
    };
    const cleanup = (ev?: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      stopPanListeners = null;
      setPanning(false);
      if (!moved && ev?.type === "pointerup") {
        toggleActualOrFit();
      }
    };
    stopPanListeners?.();
    stopPanListeners = () => cleanup();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  const handleWheel = (e: WheelEvent) => {
    if (e.deltaY === 0 || !isDecoded()) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.deltaY < 0) {
      if (!atMaxZoom()) stepZoom(1);
    } else {
      if (!atMinZoom()) stepZoom(-1);
    }
  };

  const imgStyle = () => {
    if (mode() === "fit") return undefined;
    const offset = pan();
    return {
      transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale()})`,
      "max-width": "none",
      "max-height": "none",
    };
  };

  return (
    <Show when={current()}>
      {(img) => (
        <Modal
          onClose={p.onClose}
          ariaLabel="Image preview"
          backdropClass="image-lightbox-backdrop"
          backdropDataAttr="data-image-lightbox"
          mount={
            (p.opener?.closest(".shell") as HTMLElement | null) ??
            document.querySelector<HTMLElement>(".shell") ??
            document.body
          }
          initialFocus={() => closeBtnEl}
          restoreFocus={() => p.opener}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" && p.images.length > 1) {
              e.preventDefault();
              goPrev();
            } else if (e.key === "ArrowRight" && p.images.length > 1) {
              e.preventDefault();
              goNext();
            } else if (!e.metaKey && !e.ctrlKey && !e.altKey && isDecoded()) {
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
                setPan({ x: 0, y: 0 });
                setMode("zoom");
              }
            }
          }}
        >
          <button
            ref={closeBtnEl}
            type="button"
            class="image-lightbox-close"
            data-image-lightbox-close
            title="Close (Esc)"
            aria-label="Close image preview"
            onClick={() => p.onClose()}
          >
            <X />
          </button>

          <Show when={hasMultiple()}>
            <button
              type="button"
              class="image-lightbox-nav image-lightbox-prev"
              data-image-lightbox-prev
              title="Previous image (Left arrow)"
              aria-label="Previous image"
              onClick={() => goPrev()}
            >
              <ChevronLeft />
            </button>
            <button
              type="button"
              class="image-lightbox-nav image-lightbox-next"
              data-image-lightbox-next
              title="Next image (Right arrow)"
              aria-label="Next image"
              onClick={() => goNext()}
            >
              <ChevronRight />
            </button>
          </Show>

          <div
            class="image-lightbox-stage"
            data-lightbox-zoom-mode={mode()}
            data-lightbox-decode-state={decodeState()}
            onWheel={handleWheel}
          >
            <Show
              when={decodeState() !== "failed"}
              fallback={
                <div
                  class="image-lightbox-error"
                  data-image-lightbox-error
                  role="alert"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span class="image-lightbox-error-title">
                    Failed to load image
                    {img().label || img().alt ? `: ${img().label || img().alt}` : ""}
                  </span>
                  <button
                    type="button"
                    class="image-lightbox-error-retry"
                    data-image-lightbox-retry
                    onClick={() => {
                      setDecodeState("loading");
                      setRetryNonce((n) => n + 1);
                    }}
                  >
                    Retry
                  </button>
                </div>
              }
            >
              <img
                ref={attachImgRef}
                class="image-lightbox-img"
                classList={{
                  checker: checker(),
                  "cursor-zoom-in": isDecoded() && mode() === "fit",
                  "cursor-grab": isDecoded() && mode() === "zoom" && !panning(),
                  "cursor-grabbing": isDecoded() && panning(),
                }}
                data-image-lightbox-img
                data-retry-nonce={retryNonce()}
                src={img().src}
                alt={img().alt}
                draggable={false}
                style={imgStyle()}
                onLoad={() => {
                  if (imgEl && imgEl.naturalWidth > 0) {
                    setDecodeState("decoded");
                    measureFitScale();
                  } else {
                    setDecodeState("failed");
                  }
                }}
                onError={() => {
                  setDecodeState("failed");
                }}
                onPointerDown={handleImgPointerDown}
                onClick={(e) => e.stopPropagation()}
              />
            </Show>
          </div>
          <div
            class="image-lightbox-footer"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              class="image-lightbox-controls"
              role="toolbar"
              aria-label="Image preview zoom controls"
              data-image-lightbox-controls
            >
              <button
                type="button"
                data-lightbox-zoom-out
                title="Zoom out (−)"
                aria-label="Zoom out"
                disabled={atMinZoom()}
                onClick={() => stepZoom(-1)}
              >
                −
              </button>
              <span class="image-lightbox-zoom-label mono" data-lightbox-zoom-label>
                {mode() === "fit" ? "Fit" : `${Math.round(scale() * 100)}%`}
              </span>
              <button
                type="button"
                data-lightbox-zoom-in
                title="Zoom in (+)"
                aria-label="Zoom in"
                disabled={atMaxZoom()}
                onClick={() => stepZoom(1)}
              >
                +
              </button>
              <button
                type="button"
                classList={{
                  chosen: mode() === "zoom" && Math.abs(scale() - 1) < 0.001,
                }}
                data-lightbox-actual
                title="Actual size (1)"
                disabled={!isDecoded()}
                onClick={() => {
                  setScale(1);
                  setPan({ x: 0, y: 0 });
                  setMode("zoom");
                }}
              >
                100%
              </button>
              <button
                type="button"
                classList={{ chosen: mode() === "fit" }}
                data-lightbox-reset
                title="Fit to screen (0)"
                disabled={!isDecoded()}
                onClick={resetToFit}
              >
                Fit
              </button>
              <button
                type="button"
                class="img-checker-btn"
                classList={{ chosen: checker() }}
                data-lightbox-checker
                aria-pressed={checker()}
                title="Toggle transparency checkerboard"
                aria-label="Toggle transparency checkerboard"
                onClick={() => setChecker((v) => !v)}
              >
                <span class="img-checker-swatch" aria-hidden="true" />
              </button>
            </div>
            <Show when={hasMultiple() || img().label}>
              <div class="image-lightbox-caption">
                <Show when={hasMultiple()}>
                  <span
                    class="image-lightbox-counter"
                    data-image-lightbox-counter
                  >
                    {clampedIndex() + 1} / {p.images.length}
                  </span>
                </Show>
                <Show when={img().label}>
                  <span class="image-lightbox-label">{img().label}</span>
                </Show>
              </div>
            </Show>
          </div>
        </Modal>
      )}
    </Show>
  );
}
