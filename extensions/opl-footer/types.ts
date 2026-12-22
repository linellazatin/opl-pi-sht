import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { IconSet } from "./icons.js";
import type { CodexUsageSnapshot } from "./codex-usage.js";
import type { OpenRouterUsageSnapshot } from "./openrouter-usage.js";

// Theme color - either a pi theme color name or a custom hex color
export type ColorValue = ThemeColor | `#${string}`;

// Semantic color names for segments
export type SemanticColor =
  | "pi"
  | "model"
  | "path"
  | "git"
  | "gitDirty"
  | "gitClean"
  | "thinking"
  | "thinkingOff"
  | "thinkingMinimal"
  | "thinkingLow"
  | "thinkingMedium"
  | "thinkingHigh"
  | "thinkingXhigh"
  | "thinkingMax"
  | "context"
  | "contextWarn"
  | "contextError"
  | "contextLabel"
  | "cost"
  | "tokens"
  | "separator"
  | "modeIndicator";

// Color scheme mapping semantic names to actual colors
export type ColorScheme = Partial<Record<SemanticColor, ColorValue>>;

// Segment identifiers
export type StatusLineSegmentId =
  | "pi"
  | "model"
  | "path"
  | "git"
  | "token_in"
  | "token_out"
  | "token_total"
  | "cost"
  | "context_pct"
  | "context_total"
  | "cache_read"
  | "cache_write"
  | "thinking"
  | "caveman"
  | "plan_mode"
  | "chat_mode"
  | "mode_switcher"
  | "guard_status"
  | "session_stats"
  | "compactions"
  | "perf_stats"
  | "status"
  | "codex_usage"
  | "openrouter_usage"
  | "separator"
  | `text:${string}`;

// Per-segment options
export interface StatusLineSegmentOptions {
  path?: {
    mode?: "basename" | "abbreviated" | "full";
    maxLength?: number;
  };
  git?: {
    showBranch?: boolean;
    showStaged?: boolean;
    showUnstaged?: boolean;
    showUntracked?: boolean;
  };
  contextBar?: {
    barWidth?: number;
    filledChar?: string;
    unfilledChar?: string;
    unfilledColor?: ColorValue;
    gradientStart?: ColorValue;
    gradientMid?: ColorValue;
    gradientEnd?: ColorValue;
    gradientMidPoint?: number;
  };
}

// Git status data
export interface GitStatus {
  branch: string | null;
  staged: number;
  unstaged: number;
  untracked: number;
}

// Usage statistics
export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

// Session performance stats accumulated via events; counts reconstructed from the branch
export interface SessionStats {
  prompts: number;
  apiCalls: number;
  toolCalls: number;
  llmMs: number;
  toolMs: number;
  ttftSamples: number[];
  lastTurnaroundMs: number;
}

// Context passed to segment render functions
export type AgentStatus = "working" | "waiting" | "ready";

export interface SegmentContext {
  model: { id: string; name?: string; reasoning?: boolean; contextWindow?: number; provider?: string; baseUrl?: string } | undefined;
  isLocalModel: boolean;
  thinkingLevel: string;
  sessionId: string | undefined;
  usageStats: UsageStats;
  contextPercent: number | null;
  contextEstimated: boolean;
  contextWindow: number;
  usingSubscription: boolean;
  billingLabel?: "(sub)" | "(payg)";
  sessionStartTime: number;
  /** Session directory (`ExtensionContext.cwd`): the base the Path segment renders. */
  cwd: string;
  git: GitStatus;
  options: StatusLineSegmentOptions;
  width: number;
  theme: Theme;
  colors: ColorScheme;
  icons: IconSet;
  sessionStats: SessionStats;
  compactions: number;
  agentStatus: AgentStatus;
  codexUsage: CodexUsageSnapshot | null;
  openRouterUsage: OpenRouterUsageSnapshot | null;
  now?: number;
}

// Minimal event shapes used by the opl-footer handlers
export interface ToolResultEvent {
  toolName: string;
  input?: { command?: string };
}

export interface UserBashEvent {
  command: string;
}

// Minimal session event shapes used for opl-footer stats
export interface ThinkingLevelEvent {
  type: "thinking_level_change";
  thinkingLevel?: string;
}

export interface SessionMessageEvent {
  type: "message";
  message: { role: string; usage?: unknown };
}

// Pi appends model-attributed usage that never enters the LLM context, such as the
// `cache_warm` entry idle prompt-cache refresh bills for (>=1.5.1 default).
export interface UsageEntryEvent {
  type: "usage";
  kind?: string;
  provider?: string;
  model?: string;
  usage?: unknown;
}

export type SessionEvent = ThinkingLevelEvent | SessionMessageEvent | UsageEntryEvent | { type: string };

// Rendered segment output
export interface RenderedSegment {
  content: string;
  visible: boolean;
}

// User configuration from opl-footer.json
export interface FooterUserConfig {
  row1LeftSegments?: StatusLineSegmentId[];
  row1RightSegments?: StatusLineSegmentId[];
  row2LeftSegments?: StatusLineSegmentId[];
  row2RightSegments?: StatusLineSegmentId[];
  row3LeftSegments?: StatusLineSegmentId[];
  row3RightSegments?: StatusLineSegmentId[];
  colors?: ColorScheme;
  segmentOptions?: StatusLineSegmentOptions;
  icons?: Partial<IconSet>;
}
