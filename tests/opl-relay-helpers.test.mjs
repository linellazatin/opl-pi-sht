// Helper tests for opl-relay: pure utils (capability check, image source resolution, cache,
// formatting). Run: bun test tests/opl-relay-helpers.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "bun:test";
import {
  buildRelayContext,
  createRelayCache,
  formatRelayResult,
  hasImageCapability,
  resolveImageSource,
  sniffImageMime,
  sha256Hex,
} from "../extensions/opl-relay/utils.ts";

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(48, 7)]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(40, 1)]);
const dir = mkdtempSync(join(tmpdir(), "opl-relay-helpers-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("hasImageCapability checks Model.input modalities", () => {
  assert.equal(hasImageCapability({ input: ["text", "image"] }), true);
  assert.equal(hasImageCapability({ input: ["text"] }), false);
  assert.equal(hasImageCapability({}), false);
  assert.equal(hasImageCapability(null), false);
  assert.equal(hasImageCapability(undefined), false);
});

test("sniffImageMime recognizes png, jpeg, gif, webp, bmp signatures", () => {
  assert.equal(sniffImageMime(PNG_BYTES.toString("base64")), "image/png");
  assert.equal(sniffImageMime(JPEG_BYTES.toString("base64")), "image/jpeg");
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)]).toString("base64")), "image/gif");
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBP"), Buffer.alloc(16)]);
  assert.equal(sniffImageMime(webp.toString("base64")), "image/webp");
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from("BM"), Buffer.alloc(20)]).toString("base64")), "image/bmp");
  assert.equal(sniffImageMime(Buffer.from("totally not an image").toString("base64")), null);
  assert.equal(sniffImageMime(""), null);
});

test("resolveImageSource: existing file wins over base64 interpretation, extension sets the mime", () => {
  const file = join(dir, "shot.png");
  writeFileSync(file, JPEG_BYTES); // extension wins: .png
  const rel = join(dir, "rel.png");
  writeFileSync(rel, PNG_BYTES);
  const res = resolveImageSource("shot.png", dir, 1024 * 1024);
  assert.equal(res.ok, true);
  assert.equal(res.source.mimeType, "image/png");
  assert.equal(res.source.data, JPEG_BYTES.toString("base64"));
  // Relative path resolves against the session cwd.
  const relRes = resolveImageSource("rel.png", dir, 1024 * 1024);
  assert.equal(relRes.ok, true);
  assert.equal(relRes.source.data, PNG_BYTES.toString("base64"));
});

test("resolveImageSource: unknown extension falls back to signature sniffing", () => {
  const file = join(dir, "noext");
  writeFileSync(file, PNG_BYTES);
  const res = resolveImageSource("noext", dir, 1024 * 1024);
  assert.equal(res.ok, true);
  assert.equal(res.source.mimeType, "image/png");
});

test("resolveImageSource: raw base64 string is accepted and sniffed", () => {
  const res = resolveImageSource(PNG_BYTES.toString("base64"), dir, 1024 * 1024);
  assert.equal(res.ok, true);
  assert.equal(res.source.mimeType, "image/png");
});

test("resolveImageSource: data: URL parsing and cap", () => {
  const b64 = PNG_BYTES.toString("base64");
  const res = resolveImageSource(`data:image/png;base64,${b64}`, dir, 1024 * 1024);
  assert.equal(res.ok, true);
  assert.equal(res.source.mimeType, "image/png");
  assert.equal(res.source.data, b64);
  const bad = resolveImageSource("data:image/png;", dir, 1024);
  assert.equal(bad.ok, false);
  const capped = resolveImageSource(`data:image/png;base64,${"A".repeat(2048)}`, dir, 1024);
  assert.equal(capped.ok, false);
  assert.match(capped.error, /max is 1024/);
});

test("resolveImageSource: size cap, missing file, directory, empty input", () => {
  const big = join(dir, "big.png");
  writeFileSync(big, Buffer.alloc(2048, 1));
  const capped = resolveImageSource("big.png", dir, 1024);
  assert.equal(capped.ok, false);
  assert.match(capped.error, /max is 1024/);
  const missing = resolveImageSource("nope.png", dir, 1024 * 1024);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /no such image file/);
  const d = resolveImageSource(".", dir, 1024 * 1024);
  assert.equal(d.ok, false);
  assert.match(d.error, /not a regular file/);
  const empty = resolveImageSource("   ", dir, 1024);
  assert.equal(empty.ok, false);
});

test("resolveImageSource: raw base64 longer than the cap is rejected", () => {
  const res = resolveImageSource("A".repeat(4096), dir, 1024);
  assert.equal(res.ok, false);
  assert.match(res.error, /max is 1024/);
});

test("createRelayCache: hit, miss, LRU eviction, setMax shrink", () => {
  const cache = createRelayCache(2);
  cache.set("a", "1");
  cache.set("b", "2");
  assert.equal(cache.get("a"), "1"); // refresh a
  cache.set("c", "3"); // evicts b (oldest), keeps a and c
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), "1");
  assert.equal(cache.get("c"), "3");
  cache.setMax(1);
  assert.equal(cache.size, 1);
  assert.equal(cache.get("a"), undefined); // a was oldest at shrink time
  cache.clear();
  assert.equal(cache.size, 0);
});

test("buildRelayContext shapes the out-of-band call; formatRelayResult marks origin", () => {
  const ctx = buildRelayContext("SYS", { data: "AA==", mimeType: "image/png" }, "What is this?");
  assert.equal(ctx.systemPrompt, "SYS");
  assert.equal(ctx.messages.length, 1);
  assert.equal(ctx.messages[0].role, "user");
  assert.deepEqual(ctx.messages[0].content, [
    { type: "image", data: "AA==", mimeType: "image/png" },
    { type: "text", text: "What is this?" },
  ]);
  assert.equal(typeof ctx.messages[0].timestamp, "number");
  assert.equal(formatRelayResult("openai/gpt-4o", "DESC", false), "[opl-relay vision via openai/gpt-4o (fresh)]\nDESC");
  assert.equal(formatRelayResult("openai/gpt-4o", "DESC", true), "[opl-relay vision via openai/gpt-4o (cached)]\nDESC");
  assert.equal(sha256Hex("AA==").length, 64);
});
