import type { DraftImage } from "./drafts";

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_IMAGE_DIMENSION = 4096;
const MAX_DOWNSCALE_ITERATIONS = 6;

export const SAFE_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
] as const;

export type SafeImageMimeType = (typeof SAFE_IMAGE_MIME_TYPES)[number];

export const SAFE_IMAGE_ACCEPT = SAFE_IMAGE_MIME_TYPES.join(",");

export function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  if (dt.types && Array.from(dt.types).includes("Files")) return true;
  if (dt.items && Array.from(dt.items).some((item) => item.kind === "file")) {
    return true;
  }
  return false;
}

const IMAGE_MIME_ALIASES: ReadonlyMap<string, SafeImageMimeType> = new Map([
  ["image/png", "image/png"],
  ["image/x-png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["image/pjpeg", "image/jpeg"],
  ["image/gif", "image/gif"],
  ["image/webp", "image/webp"],
  ["image/svg+xml", "image/svg+xml"],
]);

const SAFE_IMAGE_MIME_BY_EXT: ReadonlyMap<string, SafeImageMimeType> = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
]);

const UNSUPPORTED_IMAGE_EXT_RE =
  /\.(?:avif|bmp|dib|heic|heif|ico|cur|jxl|tif|tiff|psd|raw|cr2|nef|arw)$/i;

export function normalizeSafeImageMime(
  mediaType?: string | null,
): SafeImageMimeType | null {
  if (!mediaType) return null;
  const base = mediaType.split(";")[0].trim().toLowerCase();
  return IMAGE_MIME_ALIASES.get(base) ?? null;
}

export function resolveImageFileMime(
  file: Pick<File, "type" | "name">,
): SafeImageMimeType | null {
  const rawType = (file.type || "").split(";")[0].trim().toLowerCase();
  if (rawType && rawType !== "application/octet-stream") {
    return normalizeSafeImageMime(rawType);
  }
  const name = file.name || "";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return SAFE_IMAGE_MIME_BY_EXT.get(ext) ?? null;
}

export function isImageCandidateFile(
  file: Pick<File, "type" | "name">,
): boolean {
  const rawType = (file.type || "").trim().toLowerCase();
  if (rawType.startsWith("image/")) return true;
  if (resolveImageFileMime(file) !== null) return true;
  return UNSUPPORTED_IMAGE_EXT_RE.test(file.name || "");
}

function formatUnsupportedImageMessage(file: Pick<File, "name">): string {
  const label = file.name?.trim();
  return label
    ? `Unsupported image format (${label}). Use PNG, JPEG, GIF, WebP, or SVG.`
    : "Unsupported image format. Use PNG, JPEG, GIF, WebP, or SVG.";
}

function formatCorruptImageMessage(file: Pick<File, "name">): string {
  const label = file.name?.trim();
  return label
    ? `Could not read ${label}. The image may be corrupt.`
    : "Could not read image. The file may be corrupt.";
}

function formatMismatchedImageMessage(
  file: Pick<File, "name">,
  expectedMime: SafeImageMimeType,
): string {
  const label = file.name?.trim();
  return label
    ? `Image content does not match ${expectedMime} (${label}).`
    : `Image content does not match ${expectedMime}.`;
}

export function detectRasterImageMime(
  bytes: Uint8Array,
): Exclude<SafeImageMimeType, "image/svg+xml"> | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (hasGifHeader(bytes)) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isKnownUnsupportedImageMagic(bytes: Uint8Array): boolean {
  // BMP: "BM"
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return true;
  }
  // ISO BMFF (AVIF / HEIC / HEIF): ....ftyp(avif|avis|heic|heix|hevc|hevx|mif1|msf1)
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(
      bytes[8],
      bytes[9],
      bytes[10],
      bytes[11],
    );
    if (
      brand === "avif" ||
      brand === "avis" ||
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "mif1" ||
      brand === "msf1"
    ) {
      return true;
    }
  }
  // TIFF: "II*\0" or "MM\0*"
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a))
  ) {
    return true;
  }
  // ICO: 00 00 01 00
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00
  ) {
    return true;
  }
  return false;
}

function hasGifHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 14 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  );
}

/**
 * Inspects raw GIF bytes and returns true if the file contains at most one
 * Image Descriptor (0x2C) block (i.e. a static single-frame GIF), or false
 * if it is an animated multi-frame GIF.
 */
export function isSingleFrameGif(bytes: Uint8Array): boolean {
  if (!hasGifHeader(bytes)) return true;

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

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function isValidSvgText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (typeof DOMParser === "undefined") {
    return (
      /<svg[\s>]/i.test(trimmed) &&
      trimmed.includes(`xmlns="${SVG_NAMESPACE}"`)
    );
  }
  const doc = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  if (!doc || !doc.documentElement) return false;
  if (doc.querySelector("parsererror")) return false;
  return (
    doc.documentElement.localName === "svg" &&
    doc.documentElement.namespaceURI === SVG_NAMESPACE
  );
}

async function verifySvgRenderable(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  if (typeof Image === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([bytes], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const el = new Image();
      el.onload = () => {
        if (el.naturalWidth <= 0 || el.naturalHeight <= 0) {
          reject(new Error("SVG image has zero dimensions"));
          return;
        }
        resolve();
      };
      el.onerror = () => reject(new Error("Could not decode SVG image"));
      el.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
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
      if (bitmap.width > 0 && bitmap.height > 0) {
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
      }
      try {
        bitmap.close();
      } catch {
        // ignore
      }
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
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) {
      throw new Error("Could not decode image");
    }
    return {
      source: img,
      width,
      height,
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
  const mediaType = resolveImageFileMime(file);
  if (!mediaType) {
    throw new Error(formatUnsupportedImageMessage(file));
  }
  if (file.size === 0) {
    throw new Error(formatCorruptImageMessage(file));
  }

  // Vector SVGs are validated as strict UTF-8, namespaced, renderable SVG bytes and not rasterized.
  if (mediaType === "image/svg+xml") {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds 4 MB limit.");
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(formatCorruptImageMessage(file));
    }
    if (!isValidSvgText(text)) {
      throw new Error(formatCorruptImageMessage(file));
    }
    try {
      await verifySvgRenderable(bytes);
    } catch {
      throw new Error(formatCorruptImageMessage(file));
    }
    return {
      media_type: mediaType,
      data_base64: await blobToBase64(new Blob([bytes], { type: mediaType })),
    };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const detectedMime = detectRasterImageMime(bytes);
  if (!detectedMime) {
    if (isKnownUnsupportedImageMagic(bytes)) {
      throw new Error(formatUnsupportedImageMessage(file));
    }
    throw new Error(formatCorruptImageMessage(file));
  }
  if (detectedMime !== mediaType) {
    throw new Error(formatMismatchedImageMessage(file, mediaType));
  }

  const isGif = mediaType === "image/gif";
  const isAnimatedGif = isGif ? !isSingleFrameGif(bytes) : false;

  let decoded: DecodedSource;
  try {
    decoded = await decodeImage(file);
  } catch {
    throw new Error(formatCorruptImageMessage(file));
  }

  try {
    if (isAnimatedGif) {
      if (file.size > MAX_IMAGE_BYTES) {
        throw new Error("Animated GIF exceeds 4 MB limit.");
      }
      return {
        media_type: "image/gif",
        data_base64: await blobToBase64(file),
      };
    }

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

    const outType: SafeImageMimeType =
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
      throw new Error("Image exceeds 4 MB limit after downscaling.");
    }

    return {
      media_type: normalizeSafeImageMime(currentBlob.type) ?? outType,
      data_base64: await blobToBase64(currentBlob),
    };
  } finally {
    decoded.cleanup();
  }
}
