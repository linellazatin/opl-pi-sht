import assert from "node:assert/strict";
import { test } from "bun:test";
import { formatTokens, withIcon } from "../extensions/opl-footer/segments/helpers.ts";
import { formatMs, sessionStatsSegment } from "../extensions/opl-footer/segments/session-stats.ts";
import { renderSegment } from "../extensions/opl-footer/segments/index.ts";
import * as statusSegmentModule from "../extensions/opl-footer/segments/status.ts";
import * as contextSegmentModule from "../extensions/opl-footer/segments/context.ts";
import { modeSwitcherSegment } from "../extensions/opl-footer/segments/mode-switcher.ts";
import { fetchCodexUsage, parseCodexUsage, refreshCodexUsageSnapshot } from "../extensions/opl-footer/codex-usage.ts";
import * as openRouterUsage from "../extensions/opl-footer/openrouter-usage.ts";
import { nextTabIndex, restoreSelectedItem } from "../extensions/opl-footer/configure-navigation.ts";
import { applyColor, resolveColorToRgb } from "../extensions/opl-footer/theme.ts";
import { CONFIGURABLE_SEGMENTS, getLayoutSegments, hasSegmentSeparator, moveLayoutSegment, setLayoutSegment, setSegmentSeparator } from "../extensions/opl-footer/config.ts";
import { deriveBranchFacts } from "../extensions/opl-footer/index.ts";

test("malformed colors render uncolored with no escape sequence at all", () => {
  const theme = { fg: (color) => { throw new Error(`unknown theme color: ${color}`); } };
  // A bad hex used to emit an empty color plus a stray reset; a bad token used to throw.
  for (const bad of ["#nope", "#12345", "#", "notatoken"]) {
    assert.equal(applyColor(theme, bad, "text"), "text", `no escape for ${bad}`);
    assert.ok(!applyColor(theme, bad, "text").includes("\x1b"), `silent for ${bad}`);
    assert.equal(resolveColorToRgb(theme, bad), null, `no rgb for ${bad}`);
  }
  // The #abc shorthand expands to the same RGB as #aabbcc.
  assert.deepEqual(resolveColorToRgb(theme, "#abc"), { r: 0xaa, g: 0xbb, b: 0xcc });
  assert.equal(applyColor(theme, "#abc", "x"), "\x1b[38;2;170;187;204mx\x1b[0m");
});

test("session_stats renders prompts, api calls, and tool calls", () => {
  const ctx = { theme: { fg: (_c, s) => s }, sessionStats: { prompts: 2, apiCalls: 31, toolCalls: 48, llmMs: 0, toolMs: 0, ttftSamples: [], lastTurnaroundMs: 0 } };
  const seg = sessionStatsSegment.render(ctx);
  assert.equal(seg.visible, true);
  assert.match(seg.content, /2 prompts.*31 api calls.*48 tool calls/s);
  assert.equal(sessionStatsSegment.render({ ...ctx, sessionStats: { ...ctx.sessionStats, prompts: 0 } }).visible, false);
});

test("renders each agent status with its theme color", () => {
  const ctx = { theme: { fg: (color, text) => `[${color}]${text}` } };
  assert.deepEqual(renderSegment("status", { ...ctx, agentStatus: "working" }), { content: "[accent]Working", visible: true });
  assert.deepEqual(renderSegment("status", { ...ctx, agentStatus: "waiting" }), { content: "[warning]Waiting", visible: true });
  assert.deepEqual(renderSegment("status", { ...ctx, agentStatus: "ready" }), { content: "[success]Ready", visible: true });
});

test("codex_usage renders remaining windows and marks a retained snapshot stale", () => {
  const ctx = {
    theme: { fg: (_color, text) => text },
    codexUsage: {
      fiveHour: { usedPercent: 24, windowSeconds: 18_000, resetAt: 1_700_008_280 },
      weekly: { usedPercent: 63.5, windowSeconds: 604_800, resetAt: 1_700_285_200 },
      fetchedAt: 1_700_000_000_000,
      stale: false,
    },
    now: 1_700_000_000_000,
  };

  assert.deepEqual(renderSegment("codex_usage", ctx), {
    content: "5h 76% ↻2h18m · W 36.5% ↻3d7h",
    visible: true,
  });
  assert.equal(
    renderSegment("codex_usage", { ...ctx, codexUsage: { ...ctx.codexUsage, stale: true } }).content,
    "5h 76% ↻2h18m · W 36.5% ↻3d7h (stale)",
  );
  assert.equal(renderSegment("codex_usage", { ...ctx, codexUsage: null }).visible, false);
});

test("openrouter_usage renders configured key-limit usage", () => {
  const ctx = {
    theme: { fg: (_color, text) => text },
    openRouterUsage: { used: 3.45, limit: 25, fetchedAt: 1_700_000_000_000, stale: false },
  };

  assert.deepEqual(renderSegment("openrouter_usage", ctx), {
    content: "$3.4500 / $25.0000 (13.8%)",
    visible: true,
  });
});

test("fetches OpenRouter key usage with the active Pi credential", async () => {
  assert.equal(typeof openRouterUsage.fetchOpenRouterUsage, "function");
  let request;
  const ctx = {
    model: { provider: "openrouter" },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-or-test" }),
    },
  };
  const fetchFn = async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({
      data: { limit: 25, limit_remaining: 21.55 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const snapshot = await openRouterUsage.fetchOpenRouterUsage(ctx, fetchFn, 1_700_000_000_000);

  assert.equal(request.url, "https://openrouter.ai/api/v1/key");
  assert.equal(request.init.headers.Authorization, "Bearer sk-or-test");
  assert.deepEqual(snapshot, { used: 3.45, limit: 25, fetchedAt: 1_700_000_000_000, stale: false });
});

test("retains the last OpenRouter usage snapshot as stale after a refresh failure", async () => {
  assert.equal(typeof openRouterUsage.refreshOpenRouterUsageSnapshot, "function");
  const previous = { used: 3.45, limit: 25, fetchedAt: 1_700_000_000_000, stale: false };

  assert.deepEqual(
    await openRouterUsage.refreshOpenRouterUsageSnapshot(previous, async () => { throw new Error("offline"); }),
    { ...previous, stale: true },
  );
  assert.equal(
    await openRouterUsage.refreshOpenRouterUsageSnapshot(null, async () => { throw new Error("offline"); }),
    null,
  );
});

test("parses OpenRouter usage from the authoritative remaining key limit", () => {
  assert.equal(typeof openRouterUsage.parseOpenRouterUsage, "function");
  assert.deepEqual(openRouterUsage.parseOpenRouterUsage({
    data: { usage: 1, byok_usage: 4, limit: 25, limit_remaining: 21.55 },
  }, 1_700_000_000_000), {
    used: 3.45,
    limit: 25,
    fetchedAt: 1_700_000_000_000,
    stale: false,
  });
  assert.equal(openRouterUsage.parseOpenRouterUsage({ data: { limit: null } }), null);
});

test("parses Codex windows by duration instead of response position", () => {
  const snapshot = parseCodexUsage({
    rate_limit: {
      primary_window: { used_percent: 61, limit_window_seconds: 604_800, reset_at: 1_700_604_800 },
      secondary_window: { used_percent: 12.5, limit_window_seconds: 18_000, reset_at: 1_700_018_000 },
    },
  }, 1_700_000_000_000);

  assert.deepEqual(snapshot, {
    fiveHour: { usedPercent: 12.5, windowSeconds: 18_000, resetAt: 1_700_018_000 },
    weekly: { usedPercent: 61, windowSeconds: 604_800, resetAt: 1_700_604_800 },
    fetchedAt: 1_700_000_000_000,
    stale: false,
  });
  assert.equal(parseCodexUsage({ rate_limit: {} }, 1_700_000_000_000), null);
});

test("fetches Codex subscription usage with Pi OAuth and account headers", async () => {
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" },
  })).toString("base64url");
  const token = `header.${payload}.signature`;
  let request;
  const ctx = {
    model: { provider: "openai-codex" },
    modelRegistry: {
      isUsingOAuth: () => true,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: token }),
    },
  };
  const fetchFn = async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: 1_700_018_000 },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const snapshot = await fetchCodexUsage(ctx, fetchFn, 1_700_000_000_000);

  assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(request.init.headers.Authorization, `Bearer ${token}`);
  assert.equal(request.init.headers["chatgpt-account-id"], "acct-test");
  assert.equal(snapshot.fiveHour.usedPercent, 10);
  await assert.rejects(
    () => fetchCodexUsage({ ...ctx, modelRegistry: { ...ctx.modelRegistry, isUsingOAuth: () => false } }, fetchFn),
    /OAuth subscription/,
  );
});

test("retains the last exact Codex snapshot as stale after a refresh failure", async () => {
  const previous = {
    fiveHour: { usedPercent: 24, windowSeconds: 18_000, resetAt: 1_700_018_000 },
    fetchedAt: 1_700_000_000_000,
    stale: false,
  };

  assert.deepEqual(
    await refreshCodexUsageSnapshot(previous, async () => { throw new Error("offline"); }),
    { ...previous, stale: true },
  );
  assert.equal(
    await refreshCodexUsageSnapshot(null, async () => { throw new Error("offline"); }),
    null,
  );
});

test("context_pct renders an explicit unknown state when usage is unavailable", () => {
  const ctx = { theme: { fg: (_c, s) => s }, colors: {}, options: {}, contextPercent: null, contextWindow: 128000 };
  const seg = renderSegment("context_pct", ctx);
  assert.equal(seg.visible, true);
  assert.equal(seg.content, "(--%)");
});

test("context_pct renders a percentage when usage is known", () => {
  const ctx = { theme: { fg: (_c, s) => s }, colors: {}, options: {}, contextPercent: 42.5, contextWindow: 128000 };
  const seg = renderSegment("context_pct", ctx);
  assert.equal(seg.visible, true);
  assert.match(seg.content, /\(42\.50%\)/, "shows the percentage and tokens");
});

test("context_pct marks estimated usage as approximate", () => {
  const ctx = { theme: { fg: (_c, s) => s }, colors: {}, options: {}, contextPercent: 42.5, contextWindow: 128000, contextEstimated: true };
  const seg = renderSegment("context_pct", ctx);
  assert.equal(seg.visible, true);
  assert.match(seg.content, /≈42\.50%/, "labels the percentage as an estimate");
});

test("estimates post-compaction usage from projected messages", () => {
  const messages = [
    { role: "system", content: "a".repeat(40) },
    { role: "user", content: "b".repeat(40) },
  ];
  assert.deepEqual(contextSegmentModule.estimateContextUsage(messages, 100), { tokens: 20, percent: 20 });
});

test("derives footer status from agent and parallel Pi tool lifecycles", () => {
  const tracker = statusSegmentModule.createAgentStatusTracker();
  assert.equal(tracker.status(), "ready");
  tracker.agentStarted();
  assert.equal(tracker.status(), "working");
  tracker.toolStarted("one");
  tracker.toolStarted("two");
  assert.equal(tracker.status(), "waiting");
  tracker.toolEnded("one");
  assert.equal(tracker.status(), "waiting");
  tracker.toolEnded("two");
  assert.equal(tracker.status(), "working");
  tracker.agentSettled();
  assert.equal(tracker.status(), "ready");
  tracker.toolEnded("late");
  assert.equal(tracker.status(), "ready", "a late tool-end event cannot regress the settled state");
});

test("formats footer token and duration values at display boundaries", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(999), "999", "under 1k is raw");
  assert.equal(formatTokens(1000), "1.00k", "1k boundary");
  assert.equal(formatTokens(1536), "1.54k");
  assert.equal(formatTokens(12500), "12.50k", "mid-range stays k after collapsing duplicate branches");
  assert.equal(formatTokens(999999), "1000.00k", "just under 1M still k");
  assert.equal(formatTokens(1000000), "1.00M", "1M boundary");
  assert.equal(formatTokens(2500000), "2.50M");
  assert.equal(formatMs(0), "0.0s");
  assert.equal(formatMs(1500), "1.5s");
  assert.equal(formatMs(59_999), "60.0s", "just under a minute stays seconds");
  assert.equal(formatMs(60_000), "1m 0s", "minute boundary switches format");
  assert.equal(formatMs(90_000), "1m 30s");
  assert.equal(formatMs(3_661_000), "61m 1s");
});

test("updates one footer layout while preserving retained config entries", () => {
  const config = {
    row1LeftSegments: ["model", "text:keep", "path", "mystery"],
    colors: { model: "#c07898" },
  };

  const hidden = setLayoutSegment(config, "row1LeftSegments", "path", false);
  assert.deepEqual(hidden.row1LeftSegments, ["model", "text:keep", "mystery"]);
  assert.deepEqual(hidden.colors, { model: "#c07898" });

  const shown = setLayoutSegment(hidden, "row1LeftSegments", "pi", true);
  assert.deepEqual(shown.row1LeftSegments, ["pi", "model", "text:keep", "mystery"]);
  assert.equal(shown.row1LeftSegments.includes("path"), false);
});

test("uses default layouts and keeps shown segments unique", () => {
  assert.deepEqual(getLayoutSegments({}, "row2RightSegments"), ["token_total", "separator", "cost"]);
  assert.ok(CONFIGURABLE_SEGMENTS.includes("codex_usage"), "makes the optional segment available to /configurator");
  assert.ok(CONFIGURABLE_SEGMENTS.includes("openrouter_usage"), "makes the OpenRouter segment available to /configurator");
  const once = setLayoutSegment({ row2RightSegments: [] }, "row2RightSegments", "cost", true);
  const twice = setLayoutSegment(once, "row2RightSegments", "cost", true);
  assert.equal(twice.row2RightSegments.filter((segment) => segment === "cost").length, 1);
});

test("pairs a separator with its preceding visible segment", () => {
  const config = { row1LeftSegments: ["pi", "separator", "model", "separator", "path", "git"] };
  assert.deepEqual(
    setLayoutSegment(config, "row1LeftSegments", "model", false).row1LeftSegments,
    ["pi", "separator", "path", "git"],
  );
  assert.deepEqual(
    setSegmentSeparator(config, "row1LeftSegments", "pi", false).row1LeftSegments,
    ["pi", "model", "separator", "path", "git"],
  );
  assert.deepEqual(
    setSegmentSeparator(config, "row1LeftSegments", "pi", true).row1LeftSegments,
    config.row1LeftSegments,
  );
});

test("normalizes malformed footer layout values", () => {
  const malformed = { row1LeftSegments: "model" };
  assert.deepEqual(getLayoutSegments(malformed, "row1LeftSegments"), ["pi", "separator", "model", "separator", "path", "git"]);
  assert.deepEqual(
    setLayoutSegment(malformed, "row1LeftSegments", "path", false).row1LeftSegments,
    ["pi", "separator", "model", "separator", "git"],
  );
  assert.deepEqual(
    getLayoutSegments({ row1LeftSegments: [1, "model"] }, "row1LeftSegments"),
    ["pi", "separator", "model", "separator", "path", "git"],
  );
});

test("does not attribute a leading separator to an absent segment", () => {
  const config = { row1LeftSegments: ["separator", "model"] };
  assert.equal(hasSegmentSeparator(config, "row1LeftSegments", "path"), false);
  assert.deepEqual(
    setSegmentSeparator(config, "row1LeftSegments", "path", false).row1LeftSegments,
    config.row1LeftSegments,
  );
});

test("moves a segment with its trailing separator", () => {
  const config = { row1LeftSegments: ["pi", "separator", "model", "separator", "path"] };
  assert.deepEqual(
    moveLayoutSegment(config, "row1LeftSegments", "model", "up").row1LeftSegments,
    ["model", "separator", "pi", "separator", "path"],
  );
  assert.deepEqual(
    moveLayoutSegment(config, "row1LeftSegments", "model", "down").row1LeftSegments,
    ["pi", "separator", "path", "model", "separator"],
  );
  assert.deepEqual(
    moveLayoutSegment({ row1LeftSegments: ["pi", "text:fixed", "model"] }, "row1LeftSegments", "model", "up").row1LeftSegments,
    ["pi", "text:fixed", "model"],
  );
});

test("wraps footer configuration tabs in both directions", () => {
  assert.equal(nextTabIndex(0, "left", 6), 5);
  assert.equal(nextTabIndex(5, "right", 6), 0);
  assert.equal(nextTabIndex(2, "right", 6), 3);
});

test("restores the active configurator selection after updates", () => {
  let selected = "";
  restoreSelectedItem([{ selectItem: (id) => { selected = id; } }], 0, "row1LeftSegments:model:segment");
  assert.equal(selected, "row1LeftSegments:model:segment");
});

test("renders footer helpers and mode color precedence", () => {
  assert.equal(withIcon("*", "text"), "* text");
  assert.equal(withIcon("", "text"), "text", "empty icon omits the space");
  assert.equal(contextSegmentModule.lerp(0, 100, 0), 0, "t=0 returns start");
  assert.equal(contextSegmentModule.lerp(0, 100, 1), 100, "t=1 returns end");
  assert.equal(contextSegmentModule.lerp(0, 100, 0.5), 50, "midpoint");
  assert.equal(contextSegmentModule.lerp(0, 10, 0.25), 3, "rounds (2.5 -> 3)");
  assert.equal(contextSegmentModule.lerp(0xf2, 0xd6, 1), 0xd6, "color channel interpolation");

  const theme = { fg: (color, text) => `[${color}]${text}` };
  const segmentCtx = { theme, config: { colors: {} } };
  globalThis.__agentMode = { mode: "research", appearance: { modeColor: "warning" } };
  assert.equal(modeSwitcherSegment.render(segmentCtx).content, "[dim]Mode: [warning]Research", "custom modeColor wins");
  globalThis.__agentMode = { mode: "research" };
  assert.equal(modeSwitcherSegment.render(segmentCtx).content, "[dim]Mode: [muted]Research", "falls back to hardcoded muted");
  delete globalThis.__agentMode;
});

test("git probes back off outside a repository and recover on invalidation", async () => {
  const { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "opl-norepo-"));
  const log = join(dir, "calls.log");
  // Stand-in git that always fails like a non-repository does, and records what it was asked.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$OPL_GIT_LOG\"\nexit 128\n");
  chmodSync(join(bin, "git"), 0o755);

  const prevCwd = process.cwd();
  const prevPath = process.env.PATH;
  const prevLog = process.env.OPL_GIT_LOG;
  process.chdir(dir);
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.OPL_GIT_LOG = log;
  const calls = () => (readFileSync(log, "utf8").match(/\n/g) || []).length;

  const settle = () => new Promise((r) => setTimeout(r, 300));
  let git;

  try {
    git = await import("../extensions/opl-footer/git-status.ts");
    let fakeNow = 0;
    git.setClock(() => fakeNow);

    // First probe from a non-repository armed the 30s back-off.
    git.getGitStatus(null);
    await settle();
    await settle();
    const burst = calls();
    assert.ok(burst >= 1, "expected at least one git call");

    // Within the back-off window, no amount of rendering re-probes.
    for (let i = 0; i < 6; i++) {
      fakeNow += 3_000;
      git.getGitStatus(null);
    }
    assert.equal(calls(), burst, "back-off suppresses probes within its window");

    // Past the window the back-off expires and probing resumes.
    fakeNow += 29_000;
    git.getGitStatus(null);
    await settle();
    assert.ok(calls() > burst, "an expired back-off re-probes");

    // Invalidation clears the back-off so a just-created repo is re-discovered.
    const afterExpiry = calls();
    git.invalidateGitStatus();
    fakeNow += 1;
    git.getGitStatus(null);
    await settle();
    assert.ok(calls() > afterExpiry, "invalidation clears the back-off");
  } finally {
    git?.setClock();
    process.chdir(prevCwd);
    process.env.PATH = prevPath;
    if (prevLog === undefined) delete process.env.OPL_GIT_LOG;
    else process.env.OPL_GIT_LOG = prevLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Pi >=1.5.1 defaults `cacheWarming` to "idle" and bills each refresh by appending a
// `type: "usage"` session entry (core/cache-warmer.js -> sessionManager.appendUsage).
// Pi's own totals count those entries, so the footer must too, or its `$` and token cells
// disagree with the `Cache warmed: $X` line in the chat above it.
test("idle cache-warm usage entries are part of the session cost and tokens", () => {
  const assistant = {
    type: "message",
    message: {
      role: "assistant", stopReason: "endTurn",
      usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0, cost: { total: 0.01 } },
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
    },
  };
  const warm = {
    type: "usage", kind: "cache_warm", provider: "anthropic", model: "claude-opus-5",
    usage: { input: 40, output: 0, cacheRead: 0, cacheWrite: 62000, cost: { total: 0.25 } },
  };
  const facts = deriveBranchFacts([assistant, warm], "k", { contextWindow: 200000, needsEstimate: false, projectedMessages: undefined });

  assert.equal(facts.usageStats.cost, 0.26, "the warm refresh is money the session spent");
  assert.equal(facts.usageStats.input, 1040);
  assert.equal(facts.usageStats.cacheWrite, 62000);
  assert.equal(facts.branchApiCalls, 2, "a warm request is a provider call");
  assert.equal(facts.branchToolCalls, 1, "the warm entry carries no tool calls");
  assert.equal(facts.branchPrompts, 0, "a usage entry is not a prompt");
});

test("billed compactions and branch summaries count toward current-branch usage", () => {
  const branch = [
    { type: "compaction", usage: { input: 90, output: 10, cacheRead: 20, cacheWrite: 5, cost: { total: 0.08 } } },
    { type: "branch_summary", usage: { input: 40, output: 4, cacheRead: 2, cost: { total: 0.02 } } },
    { type: "compaction" },
    { type: "branch_summary", usage: null },
  ];
  const facts = deriveBranchFacts(branch, "k", { contextWindow: 200000, needsEstimate: false, projectedMessages: undefined });
  assert.deepEqual(facts.usageStats, { input: 130, output: 14, cacheRead: 22, cacheWrite: 5, cost: 0.1 });
  assert.equal(facts.branchApiCalls, 0);
  assert.equal(facts.branchCompactions, 2);
});

test("tool results add billed usage without changing the API-call count", () => {
  const assistant = {
    type: "message",
    message: {
      role: "assistant", stopReason: "toolUse",
      usage: { input: 100, output: 10, cacheRead: 7, cacheWrite: 1, cost: { total: 0.02 } },
      content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: {} }],
    },
  };
  const warm = {
    type: "usage", kind: "cache_warm",
    usage: { input: 40, output: 2, cacheRead: 20, cacheWrite: 0, cost: { total: 0.01 } },
  };
  const tool = {
    type: "message",
    message: {
      role: "toolResult", toolName: "codemode", isError: true,
      usage: { input: 4, output: 30, imageOutput: 24, reasoning: 6, cacheRead: 0, cacheWrite: 0, cost: { total: 0.08 } },
    },
  };
  const plainTool = { type: "message", message: { role: "toolResult", toolName: "read" } };
  const facts = deriveBranchFacts([assistant, warm, tool, plainTool], "k", { contextWindow: 200000, needsEstimate: false, projectedMessages: undefined });

  assert.deepEqual(facts.usageStats, { input: 144, output: 42, cacheRead: 27, cacheWrite: 1, cost: 0.11 });
  assert.equal(facts.branchApiCalls, 2, "one tool result can aggregate several model requests");
  assert.equal(facts.branchToolCalls, 1, "tool calls are counted at the assistant message, not again at the result");
});

test("usage entries with missing or partial fields read as zero", () => {
  for (const broken of [{ type: "usage" }, { type: "usage", usage: {} }, { type: "usage", usage: { cost: {} } }]) {
    const facts = deriveBranchFacts([broken], "k", { contextWindow: 200000, needsEstimate: false, projectedMessages: undefined });
    assert.deepEqual(facts.usageStats, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, JSON.stringify(broken));
    assert.equal(facts.branchApiCalls, 1);
  }
});

test("errored and aborted assistant replies stay uncounted while usage entries count", () => {
  const failed = { type: "message", message: { role: "assistant", stopReason: "error", usage: { input: 999, cost: { total: 9 } } } };
  const aborted = { type: "message", message: { role: "assistant", stopReason: "aborted", usage: { input: 999, cost: { total: 9 } } } };
  const warm = { type: "usage", kind: "cache_warm", usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 20, cost: { total: 0.5 } } };
  const facts = deriveBranchFacts([failed, aborted, warm], "k", { contextWindow: 200000, needsEstimate: false, projectedMessages: undefined });

  assert.equal(facts.usageStats.cost, 0.5);
  assert.equal(facts.usageStats.input, 10);
  assert.equal(facts.branchApiCalls, 1);
});
