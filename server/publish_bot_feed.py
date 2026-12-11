"""Publishes t3plus-bots.json: bot and routine state, schedules and the
active threads of each bot's project.

A routine is a thread the owner listed in the `routines` array of t3plus.json
(feedconfig.ROUTINES_CONFIG): by thread id (or "<environmentId>:<threadId>"),
or by the id of a schedule, whose thread it is (for a schedule that starts a
new thread each time, its latest run: T3 titles each run after the schedule).
A schedule alone never makes a thread a routine. Any thread still titled with
the old bot marker is a bot too. A scheduled routine is named after its
schedule; a thread running several differently named schedules keeps its own
title.
Only schedule metadata is read (title, next run, last run time and result),
never the task prompt or any message body.

Reads T3's statev2.sqlite READ-ONLY (never writes it) and writes one small
JSON file into the feed folder, next to t3plus.json (see feedconfig.py). The
t3+ extension fetches it to show workload or the next update under each bot's name and,
for the Assistant group, to count sub-threads and to draw rows T3 is not
showing (threads in a collapsed shelf). install_feed_task.ps1 runs it every
2 minutes, through publish_all.py.

    bots:    { "<threadId>": { text: "", role: "assistant", at: null, model, effort, computer,
                               projectId, status, pinned, settled, snoozed,
                               children, updatedAt, nextRunAt?, lastRunAt?, lastRun?,
                               paused?, routine?, title? } }
             routine: true and title (the schedule's) mark a scheduled thread
             without the marker; lastRun is "ok" or "failed"; paused: schedules
             exist, none enabled
    routineRuns: { "<older run threadId>": "<latest run threadId>" }
             earlier runs of a new-thread schedule, which leave the sidebar lists
    assistant: { projectId, title }
             the Assistant's project (feedconfig.ASSISTANT_PROJECT) and its T3 title
    threads: { "<threadId>": { title, projectId, status, pinned, children,
                               updatedAt } }
             top-level threads of the Assistant's project (and of marked bots'
             projects) that T3 lists as active
             (not settled, snoozed or archived), newest first

    python publish_bot_feed.py [--db PATH] [--out PATH] [--once-print]
"""
import argparse
import json
import os
import re
import socket
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone

import feedconfig

USERDATA = str(feedconfig.USERDATA)
DEFAULT_DB = os.path.join(USERDATA, "statev2.sqlite")
DEFAULT_OUT = str(feedconfig.FEED_DIR / "t3plus-bots.json")
MARKER = "[[t3plus:bot:v1]]"
MAX_BOTS = 48
MAX_PROJECT_THREADS = 100
MAX_RUNS = 60
MAX_ROUTINES = 200


def configured_routines(path=None, environment: str | None = None) -> set:
    """The ids in t3plus.json's `routines` array: thread ids and schedule ids.
    "<environmentId>:<threadId>" keys lose this environment's prefix. A missing
    or unreadable file, or no array, lists none: nothing is a routine unless
    the owner says so."""
    try:
        with open(path or feedconfig.ROUTINES_CONFIG, encoding="utf-8") as f:
            raw = json.load(f).get("routines")
    except (OSError, ValueError, AttributeError):
        return set()
    if not isinstance(raw, list):
        return set()
    out = set()
    prefix = f"{environment}:" if environment else None
    for item in raw[:MAX_ROUTINES]:
        if not isinstance(item, str) or not item.strip():
            continue
        value = item.strip()
        out.add(value)
        if prefix and value.startswith(prefix):
            out.add(value[len(prefix):])
    return out


def model_label(model: str) -> str:
    """claude-opus-5-5 -> Opus 5.5, gpt-6.1-sol -> GPT-6.1 Sol; anything else unchanged."""
    m = re.fullmatch(r"claude-([a-z]+)-(\d+)-(\d+)(?:-.*)?", model or "")
    if m:
        return f"{m.group(1).capitalize()} {m.group(2)}.{m.group(3)}"
    m = re.fullmatch(r"gpt-([\d.]+)(?:-(.+))?", model or "")
    if m:
        return f"GPT-{m.group(1)}" + (f" {m.group(2).replace('-', ' ').title()}" if m.group(2) else "")
    return (model or "")[:32]


def computer_label() -> str:
    name = os.environ.get("T3PLUS_COMPUTER") or socket.gethostname() or ""
    return name[:1].upper() + name[1:32]


def is_bot_title(title: str) -> bool:
    words = (title or "").split()
    return bool(words) and (words[0] == MARKER or words[-1] == MARKER)


def is_listed(payload: dict) -> bool:
    """T3's isListedThreadLineage: subagents and side chats have no sidebar row."""
    lineage = payload.get("lineage") or {}
    return lineage.get("relationshipToParent") != "subagent" and lineage.get("sideChat") is not True


def is_snoozed(payload: dict, now: str) -> bool:
    until = payload.get("snoozedUntil")
    return isinstance(until, str) and until > now


def thread_status(conn, thread_id: str) -> str:
    """Roughly what T3's row shows: attention (a question or approval waits),
    working (a run is going), failed (the last run failed), else idle."""
    pending = conn.execute(
        "SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending' LIMIT 1",
        (thread_id,),
    ).fetchone()
    if pending:
        return "attention"
    run = conn.execute(
        "SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1",
        (thread_id,),
    ).fetchone()
    if run and run[0] in ("running", "starting", "preparing"):
        return "working"
    if run and run[0] == "failed":
        return "failed"
    return "idle"


def child_counts(conn) -> dict:
    """Sub-threads (subagents and side chats, which have no sidebar row) per parent thread id."""
    counts = {}
    rows = conn.execute(
        "SELECT json_extract(payload_json, '$.lineage.parentThreadId'), payload_json FROM orchestration_v2_projection_threads "
        "WHERE deleted_at IS NULL AND archived_at IS NULL AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL"
    ).fetchall()
    for parent, payload in rows:
        try:
            listed = is_listed(json.loads(payload))
        except (ValueError, TypeError):
            continue
        if not listed:
            counts[parent] = counts.get(parent, 0) + 1
    return counts


def shell(conn, thread_id: str, payload: dict, children: dict) -> dict:
    return {
        "projectId": str(payload.get("projectId") or "")[:80],
        "status": thread_status(conn, thread_id),
        "pinned": payload.get("pinnedAt") is not None,
        "children": children.get(thread_id, 0),
        "updatedAt": str(payload.get("updatedAt") or "")[:40] or None,
    }


def project_threads(conn, projects: set, skip: dict, children: dict, now: str) -> dict:
    """Active top-level threads of the given projects, newest first."""
    listed = {}
    for project_id in sorted(projects):
        rows = conn.execute(
            "SELECT thread_id, title, payload_json FROM orchestration_v2_projection_threads "
            "WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC",
            (project_id,),
        ).fetchall()
        kept = 0
        for thread_id, title, thread_payload in rows:
            if kept >= MAX_PROJECT_THREADS:
                break
            if thread_id in skip:
                continue
            try:
                payload = json.loads(thread_payload)
            except (ValueError, TypeError):
                continue
            if not is_listed(payload) or payload.get("settledOverride") == "settled" or is_snoozed(payload, now):
                continue
            listed[thread_id] = {"title": str(title or "")[:200], **shell(conn, thread_id, payload, children)}
            kept += 1
    return listed


def schedules(conn) -> tuple[dict, dict]:
    """Per scheduled thread, its schedules (webhooks excluded):
    { title, nextRunAt, lastRunAt, lastRun, enabled, _ids }, never the prompt.
    _ids: the schedules' ids. A schedule that continues in a thread belongs to that thread; one that starts
    a new thread each run belongs to its latest run, found by T3's run title
    (the schedule's title) in the schedule's project. Also returns the earlier
    runs: { older run thread id: latest run thread id }."""
    query = (
        "SELECT task_id, thread_id, thread_mode, title, project_id, enabled, next_run_at, last_run_at, last_run_status FROM scheduled_tasks "
        "WHERE COALESCE(json_extract(schedule_json, '$.type'), '') != 'webhook'"
    )
    try:
        rows = conn.execute(query).fetchall()
    except sqlite3.OperationalError:
        # Older database snapshots may not have the scheduler table (or its columns) yet.
        return {}, {}
    out = {}
    runs = {}
    for task_id, thread_id, mode, title, project_id, enabled, next_run, last_run, last_status in rows:
        if mode == "new_thread":
            if not enabled or not title or not project_id:
                continue
            found = conn.execute(
                "SELECT thread_id, payload_json FROM orchestration_v2_projection_threads "
                "WHERE project_id = ? AND title = ? AND deleted_at IS NULL AND archived_at IS NULL "
                "ORDER BY created_at DESC LIMIT ?",
                (project_id, title, MAX_RUNS),
            ).fetchall()
            listed = []
            for run_id, payload in found:
                try:
                    if is_listed(json.loads(payload)):
                        listed.append(run_id)
                except (ValueError, TypeError):
                    continue
            if not listed:
                continue
            thread_id = listed[0]
            for older in listed[1:]:
                runs.setdefault(older, thread_id)
        elif not thread_id:
            continue
        s = out.setdefault(thread_id, {"title": None, "nextRunAt": None, "lastRunAt": None, "lastRun": None, "enabled": False, "_names": set(), "_ids": set()})
        if task_id:
            s["_ids"].add(str(task_id))
        if enabled and title:
            s["_names"].add(str(title))
        # An enabled schedule names the routine; a disabled one only when none is on.
        if title and (s["title"] is None or (enabled and not s.get("_titleEnabled"))):
            s["title"] = str(title)[:200]
            s["_titleEnabled"] = bool(enabled)
        if enabled:
            s["enabled"] = True
            if next_run and (s["nextRunAt"] is None or next_run < s["nextRunAt"]):
                s["nextRunAt"] = next_run
        if last_run and last_status in ("succeeded", "failed") and (s["lastRunAt"] is None or last_run > s["lastRunAt"]):
            s["lastRunAt"] = last_run
            s["lastRun"] = "ok" if last_status == "succeeded" else "failed"
    for thread_id, s in out.items():
        if s["lastRun"] == "failed" and retried_ok(conn, thread_id, s["lastRunAt"]):
            s["lastRun"] = "ok"
    for older in [run for run in runs if run in out]:
        del runs[older]  # a run that is itself a routine stays one
    return out, runs


def retried_ok(conn, thread_id: str, failed_at: str | None) -> bool:
    """True when the routine thread's newest run started after the failed
    scheduled run and completed: a retry (by hand or by an agent) fixed it. T3
    records only its own scheduled run on the schedule, so its status stays
    failed until the next scheduled run."""
    if not failed_at:
        return False
    try:
        row = conn.execute(
            "SELECT status, requested_at FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
    except sqlite3.OperationalError:
        return False  # an older snapshot without run times
    return bool(row and row[0] == "completed" and row[1] and str(row[1]) > str(failed_at))


def routine_title(schedule: dict, thread_title: str) -> str:
    """The schedule's title, or the thread's own when several differently named
    schedules run in it (one bot thread with a schedule per job)."""
    if len(schedule.get("_names") or ()) > 1 and thread_title:
        return thread_title[:200]
    return schedule["title"] or thread_title[:200]


def project_title(conn, project_id: str) -> str | None:
    try:
        row = conn.execute("SELECT title FROM projection_projects WHERE project_id = ?", (project_id,)).fetchone()
    except sqlite3.OperationalError:
        return None
    return str(row[0])[:200] if row and row[0] else None


def schedule_fields(schedule: dict | None) -> dict:
    if not schedule:
        return {}
    out = {k: str(schedule[k])[:40] for k in ("nextRunAt", "lastRunAt", "lastRun") if schedule.get(k)}
    if not schedule["enabled"]:
        out["paused"] = True
    return out


def collect(db_path: str, assistant_project: str | None = feedconfig.ASSISTANT_PROJECT, routines: set | None = None) -> tuple[dict, dict, dict, dict]:
    """routines: the configured routine ids (configured_routines() when None)."""
    if routines is None:
        routines = configured_routines(environment=environment_id())
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    try:
        threads = conn.execute(
            "SELECT thread_id, title, payload_json FROM orchestration_v2_projection_threads "
            "WHERE deleted_at IS NULL AND archived_at IS NULL AND title LIKE ?",
            (f"%{MARKER}%",),
        ).fetchall()
        bots = {}
        projects = {assistant_project} if assistant_project else set()
        children = child_counts(conn)
        scheduled, runs = schedules(conn)
        computer = computer_label()
        for thread_id, title, thread_payload in threads[:MAX_BOTS]:
            if not is_bot_title(title):
                continue
            try:
                payload = json.loads(thread_payload)
            except (ValueError, TypeError):
                payload = {}
            selection = payload.get("modelSelection") or {}
            effort = next((o.get("value") for o in selection.get("options") or [] if o.get("id") == "reasoningEffort"), None)
            meta = {"model": model_label(str(selection.get("model") or "")), "effort": str(effort or "")[:16], "computer": computer}
            state = {
                **shell(conn, thread_id, payload, children),
                "settled": payload.get("settledOverride") == "settled",
                "snoozed": is_snoozed(payload, now),
            }
            if state["projectId"]:
                projects.add(state["projectId"])
            bots[thread_id] = {"text": "", "role": "assistant", "at": None, **meta, **state, **schedule_fields(scheduled.get(thread_id))}
        # Threads listed in the config are routines, named after their schedule
        # (or their title when they have none or several).
        listed_threads = {thread_id for thread_id, schedule in scheduled.items() if schedule["_ids"] & routines}
        for thread_id in sorted(listed_threads | routines):
            if len(bots) >= MAX_BOTS:
                break
            schedule = scheduled.get(thread_id)
            if thread_id in bots or (schedule is None and thread_id not in routines):
                continue
            row = conn.execute(
                "SELECT title, payload_json FROM orchestration_v2_projection_threads "
                "WHERE thread_id = ? AND deleted_at IS NULL AND archived_at IS NULL",
                (thread_id,),
            ).fetchone()
            if not row:
                continue
            try:
                payload = json.loads(row[1])
            except (ValueError, TypeError):
                continue
            if not is_listed(payload):
                continue
            bots[thread_id] = {
                "text": "", "role": "assistant", "at": None, "routine": True,
                "title": routine_title(schedule, str(row[0] or "")) if schedule else str(row[0] or "")[:200],
                **shell(conn, thread_id, payload, children),
                "settled": payload.get("settledOverride") == "settled",
                "snoozed": is_snoozed(payload, now),
                **schedule_fields(schedule),
            }
        runs = {old: latest for old, latest in runs.items() if latest in bots and old not in bots}
        assistant = {"projectId": assistant_project, "title": project_title(conn, assistant_project)} if assistant_project else {}
        return bots, project_threads(conn, projects, {**bots, **runs}, children, now), runs, assistant
    finally:
        conn.close()


def environment_id() -> str | None:
    try:
        with open(os.path.join(USERDATA, "environment-id"), encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def write_atomic(path: str, data: dict) -> bool:
    body = json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True)
    try:
        with open(path, encoding="utf-8") as f:
            old = json.loads(f.read())
        if all(old.get(k) == data[k] for k in ("bots", "threads", "routineRuns", "assistant")):
            return False  # unchanged: keep the file (and its timestamp) as is
    except (OSError, ValueError):
        pass
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".t3plus-bots-", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(body)
    os.replace(tmp, path)
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=DEFAULT_DB)
    parser.add_argument("--out", default=DEFAULT_OUT)
    parser.add_argument("--once-print", action="store_true", help="print the feed instead of writing it")
    args = parser.parse_args()
    bots, threads, runs, assistant = collect(args.db)
    data = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "environmentId": environment_id(),
        "bots": bots,
        "threads": threads,
        "routineRuns": runs,
        "assistant": assistant,
    }
    if args.once_print:
        print(json.dumps(data, ensure_ascii=False, indent=1))
        return 0
    write_atomic(args.out, data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
