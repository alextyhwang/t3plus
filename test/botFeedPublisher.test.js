import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// server/publish_bot_feed.py against a throwaway SQLite file shaped like T3's
// statev2.sqlite (only the columns it reads). Skipped where Python is missing.
const server = fileURLToPath(new URL("../server/", import.meta.url));
const python = ["python3", "python"].find((cmd) => spawnSync(cmd, ["--version"]).status === 0);

const SCRIPT = String.raw`
import json, os, sqlite3, sys, tempfile
sys.path.insert(0, sys.argv[1])
import publish_bot_feed as feed

path = os.path.join(tempfile.mkdtemp(), "state.sqlite")
db = sqlite3.connect(path)
db.executescript("""
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, updated_at TEXT,
  archived_at TEXT, deleted_at TEXT, payload_json TEXT, created_at TEXT);
CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT);
CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT);
CREATE TABLE projection_projects (project_id TEXT, title TEXT);
INSERT INTO projection_projects VALUES ('p1', 'ops'), ('p4', 'home');
CREATE TABLE scheduled_tasks (task_id TEXT, prompt TEXT, enabled INTEGER, schedule_json TEXT, thread_id TEXT,
  thread_mode TEXT, next_run_at TEXT, last_run_at TEXT, last_run_status TEXT, title TEXT, project_id TEXT, run_count INTEGER);
""")
def task(tid, thread_id, enabled, kind="fixed_time", mode="continue", next_run=None, last_run=None, status="never", title=None, project="p1", runs=0):
    db.execute("INSERT INTO scheduled_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
               (tid, "SECRET PROMPT", enabled, json.dumps({"type": kind}), thread_id, mode, next_run, last_run, status, title, project, runs))
def thread(tid, project, title, updated, archived=None, **payload):
    lineage = payload.pop("lineage", {"parentThreadId": None, "relationshipToParent": None})
    body = {"projectId": project, "updatedAt": updated, "lineage": lineage, **payload}
    db.execute("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,NULL,?,?)",
               (tid, project, title, updated, archived, json.dumps(body), updated))
sub = lambda parent: {"parentThreadId": parent, "relationshipToParent": "subagent"}
thread("bot", "p1", "[[t3plus:bot:v1]] Dispatcher", "2026-11-12T09:00:00Z", pinnedAt="2026-11-01T00:00:00Z")
thread("a", "p1", "Draft release notes", "2026-11-12T10:00:00Z")
thread("b", "p1", "Compare hosting plans", "2026-11-12T08:00:00Z")
thread("settled", "p1", "Archive invoices", "2026-11-12T11:00:00Z", settledOverride="settled")
thread("snoozed", "p1", "Later", "2026-11-12T11:00:00Z", snoozedUntil="2999-01-01T00:00:00Z")
thread("archived", "p1", "Gone", "2026-11-12T11:00:00Z", archived="2026-11-12T11:00:00Z")
thread("fork", "p1", "A fork", "2026-11-12T07:00:00Z", lineage={"parentThreadId": "a", "relationshipToParent": "fork"})
thread("s1", "p1", "/root/one", "2026-11-12T10:00:00Z", lineage=sub("a"))
thread("s2", "p1", "/root/two", "2026-11-12T10:00:00Z", lineage=sub("a"))
thread("s3", "p1", "/root/three", "2026-11-12T10:00:00Z", lineage=sub("bot"))
thread("other", "p2", "Elsewhere", "2026-11-12T10:00:00Z")
thread("paused", "p3", "[[t3plus:bot:v1]] Off season", "2026-11-12T10:00:00Z")
# The bot: the earliest enabled run is next; the latest finished run is the last.
task("t1", "bot", 1, next_run="2026-11-13T09:00:00Z", last_run="2026-11-12T09:00:00Z", status="failed")
task("t2", "bot", 1, next_run="2026-11-13T07:00:00Z", last_run="2026-11-11T07:00:00Z", status="succeeded")
task("t3", "bot", 0, next_run="2026-11-13T05:00:00Z", last_run="2026-11-10T05:00:00Z", status="succeeded")
task("t4", "b", 1, next_run="2026-11-13T03:00:00Z", last_run="2026-11-12T03:00:00Z", status="succeeded")
task("t5", "other", 1, kind="webhook")
task("t6", "a", 1, mode="new_thread", next_run="2026-11-13T01:00:00Z")
task("t7", "paused", 0, last_run="2026-11-01T00:00:00Z", status="succeeded")
task("t8", "settled", 0, next_run="2026-11-13T01:00:00Z")
# Continues in "b": the routine is named after the schedule, not the thread.
task("t9", "b", 0, title="Old name")
task("t10", "b", 1, next_run="2026-11-14T03:00:00Z", title="Hosting check")
# A new thread every run: the latest run is the routine, earlier runs are listed.
thread("run1", "p1", "Morning intake", "2026-11-10T06:30:00Z")
thread("run2", "p1", "Morning intake", "2026-11-11T06:30:00Z", settledOverride="settled")
thread("run0", "p1", "Morning intake", "2026-11-09T06:30:00Z", lineage=sub("other"))
thread("elsewhere", "p2", "Morning intake", "2026-11-12T06:30:00Z")
task("t11", None, 1, mode="new_thread", next_run="2026-11-13T06:30:00Z", last_run="2026-11-11T06:30:00Z", status="succeeded", title="Morning intake")
task("t12", None, 1, mode="new_thread", title="Never ran")
task("t13", None, 0, mode="new_thread", title="Draft release notes")
# One thread running several differently named schedules keeps its own title.
thread("goat", "p3", "Basketball Goat", "2026-11-12T10:00:00Z")
task("t14", "goat", 1, next_run="2026-11-13T11:00:00Z", title="Lineup 11:00")
task("t15", "goat", 1, next_run="2026-11-13T18:30:00Z", title="Lineup 6:30 PM")
# Turned off: a schedule that ran often is a paused routine; a one-off is not.
thread("nightly", "p2", "Room booking", "2026-11-12T10:00:00Z")
task("t16", "nightly", 0, title="Overnight room booking", runs=16, last_run="2026-11-12T03:00:00Z", status="succeeded")
thread("once", "p2", "Check a post", "2026-11-12T10:00:00Z")
task("t17", "once", 0, title="Check the post once", runs=1)
# The Assistant's project lists its threads with no bot thread in it.
thread("h1", "p4", "Plan the week", "2026-11-12T10:00:00Z")
# Scheduled but not listed in the config: an ordinary thread, not a routine.
thread("auto", "p4", "Check the servers", "2026-11-12T09:00:00Z")
task("t21", "auto", 1, next_run="2026-11-13T06:00:00Z", title="Server check", runs=40)
# A failed scheduled run retried in its thread afterwards: the retry's result counts.
thread("retried", "p2", "Inbox sweep", "2026-11-12T14:00:00Z")
task("t18", "retried", 1, next_run="2026-11-13T06:00:00Z", last_run="2026-11-12T06:00:00Z", status="failed", title="Inbox sweep")
thread("stuck", "p2", "Price watch", "2026-11-12T06:00:00Z")
task("t19", "stuck", 1, next_run="2026-11-13T06:00:00Z", last_run="2026-11-12T06:00:00Z", status="failed", title="Price watch")
thread("early", "p2", "Backup check", "2026-11-12T06:00:00Z")
task("t20", "early", 1, next_run="2026-11-13T06:00:00Z", last_run="2026-11-12T06:00:00Z", status="failed", title="Backup check")
db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('a', 1, 'completed', NULL), ('a', 2, 'running', NULL), ('fork', 1, 'failed', NULL)")
db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('retried', 1, 'failed', '2026-11-12T06:00:00.100Z'), ('retried', 2, 'completed', '2026-11-12T14:00:00Z')")
db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('stuck', 1, 'failed', '2026-11-12T06:00:00.100Z')")
db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('early', 1, 'completed', '2026-11-11T06:00:00Z')")
db.execute("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('b', 'pending')")
db.commit()
db.close()
# Routines are the threads (or schedules) the config lists, and only those.
routines = {"b", "goat", "nightly", "retried", "stuck", "early", "t11", "missing"}
bots, threads, runs, assistant = feed.collect(path, assistant_project="p4", routines=routines)
_, _, _, none = feed.collect(path, assistant_project=None, routines=set())
unlisted, _, _, _ = feed.collect(path, assistant_project="p4", routines=set())
config = os.path.join(tempfile.mkdtemp(), "t3plus.json")
with open(config, "w", encoding="utf-8") as f:
    json.dump({"version": 1, "routines": ["env1:goat", "t11", " ", 7, "env2:x"]}, f)
listed = sorted(feed.configured_routines(config, environment="env1"))
absent = sorted(feed.configured_routines(config + ".missing", environment="env1"))
print(json.dumps({"bots": bots, "threads": threads, "runs": runs, "assistant": assistant, "none": none,
                  "unlisted": sorted(unlisted), "listed": listed, "absent": absent}))
`;

test("feedconfig: no Assistant project by default, like the shipped src/personal.js", { skip: !python && "no Python" }, async () => {
  const { ASSISTANT_GROUP } = await import("../src/personal.js?shipped");
  assert.equal(ASSISTANT_GROUP, null);
  const run = spawnSync(python, ["-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import feedconfig; print(feedconfig.ASSISTANT_PROJECT)", server], {
    encoding: "utf8",
    env: { ...process.env, T3PLUS_ASSISTANT_PROJECT: "" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "");
});

test("publish_bot_feed: bot state and active project threads without access to message bodies", { skip: !python && "no Python" }, () => {
  const run = spawnSync(python, ["-I", "-c", SCRIPT, server], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const { bots, threads, runs, assistant, none, unlisted, listed, absent } = JSON.parse(run.stdout);
  const bot = bots.bot;
  assert.equal(bot.text, "");
  assert.equal(bot.projectId, "p1");
  assert.equal(bot.pinned, true);
  assert.equal(bot.settled, false);
  assert.equal(bot.children, 1);
  // Schedule metadata only: no prompt or message text.
  assert.equal(run.stdout.includes("SECRET PROMPT"), false);
  assert.deepEqual([bot.nextRunAt, bot.lastRunAt, bot.lastRun, bot.paused], ["2026-11-13T07:00:00Z", "2026-11-12T09:00:00Z", "failed", undefined]);
  assert.equal(bot.routine, undefined, "marked bots need no routine flag");
  assert.equal(bots.paused.paused, true, "schedules, none on");
  // Only listed threads are routines: by thread id, or by schedule id (the latest
  // run of a new-thread schedule). A schedule alone, however often it ran, is not.
  assert.deepEqual(Object.keys(bots).sort(), ["b", "bot", "early", "goat", "nightly", "paused", "retried", "run2", "stuck"]);
  assert.deepEqual(unlisted, ["bot", "paused"], "with no routines listed only marked bots remain");
  assert.equal(bots.auto, undefined, "scheduled but not listed");
  assert.deepEqual(listed, ["env1:goat", "env2:x", "goat", "t11"], "this environment's prefix is dropped; non-strings are ignored");
  assert.deepEqual(absent, [], "no config, no routines");
  assert.deepEqual([bots.nightly.routine, bots.nightly.title, bots.nightly.paused, bots.nightly.lastRun], [true, "Overnight room booking", true, "ok"], "paused, not dropped");
  assert.deepEqual([bots.goat.routine, bots.goat.title, bots.goat.nextRunAt], [true, "Basketball Goat", "2026-11-13T11:00:00Z"], "several schedules: the thread's title");
  assert.deepEqual([bots.b.routine, bots.b.title, bots.b.status, bots.b.lastRun], [true, "Hosting check", "attention", "ok"]);
  assert.deepEqual(
    [bots.run2.routine, bots.run2.title, bots.run2.settled, bots.run2.nextRunAt, bots.run2.lastRun],
    [true, "Morning intake", true, "2026-11-13T06:30:00Z", "ok"],
    "the latest run, settled or not",
  );
  // A failed scheduled run is no longer failed once a later run in its thread completed.
  assert.deepEqual([bots.retried.lastRun, bots.retried.lastRunAt], ["ok", "2026-11-12T06:00:00Z"], "retried after the failure");
  assert.equal(bots.stuck.lastRun, "failed", "the failed run is still the newest");
  assert.equal(bots.early.lastRun, "failed", "a completed run from before the failure does not count");
  assert.deepEqual(runs, { run1: "run2" }, "earlier runs in the same project; subagents and other projects are not runs");
  // Active, listed, same project; newest first. Settled, snoozed, archived,
  // subagents, other projects, routines, earlier runs and the bot itself are left out; forks are listed.
  assert.deepEqual(Object.keys(threads), ["a", "fork", "h1", "auto"]);
  assert.equal(threads.h1.projectId, "p4", "the Assistant's project needs no bot thread");
  assert.deepEqual(assistant, { projectId: "p4", title: "home" });
  assert.deepEqual(none, {});
  assert.deepEqual(
    { ...threads.a, updatedAt: undefined },
    { title: "Draft release notes", projectId: "p1", status: "working", pinned: false, children: 2, updatedAt: undefined },
  );
  assert.equal(threads.fork.status, "failed");
});
