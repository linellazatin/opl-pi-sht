import type { RenderedSegment, SegmentContext } from "../types.js";
import { applyColor } from "../theme.js";

export const guardStatusSegment = {
  id: "guard_status" as const,
  render(ctx: SegmentContext): RenderedSegment {
    const state = (globalThis as Record<string, unknown>).__oplGuardian;
    const mode = state && typeof state === "object" ? (state as { mode?: unknown }).mode : undefined;
    if (mode !== "on" && mode !== "auto-approve" && mode !== "off") return { content: "", visible: false };

    const label = applyColor(ctx.theme, "dim", "Guard:");
    const value = mode === "on" ? "On" : mode === "auto-approve" ? "Auto-approve" : "Off";
    const color = mode === "on" ? "muted" : mode === "auto-approve" ? "warning" : "error";
    return { content: `${label} ${applyColor(ctx.theme, color, value)}`, visible: true };
  },
};
