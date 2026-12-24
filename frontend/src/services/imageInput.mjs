export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_MAX_TOTAL_BYTES = 15 * 1024 * 1024;
export const IMAGE_MAX_COUNT = 5;
export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export async function detectImageType(file) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return "";
}

export function imageFingerprint(file) {
  return `${file.name}\0${file.size}\0${file.lastModified}`;
}

export function clipboardImageFiles(items) {
  return Array.from(items)
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file) => file !== null);
}

export function droppedImageFiles(files) {
  return Array.from(files);
}

export function imageFileProblem(file, { count = 0, totalBytes = 0, duplicate = false } = {}) {
  if (duplicate) return `${file.name} is already attached.`;
  if (count >= IMAGE_MAX_COUNT) return `Attach up to ${IMAGE_MAX_COUNT} images per message.`;
  if (!file.size || file.size > IMAGE_MAX_BYTES) return `${file.name} must be 5 MB or smaller.`;
  if (totalBytes + file.size > IMAGE_MAX_TOTAL_BYTES) return "Images in one message cannot exceed 15 MB total.";
  return null;
}
