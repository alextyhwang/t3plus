import { T3_DRAFTS_STORAGE_KEY, T3_SELECTORS, T3PLUS } from "./config.js";
import { createCalendarCard } from "./calendarWidgets.js";
import { createTasksPanel } from "./taskWidgets.js";

const POLL_MS = 60 * 1000;
/** Shortest details card worth keeping while a browser preview docks below it. */
const MIN_DOCKED_HEIGHT = 240;
/** Attributes that open, close or retarget T3's details card; the DOM watcher reacts to them. */
export const DRAFT_DETAILS_ATTRIBUTES = Object.freeze(["hidden", "aria-hidden", "data-state", "data-closed", "data-workspace-focus-key", "data-project-id", "data-project-key"]);

/** T3 gives /draft/<key> a separate pending thread id. Read the current
 * draft's exact identity, never the last-used project or a project label.
 * No composer content is retained, copied, or written by this integration. */
export function readDraftIdentity(win, doc) {
  const match = /^\/draft\/([^/]+)\/?$/.exec(win.location.pathname);
  if (!match || !doc.querySelector(T3_SELECTORS.draftProjectTrigger)) return null;
  try {
    const key = decodeURIComponent(match[1]);
    const draft = JSON.parse(win.localStorage.getItem(T3_DRAFTS_STORAGE_KEY))?.state?.draftThreadsByThreadKey?.[key];
    if (!draft || draft.promotedTo || ![draft.environmentId, draft.projectId, draft.threadId].every(value => typeof value === "string" && value.trim())) return null;
    return { environmentId: draft.environmentId, projectId: draft.projectId, threadId: draft.threadId, draftKey: key };
  } catch {
    return null;
  }
}

const draftKey = (draft) => `${draft.environmentId}:${draft.projectId}:${draft.threadId}:${draft.draftKey}`;

/**
 * t3+'s widgets inside the Thread Details card of an Assistant project draft
 * or saved thread: tasks and the calendar. Other conversations keep their
 * native details untouched.
 *
 * assistant: { projectId, environmentId() } (the environment comes from the
 * bot feed).
 * homeRect() is the home grid's box, which the tasks column ends at.
 * previewDock(card) is the lowest bottom the card may have so a floating
 * browser preview fits below it (floatingPreview.dockLimit), or null.
 * openThread(threadId) opens a task's agent thread; threadStatus(threadId) is
 * its T3 sidebar status (working, question, approval, ...) or null.
 */
export function createDraftDetails({ win, doc, schedule, now, feeds, assistant, savedAssistant, homeRect, previewDock = null, openThread = null, threadStatus = () => null }) {
  const tasks = createTasksPanel(doc, { feed: feeds.tasks, schedule, now, openThread, threadStatus });
  const calendar = createCalendarCard(doc, { feed: feeds.calendar, schedule, now });

  // Without a task API (src/personal.js TASKS_BASE) there are no widgets to show.
  const isAssistant = (draft) => Boolean(feeds.tasks) && draft.environmentId === assistant.environmentId() && draft.projectId === assistant.projectId;
  const currentDraft = () => {
    const draft = readDraftIdentity(win, doc);
    return draft && isAssistant(draft) ? draft : null;
  };
  const currentAssistant = () => currentDraft() ?? savedAssistant?.() ?? null;

  function activeCard(draft) {
    if (!draft) return null;
    const routeKey = `${draft.environmentId}:${draft.threadId}`;
    return [...doc.querySelectorAll(T3_SELECTORS.threadDetailsCard)].find((card) => {
      if (card.closest('[hidden], [aria-hidden="true"], [data-state="closed"], [data-closed]')) return false;
      const focusKey = card.closest("[data-workspace-focus-key]")?.getAttribute("data-workspace-focus-key");
      return !focusKey || focusKey === `details:${routeKey}`;
    }) ?? null;
  }

  function contentHost(card) {
    const viewport = card?.querySelector('[data-slot="scroll-area-viewport"], [data-radix-scroll-area-viewport]');
    const measured = viewport?.firstElementChild;
    if (measured) return measured;
    // Older T3 builds may omit the viewport hook: use the card's inner wrapper.
    // Task visibility must not depend on Usage limits being enabled.
    const first = card?.firstElementChild;
    return first?.firstElementChild ?? first ?? null;
  }

  /** Same draft, same card and host: a late response may still paint. */
  const stillShowing = (key, card, host) => () => {
    const draft = currentAssistant();
    return Boolean(draft && draftKey(draft) === key && activeCard(draft) === card && contentHost(card) === host);
  };

  function clearLayout(card = null, host = null) {
    for (const old of doc.querySelectorAll(`[${T3PLUS.detailsTasksLayoutAttr}]`)) if (old !== card) {
      old.removeAttribute(T3PLUS.detailsTasksLayoutAttr);
      old.style.removeProperty("--t3plus-tasks-height");
    }
    for (const old of doc.querySelectorAll(`[${T3PLUS.detailsTasksHostAttr}]`)) if (old !== host) old.removeAttribute(T3PLUS.detailsTasksHostAttr);
  }

  function layOut(card, host) {
    clearLayout(card, host);
    if (!card.hasAttribute(T3PLUS.detailsTasksLayoutAttr)) card.setAttribute(T3PLUS.detailsTasksLayoutAttr, "");
    if (!host.hasAttribute(T3PLUS.detailsTasksHostAttr)) host.setAttribute(T3PLUS.detailsTasksHostAttr, "");
    // The draft's details end at the home grid's bottom. Without a grid, use
    // three quarters of the viewport, still capped by T3's own max-height.
    const home = homeRect();
    const top = card.getBoundingClientRect().top;
    let px = home?.height > 0 && home.bottom > top ? Math.round(home.bottom - top) : null;
    // A floating browser preview docks below the card. End the card where the
    // preview still fits at the card's width, unless that leaves the widgets
    // too little room; the preview then sits beside the card as before.
    const dock = previewDock?.(card);
    if (Number.isFinite(dock) && dock - top >= MIN_DOCKED_HEIGHT) px = Math.min(px ?? Math.round(win.innerHeight * 0.75), Math.floor(dock - top));
    const height = px === null ? "75dvh" : `${px}px`;
    if (card.style.getPropertyValue("--t3plus-tasks-height") !== height) card.style.setProperty("--t3plus-tasks-height", height);
  }

  function syncAssistant() {
    const draft = currentAssistant();
    const card = activeCard(draft);
    const host = contentHost(card);
    if (!card || !host) {
      tasks.sync(null);
      clearLayout();
      calendar.reset();
      return;
    }
    const key = draftKey(draft);
    layOut(card, host);
    if (feeds.tasks) {
      tasks.sync({ key, host, valid: () => {
        const current = currentAssistant();
        return Boolean(current && activeCard(current) && draftKey(current) === key);
      } });
    } else tasks.sync(null);
    if (feeds.calendar) {
      calendar.sync({ key, host, before: tasks.element.parentElement === host ? tasks.element : null, valid: stillShowing(key, card, host) });
    } else calendar.reset();
  }

  const shown = () => tasks.element.isConnected || calendar.element.isConnected;
  const onFocus = () => { tasks.focus(); calendar.focus(); schedule(); };
  const onStorage = (event) => { if (event.key === T3_DRAFTS_STORAGE_KEY) schedule(); };
  let timer = null;

  return {
    sync() {
      syncAssistant();
    },
    start() {
      // Passkeys run on the task site's origin in a small window; returning
      // to T3 retries a 401 at once, without a page reload or copied auth.
      win.addEventListener("focus", onFocus);
      win.addEventListener("storage", onStorage);
      timer = win.setInterval(() => { if (doc.visibilityState !== "hidden" && shown()) schedule(); }, POLL_MS);
    },
    stop() {
      win.removeEventListener("focus", onFocus);
      win.removeEventListener("storage", onStorage);
      win.clearInterval(timer);
      tasks.destroy();
      calendar.destroy();
      clearLayout();
    },
  };
}
