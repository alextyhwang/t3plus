import { CONFIG_LIMITS, STORAGE_KEYS } from "./config.js";
import { HOME_FEED_ENDPOINT } from "./hosts.js";
import { profileIncludesProject } from "./sidebar.js";
import { parseWeather } from "./weather.js";
import { parseStatus } from "./homeStatus.js";

// t3plus-home.json (server/publish_home.py) -> what the home widgets show.
// Pure functions, no DOM, so every number on the home page is unit-tested.

const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const iso = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

function cleanWindow(w) {
  if (!w || typeof w !== "object" || typeof w.usedPercent !== "number") return null;
  return {
    label: text(w.label, 40) || "Window",
    kind: text(w.kind, 24),
    durationMins: typeof w.durationMins === "number" ? w.durationMins : null,
    usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
    resetsAt: iso(w.resetsAt),
  };
}

/** Validates the feed. Never throws; returns null for anything unusable. */
export function parseHomeFeedText(raw) {
  if (typeof raw !== "string" || raw.length > CONFIG_LIMITS.maxChars) return null;
  let d;
  try {
    d = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!d || d.version !== 1) return null;
  const projects = (Array.isArray(d.projects) ? d.projects : []).slice(0, 500).map((p) => ({ title: text(p?.title, 60), root: text(p?.root, 260) }));
  const activity = new Map();
  for (const [day, cells] of Object.entries(d.activity && typeof d.activity === "object" ? d.activity : {})) {
    if (!isDay(day) || !Array.isArray(cells)) continue;
    activity.set(day, cells.filter((c) => Array.isArray(c) && c.length >= 3).map(([p, t, r]) => [num(p), num(t), num(r)]));
  }
  const spend = new Map();
  for (const [day, byProvider] of Object.entries(d.spend && typeof d.spend === "object" ? d.spend : {})) {
    if (!isDay(day) || !byProvider || typeof byProvider !== "object") continue;
    spend.set(day, Object.fromEntries(Object.entries(byProvider).map(([k, v]) => [k.slice(0, 24), [num(v?.[0]), num(v?.[1])]])));
  }
  const limits = d.limits && typeof d.limits === "object" ? d.limits : {};
  const claude = (Array.isArray(limits.claude) ? limits.claude : []).slice(0, 8).map((c) => ({
    id: text(c?.id, 60),
    label: text(c?.label, 32) || "Claude",
    plan: text(c?.plan, 40),
    checkedAt: iso(c?.checkedAt),
    windows: (Array.isArray(c?.windows) ? c.windows : []).map(cleanWindow).filter(Boolean),
  }));
  const codex =
    limits.codex && Array.isArray(limits.codex.accounts)
      ? {
          checkedAt: iso(limits.codex.checkedAt),
          accounts: limits.codex.accounts.slice(0, 32).map((a, i) => ({
            label: text(a?.label, 32) || `Account ${i + 1}`,
            plan: text(a?.plan, 40),
            windows: (Array.isArray(a?.windows) ? a.windows : []).map(cleanWindow).filter(Boolean),
          })),
        }
      : null;
  // Recorded pools: [unix seconds, left, cap] in percent of a Plus week.
  const series = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((p) => Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every((v) => typeof v === "number" && Number.isFinite(v)) && p[2] > 0)
      .slice(-2000)
      .map(([t, left, cap]) => ({ t: t * 1000, left: Math.max(0, left), cap }))
      .sort((a, b) => a.t - b.t);
  return {
    generatedAt: iso(d.generatedAt),
    projects,
    activity,
    spend,
    claude,
    codex,
    codexSeries: series(d.codexSeries),
    // The optional activity source: AI tokens per day, all providers.
    // {day: [total, {provider: tokens}]}.
    aiActivity: new Map(
      Object.entries(d.aiActivity && typeof d.aiActivity === "object" ? d.aiActivity : {}).flatMap(([day, v]) => {
        const total = Array.isArray(v) ? v[0] : null;
        if (!isDay(day) || typeof total !== "number" || !Number.isFinite(total) || total < 0) return [];
        const raw = v[1] && typeof v[1] === "object" ? v[1] : {};
        const providers = Object.fromEntries(Object.entries(raw).filter(([, n]) => typeof n === "number" && n > 0).map(([k, n]) => [k.slice(0, 24), n]));
        return [[day, { total, providers }]];
      }),
    ),
    claudeSeries: series(d.claudeSeries),
    // Optional (server/home_extras.py): the Weather and Status cards.
    weather: parseWeather(d.weather),
    status: parseStatus(d.status),
  };
}

/** Indexes of the feed's projects that belong to the profile (null profile = all). */
export function profileProjectSet(feed, profile) {
  const set = new Set();
  feed.projects.forEach((p, i) => {
    if (!profile || profileIncludesProject(profile, p.root) || profileIncludesProject(profile, p.title)) set.add(i);
  });
  return set;
}

const pad = (n) => String(n).padStart(2, "0");
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Threads and turns per day for the profile's projects. */
export function dailyActivity(feed, projectSet) {
  const out = new Map();
  for (const [day, cells] of feed.activity) {
    let threads = 0;
    let runs = 0;
    for (const [p, t, r] of cells) {
      if (!projectSet.has(p)) continue;
      threads += t;
      runs += r;
    }
    if (threads || runs) out.set(day, { threads, runs });
  }
  return out;
}

/** The activity source's tokens per day as a heatmap input (value in `runs`, so heatmap() levels it). */
export function tokenDaily(feed) {
  const out = new Map();
  for (const [day, v] of feed.aiActivity) if (v.total > 0) out.set(day, { threads: 0, runs: v.total, providers: v.providers });
  return out;
}

/**
 * GitHub-style heatmap: `weeks` columns ending with the current week
 * (Sunday-first), each cell a level 0-4 by turns, with quartile thresholds
 * over the active days so one huge day does not wash out the rest.
 */
export function heatmap(daily, now, weeks = 26) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  start.setDate(end.getDate() - end.getDay() - (weeks - 1) * 7);
  const values = [...daily.values()].map((v) => v.runs).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (f) => values[Math.min(values.length - 1, Math.floor(values.length * f))] ?? 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const columns = [];
  let threads = 0;
  let runs = 0;
  let activeDays = 0;
  for (let w = 0; w < weeks; w += 1) {
    const column = [];
    for (let d = 0; d < 7; d += 1) {
      const date = new Date(start);
      date.setDate(start.getDate() + w * 7 + d);
      const key = dayKey(date);
      const v = daily.get(key) ?? { threads: 0, runs: 0 };
      const future = date > end;
      if (!future) {
        threads += v.threads;
        runs += v.runs;
        if (v.runs) activeDays += 1;
      }
      const level = future || !v.runs ? 0 : v.runs <= cuts[0] ? 1 : v.runs <= cuts[1] ? 2 : v.runs <= cuts[2] ? 3 : 4;
      column.push({ key, level, threads: v.threads, runs: v.runs, future, today: key === dayKey(end) });
    }
    columns.push(column);
  }
  return { columns, threads, runs, activeDays, start, end };
}

/** Claude Max ($100 plan) is 5x Claude Pro ($20). */
const claudeWeight = (plan) => (/max/i.test(plan) ? 5 : 1);

/** Pro is 10x Plus, the scale T3 and the Limits page use. */
const planWeight = (plan) => (/pro/i.test(plan) ? 10 : 1);
const isWeekly = (w) => (w.durationMins ?? 0) >= 1440 || w.kind === "weekly";

const HOUR = 3600000;

/**
 * Projects a pool forward "as usual": the recorded burn rate of the last day
 * (only the drops count; refills are not burn), plus each account's weekly
 * refill at its reset time. Returns points every 30 minutes and when the pool
 * first runs out.
 */
export function projectPool({ recorded, left, cap, refills, now, until, accountStates = null }) {
  const dayAgo = now - 24 * HOUR;
  const recent = recorded.filter((p) => p.t >= dayAgo);
  let drop = 0;
  for (let i = 1; i < recent.length; i += 1) drop += Math.max(0, recent[i - 1].left - recent[i].left);
  const span = recent.length > 1 ? (recent.at(-1).t - recent[0].t) / HOUR : 0;
  const burn = span >= 2 ? drop / span : 0; // percent per hour
  const points = [{ t: now, left }];
  const queue = [...refills].filter((r) => r.at > now && r.at <= until).sort((a, b) => a.at - b.at);
  const balances = Array.isArray(accountStates)
    ? accountStates.map((a) => ({ ...a, remaining: Math.max(0, Math.min(a.weight, a.remaining)) }))
    : null;
  let value = left;
  let runsOutAt = left <= 0 ? now : null;
  const step = HOUR / 2;
  const total = () => (balances ? balances.reduce((sum, a) => sum + a.remaining, 0) : value);
  const burnBalances = (amount) => {
    if (!balances || amount <= 0) return;
    let available = balances.reduce((sum, a) => sum + a.remaining, 0);
    if (available <= 0) return;
    const factor = Math.min(1, amount / available);
    for (const a of balances) a.remaining *= 1 - factor;
  };
  const resetAccount = (refill) => {
    if (!balances) return false;
    const account = balances.find((a) => a.id === refill.id);
    if (!account) return false;
    account.remaining = account.weight;
    return true;
  };
  for (let t = now + step; t <= until; t += step) {
    if (balances) {
      burnBalances(burn * (step / HOUR));
      value = total();
    } else {
      value = Math.max(0, value - burn * (step / HOUR));
    }
    while (queue.length && queue[0].at <= t) {
      const refill = queue.shift();
      if (!resetAccount(refill)) value = Math.min(cap, value + refill.amount);
      if (balances) value = total();
    }
    if (value <= 0 && runsOutAt === null) runsOutAt = t;
    points.push({ t, left: value });
  }
  return { points, burn, runsOutAt };
}

const weeklyStates = (accounts, weightOf) =>
  accounts.flatMap((a, index) => {
    const weekly = a.windows.find(isWeekly);
    const weight = weightOf(a);
    if (!weekly || !weight) return [];
    return [{
      id: a.id || a.label || `account-${index}`,
      label: a.label,
      weight,
      remaining: weight * (1 - weekly.usedPercent / 100),
      resetAt: weekly.resetsAt ? Date.parse(weekly.resetsAt) : null,
    }];
  });

const weeklyRefills = (states) =>
  states.flatMap((a) => {
    if (!a.resetAt || a.remaining >= a.weight) return [];
    return [{ id: a.id, label: a.label, at: a.resetAt, amount: Math.round(a.weight) }];
  });

/** Resets this close together read as one: they land at about the same time. */
export const RESET_GROUP_MS = 3 * HOUR;

/**
 * Weekly resets grouped by time: a reset within RESET_GROUP_MS of a group's
 * first joins it. Two Max accounts resetting an hour apart are one +1,000%,
 * not two +500% labels drawn on top of each other.
 * @returns {Array<{ at: number, until: number, amount: number, parts: Array<{ id, label, at, amount }> }>}
 */
export function groupResets(refills, gapMs = RESET_GROUP_MS) {
  const groups = [];
  for (const r of [...refills].sort((a, b) => a.at - b.at)) {
    const last = groups.at(-1);
    if (last && r.at - last.at <= gapMs) {
      last.parts.push(r);
      last.until = r.at;
      last.amount += r.amount;
    } else {
      groups.push({ at: r.at, until: r.at, amount: r.amount, parts: [r] });
    }
  }
  return groups;
}

const isSession = (w) => !isWeekly(w) && ((w.durationMins ?? 0) > 0 || w.kind === "session");

/**
 * The 5-hour session limits of a pool's accounts that still have some of
 * their week (an account whose week is used up cannot run, whatever its
 * session says). Per account: what is left of its session, when it resets,
 * and when it runs out at its pace so far this session (null when it lasts
 * until the reset, or the session has not started).
 * Summary: `limited` accounts with a session window, `out` of them at their
 * limit now, `unlimited` usable accounts with no session window (Pro), the
 * account `next` to hit its limit (or, when every limited account is out and
 * none is unlimited, the first to come `back`), and `blocked`: when every
 * usable account is (or, at its pace, will be) at its 5-hour limit at once,
 * { from, to } until the first comes back; null when one always has room.
 */
export function sessionModel(accounts, now) {
  const rows = [];
  let unlimited = 0;
  for (const a of accounts) {
    const weekly = a.windows.find(isWeekly);
    if (weekly && weekly.usedPercent >= 100) continue;
    const session = a.windows.find(isSession);
    if (!session) {
      if (weekly) unlimited += 1;
      continue;
    }
    const resetAt = session.resetsAt ? Date.parse(session.resetsAt) : null;
    const active = resetAt !== null && resetAt > now;
    const used = active ? session.usedPercent : 0;
    let outAt = null;
    if (active && used >= 100) outAt = now;
    else if (active && used > 0 && session.durationMins) {
      const elapsed = now - (resetAt - session.durationMins * 60000);
      if (elapsed >= 10 * 60000) {
        const at = now + ((100 - used) / used) * elapsed;
        if (at < resetAt) outAt = Math.round(at);
      }
    }
    rows.push({ label: a.label, left: 100 - used, resetAt: active ? resetAt : null, outAt, out: used >= 100 });
  }
  if (!rows.length) return null;
  const out = rows.filter((r) => r.out);
  const running = rows.filter((r) => !r.out);
  // The account to watch: the one that will hit its limit first, else the most used.
  const next = [...running].sort((a, b) => (a.outAt ?? Infinity) - (b.outAt ?? Infinity) || a.left - b.left)[0] ?? null;
  const back = out.length ? [...out].sort((a, b) => a.resetAt - b.resetAt)[0] : null;
  let blocked = null;
  if (!unlimited && rows.every((r) => r.outAt !== null && r.resetAt !== null)) {
    const from = Math.max(...rows.map((r) => r.outAt));
    const to = Math.min(...rows.map((r) => r.resetAt));
    if (from < to) blocked = { from, to };
  }
  return { accounts: rows, limited: rows.length, out: out.length, unlimited, next, back, blocked };
}

/**
 * One pool for the chart: current left/cap, recorded line, projection, refills.
 * Codex: every Codex Gateway account's week in Plus weeks (Pro = 10x).
 * Claude: every Claude account's weekly window, 100% each.
 */
export function poolModel(feed, kind, now = Date.now(), { back = 3, ahead = 3 } = {}) {
  if (!feed) return null;
  let accounts;
  let weightOf;
  let recorded;
  if (kind === "codex") {
    if (!feed.codex?.accounts.length) return null;
    accounts = feed.codex.accounts;
    weightOf = (a) => planWeight(a.plan) * 100;
    recorded = feed.codexSeries;
  } else {
    accounts = feed.claude.map((c) => ({ id: c.id, label: c.label, plan: c.plan, windows: c.windows }));
    if (!accounts.some((a) => a.windows.some(isWeekly))) return null;
    accounts = accounts.filter((a) => a.windows.some(isWeekly));
    // T3 reports both Max tiers as "Claude Max".
    weightOf = (a) => claudeWeight(a.plan) * 100;
    recorded = feed.claudeSeries;
  }
  const states = weeklyStates(accounts, weightOf);
  const cap = states.reduce((sum, a) => sum + a.weight, 0);
  const left = states.reduce((sum, a) => sum + a.remaining, 0);
  const from = now - back * 24 * HOUR;
  const until = now + ahead * 24 * HOUR;
  const refills = weeklyRefills(states).filter((r) => r.at > now);
  const shown = recorded.filter((p) => p.t >= from && p.t <= now);
  const projection = projectPool({ recorded, left, cap, refills, now, until, accountStates: states });
  refills.sort((a, b) => a.at - b.at);
  const resets = groupResets(refills);
  return {
    kind,
    cap: Math.round(cap),
    left: Math.round(left),
    from,
    until,
    now,
    recorded: [...shown, { t: now, left }],
    projected: projection.points,
    runsOutAt: projection.runsOutAt,
    refills: refills.filter((r) => r.at <= until),
    resets: resets.filter((g) => g.at <= until),
    // The next reset, with any landing right after it (groupResets).
    nextRefill: resets[0] ?? null,
    session: sessionModel(accounts, now),
  };
}

/** Quick activity numbers: turns this week (Sunday on), current streak, best day. */
export function activityStats(daily, now) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let week = 0;
  for (let i = 0; i <= today.getDay(); i += 1) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    week += daily.get(dayKey(d))?.runs ?? 0;
  }
  let streak = 0;
  const d = new Date(today);
  if (!daily.get(dayKey(d))?.runs) d.setDate(d.getDate() - 1); // today may not have started yet
  while (daily.get(dayKey(d))?.runs) {
    streak += 1;
    d.setDate(d.getDate() - 1);
  }
  let best = 0;
  for (const v of daily.values()) best = Math.max(best, v.runs);
  return { week, streak, best };
}

/** Tokens per provider per day for the last `days` days (T3's usage chart), plus month totals. */
export function tokenSeries(feed, now, days = 14) {
  const keys = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    keys.push(dayKey(d));
  }
  const providers = new Set();
  // Provider identity is historical. Keep a provider in the legend even if
  // its account was removed and it has no values in the currently visible
  // window; otherwise the Usage card makes past work look deleted.
  for (const [, byProvider] of feed.spend) for (const p of Object.keys(byProvider ?? {})) providers.add(p);
  const order = ["codex", "claude", ...[...providers].filter((p) => p !== "codex" && p !== "claude").sort()];
  const series = order
    .filter((p) => providers.has(p))
    .map((p) => ({ provider: p, values: keys.map((k) => feed.spend.get(k)?.[p]?.[1] ?? 0) }))
    .filter((s) => s.values.some((v) => v > 0) || providers.has(s.provider));
  const monthStart = dayKey(new Date(now.getFullYear(), now.getMonth(), 1));
  const month = {};
  for (const [day, byProvider] of feed.spend) {
    if (day < monthStart || day > dayKey(now)) continue;
    for (const [p, [cost, tokens]] of Object.entries(byProvider)) {
      month[p] ??= { cost: 0, tokens: 0 };
      month[p].cost += cost;
      month[p].tokens += tokens;
    }
  }
  return { days: keys, series, month };
}

export const formatPercent = (v) => `${Math.round(v).toLocaleString("en-US")}%`;
export const formatUsd = (v) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${v.toFixed(v >= 100 ? 0 : 2)}`);

export function formatTokens(v) {
  if (v >= 1e9) return `${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e3) return `${Math.round(v / 1e3)}K`;
  return String(Math.round(v));
}

/**
 * Which pool belongs to the model in T3's composer picker, from its label
 * ("Claude Opus 5.5, High", "GPT-6.1 Sol, High"): "claude", "codex" or null.
 */
export function providerKind(label) {
  const text = String(label ?? "");
  if (/\b(claude|opus|sonnet|haiku|fable)\b/i.test(text)) return "claude";
  if (/\b(gpt|codex|o[1-9])\b|\bgpt-|\b(sol|terra|astra)\b/i.test(text)) return "codex";
  return null;
}

/** Loads the feed through the background worker; falls back to the cached copy. */
export function createHomeFeed({ area, fetchRemote, endpoint = HOME_FEED_ENDPOINT }) {
  const key = STORAGE_KEYS.homeFeedCache;
  // The text last read from or written to the cache: an unchanged poll is not written again.
  let cachedText = null;
  async function readCache() {
    const value = (await area.get(key))?.[key];
    if (typeof value?.text !== "string") return null;
    cachedText = value.text;
    return parseHomeFeedText(value.text);
  }
  return {
    endpoint,
    readCache,
    async load() {
      let response = null;
      try {
        response = await fetchRemote(endpoint);
      } catch {
        response = null;
      }
      const parsed = response?.ok ? parseHomeFeedText(response.text) : null;
      if (parsed) {
        if (response.text !== cachedText) {
          await area.set({ [key]: { text: response.text } });
          cachedText = response.text;
        }
        return parsed;
      }
      return readCache();
    },
  };
}
