import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, InputEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { ImageContent, Model, ThinkingLevel, UserMessage } from "@earendil-works/pi-ai";
import { loadRelayConfig } from "./config";
import {
  buildRelayContext,
  createRelayCache,
  formatRelayResult,
  hasImageCapability,
  RELAY_TOOL_NAME,
  resolveImageSource,
  sha256Hex,
  VISION_SYSTEM_PROMPT,
  type ImageSource,
} from "./utils";

export interface RelayResult {
  text: string;
  cached: boolean;
  modelRef: string;
}

// Module-level session state: one in-memory cache (image bytes + model + prompt keyed) and the
// set of already-shown failure notices. Cleared on session_shutdown by the host.
const cache = createRelayCache(64);
const notified = new Set<string>();

function composeTimeout(caller: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("opl-relay timeout")), timeoutMs);
  if (caller?.aborted) {
    controller.abort(caller.reason);
  } else {
    caller?.addEventListener("abort", () => controller.abort(caller?.reason), { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
    },
  };
}

/**
 * Delegate one image to the configured vision model. Returns null on any failure (not
 * configured, unknown model, missing capability, missing auth, timeout, error) so callers
 * fall back to Pi's native behavior instead of surficing the failure as a blocker.
 */
export async function relayVisionImage(
  ctx: ExtensionToolContext | ExtensionContext,
  image: ImageSource,
  prompt: string,
  timeoutMs: number,
  callerSignal?: AbortSignal,
  pi?: ExtensionAPI,
): Promise<RelayResult | null> {
  const cfg = loadRelayConfig();
  const v = cfg.routes.vision;
  if (!cfg.enabled || !v.enabled || !v.provider || !v.model) return null;
  cache.setMax(v.cacheEntries);

  const registry = ctx.modelRegistry;
  const model: Model<any> | undefined = registry?.find?.(v.provider, v.model);
  if (!model) return null;
  if (!hasImageCapability(model)) return null;
  if (typeof registry?.hasConfiguredAuth === "function" && !registry.hasConfiguredAuth(model)) return null;

  const modelRef = `${v.provider}/${v.model}`;
  const key = `${sha256Hex(image.data)}::${modelRef}::${prompt}`;
  const hit = cache.get(key);
  if (hit !== undefined) return { text: hit, cached: true, modelRef };

  const composed = composeTimeout(callerSignal, v.timeoutMs < timeoutMs ? v.timeoutMs : timeoutMs);
  try {
    const stream = registry.streamSimple(model, buildRelayContext(VISION_SYSTEM_PROMPT, image, prompt), {
      signal: composed.signal,
      reasoning: v.reasoning as ThinkingLevel,
    });
    const result = await stream.result();
    if (!result || result.stopReason === "error" || result.stopReason === "aborted") return null;
    // The relay call is out-of-band: Pi never sees it, so its tokens/cost vanish from the
    // footer unless we record them. appendUsage lands a type:"usage" entry on the branch,
    // which opl-footer already bills. Gated: the method is new in 1.8.0 and absent on the
    // 1.0.0 floor, so cast through the narrow capability instead of the host ExtensionAPI
    // (which typechecks against the older lockfile host).
    const append = (pi as unknown as { appendUsage?: (record: { kind: string; provider?: string; model?: string; usage: unknown; note?: string }) => void } | undefined)?.appendUsage;
    if (result.usage && typeof append === "function") {
      append({ kind: "relay", provider: model.provider, model: model.id, usage: result.usage });
    }
    const text = (result.content ?? [])
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!text) return null;
    cache.set(key, text);
    return { text, cached: false, modelRef };
  } catch {
    return null;
  } finally {
    composed.dispose();
  }
}

function notifyOnce(ctx: ExtensionContext, key: string, message: string): void {
  if (notified.has(key)) return;
  notified.add(key);
  try {
    ctx.ui.notify(message, "warning");
  } catch {
    // UI unavailable (non-interactive session); the model-facing error text still guides.
  }
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], details: { error: text }, isError: true };
}

function syncToolVisibility(pi: ExtensionAPI, model: Model<any> | undefined | null): void {
  const cfg = loadRelayConfig();
  const shouldActive = cfg.enabled && cfg.routes.vision.enabled && !!model && !hasImageCapability(model);
  const active = pi.getActiveTools();
  const has = active.includes(RELAY_TOOL_NAME);
  if (shouldActive && !has) {
    pi.setActiveTools([...active, RELAY_TOOL_NAME]);
  } else if (!shouldActive && has) {
    pi.setActiveTools(active.filter((name) => name !== RELAY_TOOL_NAME));
  }
}

function appendBlock(text: string, block: string): string {
  return text.length > 0 ? `${text}\n\n${block}` : block;
}

export default function relayExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: RELAY_TOOL_NAME,
    label: "Relay Image Analysis",
    description:
      "Delegate image analysis to the configured vision model when you cannot see images. Pass the image as a file path (absolute or relative to the session directory), a data: URL, or a base64 string, plus the exact information you need (specific text, values in a chart, an error in a screenshot). The vision model's description is returned as text; you never see the image, so ask for exactly what you need.",
    parameters: Type.Object(
      {
        route: Type.Literal("vision"),
        image: Type.String({ description: "File path, data: URL, or base64 string of the image." }),
        prompt: Type.String({ description: "What to extract or analyze from the image." }),
      },
      { description: 'Relay an image along the "vision" route to the configured vision model.' },
    ),
    execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
      const cfg = loadRelayConfig();
      const v = cfg.routes.vision;
      if (!cfg.enabled || !v.enabled) {
        return toolError("opl-relay is disabled in opl-relay.json (enabled or routes.vision.enabled is false).");
      }
      if (!v.provider || !v.model) {
        return toolError(
          "opl-relay vision route is not configured: set routes.vision.provider and routes.vision.model in opl-relay.json. Image analysis cannot be relayed until then.",
        );
      }
      const model: Model<any> | undefined = ctx.modelRegistry?.find?.(v.provider, v.model);
      if (!model) {
        return toolError(`vision model ${v.provider}/${v.model} is not configured in Pi; check the provider and model id in opl-relay.json`);
      }
      if (!hasImageCapability(model)) {
        return toolError(`model ${v.provider}/${v.model} does not support image input; configure a vision model`);
      }
      const source = resolveImageSource(params.image, ctx.cwd, v.maxImageBytes);
      if (!source.ok) return toolError(source.error);

      const result = await relayVisionImage(ctx, source.source, params.prompt, v.timeoutMs, signal, pi);
      if (!result) {
        return toolError(
          `vision relay to ${v.provider}/${v.model} failed (timeout, network error, or no credentials). The image was not analyzed.`,
        );
      }
      return {
        content: [{ type: "text" as const, text: formatRelayResult(result.modelRef, result.text, result.cached) }],
        details: { cached: result.cached, model: result.modelRef },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    cache.clear();
    notified.clear();
    syncToolVisibility(pi, ctx.model);
  });

  pi.on("model_select", (_event, ctx) => {
    syncToolVisibility(pi, ctx.model);
  });

  pi.on("session_shutdown", () => {
    cache.clear();
    notified.clear();
  });

  // Auto-read: when the active model cannot see and read returned an image, relay it and
  // replace the image block (and read's structuredContent) with the description. On any
  // failure the original result stands and Pi shows its native "(image omitted...)" note.
  pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionContext) => {
    if (event.toolName !== "read" || event.isError) return;
    const model = ctx.model;
    if (!model || hasImageCapability(model)) return;
    const cfg = loadRelayConfig();
    const v = cfg.routes.vision;
    const image = (event.content ?? []).find((block) => block.type === "image");
    if (!image) return;
    if (!cfg.enabled || !v.enabled || !v.autoRead || !v.provider || !v.model) {
      notifyOnce(ctx, "read-unavailable", "opl-relay: vision route is unconfigured or disabled; that read result's image is not visible to this model.");
      return;
    }
    const result = await relayVisionImage(ctx, { data: image.data, mimeType: image.mimeType }, v.readPrompt, v.autoTimeoutMs, undefined, pi);
    if (!result) {
      notifyOnce(ctx, "read-failed", `opl-relay: image analysis via ${v.provider}/${v.model} failed; the read result keeps Pi's "(image omitted)" note.`);
      return;
    }
    const text = formatRelayResult(result.modelRef, result.text, result.cached);
    const content = (event.content ?? []).map((block) => (block.type === "image" ? { type: "text" as const, text } : block));
    return { content, structuredContent: text };
  });

  // Auto-attach: user-pasted images on a text-only model are relayed serially within
  // autoTimeoutMs. Delegated images are dropped and their description appended to the
  // text; failed images are kept so Pi's native "(image omitted)" placeholder still applies.
  pi.on("input", async (event: InputEvent, ctx: ExtensionContext) => {
    const images = event.images ?? [];
    if (images.length === 0) return;
    const model = ctx.model;
    if (!model || hasImageCapability(model)) return;
    const cfg = loadRelayConfig();
    const v = cfg.routes.vision;
    if (!cfg.enabled || !v.enabled || !v.autoAttach || !v.provider || !v.model) {
      notifyOnce(ctx, "attach-unavailable", "opl-relay: vision route is unconfigured or disabled; attached images are omitted for this model.");
      return;
    }
    const deadline = Date.now() + v.autoTimeoutMs;
    let text = event.text;
    const kept: ImageContent[] = [];
    for (const image of images) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        kept.push(image);
        continue;
      }
      const result = await relayVisionImage(ctx, { data: image.data, mimeType: image.mimeType }, v.attachPrompt, remaining, undefined, pi);
      if (result) {
        text = appendBlock(text, formatRelayResult(result.modelRef, result.text, result.cached));
      } else {
        kept.push(image);
      }
    }
    if (kept.length === images.length) {
      notifyOnce(ctx, "attach-failed", `opl-relay: attached image analysis via ${v.provider}/${v.model} failed; the images keep Pi's "(image omitted)" note.`);
      return;
    }
    return { action: "transform", text, images: kept };
  });
}
