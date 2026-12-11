// The home Weather card: Apple's medium weather widget built like the pool
// cards (same header, number row, 4.5rem plot and axis, so the grid stays
// even). The plot is the next 12 hours: a pixel-art icon and temperature every
// 2 hours over the temperature curve, painted by the dither renderer in T3's
// theme blue (--primary, as the Activity cells and the glow). Data: the home feed's `weather`
// (server/home_extras.py, Open-Meteo for the configured city). Icons are 12x12
// pixel art, one SVG path per color, drawn crisp.

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);

/** The feed's weather, validated; null when absent or unusable. */
export function parseWeather(raw) {
  if (!raw || typeof raw !== "object") return null;
  const c = raw.current && typeof raw.current === "object" ? raw.current : {};
  const current = { time: num(c.time), temp: num(c.temp), feels: num(c.feels), code: int(c.code), isDay: c.isDay === true, wind: num(c.wind), humidity: num(c.humidity) };
  if (current.temp === null || current.code === null) return null;
  const hours = (Array.isArray(raw.hours) ? raw.hours : [])
    .filter((x) => Array.isArray(x) && num(x[0]) !== null && num(x[1]) !== null && int(x[2]) !== null)
    .slice(0, 13)
    .map(([t, temp, code, day, pop]) => ({ t: t * 1000, temp, code, isDay: day === 1 || day === true, pop: num(pop) }));
  const days = (Array.isArray(raw.days) ? raw.days : [])
    .filter((x) => Array.isArray(x) && num(x[0]) !== null && int(x[1]) !== null && num(x[2]) !== null && num(x[3]) !== null)
    .slice(0, 6)
    .map(([t, code, hi, lo, pop]) => ({ t: t * 1000, code, hi, lo, pop: num(pop) }));
  return {
    label: typeof raw.label === "string" ? raw.label.slice(0, 60) : "",
    unit: raw.unit === "C" ? "C" : "F",
    utcOffset: num(raw.utcOffset) ?? 0,
    current,
    hours,
    days,
    fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt.slice(0, 40) : null,
    stale: raw.stale === true,
  };
}

/** WMO weather code -> { kind, label }. kind picks the icon and the sky. */
export function weatherKind(code) {
  if (code === 0) return { kind: "clear", label: "Clear" };
  if (code === 1) return { kind: "clear", label: "Mostly Clear" };
  if (code === 2) return { kind: "partly", label: "Partly Cloudy" };
  if (code === 3) return { kind: "cloudy", label: "Cloudy" };
  if (code === 45 || code === 48) return { kind: "fog", label: "Fog" };
  if (code >= 51 && code <= 57) return { kind: "rain", label: "Drizzle" };
  if (code === 66 || code === 67) return { kind: "rain", label: "Freezing Rain" };
  if (code >= 61 && code <= 65) return { kind: "rain", label: "Rain" };
  if (code >= 71 && code <= 77) return { kind: "snow", label: "Snow" };
  if (code >= 80 && code <= 82) return { kind: "rain", label: "Showers" };
  if (code === 85 || code === 86) return { kind: "snow", label: "Snow Showers" };
  if (code >= 95) return { kind: "storm", label: "Thunderstorms" };
  return { kind: "cloudy", label: "Cloudy" };
}

// Pixel art, one character per pixel: S sun, M moon, C cloud, D cloud shade,
// B rain (T3's theme blue, like the Activity cells and the glow), W snow,
// Y bolt, F fog. Layers are drawn in order at their offset.
const THEME_BLUE = "var(--primary, #3b82f6)";
const PALETTE = { S: "#ffc94a", M: "#e6e9f5", C: "#e9edf5", D: "#aeb8c8", B: THEME_BLUE, W: "#ffffff", Y: "#ffd23f", F: "#c3c9d4" };
const SUN = [".....S.....", ".S.......S.", "....SSS....", "...SSSSS...", "S.SSSSSSS.S", "...SSSSS...", "....SSS....", ".S.......S.", ".....S....."];
const MOON = ["..MMMM", ".MMM..", "MMM...", "MMM...", "MMM...", "MMMM..", ".MMMMMM", "..MMMM."];
const CLOUD = ["....CCC....", "..CCCCCCC..", ".CCCCCCCCC.", "CCCCCCCCCCC", "DDDDDDDDDDD"];
const RAIN = ["B..B..B", ".B..B..B"];
const SNOW = ["W...W...W", "..W...W.."];
const BOLT = ["..YY", ".YY.", "YYYY", "..Y.", ".Y.."];
const FOG = ["FFFFFFFFFF", "", ".FFFFFFFF.", "", "FFFFFFFFFF"];

function layersFor(kind, isDay) {
  const body = isDay ? [SUN, 1, 0] : [MOON, 5, 0];
  switch (kind) {
    case "clear":
      return isDay ? [[SUN, 0, 1]] : [[MOON, 3, 1]];
    case "partly":
      return [body, [CLOUD, 0, 6]];
    case "fog":
      return [[FOG, 0, 3]];
    case "rain":
      return [[CLOUD, 0, 1], [RAIN, 2, 8]];
    case "snow":
      return [[CLOUD, 0, 1], [SNOW, 1, 8]];
    case "storm":
      return [[CLOUD, 0, 1], [BOLT, 4, 6]];
    default:
      return [[CLOUD, 0, 3]];
  }
}

/**
 * An icon's pixels as one path per color ([[color, d]]), computed once per
 * condition: a card draws 8 icons a minute, so this keeps each icon to a few
 * nodes instead of one per pixel.
 */
const ICON_PATHS = new Map();
export function weatherIconPaths(kind, isDay) {
  const key = `${kind}:${isDay ? 1 : 0}`;
  let paths = ICON_PATHS.get(key);
  if (paths) return paths;
  const byColor = new Map();
  for (const [rows, dx, dy] of layersFor(kind, isDay)) {
    rows.forEach((row, y) => {
      for (let x = 0; x < row.length; x += 1) {
        const color = PALETTE[row[x]];
        if (!color || x + dx > 11 || y + dy > 11) continue;
        byColor.set(color, `${byColor.get(color) ?? ""}M${x + dx} ${y + dy}h1v1h-1z`);
      }
    });
  }
  paths = [...byColor];
  ICON_PATHS.set(key, paths);
  return paths;
}

/** A pixel-art condition icon (12x12 grid) as an SVG element. */
export function weatherIcon(doc, code, isDay, className = "t3plus-wx-icon") {
  const { kind, label } = weatherKind(code);
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("class", className);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  for (const [color, d] of weatherIconPaths(kind, isDay)) {
    const path = doc.createElementNS(ns, "path");
    path.setAttribute("d", d);
    // A CSS color (the theme variable) needs the style property, not the attribute.
    if (color.startsWith("var(")) path.style.fill = color;
    else path.setAttribute("fill", color);
    svg.append(path);
  }
  return svg;
}

const hourLabel = (ms, offset) => {
  const h = new Date(ms + offset * 1000).getUTCHours();
  return `${h % 12 || 12}${h < 12 ? "AM" : "PM"}`;
};
const deg = (v) => `${Math.round(v)}°`;

/** Plot columns: now, then every 2 hours, over the next 12. */
export const WEATHER_STEPS = 7;

/**
 * The hourly strip's model: one column per 2 hours (the first is now, with
 * the current reading) and the curve through every hour, as plot fractions.
 */
export function weatherStrip(weather, now = new Date()) {
  const nowMs = now.getTime();
  const hours = weather.hours.filter((x) => x.t + 3_600_000 > nowMs);
  if (!hours.length) return null;
  const at = (i) => (i === 0 ? { ...hours[0], temp: weather.current.temp, code: weather.current.code, isDay: weather.current.isDay } : hours[i]);
  const span = Math.min(hours.length - 1, (WEATHER_STEPS - 1) * 2);
  const all = Array.from({ length: span + 1 }, (_, i) => at(i));
  const temps = all.map((x) => x.temp);
  const lo = Math.min(...temps);
  const hi = Math.max(...temps);
  // The curve keeps to the plot's lower part, under the icons and labels.
  const y = (t) => 0.9 - ((t - lo) / Math.max(1, hi - lo)) * 0.28;
  const x = (i) => (i / 2 + 0.5) / WEATHER_STEPS;
  const columns = [];
  for (let i = 0; i <= span; i += 2) columns.push({ ...all[i], index: i, x: x(i), y: y(all[i].temp), label: i === 0 ? "Now" : hourLabel(all[i].t, weather.utcOffset) });
  const curve = all.map((p, i) => [x(i), y(p.temp)]);
  curve.unshift([0, curve[0][1]]);
  curve.push([1, curve.at(-1)[1]]);
  return { columns, curve };
}

/**
 * The Weather card. ui: { doc, h, card, empty, dither, plotHovers } from
 * homeWidgets.js.
 */
export function weatherCard(ui, weather, now = new Date()) {
  const { doc, h, card, empty, dither, plotHovers } = ui;
  if (!weather) return card("weather", "Weather", "pin", null, [empty("No weather yet.")]);
  const { current } = weather;
  const { kind, label } = weatherKind(current.code);
  const today = weather.days[0];
  const aside = today ? [h("span", { class: "t3plus-w-muted", text: `H:${deg(today.hi)} L:${deg(today.lo)}` })] : null;
  const feels = current.feels !== null && Math.round(current.feels) !== Math.round(current.temp) ? ` · Feels ${deg(current.feels)}` : "";
  const headRow = h("div", { class: "t3plus-w-pool-head" }, [
    h("span", { class: "t3plus-w-big-num", text: deg(current.temp) }),
    h("span", { class: "t3plus-w-muted t3plus-wx-cond", text: `${label}${feels}` }),
    weather.stale ? h("span", { class: "t3plus-w-next t3plus-w-muted", title: "The weather service did not answer; this is the last forecast.", text: "Last forecast" }) : null,
  ]);

  const strip = weatherStrip(weather, now);
  if (!strip) {
    const section = card("weather", weather.label || "Weather", "pin", aside, [headRow, empty("No hourly forecast.")]);
    section.dataset.sky = kind;
    return section;
  }
  const color = THEME_BLUE;
  const pct = (f) => `${(f * 100).toFixed(2)}%`;
  const plot = h("div", { class: "t3plus-w-plot t3plus-wx-plot", role: "img", "aria-label": `Next 12 hours: ${strip.columns.map((c) => `${c.label} ${deg(c.temp)} ${weatherKind(c.code).label}`).join(", ")}` }, [
    dither([{ points: strip.curve, color, fillAlpha: 0.6, lineAlpha: 0.9 }]),
    ...strip.columns.map((c) => {
      const col = h("div", { class: "t3plus-wx-col", style: `left:${pct(c.x)}` }, [
        weatherIcon(doc, c.code, c.isDay),
        h("span", { class: "t3plus-wx-col-temp", text: deg(c.temp) }),
      ]);
      return col;
    }),
  ]);
  plotHovers?.set(plot, (frac) => {
    const k = Math.max(0, Math.min(strip.columns.length - 1, Math.round(frac * WEATHER_STEPS - 0.5)));
    const c = strip.columns[k];
    return {
      frac: c.x,
      dots: [{ y: c.y, color }],
      content: {
        label: k === 0 ? "Now" : c.label,
        rows: [
          { name: weatherKind(c.code).label, value: deg(c.temp), color },
          ...(c.pop !== null && c.pop !== undefined ? [{ name: "Chance of rain", value: `${Math.round(c.pop)}%` }] : []),
        ],
      },
    };
  });
  const axis = h("div", { class: "t3plus-w-axis" }, strip.columns.map((c) => h("span", { style: `left:${pct(c.x)}`, text: c.label })));
  const section = card("weather", weather.label || "Weather", "pin", aside, [headRow, plot, axis]);
  section.dataset.sky = kind;
  return section;
}
