import type { RenderedSegment, SegmentContext, StatusLineSegmentId } from "../types.js";
import { piSegment } from "./pi.js";
import { modelSegment } from "./model.js";
import { pathSegment } from "./path.js";
import { gitSegment } from "./git.js";
import { thinkingSegment } from "./thinking.js";
import { tokenInSegment, tokenOutSegment, tokenTotalSegment, cacheReadSegment, cacheWriteSegment } from "./tokens.js";
import { costSegment } from "./cost.js";
import { contextPctSegment, contextTotalSegment } from "./context.js";
import { separatorSegment } from "./separator.js";
import { cavemanSegment } from "./caveman.js";
import { planModeSegment } from "./plan-mode.js";
import { chatModeSegment } from "./chat-mode.js";
import { modeSwitcherSegment } from "./mode-switcher.js";
import { guardStatusSegment } from "./guard-status.js";
import { sessionStatsSegment, perfStatsSegment } from "./session-stats.js";
import { compactionsSegment } from "./compactions.js";
import { statusSegment } from "./status.js";
import { codexUsageSegment } from "./codex-usage.js";
import { openRouterUsageSegment } from "./openrouter-usage.js";

const SEGMENTS = {
  pi: piSegment,
  model: modelSegment,
  path: pathSegment,
  git: gitSegment,
  thinking: thinkingSegment,
  token_in: tokenInSegment,
  token_out: tokenOutSegment,
  token_total: tokenTotalSegment,
  cost: costSegment,
  context_pct: contextPctSegment,
  context_total: contextTotalSegment,
  cache_read: cacheReadSegment,
  cache_write: cacheWriteSegment,
  separator: separatorSegment,
  caveman: cavemanSegment,
  plan_mode: planModeSegment,
  chat_mode: chatModeSegment,
  mode_switcher: modeSwitcherSegment,
  guard_status: guardStatusSegment,
  session_stats: sessionStatsSegment,
  compactions: compactionsSegment,
  perf_stats: perfStatsSegment,
  status: statusSegment,
  codex_usage: codexUsageSegment,
  openrouter_usage: openRouterUsageSegment,
};

export function renderSegment(id: StatusLineSegmentId, ctx: SegmentContext): RenderedSegment {
  if (id.startsWith("text:")) {
    const text = id.slice(5);
    return { content: text, visible: text.length > 0 };
  }

  const segment = SEGMENTS[id as keyof typeof SEGMENTS];
  if (!segment) {
    return { content: "", visible: false };
  }
  return segment.render(ctx);
}
