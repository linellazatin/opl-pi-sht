import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// Reasoning levels accepted by streamSimple({ reasoning }); mirrors pi-ai's MODEL_THINKING_LEVELS.
const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const DEFAULT_READ_PROMPT =
  "You are analyzing an image on behalf of a coding agent whose model cannot see. This is a file the agent opened with its read tool. Describe the image completely and precisely: transcribe all visible text exactly as written, identify every UI element, diagram, chart, table, and code fragment, and describe their layout and relationships. Be exhaustive and factual; state what is not visible rather than guessing.";
export const DEFAULT_ATTACH_PROMPT =
  "You are analyzing an image on behalf of a coding agent whose model cannot see. The user attached this image to their message; your description is the only information the agent will have about it. Describe the image completely and precisely: transcribe all visible text exactly as written, identify every UI element, diagram, chart, table, and code fragment, and describe their layout and relationships. Be exhaustive and factual; state what is not visible rather than guessing.";

export interface VisionRouteConfig {
  enabled: boolean;
  provider: string;
  model: string;
  timeoutMs: number;
  autoTimeoutMs: number;
  maxImageBytes: number;
  reasoning: string;
  autoRead: boolean;
  autoAttach: boolean;
  readPrompt: string;
  attachPrompt: string;
  cacheEntries: number;
}

export interface RelayConfig {
  enabled: boolean;
  routes: {
    vision: VisionRouteConfig;
  };
}

export const DEFAULT_CONFIG: RelayConfig = {
  enabled: true,
  routes: {
    vision: {
      enabled: true,
      provider: "",
      model: "",
      timeoutMs: 120000,
      autoTimeoutMs: 30000,
      maxImageBytes: 15 * 1024 * 1024,
      reasoning: "minimal",
      autoRead: true,
      autoAttach: true,
      readPrompt: DEFAULT_READ_PROMPT,
      attachPrompt: DEFAULT_ATTACH_PROMPT,
      cacheEntries: 64,
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrDefault(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function positiveIntOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function loadVisionRoute(raw: unknown): VisionRouteConfig {
  const d = DEFAULT_CONFIG.routes.vision;
  if (!isRecord(raw)) return { ...d };
  const reasoning = stringOrDefault(raw.reasoning, d.reasoning);
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : d.enabled,
    provider: stringOrDefault(raw.provider, d.provider),
    model: stringOrDefault(raw.model, d.model),
    timeoutMs: positiveIntOrDefault(raw.timeoutMs, d.timeoutMs),
    autoTimeoutMs: positiveIntOrDefault(raw.autoTimeoutMs, d.autoTimeoutMs),
    maxImageBytes: positiveIntOrDefault(raw.maxImageBytes, d.maxImageBytes),
    reasoning: (REASONING_LEVELS as readonly string[]).includes(reasoning) ? reasoning : d.reasoning,
    autoRead: typeof raw.autoRead === "boolean" ? raw.autoRead : d.autoRead,
    autoAttach: typeof raw.autoAttach === "boolean" ? raw.autoAttach : d.autoAttach,
    readPrompt: stringOrDefault(raw.readPrompt, d.readPrompt),
    attachPrompt: stringOrDefault(raw.attachPrompt, d.attachPrompt),
    cacheEntries: positiveIntOrDefault(raw.cacheEntries, d.cacheEntries),
  };
}

export function loadRelayConfig(): RelayConfig {
  const d = DEFAULT_CONFIG;
  try {
    if (!existsSync(configPath())) return { ...d, routes: { vision: { ...d.routes.vision } } };
    const raw = JSON.parse(readFileSync(configPath(), "utf8"));
    return {
      enabled: isRecord(raw) && typeof raw.enabled === "boolean" ? raw.enabled : d.enabled,
      routes: { vision: loadVisionRoute(isRecord(raw) && isRecord(raw.routes) ? raw.routes.vision : undefined) },
    };
  } catch {
    return { ...d, routes: { vision: { ...d.routes.vision } } };
  }
}

export function configPath(): string {
  return join(getAgentDir(), "configs", "opl-relay.json");
}
