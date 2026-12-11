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
// Both host legs live in one matrix job, so the legs are sliced by the step that pins the floor.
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

test("rolling compatibility CI selects Pi 1.9 patches and rejects managed-host leakage", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/validate.yml"), "utf8");
  const hosts = jobBlock(workflow, "hosts");
  assert.ok(hosts, "keep the rolling and floor host matrix job");
  const current = hosts.split("Pin the declared floor")[0];
  assert.ok(current, "keep the rolling compatibility leg");
  for (const name of ["pi-coding-agent", "pi-ai", "pi-tui"]) {
    assert.ok(current.includes(`@earendil-works/${name}@~1.9.0`), `${name} must track 1.9.x`);
  }
  assert.match(current, /--package-lock=false/, "rolling selection must not be pinned by the lockfile");
  assert.match(current, /PI_MANAGED_INSTALL_ROOT:/);
  assert.match(current, /OPL_PI_HOST_SOURCE=devDependency pi/);
  // Host drift has to be caught without waiting for a push, and the run has to name the host
  // it proved: a green rolling job that silently resolved an older version proves nothing new.
  assert.match(workflow, /^  schedule:\n    - cron: /m, "the rolling job needs a schedule so a new Pi release is tested before the next commit");
  assert.match(workflow, /^  workflow_dispatch:$/m, "and it must be runnable on demand");
  assert.match(current, /GITHUB_STEP_SUMMARY/, "resolved host versions belong in the run summary");
  const minimumMatch = current.match(/const MINIMUM = \[(\d+), (\d+), (\d+)\];/);
  assert.ok(minimumMatch, "the rolling job must assert a minimum resolved host version");
  const rangeMatch = current.match(/@earendil-works\/pi-coding-agent@~(\d+)\.(\d+)\.(\d+)/);
  assert.ok(rangeMatch, "the rolling range must be visible for the minimum-version cross-check");
  if (minimumMatch && rangeMatch) {
    const minimum = minimumMatch.slice(1).map(Number);
    const range = rangeMatch.slice(1).map(Number);
    assert.deepEqual(minimum.slice(0, 2), range.slice(0, 2), "the asserted minimum must stay inside the rolling range");
    assert.ok(minimum[2] >= range[2], "the minimum may not precede the range it is checked against");
    assert.deepEqual(minimum, [1, 9, 1], "the rolling lane must not regress below the verified patch");
  }
  assert.match(workflow, /npm ci/);
  for (const name of ["pi-coding-agent", "pi-ai", "pi-tui", "pi-agent-core", "pi-codemode", "pi-mcp", "pi-telemetry", "chord"]) {
    assert.ok(hosts.includes(`@earendil-works/${name}@1.0.0`), `${name} must stay on the exact floor cohort`);
  }
  assert.match(workflow, /typebox@1\.3\.27/);
  assert.match(hosts, /fail-fast: false/, "a floor failure must not hide a current-host failure");
  // Both legs pin the host they selected through GITHUB_ENV. A step-level OPL_PI_HOST_SOURCE
  // would shadow the rolling leg's resolved value and silently drop its wrong-host assertion,
  // and an empty value is falsy, so the suite would skip the check instead of failing.
  const floor = hosts.split("Pin the declared floor")[1] ?? "";
  assert.match(floor, /OPL_PI_HOST_SOURCE=devDependency pi 1\.0\.0/, "the floor must pin the host it installed");
  assert.doesNotMatch(workflow, /OPL_PI_HOST_SOURCE:/, "pin the selected host through GITHUB_ENV, not step env");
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
