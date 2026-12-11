// What t3+ costs a real T3 tab, in an agent-owned tab of General agent Chrome.
// The harness (harness/perf.mjs) measures a small fixture; this measures T3's
// own page with its real sidebar, ticking status times and running threads.
//
// Each run reloads the tab, waits for T3's sidebar, then (t3+ runs only) loads
// the built dist/ the way tools/liveRows.mjs does: content.css plus content.js
// with an in-memory chrome.* stub fed by the real read-only feeds. It then
// measures `--seconds` of the page left alone: Chrome's main-thread metrics,
// the CPU time sampled under content.js (by function), t3+'s observer
// callbacks, and V8 call counts of t3+'s main functions. Runs alternate bare
// and t3+; medians are printed. Nothing is written to T3.
//
//   npm run build
//   node tools/livePerf.mjs --cdp http://127.0.0.1:9334 --target <tab> [--runs 3] [--seconds 20] [--url <T3 page>] [--switch <row key>] [--out file.json]
// --switch <the --url thread's sidebar row key>: instead of idling, switch 8
// times between that thread and the new-thread page; --switch <key>,<other
// thread's key> switches between the two threads. --selectors [n] adds
// Chrome's CSS selector stats (t3+'s n costliest rules) and elements
// restyled; --css-only loads only content.css; --hidden minimizes the tab's
// window for the window (a background tab). --settings '<json>' merges into
// t3+'s stored settings (e.g. '{"home":{"widgets":false}}') to switch features off.
// --js <file> loads another build of content.js (A/B runs). --setup, --probe,
// --forced and --root-writes are described where they are handled below.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { FETCH_ENDPOINTS } from "../src/hosts.js";
import { STORAGE_KEYS } from "../src/config.js";
import { connectCdp, parseArgs, wait } from "./cdp.mjs";

const args = parseArgs();
for (const name of ["cdp", "target"]) assert.ok(args[name], `Missing --${name}`);
const runs = Number(args.runs ?? 3);
const seconds = Number(args.seconds ?? 20);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SCRIPT_URL = "t3plus-live-perf/content.js";
const WATCHED = [
  "checkDom", "syncSidebar", "scanSidebar", "decorateBotRows", "syncAssistantGroup", "syncDither", "syncHome",
  "syncThreadDetails", "syncGlassMaterial", "syncComposerSurfaces", "syncCompactHeader", "syncSettingsSection", "syncHoverCards",
  "isNoise", "render", "refreshBotFeed", "sync",
];
const METRICS = ["TaskDuration", "ScriptDuration", "RecalcStyleDuration", "LayoutDuration", "RecalcStyleCount", "LayoutCount"];

const feeds = {};
for (const url of FETCH_ENDPOINTS) {
  const response = await fetch(url).catch(() => null);
  feeds[url] = response?.ok ? await response.text() : null;
}
const css = await readFile(args.css ?? new URL("../dist/content.css", import.meta.url), "utf8");
const js = await readFile(args.js ?? new URL("../dist/content.js", import.meta.url), "utf8");

const STUB = `(() => {
  const feeds = ${JSON.stringify(feeds)};
  const mem = new Map([[${JSON.stringify(STORAGE_KEYS.settings)}, { version: 3, sidebar: { profiles: true, bots: true, compactHeader: true, titleFirst: true }, ...${args.settings ?? "{}"} }]]);
  const listeners = new Set();
  window.chrome = {
    runtime: { id: "t3plus-live-perf", lastError: undefined, getURL: (p) => "about:blank#" + p,
      sendMessage(message, callback) {
        const text = message.type === "t3plus/fetch-config" ? feeds[String(message.url)] : null;
        const response = text ? { ok: true, status: 200, text } : { ok: false, status: 404 };
        return new Promise((resolve) => setTimeout(() => { callback?.(response); resolve(response); }, 0));
      } },
    storage: { local: {
      async get(key) { const out = {}; for (const k of [].concat(key)) if (mem.has(k)) out[k] = mem.get(k); return out; },
      async set(items) { const changes = {}; for (const [k, v] of Object.entries(items)) { changes[k] = { oldValue: mem.get(k), newValue: v }; mem.set(k, v); } for (const l of listeners) l(changes, "local"); },
      async remove(key) { for (const k of [].concat(key)) mem.delete(k); } },
      onChanged: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) } },
  };
  // Observers t3+ creates from here on report their callbacks and records.
  const counts = (window.__t3plusPerf = { callbacks: 0, records: 0, created: 0 });
  const MO = window.MutationObserver;
  window.MutationObserver = class extends MO {
    constructor(cb) { super((records, obs) => { counts.callbacks++; counts.records += records.length; return cb(records, obs); }); counts.created++; }
  };
  const style = document.createElement("style");
  style.textContent = ${JSON.stringify(css)};
  document.head.append(style);
})()`;

/** CPU time sampled under the injected content.js, total and by function. */
function scriptTime(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const memo = new Map();
  const isIn = (id) => {
    if (memo.has(id)) return memo.get(id);
    const result = byId.get(id).callFrame.url.endsWith(SCRIPT_URL) || (parent.has(id) && isIn(parent.get(id)));
    memo.set(id, result);
    return result;
  };
  const self = new Map();
  let ms = 0;
  for (let i = 0; i < profile.samples.length; i += 1) {
    const id = profile.samples[i];
    if (!isIn(id)) continue;
    const dt = (profile.timeDeltas[i + 1] ?? 0) / 1000;
    ms += dt;
    const frame = byId.get(id).callFrame;
    const name = `${frame.functionName || "(anonymous)"}${frame.url.endsWith(SCRIPT_URL) ? `:${frame.lineNumber + 1}` : ` [${frame.url.split("/").pop() || "native"}]`}`;
    self.set(name, (self.get(name) ?? 0) + dt);
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, t]) => [name, Math.round(t * 10) / 10]);
  return { ms: Math.round(ms * 10) / 10, top };
}

const cdp = await connectCdp(args.cdp, { timeoutMs: 60000 });
let sessionId = null;
const send = (method, params = {}) => cdp.send(method, params, sessionId);
const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(`Evaluation failed: ${JSON.stringify(result.exceptionDetails).slice(0, 400)}`);
  return result.result.value;
};
const metrics = async () => Object.fromEntries((await send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));

/** A fresh page (a new session: the one that reloads can hang), T3's sidebar shown. */
async function freshPage() {
  ({ sessionId } = await cdp.send("Target.attachToTarget", { targetId: args.target, flatten: true }));
  if (args.url) await send("Page.navigate", { url: args.url });
  else await send("Page.reload", {});
  await cdp.send("Target.detachFromTarget", { sessionId });
  await sleep(3000);
  ({ sessionId } = await cdp.send("Target.attachToTarget", { targetId: args.target, flatten: true }));
  const poll = (expression) => Promise.race([evaluate(expression), sleep(2000).then(() => false)]).catch(() => false);
  await wait(() => poll("document.querySelectorAll('[data-sidebar-row]').length > 3"), "T3 sidebar renders", { timeoutMs: 30000, intervalMs: 500 });
  assert.match(await evaluate("location.origin"), /^https:\/\/(nightly\.)?app\.t3\.codes$/, "Only a T3 tab");
  await send("Performance.enable", { timeDomain: "threadTicks" });
  await send("Profiler.enable");
  await send("Profiler.setSamplingInterval", { interval: 200 });
  await sleep(4000);
}

let out_hidden = null;
async function run(withT3plus) {
  await freshPage();
  if (withT3plus) {
    await send("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
    await evaluate("document.adoptedStyleSheets = []; 0");
    await evaluate(STUB);
    // --root-writes: counts writes to <html>'s inline style and attributes by name
    // (each one can restyle the whole page); read with --probe "window.__rootWrites".
    if (args["root-writes"]) await evaluate(`(() => {
      const counts = (window.__rootWrites = {});
      const root = document.documentElement;
      const bump = (k) => { counts[k] = (counts[k] ?? 0) + 1; };
      const proto = CSSStyleDeclaration.prototype;
      const set = proto.setProperty, remove = proto.removeProperty;
      proto.setProperty = function (name, value, p) { if (this === root.style && this.getPropertyValue(name) !== String(value)) bump("style " + name); return set.call(this, name, value, p); };
      proto.removeProperty = function (name) { if (this === root.style && this.getPropertyValue(name) !== "") bump("style -" + name); return remove.call(this, name); };
      new MutationObserver((records) => { for (const r of records) if (r.attributeName !== "style") bump("attr " + r.attributeName); }).observe(root, { attributes: true });
    })(); 0`);
    // --forced: times t3+'s layout reads (getBoundingClientRect, offset*, client*,
    // scroll*) by calling function; a slow one paid for a forced style and layout.
    // Read with --probe "window.__forced".
    if (args.forced) await evaluate(`(() => {
      const out = (window.__forced = {});
      const caller = () => {
        const lines = String(new Error().stack).split("\\n").filter((l) => l.includes(${JSON.stringify(SCRIPT_URL)}));
        return lines.length ? lines[0].trim().replace(/^at /, "").replace(/ \\(.*:(\\d+):\\d+\\)$/, ":$1") : null;
      };
      const timed = (fn, name) => function (...a) {
        const t = performance.now();
        const r = fn.apply(this, a);
        const ms = performance.now() - t;
        const who = caller();
        if (who) { const k = name + " " + who; const e = (out[k] ??= { n: 0, ms: 0 }); e.n += 1; e.ms = Math.round((e.ms + ms) * 10) / 10; }
        return r;
      };
      Element.prototype.getBoundingClientRect = timed(Element.prototype.getBoundingClientRect, "rect");
      for (const [proto, names] of [[HTMLElement.prototype, ["offsetHeight", "offsetWidth"]], [Element.prototype, ["clientHeight", "clientWidth", "scrollHeight"]]]) {
        for (const name of names) {
          const d = Object.getOwnPropertyDescriptor(proto, name);
          Object.defineProperty(proto, name, { ...d, get: timed(d.get, name) });
        }
      }
    })(); 0`);
    // --setup <expr>: evaluated before t3+ loads (counters, observers), read back with --probe.
    if (args.setup) await evaluate(`${args.setup}; 0`);
    if (!args["css-only"]) await evaluate(`${js}\n;0\n//# sourceURL=${SCRIPT_URL}`);
    await sleep(5000);
    await send("Profiler.takePreciseCoverage");
    await evaluate("Object.assign(window.__t3plusPerf, { callbacks: 0, records: 0 }); 0");
  }
  const before = await metrics();
  if (args.selectors) await traceStart();
  await send("Profiler.start");
  if (args.switch) {
    // Route changes between the thread at --url and the new-thread page, by
    // clicking T3's own controls: the home link, then that thread's row.
    // Only pages already open in this session, so no unread state changes.
    // Two row keys switch between those threads instead.
    const steps = 8;
    const [first, second] = args.switch.split(",");
    const row = (key) => `[data-sidebar-row=${JSON.stringify(key)}]`;
    for (let i = 0; i < steps; i += 1) {
      const target = i % 2 === 0 ? (second ? row(second) : 'a[aria-label="T3 Code home"]') : row(first);
      await evaluate(`document.querySelector(${JSON.stringify(target)})?.click(); 0`);
      await sleep((seconds * 1000) / steps);
    }
  } else if (args.hidden) {
    // The tab's own window (this agent session's) is minimized, so the page
    // is hidden as in a background tab, then restored.
    const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId: args.target });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    try {
      await sleep(500);
      out_hidden = await evaluate("document.visibilityState");
      await sleep(seconds * 1000 - 500);
    } finally {
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    }
  } else await sleep(seconds * 1000);
  const { profile } = await send("Profiler.stop");
  const after = await metrics();
  const selectors = args.selectors ? await traceStop() : null;
  const out = {
    t3plus: withT3plus,
    browser: Object.fromEntries(METRICS.map((m) => [m, m.endsWith("Count") ? after[m] - before[m] : Math.round((after[m] - before[m]) * 10000) / 10])),
    t3plusScript: scriptTime(profile),
    ...(args["all-top"] ? { allTop: allTime(profile) } : {}),
    nodes: after.Nodes,
    rows: await evaluate("document.querySelectorAll('[data-sidebar-row]').length"),
    ...(args.hidden ? { visibility: out_hidden } : {}),
    ...(selectors ? { selectors } : {}),
    // --probe <expression>: evaluated in the page at the end of the window.
    ...(args.probe ? { probe: await evaluate(args.probe) } : {}),
  };
  if (withT3plus) {
    out.observers = await evaluate("window.__t3plusPerf");
    const { result: scripts } = await send("Profiler.takePreciseCoverage");
    out.calls = {};
    for (const script of scripts) {
      if (!script.url.endsWith(SCRIPT_URL)) continue;
      for (const fn of script.functions) {
        const name = fn.functionName.replace(/\d+$/, "");
        if (WATCHED.includes(name)) out.calls[name] = (out.calls[name] ?? 0) + fn.ranges[0].count;
      }
    }
    await send("Profiler.stopPreciseCoverage");
  }
  return out;
}

// --selectors: Chrome's CSS selector stats (what DevTools' "selector stats"
// shows) for this tab's renderer, summed over the window, by selector text.
let traceEvents = [];
let traceDone = null;
cdp.listeners.add((message) => {
  if (message.method === "Tracing.dataCollected") traceEvents.push(...message.params.value);
  if (message.method === "Tracing.tracingComplete") traceDone?.();
});
async function traceStart() {
  traceEvents = [];
  await cdp.send("Tracing.start", { categories: ["disabled-by-default-blink.debug", "disabled-by-default-devtools.timeline", ...(process.env.INVALIDATIONS ? ["disabled-by-default-devtools.timeline.invalidationTracking"] : [])].join(","), transferMode: "ReportEvents" });
}
async function traceStop() {
  const done = new Promise((resolve) => (traceDone = resolve));
  await cdp.send("Tracing.end");
  await done;
  const { frameTree } = await send("Page.getFrameTree");
  const frame = frameTree.frame.id;
  const pid = traceEvents.find((e) => [e.args?.data?.frame, e.args?.beginData?.frame, e.args?.frame].includes(frame))?.pid;
  const bySelector = new Map();
  let recalcs = 0;
  for (const event of traceEvents) {
    if (event.pid !== pid || event.name !== "SelectorStats") continue;
    recalcs += 1;
    for (const t of event.args?.selector_stats?.selector_timings ?? []) {
      const entry = bySelector.get(t.selector) ?? { us: 0, attempts: 0, matches: 0, sheet: t.style_sheet_id };
      entry.us += t["elapsed (us)"] ?? t.elapsed ?? 0;
      entry.attempts += t.match_attempts ?? 0;
      entry.matches += t.match_count ?? 0;
      bySelector.set(t.selector, entry);
    }
  }
  let elements = 0;
  const reasons = {};
  for (const event of traceEvents) {
    if (event.pid !== pid) continue;
    if (event.name === "UpdateLayoutTree") elements += event.args?.elementCount ?? 0;
    if (process.env.INVALIDATIONS && /InvalidationTracking$/.test(event.name) && event.name !== "LayoutInvalidationTracking") {
      const d = event.args?.data ?? {};
      const key = [event.name.replace("InvalidationTracking", ""), d.nodeName, d.reason, d.changedAttribute, d.changedClass, d.changedPseudo, d.subtree ? "subtree" : "", d.extraData, (d.selectors ?? []).map((x) => x.selector).join(" ; ").slice(0, 160)].filter(Boolean).join(" | ");
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
  }
  // BIG_RECALCS=n: the n largest style passes (elements restyled) and the script that forced each.
  if (process.env.BIG_RECALCS) {
    const big = traceEvents.filter((e) => e.pid === pid && e.name === "UpdateLayoutTree" && e.args?.elementCount).sort((a, b) => b.args.elementCount - a.args.elementCount);
    for (const e of big.slice(0, Number(process.env.BIG_RECALCS))) {
      const st = (e.args.beginData?.stackTrace ?? []).slice(0, 3).map((f) => `${f.functionName || "?"}@${String(f.url).split("/").pop()}:${f.lineNumber}`).join(" < ");
      console.error("recalc", e.args.elementCount, Math.round((e.dur ?? 0) / 100) / 10, "ms", st || "(frame)");
    }
  }
  if (process.env.INVALIDATIONS) for (const [key, n] of Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 60)) console.error(n, key);
  return { recalcs, elements, bySelector: Object.fromEntries(bySelector) };
}

/** --all-top: self time of every sampled function on the page, T3's included. */
function allTime(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = {};
  for (let i = 0; i < profile.samples.length; i += 1) {
    const frame = byId.get(profile.samples[i]).callFrame;
    if (frame.functionName === "(idle)" || frame.functionName === "(program)") continue;
    const name = `${frame.functionName || "(anonymous)"} [${frame.url.split("/").pop() || "native"}:${frame.lineNumber + 1}]`;
    self[name] = (self[name] ?? 0) + (profile.timeDeltas[i + 1] ?? 0) / 1000;
  }
  return self;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
function merge(objects) {
  const first = objects[0];
  if (typeof first === "number") return median(objects);
  if (Array.isArray(first) || typeof first !== "object" || first === null) return first;
  const keys = new Set(objects.flatMap((o) => Object.keys(o ?? {})));
  return Object.fromEntries([...keys].map((k) => [k, merge(objects.map((o) => o?.[k] ?? (typeof first[k] === "number" ? 0 : first[k])))]));
}

const bare = [];
const ours = [];
try {
  for (let i = 0; i < runs; i += 1) {
    bare.push(await run(false));
    ours.push(await run(true));
    console.error(`run ${i + 1}/${runs}: bare ${bare.at(-1).browser.TaskDuration} ms, t3+ ${ours.at(-1).browser.TaskDuration} ms, t3+ script ${ours.at(-1).t3plusScript.ms} ms`);
  }
} finally {
  // Leave the tab as T3 alone.
  await freshPage().catch(() => {});
  cdp.close();
}
const summary = { seconds, runs, bare: merge(bare.map(({ selectors, allTop, ...o }) => o)), t3plus: merge(ours.map(({ selectors, allTop, ...o }) => o)), ...(args.probe ? { probe: { bare: bare.map((o) => o.probe), t3plus: ours.map((o) => o.probe) } } : {}), t3plusTop: ours.map((o) => o.t3plusScript.top) };
if (args["all-top"]) {
  // Functions whose median self time grew most with t3+ (any script, T3's included).
  const names = new Set([...bare, ...ours].flatMap((o) => Object.keys(o.allTop)));
  summary.allTopDiff = [...names]
    .map((name) => [name, Math.round(median(ours.map((o) => o.allTop[name] ?? 0)) - median(bare.map((o) => o.allTop[name] ?? 0)))])
    .sort((a, b) => b[1] - a[1]).slice(0, 25);
}
if (args.selectors) {
  // t3+'s rules are those of the style sheet whose selectors name t3+ most
  // often (the injected one); averaged over the t3+ runs.
  const ownSheet = (bySelector) => {
    const counts = new Map();
    for (const [sel, e] of Object.entries(bySelector)) if (sel.includes("t3plus")) counts.set(e.sheet, (counts.get(e.sheet) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const total = new Map();
  for (const o of ours) for (const [sel, e] of Object.entries(o.selectors.bySelector)) {
    const t = total.get(sel) ?? { us: 0, attempts: 0, matches: 0, ours: e.sheet === ownSheet(o.selectors.bySelector) };
    t.us += e.us / runs; t.attempts += e.attempts / runs; t.matches += e.matches / runs;
    total.set(sel, t);
  }
  const sum = (pred) => Math.round([...total.values()].filter(pred).reduce((a, e) => a + e.us, 0) / 1000);
  const bareMs = Math.round(bare.reduce((a, o) => a + Object.values(o.selectors.bySelector).reduce((b, e) => b + (e["us"] ?? 0), 0), 0) / runs / 1000);
  summary.selectors = {
    recalcs: { bare: median(bare.map((o) => o.selectors.recalcs)), t3plus: median(ours.map((o) => o.selectors.recalcs)) },
    elements: { bare: median(bare.map((o) => o.selectors.elements)), t3plus: median(ours.map((o) => o.selectors.elements)) },
    ms: { bare: bareMs, t3plusT3Rules: sum((e) => !e.ours), t3plusOwnRules: sum((e) => e.ours) },
    top: [...total].filter(([, e]) => e.ours).sort((a, b) => b[1].us - a[1].us).slice(0, Number(args.selectors) || 30)
      .map(([sel, e]) => [Math.round(e.us / 100) / 10, Math.round(e.attempts), Math.round(e.matches), sel]),
  };
}
const text = JSON.stringify(summary, null, 2);
if (args.out) await writeFile(args.out, text);
console.log(text);
