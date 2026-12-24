import { extractBounded } from "./bounded-extract.mjs";

export interface ExtractedMarkdown {
  title: string;
  markdown: string;
}

/** Parse in a terminable worker so hostile HTML cannot block the agent's event loop. */
export function extractMarkdown(html: string, opts?: { raw?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<ExtractedMarkdown> {
  return extractBounded(html, opts);
}
