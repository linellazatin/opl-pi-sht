export interface ExtractionOptions {
  raw?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxInputBytes?: number;
}
export function extractBounded(html: string, options?: ExtractionOptions): Promise<{ title: string; markdown: string }>;
