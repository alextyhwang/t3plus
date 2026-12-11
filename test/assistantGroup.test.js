import assert from "node:assert/strict";
import { test } from "node:test";
import { createGroupViewStore, mergeGroupVisibility, planAssistantGroup } from "../src/assistantGroup.js";
import { parseBotFeedText, routineMatcher } from "../src/botFeed.js";
import { botSummaryText, nextRunText, ROUTINE_RANK, routineState } from "../src/botSummary.js";
import { classifyBots, classifyBotsWithFallback } from "../src/bots.js";
import { DEFAULT_BOT_MARKER, STORAGE_KEYS, T3PLUS } from "../src/config.js";
import { findSidebarInner, scanSidebar } from "../src/sidebar.js";
import { createApp, createDom, createFakeChromeStorage, settle } from "./helpers.js";

// Neutral stand-in data: one router bot ("Dispatcher") in project "ops".
const GROUP = { botThreadId: "bot1", projectId: "p-ops", label: "Dispatcher", skipTitlePrefixes: ["Worker:"] };
const BOT_TITLE = "[[t3plus:bot:v1]] Dispatcher";

const attr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * A T3 card row (SidebarThreadRow.tsx card variant): project icon + name +
 * status slot; the title; the meta line (branch, then the icon group: the
 * computer icon and the agent icon, last).
 */
function cardRow({ key, title, project = "ops", status = null, parent = null, current = false }) {
  const label = [title, status, project].filter(Boolean).join(", ");
  return `
    <li data-thread-item="${attr(key)}" class="list-none">
      <div role="button" tabindex="0" data-sidebar-row="${attr(key)}"${parent ? ` data-sidebar-parent="${attr(parent)}"` : ""}
           aria-label="${attr(label)}"${current ? ' aria-current="page"' : ""} data-testid="sidebar-row-card">
        <span class="sr-only">${attr(title)}</span>
        <div class="relative z-10">
          <div class="h-5"><img class="project-icon" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span class="truncate">${attr(project)}</span><span class="group/sidebar-status-slot">${attr(status ?? "3h")}</span></div>
          <div class="mt-1"><span aria-hidden="true" dir="auto" class="truncate">${attr(title)}</span></div>
          <div class="mt-0.5"><span class="branch">main</span><span aria-hidden="true" class="icons"><svg class="computer"></svg><span class="agent"></span></span></div>
        </div>
      </div>
    </li>`;
}

/** T3's shelf header (SidebarSectionHeader): its own <li> in the flat list, before its rows. */
function shelfHeader(name, count = 1) {
  return `<li class="list-none"><div data-sidebar-row="shelf:${name}" role="button">${name} <span>${count}</span></div></li>`;
}

function sidebar(rows) {
  return `
  <div data-slot="sidebar-container">
    <div data-sidebar="sidebar" data-slot="sidebar-inner">
      <div data-slot="scroll-area"><div data-slot="scroll-area-viewport">
        <div data-sidebar="content" data-slot="sidebar-content">
          <div data-slot="sidebar-group"><ul role="presentation" id="thread-list">${rows.join("")}</ul></div>
        </div>
      </div></div>
    </div>
  </div>`;
}

const ROWS = {
  bot: cardRow({ key: "env1:bot1", title: BOT_TITLE, status: "Working" }),
  helper: cardRow({ key: "env1:bot2", title: "[[t3plus:bot:v1]] Helper", project: "games" }),
  other: cardRow({ key: "env1:x1", title: "Fix login", project: "api" }),
  child: cardRow({ key: "env1:o1", title: "Draft release notes", status: "Working" }),
  child2: cardRow({ key: "env1:o2", title: "Compare hosting plans" }),
  worker: cardRow({ key: "env1:o3", title: "Worker: check calendar" }),
  workingShelf: cardRow({ key: "env1:o4", title: "Renew the domain", parent: "shelf:working", status: "Working" }),
  workingWorker: cardRow({ key: "env1:o9", title: "Worker: water the plants", parent: "shelf:working", status: "Working" }),
  settled: cardRow({ key: "env1:o5", title: "Archive invoices", parent: "shelf:settled" }),
  snoozed: cardRow({ key: "env1:o6", title: "Follow up next week", parent: "shelf:snoozed" }),
  subagent: cardRow({ key: "env1:o7", title: "/root/audit", parent: "env1:o1" }),
  otherEnv: cardRow({ key: "env2:o8", title: "Same name, other machine" }),
};
// The Assistant's threads that want the owner: unread done (T3's check), a question, a failed run.
const WANTING = {
  fresh: cardRow({ key: "env1:o10", title: "Book the dentist", status: "Done" }),
  asks: cardRow({ key: "env1:o11", title: "Pick a flight", status: "Input" }),
  broke: cardRow({ key: "env1:o12", title: "Sync the calendar", status: "Failed" }),
};

const FEED = parseBotFeedText(
  JSON.stringify({
    version: 1,
    environmentId: "env1",
    assistant: { projectId: "p-ops", title: "ops" },
    bots: { bot1: { text: "Started two threads.", role: "assistant", projectId: "p-ops", status: "idle", pinned: true, children: 2 } },
    threads: {
      o1: { title: "Draft release notes", projectId: "p-ops", status: "working", children: 3 },
      o2: { title: "Compare hosting plans", projectId: "p-ops", status: "idle", children: 0 },
      o4: { title: "Renew the domain", projectId: "p-ops", status: "working", children: 1 },
      x2: { title: "Another project's thread", projectId: "p-api", status: "idle" },
    },
  }),
);

function scanOf(rows, path = "/env1/x1") {
  const dom = createDom(path, sidebar(rows));
  const scan = scanSidebar(findSidebarInner(dom.window.document));
  return { dom, scan, bots: classifyBots(scan, DEFAULT_BOT_MARKER) };
}

const keys = (rows) => rows.map((r) => r.key);
/** The Assistant's threads T3 renders (not drawn from the feed). */
const rowKeys = (items) => keys(items.filter((item) => !item.standIn));
const liKeys = (set) => [...set].map((li) => li.getAttribute("data-thread-item")).sort();

test("worker threads are skipped only when the title starts with the exact prefix", () => {
  const rows = [
    ROWS.bot,
    cardRow({ key: "env1:k1", title: "  Worker: leading spaces" }),
    cardRow({ key: "env1:k2", title: "Ask the Worker: later" }),
    cardRow({ key: "env1:k3", title: "worker: lower case" }),
  ];
  const { scan, bots } = scanOf(rows);
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED });
  assert.deepEqual(rowKeys(plan.items), ["env1:k2", "env1:k3"]);
  assert.deepEqual(keys(plan.elsewhere), ["env1:k1"], "a skipped worker still reads as the Assistant's");
  const noPrefixes = planAssistantGroup({ scan, group: { ...GROUP, skipTitlePrefixes: undefined }, bots, feed: FEED });
  assert.deepEqual(rowKeys(noPrefixes.items), ["env1:k1", "env1:k2", "env1:k3"], "no prefixes: nothing skipped");
});

test("the fold state is one flag per section; older flags in storage are ignored", async () => {
  const storage = createFakeChromeStorage();
  const store = createGroupViewStore(storage.area, storage.onChanged);
  assert.deepEqual(await store.load(), { assistant: true, routines: true }, "open by default");
  storage.area.data.set(STORAGE_KEYS.assistantGroup, { assistant: false, bots: false, expanded: false });
  assert.deepEqual(await store.load(), { assistant: false, routines: true });
  storage.area.data.set(STORAGE_KEYS.assistantGroup, { normal: false, routines: false });
  assert.deepEqual(await store.load(), { assistant: true, routines: false });
});

test("bot feed: threads and thread state are parsed with safe defaults", () => {
  assert.equal(FEED.environmentId, "env1");
  const bot = FEED.entries.get("bot1");
  assert.deepEqual([bot.projectId, bot.status, bot.children], ["p-ops", "idle", 2]);
  assert.equal(FEED.threads.get("o1").children, 3);
  const odd = parseBotFeedText(JSON.stringify({ version: 1, bots: {}, threads: { a: { title: "x", status: "exploding", children: -4 }, b: { title: "" }, "c d": { title: "y" } } }));
  assert.deepEqual([...odd.threads.keys()], ["a"]);
  assert.equal(odd.threads.get("a").status, "idle");
  assert.equal(odd.threads.get("a").children, 0);
  // Feeds from before this version still parse (no threads section).
  assert.equal(parseBotFeedText(JSON.stringify({ version: 1, bots: { b: { text: "hi" } } })).threads.size, 0);
});

test("the Assistant heads its project's inbox threads, other bots follow, and the rest stays in the inbox or shelves", () => {
  const { scan, bots } = scanOf(Object.values(ROWS));
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, routeKey: "env1:x1" });
  assert.equal(plan.header.thread, null, "the Assistant's row is t3+'s");
  assert.equal(plan.header.key, "env1:bot1", "keyed by the old bot's id, so its face and profiles carry over");
  assert.equal(plan.header.label, "Dispatcher");
  assert.equal(plan.header.status, "working", "from its threads");
  // Non-running threads stay under Home. Running threads stay in Working, with the feed's sub-thread count.
  assert.deepEqual(keys(plan.items), ["env1:o2"]);
  assert.deepEqual(keys(plan.workingItems), ["env1:o1", "env1:o4"]);
  assert.equal(plan.workingItems[0].children, 3);
  assert.equal(plan.workingItems[1].thread.parent, "shelf:working", "T3's Working copy stays in Working");
  assert.deepEqual(keys(plan.routines), ["env1:bot2"], "every other bot row is a routine");
  assert.deepEqual(liKeys(plan.hidden), ["env1:bot1"], "the old bot thread's row is hidden");
  // The Assistant's threads elsewhere read as its own: in Snoozed and Settled (o6, o5),
  // and workers (o3 in the inbox, o9 in Working); sub-threads and other projects never.
  assert.deepEqual(plan.elsewhere.map((t) => t.key).sort(), ["env1:o3", "env1:o5", "env1:o6", "env1:o9"]);
  // Summary: o1 working (inbox), o4 working (in T3's Working shelf). o2 is read
  // (no status), so not done. The Working-shelf worker (o9) is skipped; settled and
  // snoozed threads are not counted.
  assert.equal(plan.working, 2);
  assert.equal(plan.openThreads, 3, "inbox and Working count once; workers, sub-threads, Snoozed and Settled are excluded");
});

test("summary counts threads T3 is not showing from the feed (a closed Working shelf)", () => {
  const { scan, bots } = scanOf([ROWS.bot, ROWS.child2]);
  const feed = parseBotFeedText(JSON.stringify({
    version: 1, environmentId: "env1", bots: { bot1: { projectId: "p-ops" } },
    threads: {
      o2: { title: "Compare hosting plans", projectId: "p-ops", status: "working" },
      r1: { title: "Running elsewhere", projectId: "p-ops", status: "working" },
      r2: { title: "Needs an answer", projectId: "p-ops", status: "attention" },
      r3: { title: "Worker: skipped", projectId: "p-ops", status: "working" },
      r4: { title: "Other project", projectId: "p-api", status: "working" },
      r5: { title: "Finished and read", projectId: "p-ops", status: "idle" },
    },
  }));
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed });
  // o2 is on screen: T3's row (no status: read) wins over the feed's "working".
  assert.equal(plan.working, 1);
  assert.deepEqual(plan.requests, { approvals: 0, questions: 0, attention: 1, failed: 0 });
  assert.equal(plan.openThreads, 4, "includes read threads and threads in a closed shelf without duplicating rendered rows");
});

test("a brand-new thread not yet in the feed joins by the project's title from the feed", () => {
  const fresh = cardRow({ key: "env1:new", title: "Just started" });
  const { scan, bots } = scanOf([fresh, ROWS.other]);
  assert.deepEqual(rowKeys(planAssistantGroup({ scan, group: GROUP, bots, feed: FEED }).items), ["env1:new"]);
  // A feed without the project's title gives nothing to compare with: not guessed.
  const untitled = parseBotFeedText(JSON.stringify({ version: 1, environmentId: "env1", bots: {} }));
  assert.deepEqual(planAssistantGroup({ scan, group: GROUP, bots, feed: untitled }).items, []);
});

test("the Assistant always heads the list, drawn by t3+, with no bot thread", () => {
  const { scan, bots } = scanOf([ROWS.child, ROWS.other]);
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, knownBots: { "env1:bot1": { title: BOT_TITLE } } });
  assert.equal(plan.header.thread, null);
  assert.equal(plan.header.key, "env1:bot1");
  assert.equal(plan.header.label, "Dispatcher");
  assert.equal(plan.header.status, "working", "o1 on screen and o4 in the feed are running");
  assert.equal(plan.header.current, false);
  assert.equal(planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, assistantOpen: true }).header.current, true, "its draft is open");
  // Running threads stay in Working, including rows drawn from a closed shelf's feed.
  assert.deepEqual(plan.items, []);
  assert.deepEqual(plan.workingItems.map((item) => [item.key, item.standIn, item.title ?? null]), [
    ["env1:o1", false, null],
    ["env1:o4", true, "Renew the domain"],
  ]);
  assert.equal(planAssistantGroup({ scan, group: { ...GROUP, label: undefined }, bots, feed: FEED }).header.label, "Assistant");
  assert.equal(planAssistantGroup({ scan, group: { ...GROUP, projectId: null }, bots, feed: FEED }), null, "a project is required");
  assert.equal(planAssistantGroup({ scan: { threads: [] }, group: GROUP, feed: null }), null);
  assert.equal(planAssistantGroup({ scan, group: null, feed: FEED }), null);
});

test("a folded Assistant hides its rows, except the open thread and running ones", () => {
  const { scan, bots } = scanOf([ROWS.bot, ROWS.helper, ROWS.child, ROWS.child2, ROWS.other, ROWS.worker]);
  const folded = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, view: { assistant: false } });
  assert.deepEqual(liKeys(folded.hidden), ["env1:bot1", "env1:o2"], "only the Assistant's threads fold; o1 is running");
  assert.ok(folded.workingItems.some((item) => item.key === "env1:o4"), "a drawn running thread stays in Working");
  const open = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, routeKey: "env1:o2", view: { assistant: false } });
  assert.deepEqual(liKeys(open.hidden), ["env1:bot1"], "the open one stays");
});

test("mergeGroupVisibility: the Assistant's rows follow it through profiles; closed sections hide", () => {
  const { scan, bots } = scanOf([ROWS.bot, ROWS.child, ROWS.child2, ROWS.other]);
  const li = (key) => scan.threads.find((t) => t.key === key).li;
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED });
  const profileHid = { hidden: new Set([li("env1:o1"), li("env1:o2"), li("env1:x1")]), outside: null, visibleThreads: 1 };
  assert.deepEqual(liKeys(mergeGroupVisibility(profileHid, plan, true).hidden), ["env1:bot1", "env1:x1"]);
  assert.deepEqual(liKeys(mergeGroupVisibility({ hidden: new Set(), outside: null }, plan, false).hidden), ["env1:bot1", "env1:o1", "env1:o2"]);
  assert.equal(mergeGroupVisibility(profileHid, null, true), profileHid);
});

// ---------- In the app (jsdom) ----------

function startApp(rows, { path = "/env1/x1", feed = FEED, storage = createFakeChromeStorage(), group = GROUP } = {}) {
  const dom = createDom(path, sidebar(rows));
  const botFeed = { readCache: async () => feed, load: async () => feed };
  const groupViewStore = createGroupViewStore(storage.area, storage.onChanged);
  const { app } = createApp(dom, storage, { assistantGroup: group, groupViewStore, botFeed });
  return { dom, doc: dom.window.document, app, storage };
}

const listKeys = (doc) => [...doc.querySelectorAll("#thread-list > li")].map((li) => li.getAttribute("data-thread-item") ?? li.getAttribute("data-t3plus-section") ?? li.getAttribute(T3PLUS.standInAttr));
const order = (doc, key) => Number(doc.querySelector(`[data-thread-item="${key}"], [data-t3plus-section="${key}"]`).style.getPropertyValue("--t3plus-group-order") || 0);

test("app: the Assistant on top, then the inbox, Working, Routines, Settled; rows are ordered with CSS order, never moved", async () => {
  const rows = [ROWS.other, ROWS.child, ROWS.helper, ROWS.bot, ROWS.child2, shelfHeader("working"), ROWS.workingShelf, shelfHeader("settled"), ROWS.settled];
  const { doc, app } = startApp(rows);
  const t3Order = [...doc.querySelectorAll("#thread-list > li[data-thread-item]")].map((li) => li.getAttribute("data-thread-item"));
  await app.start();
  app.watcher.flush();

  // T3's <li>s are the same nodes in the same DOM order.
  assert.deepEqual([...doc.querySelectorAll("#thread-list > li[data-thread-item]")].map((li) => li.getAttribute("data-thread-item")), t3Order);
  const header = doc.querySelector(`[${T3PLUS.standInAttr}="env1:bot1"]`);
  assert.equal(header.getAttribute(T3PLUS.groupAttr), "header");
  assert.equal(doc.querySelector('[data-thread-item="env1:bot1"]').hasAttribute("hidden"), true, "the old bot row is hidden");
  assert.equal(header.hasAttribute(T3PLUS.groupItemsAttr), true, "its threads show below it, so it sits close to them (CSS, without :has())");
  for (const li of doc.querySelectorAll(`[${T3PLUS.groupAttr}="item"]`)) li.setAttribute("hidden", "");
  for (const li of doc.querySelectorAll(`[${T3PLUS.standInAttr}][${T3PLUS.groupAttr}="item"]`)) li.remove();
  app.state.groupView = { ...app.state.groupView, assistant: false };
  app.watcher.flush();
  assert.equal(header.hasAttribute(T3PLUS.groupItemsAttr), false, "folded with nothing left below it");
  app.state.groupView = { ...app.state.groupView, assistant: true };
  app.watcher.flush();
  const shelf = (name) => doc.querySelector(`[data-sidebar-row="shelf:${name}"]`).closest("li");
  const routinesHeader = doc.querySelector(`.t3plus-routines-header[${T3PLUS.groupAttr}="routines"]`);
  assert.equal(routinesHeader.textContent, "Routines1");
  const orderOf = (li) => Number(li.style.getPropertyValue("--t3plus-group-order") || 0);
  const sequence = [
    orderOf(header),
    order(doc, "env1:o2"),
    order(doc, "env1:x1"),
    orderOf(shelf("working")),
    order(doc, "env1:o1"),
    order(doc, "env1:o4"),
    orderOf(routinesHeader),
    order(doc, "env1:bot2"),
    orderOf(shelf("settled")),
    order(doc, "env1:o5"),
  ];
  assert.deepEqual([...sequence].sort((a, b) => a - b), sequence, "Assistant, its threads, inbox, Working, Routines, then Settled");
  assert.equal(order(doc, "env1:o4") > order(doc, "env1:o2"), true, "running threads follow Home in Working");
  assert.equal(doc.querySelector('[data-t3plus-section="bots"]'), null, "no Bots header");
  assert.equal(doc.querySelector('[data-t3plus-section="normal"]'), null, "the inbox has no extra section header");
  // The Assistant's running thread remains in T3's Working section, as T3's
  // card (not an "item": no Home indent or one-line layout, no t3+ count pill).
  assert.equal(doc.querySelector('[data-thread-item="env1:o4"]').getAttribute(T3PLUS.groupAttr), "working");
  assert.equal(doc.querySelector('[data-sidebar-row="env1:o4"] [dir]').hasAttribute(T3PLUS.subCountAttr), false);
  assert.equal(shelf("working").hasAttribute("hidden"), false);
  // The inbox keeps its place: no group attribute, no order.
  const inbox = doc.querySelector('[data-thread-item="env1:x1"]');
  assert.equal(inbox.hasAttribute(T3PLUS.groupAttr), false);
  assert.equal(inbox.getAttribute("style"), null);
  // Settled moves below the Routines as a block, in T3's sequence.
  assert.equal(shelf("settled").getAttribute(T3PLUS.groupAttr), "later");
  assert.equal(doc.querySelector('[data-thread-item="env1:o5"]').getAttribute(T3PLUS.groupAttr), "later");
  assert.equal(doc.querySelector('[data-thread-item="env1:bot2"]').getAttribute(T3PLUS.groupAttr), "routine");
  // Sub-thread count: t3+'s pill is for the one-line rows under Home; a running
  // thread (o1, 3 sub-threads) is T3's card in Working, with T3's own counts.
  assert.equal(doc.querySelector('[data-thread-item="env1:o1"]').getAttribute(T3PLUS.groupAttr), "working");
  assert.equal(doc.querySelector('[data-thread-item="env1:o1"] [dir="auto"]').hasAttribute(T3PLUS.subCountAttr), false);
  assert.equal(doc.querySelector('[data-thread-item="env1:o2"] [dir="auto"]').hasAttribute(T3PLUS.subCountAttr), false);
  assert.equal(doc.querySelector(".t3plus-group-end"), null, "no separator line between bots and the inbox");
  assert.equal(doc.querySelectorAll(`[${T3PLUS.standInAttr}]`).length, 1, "every row but the Assistant's is T3's own");
  app.stop();
  assert.equal(doc.querySelector(`[${T3PLUS.groupAttr}]`), null);
  assert.equal(doc.querySelector("[data-t3plus-section]"), null);
  assert.equal(doc.querySelector(`[${T3PLUS.subCountAttr}]`), null);
});

test("app: restored custom marker does not hide default-marked bots when it matches no visible rows", async () => {
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.configLocal, {
    use: "local",
    text: JSON.stringify({ version: 1, botMarker: "[[old:bot]]", profiles: [] }),
  });
  const { doc, app } = startApp([ROWS.bot, ROWS.helper, ROWS.other], { storage });
  await app.start();
  app.watcher.flush();

  assert.equal(app.state.loaded.source, "local");
  assert.equal(app.state.loaded.config.botMarker, "[[old:bot]]");
  assert.deepEqual(app.state.bots.map((bot) => bot.key), ["env1:bot1", "env1:bot2"]);
  for (const key of ["env1:bot1", "env1:bot2"]) {
    const row = doc.querySelector(`[data-sidebar-row="${key}"]`);
    assert.equal(row.getAttribute(T3PLUS.botAttr) !== null, true, key);
    assert.equal(row.querySelectorAll(".t3plus-bot-avatar").length, 1, key);
    assert.equal(row.querySelector(`[${T3PLUS.botTitleAttr}]`).textContent.includes("[[t3plus:bot:v1]]"), true, key);
  }
  app.stop();
});

test("app: a custom marker stays authoritative when it matches a visible bot", async () => {
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.configLocal, {
    use: "local",
    text: JSON.stringify({ version: 1, botMarker: "[[old:bot]]", profiles: [] }),
  });
  const custom = cardRow({ key: "env1:custom", title: "[[old:bot]] Custom", project: "ops" });
  const { doc, app } = startApp([ROWS.bot, custom, ROWS.other], { storage });
  await app.start();
  app.watcher.flush();

  assert.deepEqual(app.state.bots.map((bot) => bot.key), ["env1:custom"]);
  assert.equal(doc.querySelector('[data-sidebar-row="env1:bot1"]').hasAttribute(T3PLUS.botAttr), false);
  assert.equal(doc.querySelector('[data-sidebar-row="env1:custom"]').hasAttribute(T3PLUS.botAttr), true);
  app.stop();
});

test("app: inbox rows stay visible when legacy Normal state is closed", async () => {
  const storage = createFakeChromeStorage();
  storage.area.data.set(STORAGE_KEYS.assistantGroup, { normal: false, assistant: true });
  const { doc, app } = startApp([ROWS.bot, ROWS.helper, ROWS.child, ROWS.other, ROWS.worker], { storage, path: "/env1/o1" });
  await app.start();
  app.watcher.flush();
  const hidden = (key) => doc.querySelector(`[data-thread-item="${key}"]`).hasAttribute("hidden");
  assert.equal(doc.querySelector('[data-t3plus-section="normal"]'), null);
  assert.deepEqual(["env1:bot1", "env1:bot2", "env1:o1", "env1:x1", "env1:o3"].map(hidden), [true, false, false, false, false], "only the old bot row");
  assert.deepEqual(storage.area.data.get(STORAGE_KEYS.assistantGroup), { normal: false, assistant: true }, "legacy state is left readable but no longer controls the inbox");
  app.stop();
  assert.equal(hidden("env1:x1"), false);

  // A new tab reads the saved state.
  const next = startApp([ROWS.bot, ROWS.child, ROWS.other], { storage, path: "/env1/o1" });
  await next.app.start();
  next.app.watcher.flush();
  assert.equal(next.doc.querySelector('[data-thread-item="env1:x1"]').hasAttribute("hidden"), false);
  next.app.stop();
});

test("app: the Assistant's threads in T3's shelves (and workers in the inbox) show its name, no project name or branch", async () => {
  const { doc, app } = startApp([ROWS.bot, ROWS.child, ROWS.snoozed, ROWS.worker, ROWS.other]);
  await app.start();
  app.watcher.flush();
  for (const key of ["env1:o6", "env1:o3"]) {
    const row = doc.querySelector(`[data-sidebar-row="${key}"]`);
    assert.equal(row.hasAttribute("data-t3plus-via"), true, key);
    assert.equal(row.querySelector(".h-5 > .truncate").getAttribute("data-t3plus-via-label"), "Dispatcher");
    assert.equal(row.querySelector(".h-5 > .t3plus-via-icon"), null, "T3's own project icon stays");
    assert.equal(row.querySelector(".h-5 > .truncate").textContent, "ops", "T3's text is untouched");
    assert.equal(doc.querySelector(`[data-thread-item="${key}"]`).hasAttribute(T3PLUS.groupAttr), false, "stays in T3's place");
  }
  assert.equal(doc.querySelector('[data-sidebar-row="env1:x1"]').hasAttribute("data-t3plus-via"), false, "other projects untouched");
  assert.equal(doc.querySelector('[data-sidebar-row="env1:o1"]').hasAttribute("data-t3plus-via"), true, "running rows in Working read as the Assistant");
  app.stop();
  assert.equal(doc.querySelector("[data-t3plus-via], .t3plus-via-icon, [data-t3plus-via-label]"), null);
});

test("app: the Assistant's second line is its summary and chevron; the chevron folds only its threads", async () => {
  const storage = createFakeChromeStorage();
  const { dom, doc, app } = startApp([ROWS.bot, ROWS.helper, ROWS.child, ROWS.child2, ROWS.workingShelf, ROWS.other], { storage });
  await app.start();
  app.watcher.flush();
  const row = doc.querySelector(`[${T3PLUS.standInAttr}="env1:bot1"]`);
  // The Assistant's second line describes the workload.
  const summary = row.querySelector(".t3plus-standin-body > .t3plus-bot-summary");
  assert.ok(summary, "in the Assistant's second line");
  assert.equal(summary.hasAttribute("data-t3plus-bot-hide"), false);
  const chips = [...summary.querySelectorAll(".t3plus-bot-summary-count")].map((c) => [c.dataset.status, c.textContent]);
  assert.deepEqual(chips, [["working", "2 threads running · 3 open"]], "running work and the total open-thread count");
  assert.equal(summary.querySelector(".t3plus-bot-summary-counts").getAttribute("aria-label"), "2 threads running · 3 open");
  const toggle = summary.querySelector(".t3plus-bot-summary-toggle");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await settle();
  assert.equal(dom.window.location.pathname, "/env1/x1", "the chevron does not open the Assistant");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  const hidden = (key) => doc.querySelector(`[data-thread-item="${key}"]`).hasAttribute("hidden");
  assert.deepEqual(["env1:o1", "env1:o4", "env1:o2", "env1:bot1", "env1:bot2", "env1:x1"].map(hidden), [false, false, true, true, false, false], "running threads stay");
  assert.deepEqual(storage.area.data.get(STORAGE_KEYS.assistantGroup), { assistant: false, routines: true });
  app.stop();
  assert.equal(doc.querySelector(".t3plus-bot-summary"), null);
});

test("app: an idle Assistant still shows its open-thread count", async () => {
  const idleFeed = parseBotFeedText(JSON.stringify({
    version: 1,
    environmentId: "env1",
    bots: { bot1: { projectId: "p-ops", status: "idle" } },
    threads: { o2: { title: "Compare hosting plans", projectId: "p-ops", status: "idle" } },
  }));
  const { doc, app } = startApp([ROWS.bot, ROWS.child2], { feed: idleFeed });
  await app.start();
  app.watcher.flush();
  const counts = doc.querySelector(".t3plus-bot-summary-counts");
  assert.equal(counts.textContent, "1 open thread");
  assert.equal(counts.querySelector(".t3plus-bot-summary-count").dataset.status, "open");
  assert.equal(counts.getAttribute("aria-label"), "1 open thread");
  app.stop();
});

test("app: visible finished threads keep their own Done status without a duplicate summary check", async () => {
  const titleOnly = parseBotFeedText(JSON.stringify({ version: 1, environmentId: "env1", assistant: { projectId: "p-ops", title: "ops" }, bots: {} }));
  const { dom, doc, app } = startApp([ROWS.bot, WANTING.fresh, ROWS.other], { feed: titleOnly });
  await app.start();
  try {
    app.watcher.flush();
    const counts = doc.querySelector(".t3plus-bot-summary-counts");
    const finished = doc.querySelector('[data-thread-item="env1:o10"]');
    const status = finished.querySelector('[class="group/sidebar-status-slot"]');
    for (const expanded of [true, false]) {
      assert.equal(doc.querySelector(".t3plus-bot-summary-toggle").getAttribute("aria-expanded"), String(expanded));
      assert.equal(counts.querySelector('[data-status="done"]'), null);
      assert.equal(counts.querySelector("svg"), null);
      assert.equal(counts.getAttribute("aria-label"), "1 open thread");
      assert.equal(finished.hidden, false, "finished thread stays visible while folded");
      assert.equal(status.textContent, "Done", "T3 keeps the thread's own status");
      if (expanded) {
        doc.querySelector(".t3plus-bot-summary-toggle").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
        await settle();
      }
    }
  } finally {
    app.stop();
  }
});

test("folded, the Assistant keeps threads that want you (unread done, a question, failed) until read", async () => {
  const rows = [ROWS.bot, ROWS.child, ROWS.child2, WANTING.fresh, WANTING.asks, WANTING.broke, ROWS.other];
  const { scan, bots } = scanOf(rows);
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: FEED, view: { assistant: false } });
  // Working: o1, and o4 from the feed (not on screen).
  assert.equal(plan.working, 2);
  assert.deepEqual(liKeys(plan.hidden), ["env1:bot1", "env1:o2"], "read threads fold; running o1 and o10, o11, o12 stay");
  // Opened and left: T3 drops the Done status (read), and the row folds away.
  const read = scanOf([ROWS.bot, ROWS.child, ROWS.child2, cardRow({ key: "env1:o10", title: "Book the dentist" }), WANTING.asks, WANTING.broke, ROWS.other]);
  const after = planAssistantGroup({ scan: read.scan, group: GROUP, bots: read.bots, feed: FEED, view: { assistant: false } });
  assert.deepEqual(liKeys(after.hidden), ["env1:bot1", "env1:o10", "env1:o2"]);
  // While open it stays, whatever its status.
  const open = planAssistantGroup({ scan: read.scan, group: GROUP, bots: read.bots, feed: FEED, routeKey: "env1:o10", view: { assistant: false } });
  assert.deepEqual(liKeys(open.hidden), ["env1:bot1", "env1:o2"]);
});

const ROW_CSS = async () => {
  const css = (await import("node:fs")).readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8");
  const block = css.split("/* ---------- Title-first thread rows ----------")[1].split("/* ---------- The Assistant's threads outside the bots")[0];
  return { css, block, rules: block.replace(/\/\*[\s\S]*?\*\//g, "") };
};

test("CSS: thread rows find T3's top line by position, never by .h-5 (T3 Nightly gives the title line h-5 too)", async () => {
  const { rules } = await ROW_CSS();
  assert.doesNotMatch(rules, /\.h-5/, "a .h-5 selector also hits Nightly's title line (hid Home titles in 0.23.4)");
  assert.match(rules, /:has\(> :first-child > \.group\\\/sidebar-status-slot\)/);
});

test("CSS: Home rows are flush; title-first rows under Title first, one line without it", async () => {
  const { css, block } = await ROW_CSS();
  assert.doesNotMatch(css, /li\[data-t3plus-group="item"\] \{\s*padding-inline-start/, "no folder indent under Home");
  const home = block.split("/* ---------- The Assistant's threads (under its row) ----------")[1];
  // Title first: the shared title-first grid, only the project name hidden (Latest: on the top line; Nightly: in its wrapper).
  assert.match(home, /html\[data-t3plus-title-first\] li\[data-t3plus-group="item"\][^{]*> :first-child > \.truncate,\s*html\[data-t3plus-title-first\][^{]*> :first-child > div:not\(\.group\\\/sidebar-status-slot\) > \.truncate \{\s*display: none !important;/);
  // Off: one line, scoped so it never fights the title-first grid.
  assert.match(home, /html:not\(\[data-t3plus-title-first\]\) li\[data-t3plus-group="item"\][^{]*\{\s*display: grid !important;/);
  assert.match(home, /min-width: 0 !important;/);
  assert.doesNotMatch(css, /> \.mt-0\\\.5::before/, "no dot before the meta line");
});

test("CSS: Title first puts the title on top, then project and the meta line's icons without its name", async () => {
  const { block } = await ROW_CSS();
  const tf = block.split("/* ---------- The Assistant's threads (under its row)")[0];
  assert.match(tf, /> \.mt-1 > \[dir\] \{\s*grid-area: 1 \/ 1 \/ 2 \/ 5;/, "title on line 1");
  assert.match(tf, /> :first-child > \.truncate \{\s*grid-area: 2 \/ 3;/, "Latest: project on line 2");
  assert.match(tf, /> :first-child > div:not\(\.group\\\/sidebar-status-slot\) \{\s*grid-area: 2 \/ 1 \/ 3 \/ 4;/, "Nightly: icon and project wrapper on line 2");
  assert.match(tf, /> \.mt-0\\\.5 \{\s*grid-area: 2 \/ 4 \/ 3 \/ 6;\s*justify-self: end;/, "meta icons at the end of line 2");
  assert.match(tf, /> \.mt-0\\\.5 > \.truncate:not\(\[aria-hidden="true"\]\),[^{]*> \.mt-0\\\.5 > span:not\(\[aria-hidden="true"\]\) > \.truncate \{\s*display: none !important;/, "computer name hidden (Latest and Nightly)");
  assert.match(tf, /html\[data-t3plus-title-first\] \[data-sidebar-row\]\[role="button"\]:not\(\[data-t3plus-bot\]\)/, "scoped to the setting, never bot rows");
});

test("app: a running thread in T3's closed Working shelf is drawn in Working and opens its thread", async () => {
  // The Working shelf is closed: T3 renders its header but not o4. The feed says o4 is running.
  const { dom, doc, app } = startApp([ROWS.bot, ROWS.child2, ROWS.other, shelfHeader("working", 1)]);
  await app.start();
  app.watcher.flush();
  try {
    const drawn = doc.querySelector(`[${T3PLUS.standInAttr}="env1:o4"]`);
    assert.ok(drawn, "drawn from the feed");
    assert.equal(drawn.getAttribute(T3PLUS.groupAttr), "working");
    assert.equal(drawn.querySelector(".t3plus-standin-title").textContent, "Renew the domain");
    assert.equal(drawn.querySelector(".t3plus-standin-title").getAttribute(T3PLUS.subCountAttr), "1");
    assert.equal(drawn.querySelector(".t3plus-standin-status").getAttribute("data-status"), "working");
    assert.ok(order(doc, "env1:o2") < Number(drawn.style.getPropertyValue("--t3plus-group-order")), "running work follows Home in Working");
    // o1 is in the feed as running too, and not rendered: also drawn in Working.
    assert.ok(doc.querySelector(`[${T3PLUS.standInAttr}="env1:o1"]`));
    // T3's Working header remains visible.
    assert.equal(doc.querySelector('[data-sidebar-row="shelf:working"]').closest("li").hasAttribute("hidden"), false);
    // Folded, running threads stay.
    doc.querySelector(".t3plus-bot-summary-toggle").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await settle();
    assert.equal(drawn.hasAttribute("hidden"), false);
    assert.equal(doc.querySelector('[data-thread-item="env1:o2"]').hasAttribute("hidden"), true);
    dom.window.history.replaceState({ __TSR_index: 1, key: "k", __TSR_key: "k" }, "");
    drawn.querySelector('[role="button"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(dom.window.location.pathname, "/env1/o4");
  } finally {
    app.stop();
  }
  assert.equal(doc.querySelector(`[${T3PLUS.standInAttr}="env1:o4"]`), null);
});

test("app: a DOM check on an unchanged sidebar writes nothing, so it does not wake the watcher again", async () => {
  // Two running threads drawn in a closed Working shelf, with and without a later shelf after it.
  for (const rows of [
    [ROWS.bot, ROWS.child2, ROWS.other, shelfHeader("working", 2)],
    [ROWS.bot, ROWS.child2, ROWS.other, shelfHeader("working", 2), shelfHeader("settled", 0)],
  ]) {
    const { dom, doc, app } = startApp(rows);
    await app.start();
    try {
      app.watcher.flush();
      assert.ok(doc.querySelector(`[${T3PLUS.standInAttr}="env1:o1"]`) && doc.querySelector(`[${T3PLUS.standInAttr}="env1:o4"]`), "both drawn");
      const records = [];
      const observer = new dom.window.MutationObserver((batch) => records.push(...batch));
      observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true });
      app.watcher.flush();
      app.watcher.flush();
      records.push(...observer.takeRecords());
      observer.disconnect();
      assert.deepEqual(records.map((r) => `${r.type} ${r.attributeName ?? ""} ${r.target.getAttribute?.(T3PLUS.standInAttr) ?? r.target.nodeName}`), []);
    } finally {
      app.stop();
    }
  }
});

test("app: the Assistant's row opens its project's draft through T3's router", async () => {
  const { dom, doc, app } = startApp([ROWS.child, ROWS.other]);
  await app.start();
  try {
    app.watcher.flush();
    const header = doc.querySelector(`[${T3PLUS.standInAttr}="env1:bot1"]`);
    assert.equal(header.getAttribute(T3PLUS.groupAttr), "header");
    assert.ok(header.querySelector(".t3plus-bot-avatar").style.getPropertyValue("--t3plus-bot-fill"));
    assert.equal(header.querySelector(".t3plus-standin-title"), null, "no latest message: the summary line instead");
    assert.ok(header.querySelector(".t3plus-bot-summary .t3plus-bot-summary-toggle"));

    // T3 keeps one draft per project; a sent (promoted) draft is not reused.
    dom.window.localStorage.setItem("t3code:composer-drafts:v1", JSON.stringify({ version: 1, state: { draftThreadsByThreadKey: {
      sent: { environmentId: "env1", projectId: "p-ops", threadId: "t-sent", promotedTo: { environmentId: "env1", threadId: "t-sent" } },
      other: { environmentId: "env1", projectId: "p-api", threadId: "t-api" },
      d1: { environmentId: "env1", projectId: "p-ops", threadId: "t-new" },
    } } }));
    const pops = [];
    dom.window.addEventListener("popstate", (event) => pops.push(event.state));
    dom.window.history.replaceState({ __TSR_index: 4, key: "k", __TSR_key: "k" }, "");
    header.querySelector('[role="button"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(dom.window.location.pathname, "/draft/d1");
    assert.equal(pops.length, 1);
    assert.equal(pops[0].__TSR_index, 5, "the next history entry, as T3's router expects");

    // No draft kept for the project: T3's index starts one.
    dom.window.localStorage.removeItem("t3code:composer-drafts:v1");
    header.querySelector('[role="button"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(dom.window.location.pathname, "/");
  } finally {
    app.stop();
  }
});

test("app: sections off with Bots off, and without a configured group", async () => {
  const { doc, app } = startApp([ROWS.bot, ROWS.child]);
  await app.start();
  app.watcher.flush();
  assert.ok(doc.querySelector(`[${T3PLUS.groupAttr}]`));
  await app.actions.setSidebarFeature("bots", false);
  app.watcher.flush();
  assert.equal(doc.querySelector(`[${T3PLUS.groupAttr}]`), null);
  app.stop();

  const off = startApp([ROWS.bot, ROWS.child], { group: null });
  await off.app.start();
  off.app.watcher.flush();
  assert.equal(off.doc.querySelector(`[${T3PLUS.groupAttr}]`), null);
  off.app.stop();
});

test("CSS: without Title first, the Assistant's threads are one line (face, title, agent icon, status); branch, computer and project name hidden", async () => {
  const { block } = await ROW_CSS();
  const home = block.split("/* ---------- The Assistant's threads (under its row) ----------")[1];
  assert.match(home, /> :first-child > :not\(\.group\\\/sidebar-status-slot\):not\(img\):not\(div\)/, "Latest: pin and name hidden on the status line, the face kept");
  assert.match(home, /> :first-child > div:not\(\.group\\\/sidebar-status-slot\) > :not\(img\)/, "Nightly: the wrapper keeps only the face");
  assert.match(home, /> \.mt-0\\\.5 > :not\(\[aria-hidden="true"\]\)/, "branch hidden");
  assert.match(home, /> :not\(:last-child\) \{\s*display: none/, "computer icon hidden, agent icon (last) kept");
});

test("CSS: Assistant card rows keep titles placed on T3 Nightly's top line", async () => {
  const { block } = await ROW_CSS();
  const variant = block.split("/* T3 Nightly's card layout can place the title on the top line")[1];
  assert.ok(variant, "the title-on-top variant is styled");
  const wrapper = String.raw`> :first-child > div:not(.group\/sidebar-status-slot)`;
  assert.match(variant, /:has\(> :first-child \[dir\]\)/, "only when the title is on the top line");
  assert.ok(variant.includes(`${wrapper} {\n  display: contents !important;`), "the nested top-line wrapper must not hide its title");
  assert.match(variant.split(`${wrapper} > [dir] {`)[1] ?? "", /^\s*grid-area: 1 \/ 2/, "the title stays in the one-line layout, after the face");
  // T3's status slot is also a flex child of the top line: a bare wrapper rule hides its Working, Done and time indicators.
  assert.doesNotMatch(variant, /> :first-child > \.flex\b/, "top-line wrapper rules must not match the status slot");
  assert.equal(variant.split("> :first-child > div").length, variant.split(wrapper).length, "every top-line wrapper rule excludes the status slot");
});

// ---------- Routines ----------

const ROUTINE_FEED = parseBotFeedText(
  JSON.stringify({
    version: 1,
    environmentId: "env1",
    bots: {
      bot1: { projectId: "p-ops", status: "idle" },
      // Scheduled threads without the marker, two of them in the Assistant's project.
      r1: { routine: true, title: "Room reservation", projectId: "p-ops", nextRunAt: "2026-11-18T08:00:00Z", lastRun: "ok" },
      r2: { routine: true, title: "Inbox rules", projectId: "p-ops", nextRunAt: "2026-11-18T09:00:00Z", lastRun: "failed" },
      r3: { routine: true, title: "Morning intake", projectId: "p-home", nextRunAt: "2026-11-18T06:00:00Z", lastRun: "ok" },
      r4: { projectId: "p-games", paused: true },
    },
    threads: { o2: { title: "Compare hosting plans", projectId: "p-ops", status: "idle" } },
  }),
);
const ROUTINE_ROWS = [
  ROWS.bot,
  cardRow({ key: "env1:r1", title: "Room reservation" }),
  cardRow({ key: "env1:r4", title: "[[t3plus:bot:v1]] Sports check", project: "games" }),
  ROWS.child2,
  cardRow({ key: "env1:r2", title: "Inbox rules" }),
  cardRow({ key: "env1:r5", title: "[[t3plus:bot:v1]] Question bot", project: "games", status: "Input" }),
  cardRow({ key: "env1:r3", title: "Morning intake", project: "home" }),
  cardRow({ key: "env1:r6", title: "[[t3plus:bot:v1]] Fresh result", project: "games", status: "Done" }),
];

test("routines: scheduled threads join the bots, leave the Assistant's list, and sort by what needs you", () => {
  const dom = createDom("/env1/x1", sidebar(ROUTINE_ROWS));
  const scan = scanSidebar(findSidebarInner(dom.window.document));
  const bots = classifyBots(scan, DEFAULT_BOT_MARKER, routineMatcher(ROUTINE_FEED));
  assert.deepEqual(bots.find((b) => b.key === "env1:r1").titleLabel, "Room reservation", "named by its title");
  assert.equal(routineMatcher(ROUTINE_FEED)("env2:r1"), false, "the same id on another machine is not this feed's routine");
  const plan = planAssistantGroup({ scan, group: GROUP, bots, feed: ROUTINE_FEED });
  assert.deepEqual(keys(plan.items), ["env1:o2"], "the Assistant keeps only its one-off threads");
  // Question, failed last run, unread result, quiet by next run, paused last.
  assert.deepEqual(keys(plan.routines), ["env1:r5", "env1:r2", "env1:r6", "env1:r3", "env1:r1", "env1:r4"]);
  assert.deepEqual(plan.routines.map((r) => r.state), ["attention", "failed", "new", "quiet", "quiet", "paused"]);
  // A question and an unread result pop up; a remembered failed last run (read) stays in the section.
  assert.deepEqual(keys(plan.routines.filter((r) => r.popped)), ["env1:r5", "env1:r6"]);
  assert.equal(plan.openThreads, 1, "routines are not the Assistant's open threads");
});

test("routines without the marker never decide which bot marker is used", () => {
  const dom = createDom("/env1/x1", sidebar([ROWS.bot, cardRow({ key: "env1:r1", title: "Room reservation" })]));
  const scan = scanSidebar(findSidebarInner(dom.window.document));
  const { bots, marker } = classifyBotsWithFallback(scan, "[[old:bot]]", routineMatcher(ROUTINE_FEED));
  assert.equal(marker, DEFAULT_BOT_MARKER, "the custom marker matches no row, so the built-in one is used");
  assert.deepEqual(keys(bots), ["env1:bot1", "env1:r1"]);
});

test("app: routines get a face, the Routines label and their state; quiet ones are marked to recede", async () => {
  const { doc, app } = startApp(ROUTINE_ROWS, { feed: ROUTINE_FEED });
  await app.start();
  app.watcher.flush();
  const li = (key) => doc.querySelector(`[data-thread-item="${key}"]`);
  for (const key of ["env1:r1", "env1:r2", "env1:r3"]) {
    assert.ok(li(key).querySelector(`[${T3PLUS.botAttr}]`), key);
    assert.ok(li(key).querySelector(".t3plus-bot-avatar"), key);
  }
  assert.equal(li("env1:r1").getAttribute("data-t3plus-routine"), "quiet");
  assert.equal(li("env1:r4").getAttribute("data-t3plus-routine"), "paused");
  assert.equal(li("env1:r5").getAttribute("data-t3plus-routine"), "attention");
  assert.equal(li("env1:r2").querySelector(`[${T3PLUS.botTitleAttr}]`).getAttribute(T3PLUS.botTitleAttr).split(" · ")[0], "Last run failed");
  assert.equal(li("env1:r4").querySelector(`[${T3PLUS.botTitleAttr}]`).getAttribute(T3PLUS.botTitleAttr), "Paused");
  assert.equal(doc.querySelector(".t3plus-routines-count").textContent, "4", "popped routines are out of the section");
  // Popped (a question, an unread result) under the Assistant's threads, above the inbox; the rest below.
  const sequence = ["env1:o2", "env1:r5", "env1:r6", "env1:r2", "env1:r3", "env1:r1", "env1:r4"].map((k) => order(doc, k));
  assert.deepEqual([...sequence].sort((a, b) => a - b), sequence);
  assert.ok(order(doc, "env1:r6") < 0, "popped routines sit above T3's inbox");
  assert.ok(order(doc, "env1:r2") > 0, "the section sits below T3's inbox");
  app.stop();
  assert.equal(doc.querySelector(".t3plus-routines-header"), null);
  assert.equal(doc.querySelector("[data-t3plus-routine]"), null);
});

test("routine second line: state first, then the next run, from schedule data only", () => {
  const now = new Date(2026, 10, 17, 12, 0);
  const at = (days, hours, minutes = 0) => new Date(2026, 10, 17 + days, hours, minutes).toISOString();
  const time = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const feed = (entry) => parseBotFeedText(JSON.stringify({ version: 1, environmentId: "env1", bots: { t: { projectId: "p", ...entry } } }));
  const line = (entry, bot = null) => botSummaryText(feed(entry), "env1:t", bot, now);
  assert.equal(line({ nextRunAt: at(0, 21) }), `Next ${time(at(0, 21))}`);
  assert.equal(line({ nextRunAt: at(1, 9) }), `Next tomorrow ${time(at(1, 9))}`);
  assert.match(line({ nextRunAt: at(3, 9) }), /^Next \S+ /, "within a week: the weekday and time");
  assert.equal(line({ nextRunAt: at(0, 11) }), "Due now");
  assert.equal(line({ nextRunAt: at(0, 21), lastRun: "failed" }), `Last run failed · next ${time(at(0, 21))}`);
  assert.equal(line({ nextRunAt: at(0, 21), paused: true }), "Paused");
  assert.equal(line({}), "All caught up");
  assert.equal(line({ nextRunAt: at(0, 21) }, { status: "working" }), "Running now");
  assert.equal(line({ nextRunAt: at(0, 21) }, { status: "done" }), `New result · next ${time(at(0, 21))}`);
  assert.equal(line({}, { status: "attention" }), "Needs you");
  assert.equal(botSummaryText(null, "env1:t", null, now), "Status unavailable");
  assert.equal(nextRunText("not a date", now), "");
  assert.deepEqual(Object.keys(ROUTINE_RANK).sort(), ["attention", "failed", "new", "paused", "quiet", "running"]);
  assert.equal(routineState("idle", { lastRun: "failed", paused: true }), "paused", "a paused routine is not counted as failing");
});

// Schedules that start a new thread each run, routines in T3's shelves, and folding.
const RUNS_FEED = parseBotFeedText(
  JSON.stringify({
    version: 1,
    environmentId: "env1",
    bots: {
      bot1: { projectId: "p-ops", status: "idle" },
      // The latest run of a daily schedule, named after the schedule and settled by its run.
      run3: { routine: true, title: "Morning intake", projectId: "p-ops", settled: true, nextRunAt: "2026-11-18T11:30:00Z", lastRun: "ok", updatedAt: "2026-11-17T11:40:00Z" },
      // Continues in one thread whose T3 title differs from the schedule's.
      r2: { routine: true, title: "Daily inbox cleanup", projectId: "p-ops", nextRunAt: "2026-11-18T09:00:00Z", lastRun: "failed" },
      // Not rendered at all (a closed shelf).
      r7: { routine: true, title: "Room booking", projectId: "p-ops", nextRunAt: "2026-11-19T09:00:00Z" },
      // Running in T3's closed Working shelf: not drawn.
      r9: { routine: true, title: "Nightly backup", projectId: "p-ops", status: "working" },
      // Running in T3's open Working shelf: T3's row stays there.
      r10: { routine: true, title: "Features orchestrator", projectId: "p-ops", status: "working" },
      r8: { routine: true, title: "Weekly report", projectId: "p-ops", nextRunAt: "2026-11-20T09:00:00Z" },
    },
    threads: { o2: { title: "Compare hosting plans", projectId: "p-ops", status: "idle" } },
    routineRuns: { run1: "run3", run2: "run3", nope: "missing" },
  }),
);
const RUNS_ROWS = [
  ROWS.bot,
  ROWS.child2,
  cardRow({ key: "env1:run1", title: "Morning intake" }),
  cardRow({ key: "env1:run2", title: "Morning intake", status: "Done" }),
  cardRow({ key: "env1:r2", title: "Organize Inbox and Email Rules" }),
  cardRow({ key: "env1:run3", title: "Morning intake", parent: "shelf:settled" }),
  cardRow({ key: "env1:r10", title: "Features orchestrator", parent: "shelf:working", status: "Working" }),
];

function runsPlan(options = {}) {
  const dom = createDom("/env1/x1", sidebar(RUNS_ROWS));
  const scan = scanSidebar(findSidebarInner(dom.window.document));
  const bots = classifyBots(scan, DEFAULT_BOT_MARKER, routineMatcher(RUNS_FEED));
  return { bots, plan: planAssistantGroup({ scan, group: GROUP, bots, feed: RUNS_FEED, ...options }) };
}

test("routines are named after their schedule; earlier runs leave the sidebar; shelved and unrendered routines are drawn, running ones stay in Working", () => {
  assert.deepEqual([...RUNS_FEED.runs.keys()], ["run1", "run2"], "runs of an unknown routine are dropped");
  const { bots, plan } = runsPlan({ now: new Date("2026-11-17T12:00:00Z") });
  assert.equal(bots.find((b) => b.key === "env1:r2").titleLabel, "Daily inbox cleanup");
  assert.deepEqual(keys(plan.items), ["env1:o2"], "earlier runs are not the Assistant's threads");
  assert.equal(plan.openThreads, 1);
  assert.deepEqual(liKeys(plan.hidden), ["env1:bot1", "env1:run1", "env1:run2", "env1:run3"], "earlier runs, the shelf copy and the old bot row are hidden");
  // Failed, then quiet by next run. Running routines (r9, r10) are in T3's Working shelf, not here.
  assert.deepEqual(keys(plan.routines), ["env1:r2", "env1:run3", "env1:r7", "env1:r8"]);
  assert.deepEqual(plan.routines.map((r) => [r.standIn, r.label ?? null, r.state]), [
    [false, null, "failed"],
    [true, "Morning intake", "quiet"],
    [true, "Room booking", "quiet"],
    [true, "Weekly report", "quiet"],
  ]);
  assert.match(plan.routines[1].line, /^Next /);
  // The open earlier run stays where T3 put it.
  const open = runsPlan({ routeKey: "env1:run1" }).plan;
  assert.deepEqual(liKeys(open.hidden), ["env1:bot1", "env1:run2", "env1:run3"]);
});

test("folded Routines keep the ones that want you and the open one", () => {
  const { plan } = runsPlan({ routeKey: "env1:r8", view: { routines: false } });
  assert.deepEqual(plan.routines.map((r) => [r.key, r.folded]), [
    ["env1:r2", false],
    ["env1:run3", true],
    ["env1:r7", true],
    ["env1:r8", false],
  ]);
  assert.equal(plan.view.assistant, true, "the Assistant's own fold is separate");
});

test("app: the Routines header folds the section; drawn routine rows open their thread", async () => {
  const storage = createFakeChromeStorage();
  const { dom, doc, app } = startApp(RUNS_ROWS, { feed: RUNS_FEED, storage });
  await app.start();
  app.watcher.flush();
  try {
    const standIn = (key) => doc.querySelector(`[${T3PLUS.standInAttr}="${key}"]`);
    assert.equal(standIn("env1:run3").querySelector(".t3plus-standin-name").textContent, "Morning intake");
    assert.equal(standIn("env1:run3").getAttribute("data-t3plus-routine"), "quiet");
    assert.ok(standIn("env1:run3").querySelector(".t3plus-bot-avatar").style.getPropertyValue("--t3plus-bot-fill"));
    assert.equal(standIn("env1:r7").getAttribute(T3PLUS.groupAttr), "routine");
    assert.equal(doc.querySelector('[data-thread-item="env1:run3"]').hasAttribute("hidden"), true, "the Settled copy is hidden");
    assert.equal(doc.querySelector('[data-thread-item="env1:run1"]').hasAttribute("hidden"), true);
    const running = doc.querySelector('[data-thread-item="env1:r10"]');
    assert.equal(running.hasAttribute("hidden"), false, "a running routine stays in T3's Working shelf");
    assert.equal(running.hasAttribute("data-t3plus-routine"), false);
    assert.equal(standIn("env1:r10"), null);
    assert.equal(standIn("env1:r9"), null, "a running routine T3 does not render is not drawn");
    const toggle = doc.querySelector(".t3plus-routines-toggle");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(doc.querySelector(".t3plus-routines-count").textContent, "4");
    toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await settle();
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(standIn("env1:run3").hasAttribute("hidden"), true, "quiet routines fold away");
    assert.equal(doc.querySelector('[data-thread-item="env1:r2"]').hasAttribute("hidden"), false, "a failed run stays");
    assert.equal(doc.querySelector(".t3plus-routines-count").textContent, "4", "the count stays the section's size");
    assert.deepEqual(storage.area.data.get(STORAGE_KEYS.assistantGroup), { assistant: true, routines: false });

    dom.window.history.replaceState({ __TSR_index: 1, key: "k", __TSR_key: "k" }, "");
    standIn("env1:r7").querySelector('[role="button"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(dom.window.location.pathname, "/env1/r7");
  } finally {
    app.stop();
  }
  assert.equal(doc.querySelector(".t3plus-routines-header"), null);
  assert.equal(doc.querySelector(`[${T3PLUS.standInAttr}="env1:run3"]`), null);
});

test("CSS: the Assistant's face has no frame", async () => {
  const css = (await import("node:fs")).readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8");
  assert.equal(/li\[data-t3plus-group="header"\] \.t3plus-bot-avatar\s*\{[^}]*outline/.test(css), false);
});

test("CSS: working and waiting rows have the same opacity", async () => {
  // T3 adds opacity-70 to a seen row only while it works (not while it waits).
  const css = (await import("node:fs")).readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8");
  assert.match(css, /\[data-sidebar-row\]\[role="button"\]\.opacity-70\s*\{\s*opacity:\s*1 !important;/);
});

test("CSS: a bot's name in the Working shelf is gray until hovered, focused or open", async () => {
  const css = (await import("node:fs")).readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8");
  assert.match(
    css,
    /\[data-t3plus-bot\]\[data-sidebar-parent="shelf:working"\]:not\(:hover, :focus-visible, :focus-within, \[aria-current="page"\]\) \[data-t3plus-bot-top\]::before\s*\{\s*color: color-mix\(in srgb, var\(--foreground\) 75%, transparent\);/,
  );
});
