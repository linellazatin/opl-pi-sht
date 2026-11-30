import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";

export const RELAY_TOOL_NAME = "opl_relay";

export const VISION_SYSTEM_PROMPT =
  "You are a vision model analyzing images on behalf of a text-only coding agent. The agent cannot see the image; your description is what it will work from. Transcribe visible text exactly, describe structure and relationships precisely, and never speculate about content you cannot see. Answer the agent's specific request first, then provide the complete description.";

export interface ImageSource {
  data: string;
  mimeType: string;
}

export type ImageSourceResult = { ok: true; source: ImageSource } | { ok: false; error: string };

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const RAW_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function hasImageCapability(model: unknown): boolean {
  const input = (model as { input?: unknown } | null | undefined)?.input;
  return Array.isArray(input) && input.includes("image");
}

export function sniffImageMime(base64: string): string | null {
  const bytes = Buffer.from(base64.slice(0, 32), "base64");
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return null;
}

function parseDataUrl(input: string): ImageSource | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(input);
  if (!match) return null;
  const mimeType = match[1]?.trim();
  const data = match[2];
  if (!mimeType || !data) return null;
  return { mimeType, data };
}

function rawBase64Candidate(input: string): boolean {
  return input.length >= 32 && input.length % 4 === 0 && RAW_BASE64_RE.test(input);
}

export function resolveImageSource(input: string, cwd: string, maxImageBytes: number): ImageSourceResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "image must be a file path, a data: URL, or a base64 string" };
  }

  if (trimmed.startsWith("data:")) {
    const parsed = parseDataUrl(trimmed);
    if (!parsed || !parsed.mimeType) {
      return { ok: false, error: "malformed data: URL; expected data:<mime>;base64,<data>" };
    }
    const size = Math.ceil((parsed.data.length * 3) / 4);
    if (size > maxImageBytes) {
      return { ok: false, error: `image is ~${size} bytes; max is ${maxImageBytes} bytes` };
    }
    return { ok: true, source: parsed };
  }

  const filePath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return { ok: false, error: `not a regular file: ${filePath}` };
    }
    if (st.size > maxImageBytes) {
      return { ok: false, error: `file is ${st.size} bytes; max is ${maxImageBytes} bytes` };
    }
    const bytes = readFileSync(filePath);
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? sniffImageMime(bytes.toString("base64"));
    if (!mime) {
      return { ok: false, error: `unrecognized image type: ${filePath} (no known extension, no known signature)` };
    }
    return { ok: true, source: { data: bytes.toString("base64"), mimeType: mime } };
  } catch {
    // No such file (or unreadable). Fall through to raw-base64 interpretation below.
  }

  if (rawBase64Candidate(trimmed)) {
    const size = Math.ceil((trimmed.length * 3) / 4);
    if (size > maxImageBytes) {
      return { ok: false, error: `image is ~${size} bytes; max is ${maxImageBytes} bytes` };
    }
    const mime = sniffImageMime(trimmed);
    if (!mime) {
      return { ok: false, error: "base64 payload has no recognized image signature (png/jpeg/webp/gif/bmp)" };
    }
    return { ok: true, source: { data: trimmed, mimeType: mime } };
  }

  return { ok: false, error: `no such image file: ${filePath}` };
}

export function sha256Hex(base64: string): string {
  return createHash("sha256").update(base64).digest("hex");
}

export interface RelayCache {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  clear(): void;
  setMax(max: number): void;
  readonly size: number;
}

export function createRelayCache(max: number): RelayCache {
  let limit = Math.max(1, max);
  const map = new Map<string, string>();
  const evictOldest = () => {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  };
  return {
    get(key) {
      const hit = map.get(key);
      if (hit === undefined) return undefined;
      map.delete(key);
      map.set(key, hit);
      return hit;
    },
    set(key, value) {
      while (map.size >= limit) evictOldest();
      map.set(key, value);
    },
    clear() {
      map.clear();
    },
    setMax(m) {
      limit = Math.max(1, m);
      while (map.size > limit) evictOldest();
    },
    get size() {
      return map.size;
    },
  };
}

export function buildRelayContext(systemPrompt: string, image: ImageSource, prompt: string): {
  systemPrompt: string;
  messages: UserMessage[];
} {
  const message: UserMessage = {
    role: "user",
    content: [
      { type: "image", data: image.data, mimeType: image.mimeType },
      { type: "text", text: prompt },
    ],
    timestamp: Date.now(),
  };
  return { systemPrompt, messages: [message] };
}

export function formatRelayResult(modelRef: string, description: string, cached: boolean): string {
  const origin = cached ? "cached" : "fresh";
  return `[opl-relay vision via ${modelRef} (${origin})]\n${description}`;
}
