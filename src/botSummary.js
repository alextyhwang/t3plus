import { requestKind } from "./bots.js";
import { feedEntry } from "./botFeed.js";

/** One readable line, with attention first and the open count as the quiet fallback. */
export function workloadSummary({ approvals = 0, questions = 0, attention = 0, failed = 0, working = 0, open = 0 } = {}) {
  const needsYou = [
    approvals && `${approvals} approval${approvals === 1 ? "" : "s"} waiting`,
    questions && `${questions} question${questions === 1 ? "" : "s"} to answer`,
    attention && `${attention} need${attention === 1 ? "s" : ""} you`,
    failed && `${failed} failed thread${failed === 1 ? "" : "s"}`,
  ].filter(Boolean);
  if (needsYou.length) return { text: needsYou.join(" · "), status: approvals || questions || attention ? "attention" : "failed" };
  if (working) return { text: `${working} thread${working === 1 ? "" : "s"} running · ${open} open`, status: "working" };
  if (open) return { text: `${open} open thread${open === 1 ? "" : "s"}`, status: "open" };
  return { text: "All caught up", status: "idle" };
}

/** What a bot says about its own work while it runs or fails. */
const ACTIVE_TEXT = {
  failed: "Last run failed",
  working: "Working on your request",
  waiting: "Waiting for work to finish",
};

/**
 * The Assistant group's line: its threads' workload (`counts`, as for
 * workloadSummary) plus the Assistant's own row status, which counts as one
 * more request and, when nothing else is going on, says what the Assistant is doing.
 */
export function groupWorkloadSummary(counts, status, thread) {
  const totals = { ...counts };
  if (status === "attention") {
    const kind = requestKind(thread);
    totals[kind === "approval" ? "approvals" : kind === "question" ? "questions" : "attention"] += 1;
  } else if (status === "failed") totals.failed += 1;
  const summary = workloadSummary(totals);
  if (summary.status === "idle" && (status === "working" || status === "waiting")) return { text: ACTIVE_TEXT[status], status: "working" };
  return summary;
}

/**
 * A routine's state, from T3's row status and the feed's schedule data:
 * attention (a question or approval waits), failed (the row or the last
 * scheduled run failed), new (a result not read yet), running, paused (no
 * schedule on) or quiet.
 */
export function routineState(status, entry = null) {
  if (status === "attention") return "attention";
  if (status === "failed") return "failed";
  if (status === "done") return "new";
  if (status === "working" || status === "waiting") return "running";
  if (entry?.paused) return "paused";
  if (entry?.lastRun === "failed") return "failed";
  return "quiet";
}

/** Sidebar order: what needs the owner first, then unread results, running, quiet, paused. */
export const ROUTINE_RANK = Object.freeze({ attention: 0, failed: 1, new: 2, running: 3, quiet: 4, paused: 5 });

/** "9:00 PM", "tomorrow 9:00 AM", "Sun 9:00 AM" or "Nov 30" in the viewer's locale; "" when due or unreadable. */
export function nextRunText(value, now = new Date()) {
  const next = new Date(value);
  if (!Number.isFinite(next.getTime()) || next <= now) return "";
  const time = format("time", next);
  const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(next) - startOf(now)) / 86_400_000);
  if (days === 0) return time;
  if (days === 1) return `tomorrow ${time}`;
  if (days < 7) return `${format("weekday", next)} ${time}`;
  return format(next.getFullYear() !== now.getFullYear() ? "dateYear" : "date", next);
}

// toLocaleTimeString/-DateString with options build a new Intl.DateTimeFormat
// on every call. Every routine's line is rebuilt on each DOM check, so the
// formatters are made once (same locale and options, same text).
const FORMATS = {
  time: { hour: "numeric", minute: "2-digit" },
  weekday: { weekday: "short" },
  date: { month: "short", day: "numeric" },
  dateYear: { month: "short", day: "numeric", year: "numeric" },
};
const formatters = new Map();
function format(kind, date) {
  let formatter = formatters.get(kind);
  if (!formatter) formatters.set(kind, (formatter = new Intl.DateTimeFormat(undefined, FORMATS[kind])));
  return formatter.format(date);
}

const STATE_TEXT = { failed: "Last run failed", new: "New result", running: "Running now", paused: "Paused" };

/**
 * A routine's second line: its state, then when it runs next. Built from row
 * status and schedule metadata only, never message text.
 */
export function botSummaryText(feed, key, bot = null, now = new Date()) {
  const entry = feedEntry(feed, key);
  const status = bot?.status ?? entry?.status;
  if (!status && !entry) return "Status unavailable";
  const state = routineState(status, entry);
  if (state === "attention") {
    const kind = requestKind(bot?.thread);
    return kind === "approval" ? "1 approval waiting" : kind === "question" ? "1 question to answer" : "Needs you";
  }
  if (state === "running" || state === "paused") return STATE_TEXT[state];
  const when = entry?.nextRunAt ? nextRunText(entry.nextRunAt, now) : null;
  const next = when === null ? "" : when ? `next ${when}` : "due now";
  if (STATE_TEXT[state]) return next ? `${STATE_TEXT[state]} · ${next}` : STATE_TEXT[state];
  return next ? next[0].toUpperCase() + next.slice(1) : "All caught up";
}
