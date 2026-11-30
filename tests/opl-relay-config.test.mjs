// Config tests for opl-relay: defaults, per-field overrides, invalid-shape fallback, and the
// agent-dir config path. Run: bun test tests/opl-relay-config.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { DEFAULT_ATTACH_PROMPT, DEFAULT_CONFIG, DEFAULT_READ_PROMPT, configPath, loadRelayConfig } from "../extensions/opl-relay/config.ts";

function withAgentDir(fn) {
  const prev = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "opl-relay-config-"));
  mkdirSync(join(dir, "configs"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("no config file: full defaults", () => {
  withAgentDir((dir) => {
    assert.ok(!existsSync(join(dir, "configs", "opl-relay.json")));
    assert.deepEqual(loadRelayConfig(), DEFAULT_CONFIG);
    assert.equal(configPath(), join(dir, "configs", "opl-relay.json"));
  });
});

test("valid partial config merges over defaults", () => {
  withAgentDir((dir) => {
    writeFileSync(
      join(dir, "configs", "opl-relay.json"),
      JSON.stringify({ enabled: false, routes: { vision: { provider: "openai", model: "gpt-4o", autoRead: false, timeoutMs: 60000 } } }),
    );
    const cfg = loadRelayConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.routes.vision.provider, "openai");
    assert.equal(cfg.routes.vision.model, "gpt-4o");
    assert.equal(cfg.routes.vision.autoRead, false);
    assert.equal(cfg.routes.vision.timeoutMs, 60000);
    // Untouched fields keep defaults.
    assert.equal(cfg.routes.vision.enabled, true);
    assert.equal(cfg.routes.vision.autoAttach, true);
    assert.equal(cfg.routes.vision.autoTimeoutMs, 30000);
    assert.equal(cfg.routes.vision.maxImageBytes, 15 * 1024 * 1024);
    assert.equal(cfg.routes.vision.reasoning, "minimal");
    assert.equal(cfg.routes.vision.readPrompt, DEFAULT_READ_PROMPT);
    assert.equal(cfg.routes.vision.attachPrompt, DEFAULT_ATTACH_PROMPT);
    assert.equal(cfg.routes.vision.cacheEntries, 64);
  });
});

test("malformed JSON and non-object shapes fall back to defaults", () => {
  withAgentDir((dir) => {
    const file = join(dir, "configs", "opl-relay.json");
    writeFileSync(file, "{ not json");
    assert.deepEqual(loadRelayConfig(), DEFAULT_CONFIG);
    writeFileSync(file, JSON.stringify([1, 2]));
    assert.deepEqual(loadRelayConfig(), DEFAULT_CONFIG);
    writeFileSync(file, JSON.stringify({ enabled: "yes", routes: "nope" }));
    assert.deepEqual(loadRelayConfig(), DEFAULT_CONFIG);
  });
});

test("invalid vision fields fall back to defaults individually", () => {
  withAgentDir((dir) => {
    writeFileSync(
      join(dir, "configs", "opl-relay.json"),
      JSON.stringify({
        routes: {
          vision: {
            timeoutMs: -5,
            autoTimeoutMs: 1.5,
            maxImageBytes: "a lot",
            reasoning: "banana",
            enabled: "yes",
            readPrompt: "   ",
            attachPrompt: "",
            cacheEntries: 0,
            provider: "  openai  ",
          },
        },
      }),
    );
    const v = loadRelayConfig().routes.vision;
    assert.equal(v.timeoutMs, DEFAULT_CONFIG.routes.vision.timeoutMs);
    assert.equal(v.autoTimeoutMs, DEFAULT_CONFIG.routes.vision.autoTimeoutMs);
    assert.equal(v.maxImageBytes, DEFAULT_CONFIG.routes.vision.maxImageBytes);
    assert.equal(v.reasoning, "minimal");
    assert.equal(v.enabled, true);
    assert.equal(v.readPrompt, DEFAULT_READ_PROMPT);
    assert.equal(v.attachPrompt, DEFAULT_ATTACH_PROMPT);
    assert.equal(v.cacheEntries, DEFAULT_CONFIG.routes.vision.cacheEntries);
    // Provider/model strings are trimmed, not defaulted (empty stays unconfigured).
    assert.equal(v.provider, "openai");
  });
});

test("empty provider/model stay unconfigured (not defaulted)", () => {
  withAgentDir((dir) => {
    writeFileSync(join(dir, "configs", "opl-relay.json"), JSON.stringify({ routes: { vision: { provider: "", model: "   " } } }));
    const v = loadRelayConfig().routes.vision;
    assert.equal(v.provider, "");
    assert.equal(v.model, "");
  });
});
