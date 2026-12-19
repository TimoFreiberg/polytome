import { Show, createEffect, createMemo, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { ChevronLeft, ChevronRight, X } from "lucide-solid";

const SAFE_IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

export function normalizeSafeImageMime(
  mediaType?: string | null,
): string | null {
  if (!mediaType) return null;
  const base = mediaType.split(";")[0].trim().toLowerCase();
  return SAFE_IMAGE_MIME_RE.test(base) ? base : null;
}

export interface LightboxImage {
  src: string;
  alt: string;
  label?: string;
}

export function ImageLightbox(p: {
  images: LightboxImage[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}) {
  let closeBtnEl: HTMLButtonElement | undefined;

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
    if (p.images.length === 0) {
      p.onClose();
    }
  });

  createEffect(() => {
    const prevFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    queueMicrotask(() => closeBtnEl?.focus({ preventScroll: true }));

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        p.onClose();
      } else if (e.key === "ArrowLeft" && p.images.length > 1) {
        e.preventDefault();
        e.stopImmediatePropagation();
        goPrev();
      } else if (e.key === "ArrowRight" && p.images.length > 1) {
        e.preventDefault();
        e.stopImmediatePropagation();
        goNext();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus({ preventScroll: true });
      }
    });
  });

  return (
    <Show when={current()}>
      {(img) => (
        <Portal>
          <div
            class="image-lightbox-backdrop"
            data-image-lightbox
            role="dialog"
            aria-modal="true"
            aria-label="Image preview"
            onClick={(e) => {
              if (e.target === e.currentTarget) p.onClose();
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

            <div class="image-lightbox-stage">
              <img
                class="image-lightbox-img"
                data-image-lightbox-img
                src={img().src}
                alt={img().alt}
              />
              <Show when={hasMultiple() || img().label}>
                <div class="image-lightbox-caption">
                  <Show when={hasMultiple()}>
                    <span class="image-lightbox-counter" data-image-lightbox-counter>
                      {clampedIndex() + 1} / {p.images.length}
                    </span>
                  </Show>
                  <Show when={img().label}>
                    <span class="image-lightbox-label">{img().label}</span>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        </Portal>
      )}
    </Show>
  );
}
