import { createResource, createSignal, Show } from "solid-js";
import type { SessionViewSnapshot } from "./bridge-contract";
import type { Live } from "./live";
import { fsTarget } from "./FileTree";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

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
  const [dims, setDims] = createSignal<{ w: number; h: number } | null>(null);
  const [imgError, setImgError] = createSignal(false);
  let loadGen = 0;

  const [data, { refetch }] = createResource(
    () => ({ ...fsTarget(p.client, p.view), rel_path: p.relPath }),
    async (req) => {
      const gen = ++loadGen;
      setDims(null);
      setImgError(false);
      const res = await p.client.call({ type: "fs_read_image", ...req });
      if (gen === loadGen) setImgError(false);
      return res;
    },
  );

  const loadedData = () => (data.state === "ready" ? data() : undefined);

  function stepZoom(dir: 1 | -1) {
    const cur = mode() === "fit" ? 1 : scale();
    const list = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
    const next = list.find((z) => (dir > 0 ? z > cur + 0.001 : z < cur - 0.001));
    setScale(next ?? (dir > 0 ? Math.min(8, +(cur * 1.25).toFixed(2)) : Math.max(0.1, +(cur / 1.25).toFixed(2))));
    setMode("zoom");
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
    <div class="image-viewer" data-image-viewer data-image-path={p.relPath}>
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
          <button type="button" data-img-zoom-out title="Zoom out" aria-label="Zoom out" onClick={() => stepZoom(-1)}>−</button>
          <span class="img-zoom-label mono" data-img-zoom-label>
            {mode() === "fit" ? "Fit" : `${Math.round(scale() * 100)}%`}
          </span>
          <button type="button" data-img-zoom-in title="Zoom in" aria-label="Zoom in" onClick={() => stepZoom(1)}>+</button>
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
            title="Fit to view"
            onClick={() => setMode("fit")}
          >
            Fit
          </button>
        </div>
      </div>
      <div class="img-stage scroll" data-image-stage data-zoom-mode={mode()}>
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
                    class="img-preview"
                    classList={{ fit: mode() === "fit" }}
                    src={`data:${res().mime};base64,${res().data_base64}`}
                    alt={p.relPath}
                    style={imgStyle()}
                    data-image-el
                    onLoad={(e) => {
                      if (gen !== loadGen) return;
                      setImgError(false);
                      const el = e.currentTarget;
                      if (el.naturalWidth > 0 && el.naturalHeight > 0) setDims({ w: el.naturalWidth, h: el.naturalHeight });
                    }}
                    onError={() => {
                      if (gen !== loadGen) return;
                      setDims(null);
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
