import type { DraftImage } from "./drafts";

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_IMAGE_DIMENSION = 4096;
const MAX_DOWNSCALE_ITERATIONS = 6;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

function guessImageMime(file: File): string {
  if (file.type && file.type.startsWith("image/")) {
    return file.type === "image/jpg" ? "image/jpeg" : file.type;
  }
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] || "image/png";
}

/**
 * Inspects raw GIF bytes and returns true if the file contains at most one
 * Image Descriptor (0x2C) block (i.e. a static single-frame GIF), or false
 * if it is an animated multi-frame GIF.
 */
export function isSingleFrameGif(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return true;
  // Verify "GIF87a" or "GIF89a" header
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  ) {
    return true;
  }

  const packed = bytes[10];
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    offset += gctSize;
  }

  let frames = 0;
  while (offset < bytes.length) {
    const introducer = bytes[offset++];
    if (introducer === 0x3b) {
      // Trailer
      break;
    }
    if (introducer === 0x2c) {
      // Image Descriptor: 9 bytes (left, top, width, height, packed)
      frames += 1;
      if (frames > 1) return false;
      if (offset + 9 > bytes.length) break;
      const imgPacked = bytes[offset + 8];
      offset += 9;
      if ((imgPacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      // LZW minimum code size
      if (offset >= bytes.length) break;
      offset += 1;
      // Skip image data sub-blocks
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        offset += subLen;
      }
    } else if (introducer === 0x21) {
      // Extension block: skip label + sub-blocks
      if (offset >= bytes.length) break;
      offset += 1;
      while (offset < bytes.length) {
        const subLen = bytes[offset++];
        if (subLen === 0) break;
        offset += subLen;
      }
    } else {
      break;
    }
  }
  return frames <= 1;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || "");
      const idx = str.indexOf(",");
      resolve(idx >= 0 ? str.slice(idx + 1) : "");
    };
    reader.onerror = () => reject(reader.error || new Error("Read failed"));
    reader.readAsDataURL(blob);
  });
}

type DecodedSource = {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
};

async function decodeImage(blob: Blob): Promise<DecodedSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // Fall through to HTMLImageElement fallback.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image"));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function renderScaledBlob(
  source: CanvasImageSource,
  width: number,
  height: number,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(source, 0, 0, width, height);
        return await canvas.convertToBlob({
          type: mimeType,
          quality,
        });
      }
    } catch {
      // Fall back to HTMLCanvasElement in WebKit or restricted contexts.
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  ctx.drawImage(source, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, mimeType, quality),
  );
  if (!blob) throw new Error("Could not encode resized image");
  return blob;
}

export async function prepareImageAttachment(file: File): Promise<DraftImage> {
  const mediaType = guessImageMime(file);
  const isGif = mediaType === "image/gif";

  if (isGif) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isSingleFrameGif(bytes)) {
      if (file.size > MAX_IMAGE_BYTES) {
        throw new Error("Animated GIF exceeds 4 MB limit");
      }
      return {
        media_type: "image/gif",
        data_base64: await blobToBase64(file),
      };
    }
  }

  // Vector SVGs are not rasterized through canvas.
  if (mediaType === "image/svg+xml") {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds 4 MB limit");
    }
    return {
      media_type: mediaType,
      data_base64: await blobToBase64(file),
    };
  }

  let decoded: DecodedSource | null = null;
  try {
    decoded = await decodeImage(file);
  } catch {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds 4 MB limit");
    }
    return {
      media_type: mediaType,
      data_base64: await blobToBase64(file),
    };
  }

  try {
    const { source, width, height } = decoded;
    const needsResize =
      file.size > MAX_IMAGE_BYTES ||
      width > MAX_IMAGE_DIMENSION ||
      height > MAX_IMAGE_DIMENSION;

    if (!needsResize) {
      return {
        media_type: mediaType,
        data_base64: await blobToBase64(file),
      };
    }

    let targetW = width;
    let targetH = height;
    if (targetW > MAX_IMAGE_DIMENSION || targetH > MAX_IMAGE_DIMENSION) {
      const dimScale = Math.min(
        MAX_IMAGE_DIMENSION / targetW,
        MAX_IMAGE_DIMENSION / targetH,
      );
      targetW = Math.max(1, Math.round(targetW * dimScale));
      targetH = Math.max(1, Math.round(targetH * dimScale));
    }

    const outType =
      mediaType === "image/jpeg" || mediaType === "image/webp"
        ? mediaType
        : "image/png";
    const quality = outType === "image/png" ? undefined : 0.85;

    let currentBlob: Blob = file;
    if (
      currentBlob.size > MAX_IMAGE_BYTES &&
      targetW === width &&
      targetH === height
    ) {
      const initialScale = Math.min(
        0.85,
        Math.sqrt(MAX_IMAGE_BYTES / currentBlob.size),
      );
      targetW = Math.max(1, Math.round(targetW * initialScale));
      targetH = Math.max(1, Math.round(targetH * initialScale));
    }

    for (let iter = 0; iter < MAX_DOWNSCALE_ITERATIONS; iter += 1) {
      currentBlob = await renderScaledBlob(
        source,
        targetW,
        targetH,
        outType,
        quality,
      );
      if (
        currentBlob.size <= MAX_IMAGE_BYTES &&
        targetW <= MAX_IMAGE_DIMENSION &&
        targetH <= MAX_IMAGE_DIMENSION
      ) {
        break;
      }
      const scale = Math.min(
        0.85,
        Math.sqrt(MAX_IMAGE_BYTES / currentBlob.size),
      );
      targetW = Math.max(1, Math.round(targetW * scale));
      targetH = Math.max(1, Math.round(targetH * scale));
    }

    if (currentBlob.size > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds 4 MB limit after downscaling");
    }

    return {
      media_type: currentBlob.type || outType,
      data_base64: await blobToBase64(currentBlob),
    };
  } finally {
    decoded.cleanup();
  }
}
