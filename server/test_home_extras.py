import json
import pathlib
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import feedconfig  # noqa: E402
import home_extras  # noqa: E402

CONFIG = {"weather": {"label": "Testville", "latitude": 43.161, "longitude": -77.612, "timeZone": "America/New_York", "unit": "fahrenheit"}}
RAW = {
    "timezone": "America/New_York",
    "utc_offset_seconds": -18000,
    "current": {"time": 100, "temperature_2m": 38.46, "apparent_temperature": 33.1, "weather_code": 0, "is_day": 0, "wind_speed_10m": 5, "relative_humidity_2m": 71},
    "hourly": {"time": [100, 3700], "temperature_2m": [38, 37], "weather_code": [0, 3], "is_day": [0, 0], "precipitation_probability": [0, 10]},
    "daily": {"time": [0], "weather_code": [3], "temperature_2m_max": [44], "temperature_2m_min": [30], "precipitation_probability_max": [10], "sunrise": [1], "sunset": [2]},
}


class WeatherTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.patches = [patch.object(feedconfig, "LOCAL", dict(CONFIG)), patch.object(home_extras, "CACHE", pathlib.Path(self.folder.name) / "weather-cache.json")]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.folder.cleanup()

    def test_url_rounds_location_and_asks_fahrenheit(self):
        url = home_extras.weather_url(home_extras.weather_config())
        self.assertIn("latitude=43.16", url)
        self.assertIn("temperature_unit=fahrenheit", url)
        self.assertIn("wind_speed_unit=mph", url)

    def test_shape_cache_and_stale_fallback(self):
        calls = []

        def fetch(url):
            calls.append(url)
            return RAW

        data = home_extras.weather(fetch=fetch, now=1000)
        self.assertEqual(data["label"], "Testville")
        self.assertEqual(data["unit"], "F")
        self.assertEqual(data["current"]["temp"], 38.5)
        self.assertFalse(data["current"]["isDay"])
        self.assertEqual(data["hours"], [[100, 38.0, 0, 0, 0], [3700, 37.0, 3, 0, 10]])
        self.assertEqual(data["days"], [[0, 3, 44.0, 30.0, 10, 1, 2]])
        self.assertNotIn("stale", data)
        # Within 15 minutes: the cache, no request.
        home_extras.weather(fetch=fetch, now=1500)
        self.assertEqual(len(calls), 1)

        def broken(url):
            raise OSError("offline")

        stale = home_extras.weather(fetch=broken, now=1000 + home_extras.WEATHER_MAX_AGE + 1)
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["current"]["temp"], 38.5)

    def test_no_location_no_weather(self):
        with patch.object(feedconfig, "LOCAL", {}):
            self.assertIsNone(home_extras.weather(fetch=lambda url: RAW))


class StatusTest(unittest.TestCase):
    def test_devices_have_names_and_no_addresses(self):
        out = json.dumps({
            "BackendState": "Running",
            "Self": {"HostName": "desktop", "DNSName": "desktop.tail.ts.net.", "OS": "windows", "TailscaleIPs": ["100.1.1.1"]},
            "Peer": {
                "a": {"HostName": "localhost", "DNSName": "iphone173.tail.ts.net.", "OS": "iOS", "Online": True},
                "b": {"HostName": "server", "DNSName": "server.tail.ts.net.", "OS": "linux", "Online": False, "LastSeen": "2026-12-08T22:20:00Z"},
                "c": {"HostName": "Sam’s MacBook", "DNSName": "sams-macbook-pro.tail.ts.net.", "OS": "macOS", "Online": True, "LastSeen": "0001-01-01T00:00:00Z"},
            },
        })
        with patch.object(feedconfig, "LOCAL", {"deviceLabels": {"sams-macbook-pro": "MacBook Pro"}}):
            result = home_extras.devices(run=lambda: out)
        self.assertTrue(result["running"])
        names = [(d["name"], d["online"], d["self"]) for d in result["list"]]
        self.assertEqual(names, [("desktop", True, True), ("iPhone", True, False), ("MacBook Pro", True, False), ("server", False, False)])
        self.assertIsNone(result["list"][2]["lastSeen"])
        self.assertNotIn("100.1.1.1", json.dumps(result))
        self.assertIsNone(home_extras.devices(run=lambda: "not json"))

    def test_services_probe_and_feed_freshness(self):
        config = {"services": [{"id": "a", "label": "A", "tcp": 1}, {"id": "b", "label": "B", "http": "http://x"}], "extraServices": [{"id": "c", "label": "C", "tcp": 3}]}
        with tempfile.TemporaryDirectory() as folder, patch.object(feedconfig, "LOCAL", config), patch.object(feedconfig, "IMMICH_URL", None):
            (pathlib.Path(folder) / "t3plus-home.json").write_text("{}", encoding="utf-8")
            rows = home_extras.services(probe_tcp=lambda port: (port == 1, 2 if port == 1 else None), probe_http=lambda url: (True, 40), feed_dir=folder)
        self.assertEqual(rows, [
            {"id": "a", "label": "A", "up": True, "ms": 2},
            {"id": "b", "label": "B", "up": True, "ms": 40},
            {"id": "c", "label": "C", "up": False, "ms": None},
            {"id": "feeds", "label": "Feeds", "up": True, "ms": None},
        ])
        with tempfile.TemporaryDirectory() as folder, patch.object(feedconfig, "LOCAL", {"services": []}), patch.object(feedconfig, "IMMICH_URL", None):
            self.assertEqual(home_extras.services(feed_dir=folder), [{"id": "feeds", "label": "Feeds", "up": False, "ms": None}])


if __name__ == "__main__":
    unittest.main()
