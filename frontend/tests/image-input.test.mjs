import test from "node:test";
import assert from "node:assert/strict";
import { clipboardImageFiles, detectImageType, droppedImageFiles, imageFileProblem, imageFingerprint, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT } from "../src/services/imageInput.mjs";

function file(name, bytes, lastModified = 1) {
  const blob = new Blob([Uint8Array.from(bytes)]);
  return { name, size: blob.size, lastModified, slice: (...args) => blob.slice(...args) };
}

test("detects PNG, JPEG, and WEBP from actual bytes", async () => {
  assert.equal(await detectImageType(file("fake.jpg", [137, 80, 78, 71, 13, 10, 26, 10])), "image/png");
  assert.equal(await detectImageType(file("photo", [255, 216, 255, 0])), "image/jpeg");
  assert.equal(await detectImageType(file("image", [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")])), "image/webp");
  assert.equal(await detectImageType(file("bad.png", [1, 2, 3])), "");
});

test("rejects duplicate, oversized, excessive-count, and excessive-total attachments", () => {
  const image = file("photo.png", new Uint8Array(20));
  assert.equal(imageFileProblem(image, { duplicate: true }), "photo.png is already attached.");
  assert.match(imageFileProblem(file("big.png", new Uint8Array(IMAGE_MAX_BYTES + 1))), /5 MB/);
  assert.match(imageFileProblem(image, { count: IMAGE_MAX_COUNT }), /up to 5 images/);
  assert.match(imageFileProblem(image, { totalBytes: 15 * 1024 * 1024 - 10 }), /15 MB/);
  assert.equal(imageFileProblem(image), null);
});

test("fingerprints identical file selections consistently", () => {
  assert.equal(imageFingerprint(file("a.png", [1, 2, 3], 7)), imageFingerprint(file("a.png", [1, 2, 3], 7)));
  assert.notEqual(imageFingerprint(file("a.png", [1, 2, 3], 7)), imageFingerprint(file("a.png", [1, 2, 3], 8)));
});

test("paste extracts image clipboard items and drop preserves all dropped files for validation", () => {
  const image = file("paste.png", [137, 80, 78, 71]);
  const nonImage = file("notes.txt", [1, 2, 3]);
  const items = [
    { kind: "string", type: "text/plain", getAsFile: () => null },
    { kind: "file", type: "image/png", getAsFile: () => image },
    { kind: "file", type: "application/pdf", getAsFile: () => nonImage },
  ];
  assert.deepEqual(clipboardImageFiles(items), [image]);
  assert.deepEqual(droppedImageFiles([image, nonImage]), [image, nonImage]);
});
