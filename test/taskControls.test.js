import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTasksFeed, parseTasksBoardText, TasksRequestError } from '../src/tasks.js';
import { WORK_CLAIM_MS, createTasksPanel, createTasksView, groupByDay, relativeDue } from '../src/taskWidgets.js';
import { fetchTaskRequest } from '../src/background.js';
import { TASKS_API_ENDPOINT } from '../src/hosts.js';
import { createApp, createDom, settle } from './helpers.js';

const wireTask = (i, extra = {}) => ({ id: `fixture-${i}`, title: `Synthetic task ${i}`, status: 'open', category: i < 21 ? 'schoolwork' : null, revision: 1, actions: [], activity: [], ...extra });
const wireBoard = (rows) => ({ today: rows.slice(0, 10), upcoming: rows.slice(10), waiting: [], open: rows, categories: [{ id: 'schoolwork', label: 'Schoolwork', count: 21 }, { id: null, label: 'Needs category', count: 41 }] });
const rows = (tasks) => parseTasksBoardText(JSON.stringify(wireBoard(tasks))).tasks;
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };

test('metadata preserves complete source destinations before truncation and rejects credentialed URLs', () => {
  const url = `https://courses.example/content/${'reference/'.repeat(30)}?view=full`;
  const [task] = rows([wireTask(0, { agent_hint: `Course portal: ${url}`, deadline_label: 'Overdue · Yesterday' })]);
  assert.deepEqual(task.sources, [{ href: url, label: 'Course portal' }]);
  assert.equal(task.agentHint, '');
  assert.equal(task.deadlineLabel, 'Overdue · Yesterday');
  for (const candidate of ['https://user:password@example.com/private', `https://example.com/${'x'.repeat(2100)}`, 'javascript:alert(1)']) {
    assert.deepEqual(rows([wireTask(0, { agent_hint: candidate })])[0].sources, []);
  }
});

test('row options reveal category only on request, preserve focus across refresh and close with Escape', () => {
  const dom = createDom('/draft/test', '');
  const doc = dom.window.document;
  const view = createTasksView(doc, { onCategory() {}, onComplete() {} });
  doc.body.append(view.element);
  const state = { state: 'ready', canWrite: true, tasks: rows([wireTask(0), wireTask(1)]) };
  try {
    view.update(state);
    assert.equal(view.element.querySelector('[data-task-category]'), null);
    const options = view.element.querySelector('[data-task-options]');
    options.focus(); options.click();
    assert.equal(doc.activeElement, view.element.querySelector('[data-task-category]'));
    view.update({ ...state, error: 'Retained rows during refresh' });
    assert.equal(doc.activeElement, view.element.querySelector('[data-task-category]'));
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(view.element.querySelector('[data-task-category]'), null);
    assert.equal(doc.activeElement, view.element.querySelector('[data-task-options]'));
    const check = view.element.querySelector('[data-task-complete]');
    assert.equal(check.getAttribute('role'), 'checkbox');
    assert.equal(check.getAttribute('aria-checked'), 'false');
    check.focus();
    view.update({ ...state, tasks: state.tasks.slice(1) });
    assert.equal(doc.activeElement, view.element.querySelector('[data-task-complete]'));
    assert.equal(doc.activeElement.dataset.taskId, 'fixture-1');
  } finally { view.destroy(); dom.window.close(); }
});

test('source links have short text, full destination and no duplicated overdue label', () => {
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document);
  try {
    const url = 'https://courses.example/a/long/source?section=notes';
    view.update({ state: 'ready', tasks: rows([wireTask(0, { overdue: true, deadline_label: 'Overdue · Yesterday', agent_hint: `Portal: ${url}` })]) });
    const source = view.element.querySelector('.t3plus-task-source');
    assert.equal(source.href, url); assert.equal(source.title, url); assert.equal(source.textContent, 'Portal');
    assert.equal(view.element.querySelector('.t3plus-task-meta').textContent, 'Overdue · Yesterday');
    assert.equal(view.element.querySelector('.t3plus-task-status'), null);
  } finally { view.destroy(); dom.window.close(); }
});

test('new board contract renders all 62 synthetic open rows in their categories without duplicating open', () => {
  const tasks = rows(Array.from({ length: 62 }, (_, i) => wireTask(i)));
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document);
  try {
    view.update({ state: 'ready', tasks });
    assert.equal(view.element.querySelectorAll('.t3plus-task').length, 62);
    assert.equal(tasks.filter(t => t.category === 'schoolwork').length, 21);
    assert.equal(tasks.filter(t => t.category === null).length, 41);
    assert.deepEqual([...view.element.querySelectorAll('.t3plus-task-category')].map(e => [e.querySelector('.t3plus-task-category-name').textContent, e.querySelector('.t3plus-task-category-count').textContent]), [['Schoolwork', '21'], ['Needs category', '41']]);
  } finally { view.destroy(); dom.window.close(); }
});

test('worker sends credentials, JSON and CSRF only to allowlisted task routes', async () => {
  const api = TASKS_API_ENDPOINT;
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    assert.equal(url, `${api}/fixture/edit`);
    assert.equal(init.credentials, 'include');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-CSRF-Token'], 'synthetic-csrf');
    assert.deepEqual(JSON.parse(init.body), { revision: 1, action: 'complete', csrf: 'synthetic-csrf' });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  assert.equal((await fetchTaskRequest({ url: `${api}/fixture/edit`, method: 'POST', body: { revision: 1, action: 'complete' }, csrf: 'synthetic-csrf' }, fetchImpl)).ok, true);
  for (const url of ['https://elsewhere.example/api/tasks/fixture/edit', `${api}/login/finish`, `${api}/fixture/edit?x=1`, `${api}/../settings`]) {
    assert.equal((await fetchTaskRequest({ url, method: 'POST', body: {}, csrf: 'synthetic-csrf' }, fetchImpl)).ok, false);
  }
  assert.equal(calls, 1);
});

test('board failures explain portal outages and preserve the HTTP status', async () => {
  for (const [status, error, expected] of [
    [404, "Not Found", /HTTP 404.*portal.*board API route/i],
    [503, "Gateway unavailable", /HTTP 503.*Try again later.*Gateway unavailable/i],
    [0, "Failed to fetch", /Could not reach the task service.*Failed to fetch/i],
  ]) {
    const feed = createTasksFeed({ requestRemote: async () => ({ ok: false, status, error }) });
    await assert.rejects(feed.load(), thrown => thrown instanceof TasksRequestError && thrown.status === status && expected.test(thrown.message));
  }
});

const WORK = { kind: 'work', label: 'Work on this', help: 'An agent works on this in its own thread.', state: 'idle', thread_url: null };

test('only the Work on this action is kept, with its thread id', () => {
  const [old, idle, claimed, forged] = rows([
    wireTask(0, { actions: [{ kind: 'smoke_test', label: 'Run test', state: 'idle' }, { kind: 'draft_reply', label: 'Draft reply', state: 'queued' }] }),
    wireTask(1, { actions: [WORK] }),
    wireTask(2, { actions: [{ ...WORK, state: 'running', thread_url: 't3-thread://v1/thread-abc' }] }),
    wireTask(3, { actions: [{ ...WORK, state: 'running', thread_url: 'https://evil.example/thread' }] }),
  ]);
  assert.deepEqual(old.actions, []);
  assert.deepEqual(idle.actions, [{ kind: 'work', label: 'Work on this', help: 'An agent works on this in its own thread.', state: 'idle', threadId: null }]);
  assert.equal(claimed.actions[0].threadId, 'thread-abc');
  assert.equal(forged.actions[0].threadId, null);
});

test('Work on this reads Starting while queued, then Open thread with the agent T3 status', () => {
  const dom = createDom('/draft/test', '');
  const opened = [];
  const view = createTasksView(dom.window.document, { onRun() {}, onOpenThread: id => opened.push(id) });
  try {
    view.update({ state: 'ready', tasks: rows([wireTask(0, { actions: [WORK] }), wireTask(1, { actions: [{ ...WORK, state: 'queued' }] })]) });
    const starting = view.element.querySelector('.t3plus-task-work');
    assert.equal(starting.closest('[data-task-row]').dataset.taskRow, 'fixture-1', 'an idle Work on this stays in the menu');
    view.element.querySelector('[data-task-options]').click();
    const work = view.element.querySelector('.t3plus-task-editor [data-task-run]');
    assert.equal(work.textContent, 'Work on this');
    assert.equal(work.title, 'An agent works on this in its own thread.');
    assert.equal(starting.textContent, 'Starting');
    assert.equal(starting.disabled, true);
    const claimed = rows([wireTask(0, { actions: [{ ...WORK, state: 'running', thread_url: 't3-thread://v1/thread-abc' }] })]);
    view.update({ state: 'ready', tasks: claimed });
    const open = view.element.querySelector('[data-task-open-thread]');
    assert.equal(open.textContent, 'Open thread');
    assert.equal(view.element.querySelector('[data-task-run]'), null);
    open.click();
    assert.deepEqual(opened, ['thread-abc']);
    view.update({ state: 'ready', tasks: claimed, threads: { 'thread-abc': 'question' } });
    const asking = view.element.querySelector('[data-task-open-thread]');
    assert.equal(asking.dataset.status, 'attention');
    assert.equal(asking.querySelector('.t3plus-task-work-status').textContent, 'Needs you');
    view.update({ state: 'ready', tasks: claimed, threads: { 'thread-abc': 'working' } });
    assert.equal(view.element.querySelector('.t3plus-task-work-status').textContent, 'Working');
  } finally { view.destroy(); dom.window.close(); }
});

test('Run posts the work kind and reads the thread back', async () => {
  const bodies = [];
  const replies = [{ ok: true, dispatch_id: 'd1', state: 'queued', triggered: true, thread_id: null, thread_url: null }, { ok: true, state: 'running', thread_id: 'thread-abc', thread_url: 't3-thread://v1/thread-abc' }];
  const feed = createTasksFeed({ requestRemote: async request => {
    if (request.method === 'GET') return { ok: true, status: 200, text: JSON.stringify({ authenticated: true, csrf: 'synthetic' }) };
    bodies.push(request.body);
    return { ok: true, status: 200, text: JSON.stringify(replies.shift()) };
  } });
  assert.deepEqual(await feed.runTask({ id: 'fixture-0', revision: 1 }), { state: 'queued', threadId: null });
  assert.deepEqual(await feed.runTask({ id: 'fixture-0', revision: 1 }, 'work'), { state: 'running', threadId: 'thread-abc' });
  assert.deepEqual(bodies, [{ revision: 1, kind: 'work' }, { revision: 1, kind: 'work' }]);
});

test('the panel shows Starting, re-reads once the worker has had time, and opens an existing thread', async () => {
  const dom = createDom('/draft/test', '<div id="host"></div>');
  const doc = dom.window.document;
  const timers = [], opened = [];
  let loads = 0, reply = { state: 'queued', threadId: null };
  const boards = [[wireTask(0, { actions: [WORK] })], [wireTask(0, { revision: 2, actions: [{ ...WORK, state: 'running', thread_url: 't3-thread://v1/thread-abc' }] })]];
  const feed = { page: '', load: async () => board(boards[Math.min(loads++, 1)]), runTask: async () => reply };
  let clock = 0;
  const panel = createTasksPanel(doc, { feed, schedule() {}, now: () => clock, openThread: id => opened.push(id), threadStatus: id => (id === 'thread-abc' ? 'approval' : null), later: (fn, ms) => timers.push({ fn, ms }) });
  const sync = () => panel.sync({ key: 'k', host: doc.getElementById('host'), valid: () => true });
  try {
    sync(); await settle(); sync();
    doc.querySelector('[data-task-options]').click();
    doc.querySelector('[data-task-run]').click();
    await settle(); sync();
    assert.equal(doc.querySelector('.t3plus-task-editor'), null, 'the menu closes once the agent is starting');
    assert.equal(doc.querySelector('.t3plus-task-work').textContent, 'Starting');
    assert.deepEqual(timers.map(t => t.ms), [WORK_CLAIM_MS]);
    assert.equal(loads, 1);
    clock += 1000; timers.shift().fn(); sync(); await settle(); sync();
    assert.equal(loads, 2, 'one re-read after the claim delay');
    const open = doc.querySelector('[data-task-open-thread]');
    assert.equal(open.querySelector('.t3plus-task-work-status').textContent, 'Needs approval');
    open.click();
    assert.deepEqual(opened, ['thread-abc']);
  } finally { panel.sync(null); dom.window.close(); }
});



test('category headers preserve valid list semantics', () => {
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document);
  try {
    view.update({ state: 'ready', tasks: rows([wireTask(0), wireTask(25)]) });
    assert.ok([...view.element.querySelector('.t3plus-tasks-list').children].every(e => e.tagName === 'LI'));
  } finally { view.destroy(); dom.window.close(); }
});

test('session expiry during a write offers passkey sign-in inside the widget', async () => {
  const dom = createDom('/draft/draft1', '<aside data-workspace-area="details" data-workspace-focus-key="details:env1:draft-thread"><div data-thread-details-card="true"><div data-slot="scroll-area-viewport"><div data-measured="true"><section aria-label="Workspace"></section></div></div></div></aside><button data-draft-project-trigger>Project</button>');
  dom.window.localStorage.setItem('t3code:composer-drafts:v1', JSON.stringify({ state: { draftThreadsByThreadKey: { draft1: { projectId: 'assistant-project', environmentId: 'env1', threadId: 'draft-thread' } } }, version: 1 }));
  const membership = { environmentId: 'env1', entries: new Map([['assistant', { projectId: 'assistant-project' }]]), threads: new Map() };
  const feed = { page: 'https://tasks.example/tasks', load: async () => ({ tasks: rows([wireTask(0)]) }), updateCategory() {}, completeTask: async () => { throw new TasksRequestError('Sign in to see your tasks.', 401); }, signIn() {} };
  const { app } = createApp(dom, undefined, { assistantGroup: { botThreadId: 'assistant', projectId: 'assistant-project' }, tasksFeed: feed, botFeed: { readCache: async () => membership, load: async () => membership } });
  try {
    await app.start(); await settle(); app.watcher.flush();
    dom.window.document.querySelector('[data-task-complete]').click();
    await settle(); app.watcher.flush();
    assert.ok(dom.window.document.querySelector('.t3plus-tasks-signin'), '401 from completeTask should expose the passkey action');
  } finally { app.stop(); dom.window.close(); }
});


test('a task row prevents overlapping edits while a different row stays usable', async () => {
  const dom = createDom('/draft/test', '');
  const pending = deferred();
  let calls = 0;
  const view = createTasksView(dom.window.document, { onRun: () => { calls++; return pending.promise; }, onComplete: () => { calls++; } });
  try {
    view.update({ state: 'ready', canWrite: true, tasks: rows([wireTask(0, { actions: [WORK] }), wireTask(1)]) });
    view.element.querySelector('[data-task-options]').click();
    view.element.querySelector('[data-task-run]').click();
    assert.equal(view.element.querySelector('[data-task-complete]').disabled, true);
    assert.equal(view.element.querySelectorAll('[data-task-complete]')[1].disabled, false);
    view.element.querySelector('[data-task-complete]').click();
    view.element.querySelector('[data-task-run]').click();
    assert.equal(calls, 1);
    pending.resolve(); await settle();
    assert.equal(view.element.querySelector('[data-task-complete]').disabled, false);
    assert.equal(view.element.querySelector('.t3plus-task-editor'), null, 'the menu closes after a successful run');
  } finally { pending.resolve(); view.destroy(); dom.window.close(); }
});

test('CSRF rejection refreshes the session on the next explicit write without replaying the failed write', async () => {
  let sessions = 0, writes = 0;
  const feed = createTasksFeed({ requestRemote: async request => {
    if (request.method === 'GET') return { ok: true, status: 200, text: JSON.stringify({ authenticated: true, csrf: `synthetic-${++sessions}` }) };
    writes++;
    if (writes === 1) return { ok: false, status: 403, text: JSON.stringify({ error: 'CSRF rejected' }) };
    assert.equal(request.csrf, 'synthetic-2');
    return { ok: true, status: 200, text: JSON.stringify({ task: wireTask(0) }) };
  } });
  await assert.rejects(feed.completeTask({ id: 'fixture-0', revision: 1 }), error => error.status === 403);
  assert.equal(writes, 1);
  await feed.completeTask({ id: 'fixture-0', revision: 1 });
  assert.equal(sessions, 2); assert.equal(writes, 2);
});

async function appFixture(overrides = {}) {
  const dom = createDom('/draft/draft1', '<aside data-workspace-area="details" data-workspace-focus-key="details:env1:draft-thread"><div data-thread-details-card="true"><div data-slot="scroll-area-viewport"><div data-measured="true"><section aria-label="Workspace"></section></div></div></div></aside><button data-draft-project-trigger>Project</button>');
  const setDraft = (projectId = 'assistant-project') => dom.window.localStorage.setItem('t3code:composer-drafts:v1', JSON.stringify({ state: { draftThreadsByThreadKey: { draft1: { projectId, environmentId: 'env1', threadId: 'draft-thread' } } }, version: 1 }));
  setDraft();
  const membership = { environmentId: 'env1', entries: new Map([['assistant', { projectId: 'assistant-project' }]]), threads: new Map() };
  const feed = { page: 'https://tasks.example/tasks', load: async () => ({ tasks: rows([wireTask(0)]) }), updateCategory() {}, completeTask() {}, ...overrides };
  const { app } = createApp(dom, undefined, { assistantGroup: { botThreadId: 'assistant', projectId: 'assistant-project' }, tasksFeed: feed, botFeed: { readCache: async () => membership, load: async () => membership } });
  await app.start(); await settle(); app.watcher.flush();
  return { dom, app, doc: dom.window.document, setDraft };
}

test('409 reloads the canonical board and never repeats the stale mutation', async () => {
  let loads = 0, writes = 0;
  const fixture = await appFixture({
    load: async () => ({ tasks: rows([wireTask(0, { revision: ++loads })]) }),
    completeTask: async task => { writes++; assert.equal(task.revision, 1); throw new TasksRequestError('Task changed; reload it', 409); },
  });
  try {
    fixture.doc.querySelector('[data-task-complete]').click(); await settle();
    fixture.app.watcher.flush(); await settle(); fixture.app.watcher.flush();
    assert.equal(loads, 2); assert.equal(writes, 1);
    assert.match(fixture.doc.querySelector('.t3plus-tasks').textContent, /review it before retrying/);
    assert.ok(fixture.doc.querySelector('[data-task-complete]'));
  } finally { fixture.app.stop(); fixture.dom.window.close(); }
});

test('late write failure cannot leak into a reopened draft', async () => {
  const pending = deferred();
  const fixture = await appFixture({ completeTask: () => pending.promise });
  try {
    fixture.doc.querySelector('[data-task-complete]').click();
    fixture.doc.querySelector('[data-thread-details-card]').hidden = true;
    fixture.app.watcher.flush();
    fixture.doc.querySelector('[data-thread-details-card]').hidden = false;
    fixture.app.watcher.flush(); await settle(); fixture.app.watcher.flush();
    pending.reject(new TasksRequestError('Old session expired', 401));
    await settle(); fixture.app.watcher.flush();
    assert.doesNotMatch(fixture.doc.querySelector('.t3plus-tasks').textContent, /Old session expired/);
    assert.equal(fixture.doc.querySelector('form'), null);
    assert.equal(fixture.doc.querySelector('.t3plus-tasks-signin'), null);
  } finally { fixture.app.stop(); fixture.dom.window.close(); }
});


test('task widget only displays existing tasks, with no creation controls in any state', () => {
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document);
  try {
    for (const state of ['ready', 'loading', 'error']) {
      view.update({ state, canWrite: true, tasks: rows([wireTask(0)]), error: state === 'error' ? 'Unavailable' : '' });
      assert.equal(view.element.querySelector('form, input, [type=submit]'), null);
      assert.equal(view.element.querySelectorAll('.t3plus-task').length, 1);
    }
  } finally { view.destroy(); dom.window.close(); }
});

// --- Dismiss, MyCourses lock, date ranges, Done view and Undo ---------------

const NOW = new Date(2026, 10, 14, 11, 0).getTime(); // Saturday, local time
const ymd = (offset) => { const d = new Date(NOW); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const closedWire = (id, status, extra = {}) => ({ id, title: `Closed ${id}`, status, category: 'job', revision: 2, closed_at: new Date(NOW - 3600_000).toISOString(), ...extra });
const board = (open, recent = []) => parseTasksBoardText(JSON.stringify({ today: open, upcoming: [], waiting: [], recent }));
const liveTitles = (root) => [...root.querySelectorAll('.t3plus-task:not([data-exit]) .t3plus-task-title')].map(e => e.textContent);
const localOffset = () => { const m = -new Date(NOW).getTimezoneOffset(); return `${m < 0 ? '-' : '+'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`; };

test('board parsing keeps the completion lock, deadlines, planner view and the recent list', () => {
  const parsed = board([
    wireTask(0, { can_complete: false, completion_note: 'MyCourses closes this when it sees a submission.', deadline: '2026-11-20', view: 'today' }),
    wireTask(1, { deadline: '2026-11-20T17:00:00-05:00' }),
    wireTask(2, { deadline: '2026-02-30' }),
    wireTask(3, { deadline: 'tomorrow', can_complete: 'no' }),
  ], [closedWire('a', 'completed', { closed_by_mycourses: true }), closedWire('b', 'dismissed'), closedWire('a', 'completed'), closedWire('c', 'open'), { ...wireTask(0), status: 'completed' }]);
  const [locked, timed, badDate, loose] = parsed.tasks;
  assert.equal(locked.canComplete, false);
  assert.equal(locked.completionNote, 'MyCourses closes this when it sees a submission.');
  assert.equal(locked.deadline, '2026-11-20');
  assert.equal(locked.view, 'today');
  assert.equal(timed.deadline, '2026-11-20T17:00:00-05:00');
  assert.equal(timed.view, 'today', 'the bucket is the fallback view');
  assert.equal(badDate.deadline, null);
  assert.equal(loose.deadline, null);
  assert.equal(loose.canComplete, true, 'only an explicit false locks a row');
  assert.equal(loose.completionNote, '');
  // Closed rows only, no duplicates, nothing that is also open.
  assert.deepEqual(parsed.recent.map(t => [t.id, t.status, t.closedByMycourses]), [['a', 'completed', true], ['b', 'dismissed', false]]);
  assert.deepEqual(board([wireTask(0)]).recent, []);
  assert.equal(board([], Array.from({ length: 80 }, (_, i) => closedWire(`r${i}`, 'completed'))).recent.length, 50);
});

test('dismiss and reopen send the documented edit bodies; a refused completion keeps its reason', async () => {
  const bodies = [];
  const feed = createTasksFeed({ requestRemote: async request => {
    if (request.method === 'GET') return { ok: true, status: 200, text: JSON.stringify({ authenticated: true, csrf: 'synthetic' }) };
    bodies.push([request.url.slice(TASKS_API_ENDPOINT.length), request.body, request.csrf]);
    if (request.body.action === 'complete') return { ok: false, status: 403, text: JSON.stringify({ error: 'MyCourses closes this task.' }) };
    return { ok: true, status: 200, text: JSON.stringify({ task: { ...wireTask(0), revision: 3, status: request.body.action === 'dismiss' ? 'dismissed' : 'open' } }) };
  } });
  assert.equal((await feed.dismissTask({ id: 'fixture-0', revision: 1 })).revision, 3);
  assert.equal((await feed.reopenTask({ id: 'fixture-0', revision: 3 })).status, 'open');
  await assert.rejects(feed.completeTask({ id: 'fixture-0', revision: 1 }), error => error.status === 403 && error.message === 'MyCourses closes this task.');
  assert.deepEqual(bodies, [
    ['/fixture-0/edit', { revision: 1, action: 'dismiss' }, 'synthetic'],
    ['/fixture-0/edit', { revision: 3, changes: { state: 'open' } }, 'synthetic'],
    ['/fixture-0/edit', { revision: 1, action: 'complete' }, 'synthetic'],
  ]);
});

test('date ranges nest, lead with overdue and keep undated rows in All unless the planner chose them', () => {
  const tasks = board([
    wireTask(0, { deadline: ymd(5) }),
    wireTask(1, { deadline: ymd(-3), overdue: true }),
    wireTask(2, { deadline: ymd(0) }),
    wireTask(3, { deadline: ymd(1) }),
    wireTask(4, { deadline: ymd(2) }),
    wireTask(5, { deadline: ymd(6) }),
    wireTask(6, { deadline: ymd(7) }),
    wireTask(7),
  ]).tasks.map(t => ({ ...t, view: 'upcoming' }));
  tasks.push({ ...tasks[7], id: 'planned', title: 'Planned today', view: 'today' });
  const shape = (filter) => groupByDay(tasks, filter, NOW).groups.map(g => [g.label, g.tasks.map(t => t.id.replace('fixture-', ''))]);
  assert.equal(groupByDay(tasks, 'all', NOW), null);
  assert.deepEqual(shape('today'), [['Overdue', ['1']], ['Today', ['2', 'planned']]]);
  assert.deepEqual(shape('3d'), [['Overdue', ['1']], ['Today', ['2', 'planned']], ['Tomorrow', ['3']], ['Monday', ['4']]]);
  assert.deepEqual(shape('week'), [['Overdue', ['1']], ['Today', ['2', 'planned']], ['Tomorrow', ['3']], ['Monday', ['4']], ['Thursday', ['0']], ['Friday', ['5']]]);
  assert.equal(groupByDay(tasks, 'week', NOW).undated, 1);
  // A timed deadline sorts by its instant within the day.
  const timed = [{ ...tasks[2], id: 'late', deadline: `${ymd(0)}T20:00:00${localOffset()}` }, { ...tasks[2], id: 'early', deadline: `${ymd(0)}T09:00:00${localOffset()}` }];
  assert.deepEqual(groupByDay(timed, 'today', NOW).groups[0].tasks.map(t => t.id), ['early', 'late']);
});

test('email tasks open their message from an envelope icon, and homework without a link keeps a plain book', () => {
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document, { onComplete() {} });
  try {
    const url = 'https://mail.google.com/mail/u/?authuser=someone@example.com#all/1a1f03c23704cd21';
    view.update({ state: 'ready', tasks: rows([
      wireTask(0, { agent_hint: `Email: ${url}` }),
      wireTask(1, { homework: true }),
    ]) });
    const [mail, hw] = view.element.querySelectorAll('.t3plus-task');
    const link = mail.querySelector('.t3plus-task-link');
    assert.equal(link.dataset.taskLink, 'email');
    assert.equal(link.href, url);
    assert.equal(link.title, 'Open in Gmail');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(mail.querySelector('.t3plus-task-source'), null, 'no Email chip');
    assert.equal(hw.querySelector('.t3plus-task-link'), null);
    assert.equal(hw.querySelector('.t3plus-task-homework').getAttribute('aria-label'), 'Homework');
    // The grid reads these attributes, not :has(> .t3plus-task-link).
    assert.equal(mail.hasAttribute('data-linked'), true);
    assert.equal(hw.hasAttribute('data-linked'), false);
  } finally { view.destroy(); dom.window.close(); }
});

test('job assessments marked ASAP lead Today and their group, and Job work leads All', () => {
  const tasks = board([
    wireTask(0, { deadline: ymd(0), category: 'schoolwork' }),
    wireTask(1, { deadline: ymd(10), category: 'job', asap: true }),
    wireTask(2, { deadline: ymd(1), category: 'job' }),
  ]).tasks.map(t => ({ ...t, view: 'upcoming' }));
  assert.equal(tasks[1].asap, true);
  assert.equal(tasks[0].asap, false);
  const shape = (filter) => groupByDay(tasks, filter, NOW).groups.map(g => [g.label, g.tasks.map(t => t.id.replace('fixture-', ''))]);
  assert.deepEqual(shape('today'), [['Today', ['1', '0']]]);
  assert.deepEqual(shape('3d'), [['Today', ['1', '0']], ['Tomorrow', ['2']]]);
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document, { wallNow: () => NOW, onComplete() {} });
  try {
    view.update({ state: 'ready', tasks: [tasks[0], tasks[2], tasks[1]] });
    const headers = [...view.element.querySelectorAll('[data-task-group]:not([data-task-row])')].map(h => h.textContent);
    assert.match(headers[0], /^Job work/);
    const rows = [...view.element.querySelectorAll('[data-task-row]')].map(r => r.dataset.taskRow.replace('fixture-', ''));
    assert.deepEqual(rows, ['1', '2', '0']);
  } finally { view.destroy(); dom.window.close(); }
});

test('the filter bar switches ranges, explains empty ranges and links undated rows back to All', () => {
  const dom = createDom('/draft/test', '');
  const view = createTasksView(dom.window.document, { wallNow: () => NOW, onComplete() {} });
  try {
    view.update({ state: 'ready', tasks: board([wireTask(0, { deadline: ymd(4) }), wireTask(1), wireTask(2)]).tasks.map(t => ({ ...t, view: 'upcoming' })) });
    const chips = [...view.element.querySelectorAll('[data-task-filter]')];
    assert.deepEqual(chips.map(c => c.textContent), ['All', 'Today', '3 days', 'Week', 'Done']);
    assert.equal(chips[0].getAttribute('aria-pressed'), 'true');
    assert.equal(view.element.querySelector('.t3plus-tasks-count').textContent, '3');
    chips[1].click();
    assert.equal(view.filter, 'today');
    assert.equal(chips[1].getAttribute('aria-pressed'), 'true');
    assert.equal(view.element.querySelectorAll('.t3plus-task').length, 0);
    assert.match(view.element.querySelector('.t3plus-tasks-empty').textContent, /Nothing due today/);
    view.element.querySelector('[data-task-filter="week"]').click();
    assert.deepEqual(liveTitles(view.element), ['Synthetic task 0']);
    assert.equal(view.element.querySelector('.t3plus-tasks-count').textContent, '1');
    assert.equal(view.element.querySelector('.t3plus-tasks-count').title, '1 of 3 open');
    const more = view.element.querySelector('[data-task-show-all]');
    assert.match(more.textContent, /2 without a due date/);
    more.click();
    assert.equal(view.filter, 'all');
    assert.equal(view.element.querySelectorAll('.t3plus-task').length, 3);
  } finally { view.destroy(); dom.window.close(); }
});

test('MyCourses rows have no checkbox or completion note, and can still be dismissed', () => {
  const dom = createDom('/draft/test', '');
  const dismissed = [];
  const view = createTasksView(dom.window.document, { onComplete() {}, onCategory() {}, onDismiss: id => { dismissed.push(id); } });
  try {
    view.update({ state: 'ready', tasks: rows([wireTask(0, { can_complete: false, completion_note: 'MyCourses checks this off when the quiz is graded.' }), wireTask(1, { can_complete: false })]) });
    assert.equal(view.element.querySelector('[data-task-complete]'), null);
    assert.equal(view.element.querySelectorAll('.t3plus-task-lock').length, 2);
    assert.equal(view.element.querySelectorAll('.t3plus-task[data-unmarked]').length, 0, 'a lock is a mark');
    assert.doesNotMatch(view.element.textContent, /MyCourses checks this off/);
    view.element.querySelector('[data-task-options]').click();
    const dismiss = view.element.querySelector('[data-task-dismiss]');
    assert.equal(dismiss.textContent, 'Dismiss');
    dismiss.click();
    assert.deepEqual(dismissed, ['fixture-0']);
    assert.deepEqual(liveTitles(view.element), ['Synthetic task 1']);
  } finally { view.destroy(); dom.window.close(); }
});

test('a failed check-off brings the same row back with the error, and focus moves on instead of being lost', async () => {
  const dom = createDom('/draft/test', '');
  const doc = dom.window.document;
  const pending = deferred();
  const view = createTasksView(doc, { onComplete: () => pending.promise });
  doc.body.append(view.element);
  try {
    view.update({ state: 'ready', tasks: rows([wireTask(0), wireTask(1)]) });
    const row = view.element.querySelector('[data-task-row="fixture-0"]');
    const check = row.querySelector('[data-task-complete]');
    check.focus(); check.click();
    assert.deepEqual(liveTitles(view.element), ['Synthetic task 1']);
    assert.equal(view.element.querySelector('.t3plus-tasks-count').textContent, '1');
    assert.equal(doc.activeElement.dataset.taskId, 'fixture-1', 'focus moves to the next row');
    pending.resolve(false); await settle();
    assert.deepEqual(liveTitles(view.element), ['Synthetic task 0', 'Synthetic task 1']);
    assert.equal(view.element.querySelector('[data-task-row="fixture-0"]'), row, 'the same row returns');
    assert.equal(row.hasAttribute('data-exit'), false);
    assert.equal(view.element.querySelector('.t3plus-tasks-toast'), null, 'no Undo for a failed write');
  } finally { pending.resolve(); view.destroy(); dom.window.close(); }
});

test('the Done view groups closed rows and Reopen calls back with the closed task id', () => {
  const dom = createDom('/draft/test', '');
  const reopened = [];
  const view = createTasksView(dom.window.document, { wallNow: () => NOW, onReopen: id => { reopened.push(id); } });
  try {
    const value = board([wireTask(0)], [closedWire('a', 'completed', { closed_by_mycourses: true }), closedWire('b', 'dismissed'), closedWire('c', 'completed')]);
    view.update({ state: 'ready', tasks: value.tasks, recent: value.recent });
    const done = view.element.querySelector('[data-task-filter="done"]');
    assert.equal(done.textContent, 'Done 3');
    done.click();
    assert.equal(view.element.querySelector('.t3plus-tasks-list').getAttribute('aria-label'), 'Closed tasks');
    assert.deepEqual([...view.element.querySelectorAll('.t3plus-task-category')].map(e => e.textContent), ['Done2', 'Dismissed1']);
    assert.deepEqual([...view.element.querySelectorAll('.t3plus-task-closed')].map(e => [e.dataset.taskRow, e.dataset.closed]), [['a', 'completed'], ['c', 'completed'], ['b', 'dismissed']]);
    assert.match(view.element.querySelector('[data-task-row="a"] .t3plus-task-meta').textContent, /^Done today, .* · MyCourses$/);
    assert.equal(view.element.querySelector('[data-task-complete]'), null);
    view.element.querySelector('[data-task-reopen="b"]').click();
    assert.deepEqual(reopened, ['b']);
    assert.equal(view.element.querySelector('[data-task-row="b"]:not([data-exit])'), null);
    view.update({ state: 'ready', tasks: value.tasks, recent: [] });
    assert.match(view.element.querySelector('.t3plus-tasks-empty').textContent, /Nothing closed in the last 14 days/);
  } finally { view.destroy(); dom.window.close(); }
});

test('the panel applies a check-off at once, offers Undo, and Undo reopens with the new revision', async () => {
  const writes = [];
  let loads = 0;
  const fixture = await appFixture({
    load: async () => { loads++; return board([wireTask(0), wireTask(1)]); },
    completeTask: async task => { writes.push(['complete', task.id, task.revision]); return { ...rows([wireTask(0)])[0], revision: 2, status: 'completed' }; },
    reopenTask: async task => { writes.push(['reopen', task.id, task.revision, task.status]); return { ...rows([wireTask(0)])[0], revision: 3 }; },
    dismissTask: async () => {},
  });
  try {
    fixture.doc.querySelector('[data-task-complete]').click(); await settle(); fixture.app.watcher.flush();
    assert.deepEqual(liveTitles(fixture.doc), ['Synthetic task 1']);
    assert.equal(fixture.doc.querySelector('[data-task-filter="done"]').textContent, 'Done 1');
    const toast = fixture.doc.querySelector('.t3plus-tasks-toast');
    assert.match(toast.textContent, /Done Synthetic task 0/);
    assert.equal(fixture.doc.querySelector('.t3plus-tasks').hasAttribute('data-toast'), true, 'the list makes room for the toast');
    fixture.doc.querySelector('[data-task-undo]').click(); await settle(); fixture.app.watcher.flush();
    assert.deepEqual(writes, [['complete', 'fixture-0', 1], ['reopen', 'fixture-0', 2, 'completed']]);
    assert.equal(fixture.doc.querySelector('.t3plus-tasks-toast'), null);
    assert.equal(fixture.doc.querySelector('.t3plus-tasks').hasAttribute('data-toast'), false);
    assert.deepEqual(liveTitles(fixture.doc).sort(), ['Synthetic task 0', 'Synthetic task 1']);
    fixture.app.watcher.flush(); await settle();
    assert.ok(loads >= 2, 'an acknowledged write re-reads the board');
  } finally { fixture.app.stop(); fixture.dom.window.close(); }
});

test('a refused MyCourses completion restores the row, shows the reason and re-reads the board', async () => {
  let loads = 0;
  const fixture = await appFixture({
    load: async () => { loads++; return board([wireTask(0, loads > 1 ? { can_complete: false } : {})]); },
    completeTask: async () => { throw new TasksRequestError('MyCourses closes this task when it sees your submission.', 403); },
  });
  try {
    fixture.doc.querySelector('[data-task-complete]').click(); await settle(); fixture.app.watcher.flush();
    assert.match(fixture.doc.querySelector('.t3plus-tasks').textContent, /MyCourses closes this task/);
    assert.deepEqual(liveTitles(fixture.doc), ['Synthetic task 0']);
    await settle(); fixture.app.watcher.flush();
    assert.equal(loads, 2);
    assert.equal(fixture.doc.querySelector('[data-task-complete]'), null, 'the re-read board locks the row');
    assert.ok(fixture.doc.querySelector('.t3plus-task-lock'));
  } finally { fixture.app.stop(); fixture.dom.window.close(); }
});

test('Tomorrow sends the tomorrow action, locks the row while saving and closes the menu', async () => {
  const bodies = [];
  const feed = createTasksFeed({ requestRemote: async request => {
    if (request.method === 'GET') return { ok: true, status: 200, text: JSON.stringify({ authenticated: true, csrf: 'synthetic' }) };
    bodies.push(request.body);
    return { ok: true, status: 200, text: JSON.stringify({ task: { ...wireTask(0), revision: 2, deadline: '2026-11-15' } }) };
  } });
  const moved = await feed.moveToTomorrow({ id: 'fixture-0', revision: 1 });
  assert.deepEqual(bodies, [{ revision: 1, action: 'tomorrow' }]);
  assert.equal(moved.deadline, '2026-11-15');

  const dom = createDom('/draft/test', '');
  const doc = dom.window.document;
  const pending = deferred();
  const calls = [];
  const view = createTasksView(doc, { onCategory() {}, onDismiss() {}, onTomorrow: id => { calls.push(id); return pending.promise; } });
  doc.body.append(view.element);
  try {
    view.update({ state: 'ready', tasks: rows([wireTask(0), wireTask(1)]) });
    view.element.querySelector('[data-task-options]').click();
    assert.deepEqual([...view.element.querySelectorAll('.t3plus-task-editor-actions button')].map(b => b.textContent), ['Tomorrow', 'Dismiss']);
    const tomorrow = view.element.querySelector('[data-task-tomorrow]');
    tomorrow.focus(); tomorrow.click(); tomorrow.click();
    assert.deepEqual(calls, ['fixture-0']);
    assert.equal(tomorrow.disabled, true);
    assert.equal(view.element.querySelectorAll('.t3plus-task').length, 2, 'the row stays');
    pending.resolve(); await settle();
    assert.equal(view.element.querySelector('.t3plus-task-editor'), null);
    assert.equal(doc.activeElement, view.element.querySelector('[data-task-options]'));
  } finally { pending.resolve(); view.destroy(); dom.window.close(); }
});

test('the panel takes the moved row from the server, so it leaves Today before the re-read', async () => {
  const today = new Date();
  const ymdToday = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const next = new Date(today); next.setDate(next.getDate() + 1);
  const ymdNext = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
  let loads = 0;
  const fixture = await appFixture({
    load: async () => { loads++; return board([wireTask(0, { deadline: ymdToday, view: 'today' })]); },
    moveToTomorrow: async task => ({ ...task, revision: 2, deadline: ymdNext, view: null }),
  });
  try {
    fixture.doc.querySelector('[data-task-filter="today"]').click();
    assert.deepEqual(liveTitles(fixture.doc), ['Synthetic task 0']);
    fixture.doc.querySelector('[data-task-options]').click();
    fixture.doc.querySelector('[data-task-tomorrow]').click();
    await settle(); fixture.app.watcher.flush();
    assert.deepEqual(liveTitles(fixture.doc), []);
    fixture.doc.querySelector('[data-task-filter="3d"]').click();
    assert.equal(fixture.doc.querySelector('.t3plus-task-category-name').textContent, 'Tomorrow');
    assert.ok(loads >= 1);
  } finally { fixture.app.stop(); fixture.dom.window.close(); }
});

test('relative due times are compact, past ones read overdue, and far dates fall back to a short date', () => {
  const now = new Date(2026, 10, 17, 12, 0).getTime();
  const at = ms => new Date(now + ms).toISOString();
  const text = deadline => relativeDue(deadline, now)?.text;
  assert.equal(text(at(45 * 60_000)), 'Due in 45m');
  assert.equal(text(at(30_000)), 'Due in 1m');
  assert.equal(text(at(19 * 3_600_000 + 50 * 60_000)), 'Due in 19h');
  assert.equal(text(at(3 * 86_400_000 + 3_600_000)), 'Due in 3d');
  assert.equal(text(at(-3 * 3_600_000 - 60_000)), '3h overdue');
  assert.equal(text(at(-2 * 86_400_000 - 60_000)), '2d overdue');
  assert.match(text(at(13 * 86_400_000)), /^Due Nov 30$/);
  assert.equal(text('2026-11-17'), 'Due today');
  assert.equal(text('2026-11-18'), 'Due tomorrow');
  assert.equal(text('2026-11-20'), 'Due in 3d');
  assert.equal(text('2026-11-15'), '2d overdue');
  assert.equal(text(null), undefined);
  assert.match(relativeDue(at(45 * 60_000), now).title, /^Due Tue, Nov 17, 12:45/);
});

test('homework rows open MyCourses from a book icon instead of a chip, and due times tick each minute', () => {
  const dom = createDom('/draft/test', '');
  const win = dom.window;
  let clock = new Date(2026, 10, 17, 12, 0).getTime();
  const deadline = new Date(clock + 61 * 60_000).toISOString();
  const view = createTasksView(win.document, { onComplete() {}, wallNow: () => clock });
  win.matchMedia = () => ({ matches: true });
  win.document.body.append(view.element);
  const callbacks = [];
  const realSetTimeout = win.setTimeout;
  win.setTimeout = (fn, ms) => { callbacks.push({ fn, ms }); return callbacks.length; };
  try {
    view.update({ state: 'ready', tasks: rows([
      wireTask(0, { can_complete: false, homework: true, deadline, agent_hint: 'MyCourses: https://mycourses.example/d2l/le/content/1', completion_note: 'MyCourses checks this off itself.' }),
      wireTask(1, { agent_hint: 'Portal: https://portal.example/x' }),
    ]) });
    const [hw, plain] = view.element.querySelectorAll('.t3plus-task');
    const book = hw.querySelector('.t3plus-task-link');
    assert.equal(book.dataset.taskLink, 'homework');
    assert.match(book.getAttribute('aria-label'), /^Open Synthetic task 0 in /);
    assert.equal(book.getAttribute('href'), 'https://mycourses.example/d2l/le/content/1');
    assert.equal(book.getAttribute('target'), '_blank');
    assert.equal(book.nextElementSibling.classList.contains('t3plus-task-options'), true, 'the icon sits beside the options button');
    assert.equal(hw.querySelector('.t3plus-task-homework'), null, 'no second book on the due line');
    assert.equal(hw.querySelector('.t3plus-task-source'), null, 'no MyCourses chip');
    assert.equal(hw.querySelector('.t3plus-task-meta').textContent, 'Due in 1h');
    assert.match(hw.querySelector('.t3plus-task-meta').title, /^Due /);
    assert.equal(plain.querySelector('.t3plus-task-homework'), null);
    assert.equal(plain.querySelector('.t3plus-task-link'), null);
    assert.equal(plain.querySelector('.t3plus-task-source').textContent, 'Portal');
    const tick = callbacks.find(entry => entry.ms === 60_000);
    assert.ok(tick, 'a minute clock is armed');
    clock += 2 * 60_000;
    tick.fn();
    assert.equal(view.element.querySelector('.t3plus-task-meta').textContent, 'Due in 59m');
  } finally { win.setTimeout = realSetTimeout; view.destroy(); dom.window.close(); }
});
