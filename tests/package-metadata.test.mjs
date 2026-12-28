import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "bun:test";

const ROOT = new URL("..", import.meta.url).pathname;
const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const nested = ["opl-browser", "opl-webaccess"];

// Two extensions carry their own package.json so CI can audit their runtime deps separately.
// They are not published, and drift silently: stale versions, a `main` that points at a file
// that never exists, an `npm test` stub that only errors (AGENTS.md has to warn people away
// from it), and an ISC license inherited from `npm init`. This pins the shape.
// Their versions are deliberately NOT the release version of the collection: browser and
// webaccess keep their own line (decided 2026-10-08), because their behaviour changes at a
// different cadence from the rest of the repo.
test("nested extension manifests keep their own version line", () => {
	for (const name of nested) {
		const manifest = JSON.parse(readFileSync(join(ROOT, "extensions", name, "package.json"), "utf8"));
		assert.equal(manifest.name, name, "name must match the extension directory");
		assert.match(manifest.version, /^\d+\.\d+\.\d+$/, `${name} needs a concrete semver`);
		assert.notEqual(
			manifest.version,
			root.version,
			`${name} must not mirror the collection version; it carries its own line`,
		);
		assert.equal(manifest.private, true, `${name} is not published on its own`);
		assert.equal(manifest.license, root.license, `${name} license must match the root`);
		assert.ok(!("main" in manifest), `${name} has no built index.js; pi discovers extensions/*/index.ts`);
		assert.ok(!("scripts" in manifest), `${name} must not ship an npm test stub`);

		for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
			assert.equal(
				root.dependencies?.[dep],
				range,
				`${name} pins ${dep}@${range}, which the root manifest does not carry at the same range`,
			);
		}
	}
});

test("release validates its tag before publishing and creates the GitHub release afterwards", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
  assert.doesNotMatch(workflow, /package-manager-cache:/, "setup-node v4 does not support package-manager-cache");
  const validation = workflow.match(/- name: Validate release version\n\s+run: \|\n((?: {10}.+\n)+)/);
  assert.ok(validation, "release workflow must validate tag and package version");
  const command = validation[1].replace(/^ {10}/gm, "");
  for (const [tag, expected] of [[`v${root.version}`, 0], ["v999.0.0", 1], [root.version, 1]]) {
    const result = spawnSync("bash", ["-e", "-c", command], {
      cwd: ROOT, env: { ...process.env, GITHUB_REF_NAME: tag }, encoding: "utf8",
    });
    assert.equal(result.status, expected, `tag ${tag}: ${result.stderr}`);
  }
  const check = workflow.indexOf("- name: Validate release version");
  const publish = workflow.indexOf("npm publish --access public");
  const release = workflow.indexOf("- name: Create GitHub release");
  assert.ok(check < publish && publish < release, "validate, publish, then create the GitHub release");
});

// Job keys sit at two spaces and steps at six, so a job block ends at the next two-space key.
function jobBlock(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[a-z][\w-]*:$/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

test("validate.yml delegates the tag check to release.yml rather than owning it", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/validate.yml"), "utf8");
  assert.match(workflow, /^  workflow_call:$/m, "release.yml can only gate on a callable workflow");
  assert.match(workflow, /^permissions:\n  contents: read$/m, "a called run must not inherit write scopes");
  assert.doesNotMatch(workflow, /npm publish/, "publishing belongs to release.yml");
});

test("release delegates validation to validate.yml instead of re-running the suite", () => {
  const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
  const validate = readFileSync(join(ROOT, ".github/workflows/validate.yml"), "utf8");
  assert.ok(validate, "the suite and the host matrix live in validate.yml");
  assert.match(release, /^  validate:\n    uses: \.\/\.github\/workflows\/validate\.yml$/m, "release must call validate.yml");
  assert.match(release, /^    needs: validate$/m, "publishing must wait for the called validation");
  for (const step of ["npm test", "npm run typecheck", "npm audit", "npm ci", "setup-bun@"]) {
    assert.ok(!release.includes(step), `release.yml must not re-run \`${step}\`; validate.yml owns it`);
  }
  assert.match(release, /^concurrency:\n  group: [\w-]+\n  cancel-in-progress: false$/m, "two tags must not race npm publish");
  // Only the publish job may hold write scopes; the called run is capped at contents: read.
  const scopes = release.slice(release.indexOf("  release:\n"));
  assert.match(scopes, /permissions:\n      id-token: write\n      contents: write/, "publishing keeps its OIDC and release scopes");
});

test("compatibility CI covers the exact floor and the assessed host", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/validate.yml"), "utf8");
  const hosts = jobBlock(workflow, "hosts");
  assert.ok(hosts);
  const matrix = hosts.match(/^\s+host: \[(.+)\]$/m);
  assert.ok(matrix, "the host matrix must list independent version selectors");
  const selectors = [...matrix[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(selectors, ["1.0.0", "1.12.0"]);
  assert.match(hosts, /fail-fast: false/);
  assert.match(hosts, /PI_MANAGED_INSTALL_ROOT:/);
  assert.match(hosts, /node scripts\/check-pi-compatibility\.mjs "\$PI_HOST_RANGE"/);
  assert.match(hosts, /npm run typecheck/);
  assert.match(hosts, /npm test/);
  assert.match(hosts, /git diff --exit-code -- package\.json package-lock\.json/);
  assert.doesNotMatch(workflow, /^  schedule:/m, "validate.yml has no weekly schedule; pi-canary.yml is the only scheduled workflow");
  assert.match(workflow, /^  workflow_dispatch:$/m);
  assert.doesNotMatch(hosts, /OPL_PI_HOST_SOURCE:/, "do not shadow the selected host from GITHUB_ENV");
  const canary = readFileSync(join(ROOT, ".github/workflows/pi-canary.yml"), "utf8");
  assert.match(canary, /run: node scripts\/check-pi-compatibility\.mjs --canary/);
  assert.doesNotMatch(canary, /npm view/, "only the compatibility runner should resolve latest");
});

test("Pi cohort installer resolves a stable patch and rejects nested version drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "opl-pi-cohort-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "view") {
  if (args[2] === "version") console.log(JSON.stringify(args[1].endsWith("@latest") ? "1.13.0" : process.env.OLD_19 ? ["1.9.0"] : ["1.3.9", "1.3.2", "1.3.12", "1.3.99-beta.1"]));
  else if (args[1].includes("pi-coding-agent@")) console.log(JSON.stringify({ "@earendil-works/pi-ai": "^1.3.0", typebox: "1.3.27" }));
  else if (args[1].includes("pi-ai@")) console.log(JSON.stringify({ "@earendil-works/pi-agent-core": "^1.3.0" }));
  else process.stdout.write("");
} else if (args[0] === "install") {
  fs.writeFileSync("install-args.json", JSON.stringify(args));
  if (process.env.FAIL_INSTALL) process.exit(1);
  for (const spec of args.filter(x => !x.startsWith("-" ) && x !== "install")) {
    const split = spec.lastIndexOf("@");
    const file = path.join("node_modules", spec.slice(0, split), "package.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: spec.slice(split + 1) }));
  }
  if (process.env.BAD_NESTED) {
    const file = "node_modules/@earendil-works/pi-ai/node_modules/@earendil-works/pi-agent-core/package.json";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: "1.11.0" }));
  }
} else process.exit(2);
`, { mode: 0o755 });
    const envFile = join(dir, "github-env");
    const summary = join(dir, "summary");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_ENV: envFile, GITHUB_STEP_SUMMARY: summary };
    const script = join(ROOT, "scripts/check-pi-compatibility.mjs");
    const run = (selector, extraEnv = {}) => spawnSync(process.execPath, [script, selector], { cwd: dir, env: { ...env, ...extraEnv }, encoding: "utf8" });
    const good = run("~1.3.0");
    assert.equal(good.status, 0, good.stderr);
    assert.match(readFileSync(envFile, "utf8"), /OPL_PI_HOST_SOURCE=devDependency pi 1\.3\.12/);
    assert.match(readFileSync(summary, "utf8"), /@earendil-works\/pi-agent-core: 1\.3\.12/);
    const args = JSON.parse(readFileSync(join(dir, "install-args.json"), "utf8"));
    for (const arg of ["--no-save", "--package-lock=false", "--ignore-scripts", "@earendil-works/pi-agent-core@1.3.12", "typebox@1.3.27"]) assert.ok(args.includes(arg), arg);
    const bad = run("~1.3.0", { BAD_NESTED: "1" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /resolved 1\.11\.0, expected 1\.3\.12/);
    const old = run("~1.9.0", { OLD_19: "1" });
    assert.notEqual(old.status, 0);
    assert.match(old.stderr, /at least 1\.9\.1/);
    const invalid = run("latest;echo injected");
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Usage:/);
    writeFileSync(envFile, "");
    writeFileSync(summary, "");
    const canary = run("--canary", { FAIL_INSTALL: "1" });
    assert.equal(canary.status, 1);
    const canaryArgs = JSON.parse(readFileSync(join(dir, "install-args.json"), "utf8"));
    assert.ok(canaryArgs.includes("@earendil-works/pi-coding-agent@1.13.0"));
    assert.equal(readFileSync(envFile, "utf8"), "CANARY_VERSION=1.13.0\n");
    assert.match(readFileSync(summary, "utf8"), /Pi canary target: 1\.13\.0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live-config ignore rule is anchored to configs/", () => {
	const ignore = readFileSync(join(ROOT, ".gitignore"), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
	assert.ok(ignore.includes("/configs/opl-*.json"), "configs/*.json must stay ignored");
	assert.ok(
		!ignore.some((line) => line === "opl-*.json"),
		"an unanchored opl-*.json rule silently ignores fixtures under extensions/",
	);
});

test("the root manifest declares the extension floor and the pi extension glob", () => {
	assert.deepEqual(root.pi?.extensions, ["./extensions/*/index.ts"]);
	const floor = root.devDependencies?.["@earendil-works/pi-coding-agent"] ?? "";
	assert.match(
		floor,
		/^>=\d+\.\d+\.\d+$/,
		"the pi devDependency must state the floor this collection claims to support",
	);
});

// Operator rule (2026-10-08): a new sample parameter must be added to the live repo
// config in the same change, and the sync is additive — existing live parameters are
// never edited. So "in sample, not in live" is always drift: either the live config is
// missing the new key, or the sample renamed one out from under it.
test("every tracked sample parameter is present in the live config", () => {
  // Only sample keys are checked. Keys that exist solely in a live config are the
  // operator's own additions and are never drift.
  const configDir = join(ROOT, "configs");
  const sampleNames = readdirSync(configDir).filter((n) => n.endsWith(".json.sample"));
  assert.ok(sampleNames.length >= 8, `expected the tracked samples, found ${sampleNames.length}`);
  for (const sampleName of sampleNames) {
    const name = sampleName.replace(/\.sample$/, "");
    const livePath = join(configDir, name);
    if (!existsSync(livePath)) continue; // extension ships a sample but no live config yet
    const sample = JSON.parse(readFileSync(join(configDir, sampleName), "utf-8"));
    const live = JSON.parse(readFileSync(livePath, "utf-8"));
    for (const key of Object.keys(sample)) {
      if (key.startsWith("_comment")) continue;
      assert.ok(
        Object.hasOwn(live, key),
        `${name}: sample documents "${key}" but the live config does not carry it — add it (additively)`,
      );
    }
  }
});

test("npm packages include the independently installed extraction workers", () => {
  const proc = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stderr);
  const paths = JSON.parse(proc.stdout)[0].files.map((file) => file.path);
  for (const file of ["bounded-extract.mjs", "bounded-extract.d.mts", "extract-worker.mjs"]) {
    for (const extension of ["opl-browser", "opl-webaccess"]) {
      assert.ok(paths.includes(`extensions/${extension}/${file}`), `missing ${extension}/${file}`);
    }
    assert.equal(readFileSync(join(ROOT, "extensions/opl-browser", file), "utf8"), readFileSync(join(ROOT, "extensions/opl-webaccess", file), "utf8"), `${file} must not drift between independent installs`);
  }
});

test("npm packages include changelog and sample configs but exclude operator configs", async () => {
 const fixture = mkdtempSync(join(tmpdir(), "opl-pack-"));
 try {
  writeFileSync(join(fixture, "package.json"), JSON.stringify(root));
  writeFileSync(join(fixture, ".gitignore"), readFileSync(join(ROOT, ".gitignore")));
  writeFileSync(join(fixture, "README.md"), "package readme");
  writeFileSync(join(fixture, "CHANGELOG.md"), "## [0.3.1]\n\nPacked release notes.\n");
  writeFileSync(join(fixture, "LICENSE"), "package license");
  mkdirSync(join(fixture, "configs"));
  mkdirSync(join(fixture, "extensions", "opl-todo"), { recursive: true });
  mkdirSync(join(fixture, "images"));
  writeFileSync(join(fixture, "configs", "opl-todo.json.sample"), '{}');
  writeFileSync(join(fixture, "configs", "opl-todo.json"), '{"secret":"operator-canary"}');
  writeFileSync(join(fixture, "extensions", "opl-todo", "index.ts"), "export default () => {};");
  writeFileSync(join(fixture, "images", "example.png"), "fixture");
  const proc = Bun.spawn(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  assert.equal(await proc.exited, 0, stderr);
  const paths = JSON.parse(stdout)[0].files.map(file => file.path);
  for (const path of ["configs/opl-todo.json.sample", "extensions/opl-todo/index.ts", "images/example.png", "README.md", "LICENSE", "CHANGELOG.md"])
   assert.ok(paths.includes(path), `missing ${path}`);
  assert.ok(!paths.includes("configs/opl-todo.json"), "operator config must never ship");
 } finally { rmSync(fixture, { recursive: true, force: true }); }
}, 15000);
