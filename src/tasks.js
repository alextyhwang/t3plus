import { CONFIG_LIMITS } from "./config.js";
import { TASKS_API_ENDPOINT, TASKS_BOARD_ENDPOINT, TASKS_PAGE_ENDPOINT, TASKS_SESSION_ENDPOINT } from "./hosts.js";
import { RemoteFeedError, clean, loadFailureMessage } from "./remoteFeed.js";

const MAX_TEXT = 240;
const VALID_BUCKETS = ["today", "upcoming", "waiting"];
const VALID_CATEGORIES = ["schoolwork", "job", "personal"];
const CLOSED_STATUSES = ["completed", "dismissed"];
/** Tasks closed in the last 14 days, newest first; the server sends at most 50. */
const MAX_RECENT = 50;
const CATEGORY_LABELS = { schoolwork: "Schoolwork", job: "Job work", personal: "Personal" };
const threadLink = (entry) => typeof entry?.thread_id === "string" && /^[A-Za-z0-9:._-]{1,500}$/.test(entry.thread_id) && entry.thread_url === `t3-thread://v1/${entry.thread_id}` ? entry.thread_url : null;

const WORK_KIND = "work";
/** The T3 thread id in "t3-thread://v1/<threadId>", or null. */
export const threadIdOf = (url) => {
  const match = typeof url === "string" ? /^t3-thread:\/\/v1\/([A-Za-z0-9:._-]{1,500})$/.exec(url) : null;
  return match ? match[1] : null;
};

const TASK_ID = "[A-Za-z0-9._~-]{1,200}";
/** Task API routes t3+ calls, relative to TASKS_API_ENDPOINT. The worker sends the task cookie to these only. */
const TASK_ROUTES = Object.freeze({ GET: [/^\/board$/, /^\/session$/], POST: [new RegExp(`^/${TASK_ID}/(?:edit|run)$`)] });

export function isTaskRoute(url, method, api = TASKS_API_ENDPOINT) {
  try {
    const parsed = new URL(url), base = new URL(api);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.origin !== base.origin || !parsed.pathname.startsWith(`${base.pathname}/`)) return false;
    return (TASK_ROUTES[method] ?? []).some(route => route.test(parsed.pathname.slice(base.pathname.length)));
  } catch {
    return false;
  }
}

export class TasksRequestError extends RemoteFeedError {}

function boardLoadMessage(response) {
  if (Number(response?.status) === 401) return "Sign in to see your tasks.";
  return loadFailureMessage(response, {
    service: "task service",
    notFound: "Task board unavailable (HTTP 404). The task portal or its board API route is unavailable.",
    unreachable: "Check the portal and refresh.",
    subject: "your tasks",
    detailMax: 180,
  });
}

/** `YYYY-MM-DD` or an ISO timestamp with a UTC offset; anything else is undated. */
function normalizeDeadline(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [y, m, d] = text.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? text : null;
  }
  return text.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) && Number.isFinite(Date.parse(text)) ? text : null;
}

function normalizeTask(raw, bucket = null) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id.trim() || typeof raw.title !== "string" || !raw.title.trim()) return null;
  const status = ["completed", "dismissed", "waiting", "open"].includes(raw.status) ? raw.status : "open";
  const priority = Number(raw.priority);
  const category = VALID_CATEGORIES.includes(raw.category) ? raw.category : null;
  // One agent action per open task: "Work on this". Older kinds (draft_reply,
  // reserve_room, prepare, smoke_test) can no longer be queued, so they are dropped.
  const actions = Array.isArray(raw.actions) ? raw.actions.filter((action) => action?.kind === WORK_KIND).slice(0, 1).map((action) => ({
    kind: WORK_KIND,
    label: clean(typeof action.label === "string" ? action.label : "", 80) || "Work on this",
    help: clean(typeof action.help === "string" ? action.help : "", 240),
    state: action.state === "queued" || action.state === "running" ? action.state : "idle",
    threadId: threadIdOf(action.thread_url),
  })) : [];
  const activity = Array.isArray(raw.activity) ? raw.activity.slice(0, 5).map((entry) => ({
    threadId: typeof entry?.thread_id === "string" ? entry.thread_id.slice(0, 500) : null,
    threadUrl: threadLink(entry),
    state: typeof entry?.state === "string" ? entry.state.slice(0, 40) : "",
  })) : [];
  // Extract before display truncation: a shortened URL is not a destination.
  const sources = [];
  const metadata = (value, max) => {
    const text = typeof value === "string" ? value.slice(0, 8192) : "";
    const sourceLabel = text.match(/^([^:]{1,40}):\s*https?:\/\//i)?.[1]?.trim();
    const remaining = text.replace(/https?:\/\/[^\s<>"']+/gi, candidate => {
      const href = candidate;
      try {
        const url = new URL(href);
        if (href.length <= 2048 && !url.username && !url.password && sources.length < 4 && !sources.some(source => source.href === url.href)) {
          sources.push({ href: url.href, label: sourceLabel || url.hostname.replace(/^www\./, "") });
        }
      } catch { /* Invalid links stay non-interactive. */ }
      return "";
    });
    return sourceLabel && remaining.trim() === `${sourceLabel}:` ? "" : clean(remaining.replace(/\s*[·:–-]\s*$/, ""), max);
  };
  const deadlineLabel = metadata(raw.deadline_label, 80);
  const waitingReason = metadata(raw.waiting_reason, 120);
  const agentHint = metadata(raw.agent_hint, 120);
  const closedAt = typeof raw.closed_at === "string" && raw.closed_at.length <= 40 && Number.isFinite(Date.parse(raw.closed_at)) ? raw.closed_at : null;
  return {
    id: raw.id.trim().slice(0, 160),
    title: clean(raw.title, MAX_TEXT),
    status,
    deadlineLabel,
    deadline: normalizeDeadline(raw.deadline),
    // The server's planner decides Today; the bucket is the fallback.
    view: VALID_BUCKETS.includes(raw.view) ? raw.view : bucket,
    overdue: raw.overdue === true,
    // Only an explicit false locks a row: MyCourses evidence closes it.
    canComplete: raw.can_complete !== false,
    // MyCourses coursework; a missing field means false.
    homework: raw.homework === true,
    // A job assessment the server plans ASAP; it leads its group.
    asap: raw.asap === true,
    completionNote: raw.can_complete === false ? clean(typeof raw.completion_note === "string" ? raw.completion_note : "", 160) : "",
    closedAt,
    closedByMycourses: raw.closed_by_mycourses === true,
    priority: Number.isFinite(priority) ? Math.max(0, Math.min(9, priority)) : null,
    waitingReason,
    agentHint,
    sources,
    category,
    categoryLabel: CATEGORY_LABELS[category] ?? "Needs category",
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : null,
    actions,
    activity,
  };
}

/** Normalize the board shape used by the personal tasks UI. */
export function parseTasksBoardText(text) {
  if (typeof text !== "string" || !text.trim() || text.length > CONFIG_LIMITS.maxChars) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !VALID_BUCKETS.every((key) => Array.isArray(raw[key]))) return null;
  const buckets = Object.fromEntries(VALID_BUCKETS.map((key) => [key, []]));
  const seen = new Set();
  for (const key of VALID_BUCKETS) {
    if (!Array.isArray(raw[key])) continue;
    for (const entry of raw[key]) {
      const task = normalizeTask(entry, key);
      if (!task || seen.has(task.id) || CLOSED_STATUSES.includes(task.status)) continue;
      seen.add(task.id);
      buckets[key].push(task);
    }
  }
  // Optional: older services send no recent list.
  const recent = [];
  const recentSeen = new Set();
  for (const entry of Array.isArray(raw.recent) ? raw.recent : []) {
    const task = normalizeTask(entry);
    if (!task || !CLOSED_STATUSES.includes(task.status) || seen.has(task.id) || recentSeen.has(task.id)) continue;
    recentSeen.add(task.id);
    recent.push(task);
    if (recent.length >= MAX_RECENT) break;
  }
  return { ...buckets, tasks: VALID_BUCKETS.flatMap((key) => buckets[key]), recent };
}

export function createTasksFeed({ requestRemote, endpoint = TASKS_BOARD_ENDPOINT, page = TASKS_PAGE_ENDPOINT, signIn } = {}) {
  let csrf = null;
  const decode = (response, fallback = "Task request failed.") => {
    if (!response?.ok) {
      const status = Number(response?.status) || 0;
      let message = fallback;
      try { const parsed = JSON.parse(response?.text || ""); if (typeof parsed.error === "string") message = parsed.error; } catch { /* preserve generic error */ }
      throw new TasksRequestError(status === 401 ? "Sign in to see your tasks." : message, status);
    }
    try { return JSON.parse(response.text || "{}"); } catch { throw new TasksRequestError("The task service returned invalid JSON.", response.status); }
  };
  const request = async (url, method = "GET", body) => {
    let response;
    try {
      if (method !== "GET" && !csrf) {
        const session = decode(await requestRemote({ url: TASKS_SESSION_ENDPOINT, method: "GET" }), "Could not read task session.");
        csrf = session.authenticated && typeof session.csrf === "string" ? session.csrf : null;
        if (!csrf) throw new TasksRequestError("Sign in to change tasks.", 401);
      }
      response = await requestRemote({ url, method, ...(body === undefined ? {} : { body }), ...(method === "GET" ? {} : { csrf }) });
    } catch (error) {
      if (error instanceof TasksRequestError) throw error;
      throw new TasksRequestError("Connection lost. Refresh to reconcile before retrying.");
    }
    if ([401, 403].includes(response?.status)) csrf = null;
    if (response?.status === 0) throw new TasksRequestError("Connection lost. Refresh to reconcile before retrying.");
    return decode(response);
  };
  const idPath = (id, suffix = "") => `${TASKS_API_ENDPOINT}/${encodeURIComponent(id)}${suffix}`;
  return {
    page,
    signIn: typeof signIn === "function" ? async () => { csrf = null; return signIn(); } : undefined,
    async load() {
      let response;
      try {
        response = await requestRemote({ url: endpoint, method: "GET" });
      } catch (error) {
        throw new TasksRequestError(error instanceof Error ? error.message : "Could not reach the task service.");
      }
      if (!response?.ok) {
        const status = Number(response?.status) || 0;
        if (status === 401) csrf = null;
        throw new TasksRequestError(boardLoadMessage(response), status);
      }
      const board = parseTasksBoardText(response.text);
      if (!board) throw new TasksRequestError("The task board returned an invalid response.");
      return board;
    },
    async completeTask(task) {
      const value = await request(idPath(task.id, "/edit"), "POST", { revision: task.revision, action: "complete" });
      return normalizeTask(value.task ?? value);
    },
    /** "Not doing it": closes the task without counting it as done. */
    async dismissTask(task) {
      const value = await request(idPath(task.id, "/edit"), "POST", { revision: task.revision, action: "dismiss" });
      return normalizeTask(value.task ?? value);
    },
    /** Pushes the task to tomorrow; the server moves its date and plan. */
    async moveToTomorrow(task) {
      const value = await request(idPath(task.id, "/edit"), "POST", { revision: task.revision, action: "tomorrow" });
      return normalizeTask(value.task ?? value);
    },
    /** Reopens a completed or dismissed task (Undo and the Done view). */
    async reopenTask(task) {
      const value = await request(idPath(task.id, "/edit"), "POST", { revision: task.revision, changes: { state: "open" } });
      return normalizeTask(value.task ?? value);
    },
    /** Starts (or returns) the task's one agent thread: { state, threadId }. */
    async runTask(task, kind = WORK_KIND) {
      const value = await request(idPath(task.id, "/run"), "POST", { revision: task.revision, kind });
      const state = value?.state === "queued" || value?.state === "running" ? value.state : "queued";
      return { state, threadId: threadIdOf(value?.thread_url) };
    },
    async updateCategory(task, category) {
      if (!VALID_CATEGORIES.includes(category)) throw new TasksRequestError("Choose a valid task category.", 400);
      const value = await request(idPath(task.id, "/edit"), "POST", { revision: task.revision, changes: { category } });
      return normalizeTask(value.task ?? value);
    },
  };
}

export { CATEGORY_LABELS, VALID_CATEGORIES, normalizeDeadline };

