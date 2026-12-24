import { Worker } from "node:worker_threads";

// Each extension is independently installable, so it owns its own bounded worker queue.
const MAX_ACTIVE = 3;
const MAX_INPUT_BYTES = 10 * 1024 * 1024;
let active = 0;
const waiting = [];

function abortError(signal) {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Extraction aborted");
  error.name = "AbortError";
  return error;
}

function release() {
  while (waiting.length) {
    const next = waiting.shift();
    next.signal.removeEventListener("abort", next.abort);
    if (next.signal.aborted) { next.reject(abortError(next.signal)); continue; }
    next.resolve(release);
    return;
  }
  active--;
}

function acquire(signal) {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (active < MAX_ACTIVE) { active++; return Promise.resolve(release); }
  return new Promise((resolve, reject) => {
    const item = { resolve, reject, signal, abort: undefined };
    item.abort = () => {
      const index = waiting.indexOf(item);
      if (index !== -1) waiting.splice(index, 1);
      reject(abortError(signal));
    };
    waiting.push(item);
    signal.addEventListener("abort", item.abort, { once: true });
    if (signal.aborted) item.abort();
  });
}

export async function extractBounded(html, options = {}) {
  const { raw = false, timeoutMs = 30000, signal, maxInputBytes = MAX_INPUT_BYTES } = options;
  if (Buffer.byteLength(html, "utf8") > maxInputBytes) throw new Error(`HTML exceeds the ${maxInputBytes} byte extraction limit`);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`HTML extraction timed out after ${timeoutMs} ms`)), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  let done;
  let worker;
  let abort;
  try {
    done = await acquire(combined);
    if (combined.aborted) throw abortError(combined);
    worker = new Worker(new URL("./extract-worker.mjs", import.meta.url), {
      // Node cannot start a file worker with its parent's --input-type flag. Preserve other runtime flags.
      ...(process.execArgv.some(arg => arg.startsWith("--input-type="))
        ? { execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type=")) }
        : {}),
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    });
    return await new Promise((resolve, reject) => {
      abort = () => reject(abortError(combined));
      combined.addEventListener("abort", abort, { once: true });
      worker.once("error", reject);
      worker.once("exit", code => reject(new Error(`HTML extraction worker exited before returning (code ${code})`)));
      worker.once("message", result => result?.error ? reject(new Error(result.error)) : resolve(result));
      if (combined.aborted) abort();
      else worker.postMessage({ html, raw });
    });
  } finally {
    clearTimeout(timer);
    if (abort) combined.removeEventListener("abort", abort);
    try { if (worker) await worker.terminate(); } finally { done?.(); }
  }
}
