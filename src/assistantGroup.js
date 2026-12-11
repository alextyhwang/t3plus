import { applyAvatarVars, botMood, botTitleLabel, isTopLevelThread, parseRowStatus, requestKind, resolveBotPresentation } from "./bots.js";
import { environmentFromKey as envOf, threadIdFromKey } from "./threadKey.js";
import { feedEntry, isEarlierRun } from "./botFeed.js";
import { botSummaryText, groupWorkloadSummary, ROUTINE_RANK, routineState } from "./botSummary.js";
import { SIDEBAR_ROW_PREFIX, STORAGE_KEYS, T3_SELECTORS, T3PLUS } from "./config.js";
import { createBuilder, setText, syncAttr } from "./dom.js";
import { createKeyStore } from "./storage.js";

// Bots and inbox rows (with the Assistant group). The owner keeps one
// project run by bots and every other project as plain code (see
// docs/assistant-group.md). T3's thread list reads, top to bottom:
//
//   (Assistant)     a t3+ row for the Assistant's project, which opens its
//                   new-thread draft, and the project's non-running threads under it
//   (popped)         routines that finished or want the owner (unread result, a
//                   question or approval, a failed run), until read
//   (inbox)          T3's inbox, as T3 orders it
//   Working          T3's shelf, including the Assistant's running threads;
//                   running routines stay here as T3's own rows
//   Routines        every other bot row and scheduled thread, whichever project
//                   it lives in, by next run; folds like T3's shelves. A routine
//                   T3 keeps in Snoozed or Settled (or in Working without
//                   running) or does not render is drawn here from the feed,
//                   and its shelf copy is hidden. Earlier runs of a schedule
//                   that starts a new thread each run are hidden.
//   Snoozed / Settled   T3's own shelves, in T3's order, moved below Routines
//
// The Assistant's threads that sit elsewhere (Working while they run, Snoozed,
// Settled, or a skipped worker) keep T3's card row but read as the
// Assistant's: its name in place of the project name (the project's T3 icon is
// already its face).
//
// The Assistant's threads are the other top-level threads of its project in
// T3's inbox and Working shelf, except worker threads whose title starts with
// one of the group's skipTitlePrefixes. Running and waiting threads stay in
// T3's Working shelf. A thread T3 snoozes or settles stays in that shelf.
//
// Rows stay T3's own: t3+ leaves them where they are in the DOM and orders them
// with CSS `order` (T3's list is a flex column), so T3's click, hover card,
// context menu, drag, active state and status keep working. The Assistant's
// row is t3+'s (it is the project, not a thread), and so is a routine T3 keeps
// in a shelf or does not render: a look-alike drawn from the bot feed that
// opens the thread. The old router bot thread (group.botThreadId), if T3 still
// lists it, is hidden. Nothing is written to T3.

/** Row statuses that want the owner (parseRowStatus values): unread done, a request, a failure. */
const WANTS_OWNER = new Set(["done", "attention", "failed"]);
/** Statuses that keep a thread visible under a folded Assistant: wanting the owner, or running. */
const KEEP_WHEN_FOLDED = new Set([...WANTS_OWNER, "working", "waiting"]);
const RUNNING = new Set(["working", "waiting"]);
/** Flex order used to place Assistant running rows alongside T3's Working shelf. */
const WORKING_ORDER = 1;
/** Feed statuses of a thread T3 is not rendering that still belong in a section. */
const FEED_IN_PROGRESS = new Set(["working", "attention"]);
/** Routine states that stay visible in folded Routines (routineState values). */
const ROUTINE_WANTS_OWNER = new Set(["attention", "failed", "new"]);
/** Feed statuses as parseRowStatus would read T3's row. */
const FEED_ROW_STATUS = { working: "working", attention: "attention", failed: "failed", idle: "idle" };

/** True when a title starts with one of `prefixes` (exact case): worker threads kept out of the group. */
export function hasSkippedPrefix(title, prefixes = []) {
  const text = String(title ?? "").trimStart();
  return prefixes.some((prefix) => prefix && text.startsWith(prefix));
}

/** T3's shelf for a row, from its data-sidebar-parent ("shelf:working" -> "working"), else null. */
export function rowShelf(thread) {
  const parent = thread?.parent ?? "";
  return parent.startsWith(SIDEBAR_ROW_PREFIX.shelf) ? parent.slice(SIDEBAR_ROW_PREFIX.shelf.length) : null;
}

/**
 * Decides the sections from a sidebar scan and the bot feed. Pure.
 * @param {{
 *   scan: ReturnType<import("./sidebar.js").scanSidebar>,
 *   group: { botThreadId: string, projectId: string, label?: string, skipTitlePrefixes?: string[] },
 *     botThreadId: the Assistant's id (its face and profile membership; the
 *     archived router bot's thread id, so earlier settings still apply)
 *   bots?: Array<{ key: string, thread: object }>,   classifyBots result (every bot row)
 *   feed?: ReturnType<import("./botFeed.js").parseBotFeedText> | null,
 *   knownBots?: Record<string, { title: string }>,
 *   marker?: string,                               effective bot title marker
 *   routeKey?: string | null,
 *   assistantOpen?: boolean,                       the Assistant's draft is the open page
 *   view?: { assistant: boolean, routines: boolean },    open (true) or closed
 *   now?: Date,
 * }} input
 * @returns {null | {
 *   header: { key, thread: null, label, status, current },       the Assistant (always drawn by t3+)
 *   working: number,                                             its threads running (or waiting)
 *   requests: { approvals, questions, attention, failed },        actionable work, when its kind is known
 *   openThreads: number,                                         inbox and Working, including read threads
 *   items: Array<{ key, thread, status, children, current, standIn, title, folded }>,   its non-running threads;
 *     standIn: drawn by t3+ from the feed
 *   workingItems: Array<{ key, thread, status, children, current, standIn, title }>,   its running threads in Working;
 *     standIn: drawn by t3+ when T3's Working shelf is closed
 *   routines: Array<{ key, thread, current, state, nextRunAt, standIn, label, status, line, updatedAt, folded, popped }>,
 *     other bots and routines by attention; standIn: drawn by t3+ (thread null or a shelf row);
 *     popped: it finished or wants the owner, so it sits above the inbox, out of the section
 *   elsewhere: Array<thread>,           the Assistant's threads in Snoozed, Settled, or a skipped worker
 *   view, hidden: Set<Element>,                                   <li>s a closed section hides
 * }}
 */
export function planAssistantGroup({ scan, group, bots = [], feed = null, knownBots = {}, marker, routeKey = null, assistantOpen = false, view: viewIn = {}, now = new Date() }) {
  const view = normalizeGroupView(viewIn);
  if (!group?.botThreadId || !group.projectId) return null;
  // The old router bot's own row, while T3 still lists it: hidden, never a member.
  const leftover = scan.threads.find((t) => threadIdFromKey(t.key) === group.botThreadId && isTopLevelThread(t)) ?? null;
  const environmentId = feed?.environmentId ?? (scan.threads[0] ? envOf(scan.threads[0].key) : null);
  if (!environmentId) return null;
  const headerKey = `${environmentId}:${group.botThreadId}`;
  const projectId = group.projectId;
  // The project's name on T3's rows (its title), for threads not in the feed yet.
  const projectLabel = feed?.assistant?.projectId === projectId ? feed.assistant.title : "";
  const isCurrent = (thread) => thread.key === routeKey || thread.current;

  /** Feed knowledge of a thread: an active project thread or a bot. */
  const feedOf = (id) => feed?.threads?.get(id) ?? feed?.entries.get(id) ?? null;
  const inProject = (thread) => {
    if (envOf(thread.key) !== environmentId) return false;
    const known = feedOf(threadIdFromKey(thread.key));
    if (known?.projectId && projectId) return known.projectId === projectId;
    // Not in the feed yet (a brand-new thread): the project's name on its row.
    const project = thread.folderKey ?? thread.projectKey;
    return Boolean(projectLabel && project && project === projectLabel);
  };

  const botKeys = new Set(bots.map((b) => b.key));
  const isAssistants = (thread) => !botKeys.has(thread.key) && !hasSkippedPrefix(thread.title, group.skipTitlePrefixes) && inProject(thread);
  const items = [];
  const workingItems = [];
  const routines = [];
  const elsewhere = [];
  const openThreadIds = new Set();
  // The Assistant's threads by status, wherever T3 shows them (its inbox, or
  // the Working shelf while they run), for the summary on the Assistant's row.
  let working = 0;
  const requests = { approvals: 0, questions: 0, attention: 0, failed: 0 };
  const count = (status, kind = null) => {
    if (status === "working" || status === "waiting") working += 1;
    if (status === "failed") requests.failed += 1;
    else if (status === "attention") {
      if (kind === "approval") requests.approvals += 1;
      else if (kind === "question") requests.questions += 1;
      else requests.attention += 1;
    }
  };
  const rendered = new Set();
  const hidden = new Set(leftover ? [leftover.li] : []);
  const routineOf = (key, thread, extra = {}) => {
    const entry = feedEntry(feed, key);
    const status = extra.status ?? parseRowStatus(thread.ariaLabel, thread.title);
    return {
      key,
      thread,
      current: key === routeKey || Boolean(thread?.current),
      state: routineState(status, entry),
      nextRunAt: entry?.nextRunAt ?? null,
      standIn: false,
      // T3's unread signal on the run (not the feed's remembered last result): pops it up until read.
      popped: WANTS_OWNER.has(status),
      ...extra,
    };
  };
  const itemOf = (thread, status) => ({
    key: thread.key,
    thread,
    status,
    children: feedOf(threadIdFromKey(thread.key))?.children ?? 0,
    current: isCurrent(thread),
    standIn: false,
  });
  const standIn = (key, thread, label, status) => ({
    ...routineOf(key, thread, { standIn: true, label, status }),
    line: botSummaryText(feed, key, { status, thread }, now),
    updatedAt: feedEntry(feed, key)?.updatedAt ?? null,
  });
  for (const thread of scan.threads) {
    rendered.add(threadIdFromKey(thread.key));
    if (thread === leftover || !isTopLevelThread(thread)) continue;
    // An earlier run of a new-thread schedule: its latest run is the routine.
    if (!botKeys.has(thread.key) && isEarlierRun(feed, thread.key)) {
      if (!isCurrent(thread)) hidden.add(thread.li);
      continue;
    }
    const shelf = rowShelf(thread);
    if ((!shelf || shelf === "working") && isAssistants(thread)) openThreadIds.add(threadIdFromKey(thread.key));
    // A routine in one of T3's shelves is drawn under Routines; its shelf copy is
    // hidden. A running one stays in T3's Working shelf as T3's own row.
    if (shelf && botKeys.has(thread.key)) {
      const status = parseRowStatus(thread.ariaLabel, thread.title);
      if (shelf === "working" && RUNNING.has(status)) continue;
      const bot = bots.find((b) => b.key === thread.key);
      routines.push(standIn(thread.key, thread, bot?.titleLabel || thread.title, status));
      hidden.add(thread.li);
      continue;
    }
    // Running Assistant threads stay in T3's Working shelf. They are marked as
    // Home threads in place, but are not lifted under the Home header.
    if (shelf === "working" && isAssistants(thread)) {
      const status = parseRowStatus(thread.ariaLabel, thread.title);
      (RUNNING.has(status) ? workingItems : items).push(itemOf(thread, status));
      count(status, requestKind(thread));
      continue;
    }
    // T3's other shelves (Snoozed, Settled) keep their threads; the Assistant's read as its own.
    if (shelf) {
      if (!botKeys.has(thread.key) && inProject(thread)) elsewhere.push(thread);
      continue;
    }
    if (botKeys.has(thread.key)) {
      routines.push(routineOf(thread.key, thread));
    } else if (isAssistants(thread)) {
      const status = parseRowStatus(thread.ariaLabel, thread.title);
      (RUNNING.has(status) ? workingItems : items).push(itemOf(thread, status));
      count(status, requestKind(thread));
    } else if (inProject(thread)) {
      elsewhere.push(thread);
    }
  }
  // Routines T3 is not showing (a closed shelf): drawn from the feed, named by
  // their schedule, or by the bot title last seen. A running one is in T3's
  // closed Working shelf, so it is not drawn.
  if (feed && (!feed.environmentId || feed.environmentId === environmentId)) {
    for (const [id, entry] of feed.entries) {
      if (rendered.has(id) || id === group.botThreadId || entry.status === "working") continue;
      const key = `${environmentId}:${id}`;
      const label = entry.routine ? entry.title : botTitleLabel(knownBots[key]?.title ?? "", marker);
      if (label) routines.push(standIn(key, null, label, FEED_ROW_STATUS[entry.status] ?? "idle"));
    }
  }
  // Threads T3 is not showing (a closed Working shelf): the feed's word on them.
  // Running Assistant threads are drawn in Working, not under Home.
  for (const [id, entry] of feed?.threads ?? []) {
    if (rendered.has(id) || id === group.botThreadId || (projectId && entry.projectId !== projectId)) continue;
    if (hasSkippedPrefix(entry.title, group.skipTitlePrefixes)) continue;
    openThreadIds.add(id);
    count(entry.status);
    if (!FEED_IN_PROGRESS.has(entry.status)) continue;
    const key = `${environmentId}:${id}`;
    const target = entry.status === "working" ? workingItems : items;
    target.push({ key, thread: null, status: entry.status, children: entry.children ?? 0, current: key === routeKey, standIn: true, title: entry.title });
  }
  // Non-running Home threads keep T3's order. Working rows keep the shelf order.
  const ranked = items.map((item, index) => ({ item, index }));
  ranked.sort((a, b) => Number(RUNNING.has(b.item.status)) - Number(RUNNING.has(a.item.status)) || a.index - b.index);
  items.splice(0, items.length, ...ranked.map(({ item }) => item));
  // The Working header remains visible when Assistant rows stay in it.
  // The Working shelf remains a first-class T3 section. Assistant rows are
  // left there while running, so t3+ never hides its header here.

  // The Assistant's face shows its threads' state: a request or failure first, then running work.
  const asks = requests.attention + requests.approvals + requests.questions;
  const header = {
    key: headerKey,
    thread: null,
    label: group.label || "Assistant",
    status: asks ? "attention" : requests.failed ? "failed" : working ? "working" : "idle",
    current: Boolean(assistantOpen),
  };

  // Needs you, then unread results, running, quiet, paused; ties by next run, then T3's order.
  const nextAt = (r) => (r.nextRunAt ? Date.parse(r.nextRunAt) : Infinity);
  routines.sort((a, b) => ROUTINE_RANK[a.state] - ROUTINE_RANK[b.state] || nextAt(a) - nextAt(b));

  // The Assistant's own chevron folds its non-running threads, except the open
  // one and those that want the owner (unread done, a question or approval,
  // failed). Running work is owned by the Working shelf.
  for (const item of items) {
    item.folded = !view.assistant && !item.current && !KEEP_WHEN_FOLDED.has(item.status);
    if (item.folded && !item.standIn) hidden.add(item.thread.li);
  }
  // Folded Routines keep the open one and those that want the owner the same way; popped ones are out of the section.
  for (const routine of routines) {
    routine.folded = !routine.popped && !view.routines && !routine.current && !ROUTINE_WANTS_OWNER.has(routine.state);
    if (routine.folded && !routine.standIn) hidden.add(routine.thread.li);
  }
  return {
    header,
    working,
    requests,
    items,
    workingItems,
    routines,
    elsewhere,
    openThreads: openThreadIds.size,
    view,
    hidden,
  };
}

/**
 * Profile visibility with the sections applied. The Assistant's rows follow
 * its header (shown while the profile keeps the bot); a closed section hides
 * its rows; everything else keeps the profile's decision.
 */
export function mergeGroupVisibility(visibility, plan, groupVisible) {
  if (!plan) return visibility;
  const hidden = new Set(visibility.hidden);
  for (const li of [
    plan.header.thread?.li,
    ...plan.items.map((item) => item.thread?.li),
    ...(plan.workingItems ?? []).map((item) => item.thread?.li),
  ].filter(Boolean)) {
    if (groupVisible && !plan.hidden.has(li)) hidden.delete(li);
    else hidden.add(li);
  }
  for (const li of plan.hidden) hidden.add(li);
  return { ...visibility, hidden };
}

export function normalizeGroupView(raw) {
  return { assistant: raw?.assistant !== false, routines: raw?.routines !== false };
}

/** Which Assistant group sections are open, in extension storage (a viewing choice). */
export function createGroupViewStore(area, changedEvent) {
  return createKeyStore(area, changedEvent, STORAGE_KEYS.assistantGroup, normalizeGroupView);
}

// Lucide icons (T3 uses lucide-react).
const ICONS = {
  working: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  attention: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  question: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 1 1 5.83 1c0 2-2.92 2.5-2.92 4"/><path d="M12 17h.01"/>',
  failed: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  // T3's shelf headers: ChevronDownIcon, turned -90deg while closed.
  chevron: '<path d="m6 9 6 6 6-6"/>',
};
const STATUS_LABEL = { working: "Working", attention: "Needs input", question: "Question", failed: "Failed" };
function svg(doc, name) {
  const el = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("class", `t3plus-icon t3plus-icon-${name}`);
  el.innerHTML = ICONS[name];
  return el;
}

// Orders inside T3's flex list. T3's own items are all 0: the inbox and the
// Working shelf. Routines sit after them, and T3's later shelves (Snoozed,
// Settled) after the Routines.
const ORDER = { assistant: -10000, routines: 10000, laterShelves: 20000 };
const LATER_SHELVES_ROLE = "later";
const setOrder = (li, order) => {
  const value = String(order);
  if (li.style.getPropertyValue("--t3plus-group-order") !== value) li.style.setProperty("--t3plus-group-order", value);
};

/** T3's thread list: the flex column holding the row <li>s. */
export function findThreadList(inner, scan) {
  const li = scan?.threads.find((t) => t.li.parentElement)?.li;
  return li?.parentElement ?? inner?.querySelector(T3_SELECTORS.threadList) ?? null;
}

/**
 * Draws the sections into T3's list. Idempotent: re-running after every DOM
 * check writes only what changed. Run it after bots.js decorateBotRows for the
 * same scan: the Assistant's summary goes on the bot row's botTitleLine, and
 * decorateBotRows leaves that line's preview to it (its ownedSecondLine).
 * @param {{
 *   doc, list: Element | null, plan: ReturnType<typeof planAssistantGroup>,
 *   visible: boolean,               false while the active profile hides the Assistant
 *   botPrefs: Record<string, object>,
 *   text: (kind: "bot", value: string) => string,   t3+-drawn text, covered in screenshot mode
 *   onToggle: () => void, onToggleRoutines: () => void, onOpen: (key: string) => void,
 *   onOpenAssistant?: () => void,                    the Assistant's row: its project's draft
 *   routineVisible?: (routine) => boolean,          false where the active profile hides the routine
 * }} options
 */
export function syncAssistantGroup({
  doc,
  list,
  plan,
  visible = true,
  botPrefs = {},
  text = (_k, v) => v,
  onToggle,
  onToggleRoutines,
  onOpen,
  onOpenAssistant = () => {},
  routineVisible = (routine) => !routine.thread?.li || !routine.thread.li.hasAttribute("hidden") || routine.folded,
}) {
  const root = list ?? doc;
  const lifted = new Set();
  const owned = new Set();
  const via = new Set();
  if (list && plan) {
    const h = createBuilder(doc);
    const lift = (li, role, order) => {
      lifted.add(li);
      syncAttr(li, T3PLUS.groupAttr, role);
      setOrder(li, order);
    };
    const li = headerStandIn(doc, h, list, plan, botPrefs, text, onOpenAssistant);
    syncAttr(li, "hidden", visible ? null : "");
    owned.add(li);
    owned.add(mountSummary(doc, h, li.querySelector(".t3plus-standin-body"), plan, onToggle));
    let itemShown = false;
    plan.items.forEach((item, index) => {
      const order = ORDER.assistant + 1 + index;
      if (item.standIn) {
        const li = itemStandIn(doc, h, list, item, onOpen);
        setOrder(li, order);
        syncAttr(li, "hidden", visible && !item.folded ? null : "");
        owned.add(li);
        itemShown ||= !li.hasAttribute("hidden");
        return;
      }
      lift(item.thread.li, "item", order);
      if (item.thread.titleEl) syncAttr(item.thread.titleEl, T3PLUS.subCountAttr, item.children > 0 ? item.children : null);
      itemShown ||= !item.thread.li.hasAttribute("hidden");
    });
    // The header sits close to its first visible thread (content.css).
    syncAttr(li, T3PLUS.groupItemsAttr, itemShown ? "" : null);
    const workingHeader = list.querySelector(`[${T3_SELECTORS.sidebarRowAttr}="${SIDEBAR_ROW_PREFIX.shelf}working"]`)?.closest("li") ?? null;
    const workingOpen = workingHeader?.querySelector("[aria-expanded]")?.getAttribute("aria-expanded") !== "false";
    // A stand-in belongs after the Working header and before T3's next shelf
    // (or after T3's last row). It moves only when it is outside that span:
    // re-inserting a placed row is a DOM change that wakes the watcher, which
    // then ran a check every 200 ms on an idle page, and several stand-ins
    // each "moving to the end" swapped places on every check.
    const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
    const placeWorkingStandIn = (standIn) => {
      const laterShelf = [...list.children].find((child) => {
        const row = child.querySelector?.(`[${T3_SELECTORS.sidebarRowAttr}^="${SIDEBAR_ROW_PREFIX.shelf}"]`);
        return row && row.getAttribute(T3_SELECTORS.sidebarRowAttr) !== `${SIDEBAR_ROW_PREFIX.shelf}working`;
      });
      const afterHeader = !workingHeader || Boolean(workingHeader.compareDocumentPosition(standIn) & FOLLOWING);
      if (laterShelf) {
        if (laterShelf !== standIn && !(afterHeader && standIn.compareDocumentPosition(laterShelf) & FOLLOWING)) list.insertBefore(standIn, laterShelf);
        return;
      }
      let next = standIn.nextElementSibling;
      while (next?.hasAttribute(T3PLUS.ownedAttr)) next = next.nextElementSibling;
      if (!afterHeader || next) list.append(standIn);
    };
    // Running threads stay T3's own card rows in Working, like every other
    // project's: same inset, project line (the Assistant's face and name),
    // title and environment line. Only their order is set; the "item" role
    // would fold them into the one-line rows under Home.
    plan.workingItems.forEach((item) => {
      if (item.standIn) {
        const standIn = itemStandIn(doc, h, list, item, onOpen, "working");
        placeWorkingStandIn(standIn);
        setOrder(standIn, WORKING_ORDER);
        syncAttr(standIn, "hidden", visible && workingOpen ? null : "");
        owned.add(standIn);
        return;
      }
      lifted.add(item.thread.li);
      syncAttr(item.thread.li, T3PLUS.groupAttr, "working");
      setOrder(item.thread.li, WORKING_ORDER);
      const label = text("bot", plan.header.label);
      if (markVia(item.thread.row, label, item.thread.titleEl)) via.add(item.thread.row);
    });
    const popped = plan.routines.filter((routine) => routine.popped);
    const section = plan.routines.filter((routine) => !routine.popped);
    const drawRoutine = (routine, order) => {
      if (routine.standIn) {
        const li = routineStandIn(doc, h, list, routine, botPrefs, text, onOpen);
        setOrder(li, order);
        syncAttr(li, ROUTINE_ATTR, routine.state);
        syncAttr(li, "hidden", routineVisible(routine) && !routine.folded ? null : "");
        owned.add(li);
        return;
      }
      lift(routine.thread.li, "routine", order);
      syncAttr(routine.thread.li, ROUTINE_ATTR, routine.state);
    };
    // Routines that finished or want the owner pop up above the inbox, under the Assistant's threads.
    const poppedAt = ORDER.assistant + 1 + plan.items.length;
    popped.forEach((routine, index) => drawRoutine(routine, poppedAt + index));
    // The rest sit in their section after the inbox and T3's Working shelf, above Snoozed and Settled.
    let shown = 0;
    section.forEach((routine, index) => {
      // A profile can hide a routine; folding hides it too, but it still counts.
      if (routineVisible(routine)) shown += 1;
      drawRoutine(routine, ORDER.routines + 1 + index);
    });
    if (shown) owned.add(routinesHeader(doc, h, list, shown, ORDER.routines, plan.view.routines, onToggleRoutines));
    if (section.length) for (const el of laterShelves(list, lifted, owned)) lift(el, LATER_SHELVES_ROLE, ORDER.laterShelves);
    if (plan.elsewhere.length) {
      const label = text("bot", plan.header.label);
      for (const thread of plan.elsewhere) if (markVia(thread.row, label, thread.titleEl)) via.add(thread.row);
    }
  }
  for (const row of root.querySelectorAll(`[${VIA_ATTR}]`)) if (!via.has(row)) unmarkVia(row);
  for (const el of root.querySelectorAll(`[${T3PLUS.groupAttr}]`)) {
    if (lifted.has(el) || owned.has(el)) continue;
    if (el.hasAttribute(T3PLUS.ownedAttr)) {
      el.remove();
      continue;
    }
    el.removeAttribute(T3PLUS.groupAttr);
    el.removeAttribute(ROUTINE_ATTR);
    el.style.removeProperty("--t3plus-group-order");
    if (el.getAttribute("style") === "") el.removeAttribute("style");
  }
  for (const el of root.querySelectorAll(".t3plus-bot-summary")) if (!owned.has(el)) el.remove();
  for (const el of root.querySelectorAll(`[${T3PLUS.subCountAttr}]`)) {
    // T3's rows under Home and t3+'s drawn rows; T3's Working cards show T3's own counts.
    const li = el.closest("li");
    const kept = li && (owned.has(li) || (lifted.has(li) && li.getAttribute(T3PLUS.groupAttr) === "item"));
    if (!kept) el.removeAttribute(T3PLUS.subCountAttr);
  }
}

/**
 * T3's list items from its first shelf after Working (Snoozed or Settled) to
 * the end, in DOM order: they move below the Routines together, keeping T3's
 * sequence. Rows t3+ already placed and t3+'s own rows are skipped.
 */
function laterShelves(list, lifted, owned) {
  const items = [...list.children];
  const isLaterShelf = (el) => {
    const id = el.querySelector?.(`[${T3_SELECTORS.sidebarRowAttr}^="${SIDEBAR_ROW_PREFIX.shelf}"]`)?.getAttribute(T3_SELECTORS.sidebarRowAttr) ?? "";
    // A shelf header is its own <li>; a thread row inside a shelf carries a thread key instead.
    return id.startsWith(SIDEBAR_ROW_PREFIX.shelf) && id !== `${SIDEBAR_ROW_PREFIX.shelf}working`;
  };
  const start = items.findIndex(isLaterShelf);
  if (start < 0) return [];
  return items.slice(start).filter((el) => !lifted.has(el) && !owned.has(el) && !el.hasAttribute(T3PLUS.ownedAttr));
}

const VIA_ATTR = "data-t3plus-via";
/** A routine row's state (routineState): CSS dims quiet and paused rows. */
const ROUTINE_ATTR = "data-t3plus-routine";

/** The Routines header above the routine rows, like T3's shelf headers: it folds the section. */
function routinesHeader(doc, h, list, count, order, open, onToggle) {
  let li = [...list.children].find((el) => el.getAttribute(T3PLUS.groupAttr) === "routines" && el.hasAttribute(T3PLUS.ownedAttr));
  if (!li) {
    // T3's CollapsibleSectionHeader: label, a spacer, the trailing count, the chevron.
    const button = h("button", { type: "button", class: "t3plus-routines-toggle" }, [
      h("span", { class: "t3plus-routines-label", text: "Routines" }),
      h("span", { class: "t3plus-routines-spacer", "aria-hidden": "true" }),
      h("span", { class: "t3plus-routines-count" }),
    ]);
    button.append(svg(doc, "chevron"));
    // Inside T3's list: keep presses, keys and drags away from T3's handlers.
    const stop = (event) => event.stopPropagation();
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      button.__t3plusToggle?.();
    });
    for (const type of ["pointerdown", "mousedown", "keydown", "dblclick", "contextmenu"]) button.addEventListener(type, stop);
    li = h("li", { class: "list-none t3plus-routines-header", [T3PLUS.ownedAttr]: "", [T3PLUS.groupAttr]: "routines" }, [button]);
    list.prepend(li);
  }
  setOrder(li, order);
  const button = li.firstElementChild;
  button.__t3plusToggle = () => onToggle?.();
  setText(button.querySelector(".t3plus-routines-count"), String(count));
  syncAttr(button, "aria-expanded", open ? "true" : "false");
  syncAttr(button, "aria-label", `${open ? "Hide" : "Show"} ${count} routine${count === 1 ? "" : "s"}`);
  return li;
}

/** "4m", "6h", "3d": T3's short age for the time on a row. */
export function shortAge(value, now = new Date()) {
  const at = Date.parse(value ?? "");
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (60 * 24))}d`;
}

/**
 * A routine's row when T3 keeps it in a shelf or renders none: face, name,
 * status or last activity, and the routine's second line. Opens the thread.
 */
function routineStandIn(doc, h, list, routine, botPrefs, text, onOpen) {
  let li = [...list.children].find((el) => el.getAttribute(T3PLUS.standInAttr) === routine.key);
  if (!li) {
    li = h("li", { class: "list-none t3plus-standin", [T3PLUS.standInAttr]: routine.key, [T3PLUS.ownedAttr]: "", [T3PLUS.groupAttr]: "routine" }, [
      h("div", { role: "button", tabindex: "0", class: "t3plus-standin-row t3plus-standin-bot" }, [
        h("span", { class: "t3plus-bot-avatar", "aria-hidden": "true" }),
        h("div", { class: "t3plus-standin-body" }, [
          h("div", { class: "t3plus-standin-top" }, [h("span", { class: "t3plus-standin-name" }), h("span", { class: "t3plus-standin-status" })]),
          h("span", { class: "t3plus-standin-title" }),
        ]),
      ]),
    ]);
    list.prepend(li);
  }
  const row = li.firstElementChild;
  const label = text("bot", routine.label);
  const avatar = row.querySelector(".t3plus-bot-avatar");
  applyAvatarVars(avatar, resolveBotPresentation({ key: routine.key, titleLabel: label, status: routine.status }, botPrefs[routine.key], botMood(routine.status)));
  syncAttr(avatar, "data-status", routine.status);
  setText(row.querySelector(".t3plus-standin-name"), label);
  setText(row.querySelector(".t3plus-standin-title"), routine.line);
  const slot = row.querySelector(".t3plus-standin-status");
  const icon = STATUS_LABEL[routine.status] ? routine.status : null;
  const age = icon ? "" : shortAge(routine.updatedAt);
  const signature = `${routine.status}|${age}`;
  if (slot.getAttribute("data-signature") !== signature) {
    slot.setAttribute("data-signature", signature);
    slot.setAttribute("data-status", routine.status);
    slot.replaceChildren(...(icon ? [svg(doc, icon)] : age ? [age] : []));
  }
  syncAttr(row, "aria-label", [label, routine.line].filter(Boolean).join(", "));
  syncAttr(row, "aria-current", routine.current ? "page" : null);
  openOnActivate(row, routine.key, onOpen);
  return li;
}

/**
 * One of the Assistant's running threads that T3 keeps in its closed Working
 * shelf, drawn from the feed in Working: its title and status. Opens the thread.
 */
function itemStandIn(doc, h, list, item, onOpen, group = "item") {
  let li = [...list.children].find((el) => el.getAttribute(T3PLUS.standInAttr) === item.key);
  if (!li) {
    li = h("li", { class: "list-none t3plus-standin", [T3PLUS.standInAttr]: item.key, [T3PLUS.ownedAttr]: "", [T3PLUS.groupAttr]: group }, [
      h("div", { role: "button", tabindex: "0", class: "t3plus-standin-row" }, [
        h("div", { class: "t3plus-standin-top" }, [h("span", { class: "t3plus-standin-title" }), h("span", { class: "t3plus-standin-status" })]),
      ]),
    ]);
    list.prepend(li);
  }
  syncAttr(li, T3PLUS.groupAttr, group);
  const row = li.firstElementChild;
  const title = row.querySelector(".t3plus-standin-title");
  setText(title, item.title);
  syncAttr(title, T3PLUS.subCountAttr, item.children > 0 ? item.children : null);
  const slot = row.querySelector(".t3plus-standin-status");
  if (slot.getAttribute("data-status") !== item.status) {
    slot.setAttribute("data-status", item.status);
    slot.replaceChildren(...(STATUS_LABEL[item.status] ? [svg(doc, item.status)] : []));
  }
  syncAttr(row, "aria-label", [item.title, STATUS_LABEL[item.status]].filter(Boolean).join(", "));
  syncAttr(row, "aria-current", item.current ? "page" : null);
  openOnActivate(row, item.key, onOpen);
  return li;
}

/**
 * The project name on a T3 card row: a text span on the line that holds the
 * status slot, never the title (a [dir] span, or `titleEl`) or anything
 * holding it. T3 has moved the title onto that line and given the title line
 * the same classes before; labelling the title there read "Home" in place of
 * the thread's name. With no name (T3 leaves an empty spacer), the spacer.
 * Null on slim rows (no status line) or when nothing qualifies.
 */
export function rowProjectNameEl(row, titleEl = null) {
  const body = row.querySelector(T3_SELECTORS.rowBody);
  const slot = `.${T3_SELECTORS.rowStatusSlotClass.replace("/", "\\/")}`;
  const line = [...(body?.children ?? [])].find((el) => el.querySelector(`:scope > ${slot}`));
  if (!line) return null;
  const spans = [...line.querySelectorAll("span")].filter(
    (el) =>
      el.childElementCount === 0 &&
      !el.closest(slot) &&
      !el.hasAttribute("dir") &&
      // A [dir] title wrapping it, inside the row (T3 Nightly sets dir on <html>).
      !line.contains(el.closest("[dir]")) &&
      !el.hasAttribute("aria-hidden") &&
      !el.classList.contains("sr-only") &&
      el !== titleEl &&
      !(titleEl && el.contains(titleEl)),
  );
  return spans.find((el) => el.classList.contains("truncate")) ?? spans.find((el) => el.classList.contains("flex-1") && !el.textContent.trim()) ?? null;
}

/**
 * Makes a T3 card row read as the Assistant's: its name over the project name.
 * T3's project icon stays (the project's icon in T3 is the Assistant's face),
 * and so do the title and the environment line. Card rows only (T3's slim
 * Settled rows show no project). Idempotent.
 */
function markVia(row, label, titleEl = null) {
  const name = rowProjectNameEl(row, titleEl);
  for (const el of row.querySelectorAll("[data-t3plus-via-label]")) if (el !== name) el.removeAttribute("data-t3plus-via-label");
  if (!name) return false;
  syncAttr(row, VIA_ATTR, "");
  syncAttr(name, "data-t3plus-via-label", label);
  return true;
}

function unmarkVia(row) {
  row.removeAttribute(VIA_ATTR);
  for (const el of row.querySelectorAll("[data-t3plus-via-label]")) el.removeAttribute("data-t3plus-via-label");
}

export function clearAssistantGroup(root) {
  syncAssistantGroup({ doc: root.ownerDocument ?? root, list: null, plan: null });
}

/**
 * The Assistant's second line: questions and approvals first, then running
 * work, the open-thread count or All caught up, with the fold chevron on the right.
 */
function mountSummary(doc, h, line, plan, onToggle) {
  let summary = [...line.children].find((el) => el.classList?.contains("t3plus-bot-summary"));
  if (!summary) {
    const button = h("button", { type: "button", class: "t3plus-bot-summary-toggle" });
    button.append(svg(doc, "chevron"));
    // Inside T3's row: keep clicks, keys and drags away from T3's handlers.
    const stop = (event) => event.stopPropagation();
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      button.__t3plusToggle?.();
    });
    for (const type of ["pointerdown", "mousedown", "keydown", "dblclick", "contextmenu"]) button.addEventListener(type, stop);
    summary = h("span", { class: "t3plus-bot-summary", [T3PLUS.ownedAttr]: "" }, [h("span", { class: "t3plus-bot-summary-counts" }), button]);
    line.append(summary);
  }
  // The header has no thread of its own: its status is already these counts.
  const summaryState = groupWorkloadSummary({ ...plan.requests, working: plan.working, open: plan.openThreads }, "idle", null);
  const questionOnly = plan.requests.questions > 0 && plan.requests.approvals === 0 && plan.requests.attention === 0;
  if (questionOnly && summaryState.status === "attention") summaryState.status = "question";
  const counts = summary.firstElementChild;
  const signature = `${summaryState.status}|${summaryState.text}`;
  if (counts.getAttribute("data-signature") !== signature) {
    counts.setAttribute("data-signature", signature);
    counts.replaceChildren(h("span", { class: "t3plus-bot-summary-count", "data-status": summaryState.status, text: summaryState.text }));
    syncAttr(counts, "aria-label", summaryState.text);
    syncAttr(counts, "title", summaryState.text);
    syncAttr(counts, "role", null);
  }
  const button = summary.lastElementChild;
  button.__t3plusToggle = () => onToggle?.();
  const n = plan.items.length;
  syncAttr(button, "aria-expanded", plan.view.assistant ? "true" : "false");
  syncAttr(button, "aria-label", `${plan.view.assistant ? "Hide" : "Show"} ${n} ${plan.header.label} thread${n === 1 ? "" : "s"}`);
  return summary;
}

function openOnActivate(row, key, onOpen) {
  if (row.__t3plusOpen) {
    row.__t3plusOpen = () => onOpen?.(key);
    return;
  }
  row.__t3plusOpen = () => onOpen?.(key);
  row.addEventListener("click", () => row.__t3plusOpen());
  row.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    row.__t3plusOpen();
  });
}

/** The Assistant's row: face, name, workload. It opens the Assistant's project draft. */
function headerStandIn(doc, h, list, plan, botPrefs, text, onOpenAssistant) {
  const { header } = plan;
  let li = [...list.children].find((el) => el.getAttribute(T3PLUS.standInAttr) === header.key);
  if (!li) {
    li = h("li", { class: "list-none t3plus-standin", [T3PLUS.standInAttr]: header.key, [T3PLUS.ownedAttr]: "", [T3PLUS.groupAttr]: "header" }, [
      h("div", { role: "button", tabindex: "0", class: "t3plus-standin-row t3plus-standin-bot" }, [
        h("span", { class: "t3plus-bot-avatar", "aria-hidden": "true" }),
        h("div", { class: "t3plus-standin-body" }, [
          h("div", { class: "t3plus-standin-top" }, [h("span", { class: "t3plus-standin-name" }), h("span", { class: "t3plus-standin-status" })]),
        ]),
      ]),
    ]);
    list.prepend(li);
  }
  setOrder(li, ORDER.assistant);
  const row = li.firstElementChild;
  const label = text("bot", header.label);
  const avatar = row.querySelector(".t3plus-bot-avatar");
  const questionOnly = plan.requests.questions > 0 && plan.requests.approvals === 0 && plan.requests.attention === 0;
  const visualStatus = questionOnly && header.status === "attention" ? "question" : header.status;
  // The Assistant's face plays the working face (an animated PNG, botArt.js)
  // while any of its threads runs, and is still otherwise.
  const mood = plan.working > 0 ? "working" : "awake";
  applyAvatarVars(avatar, resolveBotPresentation({ key: header.key, titleLabel: label, status: visualStatus }, botPrefs[header.key], mood));
  syncAttr(avatar, "data-status", visualStatus);
  setText(row.querySelector(".t3plus-standin-name"), label);
  const slot = row.querySelector(".t3plus-standin-status");
  if (slot.getAttribute("data-status") !== visualStatus) {
    slot.setAttribute("data-status", visualStatus);
    const status = STATUS_LABEL[visualStatus];
    // Like T3's rows (see content.css "Status: icon and time"): the icon, no word.
    slot.replaceChildren(...(status ? [svg(doc, visualStatus)] : []));
  }
  syncAttr(row, "aria-label", [label, STATUS_LABEL[visualStatus]].filter(Boolean).join(", "));
  syncAttr(row, "aria-current", header.current ? "page" : null);
  openOnActivate(row, header.key, () => onOpenAssistant());
  return li;
}
