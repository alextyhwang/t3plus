"""Weather and system status for the t3+ home widgets (publish_home.py adds
both to t3plus-home.json; a failure here never stops the rest of the feed).

weather: Open-Meteo (anonymous, no key) for one city-level location from
  server config `weather` ({label, latitude, longitude, timeZone, unit}).
  Without it there is no weather. Asked at most every WEATHER_MAX_AGE seconds;
  the last good answer is kept in userdata/t3plus/weather-cache.json and
  published with `stale: true` when a refresh fails.
status: what this host can see right now.
  devices: Tailscale peers (name, OS, online, last seen), no addresses or keys.
  services: a TCP connect (or an HTTP answer) to each configured service,
  which shows it is reachable, not how long it has been up. Server config
  `services` replaces DEFAULT_SERVICES, `extraServices` adds to them (each
  {id, label, tcp: port} or {id, label, http: url}); `deviceLabels` renames
  devices by their Tailscale DNS name.
"""
import json
import os
import pathlib
import socket
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import feedconfig

CACHE = feedconfig.USERDATA / "t3plus" / "weather-cache.json"
WEATHER_MAX_AGE = 900
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
TIMEOUT = 1.5

# The services checked when server config sets no `services`: T3's own server
# on its default port. Short names fit the Status card's four-column grid.
# Immich is added when `immichUrl` is configured; its URL is never published.
DEFAULT_SERVICES = [
    {"id": "t3", "label": "T3", "tcp": 3773},
]
FEEDS_MAX_AGE = 600


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".t3plus-", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def weather_config():
    raw = feedconfig.LOCAL.get("weather")
    if not isinstance(raw, dict):
        return None
    try:
        lat, lon = float(raw["latitude"]), float(raw["longitude"])
    except (KeyError, TypeError, ValueError):
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    unit = "fahrenheit" if raw.get("unit") == "fahrenheit" else "celsius"
    return {"label": str(raw.get("label") or "")[:60], "latitude": round(lat, 2), "longitude": round(lon, 2),
            "timeZone": str(raw.get("timeZone") or "auto")[:64], "unit": unit}


def weather_url(cfg):
    query = {
        "latitude": cfg["latitude"],
        "longitude": cfg["longitude"],
        "current": "temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,relative_humidity_2m",
        "hourly": "temperature_2m,weather_code,is_day,precipitation_probability",
        "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset",
        "forecast_days": 6,
        "forecast_hours": 13,
        "timezone": cfg["timeZone"],
        "temperature_unit": cfg["unit"],
        "wind_speed_unit": "mph" if cfg["unit"] == "fahrenheit" else "kmh",
        "timeformat": "unixtime",
    }
    return "https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(query)


def _num(value):
    return round(float(value), 1) if isinstance(value, (int, float)) else None


def shape_weather(raw, cfg):
    """Only the fields the widget draws, rounded."""
    cur = raw.get("current") or {}
    hourly = raw.get("hourly") or {}
    daily = raw.get("daily") or {}
    hours = [
        [t, _num(temp), code, day, pop]
        for t, temp, code, day, pop in zip(hourly.get("time") or [], hourly.get("temperature_2m") or [], hourly.get("weather_code") or [],
                                           hourly.get("is_day") or [], hourly.get("precipitation_probability") or [])
    ][:13]
    days = [
        [t, code, _num(hi), _num(lo), pop, rise, sset]
        for t, code, hi, lo, pop, rise, sset in zip(daily.get("time") or [], daily.get("weather_code") or [], daily.get("temperature_2m_max") or [],
                                                     daily.get("temperature_2m_min") or [], daily.get("precipitation_probability_max") or [],
                                                     daily.get("sunrise") or [], daily.get("sunset") or [])
    ][:6]
    return {
        "label": cfg["label"],
        "unit": "F" if cfg["unit"] == "fahrenheit" else "C",
        "timeZone": raw.get("timezone") or cfg["timeZone"],
        "utcOffset": raw.get("utc_offset_seconds") or 0,
        "current": {
            "time": cur.get("time"),
            "temp": _num(cur.get("temperature_2m")),
            "feels": _num(cur.get("apparent_temperature")),
            "code": cur.get("weather_code"),
            "isDay": cur.get("is_day") == 1,
            "wind": _num(cur.get("wind_speed_10m")),
            "humidity": cur.get("relative_humidity_2m"),
        },
        "hours": hours,
        "days": days,
    }


def weather(fetch=None, now=None):
    cfg = weather_config()
    if not cfg:
        return None
    now = now or time.time()
    try:
        cache = json.loads(CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    same_place = cache.get("key") == [cfg["latitude"], cfg["longitude"], cfg["unit"]]
    if same_place and now - (cache.get("fetchedAt") or 0) < WEATHER_MAX_AGE and cache.get("data"):
        return {**cache["data"], "fetchedAt": cache.get("fetchedAtIso")}
    try:
        if fetch:
            raw = fetch(weather_url(cfg))
        else:
            with urllib.request.urlopen(weather_url(cfg), timeout=8) as response:
                raw = json.loads(response.read().decode("utf-8"))
        data = shape_weather(raw, cfg)
        fetched_iso = datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        _write_json(CACHE, {"key": [cfg["latitude"], cfg["longitude"], cfg["unit"]], "fetchedAt": now, "fetchedAtIso": fetched_iso, "data": data})
        return {**data, "fetchedAt": fetched_iso}
    except Exception:
        if same_place and cache.get("data"):
            return {**cache["data"], "fetchedAt": cache.get("fetchedAtIso"), "stale": True}
        return None


def _pretty_device(peer, labels):
    dns = (peer.get("DNSName") or "").split(".")[0]
    if dns in labels:
        return str(labels[dns])[:40]
    name = peer.get("HostName") or dns
    if name == "localhost" or not name:
        name = dns
        for prefix, pretty in (("iphone", "iPhone"), ("ipad", "iPad")):
            if dns.startswith(prefix):
                name = pretty + (" " + dns[len(prefix):].replace("-", " ").strip() if dns[len(prefix):].strip("-0123456789") else "")
                break
    return name.replace("’", "'")[:40]


def devices(run=None):
    labels = feedconfig.LOCAL.get("deviceLabels") if isinstance(feedconfig.LOCAL.get("deviceLabels"), dict) else {}
    try:
        if run:
            out = run()
        else:
            out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, encoding="utf-8",
                                 timeout=8, creationflags=NO_WINDOW).stdout
        status = json.loads(out)
    except Exception:
        return None
    rows = []
    me = status.get("Self") or {}
    for peer, is_self in [(me, True)] + [(p, False) for p in (status.get("Peer") or {}).values()]:
        if not peer:
            continue
        seen = peer.get("LastSeen")
        rows.append({
            "name": _pretty_device(peer, labels),
            "os": str(peer.get("OS") or "")[:16],
            "online": True if is_self else bool(peer.get("Online")),
            "lastSeen": seen if isinstance(seen, str) and not seen.startswith("0001") else None,
            "self": is_self,
        })
    rows.sort(key=lambda r: (not r["self"], not r["online"], r["name"].lower()))
    return {"running": status.get("BackendState") == "Running", "list": rows[:24]}


def _probe_tcp(port, host="127.0.0.1"):
    start = time.perf_counter()
    try:
        with socket.create_connection((host, int(port)), timeout=TIMEOUT):
            return True, round((time.perf_counter() - start) * 1000)
    except OSError:
        return False, None


def _probe_http(url):
    start = time.perf_counter()
    try:
        req = urllib.request.Request(url, method="GET", headers={"User-Agent": "t3plus-status"})
        with urllib.request.urlopen(req, timeout=TIMEOUT * 2) as response:
            response.read(64)
        return True, round((time.perf_counter() - start) * 1000)
    except urllib.error.HTTPError:
        return True, round((time.perf_counter() - start) * 1000)  # it answered
    except Exception:
        return False, None


def service_list():
    raw = feedconfig.LOCAL.get("services")
    extra = feedconfig.LOCAL.get("extraServices")
    listed = (raw if isinstance(raw, list) else DEFAULT_SERVICES) + (extra if isinstance(extra, list) else [])
    out = [s for s in listed if isinstance(s, dict) and s.get("label") and (s.get("tcp") or s.get("http"))]
    if feedconfig.IMMICH_URL and not any(s.get("id") == "immich" for s in out):
        out.append({"id": "immich", "label": "Immich", "http": feedconfig.IMMICH_URL.rstrip("/") + "/api/server/ping"})
    return out[:16]


def services(probe_tcp=_probe_tcp, probe_http=_probe_http, feed_dir=None):
    listed = service_list()

    def probe(s):
        return probe_http(s["http"]) if s.get("http") else probe_tcp(s["tcp"])

    # All at once: a run takes as long as the slowest probe (at most its
    # timeout), not the sum, so a dead service never delays the feeds.
    with ThreadPoolExecutor(max_workers=max(1, len(listed))) as pool:
        results = list(pool.map(probe, listed))
    rows = [{"id": str(s.get("id") or s["label"])[:24], "label": str(s["label"])[:32], "up": ok, "ms": ms}
            for s, (ok, ms) in zip(listed, results)]
    # The feeds folder: the bot feed is rewritten every run while it changes, so
    # use the newest t3plus-* feed file.
    folder = pathlib.Path(feed_dir or feedconfig.FEED_DIR)
    try:
        newest = max((p.stat().st_mtime for p in folder.glob("t3plus-*.json")), default=0)
    except OSError:
        newest = 0
    rows.append({"id": "feeds", "label": "Feeds", "up": bool(newest) and time.time() - newest < FEEDS_MAX_AGE, "ms": None})
    return rows


def status():
    # Tailscale's CLI and the service probes overlap.
    with ThreadPoolExecutor(max_workers=1) as pool:
        tailnet = pool.submit(devices)
        rows = services()
        return {"checkedAt": _now(), "devices": tailnet.result(), "services": rows}
