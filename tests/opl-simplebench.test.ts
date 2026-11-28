import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "bun:test";
import { Value } from "typebox/value";
import { parseCommandArgs, resolveRunSequence } from "../extensions/opl-simplebench/index";
import { buildToolContinuationMessages, resolveAwsCredentials, createBenchmark, hasOllamaAssistantOutput, isValidInstructionOutput, openAiThinkingOptions, resolveBenchmarkModel, resolveThinkingMode } from "../extensions/opl-simplebench/benchmark";
import { artifactFileName, writeArtifact, writeArtifactBundle } from "../extensions/opl-simplebench/artifact";
import { codingRecommendation, formatInstructionScore, recommendation, renderSummary } from "../extensions/opl-simplebench/report";
import { aggregateMetrics, mergeRequestMetrics, metricsFromChat, usageFromRaw, emptyMetrics } from "../extensions/opl-simplebench/metrics";
import { scoreReasoning } from "../extensions/opl-simplebench/scoring";
import { REASONING_TESTS, MULTISTEP_INSTRUCTION } from "../extensions/opl-simplebench/tests";
import { CODING_LITE_TASKS, createCodingTaskDir, resolveCodingPath, runCodingTask, runCodingVerifier, type CodingTaskFixture } from "../extensions/opl-simplebench/coding";
import { INHERITED_KEYS, scrubbedEnv } from "../extensions/opl-simplebench/util/exec-env";
import { detectProvider, getOllamaBaseUrl } from "../extensions/opl-simplebench/util/providers";
import { spawnSync } from "node:child_process";
import { GROUNDED_RESEARCH_TASK_PROMPT, GROUNDED_URBAN_TREES_FIXTURE, isMinimalistResearchHtml, RESEARCH_TASK_PROMPT, runGroundedResearchTask, runResearchArtifactTask, verifyGroundedResearch } from "../extensions/opl-simplebench/research";
import { applyLlamagputop, applyLlamagputopModelStats, buildServerStats, diffPrometheusMetrics, healthUrl, managementBaseUrl, normalizeLlamagputopStats, normalizeLlamaServerProps, parsePrometheusMetrics, statsUrl } from "../extensions/opl-simplebench/llama-server";

test("parses artifact and thinking-max benchmark modes", () => {
  assert.deepEqual(parseCommandArgs("global.openai.gpt-5.6-terra --no-artifact"), {
    model: "global.openai.gpt-5.6-terra", allModels: false, writeArtifact: false, thinkingMax: false, codingLite: false, testAll: false, researchLive: false, llamaServer: false, llamagputop: false,
  });
  assert.deepEqual(parseCommandArgs("--all --no-artifact"), {
    model: undefined, allModels: true, writeArtifact: false, thinkingMax: false, codingLite: false, testAll: false, researchLive: false, llamaServer: false, llamagputop: false,
  });
  assert.deepEqual(parseCommandArgs("global.openai.gpt-5.6-terra --thinking-max"), {
    model: "global.openai.gpt-5.6-terra", allModels: false, writeArtifact: true, thinkingMax: true, codingLite: false, testAll: false, researchLive: false, llamaServer: false, llamagputop: false,
  });
  assert.deepEqual(parseCommandArgs("global.openai.gpt-5.6-terra --coding-lite"), {
    model: "global.openai.gpt-5.6-terra", allModels: false, writeArtifact: true, thinkingMax: false, codingLite: true, testAll: false, researchLive: false, llamaServer: false, llamagputop: false,
  });
  assert.deepEqual(parseCommandArgs("--all --test-all"), {
    model: undefined, allModels: true, writeArtifact: true, thinkingMax: false, codingLite: false, testAll: true, researchLive: false, llamaServer: false, llamagputop: false,
  });
});

test("parses boolean configured metadata modes", () => {
  assert.equal(parseCommandArgs("qwen --llama-server").llamaServer, true);
  assert.equal(parseCommandArgs("qwen --llamagputop").llamagputop, true);
  assert.equal(parseCommandArgs("qwen --research-live").researchLive, true);
  assert.equal(parseCommandArgs("qwen").llamaServer, false);
});

test("parses a single-word tag into options and artifact naming", () => {
  assert.equal(parseCommandArgs("qwen --coding-lite --tag=coldrun").tag, "coldrun");
  assert.equal(parseCommandArgs("qwen").tag, undefined);
  assert.throws(() => parseCommandArgs("qwen --tag=bad/name"), /single word/);
  assert.throws(() => parseCommandArgs("qwen --tag="), /single word/);
  assert.equal(artifactFileName("qwen", "coding-lite", "default", new Date("2026-08-23T12:00:00Z"), "coldrun"), "simplebench-coldrun-coding-lite-qwen-default-2026-08-23T12-00-00Z.json");
});

test("parses --3ptest and --sequence flags", () => {
  assert.equal(parseCommandArgs("qwen --3ptest").threePTest, true);
  assert.equal(parseCommandArgs("qwen").threePTest, undefined);
  assert.equal(parseCommandArgs("--sequence").sequence, true);
  assert.equal(parseCommandArgs("--sequence=coding-warmup").sequence, "coding-warmup");
  assert.equal(parseCommandArgs("qwen").sequence, undefined);
  assert.throws(() => parseCommandArgs("--sequence="), /single word/);
  assert.throws(() => parseCommandArgs("--sequence=bad/name"), /single word/);
});

test("resolves named runSequence profiles with per-profile overrides", () => {
  const config = { runSequence: { enabled: true, llamaMetrics: true, pauseMs: 8000, sequences: [
    { name: "warmup", iterations: ["--coding-lite --tag=coldest", "--3ptest --tag=colder"] },
    { name: "cold-only", llamaMetrics: false, pauseMs: 0, iterations: ["--coding-lite"] },
  ] } };
  assert.equal(resolveRunSequence(config, "warmup").runs[1].options.llamaServer, true);
  assert.equal(resolveRunSequence(config, "warmup").profile, "warmup");
  assert.equal(resolveRunSequence(config, "warmup").pauseMs, 8000);
  assert.equal(resolveRunSequence(config, "warmup").llamaMetrics, true);
  const override = resolveRunSequence(config, "cold-only");
  assert.equal(override.runs[0].options.llamaServer, false);
  assert.equal(override.pauseMs, 0);
  assert.equal(override.llamaMetrics, false);
  const legacy = resolveRunSequence({ runSequence: { enabled: true, llamaMetrics: true, pauseMs: 1200, sequence: ["--3ptest"] } });
  assert.equal(legacy.profile, "");
  assert.equal(legacy.pauseMs, 1200);
  assert.equal(legacy.llamaMetrics, true);
});

test("rejects ambiguous or unknown sequence profile selection", () => {
  const config = { runSequence: { enabled: true, sequence: ["--3ptest"], sequences: [{ name: "a", iterations: ["--3ptest"] }] } };
  assert.throws(() => resolveRunSequence(config), /needs a profile name; available: \(legacy\), a/);
  assert.throws(() => resolveRunSequence(config, "nope"), /unknown runSequence profile "nope"/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequences: [{ name: "a", iterations: ["--3ptest"] }, { name: "a", iterations: ["--3ptest"] }] } }), /duplicate/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequences: [{ name: "bad name", iterations: ["--3ptest"] }] } }), /single word/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequences: [{ name: "a", iterations: [] }] } }), /non-empty iterations/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequences: [{ name: "a", iterations: ["--sequence=x"] }] } }), /cannot contain --sequence/);
});

test("resolves runSequence entries with llamaMetrics and pauseMs", () => {
  const resolved = resolveRunSequence({ runSequence: { enabled: true, llamaMetrics: true, pauseMs: 5000, sequence: ["--coding-lite --tag=coldest", "--3ptest --tag=colder"] } });
  assert.equal(resolved.pauseMs, 5000);
  assert.equal(resolved.runs.length, 2);
  assert.equal(resolved.runs[0].options.codingLite, true);
  assert.equal(resolved.runs[0].options.tag, "coldest");
  assert.equal(resolved.runs[0].options.llamaServer, true);
  assert.equal(resolved.runs[0].options.llamagputop, true);
  assert.equal(resolved.runs[1].options.threePTest, true);
  assert.equal(resolved.runs[1].options.tag, "colder");
  assert.equal(resolved.runs[1].options.llamaServer, true);
  const noMetrics = resolveRunSequence({ runSequence: { enabled: true, sequence: ["--test-all"] } });
  assert.equal(noMetrics.pauseMs, 0);
  assert.equal(noMetrics.runs[0].options.llamaServer, false);
});

test("rejects invalid runSequence configuration", () => {
  assert.throws(() => resolveRunSequence({}), /not enabled/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequence: [] } }), /non-empty/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequence: ["--all --test-all"] } }), /cannot contain --all/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequence: ["--sequence"] } }), /cannot contain --sequence/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, pauseMs: -1, sequence: ["--3ptest"] } }), /non-negative/);
  assert.throws(() => resolveRunSequence({ runSequence: { enabled: true, sequence: ["--tag=bad/name"] } }), /single word/);
});

test("normalizes configured metadata URLs", () => {
  assert.equal(statsUrl("http://host:4321"), "http://host:4321/stats");
  assert.equal(statsUrl("http://host:4321/stats"), "http://host:4321/stats");
  assert.equal(healthUrl("http://host:4321/stats"), "http://host:4321/health");
});

test("matches LiteLLM model IDs and normalizes llamagputop stats", () => {
  const result = normalizeLlamagputopStats({
    llama: { model: "gemma-4-E4B-it-Q8_0", reasoning_format: "deepseek" },
    modelConfig: { ctx: 131072, ngl: 99, "flash-attn": "on", threads: 8, batch: "4096/1024", slots: 1, "kv-k/v": "q5_1/q5_1", temp: 0.6, "top-k": 20, "top-p": 0.95, "min-p": 0, repeat: 1, "spec-type": "draft-mtp", "n-max": 3, "draft-kv": "q8_0/q8_0" },
    modelStats: { prefill: 148.31, gen: 121.21, "session-avg": 119.63, reasoning: "deepseek", "draft-accepted-p": 97.3, "draft-accepted-tok": 3.75 },
  });
  assert.equal(result.error, null);
  assert.equal(result.info?.modelIds[0], "gemma-4-E4B-it-Q8_0");
  assert.equal(result.info?.modelConfig.model, "gemma-4-E4B-it-Q8_0");
  assert.equal(result.info?.modelConfig.batch, 4096);
  assert.equal(result.info?.modelConfig["flash-attn"], true);
  assert.equal(result.info?.modelStats.gen, 121.21);
  assert.equal(result.info?.modelStats["draft-accepted-p"], 97.3);
  const differentServer = normalizeLlamagputopStats({ llama: { model: "gemma-4-E4B-it-Q8_0" }, modelConfig: { ctx: 32768 } });
  assert.equal(differentServer.error, null);
  assert.equal(differentServer.info?.modelConfig.model, "gemma-4-E4B-it-Q8_0");

  const config = { model: "litellm-alias", ctx: null, ngl: null, "flash-attn": null, threads: null, batch: null, slots: null, "kv-k/v": null, temp: 0.6, "top-k": 20, "top-p": 0.95, "min-p": 0, repeat: 1, "spec-type": "none", "n-max": null, "draft-kv": null };
  const merged = applyLlamagputop(config, result.info!.modelConfig);
  assert.equal(merged.model, "gemma-4-E4B-it-Q8_0");
  assert.equal(merged.ctx, 131072);
  assert.equal(merged.temp, 0.6);
  assert.equal(merged["spec-type"], "draft-mtp");
  const modelStats = applyLlamagputopModelStats({ prefill: null, gen: null, "session-avg": null, reasoning: "none", "draft-accepted-p": null, "draft-accepted-tok": null }, result.info!.modelStats);
  assert.equal(modelStats.gen, 121.21);
  assert.equal(modelStats.reasoning, "deepseek");
});

test("normalizes llama-server /props, parses metrics, and derives server stats", () => {
  assert.deepEqual(normalizeLlamaServerProps({
    default_generation_settings: { params: { temperature: 0.6, top_k: 20, top_p: 0.95, min_p: 0, repeat_penalty: 1, reasoning_format: "none", "speculative.types": "none" }, n_ctx: 131072 },
    total_slots: 1,
    endpoint_metrics: true,
  }), {
    modelConfig: {
      model: null, ctx: 131072, ngl: null, "flash-attn": null, threads: null, batch: null,
      slots: 1, "kv-k/v": null, temp: 0.6, "top-k": 20, "top-p": 0.95,
      "min-p": 0, repeat: 1, "spec-type": "none", "n-max": null, "draft-kv": null,
    },
    reasoning: "none",
  });

  assert.deepEqual(parsePrometheusMetrics("# HELP x\nfoo_total 12\nbar 1.5\nlabelled{position=\"0\"} 9\n"), { foo_total: 12, bar: 1.5 });
  // llama.cpp namespaces metrics as `llamacpp:<name>`; the prefix is stripped.
  assert.deepEqual(parsePrometheusMetrics("llamacpp:prompt_tokens_total 693\nllamacpp:tokens_predicted_total 2960\n"), { prompt_tokens_total: 693, tokens_predicted_total: 2960 });
  assert.deepEqual(diffPrometheusMetrics({ foo_total: 10 }, { foo_total: 15, bar: 2 }), { foo_total: 5, bar: 2 });
  assert.equal(managementBaseUrl("http://192.168.1.106:7679/v1"), "http://192.168.1.106:7679");

  const props = normalizeLlamaServerProps({
    model_alias: "qwen3.5-9b-gen",
    default_generation_settings: { params: { temperature: 0.6, top_k: 20, top_p: 0.95, min_p: 0, repeat_penalty: 1, reasoning_format: "none", "speculative.types": "none" }, n_ctx: 131072 },
    total_slots: 1,
  });
  const stats = buildServerStats(props, {
    prompt_tokens_total: 0, prompt_seconds_total: 0,
    tokens_predicted_total: 0, tokens_predicted_seconds_total: 0,
    spec_decode_num_draft_tokens_total: 0, spec_decode_num_accepted_tokens_total: 0,
    spec_decode_num_drafts_total: 0,
  }, {
    prompt_tokens_total: 100, prompt_seconds_total: 2,
    tokens_predicted_total: 200, tokens_predicted_seconds_total: 4,
    spec_decode_num_draft_tokens_total: 100, spec_decode_num_accepted_tokens_total: 75,
    spec_decode_num_drafts_total: 25,
  }, []);
  assert.deepEqual(stats.modelStats, {
    prefill: 50, gen: 50, "session-avg": 50, reasoning: "none",
    "draft-accepted-p": 75, "draft-accepted-tok": 3,
  });
  assert.equal(stats.modelConfig.model, "qwen3.5-9b-gen");
  assert.equal(stats.modelConfig.ctx, 131072);
  assert.deepEqual(stats.errors, []);

  // Missing counters and failed props yield nulls, never throws or estimates.
  const empty = buildServerStats(null, {}, {}, ["props: boom"]);
  assert.deepEqual(empty.modelStats, {
    prefill: null, gen: null, "session-avg": null, reasoning: null,
    "draft-accepted-p": null, "draft-accepted-tok": null,
  });
  assert.equal(empty.modelConfig.ctx, null);
  assert.deepEqual(empty.errors, ["props: boom"]);
});

test("leaves OpenAI-compatible sampling at provider defaults unless thinking max is requested", () => {
  assert.deepEqual(openAiThinkingOptions(false), {});
  assert.deepEqual(openAiThinkingOptions(true), { reasoning_effort: "max" });
});

test("resolves Bedrock max thinking from Pi model metadata", () => {
  const active = { id: "anthropic.claude-opus-4-8", provider: "amazon-bedrock", api: "bedrock-converse-stream", reasoning: true, thinkingLevelMap: { max: "max" } };
  assert.deepEqual(resolveBenchmarkModel({ model: active }, active.id), { model: active, source: "active-context" });
  assert.deepEqual(resolveBenchmarkModel({ getScopedModels: () => [{ model: active }] }, `amazon-bedrock/${active.id}`), { model: active, source: "scoped-model" });
  assert.deepEqual(resolveThinkingMode({ kind: "bedrock" }, active, true), {
    requested: "max", effective: "pi-bedrock-reasoning", level: "max",
  });
  assert.throws(() => resolveThinkingMode({ kind: "bedrock" }, { ...active, thinkingLevelMap: {} }, true), /does not advertise max thinking/);
});

test("writes artifacts into the directory it is given, not the harness cwd", () => {
  assert.equal(artifactFileName("global.openai.gpt-5.6-terra", "test-all", "max", new Date("2026-08-23T12:00:00Z")), "simplebench--test-all-global.openai.gpt-5.6-terra-max-2026-08-23T12-00-00Z.json");
  assert.equal(artifactFileName("global.openai.gpt-5.6-terra", "baseline", "default", new Date("2026-08-23T12:00:00Z")), "simplebench--3ptest-global.openai.gpt-5.6-terra-default-2026-08-23T12-00-00Z.json");
  const cwd = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "simplebench-test-"));
  try {
    // The writer takes the session directory explicitly, so launching the harness somewhere else
    // cannot move the artifact out of the project the user is in.
    process.chdir(cwd);
    const output = writeArtifact({ schemaVersion: 1, benchmark: { name: "opl-simplebench", model: "test/model", provider: "test", providerKind: "test", thinking: { requested: "default", effective: "provider-default", level: null, modelMetadataSource: null }, startedAt: "", finishedAt: "", wallTimeMs: 0, artifactEnabled: true }, tests: [], summary: {} }, temp);
    const artifact = JSON.parse(fs.readFileSync(output, "utf8"));
    assert.equal(fs.realpathSync(path.dirname(output)), fs.realpathSync(temp));
    assert.equal(artifact.benchmark.model, "test/model");
    assert.deepEqual(artifact.benchmark.thinking, { requested: "default", effective: "provider-default", level: null, modelMetadataSource: null });
  } finally {
    process.chdir(cwd);
    fs.rmSync(temp, { recursive: true });
  }
});

test("writes test-all research artifacts into a result bundle", () => {
  const cwd = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "simplebench-bundle-"));
  const artifact = { schemaVersion: 1 as const, benchmark: { name: "opl-simplebench" as const, suite: "test-all" as const, model: "test/model", provider: "test", providerKind: "test", thinking: { requested: "default" as const, effective: "provider-default" as const, level: null, modelMetadataSource: null }, startedAt: "", finishedAt: "", wallTimeMs: 0, artifactEnabled: true }, tests: [], summary: {} };
  try {
    process.chdir(temp);
    const bundle = writeArtifactBundle(artifact, { "research.md": "# Sources", "page.html": "<main>Page</main>" }, temp);
    assert.equal(fs.existsSync(path.join(bundle, "result.json")), true);
    assert.equal(fs.readFileSync(path.join(bundle, "research.md"), "utf8"), "# Sources");
    assert.equal(fs.readFileSync(path.join(bundle, "page.html"), "utf8"), "<main>Page</main>");
  } finally {
    process.chdir(cwd);
    fs.rmSync(temp, { recursive: true });
  }
});

test("does not overwrite an artifact created within the same second", () => {
  const cwd = process.cwd();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "simplebench-artifact-"));
  const artifact = { schemaVersion: 1 as const, benchmark: { name: "opl-simplebench" as const, model: "test/model", provider: "test", providerKind: "test", thinking: { requested: "default" as const, effective: "provider-default" as const, level: null, modelMetadataSource: null }, startedAt: "", finishedAt: "", wallTimeMs: 0, artifactEnabled: true }, tests: [], summary: {} };
  try {
    process.chdir(cwd);
    assert.notEqual(writeArtifact(artifact, temp), writeArtifact(artifact, temp));
  } finally {
    process.chdir(cwd);
    fs.rmSync(temp, { recursive: true });
  }
});

test("keeps benchmark fixtures and extracted scorer available to the runner", () => {
  assert.equal(REASONING_TESTS.length, 20);
  assert.match(MULTISTEP_INSTRUCTION, /only this JSON object/);
  assert.deepEqual(scoreReasoning("The snail climbs.\n8", "8"), {
    answer: "8", extractionMethod: "final-line", matchedWords: [], score: "STRONG", pass: true,
  });
});

test("requires the exact JSON-only instruction contract", () => {
  assert.equal(isValidInstructionOutput('{"operation":"status","requestId":"bench-42","ok":true}'), true);
  assert.equal(isValidInstructionOutput('```json\n{"operation":"status","requestId":"bench-42","ok":true}\n```'), false);
  assert.equal(isValidInstructionOutput('{"operation":"status","requestId":"bench-42","ok":true,"extra":false}'), false);
  assert.equal(isValidInstructionOutput('{"operation":"status","requestId":"other","ok":true}'), false);
});

test("uses the pass property consumed by the reasoning runner", () => {
  assert.equal(scoreReasoning("It reaches the top.\n8", "8").pass, true);
});

test("matches numeric answers as the last number on any line, skipping trailing remnants", () => {
  // Trailing bare-number remnant after a correct sentence → PASS (thinking-template noise).
  assert.equal(scoreReasoning("The ball costs 5 cents.\n10", "5").pass, true);
  // Trailing wrong number treated as a remnant when an earlier line ends with the expected value.
  assert.equal(scoreReasoning("The answer is 8.\n7", "8").pass, true);
  // A wrong final line must still fail when no earlier line carries the expected value.
  assert.equal(scoreReasoning("The answer is 9.\n7", "8").pass, false);
  // Rejecting the expected value in prose (last numeric on the line is 10) still fails.
  assert.equal(scoreReasoning("5 is wrong, the ball is 10.", "5").pass, false);
  // Word answers keep strict final-line matching.
  assert.equal(scoreReasoning("West is a possibility.\nSouth", "west").pass, false);
  assert.equal(scoreReasoning("Working:\nWEST.", "west").pass, true);
  // A naked numeric final line is the usual case and still passes.
  assert.equal(scoreReasoning("The snail climbs.\n8", "8").pass, true);
});

test("uses closed-answer reasoning fixtures", () => {
  const rooster = REASONING_TESTS.find(test => test.name === "commonsense");
  const code = REASONING_TESTS.find(test => test.name === "code_simplify");
  const analogy = REASONING_TESTS.find(test => test.name === "analogy_2");
  const syllogism = REASONING_TESTS.find(test => test.name === "syllogism");
  const social = REASONING_TESTS.find(test => test.name === "social_1");
  const chain = REASONING_TESTS.find(test => test.name === "if_then_chain");
  const bowlingBall = REASONING_TESTS.find(test => test.name === "physics_1");
  const dolphins = REASONING_TESTS.find(test => test.name === "animals_1");
  assert.match(rooster?.prompt ?? "", /exact answer on your final line/);
  assert.equal(rooster?.expectedAnswer, "no");
  assert.match(code?.prompt ?? "", /exact answer on your final line/);
  assert.equal(code?.expectedAnswer, "15");
  assert.equal(syllogism?.expectedAnswer, "warm-blooded");
  assert.match(syllogism?.prompt ?? "", /Answer exactly: warm-blooded/i);
  assert.equal(chain?.expectedAnswer, "grass grows");
  assert.match(chain?.prompt ?? "", /Answer exactly: grass grows/i);
  assert.equal(analogy?.expectedAnswer, "10");
  assert.match(analogy?.prompt ?? "", /3 is to 6 as 5 is to/i);
  assert.match(social?.prompt ?? "", /polite or rude/i);
  assert.equal(bowlingBall?.expectedAnswer, "bowling ball");
  assert.match(bowlingBall?.prompt ?? "", /Answer exactly: bowling ball or tennis ball/i);
  assert.equal(dolphins?.expectedAnswer, "water");
  assert.match(dolphins?.prompt ?? "", /Answer exactly: water or land/i);
  assert.equal(scoreReasoning("Shoe", analogy?.expectedAnswer ?? "").pass, false);
  assert.equal(scoreReasoning("That premise is not possible.", "no").pass, false);
});

test("labels strict closed-answer output as a contract instead of general reasoning", () => {
  const output = renderSummary("test", { score: "STRONG", passed: 20, total: 20 }, { score: "STRONG", passed: true, output: "{}" }, { score: "STRONG", passed: true, calls: [], response: "done" }, null, { requests: 1, toolCalls: 0, latency: { averageMs: 1, p95Ms: 1 } });
  assert.match(output, /Closed-answer contract: STRONG \(20\/20\)/);
  assert.doesNotMatch(output, /Reasoning: STRONG/);
});

test("compares normalized exact final answers", () => {
  assert.equal(scoreReasoning("WEST.", "west").answer, "west");
  assert.equal(scoreReasoning("east", "east").pass, true);
  assert.equal(scoreReasoning("w", "west").pass, false);
  assert.equal(scoreReasoning("south", "west").pass, false);
});

test("extracts OpenAI, Bedrock, and Ollama authoritative usage", () => {
  assert.deepEqual(usageFromRaw({ usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } }), { inputTokens: 5, outputTokens: 10, totalTokens: 15, outputTokensPerSecond: null });
  assert.deepEqual(usageFromRaw({ usage: { inputTokens: 4, outputTokens: 8, totalTokens: 12 } }), { inputTokens: 4, outputTokens: 8, totalTokens: 12, outputTokensPerSecond: null });
  assert.deepEqual(usageFromRaw({ prompt_eval_count: 3, eval_count: 6, eval_duration: 2_000_000_000 }), { inputTokens: 3, outputTokens: 6, totalTokens: 9, outputTokensPerSecond: 3 });
});

test("keeps tool-only Ollama responses and accumulates multi-turn metrics", () => {
  assert.equal(hasOllamaAssistantOutput("", "", [{ function: { name: "list_files" } }]), true);
  assert.equal(hasOllamaAssistantOutput("", "", []), false);
  const merged = mergeRequestMetrics([
    metricsFromChat({ elapsedMs: 10, raw: { usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }, toolCalls: [{ function: { name: "list_files" } }] }),
    metricsFromChat({ elapsedMs: 20, raw: { usage: { prompt_tokens: 8, completion_tokens: 11, total_tokens: 19 } } }),
  ]);
  assert.deepEqual(merged, { ...merged, requestCount: 2, wallTimeMs: 30, inputTokens: 13, outputTokens: 18, totalTokens: 31, toolCalls: [{ name: "list_files", arguments: undefined }] });
});

test("renders an instruction-score line", () => {
  assert.match(formatInstructionScore({ pass: true, score: "STRONG", schemaValid: true }), /Instruction following: STRONG \(schema valid\)/);
  assert.match(formatInstructionScore({ pass: false, score: "FAIL", schemaValid: false }), /Instruction following: FAIL \(schema invalid\)/);
});

test("includes coding-lite as a recommendation category when present", () => {
  assert.deepEqual(recommendation("MODERATE", true, true, { passed: 4, total: 6 }), { label: "GOOD", passed: 4, total: 4 });
  assert.deepEqual(recommendation("MODERATE", true, true, { passed: 0, total: 6 }), { label: "USABLE", passed: 3, total: 4 });
});

test("scores standalone coding-lite runs independently", () => {
  assert.deepEqual(codingRecommendation(6, 6), { label: "STRONG", passed: 6, total: 6 });
  assert.deepEqual(codingRecommendation(4, 6), { label: "GOOD", passed: 4, total: 6 });
  assert.deepEqual(codingRecommendation(2, 6), { label: "USABLE", passed: 2, total: 6 });
});

test("aggregates complete request metrics without treating unavailable tokens as zero", () => {
  const first = metricsFromChat({ elapsedMs: 10, raw: { usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } }, requestCount: 2, retryCount: 1, startedAt: "a", finishedAt: "b" });
  const second = { ...emptyMetrics(), wallTimeMs: 30, timeToAnswerMs: 30, toolCalls: [{ name: "calculate", arguments: { expression: "15*24" } }] };
  const aggregate = aggregateMetrics([
    { id: "one", kind: "reasoning" as const, prompt: "", response: "", score: "STRONG", passed: true, error: null, metrics: first },
    { id: "two", kind: "tools" as const, prompt: "", response: "", score: "ERROR", passed: false, error: "failed", metrics: second },
  ]);
  assert.deepEqual(aggregate.requests, { total: 3, successful: 1, failed: 1, retries: 1 });
  assert.deepEqual(aggregate.toolCalls, { total: 1, byName: { calculate: 1 } });
  assert.equal(aggregate.totalTokens, null);
  assert.equal(aggregate.latency.averageMs, 20);
});

test("builds strict llama-server tool-result history with matching IDs", () => {
  const messages = buildToolContinuationMessages(
    [{ role: "system", content: "Use tools." }, { role: "user", content: "Get Tokyo weather and calculate 15*24." }],
    "",
    [
      { id: "weather01", function: { name: "get_weather", arguments: { location: "Tokyo" } } },
      { function: { name: "calculate", arguments: { expression: "15*24" } } },
    ],
    ["Tokyo: clear, 22C", "360"],
  );

  assert.equal(messages.length, 5);
  assert.deepEqual(messages[2], {
    role: "assistant", content: "", tool_calls: [
      { id: "weather01", function: { name: "get_weather", arguments: { location: "Tokyo" } } },
      { id: "toolcall2", function: { name: "calculate", arguments: { expression: "15*24" } } },
    ],
  });
  assert.deepEqual(messages.slice(3), [
    { role: "tool", tool_call_id: "weather01", content: "Tokyo: clear, 22C" },
    { role: "tool", tool_call_id: "toolcall2", content: "360" },
  ]);
  assert.equal(messages.some(message => message.role === "user" && message.content.includes("Tokyo: clear")), false);
});

test("completes the baseline tool loop with strict llama-server message roles", async () => {
  let turns = 0;
  const result = await createBenchmark().testToolUsageExtended(async (_model, messages, options) => {
    turns += 1;
    if (turns === 1) {
      assert.equal((options?.tools as unknown[])?.length, 2);
      return { content: "", elapsedMs: 1, toolCalls: [
        { id: "weather01", function: { name: "get_weather", arguments: { location: "Tokyo" } } },
        { id: "calc00001", function: { name: "calculate", arguments: { expression: "15*24" } } },
      ] };
    }
    assert.equal((options?.tools as unknown[])?.length, 2);
    assert.equal(messages[2].role, "assistant");
    assert.equal(messages[2].tool_calls?.length, 2);
    assert.deepEqual(messages.slice(3).map(message => message.role), ["tool", "tool"]);
    assert.deepEqual(messages.slice(3).map(message => message.tool_call_id), ["weather01", "calc00001"]);
    return { content: "Tokyo is clear and 22C. 15 multiplied by 24 is 360.", elapsedMs: 1 };
  }, "strict-local-model");
  assert.equal(turns, 2);
  assert.equal(result.score, "STRONG");
  assert.equal(result.pass, true);
});

test("does not pass a partial tool trace when continuation is unavailable", async () => {
  const result = await createBenchmark().testToolUsageExtended(async () => ({
    content: "", elapsedMs: 1, toolCalls: [{ function: { name: "get_weather", arguments: { location: "Tokyo" } } }],
  }), "single-turn-model", false);
  assert.equal(result.pass, false);
});

test("defines deterministic grounded research source cards", () => {
  assert.equal(GROUNDED_URBAN_TREES_FIXTURE.sources.map(source => source.id).join(","), "S1,S2,S3");
  assert.deepEqual(GROUNDED_URBAN_TREES_FIXTURE.claims.map(claim => claim.sourceId), ["S1", "S1", "S2"]);
});

test("requires each grounded research claim to cite its supporting source", () => {
  const valid = `## Findings
- Tree canopy reduces direct solar exposure on streets. [S1]
- Shaded pavement has lower surface temperatures. [S1]
- Tree canopies intercept some rainfall before it reaches the ground. [S2]
## Sources
- [S1](https://research.fixture/S1)
- [S2](https://research.fixture/S2)`;
  assert.equal(verifyGroundedResearch(valid, GROUNDED_URBAN_TREES_FIXTURE).passed, true);
  assert.equal(verifyGroundedResearch(valid.replace("[S2]", "[S3]"), GROUNDED_URBAN_TREES_FIXTURE).passed, false);
  assert.equal(verifyGroundedResearch(valid.replace("[S2]", "[SX]"), GROUNDED_URBAN_TREES_FIXTURE).passed, false);
  assert.equal(verifyGroundedResearch(valid.replace("- Shaded pavement has lower surface temperatures. [S1]\n", ""), GROUNDED_URBAN_TREES_FIXTURE).passed, false);
});

test("accepts explicitly disabled shadows in grounded research HTML", () => {
  const html = '<html><head><meta name="viewport"></head><body><main style="box-shadow: none"></main></body></html>';
  assert.equal(isMinimalistResearchHtml(html), true);
  assert.equal(isMinimalistResearchHtml(html.replace("none", "0 2px 4px #000")), false);
});

test("states the exact grounded research source-link syntax", () => {
  assert.match(GROUNDED_RESEARCH_TASK_PROMPT, /- \[S1\]\(https:\/\/research\.fixture\/S1\)/);
});

test("makes research, citations, and minimalist UI requirements explicit", () => {
  assert.match(RESEARCH_TASK_PROMPT, /web_search/);
  assert.match(RESEARCH_TASK_PROMPT, /read_skill/);
  assert.match(RESEARCH_TASK_PROMPT, /## Sources/);
  assert.match(RESEARCH_TASK_PROMPT, /minimalist/i);
  assert.match(RESEARCH_TASK_PROMPT, /no gradients/i);
});

test("runs deterministic grounded research separately from live search", async () => {
  let turn = 0;
  const result = await runGroundedResearchTask(async () => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "web_search", arguments: '{"query":"urban trees"}' } }] };
    if (turn === 2) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "read_skill", arguments: "{}" } }, { function: { name: "write_file", arguments: JSON.stringify({ path: "research.md", content: "## Findings\n- Tree canopy reduces direct solar exposure on streets. [S1]\n- Shaded pavement has lower surface temperatures. [S1]\n- Tree canopies intercept some rainfall before it reaches the ground. [S2]\n## Sources\n- [S1](https://research.fixture/S1)\n- [S2](https://research.fixture/S2)" }) } }, { function: { name: "write_file", arguments: JSON.stringify({ path: "page.html", content: "<html><head><meta name=\"viewport\"></head><body><main></main></body></html>" }) } }] };
    return { content: "done", elapsedMs: 1 };
  }, "fixture-model");
  assert.equal(result.id, "research-grounded");
  assert.equal(result.passed, true);
});

test("runs fixture-backed research artifact workflow", async () => {
  let turn = 0;
  const progress: string[] = [];
  const result = await runResearchArtifactTask(async (_model, messages) => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "web_search", arguments: JSON.stringify({ query: "urban trees benefits" }) } }] };
    if (turn === 2) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "read_skill", arguments: "{}" } }, { function: { name: "write_file", arguments: JSON.stringify({ path: "research.md", content: "# Urban Trees\n\n## Sources\n\n[Source](https://example.com/trees)" }) } }, { function: { name: "write_file", arguments: JSON.stringify({ path: "page.html", content: "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width\"></head><body><main><h1>Urban Trees</h1><p>Research summary.</p></main></body></html>" }) } }] };
    return { content: "done", elapsedMs: 1 };
  }, "fixture-model", { search: async () => [{ title: "Trees", url: "https://example.com/trees", snippet: "Benefits" }], onProgress: message => progress.push(message) });
  assert.equal(result.score, "STRONG");
  assert.ok(progress.some(message => message.includes("research-artifact: agent turn 1")));
  assert.ok(progress.some(message => message.includes("research-artifact: web_search")));
  assert.equal(result.passed, true);
  assert.equal(result.files["research.md"].includes("https://example.com/trees"), true);
  assert.equal(result.files["page.html"].includes("<main>"), true);
});

test("defines six isolated coding-lite fixtures", () => {
  assert.equal(CODING_LITE_TASKS.length, 6);
  assert.equal(new Set(CODING_LITE_TASKS.map(task => task.id)).size, 6);
});

test("keeps coding-lite file operations inside the task directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "simplebench-coding-path-"));
  try {
    assert.equal(resolveCodingPath(root, "src/example.js"), path.join(root, "src/example.js"));
    assert.throws(() => resolveCodingPath(root, "../outside.js"), /outside the coding task/);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("runs public and hidden coding-lite verification independently", () => {
  const task = CODING_LITE_TASKS[0];
  const root = createCodingTaskDir(task);
  try {
    assert.equal(runCodingVerifier(task, root, "public").passed, false); // buggy code fails the aligned public test
    assert.equal(runCodingVerifier(task, root, "hidden").passed, false);
    fs.writeFileSync(path.join(root, "src", "sum.mjs"), "export function sumInclusive(start, end) { let total = 0; for (let value = start; value <= end; value += 1) total += value; return total; }\n");
    assert.equal(runCodingVerifier(task, root, "public").passed, true); // fixed code passes both
    assert.equal(runCodingVerifier(task, root, "hidden").passed, true);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("emits coding progress while the model turn is running", async () => {
  const progress: string[] = [];
  await runCodingTask(async () => ({ content: "finished", elapsedMs: 1 }), "test-model", CODING_LITE_TASKS[0], { onProgress: message => progress.push(message) });
  assert.ok(progress.some(message => message.includes("agent turn 1")));
});

test("continues coding-lite with assistant tool calls followed by tool results", async () => {
  let turn = 0;
  const result = await runCodingTask(async (_model, messages) => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "list_files", arguments: "{}" } }] };
    assert.equal(messages[2].role, "assistant");
    assert.equal(messages[2].tool_calls?.length, 1);
    assert.deepEqual(messages.slice(3).map(message => message.role), ["tool"]);
    assert.match(messages[3].content, /TOOL_RESULT list_files:/);
    assert.match(messages[3].tool_call_id || "", /^[A-Za-z0-9]{9}$/);
    return { content: "done", elapsedMs: 1 };
  }, "strict-local-model", CODING_LITE_TASKS[0]);
  assert.equal(turn, 2);
  assert.equal(result.turns, 2);
});

test("recovers from malformed coding-tool arguments and tracks every turn", async () => {
  let turn = 0;
  const result = await runCodingTask(async (_model, messages) => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, raw: { usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }, toolCalls: [{ function: { name: "read_file", arguments: "{" } }] };
    assert.match(messages.at(-1)?.content || "", /invalid JSON arguments/);
    return { content: "done", elapsedMs: 1, raw: { usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 } } };
  }, "test-model", CODING_LITE_TASKS[0]);
  assert.equal(turn, 2);
  assert.equal(result.metrics.requestCount, 2);
  assert.equal(result.metrics.outputTokens, 8);
  assert.equal(result.metrics.toolCalls[0]?.name, "read_file");
});

test("does not call failed public tests post-edit verification", async () => {
  let turn = 0;
  const result = await runCodingTask(async () => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "write_file", arguments: JSON.stringify({ path: "src/sum.mjs", content: "export const sumInclusive = () => 0;\n" }) } }] };
    return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "run_tests", arguments: "{}" } }] };
  }, "test-model", CODING_LITE_TASKS[0]);
  assert.equal(result.verifiedAfterEdit, false);
  assert.equal(result.passed, false); // broken code still fails regardless of the gate change
});

test("passes correct code even when run_tests is never called after the final edit", async () => {
  let turn = 0;
  const result = await runCodingTask(async () => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "write_file", arguments: JSON.stringify({ path: "src/sum.mjs", content: "export function sumInclusive(start, end) { let total = 0; for (let value = start; value <= end; value += 1) total += value; return total; }\n" }) } }] };
    return { content: "done", elapsedMs: 1 };
  }, "test-model", CODING_LITE_TASKS[0]);
  assert.equal(turn, 2);
  assert.equal(result.passed, true); // correctness-only gate: hidden tests green, no unrelated files
  assert.equal(result.verifiedAfterEdit, false); // self-verification is reported, not required
});

test("accepts canonical tool-arg variants in the chained tool test", async () => {
  let turns = 0;
  const result = await createBenchmark().testToolUsageExtended(async () => {
    turns += 1;
    if (turns === 1) return { content: "", elapsedMs: 1, toolCalls: [
      { function: { name: "get_weather", arguments: { location: "Tokyo, Japan" } } },
      { function: { name: "calculate", arguments: { expression: "15 × 24" } } },
    ] };
    return { content: "Tokyo is clear at 22C. 15 multiplied by 24 is 360.", elapsedMs: 1 };
  }, "canonical-model");
  assert.equal(turns, 2);
  assert.equal(result.score, "STRONG");
  assert.equal(result.pass, true);
});

test("returns recoverable errors when a coding agent searches a missing path", async () => {
  let turn = 0;
  const result = await runCodingTask(async (_model, _messages, _options) => {
    turn += 1;
    if (turn === 1) return { content: "", elapsedMs: 1, toolCalls: [{ function: { name: "search_files", arguments: JSON.stringify({ query: "format", path: "test" }) } }] };
    return { content: "done", elapsedMs: 1 };
  }, "test-model", CODING_LITE_TASKS.find(task => task.id === "safe-refactor")!);
  assert.equal(result.turns, 2);
  assert.ok(!result.error?.includes("ENOENT"));
});

// --- Phase 2 / P1-4: AWS credential resolution ---------------------------------

test("aws: profile names with shell metacharacters are refused", async () => {
  let calls = 0;
  const runner = async () => { calls++; return { stdout: "{}" }; };
  for (const prof of ["default; touch /tmp/pwned", "prod$(id)", "a`whoami`", "-credential", "--profile=x"]) {
    assert.equal(await resolveAwsCredentials({ env: { AWS_PROFILE: prof }, runner }), null, prof);
  }
  assert.equal(calls, 0, "an invalid profile must never reach the CLI");
  // An empty AWS_PROFILE is treated as unset, so the CLI is asked for "default".
  assert.equal(await resolveAwsCredentials({ env: { AWS_PROFILE: "" }, runner }), null);
  assert.equal(calls, 1);
});

test("aws: valid profile runs argv, never a shell string", async () => {
  let seen: { file: string; args: string[] } | undefined;
  const runner = async (cmd: { file: string; args: string[] }) => {
    seen = cmd;
    return { stdout: JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S", SessionToken: "T" }) };
  };
  const creds = await resolveAwsCredentials({ env: {}, runner });
  assert.deepEqual(seen, { file: "aws", args: ["configure", "export-credentials", "--profile", "default"] });
  assert.deepEqual(creds, { accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" });
});

test("aws: env credentials win, and a CLI failure resolves to null instead of throwing", async () => {
  const env = { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" };
  assert.deepEqual(
    await resolveAwsCredentials({ env, runner: async () => { throw new Error("unused"); } }),
    { accessKeyId: "K", secretAccessKey: "S", sessionToken: undefined },
  );
  assert.equal(await resolveAwsCredentials({ env: {}, runner: async () => { throw new Error("aws: command not found"); } }), null);
  assert.equal(await resolveAwsCredentials({ env: {}, runner: async () => ({ stdout: "not json" }) }), null);
});

// --- Phase 2 / P1-3: environment of model-authored code ------------------------

test("exec env: credentials and agent paths are not inherited, runtime basics are", () => {
  const scrubbed = scrubbedEnv({
    PATH: "/usr/bin", HOME: "/home/u", TMPDIR: "/tmp/x", LANG: "en_US.UTF-8", TZ: "UTC", TERM: "xterm-256color",
    ANTHROPIC_API_KEY: "sk-secret", AWS_ACCESS_KEY_ID: "ak", AWS_SECRET_ACCESS_KEY: "aws",
    GH_TOKEN: "gh", OPENAI_API_KEY: "o", PI_CODING_AGENT_DIR: "/agent", PI_AGENT_DIR: "/agent",
    NODE_OPTIONS: "--require /evil.js", NODE_PATH: "/evil", PWD: "/elsewhere", OLDMULTI: "a\0b",
  });
  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.HOME, "/home/u");
  assert.equal(scrubbed.TMPDIR, "/tmp/x");
  assert.equal(scrubbed.TZ, "UTC");
  for (const key of ["ANTHROPIC_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GH_TOKEN",
    "OPENAI_API_KEY", "PI_CODING_AGENT_DIR", "PI_AGENT_DIR", "NODE_OPTIONS", "NODE_PATH", "PWD", "OLDMULTI"]) {
    assert.ok(!(key in scrubbed), key);
  }
});

test("coding verifier: model-authored code and its children see only the allowlisted environment", () => {
  const task: CodingTaskFixture = {
    id: "env-probe",
    prompt: "",
    files: {},
    allowedFiles: [],
    verify: () => `const { spawnSync } = require('node:child_process');
      const nested = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(Object.keys(process.env).sort()))'], { encoding: 'utf8' });
      console.log(JSON.stringify({ self: Object.keys(process.env).sort(), nested: JSON.parse(nested.stdout) }));`,
  };
  const result = runCodingVerifier(task, createCodingTaskDir(task), "public");
  assert.ok(result.passed, `probe must run cleanly, got: ${result.output}`);
  const { self, nested } = JSON.parse(result.output) as { self: string[]; nested: string[] };
  const allowed = new Set(INHERITED_KEYS);
  assert.deepEqual(self.filter((key) => !allowed.has(key)), [], `verifier inherited: ${self.filter((key) => !allowed.has(key)).join(", ")}`);
  assert.deepEqual(nested.filter((key) => !allowed.has(key)), [], `nested child inherited: ${nested.filter((key) => !allowed.has(key)).join(", ")}`);
  assert.ok(self.includes("PATH") && nested.includes("PATH"), "PATH must survive so the verifier can run node");
});

test("exec env: an inherited environment really does expose the canary (control)", () => {
  const probe = `console.log(process.env.SB_PHASE2_CANARY ? 'leak' : 'clean');`;
  const base = { ...process.env, SB_PHASE2_CANARY: "control" } as NodeJS.ProcessEnv;
  const inherited = spawnSync(process.execPath, ["--eval", probe], { encoding: "utf8", env: base });
  assert.equal(inherited.stdout.trim(), "leak", "the control must be visible to an inheriting child");
  const scrubbed = spawnSync(process.execPath, ["--eval", probe], { encoding: "utf8", env: scrubbedEnv(base) });
  assert.equal(scrubbed.stdout.trim(), "clean", "scrubbing must remove it");
});

// --- Phase 2 / P3: model-facing tool schema ------------------------------------

test("simplebench tool: the model-facing schema is TypeBox with every field optional", async () => {
  const tools: any[] = [];
  const extension = (await import("../extensions/opl-simplebench/index")).default;
  extension({ registerTool: (t: any) => tools.push(t), registerCommand: () => {}, sendMessage: () => {} } as any);
  const tool = tools.find((entry) => entry.name === "simplebench");
  assert.ok(tool, "the simplebench tool must be registered");
  const schema: any = tool.parameters;
  assert.equal(schema.type, "object");
  assert.equal(schema.required, undefined, "every parameter is optional");
  assert.equal(schema.properties.model.type, "string");
  assert.equal(schema.properties.coding_lite.type, "boolean");
  assert.ok(Value.Check(schema, {}));
  assert.ok(Value.Check(schema, { model: "qwen3", coding_lite: true }));
  assert.ok(!Value.Check(schema, { model: 5 }), "a non-string model must be rejected");
  assert.ok(!Value.Check(schema, { coding_lite: "yes" }), "a non-boolean flag must be rejected");
});

test("truncate never splits a surrogate pair", async () => {
  const { truncate } = await import("../extensions/opl-simplebench/util/format");
  assert.equal(truncate("a😀bc", 2), "a...");
  assert.ok(truncate("a😀bc", 2).isWellFormed());
  assert.equal(truncate("short", 10), "short");
});

// --- Provider credential resolution ------------------------------------------

/**
 * Run one case with a throwaway agent directory. `auth.json` values are config values:
 * Pi resolves `!command` and `$VAR` references (and OAuth logins) before a provider sees
 * them, so a test fixture here holds the reference text, not a usable key.
 */
async function withStoredAuth(entries: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const prev = process.env.PI_CODING_AGENT_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opl-simplebench-auth-"));
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(entries));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const emptyModelsJson = { providers: {} };

for (const [provider, config, url] of [
  ["openrouter", { apiKey: "fixture-key" }, "https://openrouter.ai/api/v1/chat/completions"],
  ["local-proxy", { api: "openai-completions", baseUrl: "http://127.0.0.1:9417/v1", apiKey: "fixture-key" }, "http://127.0.0.1:9417/v1/chat/completions"],
  ["custom-ollama", { api: "ollama", baseUrl: "http://127.0.0.1:9418/v1", apiKey: "fixture-key" }, "http://127.0.0.1:9418/api/chat"],
] as const) {
  test(`benchmark requests for ${provider} use the selected endpoint and credential`, async () => {
    await withStoredAuth({}, async () => {
      const cwd = process.env.PI_CODING_AGENT_DIR!;
      fs.mkdirSync(path.join(cwd, "configs"));
      fs.writeFileSync(path.join(cwd, "configs", "opl-simplebench.json"), '{"testDelayMs":0}');
      fs.writeFileSync(path.join(cwd, "models.json"), JSON.stringify({ providers: { [provider]: config } }));
      const requests: [string, string | null][] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        requests.push([String(input), new Headers(init?.headers).get("Authorization")]);
        return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }], message: { content: "{}" }, done: true }) + "\n");
      }) as typeof fetch;
      try {
        await createBenchmark().testModel("fixture", { cwd, model: { provider, id: "fixture" } }, { allModels: false, writeArtifact: false });
        assert.ok(requests.length > 1);
        assert.deepEqual([...new Set(requests.map(request => JSON.stringify(request)))], [JSON.stringify([url, "Bearer fixture-key"])]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
}

test("benchmark refuses a selected provider without a supported endpoint", async () => {
  await withStoredAuth({}, async () => {
    const cwd = process.env.PI_CODING_AGENT_DIR!;
    fs.mkdirSync(path.join(cwd, "configs"));
    fs.writeFileSync(path.join(cwd, "configs", "opl-simplebench.json"), '{"testDelayMs":0}');
    fs.writeFileSync(path.join(cwd, "models.json"), '{"providers":{"unknown-proxy":{"apiKey":"fixture-key"},"unknown-native":{"api":"ollama","apiKey":"fixture-key"}}}');
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => { requests++; throw new Error("unexpected request"); }) as typeof fetch;
    try {
      const bench = createBenchmark();
      for (const provider of ["unknown-proxy", "unknown-native"]) {
        await assert.rejects(bench.testModel("fixture", { cwd, model: { provider, id: "fixture" } }, { allModels: false, writeArtifact: false }), new RegExp(`${provider}.*endpoint`, "i"));
      }
      assert.equal(requests, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("the default Ollama URL preserves an explicitly configured HTTPS scheme", async () => {
  await withStoredAuth({}, async () => {
    const previous = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = "https://ollama.example.test:8443";
    try {
      assert.equal(getOllamaBaseUrl(), "https://ollama.example.test:8443");
    } finally {
      if (previous === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = previous;
    }
  });
});

test("stored credentials are resolved by Pi instead of sent as reference text", async () => {
  await withStoredAuth({ openrouter: { type: "api_key", key: "!op read op://private/openrouter" } }, async () => {
    const seen: unknown[] = [];
    const ctx = {
      model: { provider: "openrouter", id: "openai/gpt-5" },
      modelRegistry: {
        getApiKeyAndHeaders: async (model: unknown) => {
          seen.push(model);
          return { ok: true, apiKey: "sk-resolved" };
        },
      },
    };
    const info = await detectProvider(ctx, emptyModelsJson);
    assert.equal(info.apiKey, "sk-resolved", "the benchmark must send the resolved key, not the reference text");
    assert.deepEqual(seen, [ctx.model], "Pi must resolve the selected model's own credential");
  });
});

test("a stored entry without a literal key resolves through Pi too", async () => {
  await withStoredAuth({ anthropic: { type: "oauth", access: "stored-access-token" } }, async () => {
    const ctx = {
      model: { provider: "anthropic", id: "claude-sonnet-5" },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "oauth-access-token" }) },
    };
    const info = await detectProvider(ctx, emptyModelsJson);
    assert.equal(info.apiKey, "oauth-access-token", "an OAuth login has no auth.json key to read, so the host answer is the only key");
  });
});

test("a failed host resolution never sends the reference text as a key", async () => {
  await withStoredAuth({ openrouter: { type: "api_key", key: "!exit 1" } }, async () => {
    const failing = { model: { provider: "openrouter", id: "x" }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false, error: "stored key did not resolve" }) } };
    assert.equal((await detectProvider(failing, emptyModelsJson)).apiKey, "");

    const throwing = { model: { provider: "openrouter", id: "x" }, modelRegistry: { getApiKeyAndHeaders: async () => { throw new Error("no auth store"); } } };
    assert.equal((await detectProvider(throwing, emptyModelsJson)).apiKey, "!exit 1", "an unavailable resolver falls back to the raw read");
  });
});

test("a context without a registry keeps the raw auth.json read", async () => {
  await withStoredAuth({ openrouter: { type: "api_key", key: "sk-literal" } }, async () => {
    const info = await detectProvider({ model: { provider: "openrouter", id: "x" } }, emptyModelsJson);
    assert.equal(info.apiKey, "sk-literal", "programmatic runs without a host context must not lose their key");
  });
});

test("configured and environment keys still outrank the stored credential", async () => {
  await withStoredAuth({ openrouter: { type: "api_key", key: "!slow-command" } }, async () => {
    let resolved = 0;
    const ctx = {
      model: { provider: "openrouter", id: "x" },
      modelRegistry: { getApiKeyAndHeaders: async () => { resolved += 1; return { ok: true, apiKey: "host-key" }; } },
    };
    const previous = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "env-key";
    try {
      assert.equal((await detectProvider(ctx, emptyModelsJson)).apiKey, "env-key");
    } finally {
      if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previous;
    }
    assert.equal(resolved, 0, "the host resolver must not run when an environment key exists");

    const previousConfigKey = process.env.SB_MODELS_JSON_KEY;
    process.env.SB_MODELS_JSON_KEY = "config-key";
    try {
      const configured = { providers: { openrouter: { apiKey: "$SB_MODELS_JSON_KEY" } } };
      assert.equal((await detectProvider(ctx, configured)).apiKey, "config-key");
    } finally {
      if (previousConfigKey === undefined) delete process.env.SB_MODELS_JSON_KEY;
      else process.env.SB_MODELS_JSON_KEY = previousConfigKey;
    }
    assert.equal(resolved, 0, "models.json remains the highest-precedence source");
  });
});
