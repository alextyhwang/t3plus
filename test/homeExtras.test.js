import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseHomeFeedText } from "../src/homeData.js";
import { createHomeView } from "../src/homeWidgets.js";
import { parseWeather, weatherIconPaths, weatherKind, weatherStrip } from "../src/weather.js";
import { ago, parseStatus, statusSummary } from "../src/homeStatus.js";
import { createDom } from "./helpers.js";

const NOW = new Date("2026-12-09T03:20:00Z"); // 10:20 PM in Rochester
const T0 = Date.parse("2026-12-09T03:00:00Z") / 1000;
const DAY0 = Date.parse("2026-12-08T05:00:00Z") / 1000; // local midnight, Dec 8

const WEATHER = {
  label: "Rochester",
  unit: "F",
  timeZone: "America/New_York",
  utcOffset: -18000,
  current: { time: T0 + 1200, temp: 38.5, feels: 33.1, code: 0, isDay: false, wind: 5.2, humidity: 71 },
  hours: Array.from({ length: 13 }, (_, i) => [T0 + i * 3600, 38 - i * 0.5, i < 6 ? 0 : 3, 0, i * 5]),
  days: [
    [DAY0, 3, 44, 30, 10, 0, 0],
    [DAY0 + 86400, 61, 41, 33, 80, 0, 0],
    [DAY0 + 2 * 86400, 71, 30, 20, 40, 0, 0],
    [DAY0 + 3 * 86400, 2, 36, 22, 0, 0, 0],
    [DAY0 + 4 * 86400, 95, 50, 40, 60, 0, 0],
    [DAY0 + 5 * 86400, 45, 48, 39, 5, 0, 0],
  ],
  fetchedAt: "2026-12-09T03:15:00Z",
};

const STATUS = {
  checkedAt: "2026-12-09T03:19:00Z",
  devices: {
    running: true,
    list: [
      { name: "desktop", os: "windows", online: true, lastSeen: null, self: true },
      { name: "MacBook Pro", os: "macOS", online: true, lastSeen: null, self: false },
      { name: "server", os: "linux", online: false, lastSeen: "2026-12-08T22:20:00Z", self: false },
    ],
  },
  services: [
    { id: "t3", label: "T3 server", up: true, ms: 1 },
    { id: "immich", label: "Immich", up: false, ms: null },
    { id: "feeds", label: "t3+ feeds", up: true, ms: null },
  ],
};

const feedText = (extra) =>
  JSON.stringify({ version: 1, generatedAt: "2026-12-09T03:19:00Z", projects: [], activity: {}, spend: {}, limits: {}, ...extra });

test("the feed's weather and status are validated, and absent ones are null", () => {
  const feed = parseHomeFeedText(feedText({ weather: WEATHER, status: STATUS }));
  assert.equal(feed.weather.label, "Rochester");
  assert.equal(feed.weather.current.temp, 38.5);
  assert.equal(feed.weather.hours.length, 13);
  assert.equal(feed.weather.hours[0].t, T0 * 1000);
  assert.equal(feed.weather.days.length, 6);
  assert.deepEqual(feed.weather.days[1], { t: (DAY0 + 86400) * 1000, code: 61, hi: 41, lo: 33, pop: 80 });
  assert.equal(feed.status.devices.list.length, 3);
  assert.equal(feed.status.services[1].up, false);

  const bare = parseHomeFeedText(feedText({}));
  assert.equal(bare.weather, null);
  assert.equal(bare.status, null);
  assert.equal(parseWeather({ current: { temp: "hot", code: 0 } }), null);
  assert.equal(parseWeather({ ...WEATHER, hours: [["x"], [1, 2, 3]] }).hours.length, 1);
  assert.equal(parseStatus({ services: [{ label: 5 }] }), null);
});

test("weather codes, colors and the status summary", () => {
  assert.deepEqual(weatherKind(0), { kind: "clear", label: "Clear" });
  assert.equal(weatherKind(63).kind, "rain");
  assert.equal(weatherKind(73).kind, "snow");
  assert.equal(weatherKind(96).kind, "storm");
  assert.equal(weatherKind(48).kind, "fog");
  // Icons: one path per color, cached; rain in T3's theme blue.
  const rain = weatherIconPaths("rain", true);
  assert.equal(weatherIconPaths("rain", true), rain, "cached");
  assert.ok(rain.length <= 3);
  assert.ok(rain.some(([color]) => color === "var(--primary, #3b82f6)"));

  const s = statusSummary(parseStatus(STATUS));
  assert.deepEqual(s, { servicesUp: 2, services: 3, devicesOnline: 2, devices: 3, down: ["Immich"] });
  assert.equal(ago(NOW.getTime() - 5 * 3600 * 1000, NOW.getTime()), "5h ago");
  assert.equal(ago(NOW.getTime() - 30 * 1000, NOW.getTime()), "just now");
});

test("the home grid adds the Weather and Status cards when the feed has them", () => {
  const dom = createDom("/", "");
  const doc = dom.window.document;
  const view = createHomeView(doc);
  doc.body.append(view.element);

  view.update({ feed: parseHomeFeedText(feedText({})), profile: null, now: NOW });
  assert.equal(view.element.querySelector(".t3plus-w-weather"), null);
  assert.equal(view.element.querySelector(".t3plus-w-status"), null);

  view.update({ feed: parseHomeFeedText(feedText({ weather: WEATHER, status: STATUS })), profile: null, now: new Date(NOW.getTime() + 60000) });
  const weather = view.element.querySelector(".t3plus-w-weather");
  assert.ok(weather, "weather card");
  assert.equal(weather.querySelector("h3").textContent, "Rochester");
  assert.equal(weather.querySelector(".t3plus-w-aside").textContent, "H:44° L:30°");
  // The pool cards' parts: number row, 4.5rem plot with a dither canvas, axis.
  assert.equal(weather.querySelector(".t3plus-w-pool-head .t3plus-w-big-num").textContent, "39°");
  assert.equal(weather.querySelector(".t3plus-wx-cond").textContent, "Clear · Feels 33°");
  assert.ok(weather.querySelector(".t3plus-w-plot.t3plus-wx-plot > canvas.t3plus-w-dither"), "dithered temperature curve");
  assert.equal(weather.dataset.sky, "clear");
  const axis = [...weather.querySelectorAll(".t3plus-w-axis > span")].map((x) => x.textContent);
  assert.deepEqual(axis, ["Now", "12AM", "2AM", "4AM", "6AM", "8AM", "10AM"]);
  const temps = [...weather.querySelectorAll(".t3plus-wx-col-temp")].map((x) => x.textContent);
  assert.deepEqual(temps, ["39°", "37°", "36°", "35°", "34°", "33°", "32°"]);
  assert.equal(weather.querySelectorAll(".t3plus-wx-col svg.t3plus-wx-icon").length, 7, "a pixel icon per column");
  assert.equal(weather.querySelectorAll(".t3plus-wx-icon rect").length, 0, "no per-pixel nodes");
  assert.ok(weather.querySelectorAll(".t3plus-wx-col .t3plus-wx-icon path").length <= 7 * 3);
  assert.equal(weather.querySelectorAll(".t3plus-wx-day, .t3plus-wx-hours, .t3plus-wx-sky").length, 0, "no extra rows past the pool card's shape");

  const status = view.element.querySelector(".t3plus-w-status");
  assert.ok(status, "status card");
  assert.equal(status.querySelector(".t3plus-w-aside").textContent, "1 unreachable");
  assert.equal(status.querySelector(".t3plus-w-pool-head .t3plus-w-big-num").textContent, "2/3");
  assert.equal(status.querySelector(".t3plus-w-next").textContent, "2/3 devices online");
  const items = (sel) => [...status.querySelectorAll(`${sel} .t3plus-st-item`)].map((r) => [r.dataset.state, r.textContent]);
  assert.deepEqual(items(".t3plus-st-grid:not(.t3plus-st-devices)"), [["up", "T3 server"], ["down", "Immich"], ["up", "t3+ feeds"]]);
  assert.deepEqual(items(".t3plus-st-devices"), [["up", "desktop"], ["up", "MacBook Pro"], ["off", "server"]]);
  assert.ok([...status.querySelectorAll(".t3plus-st-item")].every((el) => el.classList.contains("t3plus-w-tip-target")), "details are in the tooltip");
  assert.doesNotMatch(status.textContent, /uptime/i);
  view.destroy();
});

test("home_extras shapes weather, falls back to the cache, and lists devices and services", { skip: !["python3", "python"].some((c) => spawnSync(c, ["--version"]).status === 0) && "no Python" }, () => {
  const python = ["python3", "python"].find((cmd) => spawnSync(cmd, ["--version"]).status === 0);
  const server = fileURLToPath(new URL("../server/", import.meta.url));
  const run = spawnSync(python, ["-I", "-m", "unittest", "discover", "-s", server, "-p", "test_home_extras.py"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});

test("the weather strip: now plus every 2 hours, the curve under the labels", () => {
  const strip = weatherStrip(parseWeather(WEATHER), NOW);
  assert.equal(strip.columns.length, 7);
  assert.equal(strip.columns[0].temp, 38.5, "now uses the current reading");
  assert.deepEqual(strip.columns.map((c) => c.index), [0, 2, 4, 6, 8, 10, 12]);
  assert.ok(strip.curve.every(([x, y]) => x >= 0 && x <= 1 && y >= 0.6 && y <= 0.9), "the curve stays in the lower part of the plot");
  assert.equal(strip.curve[0][0], 0);
  assert.equal(strip.curve.at(-1)[0], 1);
  assert.equal(weatherStrip({ ...parseWeather(WEATHER), hours: [] }, NOW), null);
});

test("CSS: Weather and Status use the other cards' type and the grid's rows are even", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/styles/content.css", import.meta.url), "utf8");
  const section = css.split("/* ---------- Home Weather and Status cards")[1].split("/* ---------- Home tooltip")[0];
  const sizes = new Set([...section.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]));
  assert.ok([...sizes].every((v) => ["0.75rem", "0.6875rem", "0.625rem"].includes(v)), [...sizes].join(", "));
  assert.doesNotMatch(section, /font-family|letter-spacing|text-transform|font-weight:\s*[1-4]00/);
  assert.match(css, /\.t3plus-home \{[^}]*grid-auto-rows: 1fr;/);
});
