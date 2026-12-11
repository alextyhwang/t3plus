// Renders the T3-shaped harness fixture in headless Chrome and saves PNGs to
// harness/out/. The fixture copies T3's own layout so each screenshot shows
// how small the t3+ overlay is. Run `npm run build` first.
//   CHROME=path/to/chrome node harness/screenshot.mjs
// Output is 2000x1438 (1333x959 CSS px at 1.5x), the size of the reference
// T3 screenshot, so the two can be compared side by side.
import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { withAssistantIds } from "./fixture.mjs";

const chrome = process.env.CHROME;
if (!chrome) {
  console.error("Set CHROME to a Chrome or chrome-headless-shell binary.");
  process.exit(1);
}
const port = 4379;
const outDir = fileURLToPath(new URL("./out/", import.meta.url));
await mkdir(outDir, { recursive: true });
// Old scenario names must not linger next to the new ones.
for (const file of await readdir(outDir)) if (file.endsWith(".png")) await rm(`${outDir}${file}`);

const server = spawn(process.execPath, [fileURLToPath(new URL("./serve.mjs", import.meta.url)), String(port)], { stdio: "pipe" });
await new Promise((resolve) => server.stdout.once("data", resolve));

const config = await readFile(new URL("./t3plus.harness.json", import.meta.url), "utf8");
const settings = ({ background = false, mode = "half-circle", glass = true, ...gradient } = {}) => ({
  version: 2,
  composerGradient: { enabled: background, mode, intensity: 55, ...gradient },
  glass: { enabled: glass, strength: 60 },
  sidebar: { profiles: true, bots: true },
});
// Synthetic home feed (no real data): 26 weeks of activity, limits, spend, token activity.
function homeFeed() {
  const now = new Date();
  const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const activity = {};
  const spend = {};
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 182; i += 1) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const ramp = Math.max(0, 1 - i / 140);
    if (rand() < 0.25 + ramp * 0.6) activity[day(d)] = [[0, Math.round(rand() * 6 * ramp + 1), Math.round(rand() * 60 * ramp + 2)], [1, Math.round(rand() * 2), Math.round(rand() * 12)]];
    if (i < 62) spend[day(d)] = { codex: [Math.round(rand() * 900) / 100, 1e6], claude: [Math.round(rand() * 1400) / 100, 2e6] };
  }
  const iso = (h) => new Date(now.getTime() + h * 3600000).toISOString();
  const plus = (label, used5, usedW, resetH) => ({ label, plan: "ChatGPT Plus Subscription", windows: [{ label: "Session", kind: "session", durationMins: 300, usedPercent: used5, resetsAt: iso(3) }, { label: "Weekly", kind: "weekly", durationMins: 10080, usedPercent: usedW, resetsAt: iso(resetH) }] });
  return JSON.stringify({
    version: 1,
    generatedAt: now.toISOString(),
    projects: [{ title: "acme-api", root: "github.com/acme/api" }, { title: "notes", root: "/home/me/notes" }],
    activity,
    spend,
    limits: {
      claude: [{ id: "claudeAgent", label: "Claude", plan: "Claude Pro", windows: [{ label: "Session", kind: "session", durationMins: 300, usedPercent: 13, resetsAt: iso(2.7) }, { label: "Weekly", kind: "weekly", durationMins: 10080, usedPercent: 85, resetsAt: iso(52) }] },
        { id: "claude_work", label: "Work", plan: "Claude Max", windows: [{ label: "Session", kind: "session", durationMins: 300, usedPercent: 34, resetsAt: iso(1.6) }, { label: "Weekly", kind: "weekly", durationMins: 10080, usedPercent: 36, resetsAt: iso(125) }] }],
      codex: { accounts: [{ label: "Pro", plan: "ChatGPT Pro Subscription", windows: [{ label: "Weekly", kind: "weekly", durationMins: 10080, usedPercent: 45, resetsAt: iso(30) }] },
        plus("A", 0, 100, 20), plus("B", 20, 60, 40), plus("C", 0, 10, 90), plus("D", 80, 100, 8), plus("E", 0, 30, 70), plus("F", 5, 0, 100), plus("G", 0, 55, 60)] },
    },
    // Recorded pools (every 30 minutes, 3 days): Codex drains with one refill; Claude drains slowly.
    codexSeries: Array.from({ length: 145 }, (_, i) => {
      const t = Math.floor(now.getTime() / 1000) - (144 - i) * 1800;
      return [t, Math.max(0, Math.round(1300 - i * 6 + (i > 90 ? 500 : 0))), 1700];
    }),
    claudeSeries: Array.from({ length: 145 }, (_, i) => [Math.floor(now.getTime() / 1000) - (144 - i) * 1800, Math.round(420 - i * 0.5), 600]),
    // Weather and status (server/home_extras.py), invented.
    weather: (() => {
      const hour = Math.floor(now.getTime() / 3_600_000) * 3600;
      const midnight = new Date(now);
      midnight.setHours(0, 0, 0, 0);
      const d0 = Math.floor(midnight.getTime() / 1000);
      return {
        label: "Springfield",
        unit: "F",
        utcOffset: -now.getTimezoneOffset() * 60,
        current: { time: hour, temp: 41.2, feels: 36.4, code: 2, isDay: true, wind: 6, humidity: 60 },
        hours: Array.from({ length: 13 }, (_, i) => [hour + i * 3600, 41 - i * 0.8, [2, 2, 3, 3, 61, 61, 63, 3, 2, 1, 0, 0, 0][i], i < 4 ? 1 : 0, i * 6]),
        days: [[d0, 61, 44, 31, 70], [d0 + 86400, 71, 34, 22, 60], [d0 + 2 * 86400, 3, 38, 25, 10], [d0 + 3 * 86400, 0, 47, 30, 0], [d0 + 4 * 86400, 95, 55, 41, 80], [d0 + 5 * 86400, 2, 50, 38, 5]].map((d) => [...d, 0, 0]),
        fetchedAt: iso(0),
      };
    })(),
    status: {
      checkedAt: iso(0),
      devices: {
        running: true,
        list: [
          { name: "build-box", os: "windows", online: true, lastSeen: null, self: true },
          { name: "Laptop", os: "macOS", online: true, lastSeen: null, self: false },
          { name: "Phone", os: "iOS", online: true, lastSeen: null, self: false },
          { name: "studio-mac", os: "macOS", online: true, lastSeen: null, self: false },
          { name: "Tablet", os: "iOS", online: false, lastSeen: iso(-26), self: false },
          { name: "nas", os: "linux", online: false, lastSeen: iso(-3), self: false },
        ],
      },
      services: [
        { id: "t3", label: "T3", up: true, ms: 1 },
        { id: "gateway", label: "Gateway", up: true, ms: 1 },
        { id: "quota", label: "Quota", up: true, ms: 2 },
        { id: "limits", label: "Limits", up: true, ms: 1 },
        { id: "tasks", label: "Tasks", up: true, ms: 3 },
        { id: "approvals", label: "Approvals", up: false, ms: null },
        { id: "photos", label: "Photos", up: true, ms: 84 },
        { id: "finance", label: "Finance", up: true, ms: 2 },
        { id: "notes", label: "Notes", up: true, ms: 1 },
        { id: "feeds", label: "Feeds", up: true, ms: null },
      ],
    },
    // An activity source: AI tokens per day, as {day: [total, {provider: tokens}]}.
    aiActivity: Object.fromEntries(Array.from({ length: 140 }, (_, i) => {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const v = Math.max(0, Math.round((Math.sin(i * 1.7) + Math.cos(i * 0.31)) * 4e8 + (140 - i) * 6e6));
      return [key, [i % 9 === 4 ? 0 : v, {}]];
    })),
  });
}

// Three marked bot rows; shape and color as a user would set them in Settings.
const bots = JSON.parse(withAssistantIds(JSON.stringify({ "env1:bot1": { shape: "circle", color: "blue" }, "env2:bot2": { shape: "triangle", color: "orange" }, "env2:bot3": { shape: "hexagon", color: "purple" }, "env2:bot4": { shape: "circle", color: "pink" }, "env2:bot5": { shape: "square", color: "teal" } })));
// Latest message per bot, as server/publish_bot_feed.py publishes it, with
// schedule metadata for the routines (next and last run, paused).
const hoursFromNow = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
const feed = withAssistantIds(JSON.stringify({
  version: 1,
  bots: {
    bot1: { role: "assistant", text: "Spawned 3 sub-threads for tonight's sync. Two finished; the deploy check is still running.", model: "Opus 5.5", computer: "studio-mac", projectId: "p-ops", pinned: true, children: 2 },
    bot2: { role: "assistant", text: "Merged 2 dependency bumps. The lockfile conflict on main still needs a look.", model: "GPT-6.1 Sol", computer: "studio-mac" },
    bot3: { role: "user", text: "archive anything older than a week", model: "Sonnet 5.5", computer: "build-box" },
    bot4: { role: "assistant", text: "3 upgrades ready. Approve the 2 major bumps to open PRs." },
    bot5: { role: "assistant", text: "Queued: waiting for the 2 sub-threads to finish." },
    // Scheduled threads without the marker: routines under their own titles, on
    // the feed's machine (env1). The other bots run on env2, which this feed does not describe.
    a2: { routine: true, title: "Add request metrics", projectId: "p-api", nextRunAt: hoursFromNow(2), lastRun: "ok" },
    g1: { routine: true, title: "Sidebar redesign review", projectId: "p-github", nextRunAt: hoursFromNow(20), lastRun: "failed" },
  },
  // The bot's project's active threads (Assistant group): sub-thread counts, and
  // "Book the team offsite venue", which sits in T3's collapsed Working shelf
  // (no row on the page), so t3+ draws it.
  environmentId: "env1",
  threads: {
    o1: { title: "Draft the release notes", projectId: "p-ops", status: "working", children: 3 },
    o9: { title: "Book the team offsite venue", projectId: "p-ops", status: "working", children: 1 },
    o4: { title: "Sort the shared photo album", projectId: "p-ops", status: "working" },
    o3: { title: "Worker: check tomorrow's calendar", projectId: "p-ops", status: "idle" },
    o2: { title: "Compare two hosting plans", projectId: "p-ops", status: "idle" },
    o6: { title: "Pick a venue for the reunion", projectId: "p-ops", status: "idle" },
    o7: { title: "Triage the open issues", projectId: "p-ops", status: "idle", children: 2 },
  },
}));

// The home feed is too large for a Windows command line, so it is served as a file.
await writeFile(new URL("./out/home-feed.json", import.meta.url), homeFeed());

const scenarios = {
  // T3 as-is plus the two sidebar additions: the profile strip and one decorated bot row. No background.
  "1-sidebar-bot-and-profiles": { path: "/env1/a1", seed: settings(), config, bots },
  // Same, with the Work profile active: rows outside it are hidden in place; the bot stays.
  "2-sidebar-profile-work": { path: "/env1/a1", seed: settings(), config, bots, view: { activeProfileId: "work", lastThreadByProfile: {} } },
  // Background layer behind the conversation, T3's composer card as glass on top.
  "3-composer-glow-glass": { path: "/env1/a1", seed: settings({ background: true, mode: "half-circle", intensity: 65 }), config, bots },
  "3b-glow-grain": { path: "/env1/a1", seed: settings({ background: true, mode: "half-circle", intensity: 65, ditherStyle: "grain" }), config, bots },
  "3c-glow-spectrum": { path: "/env1/a1", seed: settings({ background: true, mode: "half-circle", intensity: 65, ditherStyle: "spectrum" }), config, bots },
  // New-thread page: dithered glow around the composer and the home widgets below it.
  "7-new-thread-home": { path: "/draft/new1", seed: settings({ background: true, mode: "half-circle", intensity: 60 }), config, bots, home: true },
  // Taller, so the Weather and Status cards under the first four show.
  "7b-new-thread-home-tall": { path: "/draft/new1", seed: settings({ background: true, mode: "half-circle", intensity: 60 }), config, bots, home: true, height: 1500 },
  "4-composer-image-glass": { path: "/env1/a1", seed: settings({ background: true, mode: "image", intensity: 60, imageSource: "sample" }), config, bots },
  // Server t3plus.json unreachable: only All plus the tiny "!" diagnostic.
  "5-config-unavailable": { path: "/env1/a1", seed: settings(), bots },
  // Settings -> Appearance with the t3+ section (where bot icon/accent/label are set).
  // T3's Usage page chart with the dithered fill painted under T3's own SVG.
  "8-usage-page": { path: "/usage", seed: settings(), config, bots },
  // Assistant group: the ops bot heads its project's active threads; the Worker: thread and the settled thread stay put.
  // Title first on, as the owner uses it.
  "9-assistant-group-expanded": { path: "/env1/o1", seed: { ...settings(), sidebar: { profiles: true, bots: true, titleFirst: true } }, config, bots, group: true },
  "10-assistant-tasks": { path: "/env1/o1", seed: settings(), config, bots, group: true, tasks: true },
  "10b-assistant-tasks-light-compact": { path: "/env1/o1", seed: settings(), config, bots, group: true, tasks: true, light: true, width: 960 },
  "9b-assistant-group-collapsed": { path: "/env1/a1", seed: { ...settings(), sidebar: { profiles: true, bots: true, titleFirst: true } }, config, bots, group: true, groupView: { assistant: false } },
  "6-settings-appearance": { path: "/settings/appearance", seed: settings({ background: true, mode: "half-circle" }), config, bots, height: 2100 },
  // T3-shaped browser surface with the t3+ compact/expanded presentation.
  // docs/floating-preview-{compact,expanded}.png are copies of these two.
  "10-floating-browser-preview-compact": { path: "/env1/preview-lab", seed: settings(), preview: "compact" },
  "10-floating-browser-preview-expanded": { path: "/env1/preview-lab", seed: settings(), preview: "expanded" },
};

try {
  for (const [name, s] of Object.entries(scenarios)) {
    // ONLY=7b renders just the scenarios whose name contains it.
    if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
    const query = new URLSearchParams();
    query.set("seed", JSON.stringify(s.seed));
    if (s.config) query.set("config", s.config);
    if (s.bots) query.set("bots", JSON.stringify(s.bots));
    if (s.bots) query.set("feed", feed);
    if (s.home) query.set("home", "1");
    if (s.view) query.set("view", JSON.stringify(s.view));
    if (s.light) query.set("light", "");
    if (s.group) query.set("group", "");
    if (s.tasks) query.set("tasks", "");
    if (s.groupView) query.set("groupView", JSON.stringify(s.groupView));
    if (s.preview) query.set("preview", s.preview);
    const url = `http://127.0.0.1:${port}${s.path}?${query}`;
    const file = `${outDir}${name}.png`;
    const profile = `${outDir}chrome-profile-${name}`;
    await new Promise((resolve, reject) => {
      const child = spawn(chrome, [
        "--headless", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
        `--user-data-dir=${profile}`, "--force-device-scale-factor=1.5",
        `--window-size=${s.width ?? 1333},${s.height ?? 959}`, "--virtual-time-budget=3000",
        `--screenshot=${file}`, url,
      ], { stdio: "ignore" });
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`chrome exited ${code}`))));
    });
    await rm(profile, { recursive: true, force: true });
    console.log(`wrote ${file}`);
  }
} finally {
  server.kill();
}
