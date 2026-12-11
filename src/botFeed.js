import { BOT_LIMITS, CONFIG_LIMITS, STORAGE_KEYS } from "./config.js";
import { BOT_FEED_ENDPOINT } from "./hosts.js";
import { environmentFromKey, threadIdFromKey } from "./threadKey.js";

// t3plus-bots.json: bot state and schedules, published by
// server/publish_bot_feed.py (read-only on T3's database). Format v1:
//   { version: 1, generatedAt, environmentId,
//     bots: { "<threadId>": { text: "", role: "assistant", at: null, model?, effort?, computer?,
//                             projectId?, status?, pinned?, settled?, snoozed?, children?, updatedAt?,
//                             nextRunAt?, lastRunAt?, lastRun?, paused?, routine?, title? } },
//     threads?: { "<threadId>": { title, projectId, status, pinned, children, updatedAt } },
//     routineRuns?: { "<older run threadId>": "<latest run threadId>" },
//     assistant?: { projectId, title } }
// Keyed by thread id (the part of the sidebar key after "<environmentId>:").
// `threads` lists the active top-level threads of the bots' projects (the
// Assistant group's data for rows T3 is not showing, and sub-thread counts).
// `routine: true` marks a thread listed in t3plus.json's `routines` (the
// publisher reads that list; a schedule alone is not enough): t3+ shows
// it with the bots, under Routines, named by `title` (its schedule's). lastRun
// is "ok" or "failed"; paused means the thread has schedules and none is on.
// `routineRuns` lists earlier runs of schedules that start a new thread each
// run; the latest run is the routine and the earlier ones leave the sidebar.
// `assistant` names the Assistant's project as T3 titles it (its draft hero
// and project picker show that title).

const FEED_STATUSES = new Set(["working", "attention", "failed", "idle"]);
const MAX_FEED_THREADS = 400;
const MAX_FEED_RUNS = 400;
const isoOrNull = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value.slice(0, 40) : null);

/** The shared thread state fields; missing or malformed values become safe defaults. */
function threadState(entry, short) {
  const children = Number(entry.children);
  return {
    projectId: short(entry.projectId, 80),
    status: FEED_STATUSES.has(entry.status) ? entry.status : "idle",
    children: Number.isInteger(children) && children > 0 ? Math.min(children, 999) : 0,
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt.slice(0, 40) : null,
    nextRunAt: isoOrNull(entry.nextRunAt),
  };
}

/**
 * @returns {{ entries: Map<string, object>, threads: Map<string, object>, runs: Map<string, string>,
 *   assistant: { projectId: string, title: string } | null,
 *   environmentId: string | null, generatedAt: string | null } | null}
 */
export function parseBotFeedText(text) {
  if (typeof text !== "string" || !text.trim() || text.length > CONFIG_LIMITS.maxChars) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.version !== 1 || !raw.bots || typeof raw.bots !== "object") return null;
  const short = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const validId = (id) => Boolean(id) && !/\s/.test(id);
  const entries = new Map();
  for (const [threadId, entry] of Object.entries(raw.bots).slice(0, BOT_LIMITS.maxKnownBots)) {
    if (!entry || typeof entry !== "object" || !validId(threadId)) continue;
    const clean = short(entry.text, BOT_LIMITS.maxPreviewChars);
    const model = short(entry.model, 32);
    const computer = short(entry.computer, 32);
    const state = threadState(entry, short);
    if (!clean && !model && !computer && !state.projectId) continue;
    const routine = entry.routine === true;
    entries.set(threadId, {
      text: clean,
      role: entry.role === "user" ? "user" : "assistant",
      at: typeof entry.at === "string" ? entry.at.slice(0, 40) : null,
      model,
      computer,
      ...state,
      routine,
      title: routine ? short(entry.title, 200) : "",
      lastRunAt: isoOrNull(entry.lastRunAt),
      lastRun: entry.lastRun === "ok" || entry.lastRun === "failed" ? entry.lastRun : null,
      paused: entry.paused === true,
    });
  }
  const threads = new Map();
  if (raw.threads && typeof raw.threads === "object") {
    for (const [threadId, entry] of Object.entries(raw.threads).slice(0, MAX_FEED_THREADS)) {
      if (!entry || typeof entry !== "object" || !validId(threadId)) continue;
      const title = short(entry.title, 200);
      if (!title) continue;
      threads.set(threadId, { title, ...threadState(entry, short) });
    }
  }
  const runs = new Map();
  if (raw.routineRuns && typeof raw.routineRuns === "object") {
    for (const [threadId, latest] of Object.entries(raw.routineRuns).slice(0, MAX_FEED_RUNS)) {
      if (validId(threadId) && typeof latest === "string" && validId(latest) && entries.has(latest)) runs.set(threadId, latest);
    }
  }
  const assistant =
    raw.assistant && typeof raw.assistant === "object" && validId(raw.assistant.projectId) && typeof raw.assistant.projectId === "string"
      ? { projectId: raw.assistant.projectId.slice(0, 80), title: short(raw.assistant.title, 200) }
      : null;
  return {
    entries,
    threads,
    runs,
    assistant,
    environmentId: validId(raw.environmentId) && typeof raw.environmentId === "string" ? raw.environmentId.slice(0, 80) : null,
    generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt.slice(0, 40) : null,
  };
}

/** The feed's entry for a sidebar key, or null; a feed for another environment has none. */
export function feedEntry(feed, key) {
  if (!feed || (feed.environmentId && environmentFromKey(key) !== feed.environmentId)) return null;
  return feed.entries.get(threadIdFromKey(key)) ?? null;
}

/**
 * (key) => the routine's name (its schedule's title, or true when it has none)
 * for the feed's scheduled threads that carry no title marker, else false.
 */
export function routineMatcher(feed) {
  return (key) => {
    const entry = feedEntry(feed, key);
    return entry?.routine === true ? entry.title || true : false;
  };
}

/** True for an earlier run of a new-thread schedule (routineRuns): it leaves the sidebar lists. */
export function isEarlierRun(feed, key) {
  if (!feed?.runs?.size || (feed.environmentId && environmentFromKey(key) !== feed.environmentId)) return false;
  return feed.runs.has(threadIdFromKey(key));
}

/**
 * True for a key of the feed's environment that the feed no longer lists: a
 * bot that is gone. A feed with no bots (or no environment) tells nothing, so
 * an empty or half-written list never clears the bots.
 */
export function isOldBot(feed, key) {
  if (!feed?.environmentId || !feed.entries.size || environmentFromKey(key) !== feed.environmentId) return false;
  return !feed.entries.has(threadIdFromKey(key));
}

/** The sidebar keys of the feed's routines. */
export function routineKeys(feed) {
  if (!feed?.environmentId) return [];
  return [...feed.entries].filter(([, entry]) => entry.routine).map(([threadId]) => `${feed.environmentId}:${threadId}`);
}

/** "GPT-6.1 Sol · studio-mac": the bot's model and computer, from the feed. */
export function botMetaText(feed, key) {
  const entry = feed?.entries.get(threadIdFromKey(key));
  return entry ? [entry.model, entry.computer].filter(Boolean).join(" · ") : "";
}

/**
 * Loads the feed through the background worker, falling back to the cached
 * copy. load() resolves to the parsed feed or null.
 */
export function createBotFeed({ area, fetchRemote }) {
  // The text last read from or written to the cache: an unchanged poll is not written again.
  let cachedText = null;
  async function readCache() {
    const value = (await area.get(STORAGE_KEYS.botFeedCache))?.[STORAGE_KEYS.botFeedCache];
    if (typeof value?.text !== "string") return null;
    cachedText = value.text;
    return parseBotFeedText(value.text);
  }
  return {
    readCache,
    async load() {
      let response;
      try {
        response = await fetchRemote(BOT_FEED_ENDPOINT);
      } catch {
        response = null;
      }
      const parsed = response?.ok ? parseBotFeedText(response.text) : null;
      if (parsed) {
        if (response.text !== cachedText) {
          await area.set({ [STORAGE_KEYS.botFeedCache]: { text: response.text } });
          cachedText = response.text;
        }
        return parsed;
      }
      return readCache();
    },
  };
}
