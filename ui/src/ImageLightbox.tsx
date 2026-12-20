import { Show, createEffect, createMemo } from "solid-js";
import { ChevronLeft, ChevronRight, X } from "lucide-solid";
import { Modal } from "./Modal";
export { normalizeSafeImageMime } from "./imageAttachments";

export interface LightboxImage {
  src: string;
  alt: string;
  label?: string;
}

export function ImageLightbox(p: {
  images: LightboxImage[];
  index: number;
  opener?: HTMLElement | null;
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

  return (
    <Show when={current()}>
      {(img) => (
        <Modal
          onClose={p.onClose}
          ariaLabel="Image preview"
          backdropClass="image-lightbox-backdrop"
          backdropDataAttr="data-image-lightbox"
          initialFocus={() => closeBtnEl}
          restoreFocus={() => p.opener}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" && p.images.length > 1) {
              e.preventDefault();
              goPrev();
            } else if (e.key === "ArrowRight" && p.images.length > 1) {
              e.preventDefault();
              goNext();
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
