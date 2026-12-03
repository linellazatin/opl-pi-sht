// Behavior tests for opl-relay: mount the real extension against a fake Pi host and drive the
// opl_relay tool, the tool_result auto-read handler, the input auto-attach handler, and the
// model-select visibility sync with fixture modelRegistry.streamSimple streams.
// Run: bun test tests/opl-relay-behavior.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, beforeEach, afterEach } from "bun:test";
import relayExtension from "../extensions/opl-relay/index.ts";

const PNG_B64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(48, 7)]).toString("base64");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let prevEnv, agentDir, cwdDir, session;

beforeEach(() => {
  prevEnv = process.env.PI_CODING_AGENT_DIR;
  agentDir = mkdtempSync(join(tmpdir(), "opl-relay-behavior-"));
  cwdDir = mkdtempSync(join(agentDir, "cwd"));
  mkdirSync(join(agentDir, "configs"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  session?.shutdown();
  session = null;
  if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevEnv;
  rmSync(agentDir, { recursive: true, force: true });
});

function writeConfig(obj) {
  const file = join(agentDir, "configs", "opl-relay.json");
  if (obj === undefined) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  writeFileSync(file, JSON.stringify(obj));
}

function visionConfig(extra = {}) {
  return {
    enabled: true,
    routes: { vision: { provider: "openai", model: "gpt-4o", autoTimeoutMs: 2000, cacheEntries: 8, ...extra } },
  };
}

const textOnlyModel = { provider: "local", id: "text-only", input: ["text"] };
const multiModel = { provider: "local", id: "multi", input: ["text", "image"] };

function mount({ model = textOnlyModel, stream, input = ["text", "image"], authOk = true, recordUsage = false } = {}) {
  const calls = { count: 0 };
  const notes = [];
  const appended = [];
  const registry = {
    find: (p, m) => ({ provider: p, id: m, input }),
    streamSimple: (m, context, options) => {
      calls.count++;
      if (stream) return stream(m, context, options, calls);
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "DESC" }], ...(recordUsage ? { usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } } } : {}) }) };
    },
    hasConfiguredAuth: () => authOk,
  };
  const active = ["read", "bash", "edit"];
  const handlers = new Map();
  const tools = new Map();
  const pi = {
    on: (name, h) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(h);
    },
    registerTool: (def) => tools.set(def.name, def),
    getActiveTools: () => [...active],
    setActiveTools: (list) => {
      active.length = 0;
      active.push(...list);
    },
    ...(recordUsage ? { appendUsage: (r) => appended.push(r) } : {}),
  };
  const ctx = {
    model,
    modelRegistry: registry,
    cwd: cwdDir,
    ui: { notify: (message, level) => notes.push(level ? `${level}:${message}` : message) },
  };
  relayExtension(pi);
  const shutdown = () => {
    const hs = handlers.get("session_shutdown") ?? [];
    for (const h of hs) h({}, ctx);
  };
  session = { shutdown };
  return {
    calls,
    notes,
    active,
    tools,
    ctx,
    appended,
    shutdown,
    fire: async (name, event, useCtx = ctx) => {
      const hs = handlers.get(name) ?? [];
      if (hs.length === 0) throw new Error(`no ${name} handler registered`);
      const results = await Promise.all(hs.map((h) => h(event, useCtx)));
      return results.length === 1 ? results[0] : results;
    },
  };
}

test("session_start exposes opl_relay for text-only models and hides it for multimodal", async () => {
  writeConfig(visionConfig());
  const s = mount({});
  await s.fire("session_start", { reason: "new" }, s.ctx);
  assert.ok(s.active.includes("opl_relay"), "text-only model must get the relay tool");
  await s.fire("model_select", {}, { ...s.ctx, model: multiModel });
  assert.ok(!s.active.includes("opl_relay"), "switching to a multimodal model hides the tool");
  await s.fire("model_select", {}, s.ctx);
  assert.ok(s.active.includes("opl_relay"), "switching back re-exposes the tool");
});

test("session_start keeps the tool hidden when disabled or the model sees", async () => {
  writeConfig({ enabled: false });
  let s = mount({});
  await s.fire("session_start", {}, s.ctx);
  assert.ok(!s.active.includes("opl_relay"), "disabled extension must not expose the tool");
  writeConfig(visionConfig());
  s = mount({ model: multiModel });
  await s.fire("session_start", {}, s.ctx);
  assert.ok(!s.active.includes("opl_relay"), "multimodal model must not get the tool");
});

test("opl_relay delegates the image, then serves repeats from cache", async () => {
  writeConfig(visionConfig());
  const file = join(cwdDir, "shot.png");
  writeFileSync(file, Buffer.from(PNG_B64, "base64"));
  const s = mount({});
  const tool = s.tools.get("opl_relay");
  const first = await tool.execute("1", { route: "vision", image: "shot.png", prompt: "Describe" }, undefined, undefined, s.ctx);
  assert.equal(first.isError, undefined);
  assert.match(first.content[0].text, /opl-relay vision via openai\/gpt-4o \(fresh\)/);
  assert.match(first.content[0].text, /DESC/);
  assert.equal(first.details.cached, false);
  assert.equal(s.calls.count, 1);
  const second = await tool.execute("2", { route: "vision", image: "shot.png", prompt: "Describe" }, undefined, undefined, s.ctx);
  assert.equal(second.details.cached, true);
  assert.match(second.content[0].text, /cached/);
  assert.equal(s.calls.count, 1, "second call must come from the in-session cache");
  s.shutdown();
  const third = await tool.execute("3", { route: "vision", image: "shot.png", prompt: "Describe" }, undefined, undefined, s.ctx);
  assert.equal(s.calls.count, 2, "session_shutdown clears the cache");
  assert.equal(third.details.cached, false);
});

test("opl_relay records out-of-band usage via appendUsage when the host provides it", async () => {
  writeConfig(visionConfig());
  const file = join(cwdDir, "shot.png");
  writeFileSync(file, Buffer.from(PNG_B64, "base64"));
  const s = mount({ recordUsage: true });
  const first = await s.tools.get("opl_relay").execute("1", { route: "vision", image: "shot.png", prompt: "Describe" }, undefined, undefined, s.ctx);
  assert.equal(first.details.cached, false);
  assert.equal(s.appended.length, 1, "a fresh relay call must record its usage");
  assert.equal(s.appended[0].kind, "relay");
  assert.equal(s.appended[0].provider, "openai");
  assert.equal(s.appended[0].model, "gpt-4o");
  assert.equal(s.appended[0].usage.input, 10);
  await s.tools.get("opl_relay").execute("2", { route: "vision", image: "shot.png", prompt: "Describe" }, undefined, undefined, s.ctx);
  assert.equal(s.appended.length, 1, "a cache hit must not re-record usage");
});

test("opl_relay errors clearly: unconfigured, unknown model, non-vision model, missing file, oversize, failed stream", async () => {
  const file = join(cwdDir, "shot.png");
  writeFileSync(file, Buffer.from(PNG_B64, "base64"));

  writeConfig({});
  let s = mount({});
  let res = await s.tools.get("opl_relay").execute("1", { route: "vision", image: file, prompt: "x" }, undefined, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /not configured/);

  writeConfig(visionConfig());
  s = mount({ input: ["text"] });
  res = await s.tools.get("opl_relay").execute("2", { route: "vision", image: file, prompt: "x" }, undefined, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /does not support image input/);

  s = mount({ stream: () => {
    throw new Error("no credentials");
  } });
  res = await s.tools.get("opl_relay").execute("3", { route: "vision", image: file, prompt: "x" }, undefined, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /failed/);

  s = mount({});
  res = await s.tools.get("opl_relay").execute("4", { route: "vision", image: "missing.png", prompt: "x" }, undefined, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /no such image file/);

  writeConfig(visionConfig({ maxImageBytes: 1024 }));
  const big = join(cwdDir, "big.png");
  writeFileSync(big, Buffer.alloc(4096, 1));
  res = await s.tools.get("opl_relay").execute("5", { route: "vision", image: big, prompt: "x" }, undefined, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /max is 1024/);
});

test("opl_relay honors a pre-aborted caller signal", async () => {
  writeConfig(visionConfig());
  const file = join(cwdDir, "shot.png");
  writeFileSync(file, Buffer.from(PNG_B64, "base64"));
  const s = mount({ stream: (m, c, options) => ({
    result: async () => {
      if (options.signal.aborted) throw new Error("aborted");
      return { stopReason: "stop", content: [{ type: "text", text: "DESC" }] };
    },
  }) });
  const controller = new AbortController();
  controller.abort();
  const res = await s.tools.get("opl_relay").execute("1", { route: "vision", image: file, prompt: "x" }, controller.signal, undefined, s.ctx);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /failed/);
});

test("auto-read replaces the image in read results for text-only models", async () => {
  writeConfig(visionConfig());
  const s = mount({});
  const note = { type: "text", text: "PNG image data (tool image)" };
  const image = { type: "image", data: PNG_B64, mimeType: "image/png" };
  const res = await s.fire("tool_result", { toolName: "read", isError: false, content: [note, image], details: {} });
  assert.ok(res, "handler must return a replacement for the text-only model");
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0].text, note.text);
  assert.match(res.content[1].text, /DESC/);
  assert.match(res.content[1].text, /opl-relay vision via openai\/gpt-4o/);
  assert.equal(typeof res.structuredContent, "string", "read's output schema union requires structuredContent replacement");
  assert.match(res.structuredContent, /DESC/);
  assert.equal(s.calls.count, 1);
});

test("auto-read passes through for multimodal models, disabled route, and failures", async () => {
  writeConfig(visionConfig());
  const image = { type: "image", data: PNG_B64, mimeType: "image/png" };
  const event = () => ({ toolName: "read", isError: false, content: [{ type: "text", text: "note" }, image], details: {} });

  let s = mount({ model: multiModel });
  assert.equal(await s.fire("tool_result", event(), s.ctx), undefined, "multimodal model: untouched");

  s = mount({ stream: () => {
    throw new Error("boom");
  } });
  assert.equal(await s.fire("tool_result", event(), s.ctx), undefined, "failed delegation: original result stands");
  assert.equal(s.notes.length, 1);
  assert.match(s.notes[0], /failed/);
  assert.equal(await s.fire("tool_result", event(), s.ctx), undefined, "second failure: no repeat notify");
  assert.equal(s.notes.length, 1);
});

test("auto-read honors autoRead:false", async () => {
  writeConfig(visionConfig({ autoRead: false }));
  const s = mount({});
  const event = { toolName: "read", isError: false, content: [{ type: "image", data: PNG_B64, mimeType: "image/png" }], details: {} };
  assert.equal(await s.fire("tool_result", event, s.ctx), undefined);
  assert.equal(s.calls.count, 0);
});

test("auto-attach transforms user input: described images dropped, text appended", async () => {
  writeConfig(visionConfig());
  const s = mount({});
  const images = [
    { type: "image", data: PNG_B64, mimeType: "image/png" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ];
  const res = await s.fire("input", { text: "look at these", images, source: "interactive" }, s.ctx);
  assert.equal(res.action, "transform");
  assert.deepEqual(res.images, []);
  assert.match(res.text, /^look at these/);
  assert.equal((res.text.match(/DESC/g) ?? []).length, 2, "both images must be described");
  assert.equal(s.calls.count, 2);
});

test("auto-attach keeps failed images for Pi's native placeholder", async () => {
  writeConfig(visionConfig());
  let count = 0;
  const s = mount({ stream: (m, c, o, calls) => {
    count = calls.count;
    if (calls.count === 2) return { result: async () => {
      throw new Error("second image failed");
    } };
    return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "DESC" }] }) };
  } });
  const images = [
    { type: "image", data: PNG_B64, mimeType: "image/png" },
    { type: "image", data: "BBBB", mimeType: "image/png" },
  ];
  const res = await s.fire("input", { text: "look", images, source: "interactive" }, s.ctx);
  assert.equal(res.action, "transform");
  assert.deepEqual(res.images, [images[1]], "the failed image must be kept");
  assert.equal((res.text.match(/DESC/g) ?? []).length, 1);
});

test("auto-attach passes through for multimodal models and unconfigured routes", async () => {
  const images = [{ type: "image", data: PNG_B64, mimeType: "image/png" }];
  let s = mount({ model: multiModel });
  assert.equal(await s.fire("input", { text: "look", images, source: "interactive" }, s.ctx), undefined);

  writeConfig({});
  s = mount({});
  assert.equal(await s.fire("input", { text: "look", images, source: "interactive" }, s.ctx), undefined);
  assert.equal(s.notes.length, 1);
  assert.match(s.notes[0], /unconfigured or disabled/);
  assert.equal(await s.fire("input", { text: "look", images, source: "interactive" }, s.ctx), undefined);
  assert.equal(s.notes.length, 1, "notify only once per session");
});

test("auto-attach enforces the autoTimeoutMs budget on the delegation stream", async () => {
  writeConfig(visionConfig({ autoTimeoutMs: 50 }));
  const s = mount({ stream: (m, c, options) => ({
    result: async () => {
      await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("aborted by timeout");
    },
  }) });
  const images = [{ type: "image", data: PNG_B64, mimeType: "image/png" }];
  const res = await s.fire("input", { text: "look", images, source: "interactive" }, s.ctx);
  assert.equal(res, undefined, "timed-out delegation keeps the original input");
  assert.equal(s.notes.length, 1);
});

test("auto-attach with no text still transforms (description-only input)", async () => {
  writeConfig(visionConfig());
  const s = mount({});
  const images = [{ type: "image", data: PNG_B64, mimeType: "image/png" }];
  const res = await s.fire("input", { text: "", images, source: "interactive" }, s.ctx);
  assert.equal(res.action, "transform");
  assert.deepEqual(res.images, [], "no images remain");
  assert.match(res.text, /DESC/);
});
