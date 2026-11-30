import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";

const names = new Set(["opl-browser", "opl-configurator", "opl-footer", "opl-guardian", "opl-init", "opl-input", "opl-modes", "opl-questionnaire", "opl-relay", "opl-todo", "opl-webaccess", "opl-simplebench", "opl-ctxtrim"]);
const extension = process.env.OPL_EXTENSION;
assert.ok(extension && names.has(extension), `OPL_EXTENSION must name a known extension; got ${extension || "(unset)"}`);

test(`bundles ${extension} extension entrypoint`, () => {
  const config = `configs/${extension}.json`;
  if (existsSync(config)) JSON.parse(readFileSync(config, "utf8"));

  if (extension === "opl-init") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.doesNotMatch(source, /sendUserMessage/, "the refinement path never injects a user turn");
    assert.match(source, /streamSimple/, "refinement goes through modelRegistry");
    assert.match(source, /await ctx\.reload\(\)/, "context reloads after a successful write");
    assert.doesNotMatch(source, /deliverAs/);
    assert.match(source, /buildGuide/);
    assert.match(source, /GUIDE_SCHEMA_VERSION/);
    assert.match(source, /MAX_EVIDENCE_BYTES/);
    assert.match(source, /pnpm-workspace\.yaml/);
    assert.match(source, /MAX_DIR_ENTRIES/);
    assert.match(source, /tree truncated at/);
  }

  if (extension === "opl-configurator") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.match(source, /registerCommand\("configurator"/);
  }

  if (extension === "opl-footer") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.doesNotMatch(source, /registerCommand\("configure-opl"/, "the command moved to opl-configurator");
    assert.match(source, /registerFooterConfiguratorTab/, "the footer publishes a configurator tab");
  }

  if (extension === "opl-guardian") {
    JSON.parse(readFileSync("configs/opl-guardian.json.sample", "utf8"));
  }

  if (extension === "opl-simplebench") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.match(source, /parameters: Type\.Object\(/, "the model-facing schema must be TypeBox");
    assert.doesNotMatch(source, /require\("node:/, "an ESM module must not call require()");
    assert.doesNotMatch(source, /\} as any,/, "tool parameters must not be an untyped literal");
  }

  if (extension === "opl-modes") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.match(source, /executeHandoffAllowed/);
    assert.match(source, /withPlanComplete/);
  }

  if (extension === "opl-relay") {
    const source = readFileSync(`extensions/${extension}/index.ts`, "utf8");
    assert.match(source, /streamSimple/, "delegation goes through the host model registry");
    assert.doesNotMatch(source, /auth\.json/, "credentials resolve through Pi, never a raw credential read");
    assert.match(source, /parameters: Type\.Object\(/, "the model-facing schema must be TypeBox");
    assert.match(source, /Type\.Literal\("vision"\)/, "v1 exposes the vision route");
  }

  const result = spawnSync("bun", [
    "build", "--bundle", "--target=node", `extensions/${extension}/index.ts`,
    "--external", "@earendil-works/pi-coding-agent",
    "--external", "@earendil-works/pi-tui",
    "--external", "@earendil-works/pi-ai",
    "--external", "typebox",
    "--external", "turndown",
    "--external", "linkedom",
    "--external", "@mozilla/readability",
    "--external", "unpdf",
    "--external", "playwright",
    "--outfile", `/tmp/${extension}.js`,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
