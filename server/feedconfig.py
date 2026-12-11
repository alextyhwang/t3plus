"""Settings shared by the t3+ feed publishers.

Each value comes from an environment variable, else from the untracked
server/config.local.json next to this file, else a default:

    T3_HOME              t3Home       T3's data folder (default ~/.t3)
    T3PLUS_FEED_DIR      feedDir      where the JSON feeds are written
                                      (default <T3_HOME>/userdata/tailnet-files)
    T3_CLI               t3Cli        the `t3` CLI (default: `t3` on PATH)
    T3PLUS_TIME_ZONE     timeZone     IANA zone for daily usage (default UTC)
    T3PLUS_LIMITS_API    limitsApi    optional: a limits-history service for the
                                      Codex pool line (off when unset)
    T3PLUS_ACTIVITY_URL  activityUrl  optional: a tokens-per-day JSON source for
                                      the Activity card (off when unset)
    T3PLUS_IMMICH_URL    immichUrl    optional: private Immich API origin (off when unset)
    IMMICH_API_KEY       immichApiKey optional: server-only read key, never published
    T3PLUS_IMMICH_STATUS_URL immichStatusUrl optional: measured status JSON source
    T3PLUS_ASSISTANT_PROJECT assistantProjectId the Assistant's T3 project
                                      (ASSISTANT_GROUP.projectId in src/personal.js; default none)
    T3PLUS_ROUTINES_CONFIG routinesConfig the t3plus.json whose `routines` list
                                      names the routines (default <feedDir>/t3plus.json)
"""
import json
import os
import pathlib
import shutil


def _local():
    try:
        return json.loads(pathlib.Path(__file__).with_name("config.local.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


LOCAL = _local()


def setting(key, env, default=None):
    return os.environ.get(env) or LOCAL.get(key) or default


T3_HOME = pathlib.Path(setting("t3Home", "T3_HOME", pathlib.Path.home() / ".t3"))
USERDATA = T3_HOME / "userdata"
FEED_DIR = pathlib.Path(setting("feedDir", "T3PLUS_FEED_DIR", USERDATA / "tailnet-files"))
T3_CLI = setting("t3Cli", "T3_CLI", shutil.which("t3") or "t3")
TIME_ZONE = setting("timeZone", "T3PLUS_TIME_ZONE", "UTC")
LIMITS_API = setting("limitsApi", "T3PLUS_LIMITS_API")
ACTIVITY_URL = setting("activityUrl", "T3PLUS_ACTIVITY_URL")
IMMICH_URL = setting("immichUrl", "T3PLUS_IMMICH_URL")
IMMICH_API_KEY = setting("immichApiKey", "IMMICH_API_KEY")
IMMICH_STATUS_URL = setting("immichStatusUrl", "T3PLUS_IMMICH_STATUS_URL")
# Set it to ASSISTANT_GROUP.projectId in src/personal.js. Empty: no Assistant project.
ASSISTANT_PROJECT = setting("assistantProjectId", "T3PLUS_ASSISTANT_PROJECT", "")
# t3plus.json (profiles, marker) also lists the routines; publish_bot_feed.py reads only that list.
ROUTINES_CONFIG = pathlib.Path(setting("routinesConfig", "T3PLUS_ROUTINES_CONFIG", FEED_DIR / "t3plus.json"))
