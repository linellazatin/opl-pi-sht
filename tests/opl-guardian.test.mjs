import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import {
  buildIncidentRecord,
  guardAssistantMessage,
  isMalformedToolCall,
} from "../extensions/opl-guardian/guardian.ts";
import guardian, { guardMessageEnd } from "../extensions/opl-guardian/index.ts";
import { DEFAULT_CONFIG, parseGuardianConfig } from "../extensions/opl-guardian/config.ts";
import { getProtectedPathBlock, hasPendingUserWork, matchesProtectedPath } from "../extensions/opl-guardian/policies.ts";
import {
  createMessageEndHandler,
  createSessionBeforeForkHandler,
  createSessionBeforeSwitchHandler,
  createToolCallHandler,
} from "../extensions/opl-guardian/index.ts";

function toolCall(id, name, arguments_ = {}) {
  return { type: "toolCall", id, name, arguments: arguments_ };
}

function assistantWith(content) {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openrouter",
    model: "qwen/qwen3.8-flash",
    responseId: "gen-test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 0,
  };
}

test("recognizes blank and whitespace-only tool-call identities", () => {
  assert.equal(isMalformedToolCall(toolCall("", "read")), true);
  assert.equal(isMalformedToolCall(toolCall(" ", "read")), true);
  assert.equal(isMalformedToolCall(toolCall("call", "")), true);
  assert.equal(isMalformedToolCall(toolCall("call", "  ")), true);
  assert.equal(isMalformedToolCall(toolCall("call", "read")), false);
});

test("leaves an assistant message with valid tool calls unchanged", () => {
  const message = assistantWith([toolCall("call_ok", "read")]);
  assert.equal(guardAssistantMessage(message), undefined);
});

test("removes malformed calls while preserving valid call order and tool use", () => {
  const result = guardAssistantMessage(assistantWith([
    { type: "text", text: "Checking." },
    toolCall("call_read", "read"),
    toolCall("call_bad", " ", { web_search: "query" }),
    toolCall("call_find", "find"),
  ]));

  assert.equal(result.removedToolCalls.length, 1);
  assert.deepEqual(result.message.content.map((block) => block.type === "toolCall" ? block.name : block.text), [
    "Checking.", "read", "find",
  ]);
  assert.equal(result.message.stopReason, "toolUse");
});

test("turns an invalid-only response into a text-ready stop with no tool calls", () => {
  const result = guardAssistantMessage(assistantWith([
    toolCall(" ", "read"),
    toolCall("call_bad", ""),
  ]));

  assert.equal(result.removedToolCalls.length, 2);
  assert.equal(result.message.stopReason, "stop");
  assert.equal(result.message.content.some((block) => block.type === "toolCall"), false);
});

test("builds an incident record of metadata and redacted call summaries", () => {
  const message = assistantWith([toolCall("call_bad", "", { web_search: "secret-query-value" })]);
  const incident = buildIncidentRecord(message, {
    sessionId: "session-test",
    cwd: "/tmp/project",
  }, message.content);

  assert.doesNotThrow(() => new Date(incident.timestamp).toISOString());
  assert.deepEqual({ ...incident, timestamp: "<ts>" }, {
    timestamp: "<ts>",
    kind: "malformed_tool_call",
    sessionId: "session-test",
    cwd: "/tmp/project",
    provider: "openrouter",
    model: "qwen/qwen3.8-flash",
    responseId: "gen-test",
    action: "dropped",
    removedToolCalls: [{ name: "(unnamed)", argumentKeys: ["web_search"], argumentsBytes: 35 }],
  });
  assert.ok(!JSON.stringify(incident).includes("secret-query-value"), "argument values are never recorded");
});

test("incident record falls back to a valid timestamp when missing or zero", () => {
  const base = assistantWith([]);
  for (const timestamp of [undefined, 0, NaN]) {
    const incident = buildIncidentRecord({ ...base, timestamp }, { sessionId: "s", cwd: "/p" }, []);
    assert.doesNotThrow(() => new Date(incident.timestamp).toISOString());
    assert.ok(Number.isFinite(new Date(incident.timestamp).getTime()), `timestamp ${timestamp}`);
    assert.notEqual(incident.timestamp, new Date(0).toISOString(), `zero timestamp must not become epoch: ${timestamp}`);
  }
});

test("keeps only replayable calls with non-empty OpenAI function names", () => {
  const result = guardAssistantMessage(assistantWith([
    toolCall("call_ok", "read"),
    toolCall("call_bad", " "),
  ]));
  const replay = result.message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({ function: { name: block.name } }));

  assert.deepEqual(replay, [{ function: { name: "read" } }]);
  assert.equal(replay.every((call) => call.function.name.trim().length > 0), true);
});

// Incident location, rotation and redaction are covered in
// tests/opl-guardian-incident-log.test.mjs; this suite keeps to guard semantics.

test("mixed responses log the dropped calls and retain valid calls", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-"));
  const agentDir = await mkdtemp(join(tmpdir(), "opl-guardian-agent-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const message = assistantWith([toolCall("call_ok", "read"), toolCall("call_bad", "")]);

  try {
    const replacement = await guardMessageEnd(message, { cwd, sessionId: "session-test" });
    assert.equal(replacement.message.stopReason, "toolUse");
    assert.equal(replacement.message.content.some(isMalformedToolCall), false);
    // Diagnostic is prepended (text before tool calls), not appended after them.
    assert.equal(replacement.message.content[0].type, "text");
    assert.match(replacement.message.content[0].text, /guardian-incidents\.jsonl/);
    assert.deepEqual(
      replacement.message.content.slice(1).map((b) => (b.type === "toolCall" ? b.name : b.type)),
      ["read"],
    );
    // guardMessageEnd writes to the agent directory, never to the fixture cwd.
    const log = readFileSync(join(agentDir, "guardian-incidents.jsonl"), "utf8");
    assert.equal(JSON.parse(log).removedToolCalls[0].name, "(unnamed)");
    assert.equal(existsSync(join(cwd, "err")), false);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(cwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("logging failure still strips invalid-only calls and reports the failure", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-"));
  const agentDir = await mkdtemp(join(tmpdir(), "opl-guardian-agent-"));
  // An incident file that cannot be appended: a directory of the same name.
  await mkdir(join(agentDir, "guardian-incidents.jsonl"), { recursive: true });
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const replacement = await guardMessageEnd(assistantWith([toolCall("call_bad", "")]), {
      cwd,
      sessionId: "session-test",
    });
    assert.equal(replacement.message.stopReason, "stop");
    assert.equal(replacement.message.content.some((block) => block.type === "toolCall"), false);
    assert.match(replacement.message.content[0].text, /could not write .*guardian-incidents\.jsonl/);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(cwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("guardian config defaults enable all protections", () => {
  const { config, warnings } = parseGuardianConfig(undefined);
  assert.deepEqual(warnings, []);
  assert.equal(config.dropMalformedToolCalls, true);
  assert.deepEqual(config.logging, { incidentFile: null, maxBytes: 256 * 1024 });
  assert.equal(config.permissionGate.blockWithoutUI, true);
  assert.equal(config.permissionGate.patterns.length, 5);
  assert.equal(config.protectedPaths.paths.length, 4);
  assert.deepEqual(config.confirmDestructive, {
    clearSession: true,
    switchWithUnsavedWork: true,
    forkSession: true,
    blockWithoutUI: true,
  });
});

test("default permission gate recognizes reordered and separate recursive-delete flags", () => {
  const { config } = parseGuardianConfig(undefined);
  const matches = (command) => config.permissionGate.patterns.some((pattern) => pattern.test(command));
  for (const command of ["rm -rf /tmp/probe", "rm -fr /tmp/probe", "rm -f -r /tmp/probe", "rm --force --recursive /tmp/probe", "rm -v -R /tmp/probe"]) {
    assert.equal(matches(command), true, command);
  }
  assert.equal(matches("rm -f /tmp/probe"), false);
  assert.equal(matches("rm -rf-not-a-flag /tmp/probe"), false);
});

test("sample configuration detects the same recursive-delete variants as defaults", () => {
  const sample = JSON.parse(readFileSync("configs/opl-guardian.json.sample", "utf8"));
  const { config } = parseGuardianConfig(sample);
  assert.equal(config.permissionGate.patterns.some((pattern) => pattern.test("rm -f -r /tmp/probe")), true);
});

test("guardian config overrides fields and permits explicit empty policy arrays", () => {
  const { config, warnings } = parseGuardianConfig({
    permissionGate: { patterns: [], blockWithoutUI: false },
    protectedPaths: { paths: [] },
    confirmDestructive: { clearSession: false, blockWithoutUI: false },
    dropMalformedToolCalls: false,
    ignored: true,
  });
  assert.deepEqual(warnings, []);
  assert.equal(config.permissionGate.patterns.length, 0);
  assert.equal(config.permissionGate.blockWithoutUI, false);
  assert.deepEqual(config.protectedPaths.paths, []);
  assert.deepEqual(config.confirmDestructive, {
    clearSession: false,
    switchWithUnsavedWork: true,
    forkSession: true,
    blockWithoutUI: false,
  });
  assert.equal(config.dropMalformedToolCalls, false);
});

test("guardian config reports invalid patterns while retaining valid ones", () => {
  const { config, warnings } = parseGuardianConfig({
    permissionGate: { patterns: ["danger", "[", 42] },
  });
  assert.equal(config.permissionGate.patterns.length, 1);
  assert.equal(config.permissionGate.patterns[0].test("dangerous"), true);
  assert.equal(warnings.length, 2);
});

test("guardian config falls back to defaults if configured patterns all fail", () => {
  const { config, warnings } = parseGuardianConfig({
    permissionGate: { patterns: ["["] },
  });
  assert.equal(config.permissionGate.patterns.length, DEFAULT_CONFIG.permissionGate.patterns.length);
  assert.equal(warnings.length, 1);
});

test("guardian config warnings do not echo configured regex contents", () => {
  const secretPattern = "private-value[";
  const { warnings } = parseGuardianConfig({ permissionGate: { patterns: [secretPattern] } });
  assert.doesNotMatch(warnings.join("\n"), /private-value/);
});

test("guardian config ignores invalid protected-path entries but retains valid ones", () => {
  const { config, warnings } = parseGuardianConfig({
    protectedPaths: { paths: [
      { path: ".private/", deny: ["read"] },
      { path: "", deny: ["write"] },
      { path: ".secret", deny: ["execute"] },
      null,
    ] },
  });
  assert.deepEqual(config.protectedPaths.paths, [{ path: ".private/", deny: ["read"] }]);
  assert.equal(warnings.length, 3);
});

test("malformed guardian config sections safely fall back to defaults", () => {
  const { config, warnings } = parseGuardianConfig({
    permissionGate: null,
    protectedPaths: { paths: "not-an-array" },
    confirmDestructive: { forkSession: "yes" },
    dropMalformedToolCalls: "false",
  });
  assert.equal(config.permissionGate.patterns.length, 5);
  assert.equal(config.protectedPaths.paths.length, 4);
  assert.equal(config.confirmDestructive.forkSession, true);
  assert.equal(config.dropMalformedToolCalls, true);
  assert.equal(warnings.length, 4);
});

test("bare protected paths match exact file and directory segments", () => {
  const env = { path: ".env", deny: ["read"] };
  const modules = { path: "node_modules/", deny: ["write"] };
  assert.equal(matchesProtectedPath("src/.env", env, "/project"), true);
  assert.equal(matchesProtectedPath(".envrc", env, "/project"), false);
  assert.equal(matchesProtectedPath("src/node_modules/pkg/a.js", modules, "/project"), true);
  assert.equal(matchesProtectedPath("src/not-node_modules/pkg/a.js", modules, "/project"), false);
});

test("absolute and home-relative protected paths match paths and descendants on boundaries", () => {
  const absolute = { path: "/secret", deny: ["read"] };
  const home = { path: "~/.pi/agent/auth.json", deny: ["read"] };
  assert.equal(matchesProtectedPath("/secret", absolute, "/project"), true);
  assert.equal(matchesProtectedPath("/secret/nested/file", absolute, "/project"), true);
  assert.equal(matchesProtectedPath("/secretly/file", absolute, "/project"), false);
  assert.equal(matchesProtectedPath(join(homedir(), ".pi/agent/auth.json"), home, "/project"), true);
});

test("relative tool paths resolve against the supplied project cwd", () => {
  const entry = { path: "/project/private", deny: ["read"] };
  assert.equal(matchesProtectedPath("private/file.txt", entry, "/project"), true);
  assert.equal(matchesProtectedPath("private-other/file.txt", entry, "/project"), false);
});

test("path block lookup honors operation deny lists", () => {
  const paths = [
    { path: ".env", deny: ["read", "write"] },
    { path: "node_modules/", deny: ["write"] },
  ];
  assert.deepEqual(getProtectedPathBlock("read", "configs/.env", paths, "/project"), {
    path: ".env", operation: "read",
  });
  assert.equal(getProtectedPathBlock("edit", "configs/.env", paths, "/project"), undefined);
  assert.deepEqual(getProtectedPathBlock("write", "node_modules/pkg/index.js", paths, "/project"), {
    path: "node_modules/", operation: "write",
  });
});

test("file tools block a symlink that resolves to a protected bare file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-path-"));
  try {
    await writeFile(join(cwd, ".env"), "fixture");
    await symlink(join(cwd, ".env"), join(cwd, "alias"));
    assert.deepEqual(getProtectedPathBlock("read", "alias", [{ path: ".env", deny: ["read"] }], cwd), {
      path: ".env", operation: "read",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file tools block new writes through symlinked parent directories", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-path-"));
  try {
    await mkdir(join(cwd, "private"));
    await symlink(join(cwd, "private"), join(cwd, "shortcut"));
    assert.deepEqual(getProtectedPathBlock("write", "shortcut/new/child.txt", [
      { path: join(cwd, "private"), deny: ["write"] },
    ], cwd), { path: join(cwd, "private"), operation: "write" });
    assert.equal(getProtectedPathBlock("write", "ordinary/new.txt", [
      { path: join(cwd, "private"), deny: ["write"] },
    ], cwd), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file tools block dangling symlinks targeting a protected new file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-path-"));
  try {
    await mkdir(join(cwd, "private"));
    await symlink(join(cwd, "private", "new.txt"), join(cwd, "alias"));
    assert.deepEqual(getProtectedPathBlock("write", "alias", [
      { path: join(cwd, "private"), deny: ["write"] },
    ], cwd), { path: join(cwd, "private"), operation: "write" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("legacy file-tool path aliases use Pi's legacy normalization", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-path-"));
  try {
    const protectedFile = join(cwd, "private", "file.txt");
    await mkdir(join(cwd, "private"));
    const entries = [{ path: join(cwd, "private"), deny: ["read"] }];
    assert.deepEqual(getProtectedPathBlock("read", `@${protectedFile}`, entries, cwd, "1.0.0"), {
      path: join(cwd, "private"), operation: "read",
    });
    assert.deepEqual(getProtectedPathBlock("read", pathToFileURL(protectedFile).href, entries, cwd), {
      path: join(cwd, "private"), operation: "read",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Pi 1.11 file checks follow the actual literal or existing fallback target", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-111-"));
  try {
    const protectedFile = join(cwd, "secret’s.txt");
    await writeFile(protectedFile, "secret");
    const entries = [{ path: protectedFile, deny: ["read", "edit", "write"] }];
    for (const op of ["read", "edit"]) {
      assert.deepEqual(getProtectedPathBlock(op, "secret's.txt", entries, cwd, "1.11.0"), { path: protectedFile, operation: op });
    }
    assert.equal(getProtectedPathBlock("write", "secret's.txt", entries, cwd, "1.11.0"), undefined);
    await writeFile(join(cwd, "secret's.txt"), "public");
    assert.equal(getProtectedPathBlock("read", "secret's.txt", entries, cwd, "1.11.0"), undefined);
    await writeFile(join(cwd, "@secret’s.txt"), "public");
    assert.equal(getProtectedPathBlock("read", "@secret’s.txt", entries, cwd, "1.11.0"), undefined);
    assert.deepEqual(getProtectedPathBlock("read", pathToFileURL(join(cwd, "secret's.txt")).href.replace("secret's", "secret%27s"), entries, cwd, "1.11.0"), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file resolution preserves host-specific spaces, URLs, symlinks and fallback order", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-host-paths-"));
  try {
    const privatePath = join(cwd, "private");
    await mkdir(privatePath);
    await writeFile(join(privatePath, "a b.txt"), "protected");
    await writeFile(join(cwd, "a\u00a0b.txt"), "public");
    await symlink(join(privatePath, "a b.txt"), join(cwd, "a b.txt"));
    const entries = [{ path: privatePath, deny: ["read", "edit", "write"] }];
    assert.equal(getProtectedPathBlock("read", "a\u00a0b.txt", entries, cwd, "1.11.0"), undefined);
    assert.deepEqual(getProtectedPathBlock("read", "a\u00a0b.txt", entries, cwd, "1.0.0"), { path: privatePath, operation: "read" });
    assert.deepEqual(getProtectedPathBlock("read", pathToFileURL(join(cwd, "a b.txt")).href, entries, cwd, "1.11.0"), { path: privatePath, operation: "read" });
    assert.deepEqual(getProtectedPathBlock("write", "a b.txt", entries, cwd, "1.11.0"), { path: privatePath, operation: "write" });
    const curly = join(privatePath, "quote’s.txt");
    await writeFile(curly, "protected");
    const url = pathToFileURL(join(privatePath, "quote's.txt")).href;
    assert.deepEqual(getProtectedPathBlock("read", url, entries, cwd, "1.11.0"), { path: privatePath, operation: "read" });
    assert.deepEqual(getProtectedPathBlock("read", "file://invalid-host/a", entries, cwd, "1.11.0"), { path: "file://invalid-host/a", operation: "read", unresolved: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file tools fail closed on an unresolvable symlink cycle", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-path-"));
  try {
    await symlink("loop", join(cwd, "loop"));
    const result = getProtectedPathBlock("write", "loop", [{ path: "private/", deny: ["write"] }], cwd);
    assert.equal(result?.operation, "write");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("bash: protected paths match command tokens, not argument text", () => {
  const paths = [
    { path: ".env", deny: ["bash"] },
    { path: "~/.pi/agent/auth.json", deny: ["bash"] },
  ];
  const blocked = [
    "cat .env",
    "cat ./.env",
    "cat /project/.env",
    "cat configs/.env",
    "head -2 .env | tail -1",
    "python -c 'open(\".env\")'",
    "cp .env /tmp/e",
    "export F=$(cat .env)",
    "git show HEAD:.env",
    "cat ~/.pi/agent/auth.json",
    `cat ${join(homedir(), ".pi/agent/auth.json")}`,
  ];
  for (const command of blocked) {
    const block = getProtectedPathBlock("bash", command, paths, "/project");
    assert.ok(block && block.operation === "bash", `expected block: ${command}`);
  }
  const allowed = [
    "grep -rn \"process.env\" src",
    "cat .env.example",
    "cat environment.ts",
    "ls env",
    "node read-config.js",
    "grep -n 'dotenv' package.json",
  ];
  for (const command of allowed) {
    assert.equal(getProtectedPathBlock("bash", command, paths, "/project"), undefined, `unexpected block: ${command}`);
  }
});

test("bash: protected-path matching follows symlinks and directory entries", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-bash-"));
  try {
    await writeFile(join(cwd, ".env"), "fixture");
    await symlink(join(cwd, ".env"), join(cwd, "alias"));
    assert.deepEqual(getProtectedPathBlock("bash", "cat alias", [{ path: ".env", deny: ["bash"] }], cwd), {
      path: ".env", operation: "bash",
    });
    const dirPaths = [{ path: ".git/", deny: ["bash"] }];
    assert.deepEqual(getProtectedPathBlock("bash", "cat .git/config", dirPaths, cwd), { path: ".git/", operation: "bash" });
    assert.equal(getProtectedPathBlock("bash", "git status", dirPaths, cwd), undefined);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("permission gate: the default env rule fires on a dumped environment, not on the word env", () => {
  const matches = (command) => DEFAULT_CONFIG.permissionGate.patterns.some((pattern) => pattern.test(command));
  for (const command of ["env", "env | grep PATH", "echo hi; env", "$(env)", "printenv HOME"]) {
    assert.ok(matches(command), `expected block: ${command}`);
  }
  for (const command of ["grep -n 'env' README.md", "cat config/env.ts", "node --env-file prod.env app.js", "echo environment"]) {
    assert.ok(!matches(command), `unexpected block: ${command}`);
  }
});

function fakeToolContext({ hasUI = true, choice = "yes" } = {}) {
  const state = { prompts: 0, notifications: [], options: null };
  const selected = { yes: "Yes", no: "No", null: undefined }[choice];
  return {
    state,
    context: {
      cwd: "/project",
      hasUI,
      ui: {
        notify: (message, level) => state.notifications.push({ message, level }),
        select: async (title, options) => {
          state.prompts++;
          state.selectTitle = title;
          state.options = options;
          return selected;
        },
      },
    },
  };
}

test("tool-call policy blocks malformed tool calls with a blank id or name", async () => {
  const { config } = parseGuardianConfig({});
  const handler = createToolCallHandler(config);
  const { context } = fakeToolContext();
  assert.equal((await handler({ type: "tool_call", toolCallId: "", toolName: "read", input: { path: "x" } }, context)).block, true);
  assert.equal((await handler({ type: "tool_call", toolCallId: "call_test", toolName: "", input: {} }, context)).block, true);
});

test("tool-call policy lets ordinary Bash commands pass without prompting", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } });
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext();
  assert.equal(await handler({ type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "echo hello" } }, context), undefined);
  assert.equal(state.prompts, 0);
});

test("tool-call policy presents a fail-closed default for dangerous commands", async () => {
  const config = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } }).config;
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext({ choice: "no" });
  assert.equal((await handler({ type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "run danger" } }, context)).block, true);
  assert.deepEqual(state.options, ["No", "Yes"]);
  assert.equal(state.selectTitle, "\u001b[31mDangerous command:\n\nrun danger\n\nAllow?\u001b[39m");
});

test("tool-call policy allows a dangerous Bash command only after affirmative confirmation", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } });
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext({ choice: "yes" });
  assert.equal(await handler({ type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "run danger" } }, context), undefined);
  assert.equal(state.prompts, 1);
});

test("tool-call policy blocks a rejected or canceled dangerous Bash command", async () => {
  for (const choice of ["no", null]) {
    const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } });
    const handler = createToolCallHandler(config);
    const { context } = fakeToolContext({ choice });
    const result = await handler({ type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "run danger" } }, context);
    assert.equal(result.block, true);
    assert.match(result.reason, /blocked by user/i);
  }
});

test("RPC dangerous Bash approval uses a supported dialog", async () => {
  const config = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } }).config;
  const event = { type: "tool_call", toolCallId: "rpc", toolName: "bash", input: { command: "danger" } };
  let dialogs = 0;
  const ctx = { cwd: "/project", mode: "rpc", hasUI: true, ui: {
    select: async () => { dialogs++; return "Yes"; },
  } };
  assert.equal(await createToolCallHandler(config)(event, ctx), undefined);
  assert.equal(dialogs, 1);
  ctx.ui.select = async () => undefined;
  assert.equal((await createToolCallHandler(config)(event, ctx)).block, true);
  ctx.ui.select = async () => { throw new Error("RPC frontend unavailable"); };
  assert.equal((await createToolCallHandler(config)(event, ctx)).block, true);
});

test("tool-call policy honors permissionGate.blockWithoutUI", async () => {
  const blocked = parseGuardianConfig({ permissionGate: { patterns: ["danger"], blockWithoutUI: true }, protectedPaths: { paths: [] } }).config;
  const allowed = parseGuardianConfig({ permissionGate: { patterns: ["danger"], blockWithoutUI: false }, protectedPaths: { paths: [] } }).config;
  const event = { type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "run danger" } };
  assert.equal((await createToolCallHandler(blocked)(event, fakeToolContext({ hasUI: false }).context)).block, true);
  assert.equal(await createToolCallHandler(allowed)(event, fakeToolContext({ hasUI: false }).context), undefined);
});

test("tool-call policy blocks protected file paths and notifies the user", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] } });
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext();
  const result = await handler({ type: "tool_call", toolCallId: "call_test", toolName: "read", input: { path: ".env" } }, context);
  assert.equal(result.block, true);
  assert.match(result.reason, /\.env/);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, "warning");
  assert.equal(state.notifications[0].message, "\u001b[31m[opl-guardian] Path \".env\" is protected (read denied).\u001b[39m");
});

test("protected Bash paths block before dangerous-command prompts", async () => {
  const { config } = parseGuardianConfig({
    permissionGate: { patterns: ["\\.env"] },
    protectedPaths: { paths: [{ path: ".env", deny: ["bash"] }] },
  });
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext();
  const result = await handler({ type: "tool_call", toolCallId: "call_test", toolName: "bash", input: { command: "cat .env" } }, context);
  assert.equal(result.block, true);
  assert.equal(state.prompts, 0);
});

test("Bash approval states vary only the approval step, including nested calls", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["fixture"] } });
  let matches = 0;
  config.permissionGate.patterns[0].test = () => { matches++; return true; };
  const event = { type: "tool_call", toolCallId: "p/1", parentToolCallId: "p", toolName: "bash", input: { command: "echo fixture-private" } };
  for (const mode of ["on", "auto-approve", "off"]) {
    const handler = createToolCallHandler(config, () => mode);
    const { context, state } = fakeToolContext({ choice: "no" });
    const before = matches;
    const result = await handler(event, context);
    assert.equal(result?.block, mode === "on" ? true : undefined, mode);
    assert.equal(matches - before, mode === "off" ? 0 : 1, mode);
    assert.equal(state.prompts, mode === "on" ? 1 : 0, mode);
    if (mode === "auto-approve") {
      assert.equal(state.notifications.length, 1);
      assert.match(state.notifications[0].message, /auto-approved/i);
      assert.doesNotMatch(state.notifications[0].message, /fixture-private/);
    }
    if (mode === "off") assert.equal(state.notifications.length, 0);
    assert.equal((await handler({ ...event, toolCallId: "" }, context)).block, true);
    assert.equal((await handler({ ...event, input: { command: [] } }, context)).block, true);
    assert.equal((await handler({ ...event, input: { command: "echo fixture .env" } }, context)).block, true);
    assert.equal(matches - before, mode === "off" ? 0 : 1, "hard denials precede matching");
    assert.equal((await handler(event, fakeToolContext({ hasUI: false }).context)).block, true);
  }
  const { context, state } = fakeToolContext();
  const auto = createToolCallHandler(parseGuardianConfig({}).config, () => "auto-approve");
  assert.equal(await auto(event, context), undefined);
  assert.equal(state.notifications.length, 0, "nonmatches are silent");
});

test("Guardian validates and defaults the cycle shortcut", () => {
  for (const raw of [null, "", "  ", 5, "ctrl alt g"]) {
    const { config, warnings } = parseGuardianConfig({ shortcuts: { cycleGuard: raw } });
    assert.equal(config.shortcuts.cycleGuard, "ctrl+alt+g");
    assert.ok(warnings.length);
  }
  assert.equal(parseGuardianConfig({ shortcuts: { cycleGuard: "ctrl+alt+j" } }).config.shortcuts.cycleGuard, "ctrl+alt+j");
});

test("operator controls cycle, select, refuse busy/headless transitions and reset", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "opl-guardian-controls-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previous = globalThis.__oplGuardian;
  const previousRender = globalThis.__footerRequestRender;
  const draws = [];
  globalThis.__footerRequestRender = () => draws.push(globalThis.__oplGuardian?.mode);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const handlers = new Map();
  const commands = new Map();
  const shortcuts = new Map();
  let idle = true;
  let choice;
  let prompts = 0;
  const notices = [];
  const context = { hasUI: true, isIdle: () => idle, ui: {
    select: async () => { prompts++; return typeof choice === "function" ? choice() : choice; },
    notify: (text) => notices.push(text),
  } };
  const pi = {
    on: (name, run) => handlers.set(name, run),
    registerCommand: (name, value) => commands.set(name, value.handler),
    registerShortcut: (key, value) => shortcuts.set(key, value.handler),
  };
  const fire = (name) => handlers.get(name)({}, context);
  const mode = () => globalThis.__oplGuardian?.mode;
  try {
    guardian(pi);
    await fire("session_start");
    const cycle = shortcuts.get("ctrl+alt+g");
    const pick = commands.get("guard");
    assert.equal(mode(), "on");
    assert.equal(typeof cycle, "function");
    for (const expected of ["auto-approve", "off", "on"]) {
      await cycle(context);
      assert.equal(mode(), expected);
    }
    assert.deepEqual(draws, ["on", "auto-approve", "off", "on"], "one immediate redraw per change");
    assert.equal(notices.length, 3, "controls announce each change independently of the footer");
    globalThis.__footerRequestRender = () => { throw new Error("detached footer"); };
    choice = "Off (Bash prompts only)";
    await pick("", context);
    assert.equal(mode(), "off");
    choice = undefined;
    await pick("", context);
    assert.equal(mode(), "off");
    idle = false;
    choice = "On";
    const before = prompts;
    await pick("", context);
    await cycle(context);
    assert.equal(prompts, before);
    assert.equal(mode(), "off");
    idle = true;
    const headless = { ...context, hasUI: false };
    await pick("", headless);
    await cycle(headless);
    assert.equal(prompts, before);
    assert.equal(mode(), "off");
    choice = () => { idle = false; return "On"; };
    await pick("", context);
    assert.equal(mode(), "off", "busy after the picker opens");
    idle = true;
    choice = async () => { await fire("agent_start"); return "On"; };
    await pick("", context);
    assert.equal(mode(), "off", "a run began while the picker was open even if already idle again");
    choice = async () => {
      await fire("session_shutdown");
      assert.equal(mode(), undefined);
      await fire("session_start");
      return "Auto-approve";
    };
    await pick("", context);
    assert.equal(mode(), "on", "a stale picker cannot relax a new session");
    choice = () => { throw new Error("UI unavailable"); };
    await pick("", context);
    assert.equal(mode(), "on");
    await fire("session_shutdown");
    await cycle(context);
    assert.equal(mode(), undefined);

    await mkdir(join(agentDir, "configs"));
    await writeFile(join(agentDir, "configs", "opl-guardian.json"), JSON.stringify({ shortcuts: { cycleGuard: "ctrl+alt+j" } }));
    shortcuts.clear();
    guardian(pi);
    assert.deepEqual([...shortcuts.keys()], ["ctrl+alt+j"]);
    await fire("session_start");
    assert.equal(mode(), "on", "a new extension instance starts on");
    await fire("session_shutdown");
  } finally {
    if (previous === undefined) delete globalThis.__oplGuardian;
    else globalThis.__oplGuardian = previous;
    if (previousRender === undefined) delete globalThis.__footerRequestRender;
    else globalThis.__footerRequestRender = previousRender;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(agentDir, { recursive: true, force: true });
  }
});

function sessionEntry(role) {
  return { type: "message", message: { role } };
}

function fakeSessionContext({ hasUI = true, confirmed = true, entries = [] } = {}) {
  const state = { confirmations: [] };
  return {
    state,
    context: {
      hasUI,
      ui: {
        confirm: async (title, message) => {
          state.confirmations.push({ title, message });
          return confirmed;
        },
      },
      sessionManager: { getEntries: () => entries, getBranch: () => entries },
    },
  };
}

test("pending session work means a user message after the most recent assistant", () => {
  assert.equal(hasPendingUserWork([sessionEntry("user"), sessionEntry("assistant")]), false);
  assert.equal(hasPendingUserWork([sessionEntry("user"), sessionEntry("assistant"), sessionEntry("toolResult")]), false);
  assert.equal(hasPendingUserWork([sessionEntry("assistant"), sessionEntry("user")]), true);
  assert.equal(hasPendingUserWork([]), false);
});

test("session-before-switch confirms clear and cancels when rejected", async () => {
  const config = parseGuardianConfig(undefined).config;
  const handler = createSessionBeforeSwitchHandler(config);
  const event = { type: "session_before_switch", reason: "new" };
  const accepted = fakeSessionContext();
  assert.equal(await handler(event, accepted.context), undefined);
  assert.equal(accepted.state.confirmations.length, 1);
  assert.deepEqual(accepted.state.confirmations[0], {
    title: "\u001b[31mClear session?\u001b[39m",
    message: "\u001b[31mThis will delete all messages in the current session.\u001b[39m",
  });
  const rejected = fakeSessionContext({ confirmed: false });
  assert.deepEqual(await handler(event, rejected.context), { cancel: true });
});

test("session-before-switch confirms resume only when there is pending user work", async () => {
  const config = parseGuardianConfig(undefined).config;
  const handler = createSessionBeforeSwitchHandler(config);
  const event = { type: "session_before_switch", reason: "resume" };
  const pending = fakeSessionContext({ entries: [sessionEntry("assistant"), sessionEntry("user")] });
  assert.equal(await handler(event, pending.context), undefined);
  assert.equal(pending.state.confirmations.length, 1);
  const completed = fakeSessionContext({ entries: [sessionEntry("user"), sessionEntry("assistant")] });
  assert.equal(await handler(event, completed.context), undefined);
  assert.equal(completed.state.confirmations.length, 0);
});

test("session switch ignores unanswered messages on abandoned branches", async () => {
  const config = parseGuardianConfig(undefined).config;
  const { context, state } = fakeSessionContext({ confirmed: false });
  context.sessionManager.getEntries = () => [sessionEntry("user"), sessionEntry("assistant"), sessionEntry("user")];
  context.sessionManager.getBranch = () => [sessionEntry("user"), sessionEntry("assistant")];
  assert.equal(await createSessionBeforeSwitchHandler(config)({ type: "session_before_switch", reason: "resume" }, context), undefined);
  assert.equal(state.confirmations.length, 0);
  context.sessionManager.getBranch = () => [sessionEntry("assistant"), sessionEntry("user")];
  assert.deepEqual(await createSessionBeforeSwitchHandler(config)({ type: "session_before_switch", reason: "resume" }, context), { cancel: true });
});

test("session-before-fork confirms and cancels when rejected", async () => {
  const config = parseGuardianConfig(undefined).config;
  const handler = createSessionBeforeForkHandler(config);
  const event = { type: "session_before_fork", entryId: "entry-123", position: "at" };
  const rejected = fakeSessionContext({ confirmed: false });
  assert.deepEqual(await handler(event, rejected.context), { cancel: true });
  assert.equal(rejected.state.confirmations.length, 1);
});

test("session confirmation flags disable their corresponding prompts", async () => {
  const config = parseGuardianConfig({
    confirmDestructive: { clearSession: false, switchWithUnsavedWork: false, forkSession: false },
  }).config;
  const beforeSwitch = createSessionBeforeSwitchHandler(config);
  const beforeFork = createSessionBeforeForkHandler(config);
  const clear = fakeSessionContext();
  const resume = fakeSessionContext({ entries: [sessionEntry("user")] });
  const fork = fakeSessionContext();
  assert.equal(await beforeSwitch({ type: "session_before_switch", reason: "new" }, clear.context), undefined);
  assert.equal(await beforeSwitch({ type: "session_before_switch", reason: "resume" }, resume.context), undefined);
  assert.equal(await beforeFork({ type: "session_before_fork", entryId: "entry", position: "at" }, fork.context), undefined);
  assert.equal(clear.state.confirmations.length + resume.state.confirmations.length + fork.state.confirmations.length, 0);
});

test("configured session actions block without UI unless explicitly opted out", async () => {
  const blockConfig = parseGuardianConfig(undefined).config;
  const allowConfig = parseGuardianConfig({ confirmDestructive: { blockWithoutUI: false } }).config;
  const switchEvent = { type: "session_before_switch", reason: "new" };
  const forkEvent = { type: "session_before_fork", entryId: "entry", position: "at" };
  assert.deepEqual(await createSessionBeforeSwitchHandler(blockConfig)(switchEvent, fakeSessionContext({ hasUI: false }).context), { cancel: true });
  assert.deepEqual(await createSessionBeforeForkHandler(blockConfig)(forkEvent, fakeSessionContext({ hasUI: false }).context), { cancel: true });
  assert.equal(await createSessionBeforeSwitchHandler(allowConfig)(switchEvent, fakeSessionContext({ hasUI: false }).context), undefined);
  assert.equal(await createSessionBeforeForkHandler(allowConfig)(forkEvent, fakeSessionContext({ hasUI: false }).context), undefined);
});

test("message-end guard is enabled by default and preserves malformed-call filtering", async () => {
  const config = parseGuardianConfig(undefined).config;
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-"));
  const agentDir = await mkdtemp(join(tmpdir(), "opl-guardian-agent-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const handler = createMessageEndHandler(config);
    const replacement = await handler({ type: "message_end", message: assistantWith([toolCall("call_bad", "")]) }, {
      cwd,
      sessionManager: { getSessionId: () => "session-test" },
      ui: { notify() {} },
    });
    assert.equal(replacement.message.stopReason, "stop");
    assert.equal(replacement.message.content.some((block) => block.type === "toolCall"), false);
    assert.equal(existsSync(join(agentDir, "guardian-incidents.jsonl")), true);
    assert.equal(existsSync(join(cwd, "err")), false, "the repository is not written to");
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    await rm(cwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("disabling malformed-call filtering leaves assistant messages and JSONL untouched", async () => {
  const config = parseGuardianConfig({ dropMalformedToolCalls: false }).config;
  const cwd = await mkdtemp(join(tmpdir(), "opl-guardian-"));
  const message = assistantWith([toolCall("call_bad", "")]);
  try {
    const replacement = await createMessageEndHandler(config)({ type: "message_end", message }, {
      cwd,
      sessionManager: { getSessionId: () => "session-test" },
      ui: { notify() {} },
    });
    assert.equal(replacement, undefined);
    assert.equal(existsSync(join(cwd, "err", "guardian.jsonl")), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a bash call whose command is not a string is blocked instead of coerced", async () => {
  const config = parseGuardianConfig(undefined).config;
  const handler = createToolCallHandler(config);
  const ctx = { cwd: "/repo", hasUI: false, mode: "rpc", ui: { notify() {}, select: async () => "Yes" } };
  for (const command of [["rm", "-rf", "/"], { command: "rm -rf /" }, 42, null]) {
    const event = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } };
    const result = await handler(event, ctx);
    assert.equal(result?.block, true, JSON.stringify(command));
    assert.match(result.reason, /not a string/, JSON.stringify(command));
  }
  // A normal string command still flows through the pattern matcher.
  const allowed = await handler({ type: "tool_call", toolCallId: "c2", toolName: "bash", input: { command: "echo hi" } }, ctx);
  assert.equal(allowed, undefined);
});

test("dangerous-command dialog preview never splits a surrogate pair", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] }, protectedPaths: { paths: [] } });
  const command = `danger ${"😀".repeat(200)}`; // the 256-unit cap lands mid-pair
  const { state, context } = fakeToolContext({ choice: "no" });
  const result = await createToolCallHandler(config)({ type: "tool_call", toolCallId: "cp", toolName: "bash", input: { command } }, context);
  assert.equal(result.block, true);
  assert.ok(state.selectTitle.includes("danger"));
  assert.ok(state.selectTitle.isWellFormed(), "the confirmation dialog carried a lone surrogate");
});

test("nested tool calls are gated like top-level calls", async () => {
  const { config } = parseGuardianConfig({ permissionGate: { patterns: ["danger"] } });
  const handler = createToolCallHandler(config);
  const { context, state } = fakeToolContext({ choice: "no" });
  const nestedRead = { type: "tool_call", toolCallId: "p/1", parentToolCallId: "p", toolName: "read", input: { path: ".env" } };
  const readResult = await handler(nestedRead, context);
  assert.equal(readResult.block, true, "a nested call must not bypass the protected-path policy");
  assert.match(readResult.reason, /\.env/);
  const nestedBash = { type: "tool_call", toolCallId: "p/2", parentToolCallId: "p", toolName: "bash", input: { command: "run danger" } };
  assert.equal((await handler(nestedBash, context)).block, true);
  assert.equal(state.prompts, 1, "the nested command still reached the confirmation dialog");
});
