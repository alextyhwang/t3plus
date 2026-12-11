// Live sidebar-row check against real T3 rows, in an agent-owned tab of
// General agent Chrome. Loads the built dist/ (content.css and content.js,
// with an in-memory chrome.* stub fed by the real read-only feeds) into the
// tab, then measures every visible thread row with Title first on and off.
// Run it on both T3 web builds, which render different row markup:
//   https://app.t3.codes/          (Latest)
//   https://nightly.app.t3.codes/  (Nightly: wrapped top line, h-5 title line, dir on <html>)
// Nothing is written to T3; t3+ settings live in the stub for this tab only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FETCH_ENDPOINTS } from "../src/hosts.js";
import { STORAGE_KEYS } from "../src/config.js";
import { connectCdp, parseArgs, wait } from "./cdp.mjs";

if (process.argv.includes("--help")) {
  console.log(`Run from the repository root after npm run build, with Node 22 or newer:
  node tools/liveRows.mjs --cdp http://127.0.0.1:9334 --target <owned T3 tab's target id>

The tab must already show T3's sidebar (app.t3.codes or nightly.app.t3.codes)
with the Working and Settled shelves open. It is reloaded first. Exit code 1
lists every row that breaks the layout.`);
  process.exit(0);
}
const args = parseArgs();
for (const name of ["cdp", "target"]) assert.ok(args[name], `Missing --${name}`);

const feeds = {};
for (const url of FETCH_ENDPOINTS) {
  const response = await fetch(url).catch(() => null);
  feeds[url] = response?.ok ? await response.text() : null;
}
const css = await readFile(new URL("../dist/content.css", import.meta.url), "utf8");
const js = await readFile(new URL("../dist/content.js", import.meta.url), "utf8");

const cdp = await connectCdp(args.cdp);
let { sessionId } = await cdp.send("Target.attachToTarget", { targetId: args.target, flatten: true });
const evaluate = async (expression) => {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (result.exceptionDetails) throw new Error(`Evaluation failed: ${JSON.stringify(result.exceptionDetails).slice(0, 400)}`);
  return result.result.value;
};

// A fresh page, so no earlier t3+ copy is running. The session that sent the
// reload can hang on later evaluations, so a new one is attached, and each
// poll gets its own short deadline.
await cdp.send("Page.reload", {}, sessionId);
await cdp.send("Target.detachFromTarget", { sessionId });
await new Promise((resolve) => setTimeout(resolve, 3000));
({ sessionId } = await cdp.send("Target.attachToTarget", { targetId: args.target, flatten: true }));
const poll = (expression) => Promise.race([evaluate(expression), new Promise((resolve) => setTimeout(() => resolve(false), 2000))]).catch(() => false);
await wait(() => poll("document.querySelectorAll('[data-sidebar-row]').length > 3"), "T3 sidebar renders", { timeoutMs: 30000, intervalMs: 500 });
await new Promise((resolve) => setTimeout(resolve, 1500));
const origin = await evaluate("location.origin");
assert.match(origin, /^https:\/\/(nightly\.)?app\.t3\.codes$/, "Only a T3 tab");

// Other extensions in the shared browser may adopt their own stylesheets; t3+ never does.
const foreign = await evaluate("(() => { const n = document.adoptedStyleSheets.length; document.adoptedStyleSheets = []; return n; })()");
await evaluate(`(() => {
  const feeds = ${JSON.stringify(feeds)};
  const mem = new Map([[${JSON.stringify(STORAGE_KEYS.settings)}, { version: 3, sidebar: { profiles: true, bots: true, compactHeader: true, titleFirst: true } }]]);
  const listeners = new Set();
  window.chrome = {
    runtime: { id: "t3plus-live-rows", lastError: undefined, getURL: (p) => "about:blank#" + p,
      sendMessage(message, callback) {
        const text = message.type === "t3plus/fetch-config" ? feeds[String(message.url)] : null;
        const response = text ? { ok: true, status: 200, text } : { ok: false, status: 404 };
        return new Promise((resolve) => setTimeout(() => { callback?.(response); resolve(response); }, 0));
      } },
    storage: { local: {
      async get(key) { return mem.has(key) ? { [key]: mem.get(key) } : {}; },
      async set(items) { const changes = {}; for (const [k, v] of Object.entries(items)) { changes[k] = { oldValue: mem.get(k), newValue: v }; mem.set(k, v); } for (const l of listeners) l(changes, "local"); },
      async remove(key) { mem.delete(key); } },
      onChanged: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) } },
  };
  const style = document.createElement("style");
  style.textContent = ${JSON.stringify(css)};
  document.head.append(style);
})()`);
await evaluate(`${js}\n;0`);

const setTitleFirst = (on) => evaluate(`(async () => {
  const k = ${JSON.stringify(STORAGE_KEYS.settings)};
  const s = (await chrome.storage.local.get(k))[k];
  await chrome.storage.local.set({ [k]: { ...s, version: 3, sidebar: { ...s.sidebar, titleFirst: ${on} } } });
  await new Promise((r) => setTimeout(r, 1500));
  return document.documentElement.hasAttribute("data-t3plus-title-first");
})()`);

/** Measures every visible row; returns counts and the problems found. */
const CHECK = `(() => {
  const tf = document.documentElement.hasAttribute("data-t3plus-title-first");
  const rect = (el) => el.getBoundingClientRect();
  const visible = (el) => { if (!el) return false; const r = rect(el); return r.width > 2 && r.height > 2 && getComputedStyle(el).visibility !== "hidden"; };
  const problems = [];
  const seen = { rows: 0, cards: 0, home: 0, working: 0, settled: 0, faces: 0, bots: 0 };
  for (const row of document.querySelectorAll('[data-sidebar-row][role="button"]:not([data-t3plus-bot])')) {
    const li = row.closest("li");
    const key = row.getAttribute("data-sidebar-row");
    if (li?.hidden || !row.getClientRects().length || key.startsWith("shelf:")) continue;
    seen.rows++;
    const parent = row.getAttribute("data-sidebar-parent") || "";
    const isHome = li?.getAttribute("data-t3plus-group") === "item";
    if (isHome) seen.home++;
    if (parent === "shelf:working") seen.working++;
    if (parent === "shelf:settled") seen.settled++;
    const where = isHome ? "Home" : parent || "inbox";
    const title = row.querySelector("[dir]");
    const name = (title?.textContent || key).slice(0, 28);
    const dots = row.querySelectorAll("[data-t3plus-dot]");
    const icon = row.querySelector("img.size-4");
    if (dots.length) seen.faces++;
    if (dots.length > 1) problems.push(where + ' "' + name + '": ' + dots.length + " faces");
    if (dots.length && dots[0] !== icon && visible(icon)) problems.push(where + ' "' + name + '": a face before the title and T3\\'s project icon');
    if (!visible(title) || rect(title).width < 30) { problems.push(where + ' "' + name + '": title hidden or squeezed'); continue; }
    if (row.getAttribute("data-testid") !== "sidebar-row-card") continue;
    seen.cards++;
    const body = row.querySelector(":scope > .relative.z-10");
    const top = body.firstElementChild;
    const slot = top.querySelector(".group\\\\/sidebar-status-slot");
    const project = top.querySelector(".truncate");
    const meta = body.querySelector(":scope > .mt-0\\\\.5");
    const t = rect(title);
    const sameLine = (el) => Math.abs(rect(el).top + rect(el).height / 2 - (t.top + t.height / 2)) <= 6;
    if (tf) {
      if (visible(slot) && !sameLine(slot)) problems.push(where + ' "' + name + '": time not on the title\\'s line');
      if (rect(body).height > 60) problems.push(where + ' "' + name + '": ' + Math.round(rect(body).height) + "px tall");
      if (meta) for (const el of meta.querySelectorAll(".truncate")) if (visible(el) && !el.closest("button")) problems.push(where + ' "' + name + '": computer name shows');
      if (isHome) {
        if (visible(project)) problems.push('Home "' + name + '": project name shows');
        if (visible(icon) && rect(icon).top < t.bottom - 2) problems.push('Home "' + name + '": face not under the title');
        if (Math.abs(t.left - rect(body).left - parseFloat(getComputedStyle(body).paddingLeft)) > 2) problems.push('Home "' + name + '": title not flush');
      } else if (visible(project)) {
        if (rect(project).top < t.bottom - 2) problems.push(where + ' "' + name + '": project not under the title');
        if (visible(meta) && rect(meta).left < rect(project).right - 1) problems.push(where + ' "' + name + '": icons overlap the project');
      }
    } else if (isHome) {
      if (!visible(icon) || !dots.length) problems.push('Home "' + name + '": face missing');
      else if (!sameLine(icon) || rect(icon).right > t.left) problems.push('Home "' + name + '": face not before the title');
      if (rect(row).height > 40) problems.push('Home "' + name + '": ' + Math.round(rect(row).height) + "px tall");
    } else if (getComputedStyle(body).display === "grid") problems.push(where + ' "' + name + '": restyled with Title first off');
  }
  for (const bot of document.querySelectorAll("[data-t3plus-bot]")) {
    if (bot.closest("li")?.hidden || !bot.getClientRects().length) continue;
    seen.bots++;
    const line2 = bot.querySelector("[data-t3plus-bot-title]");
    if (!bot.querySelector(".t3plus-bot-avatar")) problems.push("bot without avatar: " + (bot.getAttribute("aria-label") || "").slice(0, 28));
    if (line2 && rect(line2).left - rect(bot).left > 60) problems.push("bot second line pushed right: " + (bot.getAttribute("aria-label") || "").slice(0, 28));
  }
  return { titleFirst: tf, seen, problems };
})()`;

const runs = [];
for (const on of [true, false]) {
  assert.equal(await setTitleFirst(on), on, "Title first follows the setting");
  runs.push(await evaluate(CHECK));
}
await cdp.send("Target.detachFromTarget", { sessionId });
cdp.close();

console.log(`${origin}${foreign ? ` (removed ${foreign} stylesheet(s) adopted by other extensions)` : ""}`);
let failed = false;
for (const run of runs) {
  console.log(`Title first ${run.titleFirst ? "on " : "off"}: ${JSON.stringify(run.seen)}`);
  for (const problem of run.problems) console.log(`  FAIL ${problem}`);
  failed ||= run.problems.length > 0;
}
if (!runs[0].seen.home || !runs[0].seen.cards) {
  console.log("  FAIL no Home or card rows were visible: open the sidebar and its shelves");
  failed = true;
}
process.exit(failed ? 1 : 0);
