import { T3PLUS } from "./config.js";
import { CATEGORY_LABELS, TasksRequestError, VALID_CATEGORIES } from "./tasks.js";
import { createBuilder, icon, setText, uniqueId } from "./dom.js";

// Job work leads, so job assessments aren't buried under coursework.
const CATEGORY_ORDER = ["job", ...VALID_CATEGORIES.filter(category => category !== "job"), null];
/** ASAP rows (job assessments) first; otherwise the given order is kept. */
const asapFirst = rows => [...rows.filter(task => task.asap), ...rows.filter(task => !task.asap)];
/** The due line: the relative due time when there is a deadline, else the server's label. */
const taskMeta = (task, due) => {
  const label = due ? due.text : task.deadlineLabel;
  return [
    task.overdue && !/overdue/i.test(label) ? "Overdue" : "",
    task.status === "waiting" && !/waiting/i.test(label) ? "Waiting" : "",
    label, task.waitingReason || task.agentHint,
  ].filter(Boolean).join(" · ");
};
const AUTO_HINT = "MyCourses checks this off automatically.";
/** How often relative due times ("Due in 45m") are recomputed. */
const CLOCK_MS = 60 * 1000;

/**
 * The filter bar. All keeps the category groups. A date range groups by due
 * day and always leads with overdue rows; undated rows appear only in All,
 * unless the server's planner put them in Today. Ranges nest: Today is inside
 * 3 days, which is inside Week (today plus the next six days).
 */
export const TASK_FILTERS = Object.freeze([
  { id: "all", label: "All", title: "All open tasks" },
  { id: "today", label: "Today", days: 1, title: "Overdue, due today and today's plan", empty: "Nothing due today." },
  { id: "3d", label: "3 days", days: 3, title: "Overdue and due in the next 3 days", empty: "Nothing due in the next 3 days." },
  { id: "week", label: "Week", days: 7, title: "Overdue and due in the next 7 days", empty: "Nothing due in the next 7 days." },
  { id: "done", label: "Done", title: "Completed or dismissed in the last 14 days", empty: "Nothing closed in the last 14 days." },
]);
const filterById = id => TASK_FILTERS.find(entry => entry.id === id) ?? TASK_FILTERS[0];

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const localDayKey = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const dayNumber = key => { const [y, m, d] = key.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY_MS); };

/** Local due day and a sort instant. A date-only deadline sorts at the end of its day. */
export function taskDue(task) {
  const deadline = task?.deadline;
  if (!deadline) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
    const [y, m, d] = deadline.split("-").map(Number);
    return { day: deadline, at: new Date(y, m - 1, d, 23, 59, 59).getTime() };
  }
  const date = new Date(deadline);
  return Number.isFinite(date.getTime()) ? { day: localDayKey(date), at: date.getTime() } : null;
}

/**
 * A compact due time: "Due in 45m", "Due in 19h", "Due in 3d", "3h overdue",
 * "2d overdue", or a short date ("Due Nov 30") from a week out. A date-only
 * deadline counts calendar days ("Due today", "Due tomorrow"). `title` has the
 * full date (and time). Null without a usable deadline.
 */
export function relativeDue(deadline, nowMs) {
  if (!deadline) return null;
  const now = new Date(nowMs);
  const shortDate = date => date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
    const [y, m, d] = deadline.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    const days = dayNumber(deadline) - dayNumber(localDayKey(now));
    const title = `Due ${date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric" })}`;
    const text = days < 0 ? `${-days}d overdue` : days === 0 ? "Due today" : days === 1 ? "Due tomorrow" : days < 7 ? `Due in ${days}d` : `Due ${shortDate(date)}`;
    return { text, title, past: days < 0, dateOnly: true };
  }
  const at = Date.parse(deadline);
  if (!Number.isFinite(at)) return null;
  const date = new Date(at);
  const title = `Due ${date.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric", hour: "numeric", minute: "2-digit" })}`;
  const diff = at - nowMs, span = Math.abs(diff);
  const amount = span < 3_600_000 ? `${Math.max(1, Math.floor(span / 60_000))}m` : span < DAY_MS ? `${Math.floor(span / 3_600_000)}h` : `${Math.floor(span / DAY_MS)}d`;
  const text = diff < 0 ? `${amount} overdue` : diff < 7 * DAY_MS ? `Due in ${amount}` : `Due ${shortDate(date)}`;
  return { text, title, past: diff < 0, dateOnly: false };
}

/** Day groups for a date range, overdue first. Returns null for All. */
export function groupByDay(tasks, filterId, nowMs) {
  const filter = filterById(filterId);
  if (!filter.days) return null;
  const now = new Date(nowMs);
  const today = dayNumber(localDayKey(now));
  const groups = new Map();
  let undated = 0;
  for (const task of tasks) {
    const due = taskDue(task);
    const diff = due ? dayNumber(due.day) - today : null;
    const overdue = task.overdue || (diff !== null && diff < 0);
    let key = null;
    if (overdue) key = "overdue";
    // An ASAP task is planned for today even when it is due later.
    else if (task.asap) key = 0;
    else if (diff !== null && diff < filter.days) key = diff;
    else if (task.view === "today") key = 0;
    else if (!due) undated++;
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ task, at: due?.at ?? Infinity });
  }
  const keys = [...groups.keys()].sort((a, b) => (a === "overdue" ? -1 : b === "overdue" ? 1 : a - b));
  return {
    undated,
    groups: keys.map(key => ({
      key: key === "overdue" ? "overdue" : `day-${key}`,
      label: key === "overdue" ? "Overdue" : key === 0 ? "Today" : key === 1 ? "Tomorrow" : WEEKDAYS[new Date(now.getFullYear(), now.getMonth(), now.getDate() + key).getDay()],
      tone: key === "overdue" ? "overdue" : key === 0 ? "today" : "day",
      // Stable sort: same-instant rows keep the server's order.
      tasks: groups.get(key).sort((a, b) => (b.task.asap === true) - (a.task.asap === true) || a.at - b.at).map(entry => entry.task),
    })),
  };
}

function closedLabel(task, nowMs) {
  const verb = task.status === "dismissed" ? "Dismissed" : "Done";
  const when = Date.parse(task.closedAt ?? "");
  let text = verb;
  if (Number.isFinite(when)) {
    const date = new Date(when);
    const diff = dayNumber(localDayKey(new Date(nowMs))) - dayNumber(localDayKey(date));
    const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    text += diff <= 0 ? ` today, ${time}` : diff === 1 ? " yesterday" : ` ${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
  }
  return task.closedByMycourses ? `${text} · MyCourses` : text;
}

/** How long each exit holds its first beat, then collapses (ms). */
const EXIT_TIMING = { complete: [460, 200], dismiss: [170, 200], reopen: [150, 200], vanish: [0, 200] };
const ENTER_MS = 320;
const TOAST_MS = 6000;
const ROW_ACTIONS = ["data-task-complete", "data-task-options", "data-task-category", "data-task-dismiss", "data-task-tomorrow", "data-task-reopen", "data-task-run", "data-task-open-thread"];
/** A work thread's T3 status (sidebar row) as the row shows it; idle and done show nothing. */
const WORK_STATUS = {
  working: { tone: "working", label: "Working", title: "The agent is working in its thread" },
  waiting: { tone: "working", label: "Waiting", title: "The agent is waiting on something in its thread" },
  question: { tone: "attention", label: "Needs you", title: "The agent asked you a question" },
  approval: { tone: "attention", label: "Needs approval", title: "The agent is waiting for your approval" },
  attention: { tone: "attention", label: "Needs you", title: "The agent is waiting on you" },
  failed: { tone: "failed", label: "Stopped", title: "The agent's thread stopped with an error" },
};

/** Memory-only draft view. The app checks context and revisions before writes.
 * A row control is drawn only when its callback is given. Rows are keyed by
 * task id and reused across renders, so completing, dismissing and refreshing
 * can animate rows in and out without rebuilding the list. */
export function createTasksView(doc, { onRefresh = () => {}, onSignIn = null, onComplete = null, onDismiss = null, onTomorrow = null, onReopen = null, onRun = null, onOpenThread = null, onCategory = null, wallNow = () => Date.now() } = {}) {
  const h = createBuilder(doc);
  const win = doc.defaultView;
  const element = h("section", { class: "t3plus-tasks", "aria-label": "Assistant tasks", "data-t3plus-owned": "", [T3PLUS.detailsTasksAttr]: "" });
  const busy = new Set();
  let expanded = null, filter = "all";
  let current = "", lastState = {}, epoch = 0, localError = "", painted = false, switching = false;
  // Rows being completed, dismissed or reopened: hidden from the live list
  // while their exit plays and their write is in flight.
  const leaving = new Map();
  let rows = new Map();
  let toast = null, clock = null;
  const timers = new Set();
  const later = (fn, ms) => { const id = win.setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; };
  const cancel = id => { win.clearTimeout(id); timers.delete(id); };
  /** "full", "reduced" or "none" (no media queries, as in tests: no animation). */
  const motion = () => {
    try {
      if (typeof win?.matchMedia !== "function" || doc.visibilityState === "hidden") return "none";
      return win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full";
    } catch { return "none"; }
  };

  // Persistent chrome: header, filters, notices, list and the Undo toast.
  const count = h("span", { class: "t3plus-tasks-count" });
  const overdueCount = h("span", { class: "t3plus-tasks-overdue t3plus-task-status-overdue" });
  const refresh = h("button", { type: "button", class: "t3plus-icon-button t3plus-tasks-refresh", "aria-label": "Refresh tasks", title: "Refresh tasks" }, [icon(doc, "rotate-cw")]);
  const actions = h("div", { class: "t3plus-widget-actions t3plus-tasks-actions" }, [refresh]);
  let pageLink = null;
  // Same header as the Calendar card and T3's own details sections, with the
  // counts inline so the list keeps the vertical space.
  const head = h("header", { class: "t3plus-widget-head t3plus-tasks-head" }, [h("h3", {}, ["Tasks", count, overdueCount]), actions]);
  const pill = h("span", { class: "t3plus-tasks-filter-pill", "aria-hidden": "true" });
  const filterButtons = TASK_FILTERS.map(entry => h("button", { type: "button", class: "t3plus-tasks-filter", "data-task-filter": entry.id, title: entry.title, "aria-pressed": "false", text: entry.label }));
  const filters = h("div", { class: "t3plus-tasks-filters", role: "group", "aria-label": "Show tasks" }, [pill, ...filterButtons]);
  const notices = h("div", { class: "t3plus-tasks-notices" });
  const list = h("ul", { class: "t3plus-tasks-list", tabindex: "0", "aria-label": "Open tasks" });
  const toastBox = h("div", { class: "t3plus-tasks-toast-region", role: "status", "aria-live": "polite" });
  /** Shows `card` (or nothing) in the toast region; the list makes room for it (data-toast). */
  const fillToast = (card = null) => {
    toastBox.replaceChildren(...(card ? [card] : []));
    element.toggleAttribute("data-toast", Boolean(card));
  };

  function updateDisabled() {
    const unavailable = lastState.needsSignIn === true;
    for (const control of element.querySelectorAll("[data-task-id]")) {
      control.disabled = unavailable || busy.has(control.getAttribute("data-task-id")) || control.hasAttribute("data-task-unavailable");
    }
    for (const row of element.querySelectorAll("[data-task-row]")) row.setAttribute("aria-busy", String(busy.has(row.dataset.taskRow)));
    refresh.disabled = lastState.state === "loading";
  }

  const live = node => node?.matches?.("[data-task-row]:not([data-exit])");
  /** Keyboard focus leaves an exiting row for the nearest live row. */
  function moveFocusFrom(row) {
    if (!row.contains(doc.activeElement)) return;
    let next = row.nextElementSibling;
    while (next && !live(next)) next = next.nextElementSibling;
    let prev = row.previousElementSibling;
    while (prev && !live(prev)) prev = prev.previousElementSibling;
    const target = (next ?? prev)?.querySelector("[data-task-complete]:not(:disabled), [data-task-reopen], [data-task-options]");
    (target ?? list).focus();
  }

  /** Plays an exit, then removes the row. Returns a cancel for rollbacks. */
  function animateOut(row, kind) {
    row.setAttribute("data-exit", kind);
    row.inert = true;
    const own = [];
    const mode = motion();
    const done = () => { row.remove(); };
    if (mode === "none" || !row.isConnected) done();
    else if (mode === "reduced") { row.setAttribute("data-exit-phase", "fade"); own.push(later(done, 160)); }
    else {
      const [hold, collapse] = EXIT_TIMING[kind] ?? EXIT_TIMING.vanish;
      own.push(later(() => {
        row.style.height = `${row.offsetHeight}px`;
        void row.offsetHeight;
        row.setAttribute("data-exit-phase", "collapse");
        row.style.height = "0px";
        own.push(later(done, collapse));
      }, hold));
    }
    return () => {
      own.forEach(cancel);
      row.inert = false;
      row.removeAttribute("data-exit");
      row.removeAttribute("data-exit-phase");
      row.style.removeProperty("height");
    };
  }

  function showToast(next) {
    if (toast) cancel(toast.timer);
    toast = { ...next, pending: false, timer: null, started: Date.now(), painted: "" };
    const arm = ms => { toast.timer = later(() => {
      // Keep it while the reader is on it.
      if (toastBox.matches(":hover, :focus-within")) arm(1500); else hideToast();
    }, ms); };
    arm(TOAST_MS);
    paintToast(true);
  }
  function hideToast() {
    if (!toast) return;
    cancel(toast.timer);
    toast = null;
    const card = toastBox.firstElementChild;
    if (card && motion() === "full") { card.setAttribute("data-leaving", ""); later(() => { if (!toast) fillToast(); }, 160); }
    else fillToast();
  }
  function paintToast(fresh = false) {
    if (!toast) return;
    // Repaint only on change, so the timer line keeps draining across renders.
    const sig = `${toast.id}|${toast.kind}|${toast.pending}|${Boolean(lastState.needsSignIn)}`;
    if (!fresh && toast.painted === sig && toastBox.firstElementChild) return;
    toast.painted = sig;
    const verb = toast.kind === "dismiss" ? "Dismissed" : "Done";
    const undo = onReopen ? h("button", { type: "button", class: "t3plus-tasks-undo", "data-task-undo": toast.id, disabled: toast.pending || lastState.needsSignIn || null, text: toast.pending ? "Undoing…" : "Undo", "aria-label": `Undo: reopen ${toast.title}` }) : null;
    const card = h("div", { class: "t3plus-tasks-toast", "data-kind": toast.kind, "data-fresh": fresh || null }, [
      h("span", { class: "t3plus-tasks-toast-mark", "aria-hidden": "true" }, [icon(doc, toast.kind === "dismiss" ? "x" : "check")]),
      h("span", { class: "t3plus-tasks-toast-text", title: toast.title }, [h("b", { text: `${verb} ` }), toast.title]),
      undo,
      h("span", { class: "t3plus-tasks-toast-timer", "aria-hidden": "true", style: `animation-duration:${TOAST_MS}ms;animation-delay:-${Math.min(TOAST_MS, Date.now() - toast.started)}ms` }),
    ]);
    const hadFocus = toastBox.contains(doc.activeElement);
    fillToast(card);
    if (hadFocus) (undo ?? list).focus();
  }

  const attempt = operation => { try { return Promise.resolve(operation()); } catch (error) { return Promise.reject(error); } };
  /** Completing, dismissing or reopening: the row leaves at once and comes back if the write fails. */
  function exitAction(id, kind, operation) {
    if (!id || busy.has(id) || leaving.has(id) || lastState.needsSignIn) return;
    const key = `${kind === "reopen" ? "r" : "t"}:${id}`;
    const entry = rows.get(key);
    if (!entry) return;
    const started = epoch;
    const title = entry.title;
    moveFocusFrom(entry.el);
    if (expanded === id) expanded = null;
    busy.add(id);
    const restore = animateOut(entry.el, kind);
    leaving.set(id, { kind, settled: false, key, entry, restore });
    localError = "";
    // Start the write now: a late start could land in a reopened draft.
    const write = attempt(operation);
    render(lastState, true);
    write.then(result => result !== false, error => { if (started === epoch) localError = error instanceof TasksRequestError ? error.message : "Could not save that change. Refresh before retrying."; return false; }).then(ok => {
      if (started !== epoch) return;
      busy.delete(id);
      const item = leaving.get(id);
      if (!ok) {
        // Roll back: the same row returns where it was.
        leaving.delete(id);
        if (item) {
          item.restore();
          if (!item.entry.el.isConnected) item.entry.el.setAttribute("data-enter", "");
          rows.set(item.key, item.entry);
        }
      } else if (item) {
        item.settled = true;
        item.seen = lastState;
        if (kind !== "reopen") showToast({ id, kind, title });
      }
      render(lastState, true);
    });
  }

  function undo(id) {
    if (!toast || toast.id !== id || toast.pending || !onReopen) return;
    const started = epoch;
    toast.pending = true; cancel(toast.timer); paintToast();
    leaving.delete(id);
    attempt(() => onReopen(id)).then(result => result !== false, () => false).then(ok => {
      if (started !== epoch || toast?.id !== id) return;
      if (ok) hideToast();
      else { toast.pending = false; paintToast(); toast.timer = later(hideToast, 3000); }
    });
  }

  async function rowAction(id, operation) {
    if (!id || busy.has(id) || lastState.needsSignIn) return;
    const started = epoch;
    const active = doc.activeElement;
    const focusAttribute = active?.dataset?.taskId === id ? ROW_ACTIONS.find(attr => active.hasAttribute(attr)) : null;
    const focusValue = focusAttribute ? active.getAttribute(focusAttribute) : null;
    busy.add(id); updateDisabled();
    try { await operation(); }
    catch { if (started === epoch) { localError = "Could not save that change. Refresh before retrying."; render(lastState, true); } }
    finally { if (started === epoch) {
      busy.delete(id); updateDisabled();
      // Disabling a focused native control blurs it. Recover after acknowledgement
      // without stealing focus if the reader moved to another control meanwhile.
      if (focusAttribute && doc.activeElement === doc.body) [...element.querySelectorAll(`[${focusAttribute}]`)].find(control => control.dataset.taskId === id && control.getAttribute(focusAttribute) === focusValue)?.focus();
    } }
  }

  /**
   * A menu action that keeps the row and closes its menu on success: Tomorrow
   * (the row may leave a date range on the next board) and Work on this (the
   * row then shows Starting, then Open thread).
   */
  async function menuAction(id, operation) {
    const started = epoch;
    let ok = false;
    await rowAction(id, async () => { ok = (await operation()) !== false; });
    // After the row unlocks, so its options button can take focus again.
    if (!ok || started !== epoch || expanded !== id) return;
    const hadFocus = element.contains(doc.activeElement) || doc.activeElement === doc.body;
    expanded = null;
    render(lastState, true);
    if (hadFocus) [...element.querySelectorAll("[data-task-options]")].find(control => control.dataset.taskId === id)?.focus();
  }

  function setFilter(next) {
    if (next === filter) return;
    filter = next; expanded = null; switching = true;
    render(lastState, true);
    list.scrollTop = 0;
  }

  const onClick = event => {
    const target = event.target;
    if (target?.closest(".t3plus-tasks-refresh")) { localError = ""; render(lastState, true); onRefresh(); }
    if (onSignIn && target?.closest(".t3plus-tasks-signin")) { event.preventDefault(); onSignIn(); return; }
    const chip = target?.closest("[data-task-filter]");
    if (chip) { setFilter(chip.getAttribute("data-task-filter")); return; }
    if (target?.closest("[data-task-show-all]")) { setFilter("all"); filterButtons[0].focus(); return; }
    const undoButton = target?.closest("[data-task-undo]");
    if (undoButton && !undoButton.disabled) { undo(undoButton.getAttribute("data-task-undo")); return; }
    const complete = target?.closest("[data-task-complete]");
    const dismiss = target?.closest("[data-task-dismiss]");
    const tomorrow = target?.closest("[data-task-tomorrow]");
    const reopen = target?.closest("[data-task-reopen]");
    const run = target?.closest("[data-task-run]");
    const options = target?.closest("[data-task-options]");
    if (options && !options.disabled) {
      expanded = expanded === options.dataset.taskId ? null : options.dataset.taskId;
      render(lastState, true);
      if (expanded) element.querySelector("[data-task-category], [data-task-tomorrow], [data-task-dismiss]")?.focus();
    }
    if (complete && !complete.disabled && onComplete) { const id = complete.getAttribute("data-task-id"); exitAction(id, "complete", () => onComplete(id)); }
    if (tomorrow && !tomorrow.disabled && onTomorrow) { const id = tomorrow.getAttribute("data-task-id"); menuAction(id, () => onTomorrow(id)); }
    if (dismiss && !dismiss.disabled && onDismiss) { const id = dismiss.getAttribute("data-task-id"); exitAction(id, "dismiss", () => onDismiss(id)); }
    if (reopen && !reopen.disabled && onReopen) { const id = reopen.getAttribute("data-task-id"); exitAction(id, "reopen", () => onReopen(id)); }
    const openThread = target?.closest("[data-task-open-thread]");
    if (openThread && !openThread.disabled && onOpenThread) onOpenThread(openThread.getAttribute("data-task-open-thread"));
    if (run && !run.disabled && onRun) { const id = run.getAttribute("data-task-id"); menuAction(id, () => onRun(id, run.getAttribute("data-task-run"))); }
  };
  const onChange = event => {
    const select = event.target?.closest("[data-task-category]");
    if (!select || select.disabled || !onCategory || !VALID_CATEGORIES.includes(select.value)) return;
    const id = select.getAttribute("data-task-id");
    const category = select.value;
    rowAction(id, () => onCategory(id, category));
  };
  const onKeyDown = event => {
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      const id = expanded;
      expanded = null; render(lastState, true);
      [...element.querySelectorAll("[data-task-options]")].find(control => control.dataset.taskId === id)?.focus();
    }
  };
  const onAnimationEnd = event => {
    const row = event.target;
    if (row?.parentElement === list && event.animationName?.startsWith("t3plus-task-in")) row.removeAttribute("data-enter");
  };
  element.addEventListener("click", onClick);
  element.addEventListener("change", onChange);
  element.addEventListener("keydown", onKeyDown);
  element.addEventListener("animationend", onAnimationEnd);

  function buildTask(task, group, nowMs = wallNow()) {
    // Under a day header, a date-only due day just repeats it ("Today"), so it is dropped.
    let due = relativeDue(task.deadline, nowMs);
    if (due && group && due.dateOnly && !due.past) due = null;
    const label = due || !group || task.deadlineLabel.toLowerCase() !== group.label.toLowerCase() ? task : { ...task, deadlineLabel: "" };
    const meta = taskMeta(label, due), controls = [];
    const overdue = task.overdue || due?.past;
    // Homework and email open their source from an icon beside the options button: a book
    // for the MyCourses item, an envelope for the Gmail message. Other
    // sources stay text chips. Homework without a link keeps a plain book on the due line.
    const homeworkSource = task.homework ? task.sources?.[0] ?? null : null;
    const emailSource = homeworkSource ? null : task.sources?.find(source => source.label === "Email") ?? null;
    const linkSource = homeworkSource ?? emailSource;
    const homework = task.homework && !homeworkSource ? h("span", { class: "t3plus-task-homework", role: "img", title: "Homework", "aria-label": "Homework" }, [icon(doc, "book-open")]) : null;
    const where = homeworkSource ? homeworkSource.label : "Gmail";
    const openLink = linkSource ? h("a", { class: "t3plus-task-link", href: linkSource.href, "data-task-link": homeworkSource ? "homework" : "email", title: `Open in ${where}`, "aria-label": `Open ${task.title} in ${where}`, target: "_blank", rel: "noopener noreferrer" }, [icon(doc, homeworkSource ? "book-open" : "mail")]) : null;
    const validRevision = Number.isInteger(task.revision) && task.revision >= 0;
    const isExpanded = expanded === task.id;
    const editorId = uniqueId("task-editor");
    let editor = null;
    // Work on this waits in the menu until it starts; Starting and Open thread show on the row.
    const work = task.actions?.[0] ?? null;
    const idleWork = work && !work.threadId && work.state === "idle" ? work : null;
    if ((onCategory || onDismiss || onTomorrow || (onRun && idleWork)) && isExpanded) {
      let select = null;
      if (onCategory) {
        select = h("select", { class: "t3plus-task-category-select", "data-task-id": task.id, "data-task-category": task.id, "data-task-unavailable": !validRevision || null, "aria-label": `Category for ${task.title}` }, [
          h("option", { value: "", text: "Needs category", disabled: true }),
          ...VALID_CATEGORIES.map(value => h("option", { value, text: CATEGORY_LABELS[value] })),
        ]);
        select.value = task.category ?? "";
      }
      const dismiss = onDismiss ? h("button", { type: "button", class: "t3plus-task-dismiss", "data-task-id": task.id, "data-task-dismiss": task.id, "data-task-unavailable": !validRevision || null, "aria-label": `Dismiss ${task.title}`, title: "Not doing it: remove it without marking it done" }, [icon(doc, "x"), "Dismiss"]) : null;
      const tomorrow = onTomorrow ? h("button", { type: "button", class: "t3plus-task-tomorrow", "data-task-id": task.id, "data-task-tomorrow": task.id, "data-task-unavailable": !validRevision || null, "aria-label": `Move ${task.title} to tomorrow`, title: "Do it tomorrow instead" }, [icon(doc, "arrow-right"), "Tomorrow"]) : null;
      const startWork = onRun && idleWork ? buildWork(task, idleWork, validRevision) : null;
      editor = h("div", { class: "t3plus-task-editor", id: editorId }, [
        select ? h("span", { text: "Category" }) : null, select,
        tomorrow || dismiss || startWork ? h("div", { class: "t3plus-task-editor-actions", "data-work": startWork ? "" : null }, [startWork, tomorrow, dismiss]) : null,
      ]);
    }
    let check = null;
    if (onComplete && task.canComplete !== false) check = h("button", { type: "button", class: "t3plus-task-check", role: "checkbox", "aria-checked": "false", "data-task-id": task.id, "data-task-complete": task.id, "data-task-unavailable": !validRevision || null, "aria-label": `Complete ${task.title}`, title: `Complete ${task.title}` }, [h("span", { "aria-hidden": "true" }, [icon(doc, "check")])]);
    else if (onComplete) check = h("span", { class: "t3plus-task-lock", title: AUTO_HINT, "aria-hidden": "true" });
    if (work && !idleWork) controls.push(buildWork(task, work, validRevision));
    // data-unmarked and data-linked lay the row out (content.css) without :has().
    return h("li", { class: "t3plus-task", "data-task-row": task.id, "data-task-group": task.category ?? "none", "data-expanded": String(isExpanded), "data-locked": task.canComplete === false || null, "data-day": group?.tone ?? null, "data-unmarked": check ? null : "", "data-linked": openLink ? "" : null }, [
      check,
      h("div", { class: "t3plus-task-main" }, [
        h("span", { class: "t3plus-task-title", title: task.title }, [h("span", { class: "t3plus-task-title-text", text: task.title })]),
        meta || homework ? h("span", { class: `t3plus-task-meta${overdue ? " t3plus-task-status-overdue" : ""}`, title: due ? `${due.title}${meta === due.text ? "" : ` · ${meta}`}` : meta || null }, [homework, meta ? h("span", { class: "t3plus-task-meta-text", text: meta }) : null]) : null,
        ...(homeworkSource ? [] : task.sources ?? []).filter(source => source !== emailSource).map(source => h("a", { class: "t3plus-task-source", href: source.href, text: source.label, title: source.href, "aria-label": `Source for ${task.title}: ${source.label}`, target: "_blank", rel: "noopener noreferrer" })),
      ]),
      openLink,
      h("button", { type: "button", class: "t3plus-task-options", "data-task-id": task.id, "data-task-options": "", "aria-label": `Options for ${task.title}`, title: "Task options", "aria-expanded": String(isExpanded), "aria-controls": editor ? editorId : null }, [icon(doc, "ellipsis")]),
      editor,
      controls.length ? h("div", { class: "t3plus-task-controls" }, controls) : null,
    ]);
  }

  /**
   * "Work on this": starts the task's one agent thread, then opens it. While the
   * worker has not claimed it yet, it reads "Starting". With a thread, it says
   * whether the agent is working or waiting on you, from T3's own sidebar row.
   */
  function buildWork(task, work, validRevision) {
    if (work.threadId) {
      const status = WORK_STATUS[lastState.threads?.[work.threadId]] ?? null;
      return h("button", {
        type: "button", class: "t3plus-task-work", "data-task-id": task.id, "data-task-open-thread": work.threadId,
        "data-task-unavailable": !onOpenThread || null, "data-status": status?.tone ?? "idle",
        "aria-label": `Open the agent thread for ${task.title}${status ? ` (${status.label})` : ""}`, title: status?.title ?? "Open its thread",
      }, [icon(doc, "message-square"), h("span", { text: "Open thread" }), status ? h("span", { class: "t3plus-task-work-status", text: status.label }) : null]);
    }
    const starting = work.state !== "idle";
    return h("button", {
      type: "button", class: "t3plus-task-work", "data-task-id": task.id, "data-task-run": work.kind,
      "data-task-unavailable": !validRevision || !onRun || starting || null, "data-status": starting ? "starting" : null,
      "aria-label": starting ? `Starting an agent for ${task.title}` : `${work.label}: ${task.title}`, title: starting ? "An agent is picking this up" : work.help || work.label,
    }, [icon(doc, "sparkle"), h("span", { text: starting ? "Starting" : work.label })]);
  }

  function buildClosed(task, nowMs) {
    const validRevision = Number.isInteger(task.revision) && task.revision >= 0;
    const meta = closedLabel(task, nowMs);
    return h("li", { class: "t3plus-task t3plus-task-closed", "data-task-row": task.id, "data-task-group": task.category ?? "none", "data-closed": task.status }, [
      h("span", { class: "t3plus-task-closed-mark", "aria-hidden": "true" }, [icon(doc, task.status === "dismissed" ? "x" : "check")]),
      h("div", { class: "t3plus-task-main" }, [
        h("span", { class: "t3plus-task-title", title: task.title }, [h("span", { class: "t3plus-task-title-text", text: task.title })]),
        h("span", { class: "t3plus-task-meta", text: meta, title: meta }),
      ]),
      onReopen ? h("button", { type: "button", class: "t3plus-task-reopen", "data-task-id": task.id, "data-task-reopen": task.id, "data-task-unavailable": !validRevision || null, "aria-label": `Reopen ${task.title}`, title: "Reopen" }, [icon(doc, "undo-2"), h("span", { text: "Reopen" })]) : null,
    ]);
  }

  const buildHeader = (label, size, attrs) => h("li", { class: "t3plus-task-group", ...attrs }, [
    h("h4", { class: "t3plus-task-category" }, [
      h("span", { class: "t3plus-task-category-name", text: label }),
      h("span", { class: "t3plus-task-category-count", text: String(size) }),
    ]),
  ]);

  /** Moves only the nodes that are out of order, so focus and running animations survive. */
  function place(parent, desired, keep = () => false, drop = node => node.remove()) {
    let cursor = parent.firstChild;
    for (const node of desired) {
      while (cursor && cursor !== node && keep(cursor)) cursor = cursor.nextSibling;
      if (cursor === node) { cursor = cursor.nextSibling; continue; }
      parent.insertBefore(node, cursor);
    }
    const wanted = new Set(desired);
    for (const child of [...parent.children]) if (!wanted.has(child) && !keep(child)) drop(child);
  }

  /** The keyed items for the current filter: [{ key, sig, build, title? }]. */
  function items(tasks, recent, nowMs) {
    const out = [];
    const seen = new Map();
    const uniq = key => { const n = seen.get(key) ?? 0; seen.set(key, n + 1); return n ? `${key}#${n}` : key; };
    const taskItem = (task, group) => {
      const groupKey = group?.key ?? "cat";
      // The due text is in the signature, so a row rebuilds only when its "Due in" changes.
      return { key: uniq(`t:${task.id}`), title: task.title, sig: `${groupKey}|${expanded === task.id}|${lastState.threads?.[task.actions?.[0]?.threadId] ?? ""}|${relativeDue(task.deadline, nowMs)?.text ?? ""}|${JSON.stringify(task)}`, build: () => buildTask(task, group, nowMs) };
    };
    if (filter === "done") {
      for (const status of ["completed", "dismissed"]) {
        const group = recent.filter(task => task.status === status && !leaving.has(task.id));
        if (!group.length) continue;
        out.push({ key: `h:${status}`, sig: String(group.length), build: () => buildHeader(status === "completed" ? "Done" : "Dismissed", group.length, { "data-closed": status }) });
        for (const task of group) out.push({ key: uniq(`r:${task.id}`), title: task.title, sig: `${closedLabel(task, nowMs)}|${JSON.stringify(task)}`, build: () => buildClosed(task, nowMs) });
      }
      return { out, shown: out.filter(item => item.key.startsWith("r:")).length, undated: 0 };
    }
    const open = tasks.filter(task => !leaving.has(task.id));
    const byDay = groupByDay(open, filter, nowMs);
    if (byDay) {
      for (const group of byDay.groups) {
        out.push({ key: `h:${group.key}`, sig: `${group.label}|${group.tasks.length}`, build: () => buildHeader(group.label, group.tasks.length, { "data-day": group.tone }) });
        for (const task of group.tasks) out.push(taskItem(task, group));
      }
    } else {
      for (const category of CATEGORY_ORDER) {
        const group = asapFirst(open.filter(task => (task.category ?? null) === category));
        if (!group.length) continue;
        out.push({ key: `h:${category ?? "none"}`, sig: String(group.length), build: () => buildHeader(category ? CATEGORY_LABELS[category] : "Needs category", group.length, { "data-task-group": category ?? "none" }) });
        for (const task of group) out.push(taskItem(task));
      }
    }
    return { out, shown: out.filter(item => item.key.startsWith("t:")).length, open: open.length, undated: byDay?.undated ?? 0, overdue: open.filter(task => task.overdue).length };
  }

  function tick(node, value, show) {
    node.hidden = !show;
    const before = node.textContent;
    if (before === value) return;
    setText(node, value);
    if (!painted || !before || motion() !== "full") return;
    node.removeAttribute("data-tick");
    void node.offsetWidth;
    node.setAttribute("data-tick", Number.parseInt(value, 10) > Number.parseInt(before, 10) ? "up" : "down");
  }

  function render(value = {}, force = false) {
    lastState = value;
    const { state = "loading", tasks = [], recent = [], error = "", page = "", needsSignIn = false, threads = {} } = value;
    const signature = JSON.stringify({ state, tasks, recent, error, page, needsSignIn, threads });
    if (!force && signature === current) return;
    current = signature;
    const nowMs = wallNow();
    const scrollTop = list.scrollTop;
    const active = doc.activeElement;
    const hadFocus = element.contains(active);
    const focusId = hadFocus ? active?.getAttribute("data-task-id") : null;
    const focusAction = ROW_ACTIONS.find(attr => active?.hasAttribute?.(attr));
    const focusRun = active?.getAttribute?.("data-task-run");
    const focusIndex = [...list.querySelectorAll("[data-task-row]:not([data-exit])")].findIndex(row => row.dataset.taskRow === focusId);

    // Drop settled exits once the board no longer lists them, or once a newer
    // board lists them again: the server is authoritative.
    for (const [id, item] of leaving) {
      const listed = (item.kind === "reopen" ? recent : tasks).some(task => task.id === id);
      if (item.settled && (!listed || value !== item.seen)) leaving.delete(id);
    }

    element.setAttribute("aria-busy", String(state === "loading"));
    if (page && pageLink?.getAttribute("href") !== page) {
      pageLink?.remove();
      pageLink = h("a", { href: page, class: "t3plus-icon-button t3plus-tasks-heading-link", "aria-label": "Open tasks", title: "Open tasks", target: "_blank", rel: "noopener noreferrer" }, [icon(doc, "external-link")]);
      actions.prepend(pageLink);
    } else if (!page && pageLink) { pageLink.remove(); pageLink = null; }

    const { out, shown, open = 0, undated, overdue = 0 } = items(tasks, recent, nowMs);
    const isDone = filter === "done";
    tick(count, String(shown), shown > 0);
    count.title = isDone ? `${shown} closed in the last 14 days` : filter === "all" ? `${shown} open` : `${shown} of ${open} open`;
    tick(overdueCount, `${overdue} overdue`, !isDone && overdue > 0);
    overdueCount.title = `${overdue} overdue`;

    const hasData = tasks.length > 0 || recent.length > 0 || leaving.size > 0;
    filters.hidden = !hasData && filter === "all";
    const index = TASK_FILTERS.findIndex(entry => entry.id === filter);
    filters.style.setProperty("--t3plus-filter-index", String(index));
    filters.style.setProperty("--t3plus-filter-count", String(TASK_FILTERS.length));
    filterButtons.forEach((button, i) => {
      button.setAttribute("aria-pressed", String(i === index));
      // The Done count says what the tab holds without opening it.
      const entry = TASK_FILTERS[i];
      setText(button, entry.id === "done" && recent.length ? `${entry.label} ${recent.length}` : entry.label);
    });

    const messages = [];
    if (error || localError) messages.push(h("p", { class: "t3plus-tasks-message", role: "status", text: error || localError }));
    if (needsSignIn && page) messages.push(h("a", { href: page, class: "t3plus-tasks-signin", text: "Sign in with passkey", target: "_blank", rel: "noopener noreferrer" }));
    const loadingEmpty = state === "loading" && !hasData;
    if (loadingEmpty) messages.push(h("p", { class: "t3plus-tasks-message", role: "status", text: "Loading tasks…" }));
    else if (!shown && state !== "error") messages.push(h("p", { class: "t3plus-tasks-message t3plus-tasks-empty", text: filter === "all" ? "No open tasks." : filterById(filter).empty }));
    const signInFocused = notices.contains(active) && active.matches(".t3plus-tasks-signin");
    notices.replaceChildren(...messages);
    if (signInFocused) notices.querySelector(".t3plus-tasks-signin")?.focus();

    // Rows: reuse unchanged ones, build changed ones, animate the difference.
    const incremental = painted && !switching && motion() !== "none";
    const next = new Map();
    const nodes = [];
    for (const item of loadingEmpty ? [] : out) {
      const old = rows.get(item.key);
      let el = old?.el;
      if (!old || old.sig !== item.sig || el.hasAttribute("data-exit")) {
        el = item.build();
        if (incremental && !old) el.setAttribute("data-enter", "");
        if (old?.el.isConnected && !old.el.hasAttribute("data-exit")) old.el.replaceWith(el);
      }
      next.set(item.key, { el, sig: item.sig, title: item.title });
      nodes.push(el);
    }
    if (undated && !loadingEmpty) nodes.push(h("li", { class: "t3plus-tasks-footnote" }, [h("button", { type: "button", "data-task-show-all": "", text: `${undated} without a due date · Show all` })]));
    rows = next;
    list.setAttribute("aria-label", isDone ? "Closed tasks" : "Open tasks");
    const exiting = node => node.hasAttribute?.("data-exit");
    place(list, nodes, exiting, node => {
      // A row the board dropped on refresh fades out; filter switches cut.
      if (incremental && node.matches("[data-task-row], .t3plus-task-group")) animateOut(node, "vanish"); else node.remove();
    });
    nodes.forEach((node, i) => {
      const order = String(Math.min(i, 14));
      if (node.style.getPropertyValue("--t3plus-i") !== order) node.style.setProperty("--t3plus-i", order);
    });
    if (switching && painted && motion() === "full") {
      list.removeAttribute("data-switch");
      void list.offsetWidth;
      list.setAttribute("data-switch", "");
      later(() => list.removeAttribute("data-switch"), 520);
    }
    if (incremental) later(() => { for (const node of list.querySelectorAll("[data-enter]")) node.removeAttribute("data-enter"); }, ENTER_MS + 80);
    else for (const node of list.querySelectorAll("[data-enter]")) node.removeAttribute("data-enter");

    place(element, [head, filters, notices, ...(nodes.length ? [list] : []), toastBox]);
    // Relative due times move with the clock: re-check them each minute while shown.
    if (!clock && tasks.some(task => task.deadline)) clock = later(() => { clock = null; if (element.isConnected) render(lastState, true); }, CLOCK_MS);
    if (toast) paintToast();
    updateDisabled();
    list.scrollTop = switching ? 0 : scrollTop;
    switching = false;
    painted = painted || nodes.length > 0;

    // A focused control that was rebuilt or removed hands focus to its replacement.
    if (hadFocus && !element.contains(doc.activeElement)) {
      const liveRows = [...list.querySelectorAll("[data-task-row]:not([data-exit])")];
      const control = focusId && focusAction ? [...list.querySelectorAll(`[${focusAction}]`)].find(node => node.dataset.taskId === focusId && (focusAction !== "data-task-run" || node.getAttribute(focusAction) === focusRun)) : null;
      (control
        // Work on this becomes Open thread once the worker claims the task.
        ?? (focusAction === "data-task-run" ? liveRows.find(row => row.dataset.taskRow === focusId)?.querySelector("[data-task-open-thread]") : null)
        ?? liveRows.find(row => row.dataset.taskRow === focusId)?.querySelector("[data-task-options]")
        ?? (focusIndex >= 0 ? liveRows[Math.min(focusIndex, liveRows.length - 1)]?.querySelector("[data-task-complete], [data-task-reopen], [data-task-options]") : null)
        ?? (active === list && list.isConnected ? list : null)
        ?? refresh)?.focus();
    }
  }
  function reset() {
    epoch++; current = ""; lastState = {}; busy.clear(); localError = ""; clock = null;
    for (const id of [...timers]) cancel(id);
    leaving.clear(); rows = new Map(); toast = null; painted = false; switching = false;
    expanded = null; list.replaceChildren(); notices.replaceChildren(); fillToast(); element.replaceChildren();
  }
  return { element, update: render, reset, get filter() { return filter; }, destroy() {
    reset();
    element.removeEventListener("click", onClick);
    element.removeEventListener("change", onChange);
    element.removeEventListener("keydown", onKeyDown);
    element.removeEventListener("animationend", onAnimationEnd);
  } };
}

export const TASKS_REFRESH_MS = 60 * 1000;
/** After Work on this, one board re-read once the T3 worker has had time to claim the task. */
export const WORK_CLAIM_MS = 6 * 1000;
/** A new draft shows the cached board and re-reads it when older than this. */
export const TASKS_REVALIDATE_MS = 15 * 1000;
const idleTasks = () => ({ state: "loading", tasks: [], recent: [], error: "" });

/**
 * The Assistant draft's task list. `sync({ key, host, valid })` shows it for
 * one draft (null hides it). The last good board stays in memory across
 * drafts, so a new draft (clicking Home) paints it at once, then re-reads it
 * when older than TASKS_REVALIDATE_MS; a shown board refreshes every
 * TASKS_REFRESH_MS. Writes are dropped when the draft changed meanwhile.
 * Complete, dismiss and reopen apply to the shown board as soon as the server
 * acknowledges them; the re-read that follows is authoritative.
 */
export function createTasksPanel(doc, { feed, schedule, now, wallNow = () => Date.now(), openThread = null, threadStatus = () => null, later = (fn, ms) => doc.defaultView.setTimeout(fn, ms) }) {
  let contextKey = null, valid = () => false;
  let request = 0, loading = false, epoch = 0, mutating = 0, notice = "", lastFetch = -Infinity;
  let state = idleTasks();
  // The last board a shown draft accepted. Memory-only; a 401 discards it.
  let cache = null;

  async function mutate(operation, fallback, onSuccess) {
    const key = contextKey, started = epoch;
    const current = () => key && started === epoch && contextKey === key && view.element.isConnected && valid();
    if (!current()) return false;
    // An older board response must not overwrite the result of this write.
    request++; loading = false; mutating++; notice = "";
    if (cache) cache.at = -Infinity;
    try {
      const result = await operation();
      if (!current()) return false;
      onSuccess?.(result);
      lastFetch = -Infinity;
      return true;
    } catch (error) {
      if (!current()) return false;
      const status = error instanceof TasksRequestError ? error.status : 0;
      const message = error instanceof TasksRequestError ? error.message : fallback;
      if (status === 409) {
        notice = `${message} The list has been refreshed; review it before retrying.`;
        lastFetch = -Infinity;
      }
      // A refused completion (MyCourses) re-reads the board so the row shows
      // its lock; the reason stays up through that read.
      if (status === 403) { notice = message; lastFetch = -Infinity; }
      state = { ...state, state: "error", error: notice || message, needsSignIn: status === 401 };
      return false;
    } finally {
      if (current()) { mutating--; schedule(); }
    }
  }

  function mutateTask(id, operation, fallback, { from = "tasks", onSuccess } = {}) {
    const task = (state[from] ?? []).find(entry => entry.id === id);
    if (!task || !Number.isInteger(task.revision) || task.revision < 0) return Promise.resolve(false);
    return mutate(() => operation(task), fallback, result => onSuccess?.(task, result));
  }

  const revisionOf = (task, result) => (result?.id === task.id && Number.isInteger(result.revision) ? result.revision : task.revision);
  function commit(tasks, recent) {
    state = { ...state, tasks, recent };
    if (cache) cache = { ...cache, tasks, recent };
  }
  function closed(task, result, status) {
    const entry = { ...task, status, revision: revisionOf(task, result), closedAt: new Date(wallNow()).toISOString(), closedByMycourses: false };
    commit(state.tasks.filter(other => other.id !== task.id), [entry, ...(state.recent ?? []).filter(other => other.id !== task.id)]);
  }
  function moved(task, result) {
    // The server owns the new date; until the re-read, take its row when it sent one.
    const entry = result?.id === task.id ? { ...task, ...result, view: result.view ?? "upcoming", revision: revisionOf(task, result) } : task;
    commit(state.tasks.map(other => (other.id === task.id ? entry : other)), state.recent ?? []);
  }
  /** Run acknowledged: show Starting (or the thread), and re-read once the worker has had time to claim it. */
  function started(task, result) {
    const work = { ...task.actions[0], state: result?.state ?? "queued", threadId: result?.threadId ?? task.actions[0]?.threadId ?? null };
    commit(state.tasks.map(other => (other.id === task.id ? { ...other, actions: [work] } : other)), state.recent ?? []);
    if (work.threadId) { openThread?.(work.threadId); return; }
    const key = contextKey;
    later(() => { if (contextKey !== key) return; lastFetch = -Infinity; schedule(); }, WORK_CLAIM_MS);
  }
  function reopened(task, result) {
    const entry = { ...task, status: "open", revision: revisionOf(task, result), closedAt: null, closedByMycourses: false };
    commit([...state.tasks.filter(other => other.id !== task.id), entry], (state.recent ?? []).filter(other => other.id !== task.id));
  }

  const view = createTasksView(doc, {
    wallNow,
    onRefresh() { notice = ""; lastFetch = -Infinity; schedule(); },
    onComplete: id => mutateTask(id, task => feed.completeTask(task), "Could not complete that task.", { onSuccess: (task, result) => closed(task, result, "completed") }),
    onDismiss: feed?.dismissTask ? id => mutateTask(id, task => feed.dismissTask(task), "Could not dismiss that task.", { onSuccess: (task, result) => closed(task, result, "dismissed") }) : null,
    onTomorrow: feed?.moveToTomorrow ? id => mutateTask(id, task => feed.moveToTomorrow(task), "Could not move that task to tomorrow.", { onSuccess: moved }) : null,
    onReopen: feed?.reopenTask ? id => mutateTask(id, task => feed.reopenTask(task), "Could not reopen that task.", { from: "recent", onSuccess: reopened }) : null,
    onRun: (id, kind) => mutateTask(id, task => feed.runTask(task, kind), "Could not start an agent for that task.", { onSuccess: started }),
    onOpenThread: openThread,
    onCategory: (id, category) => mutateTask(id, task => feed.updateCategory(task, category), "Could not update that category."),
    onSignIn: feed?.signIn ? async () => {
      const key = contextKey;
      try {
        await feed.signIn();
      } catch {
        if (contextKey !== key) return;
        state = { ...state, error: "Could not open sign-in. Use the Tasks link to sign in, then return here." };
        schedule();
      }
    } : null,
  });

  /** T3's status for each shown task's work thread: { threadId: status }. */
  function workThreads(tasks = []) {
    const out = {};
    for (const task of tasks) {
      const id = task.actions?.[0]?.threadId;
      const status = id ? threadStatus(id) : null;
      if (status) out[id] = status;
    }
    return out;
  }

  function hide() {
    if (contextKey !== null) { epoch++; view.reset(); }
    request++;
    contextKey = null;
    loading = false;
    mutating = 0;
    notice = "";
    state = idleTasks();
    view.element.remove();
  }

  function sync(context) {
    if (!context) { hide(); return; }
    const { key, host } = context;
    valid = context.valid;
    const changedContext = contextKey !== key;
    if (changedContext) {
      epoch++; mutating = 0; notice = ""; view.reset();
      contextKey = key; request++; loading = false;
      state = cache ? { state: "ready", tasks: cache.tasks, recent: cache.recent, error: "" } : idleTasks();
      lastFetch = cache ? cache.at : -Infinity;
    }
    if (!loading && !mutating && now() - lastFetch >= (changedContext ? TASKS_REVALIDATE_MS : TASKS_REFRESH_MS)) {
      loading = true;
      state = { state: "loading", tasks: state.tasks, recent: state.recent, error: notice };
      const started = ++request;
      Promise.resolve().then(() => feed.load()).then((board) => {
        if (started !== request || contextKey !== key) return;
        loading = false;
        lastFetch = now();
        const recent = board.recent ?? [];
        cache = { tasks: board.tasks, recent, at: lastFetch };
        state = { state: "ready", tasks: board.tasks, recent, error: notice };
        schedule();
      }).catch((error) => {
        if (error instanceof TasksRequestError && error.status === 401) cache = null;
        if (started !== request || contextKey !== key) return;
        loading = false;
        lastFetch = now();
        state = { state: "error", tasks: [], recent: [], error: error instanceof TasksRequestError ? error.message : "Could not load your tasks.", needsSignIn: error instanceof TasksRequestError && error.status === 401 };
        schedule();
      });
    }
    if (view.element.parentElement !== host) host.append(view.element);
    view.update({ ...state, page: feed.page, threads: workThreads(state.tasks) });
  }

  return {
    element: view.element,
    sync,
    /** Back from the passkey window: retry a 401 at once. */
    focus() {
      if (state.needsSignIn && view.element.isConnected) { lastFetch = -Infinity; schedule(); }
    },
    destroy() { hide(); cache = null; view.destroy(); },
  };
}
