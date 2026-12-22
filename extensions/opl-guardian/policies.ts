import { VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Op, PathEntry } from "./config.js";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function modernPaths(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 11);
}

function pathForms(path: string): string[] {
  const nfd = path.normalize("NFD");
  return [path, path.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, path.replace(/'/g, "’"), nfd.replace(/'/g, "’")];
}

function modernSpellings(path: string): string[] {
  if (!path.startsWith("file://")) return [...pathForms(path), ...pathForms(path.replace(UNICODE_SPACES, " "))];
  const url = new URL(path);
  const names = url.pathname.split("/").map((name) => {
    const decoded = decodeURIComponent(name);
    return [...pathForms(decoded), ...pathForms(decoded.replace(UNICODE_SPACES, " "))];
  });
  const variants = [path];
  for (let i = 1; i < 10; i++) {
    if (names.every((name) => name[i] === name[0])) continue;
    const changed = new URL(url);
    changed.pathname = names.map((name) => encodeURIComponent(name[i]!).replace(/%3A/gi, ":")).join("/");
    variants.push(changed.href);
  }
  return variants;
}

function placeToolPath(path: string, cwd: string, modern: boolean): string {
  let value = modern ? path : path.replace(UNICODE_SPACES, " ").replace(/^@/, "");
  if (process.platform === "win32" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
    const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (match) value = `${match[1]!.toUpperCase()}:\\${(match[2] ?? "").replaceAll("/", "\\")}`;
  }
  if (value === "~") value = homedir();
  else if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) value = resolve(homedir(), value.slice(2));
  if (value.startsWith("file://")) value = fileURLToPath(value);
  return resolve(cwd, value);
}

function fileToolTarget(path: string, cwd: string, operation: "read" | "write" | "edit", version: string): string {
  const modern = modernPaths(version);
  const written = placeToolPath(path, cwd, modern);
  if (operation === "write" || (!modern && operation === "edit")) return written;
  const candidates = modern
    ? modernSpellings(path).map((spelling) => placeToolPath(spelling, cwd, true))
    : pathForms(written);
  for (const candidate of candidates) {
    try {
      if (modern) lstatSync(candidate);
      else accessSync(candidate, constants.F_OK);
      return candidate;
    } catch (error) {
      // Pi 1.11 stops probing on errors other than absence. Earlier hosts treat all
      // access failures as absent; unresolved paths are still denied below.
      if (modern && (error as NodeJS.ErrnoException).code !== "ENOENT") return candidate;
    }
  }
  return written;
}

function resolveConfiguredPath(path: string, cwd: string): string {
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(cwd, path);
}

function physicalPath(path: string, depth = 0): string | undefined {
  if (depth > 40) return undefined;
  let current = path;
  const missing: string[] = [];
  while (true) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      missing.unshift(basename(current));
      current = parent;
      continue;
    }
    try {
      return resolve(realpathSync(current), ...missing);
    } catch {
      if (!stat.isSymbolicLink()) return undefined;
      try {
        return physicalPath(resolve(dirname(current), readlinkSync(current), ...missing), depth + 1);
      } catch {
        return undefined;
      }
    }
  }
}

function isAbsoluteOrHomeRelative(path: string): boolean {
  return isAbsolute(path) || path.startsWith("~/");
}

function matchesResolvedPath(toolPath: string, entryPath: string, cwd: string): boolean {
  const resolvedTool = resolveConfiguredPath(toolPath, cwd);
  const resolvedEntry = resolveConfiguredPath(entryPath, cwd);
  const directoryPrefix = resolvedEntry.endsWith(sep) ? resolvedEntry : `${resolvedEntry}${sep}`;
  return resolvedTool === resolvedEntry || resolvedTool.startsWith(directoryPrefix);
}

export function matchesProtectedPath(toolPath: string, entry: PathEntry, cwd: string): boolean {
  if (isAbsoluteOrHomeRelative(entry.path)) {
    return matchesResolvedPath(toolPath, entry.path, cwd);
  }

  const segment = entry.path.replace(/[\\/]+$/, "");
  return toolPath.split(/[\\/]/).some((part) => part === segment);
}

/**
 * Split a shell command into the words a path could appear as. Quotes, command
 * substitutions, redirections and separators are treated as boundaries, so
 * `python -c 'open(".env")'` yields `.env` while `"process.env"` stays one word.
 */
function commandTokens(command: string): string[] {
  const tokens: string[] = [];
  for (const raw of command.split(/[\s'"`|&;()<>:,=]+/)) {
    const token = raw.replace(/^[-+]+/, "").replace(/[,.;:]+$/, "");
    if (token.length >= 2) tokens.push(token);
  }
  return tokens;
}

/**
 * Does this command mention the protected path?
 *
 * Matching is per token and path-aware, so argument text no longer trips the
 * rule (`grep "process.env" src` is not a read of `.env`), and tokens are
 * resolved through symlinks the same way the read/write/edit rules are. It is
 * still advisory for bash: a command that builds a path at run time
 * (`x=.env; cat $x`, `cat .en""v`) cannot be recognised from text, and a
 * `cd`-then-relative-path sequence resolves against the session cwd.
 */
export function bashCommandMentionsPath(command: string, entry: PathEntry, cwd: string): boolean {
  for (const token of commandTokens(command)) {
    if (matchesProtectedPath(token, entry, cwd)) return true;
    const resolved = resolveConfiguredPath(token, cwd);
    if (matchesResolvedPath(resolved, entry.path, cwd)) return true;
    const physical = physicalPath(resolved);
    if (physical && (matchesProtectedPath(physical, entry, cwd) || matchesResolvedPath(physical, entry.path, cwd))) {
      return true;
    }
  }
  return false;
}

export function hasPendingUserWork(entries: SessionEntry[]): boolean {
  let pending = false;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") pending = false;
    else if (entry.message.role === "user") pending = true;
  }
  return pending;
}

export function getProtectedPathBlock(
  toolName: string,
  toolPath: string,
  paths: PathEntry[],
  cwd: string,
  hostVersion = VERSION,
): { path: string; operation: Op; unresolved?: boolean } | undefined {
  if (toolName !== "read" && toolName !== "write" && toolName !== "edit" && toolName !== "bash") {
    return undefined;
  }

  const operation = toolName;
  const guardedPaths = paths.filter((entry) => entry.deny.includes(operation));
  if (guardedPaths.length === 0) return undefined;
  let normalizedTool = toolPath;
  if (operation !== "bash") {
    try {
      normalizedTool = fileToolTarget(toolPath, cwd, operation, hostVersion);
    } catch {
      return { path: toolPath, operation, unresolved: true };
    }
  }
  const canonicalTool = operation === "bash" ? undefined : physicalPath(resolveConfiguredPath(normalizedTool, cwd));
  if (operation !== "bash" && !canonicalTool) {
    return { path: toolPath, operation, unresolved: true };
  }
  for (const entry of guardedPaths) {
    // Bash gets token/path matching; its `toolPath` is the whole command, so a
    // substring test there would police argument text instead of file access.
    const matches = operation === "bash"
      ? bashCommandMentionsPath(toolPath, entry, cwd)
      : matchesProtectedPath(normalizedTool, entry, cwd) || matchesProtectedPath(canonicalTool!, entry, cwd);
    if (!matches && operation !== "bash" && isAbsoluteOrHomeRelative(entry.path)) {
      const canonicalEntry = physicalPath(resolveConfiguredPath(entry.path, cwd));
      if (!canonicalEntry) return { path: entry.path, operation, unresolved: true };
      const matched = matchesResolvedPath(canonicalTool!, canonicalEntry, cwd);
      if (!matched) continue;
      return { path: entry.path, operation };
    }

    if (matches) return { path: entry.path, operation };
  }

  return undefined;
}
