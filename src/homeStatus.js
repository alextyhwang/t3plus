// The home Status card: Tailscale devices and this host's services, as seen by
// the feed host (server/home_extras.py). A service row says whether it was
// reachable at the last check, never how long it has been up.

const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const iso = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

/** The feed's status, validated; null when absent or unusable. */
export function parseStatus(raw) {
  if (!raw || typeof raw !== "object") return null;
  const d = raw.devices && typeof raw.devices === "object" ? raw.devices : null;
  const devices = d
    ? {
        running: d.running === true,
        list: (Array.isArray(d.list) ? d.list : [])
          .filter((x) => x && typeof x === "object" && text(x.name, 40))
          .slice(0, 24)
          .map((x) => ({ name: text(x.name, 40), os: text(x.os, 16), online: x.online === true, lastSeen: iso(x.lastSeen), self: x.self === true })),
      }
    : null;
  const services = (Array.isArray(raw.services) ? raw.services : [])
    .filter((x) => x && typeof x === "object" && text(x.label, 32))
    .slice(0, 20)
    .map((x) => ({ id: text(x.id, 24), label: text(x.label, 32), up: x.up === true, ms: typeof x.ms === "number" && Number.isFinite(x.ms) ? Math.max(0, Math.round(x.ms)) : null }));
  if (!devices && !services.length) return null;
  return { checkedAt: iso(raw.checkedAt), devices, services };
}

const OS_LABELS = { macOS: "Mac", iOS: "iOS", windows: "Windows", linux: "Linux", android: "Android" };

/** "5m ago", "3h ago", "4d ago". */
export function ago(ms, now) {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Counts for the header: { up, total, down: [labels] } over services and devices. */
export function statusSummary(status) {
  const services = status?.services ?? [];
  const devices = status?.devices?.list ?? [];
  const down = services.filter((s) => !s.up).map((s) => s.label);
  return {
    servicesUp: services.length - down.length,
    services: services.length,
    devicesOnline: devices.filter((x) => x.online).length,
    devices: devices.length,
    down,
  };
}

/**
 * The Status card, the pool cards' shape: a count row, then every service and
 * every device as a dot and a name in a four-column grid (services first, a
 * rule, then devices). Response times, OS and last seen are in the tooltip.
 * ui: { h, card, empty, tip } from homeWidgets.js.
 */
export function statusCard(ui, status, now = new Date()) {
  const { h, card, empty, tip } = ui;
  if (!status) return card("status", "Status", "server", null, [empty("No status yet.")]);
  const nowMs = now.getTime();
  const sum = statusSummary(status);
  const checked = status.checkedAt ? Date.parse(status.checkedAt) : null;
  const old = checked !== null && nowMs - checked > 10 * 60000;
  const aside = sum.down.length
    ? [h("span", { class: "t3plus-w-warn", text: `${sum.down.length} unreachable` })]
    : [h("span", { class: "t3plus-w-muted", text: old ? `Checked ${ago(checked, nowMs)}` : "All reachable" })];

  const item = (state, name, rows) => {
    const el = h("li", { class: "t3plus-st-item", "data-state": state }, [h("span", { class: "t3plus-st-dot", "aria-hidden": "true" }), h("span", { class: "t3plus-st-name", text: name })]);
    tip?.(el, { label: name, rows });
    return el;
  };
  const services = status.services.map((s) =>
    item(s.up ? "up" : "down", s.label, [{ name: "Last check", value: s.up ? `reachable${s.ms !== null ? ` · ${s.ms} ms` : ""}` : "unreachable" }]),
  );
  const devices = (status.devices?.list ?? []).map((x) => {
    const os = OS_LABELS[x.os] ?? x.os;
    const seen = x.lastSeen ? ago(Date.parse(x.lastSeen), nowMs) : null;
    return item(x.online ? "up" : "off", x.name, [
      { name: "Tailscale", value: x.self ? "online · this host" : x.online ? "online" : `offline${seen ? ` · seen ${seen}` : ""}` },
      ...(os ? [{ name: "System", value: os }] : []),
    ]);
  });
  const deviceNote = !status.devices ? "Tailscale status unavailable" : status.devices.running ? null : "Tailscale is not running on the host";

  return card("status", "Status", "server", aside, [
    h("div", { class: "t3plus-w-pool-head" }, [
      h("span", { class: "t3plus-w-big-num", text: `${sum.servicesUp}/${sum.services}` }),
      h("span", { class: "t3plus-w-muted", text: "services up" }),
      h("span", { class: "t3plus-w-next" }, [`${sum.devicesOnline}/${sum.devices} `, h("span", { class: "t3plus-w-muted", text: "devices online" })]),
    ]),
    h("ul", { class: "t3plus-st-grid", "aria-label": "Services" }, services),
    deviceNote ? h("p", { class: "t3plus-w-muted t3plus-st-note", text: deviceNote }) : h("ul", { class: "t3plus-st-grid t3plus-st-devices", "aria-label": "Devices" }, devices),
  ]);
}
