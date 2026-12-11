import { SIDEBAR_ROW_PREFIX, STORAGE_KEYS, T3PLUS } from "./config.js";
import { projectMatches, profileIncludesProject } from "./sidebar.js";
import { createKeyStore, subscribeKey } from "./storage.js";

// Which profile a T3 project belongs to, chosen in t3+ (a project folder's
// right-click menu, or Settings > t3+ > Project profiles). t3plus.json stays
// the base: a choice made here moves that one project into the chosen profile
// and out of the others, on top of the server file. Choices are kept in
// chrome.storage.local, mirrored to Chrome Sync (backup.js), keyed by the
// project key T3 writes on its folder row (data-sidebar-row="folder:<key>").

const MAX_ASSIGNMENTS = 200;
const MAX_KNOWN = 200;
const KEY_MAX = 512;

const validKey = (key) => typeof key === "string" && key.trim() !== "" && key.length <= KEY_MAX;

/** { [projectKey]: profileId } */
export function normalizeProjectAssignments(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, id] of Object.entries(raw).slice(0, MAX_ASSIGNMENTS)) {
    if (validKey(key) && typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) out[key] = id;
  }
  return out;
}

/** Project folders seen in the sidebar, so Settings can list them: { [projectKey]: { label, seenAt } } */
export function normalizeKnownProjects(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw).slice(0, MAX_KNOWN)) {
    if (validKey(key) && value && typeof value.label === "string") out[key] = { label: value.label.slice(0, 120), seenAt: Number(value.seenAt) || 0 };
  }
  return out;
}

/**
 * The config with each assigned project moved into its profile and out of
 * every other one. Assignments to a profile the config does not define are
 * ignored. Pure; the input config is not changed.
 */
export function applyProjectAssignments(config, assignments) {
  const entries = Object.entries(assignments ?? {}).filter(([, id]) => config.profiles.some((p) => p.id === id));
  if (!entries.length) return config;
  const profiles = config.profiles.map((profile) => {
    let projects = [...profile.projects];
    let excludeProjects = [...profile.excludeProjects];
    for (const [key, id] of entries) {
      const mine = id === profile.id;
      if (profile.includeAll) {
        excludeProjects = excludeProjects.filter((p) => !projectMatches(p, key));
        if (!mine) excludeProjects.push(key);
      } else {
        projects = projects.filter((p) => !projectMatches(p, key));
        if (mine) projects.push(key);
      }
    }
    return { ...profile, projects, excludeProjects };
  });
  return { ...config, profiles };
}

/** The profiles a project is in, for menus and Settings: [{ id, label, checked }]. */
export function projectProfileChoices(config, key) {
  return config.profiles.map((profile) => ({ id: profile.id, label: profile.label, checked: profileIncludesProject(profile, key) }));
}

export function createProjectProfileStore(area, changedEvent) {
  const assignments = createKeyStore(area, changedEvent, STORAGE_KEYS.projectProfiles, normalizeProjectAssignments);
  const known = createKeyStore(area, changedEvent, STORAGE_KEYS.knownProjects, normalizeKnownProjects);
  return {
    load: assignments.load,
    save: assignments.save,
    subscribe: assignments.subscribe,
    /** Sets (profileId) or clears (null) one project's profile; returns the new map. */
    async assign(key, profileId) {
      const all = await assignments.load();
      if (profileId) all[key] = profileId;
      else delete all[key];
      return assignments.save(all);
    },
    loadKnown: known.load,
    saveKnown: known.save,
    subscribeKnown: (listener) => subscribeKey(changedEvent, STORAGE_KEYS.knownProjects, (value) => listener(normalizeKnownProjects(value))),
  };
}

/** A folder row's visible project name. */
export function folderLabel(row, key) {
  const text = row?.querySelector?.(".truncate")?.textContent?.trim() || row?.getAttribute?.("aria-label")?.split(",")[0]?.trim();
  return text || key.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) || key;
}

const FOLDER_ROW = `[data-sidebar-row^="${SIDEBAR_ROW_PREFIX.folder}"]`;
/** T3's web context menu (a plain DOM menu appended to <body>), top level only. */
const T3_MENU = '[data-context-menu="true"][data-level="0"][role="menu"]';
const SVG_NS = "http://www.w3.org/2000/svg";
const ITEM_CLASS = "flex w-full cursor-default select-none items-center gap-2 rounded-sm px-2 py-1 text-left outline-none transition-colors sm:min-h-7 sm:text-sm min-h-8 text-base text-foreground hover:bg-accent hover:text-accent-foreground";
const ITEM_STYLE = "display:flex;width:100%;min-height:1.75rem;align-items:center;gap:0.5rem;border:0;border-radius:var(--radius-sm);background:transparent;padding:0.25rem 0.5rem;color:var(--contrast-foreground);font-family:var(--font-sans,system-ui,sans-serif);font-size:0.875rem;line-height:1.25rem;text-align:left;cursor:default;";

function checkIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  for (const [name, value] of Object.entries({ "aria-hidden": "true", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", class: "size-4.5 shrink-0 text-muted-foreground sm:size-4" })) svg.setAttribute(name, value);
  svg.style.cssText = "width:1rem;height:1rem;flex-shrink:0;";
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M20 6 9 17l-5-5");
  svg.append(path);
  return svg;
}

/**
 * Adds a "Profile" group to T3's right-click menu on a project folder: one
 * item per profile, checked where the project is now. Choosing one calls
 * onChoose(projectKey, profileId) and closes T3's menu (Escape, as T3 does).
 * T3 builds the menu right after the contextmenu event (or the ContextMenu
 * key) on the folder row; only that menu, opened within a moment, is changed.
 *
 * deps: { doc, win, choices(projectKey) -> [{ id, label, checked }], onChoose(projectKey, profileId) }
 * @returns {{ stop(): void }}
 */
export function createFolderProfileMenu({ doc, win, choices, onChoose }) {
  let pending = null;
  let observer = null;
  let timer = null;

  const disarm = () => {
    observer?.disconnect();
    observer = null;
    if (timer) win.clearTimeout(timer);
    timer = null;
    pending = null;
  };

  const inject = (menu) => {
    const key = pending;
    disarm();
    const list = menu.firstElementChild;
    if (!list || list.querySelector(`[${T3PLUS.ownedAttr}]`)) return;
    const options = choices(key);
    if (!options.length) return;
    const owned = (el) => {
      el.setAttribute(T3PLUS.ownedAttr, "");
      return el;
    };
    const separator = owned(doc.createElement("div"));
    separator.className = "mx-2 my-1 h-px bg-border";
    separator.style.cssText = "height:1px;margin:0.25rem 0.5rem;background:var(--contrast-border);";
    separator.setAttribute("role", "separator");
    const header = owned(doc.createElement("div"));
    header.className = "px-2 py-1.5 font-medium text-muted-foreground text-xs";
    header.textContent = "Profile";
    list.append(separator, header);
    for (const option of options) {
      const item = owned(doc.createElement("button"));
      item.type = "button";
      item.tabIndex = -1;
      item.className = ITEM_CLASS;
      item.style.cssText = ITEM_STYLE;
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-checked", String(option.checked));
      item.setAttribute("data-t3plus-profile", option.id);
      if (option.checked) item.append(checkIcon(doc));
      else {
        const spacer = doc.createElement("span");
        spacer.style.cssText = "display:inline-block;width:1rem;height:1rem;flex-shrink:0;";
        spacer.setAttribute("aria-hidden", "true");
        item.append(spacer);
      }
      const label = doc.createElement("span");
      label.className = "min-w-0 flex-1 truncate";
      label.textContent = option.label;
      item.append(label);
      // T3 paints its own items' hover and focus inline; these match.
      let hovered = false;
      let focused = false;
      const paint = () => {
        const on = hovered || focused;
        item.style.background = on ? "var(--accent)" : "transparent";
        item.style.color = on ? "var(--contrast-accent-foreground)" : "var(--contrast-foreground)";
      };
      item.addEventListener("mouseenter", () => {
        hovered = true;
        item.focus({ preventScroll: true });
        paint();
      });
      item.addEventListener("mouseleave", () => {
        hovered = false;
        paint();
      });
      item.addEventListener("focus", () => {
        focused = true;
        paint();
      });
      item.addEventListener("blur", () => {
        focused = false;
        paint();
      });
      item.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!option.checked) onChoose(key, option.id);
        item.focus({ preventScroll: true });
        doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      list.append(item);
    }
  };

  const arm = (key) => {
    disarm();
    pending = key;
    const body = doc.body;
    if (!body) return;
    observer = new win.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1 && node.matches?.(T3_MENU)) return inject(node);
        }
      }
    });
    observer.observe(body, { childList: true });
    timer = win.setTimeout(disarm, 1500);
  };

  const folderKeyFrom = (target) => {
    const row = target?.closest?.(FOLDER_ROW);
    return row ? row.getAttribute("data-sidebar-row").slice(SIDEBAR_ROW_PREFIX.folder.length) : null;
  };
  const onContextMenu = (event) => {
    const key = folderKeyFrom(event.target);
    if (key) arm(key);
  };
  const onKeyDown = (event) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const key = folderKeyFrom(doc.activeElement);
    if (key) arm(key);
  };
  doc.addEventListener("contextmenu", onContextMenu, true);
  doc.addEventListener("keydown", onKeyDown, true);
  return {
    stop() {
      disarm();
      doc.removeEventListener("contextmenu", onContextMenu, true);
      doc.removeEventListener("keydown", onKeyDown, true);
    },
  };
}
