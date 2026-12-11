import { T3_DRAFTS_STORAGE_KEY, T3_SELECTORS } from "./config.js";
import { readDraftIdentity } from "./draftDetails.js";
import { setText, syncAttr } from "./dom.js";

// The Assistant's home: T3's new-thread draft of the Assistant's project
// (docs/assistant-group.md). The Assistant row in the sidebar opens it, and
// its headline greets the owner instead of asking "What should we build in
// <project>?". t3+ never writes T3's draft store: it reads which draft T3 keeps
// for the project, and when there is none it asks T3 for one through T3's own
// New thread palette, choosing the project there, as the owner would.

/** "Good morning", "Good afternoon" or "Good evening" for the local hour. */
export function greetingFor(date = new Date(), name = "") {
  const hour = date.getHours();
  const part = hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 17 ? "afternoon" : "evening";
  return name ? `Good ${part}, ${name}` : `Good ${part}`;
}

/**
 * The key of the draft T3 keeps for the project (unsent, not yet a thread), or
 * null. Read-only: T3's own draft store in this page's localStorage.
 */
export function findProjectDraft(storage, { projectId, environmentId = null }) {
  if (!projectId) return null;
  let drafts;
  try {
    drafts = JSON.parse(storage?.getItem(T3_DRAFTS_STORAGE_KEY) ?? "null")?.state?.draftThreadsByThreadKey;
  } catch {
    return null;
  }
  if (!drafts || typeof drafts !== "object") return null;
  for (const [key, draft] of Object.entries(drafts)) {
    if (!draft || typeof draft !== "object" || draft.promotedTo) continue;
    if (draft.projectId !== projectId || (environmentId && draft.environmentId !== environmentId)) continue;
    if (typeof key === "string" && key && !/[/\s]/.test(key)) return key;
  }
  return null;
}

/**
 * Moves T3's router (TanStack history) to `path` as a link click would: it
 * follows popstate and reads its entry index from history.state, so the next
 * index reads as "forward".
 */
export function routerNavigate(win, path) {
  if (win.location.pathname === path) return;
  const current = win.history.state && typeof win.history.state === "object" ? win.history.state : {};
  const index = Number(current.__TSR_index);
  const entryKey = Math.random().toString(36).slice(2, 10);
  const next = { ...current, key: entryKey, __TSR_key: entryKey, __TSR_index: Number.isFinite(index) ? index + 1 : 1 };
  win.history.pushState(next, "", path);
  win.dispatchEvent(new win.PopStateEvent("popstate", { state: next }));
}

const GREETING_ATTR = "data-t3plus-greeting";
const PICK_TIMEOUT_MS = 8000;
/** When T3 opens a draft without its palette (a sidebar scoped to one project), the draft's own picker is the fallback. */
const PICKER_FALLBACK_MS = 1500;

/**
 * @param {{ win, doc, group: { projectId: string, ownerName?: string } | null,
 *   environmentId: () => string | null,   from the bot feed
 *   projectTitle: () => string,           the project's T3 title, from the bot feed
 *   now?: () => Date, clock?: () => number }} deps   now: for the greeting; clock: ms, for the palette wait
 */
export function createAssistantHome({ win, doc, group, environmentId, projectTitle, now = () => new Date(), clock = () => Date.now() }) {
  /** Opening with no stored draft: T3's New thread palette, then the project's entry in it. */
  let pending = null;

  const isAssistantDraft = (draft) =>
    Boolean(draft && group?.projectId && draft.projectId === group.projectId && (!environmentId() || draft.environmentId === environmentId()));

  /** True while the open page is the Assistant's draft. */
  function isOpen() {
    const draft = readDraftIdentity(win, doc);
    if (draft) return isAssistantDraft(draft);
    // T3 has not stored the draft yet: its picker names the project.
    const title = projectTitle();
    const trigger = doc.querySelector(`.group\\/draft-hero ${T3_SELECTORS.draftProjectTrigger}`);
    return Boolean(title && trigger && trigger.textContent.trim() === title);
  }

  function open() {
    if (!group?.projectId) return false;
    if (isOpen()) return true;
    const key = findProjectDraft(win.localStorage, { projectId: group.projectId, environmentId: environmentId() });
    if (key) {
      pending = null;
      routerNavigate(win, `/draft/${encodeURIComponent(key)}`);
      return true;
    }
    // T3's own New thread button: it opens T3's palette of projects (or, in a
    // sidebar scoped to one project, a draft there), and T3 reuses or makes the
    // project's draft. Another project's draft is never touched.
    const start = clock();
    pending = { start, until: start + PICK_TIMEOUT_MS, step: "palette" };
    const button = doc.querySelector(`${T3_SELECTORS.sidebarInner} ${T3_SELECTORS.newThreadButton}`);
    if (button) button.click();
    else routerNavigate(win, "/"); // T3's index opens a draft; its picker moves it here
    continuePick();
    return true;
  }

  function composerEmpty() {
    const editor = doc.querySelector(`${T3_SELECTORS.composerOverlay} ${T3_SELECTORS.composerEditor}`);
    return Boolean(editor) && editor.textContent.trim() === "";
  }

  /** The project's entry in an open T3 list (the palette or the draft's picker): its name is a whole text node. */
  function projectOption(title) {
    return [...doc.querySelectorAll('[role="option"]')].find((el) =>
      [el, ...el.querySelectorAll("*")].some((node) => node.childElementCount === 0 && node.textContent.trim() === title),
    );
  }

  /** Chooses the Assistant's project in T3's palette or picker, one step per DOM check. */
  function continuePick() {
    if (!pending) return;
    if (clock() > pending.until || isOpen()) {
      pending = null;
      return;
    }
    const title = projectTitle();
    if (!title) return;
    const option = projectOption(title);
    if (option) {
      pending = null;
      option.click();
      return;
    }
    if (doc.querySelector(T3_SELECTORS.commandPalette) || pending.step === "picking") return; // still filling in
    if (clock() - pending.start < PICKER_FALLBACK_MS) return;
    // No palette: T3 opened a draft directly. Retarget it only while it is empty.
    const trigger = doc.querySelector(`.group\\/draft-hero ${T3_SELECTORS.draftProjectTrigger}`);
    if (!trigger) return;
    if (!composerEmpty()) {
      pending = null;
      return;
    }
    pending.step = "picking";
    trigger.dispatchEvent(new (win.PointerEvent ?? win.MouseEvent)("pointerdown", { bubbles: true }));
    trigger.click();
  }

  /** The draft hero's headline: a greeting on the Assistant's draft, T3's own elsewhere. */
  function syncGreeting() {
    const hero = doc.querySelector(".group\\/draft-hero");
    const h1 = hero?.querySelector(":scope > h1");
    const show = Boolean(h1) && isOpen();
    // CSS (content.css) shows the greeting above T3's headline and trims that
    // headline to its project picker ("picker"), so the project can still be
    // switched; the "or start without a project" line is hidden ("hidden").
    // The hero itself is marked "host" so CSS lays it out as a column.
    const marks = show ? new Map([[hero, "host"], [h1, "picker"], ...[...(hero.parentElement?.querySelectorAll(":scope > p") ?? [])].map((p) => [p, "hidden"])]) : new Map();
    for (const el of doc.querySelectorAll(`[${GREETING_ATTR}]`)) if (!marks.has(el)) el.removeAttribute(GREETING_ATTR);
    for (const el of doc.querySelectorAll(".t3plus-greeting")) if (!show || el.parentElement !== hero) el.remove();
    if (!show) return;
    for (const [el, value] of marks) syncAttr(el, GREETING_ATTR, value);
    let line = hero.querySelector(":scope > .t3plus-greeting");
    if (!line) {
      line = doc.createElement("p");
      line.setAttribute("role", "heading");
      line.setAttribute("aria-level", "1");
      hero.append(line);
    }
    // T3's headline type, without its two-part layout.
    const className = `t3plus-greeting ${h1.className}`;
    if (line.className !== className) line.className = className;
    setText(line, greetingFor(now(), group.ownerName ?? ""));
  }

  return {
    open,
    isOpen,
    sync() {
      continuePick();
      syncGreeting();
    },
    stop() {
      pending = null;
      for (const el of doc.querySelectorAll(`[${GREETING_ATTR}]`)) el.removeAttribute(GREETING_ATTR);
      for (const el of doc.querySelectorAll(".t3plus-greeting")) el.remove();
    },
  };
}

/**
 * Keeps the sidebar where it is while T3 opens a thread from a t3+ row. T3
 * scrolls the open thread's own row into view; for a routine that row sits in
 * the Settled shelf at the bottom, hidden by t3+, so the list would jump there.
 * Scrolls in the next `ms` are undone unless the owner scrolls first.
 */
export function keepSidebarScroll(win, inner, ms = 1500) {
  const scrollers = inner ? [...inner.querySelectorAll('[data-slot="scroll-area-viewport"], [data-slot="sidebar-content"]')] : [];
  if (!scrollers.length) return () => {};
  const tops = new Map(scrollers.map((el) => [el, el.scrollTop]));
  const onScroll = (event) => {
    const top = tops.get(event.target);
    if (top !== undefined && event.target.scrollTop !== top) event.target.scrollTop = top;
  };
  const release = () => {
    inner.removeEventListener("scroll", onScroll, true);
    for (const type of USER_SCROLL) inner.removeEventListener(type, release, true);
    win.clearTimeout(timer);
  };
  inner.addEventListener("scroll", onScroll, true);
  for (const type of USER_SCROLL) inner.addEventListener(type, release, true);
  const timer = win.setTimeout(release, ms);
  return release;
}
const USER_SCROLL = ["wheel", "touchmove", "keydown", "pointerdown"];
