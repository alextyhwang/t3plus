// Synthetic widget fixture, not a real T3 capture or authenticated service test.
// node harness/assistantWidgets.mjs; python harness/assistantWidgets.py
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";

await mkdir("harness/out/assistant-widgets", { recursive: true });
const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
import { createTasksView } from './src/taskWidgets.js';
import { createCalendarCard } from './src/calendarWidgets.js';
import { normalizeAgenda } from './src/calendar.js';
import { parseTasksBoardText } from './src/tasks.js';
const host = document.querySelector('[data-t3plus-tasks-host]');
let state, pending = [], calendarState = 'ready', generation = 0;
window.calls = [];
// Saturday 2026-11-14, 11:00 AM in New York. Dates are relative to it.
const now = Date.parse('2026-11-14T16:00:00Z');
const day = n => { const d = new Date(now); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const labels = { '-2': 'Overdue · Thu, Nov 12', '0': 'Today', '1': 'Tomorrow', '2': 'Mon, Nov 16', '4': 'Wed, Nov 18', '6': 'Fri, Nov 20', '10': 'Tue, Nov 24' };
const plan = [-2, -2, 0, 0, 1, null, 2, 4, 6, null, 10, 1, 0, null, 2, 6, null, 4];
const titles = ['Prepare the workshop notes and share the reference material with the group', 'Review the draft proposal', 'Plan next week', 'Follow up on the application'];
const rows = plan.map((offset, i) => ({ id: 'task-' + i, revision: 1, status: i === 4 ? 'waiting' : 'open',
  title: i === 3 ? 'Problem set 7: graph algorithms' : i === 7 ? 'Quiz 5 (MyCourses)' : titles[i % 4],
  category: i < 8 ? 'schoolwork' : i < 12 ? 'job' : i < 16 ? 'personal' : null,
  // The problem set is due at a time today; the rest are date-only.
  deadline: i === 3 ? new Date(now + 5 * 3600_000 + 20 * 60_000).toISOString() : offset === null ? null : day(offset), overdue: offset !== null && offset < 0,
  deadline_label: offset === null ? '' : labels[String(offset)],
  view: offset !== null && offset <= 0 ? 'today' : i === 9 ? 'today' : 'upcoming',
  can_complete: !(i === 3 || i === 7), homework: i === 3 || i === 7, completion_note: i === 3 || i === 7 ? 'MyCourses checks this off when your submission lands.' : null,
  agent_hint: i === 3 || i === 7 ? 'MyCourses: https://mycourses.example/d2l/le/content/' + i : i % 3 === 0 ? 'Course portal: https://courses.example/lessons/' + 'reference-material/'.repeat(12) + '?view=full' : '',
  waiting_reason: i === 4 ? 'Waiting for feedback from the project team before proceeding with the next revision' : '',
  // Every non-MyCourses task has Work on this: one starting, two with threads (asking, working).
  actions: [{ kind: 'work', label: 'Work on this', help: 'An agent works on this in its own thread. It asks you before it sends, pays, submits or cancels anything, and you close the task.',
    state: i === 2 ? 'queued' : i === 1 || i === 5 ? 'running' : 'idle', thread_url: i === 1 || i === 5 ? 't3-thread://v1/thread-' + i : null }], activity: [] }));
const threads = { 'thread-1': 'question', 'thread-5': 'working' };
const closedAt = h => new Date(now - h * 3600_000).toISOString();
const recentRows = [
  { id: 'done-1', title: 'Submit lab report 4', status: 'completed', category: 'schoolwork', revision: 3, closed_at: closedAt(1), closed_by_mycourses: true },
  { id: 'done-2', title: 'Email the recruiter back', status: 'completed', category: 'job', revision: 2, closed_at: closedAt(5) },
  { id: 'gone-1', title: 'Online assessment from a company I am not pursuing', status: 'dismissed', category: 'job', revision: 2, closed_at: closedAt(20) },
  { id: 'done-3', title: 'Renew the library books', status: 'completed', category: 'personal', revision: 4, closed_at: closedAt(50) },
  { id: 'gone-2', title: 'Optional reading: chapter 9', status: 'dismissed', category: 'schoolwork', revision: 2, closed_at: closedAt(80) },
];
const board = parseTasksBoardText(JSON.stringify({ today: rows, upcoming: [], waiting: [], recent: recentRows }));
let tasks = board.tasks, recent = board.recent;
window.auto = false;
// Stands in for the panel: a write resolves when finish() is called (or at
// once in auto mode); success moves the row between open and recent.
function action(kind, id, value) {
  window.calls.push({kind, id, value});
  return new Promise((resolve) => {
    const settle = (ok) => {
      if (ok && kind === 'complete' || ok && kind === 'dismiss') {
        const task = tasks.find(t => t.id === id);
        tasks = tasks.filter(t => t.id !== id);
        recent = [{ ...task, status: kind === 'complete' ? 'completed' : 'dismissed', closedAt: new Date(now).toISOString() }, ...recent];
      } else if (ok && kind === 'tomorrow') {
        tasks = tasks.map(t => t.id === id ? { ...t, deadline: day(1), deadlineLabel: 'Tomorrow', overdue: false, view: 'upcoming', revision: t.revision + 1 } : t);
      } else if (ok && kind === 'run') {
        tasks = tasks.map(t => t.id === id ? { ...t, actions: [{ ...t.actions[0], state: 'queued' }] } : t);
      } else if (ok && kind === 'reopen') {
        const task = recent.find(t => t.id === id);
        recent = recent.filter(t => t.id !== id);
        tasks = [...tasks, { ...task, status: 'open' }];
      }
      if (!ok) state = { ...state, state: 'error', error: kind === 'complete' && id === 'task-3' ? 'MyCourses closes this task when it sees your submission.' : 'Could not save that change. Refresh before retrying.' };
      else state = { ...state, state: 'ready', error: '' };
      if (['complete', 'dismiss', 'reopen', 'tomorrow', 'run'].includes(kind)) state = { ...state, tasks, recent };
      resolve(ok);
      view.update(state);
    };
    if (window.auto) setTimeout(() => settle(true), 250); else pending.push(settle);
  });
}
const view = createTasksView(document, { wallNow: () => now, onComplete: id => action('complete', id), onDismiss: id => action('dismiss', id), onTomorrow: id => action('tomorrow', id), onReopen: id => action('reopen', id), onCategory: (id, value) => action('category', id, value), onRun: id => action('run', id), onOpenThread: id => window.calls.push({kind:'open-thread', id}), onRefresh: () => window.setTasks('ready'), onSignIn: () => window.calls.push({kind:'signin'}) });
host.append(view.element);
window.finish = (success = true) => { const settle = pending.shift(); settle?.(success); };
window.setTasks = (mode = 'ready') => {
 if (mode === 'ready' || mode === 'stale') { tasks = board.tasks; recent = board.recent; }
 state = {state: mode === 'loading' ? 'loading' : ['error','signin','stale'].includes(mode) ? 'error' : 'ready', tasks: ['empty','loading','error','signin'].includes(mode) ? [] : tasks, recent: ['loading','error','signin'].includes(mode) ? [] : recent, page:'https://tasks.example/', needsSignIn: mode === 'signin', threads, error: mode === 'signin' ? 'Sign in to see your tasks.' : mode === 'error' ? 'Task service returned HTTP 503. Try again later.' : mode === 'stale' ? 'Could not refresh. Showing the previous task list.' : ''};
 view.update(state);
};
const raw = { timeZone:'America/New_York', updatedAt: new Date(now).toISOString(), items: [
 {id:'one',backgroundColor:'#4285f4',summary:'Design workshop',start:{dateTime:'2026-11-16T11:00:00-05:00'},end:{dateTime:'2026-11-16T12:00:00-05:00'}},
 {id:'two',backgroundColor:'#33b679',summary:'Principles of data management — discussion and review',start:{dateTime:'2026-11-16T12:30:00-05:00'},end:{dateTime:'2026-11-16T13:50:00-05:00'}},
 {id:'three',backgroundColor:'#8e24aa',summary:'Planning day',start:{date:'2026-11-17'},end:{date:'2026-11-18'}},
]};
let info;
const context = () => ({host, key:'fixture-' + generation, before:view.element, valid:()=>true});
// The TTL clock jumps a day per mode switch so the cached agenda re-reads;
// the wall clock stays fixed.
info = createCalendarCard(document, {now:()=>generation * 86_400_000, wallNow:()=>now, schedule:()=>info.sync(context()), feed: {signIn:()=>window.calls.push({kind:'calendar-signin'}), load:async()=>{
 if (calendarState === 'loading') return new Promise(()=>{});
 if (calendarState === 'error' || calendarState === 'signin') throw Object.assign(new Error(calendarState === 'signin' ? 'Sign in to see your calendar.' : 'Calendar source needs setup.'), {status: calendarState === 'signin' ? 401 : 503});
 return normalizeAgenda({...raw, stale:calendarState === 'stale', items:calendarState === 'empty' ? [] : raw.items}, now);
}}});
window.setCalendar = mode => {calendarState = mode; generation++; info.sync(context());};
window.setTasks(); window.setCalendar('ready');
` }, bundle: true, write: false, format: "iife" });
const css = await readFile("src/styles/content.css", "utf8");
await writeFile("harness/out/assistant-widgets/index.html", `<!doctype html><html><meta charset="utf-8"><title>Assistant widgets — synthetic fixture</title><style>
:root{font-family:system-ui,sans-serif;font-size:16px;--background:#101010;--foreground:#e5e5e5;--muted-foreground:#a3a3a3;--border:#333;--accent:#262626;--ring:#a3a3a3;--destructive:#f87171;--secondary:#262626;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--background);color:var(--foreground);padding:20px}body>p{font-size:11px;color:var(--muted-foreground);margin:0 0 12px}button,input,select{font:inherit}a{color:inherit}
${css}
#fixture{width:320px;height:680px;max-height:calc(100dvh - 64px);border:1px solid var(--border);border-radius:16px;overflow:auto;background:var(--background)}
</style><body><p>Synthetic fixture · real widget code · no personal data</p><div id="fixture"><div data-t3plus-tasks-host></div></div><script>${bundle.outputFiles[0].text}</script></body></html>`);
console.log("Synthetic fixture: harness/out/assistant-widgets/index.html");
