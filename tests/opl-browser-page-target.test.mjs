import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePageIndex, indexAfterClose, runAction, closeBrowser } from "../extensions/opl-browser/browser.ts";
import { createRequire } from "node:module";
import { DEFAULT_CONFIG } from "../extensions/opl-browser/config.ts";
import browserExtension from "../extensions/opl-browser/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const browserSrc = readFileSync(join(root, "extensions/opl-browser/browser.ts"), "utf-8");
const { chromium } = await import(createRequire(new URL("../extensions/opl-browser/browser.ts", import.meta.url)).resolve("playwright"));

test("resolvePageIndex: an empty page list is an error, not a fallback", () => {
  assert.throws(() => resolvePageIndex(0, 0), /no open pages/);
  assert.throws(() => resolvePageIndex(2, 0, 1), /no open pages/);
});

test("resolvePageIndex: a stale selection throws instead of retargeting the last page", () => {
  // This is the bug the Phase 6 fix closes: `pages[activeIndex] ?? pages[pages.length - 1]`
  // happily navigated or screenshotted a different document once the selected page was gone.
  assert.throws(() => resolvePageIndex(3, 2), /no page at index 3 \(2 pages open/);
  assert.throws(() => resolvePageIndex(1, 1), /no page at index 1 \(1 page open/);
});

test("resolvePageIndex: an explicit index wins and is bounds-checked", () => {
  assert.equal(resolvePageIndex(0, 3, 2), 2);
  assert.equal(resolvePageIndex(2, 3, 0), 0);
  assert.throws(() => resolvePageIndex(0, 3, 3), /no page at index 3/);
  assert.throws(() => resolvePageIndex(0, 3, -1), /no page at index -1/);
  assert.throws(() => resolvePageIndex(0, 3, 1.5), /no page at index 1.5/);
  // A requested index is still validated against an empty list.
  assert.throws(() => resolvePageIndex(0, 0, 0), /no open pages/);
});

test("resolvePageIndex: with no request the selection is used as-is", () => {
  assert.equal(resolvePageIndex(1, 4), 1);
  assert.equal(resolvePageIndex(0, 1), 0);
});

test("indexAfterClose: closing a page before the selection shifts it down", () => {
  assert.equal(indexAfterClose(2, 0, 3), 1);
  assert.equal(indexAfterClose(1, 0, 2), 0);
});

test("indexAfterClose: closing the selected page keeps the nearest survivor", () => {
  assert.equal(indexAfterClose(1, 1, 3), 1); // the page behind it moves into slot 1
  assert.equal(indexAfterClose(2, 2, 3), 1); // last page closed -> step back one
  assert.equal(indexAfterClose(0, 0, 1), 0); // no pages left
});

test("indexAfterClose: closing a page after the selection does not move it", () => {
  assert.equal(indexAfterClose(0, 1, 2), 0);
  assert.equal(indexAfterClose(0, 2, 3), 0);
});

test("the stale-index fallback is gone from the page resolver", () => {
  assert.ok(!browserSrc.includes("?? pages[pages.length - 1]"), "silent last-page fallback returned");
  assert.ok(!/function page\(\)/.test(browserSrc), "the unresolvable page() helper returned");
});

async function driver(onNewPage = () => {}) {
  await closeBrowser();
  const launch = chromium.launch;
  const pages = [];
  let count = 0;
  const context = {
    pages: () => [...pages],
    route: async () => {},
    routeWebSocket: async () => {},
    close: async () => { for (const page of [...pages]) await page.close(); },
    newPage: async () => {
      const name = `page-${count++}`;
      let closed = false;
      const page = {
        name, onFrames: null,
        on() {}, setDefaultNavigationTimeout() {},
        frames() { this.onFrames?.(); return []; },
        url: () => "about:blank",
        goto: async () => {},
        isClosed: () => closed,
        evaluate: async () => { if (closed) throw new Error("target page closed"); return name; },
        close: async () => { closed = true; const i = pages.indexOf(page); if (i >= 0) pages.splice(i, 1); },
      };
      pages.push(page);
      onNewPage(page);
      return page;
    },
  };
  let closes = 0;
  chromium.launch = async () => ({ newContext: async () => context, close: async () => { closes++; await context.close(); } });
  const act = (params, cfg = DEFAULT_CONFIG, signal) => runAction(params, cfg, root, signal);
  await act({ action: "pages" });
  return { pages, act, get closes() { return closes; }, dispose: async () => { await closeBrowser(); chromium.launch = launch; } };
}

test("aborting browser extraction terminates the action and resets the browser", async () => {
  const h = await driver();
  const controller = new AbortController();
  try {
    h.pages[0].content = async () => `<html><body>${"<div>".repeat(1000)}<p>text</p>${"</div>".repeat(1000)}</body></html>`;
    const pending = h.act({ action: "extract" }, DEFAULT_CONFIG, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, /cancelled/i);
    assert.ok(h.closes > 0);
  } finally { await h.dispose(); }
});

test("externally closing the selected page requires explicit recovery", async () => {
  const h = await driver();
  try {
    await h.act({ action: "new_page" });
    await h.act({ action: "new_page" });
    await h.act({ action: "select_page", index: 1 });
    await h.pages[1].close();
    await assert.rejects(() => h.act({ action: "evaluate", script: "window.name" }), /closed|no page/);
    assert.ok(!(await h.act({ action: "pages" })).text.includes("*"));
    assert.equal((await h.act({ action: "evaluate", index: 1, script: "window.name" })).text, "page-2");
    await assert.rejects(() => h.act({ action: "evaluate", script: "window.name" }), /closed|no page/);
    await h.act({ action: "select_page", index: 1 });
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-2");
  } finally { await h.dispose(); }
});

test("externally closing an earlier page preserves the selected document", async () => {
  const h = await driver();
  try {
    await h.act({ action: "new_page" });
    await h.act({ action: "new_page" });
    await h.act({ action: "select_page", index: 1 });
    await h.pages[0].close();
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-1");
    assert.match((await h.act({ action: "pages" })).text, /\* \[0\]/);
  } finally { await h.dispose(); }
});

test("a page closing during its safety check cannot retarget the action", async () => {
  const h = await driver();
  try {
    await h.act({ action: "new_page" });
    const first = h.pages[0];
    first.onFrames = () => { void first.close(); };
    await assert.rejects(() => h.act({ action: "evaluate", index: 0, script: "window.name" }), /closed|no page/);
  } finally { await h.dispose(); }
});

test("deliberate closes preserve selection or choose the nearest surviving page", async () => {
  const h = await driver();
  try {
    await h.act({ action: "new_page" });
    await h.act({ action: "new_page" });
    await h.act({ action: "select_page", index: 1 });
    await h.act({ action: "close_page", index: 0 });
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-1");
    await h.act({ action: "close_page" });
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-2");
    await h.act({ action: "close_page" });
    await assert.rejects(() => h.act({ action: "evaluate", script: "window.name" }), /no open pages/);
    await h.act({ action: "new_page" });
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-3");
  } finally { await h.dispose(); }
});

test("a new page closing during validation fails instead of reporting index -1", async () => {
  const h = await driver((page) => {
    if (page.name === "page-1") page.onFrames = () => { void page.close(); };
  });
  try {
    await assert.rejects(() => h.act({ action: "new_page", url: "http://127.0.0.1/" }, { ...DEFAULT_CONFIG, allowLoopback: true }), /closed/);
    await assert.rejects(() => h.act({ action: "evaluate", script: "window.name" }), /closed/);
    await h.act({ action: "select_page", index: 0 });
    assert.equal((await h.act({ action: "evaluate", script: "window.name" })).text, "page-0");
  } finally { await h.dispose(); }
});

test("aborting an active tool action closes the browser, invalidates results and releases the queue", async () => {
  const h = await driver();
  let tool;
  browserExtension({ on() {}, registerTool(value) { tool = value; } });
  const invoke = (params, signal) => tool.execute("fixture", params, signal, undefined, { cwd: root });
  let fallback;
  try {
    h.pages[0].evaluate = async () => "a".repeat(100_000);
    const preview = await invoke({ action: "evaluate", script: "fixture" });
    assert.ok(preview.details.responseId);
    const { promise: started, resolve: start } = Promise.withResolvers();
    h.pages[0].evaluate = () => new Promise(resolve => { fallback = setTimeout(resolve, 150, "late result"); start(); });
    const controller = new AbortController();
    const pending = invoke({ action: "evaluate", script: "fixture" }, controller.signal);
    await started;
    const close = h.act({ action: "close" });
    controller.abort();
    const [result, closed] = await Promise.all([pending, close]);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cancelled/i);
    assert.match(closed.text, /closed/i);
    assert.equal(h.closes, 1);
    assert.equal((await invoke({ action: "get", responseId: preview.details.responseId })).isError, true);
    assert.match((await h.act({ action: "pages" })).text, /\[0\]/);
  } finally { clearTimeout(fallback); await h.dispose(); }
}, 1000);

test("an action aborted while queued never runs or interrupts the active browser", async () => {
  const h = await driver();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  const controller = new AbortController();
  const fallback = setTimeout(finish, 150, "late result");
  try {
    h.pages[0].evaluate = () => { start(); return finished; };
    const active = h.act({ action: "evaluate", script: "fixture" });
    await started;
    const queued = h.act({ action: "new_page" }, DEFAULT_CONFIG, controller.signal);
    controller.abort();
    await assert.rejects(queued, /cancelled/i);
    assert.equal(h.closes, 0);
    finish("done");
    assert.equal((await active).text, "done");
    await h.act({ action: "pages" });
    assert.equal(h.pages.length, 1);
  } finally { clearTimeout(fallback); finish("cleanup"); await h.dispose(); }
}, 1000);

test("an evaluation deadline releases the queue even if evaluate has no Playwright timeout", async () => {
  const h = await driver();
  let fallback;
  try {
    h.pages[0].evaluate = () => new Promise(resolve => { fallback = setTimeout(resolve, 150, "late result"); });
    await assert.rejects(h.act({ action: "evaluate", script: "fixture" }, { ...DEFAULT_CONFIG, navigationTimeoutMs: 30 }), /timed out.*30 ms/i);
    assert.equal(h.closes, 1);
    assert.match((await h.act({ action: "pages" })).text, /\[0\]/);
  } finally { clearTimeout(fallback); await h.dispose(); }
}, 1000);

test("a Chromium launch that finishes after cancellation is closed without replacing the new browser", async () => {
  const h = await driver();
  const launch = chromium.launch;
  const { promise: starting, resolve: start } = Promise.withResolvers();
  const { promise: delayed, resolve: finish } = Promise.withResolvers();
  const { promise: retired, resolve: retire } = Promise.withResolvers();
  const controller = new AbortController();
  try {
    await h.act({ action: "close" });
    chromium.launch = () => { start(); return delayed; };
    const pending = h.act({ action: "pages" }, DEFAULT_CONFIG, controller.signal);
    await starting;
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    chromium.launch = launch;
    assert.match((await h.act({ action: "pages" })).text, /\[0\]/);
    finish({ newContext: () => assert.fail("retired launch must not initialize a context"), close: async () => { retire(); } });
    await retired;
    assert.equal((await h.act({ action: "evaluate", script: "fixture" })).text, "page-1");
  } finally { await h.dispose(); }
}, 1000);

test("closing after a queued large result does not leave that result retrievable", async () => {
  const h = await driver();
  let tool;
  browserExtension({ on() {}, registerTool(value) { tool = value; } });
  const invoke = (params) => tool.execute("fixture", params, undefined, undefined, { cwd: root });
  try {
    h.pages[0].evaluate = async () => "a".repeat(100_000);
    const [result, closed] = await Promise.all([invoke({ action: "evaluate", script: "fixture" }), invoke({ action: "close" })]);
    assert.match(closed.content[0].text, /closed/i);
    const id = result.details.responseId;
    if (id) assert.equal((await invoke({ action: "get", responseId: id })).isError, true);
    else assert.match(result.content[0].text, /full result no longer available/);
  } finally { await h.dispose(); }
});

test("the index argument is documented as page-scoped, not just select/close", () => {
  const schema = readFileSync(join(root, "extensions/opl-browser/index.ts"), "utf-8");
  assert.match(schema, /index: Type\.Optional\(Type\.Number\(\{ description: "page-scoped actions/);
  assert.ok(!schema.includes("select_page/close_page: page index"), "schema still limits index to select/close");
});
