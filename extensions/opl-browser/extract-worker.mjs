import { parentPort } from "node:worker_threads";
import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

parentPort.once("message", ({ html, raw }) => {
  let dom;
  try {
    const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
    if (raw) {
      parentPort.postMessage({ title: "", markdown: td.turndown(html) });
      return;
    }
    // No scripts or external resources are enabled. Do not forward page diagnostics to stderr.
    dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
    let article = null;
    try { article = new Readability(dom.window.document).parse(); } catch {}
    parentPort.postMessage(article?.content
      ? { title: article.title ?? "", markdown: td.turndown(article.content) }
      : { title: "", markdown: td.turndown(html) });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    dom?.window.close();
  }
});
