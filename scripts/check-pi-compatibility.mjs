#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Run in a disposable checkout: this replaces node_modules but not the manifests or lockfile.
const [selectorArg, ...extra] = process.argv.slice(2);
// --canary serves the weekly canary run only: it tracks the current registry
// latest outside the reviewed selector list. Blocking matrix lanes keep reviewed selectors.
const canary = selectorArg === "--canary";
const selector = canary ? "latest" : selectorArg;
if ((!canary && (!selector || !/^(?:1\.0\.0|1\.11\.0|1\.12\.0|~1\.(?:[0-9]|1[0-2])\.0)$/.test(selector))) || extra.length) {
  throw new Error("Usage: node scripts/check-pi-compatibility.mjs <1.0.0, 1.11.0, 1.12.0, or ~1.0.0 through ~1.12.0>, or --canary for the registry latest");
}
const npmJson = (args) => JSON.parse(execFileSync("npm", args, { encoding: "utf8" }) || "{}");
const versions = npmJson(["view", `@earendil-works/pi-coding-agent@${selector}`, "version", "--json"]);
const match = selector.match(/^~(\d+)\.(\d+)\.0$/);
const candidates = canary
  ? (typeof versions === "string" && /^\d+\.\d+\.\d+$/.test(versions) ? [versions] : [])
  : [versions].flat().filter((version) => {
      if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return false;
      if (!match) return version === selector;
      const [major, minor] = version.split(".");
      return major === match[1] && minor === match[2];
    });
candidates.sort((a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
});
const version = candidates.at(-1);
if (!version) throw new Error(`No stable Pi version matches ${selector}`);
if (selector === "~1.9.0" && version === "1.9.0") throw new Error("Pi 1.9.x must resolve at least 1.9.1");
if (canary) {
  // Record the install target before any later step can fail.
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `CANARY_VERSION=${version}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Pi canary target: ${version}\n`);
}

// Older hosts use caret ranges for Pi siblings. Recursively pin the selected release's
// entire Pi cohort rather than letting a newer lockfile supply incompatible internals.
const host = "@earendil-works/pi-coding-agent";
const cohort = new Map([[host, npmJson(["view", `${host}@${version}`, "dependencies", "--json"])]]);
for (const dependencies of cohort.values()) {
  for (const name of Object.keys(dependencies).filter((name) => name.startsWith("@earendil-works/"))) {
    if (!cohort.has(name)) cohort.set(name, npmJson(["view", `${name}@${version}`, "dependencies", "--json"]));
  }
}
const typebox = cohort.get(host).typebox;
if (!typebox || !/^\d+\.\d+\.\d+$/.test(typebox)) throw new Error(`Unexpected host typebox pin: ${typebox}`);
execFileSync("npm", ["install", "--no-save", "--package-lock=false", "--ignore-scripts", "--no-audit", "--no-fund",
  ...[...cohort.keys()].map((name) => `${name}@${version}`), `typebox@${typebox}`], { stdio: "inherit" });

function resolveSibling(manifest, sibling) {
  let dir = dirname(manifest);
  while (true) {
    const candidate = join(dir, "node_modules", sibling, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${manifest} cannot resolve ${sibling}`);
    dir = parent;
  }
}

const rows = [];
const queue = [...cohort.keys()].map((name) => [name, join(process.cwd(), "node_modules", name, "package.json")]);
const visited = new Set();
for (const [name, manifest] of queue) {
  if (visited.has(manifest)) continue;
  visited.add(manifest);
  const installed = JSON.parse(readFileSync(manifest, "utf8"));
  if (installed.version !== version) throw new Error(`${name} at ${manifest} resolved ${installed.version}, expected ${version}`);
  const dependencies = cohort.get(name);
  for (const sibling of Object.keys(dependencies).filter((dependency) => cohort.has(dependency))) {
    queue.push([sibling, resolveSibling(manifest, sibling)]);
  }
  if (dependencies.typebox) {
    const actual = JSON.parse(readFileSync(resolveSibling(manifest, "typebox"), "utf8")).version;
    if (actual !== typebox) throw new Error(`${name} resolves typebox ${actual}, expected ${typebox}`);
  }
  rows.push(`- ${name}: ${installed.version}`);
}
const installedTypebox = JSON.parse(readFileSync(join(process.cwd(), "node_modules/typebox/package.json"), "utf8")).version;
if (installedTypebox !== typebox) throw new Error(`typebox resolved ${installedTypebox}, expected ${typebox}`);
rows.push(`- typebox: ${installedTypebox}`);
const label = canary ? "canary" : selector;
console.log(`Pi ${label} resolved ${version}\n${rows.join("\n")}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Pi ${label}\n${rows.join("\n")}\n`);
if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `OPL_PI_HOST_SOURCE=devDependency pi ${version}\n`);
