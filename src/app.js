import { createAppearancePanel, ensurePanelMounted, findAppearanceContainer } from "./appearancePanel.js";
import { SETTINGS_ROUTE, createSettingsNavItem, findSettingsNavAnchor, findSettingsPage } from "./settingsSection.js";
import {
  classifyBotsWithFallback,
  clearBotDecoration,
  decorateBotRows,
  normalizeBotPrefs,
  parseBotTitle,
  resolveBotPresentation,
  decorateBotBreadcrumb,
  decorateBotHoverCards,
  parseRowStatus,
  requestKind,
} from "./bots.js";
import {
  clearAssistantGroup,
  findThreadList,
  mergeGroupVisibility,
  planAssistantGroup,
  syncAssistantGroup,
} from "./assistantGroup.js";
import { createAssistantHome, keepSidebarScroll, routerNavigate } from "./assistantHome.js";
import { applyComposerTheme, syncBackdropAnchor, syncBackdropHosts, syncComposerSurfaces } from "./composer.js";
import { botMetaText, isOldBot, routineKeys, routineMatcher } from "./botFeed.js";
import { botSummaryText } from "./botSummary.js";
import { BOT_FEED_POLL_MS, BOT_LIMITS, DEFAULT_BOT_MARKER, DOM_CHECK_THROTTLE_MS, HOME_FEED_POLL_MS, IMAGE_SOURCES, SAMPLE_IMAGE_PATH, T3_SELECTORS, T3PLUS, WALLPAPERS } from "./config.js";
import { createHomeView } from "./homeWidgets.js";
import { syncGlassMaterial, clearGlassMaterial } from "./glassMaterial.js";
import { threadIdFromKey, threadKeyFromPath, threadPath } from "./threadKey.js";
import { DRAFT_DETAILS_ATTRIBUTES, createDraftDetails } from "./draftDetails.js";
import { createUsageDither } from "./usageDither.js";
import { createDemoMode } from "./demoMode.js";
import { providerKind } from "./homeData.js";
import { createDomWatcher } from "./domWatcher.js";
import { createFloatingPreview } from "./floatingPreview.js";
import { computeComposerTheme } from "./gradient.js";
import { dataUrlToBlob, prepareImageFile } from "./imageStore.js";
import { createProfileBar } from "./profileBar.js";
import {
  ALL_PROFILE_ID,
  normalizeProfileView,
  resolveActiveProfile,
  threadToRestore,
} from "./profiles.js";
import { emptyConfig, parseT3PlusConfigText } from "./remoteConfig.js";
import { applyProjectAssignments, createFolderProfileMenu, folderLabel, projectProfileChoices } from "./projectProfiles.js";
import { defaultSettings } from "./settings.js";
import {
  applyProfileVisibility,
  clearProfileVisibility,
  computeProfileVisibility,
  findLogoRow,
  findProfileBarSlot,
  findSidebarInner,
  isProfileMember,
  scanSidebar,
} from "./sidebar.js";

/**
 * Wires storage, the background/glass theme, the sidebar (profiles + bots),
 * the Appearance panel, and the DOM watcher. Everything browser-specific comes
 * in through `deps`, so tests can run this in jsdom.
 *
 * deps: {
 *   win, doc,
 *   settingsStore, imageStore,             settings.js / imageStore.js
 *   profileViewStore,                      profiles.js
 *   configProvider,                        remoteConfig.js (read-only t3plus.json)
 *   botStore,                              bots.js
 *   botFeed?,                              botFeed.js (bot state and schedules, read-only)
 *   backdropRenderer?,                     backdropRenderer.js (canvas dither; omitted in jsdom tests)
 *   homeFeed?,                             homeData.js createHomeFeed (home widget data, read-only)
 *   tasksFeed?, calendarFeed?,             thread details widgets (draftDetails.js)
 *   assistantGroup?,                       personal.js ASSISTANT_GROUP (omitted in most tests)
 *   groupViewStore,                        assistantGroup.js createGroupViewStore (Assistant open/closed)
 *   assetUrl(path) -> string,              chrome.runtime.getURL in the extension
 *   prepareImage?(file, limits) -> record, defaults to prepareImageFile
 *   isAlive?() -> boolean, throttleMs?,
 * }
 */
export function createT3Plus(deps) {
  const { win, doc, settingsStore, imageStore, profileViewStore, configProvider, botStore, groupViewStore, assetUrl } = deps;
  const projectProfileStore = deps.projectProfileStore ?? null;
  const prepareImage = deps.prepareImage ?? prepareImageFile;
  const assistantGroup = deps.assistantGroup ?? null;

  const state = {
    settings: defaultSettings(),
    image: null,
    imageUrl: null,
    message: "",
    view: normalizeProfileView(null),
    /** t3plus.json as loaded, with the project choices made in t3+ applied (setLoaded). */
    loaded: { config: emptyConfig(), errors: [], source: "none", diagnostic: null, fetchedAt: null, endpoint: configProvider.endpoint },
    /** t3plus.json as loaded. */
    rawLoaded: null,
    /** { [projectKey]: profileId } chosen in t3+ (projectProfiles.js). */
    projectAssignments: {},
    knownProjects: {},
    projectMessage: "",
    local: { use: "remote", text: "" },
    configMessage: "",
    botPrefs: {},
    knownBots: {},
    botMessage: "",
    bots: [],
    /** Marker that produced the current bot classification. */
    botMarker: DEFAULT_BOT_MARKER,
    botFeed: null,
    homeFeed: null,
    groupView: { assistant: true, routines: true },
    /** The Assistant group as last drawn (null when off). */
    group: null,
  };
  let objectUrl = null;
  let objectUrlFor = null;
  let warnedOrphans = false;
  // Whether the last check saw the new-thread page's centered composer.
  let heroShown = false;
  let lastScan = null;
  let lastRecordedThread = null;
  const unsubscribers = [];
  /** For storage writes and reloads nothing waits on: the failure is logged and the page keeps its current state. */
  const warnStorage = (error) => win.console?.warn?.("t3+: could not read or write extension storage", error);

  function resolveImageUrl() {
    const { imageSource } = state.settings.composerGradient;
    if (imageSource === "upload" && state.image) {
      if (objectUrlFor !== state.image.dataUrl) {
        if (objectUrl) win.URL.revokeObjectURL(objectUrl);
        objectUrl = win.URL.createObjectURL(dataUrlToBlob(state.image.dataUrl));
        objectUrlFor = state.image.dataUrl;
      }
      return objectUrl;
    }
    return assetUrl(WALLPAPERS.find(({ id }) => id === imageSource)?.path ?? SAMPLE_IMAGE_PATH);
  }

  /** A bot the feed no longer lists. The Assistant's id is its archived router thread; a bot on screen is current. */
  const isGoneBot = (key) =>
    isOldBot(state.botFeed, key) && threadIdFromKey(key) !== assistantGroup?.botThreadId && !state.bots.some((bot) => bot.key === key);

  /** The current bots: every routine in the feed, and the bots seen or styled here that are not gone. */
  function botsForPanel() {
    const marker = state.botMarker;
    const keys = new Set([...routineKeys(state.botFeed), ...Object.keys(state.knownBots), ...Object.keys(state.botPrefs)].filter((key) => !isGoneBot(key)));
    const isRoutine = routineMatcher(state.botFeed);
    return [...keys].sort().map((key) => {
      const title = state.knownBots[key]?.title ?? "";
      // Routines without the marker are named after their schedule (or their title).
      const routine = isRoutine(key);
      const titleLabel = parseBotTitle(title, marker)?.label ?? (routine ? (typeof routine === "string" ? routine : title) : "");
      const prefs = normalizeBotPrefs(state.botPrefs[key], key);
      const view = resolveBotPresentation({ key, titleLabel }, prefs);
      return { key, title, titleLabel, prefs, view, preview: botSummaryText(state.botFeed, key), meta: botMetaText(state.botFeed, key) };
    });
  }

  // The Settings panel is drawn only while it is on the page: its bot editors
  // paint a face for every shape and color swatch, too costly to redo while T3
  // loads or on every bot feed update. Mounting it draws it fresh.
  let panelStale = true;
  function renderPanel() {
    panelStale = false;
    panel.update({
      ...state,
      config: { ...state.loaded, profiles: state.loaded.config.profiles, local: state.local },
      bots: botsForPanel(),
      botMarker: state.botMarker,
      projects: projectsForPanel(),
    });
  }

  /** Every project t3+ knows (seen in the sidebar or assigned), with its profiles. */
  function projectsForPanel() {
    const keys = new Set([...Object.keys(state.knownProjects), ...Object.keys(state.projectAssignments)]);
    return [...keys]
      .map((key) => ({
        key,
        label: state.knownProjects[key]?.label ?? key.replaceAll("\\", "/").split("/").filter(Boolean).at(-1) ?? key,
        assigned: state.projectAssignments[key] ?? null,
        profiles: projectProfileChoices(state.loaded.config, key),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Applies the project choices made in t3+ on top of t3plus.json. */
  function setLoaded(loaded) {
    state.rawLoaded = loaded;
    state.loaded = { ...loaded, config: applyProjectAssignments(loaded.config, state.projectAssignments) };
  }

  function setAssignments(next) {
    state.projectAssignments = next;
    if (state.rawLoaded) setLoaded(state.rawLoaded);
    render();
  }

  function rememberProjects(folders) {
    if (!projectProfileStore) return;
    let changed = false;
    const next = { ...state.knownProjects };
    for (const [key, { row }] of folders) {
      const label = folderLabel(row, key);
      if (next[key]?.label !== label) {
        next[key] = { label, seenAt: Date.now() };
        changed = true;
      }
    }
    if (!changed) return;
    state.knownProjects = Object.fromEntries(Object.entries(next).sort((a, b) => b[1].seenAt - a[1].seenAt).slice(0, 200));
    projectProfileStore.saveKnown(state.knownProjects).catch(warnStorage);
  }

  async function assignProject(key, profileId) {
    if (!projectProfileStore) return;
    try {
      setAssignments(await projectProfileStore.assign(key, profileId));
      const label = state.knownProjects[key]?.label ?? key;
      const profile = state.loaded.config.profiles.find((p) => p.id === profileId);
      state.projectMessage = profile ? `${label} is in ${profile.label}.` : `${label} follows t3plus.json again.`;
    } catch (error) {
      state.projectMessage = `Could not save: ${error instanceof Error ? error.message : String(error)}`;
    }
    render();
  }

  function render() {
    state.imageUrl = resolveImageUrl();
    applyComposerTheme(doc, computeComposerTheme(state.settings, state.imageUrl));
    if (panel.element.isConnected) renderPanel();
    else panelStale = true;
    watcher.schedule();
  }

  function activeProfile() {
    return state.settings.sidebar.profiles ? resolveActiveProfile(state.loaded.config, state.view) : null;
  }

  function isMember(profile, key) {
    const thread = lastScan?.threads.find((t) => t.key === key) ?? null;
    return isProfileMember(profile, key, { thread, bot: Boolean(thread) && state.bots.some((b) => b.key === key) });
  }

  function findThreadRow(key) {
    return lastScan?.threads.find((t) => t.key === key && t.row.isConnected)?.row ?? null;
  }

  /**
   * Opens a thread through T3's own row, so T3's router and click handling
   * stay in charge. With no row on screen (an Assistant group stand-in), it
   * moves T3's router forward one entry, as a link click would.
   */
  function openThread(key, { navigate = false } = {}) {
    const row = findThreadRow(key);
    if (row) {
      row.click();
      return true;
    }
    if (!navigate) return false;
    routerNavigate(win, threadPath(key));
    return true;
  }

  /** Opens from a t3+ row: T3 would scroll the sidebar to the thread's own (hidden) row. */
  function openFromStandIn(open) {
    keepSidebarScroll(win, findSidebarInner(doc));
    open();
  }

  function rememberBots(bots) {
    let changed = false;
    const next = { ...state.knownBots };
    for (const bot of bots) {
      if (next[bot.key]?.title !== bot.thread.title) {
        next[bot.key] = { title: bot.thread.title, seenAt: Date.now() };
        changed = true;
      }
    }
    if (!changed) return;
    const keep = Object.entries(next)
      .sort((a, b) => b[1].seenAt - a[1].seenAt)
      .slice(0, BOT_LIMITS.maxKnownBots);
    state.knownBots = Object.fromEntries(keep);
    botStore.saveKnown(state.knownBots).catch(warnStorage);
  }

  /** Drops bots the feed no longer lists from the remembered ones. Their saved faces stay, in case they return. */
  function forgetGoneBots() {
    const entries = Object.entries(state.knownBots);
    const keep = entries.filter(([key]) => !isGoneBot(key));
    if (keep.length === entries.length) return;
    state.knownBots = Object.fromEntries(keep);
    botStore.saveKnown(state.knownBots).catch(warnStorage);
  }

  function syncSidebar() {
    const inner = findSidebarInner(doc);
    if (!inner) {
      lastScan = null;
      state.botMarker = state.loaded.config.botMarker;
      if (bar.element.isConnected) bar.element.remove();
      return;
    }
    const scan = scanSidebar(inner);
    lastScan = scan;
    rememberProjects(scan.folders);
    const { sidebar } = state.settings;

    const { bots, marker } = sidebar.bots
      ? classifyBotsWithFallback(scan, state.loaded.config.botMarker, routineMatcher(state.botFeed))
      : { bots: [], marker: state.loaded.config.botMarker };
    state.botMarker = marker;
    state.bots = bots;
    const shown = demoBots(bots);
    const routeKey = threadKeyFromPath(win.location.pathname);
    const plan =
      sidebar.bots && assistantGroup
        ? planAssistantGroup({ scan, group: assistantGroup, bots, feed: state.botFeed, knownBots: state.knownBots, marker, routeKey, assistantOpen: assistantHome.isOpen(), view: state.groupView })
        : null;
    state.group = plan;
    if (sidebar.bots) {
      // The Assistant's second line is its threads' summary (syncAssistantGroup, below), not a status line.
      decorateBotRows(doc, scan, shown, state.botPrefs, (key) => botSummaryText(state.botFeed, key, bots.find((bot) => bot.key === key)), {
        ownedSecondLine: new Set(plan ? [plan.header.key] : []),
      });
      rememberBots(bots);
    } else {
      clearBotDecoration(inner);
    }

    const activeBot = shown.find((bot) => bot.key === routeKey) ?? null;
    decorateBotBreadcrumb(doc, activeBot ? { ...activeBot, prefs: state.botPrefs[activeBot.key] } : null);
    syncHoverCards();
    const profile = activeProfile();
    const groupVisible = Boolean(plan) && isProfileMember(profile, plan.header.key, { thread: plan.header.thread, bot: true });
    const visibility = mergeGroupVisibility(
      computeProfileVisibility(scan, profile, {
        routeThreadKey: routeKey,
        botKeys: new Set(bots.map((b) => b.key)),
      }),
      plan,
      groupVisible,
    );
    applyProfileVisibility(inner, visibility);
    syncAssistantGroup({
      doc,
      list: plan ? findThreadList(inner, scan) : null,
      plan,
      visible: groupVisible,
      botPrefs: state.botPrefs,
      text: groupText,
      onToggle: actions.toggleAssistant,
      onToggleRoutines: actions.toggleRoutines,
      onOpen: (key) => openFromStandIn(() => openThread(key, { navigate: true })),
      onOpenAssistant: () => openFromStandIn(() => assistantHome.open()),
      routineVisible: (routine) => isProfileMember(profile, routine.key, { thread: routine.thread, bot: true }),
    });

    if (routeKey && routeKey !== lastRecordedThread && scan.threads.some((t) => t.key === routeKey)) {
      lastRecordedThread = routeKey;
      const activeId = profile?.id ?? ALL_PROFILE_ID;
      if (isMember(profile, routeKey) && state.view.lastThreadByProfile[activeId] !== routeKey) {
        state.view = { ...state.view, lastThreadByProfile: { ...state.view.lastThreadByProfile, [activeId]: routeKey } };
        profileViewStore.save(state.view).catch(warnStorage);
      }
    }

    const slot = sidebar.profiles ? findProfileBarSlot(inner) : null;
    if (!slot) {
      if (bar.element.isConnected) bar.element.remove();
      return;
    }
    if (bar.element.parentElement !== slot.parent || bar.element.nextElementSibling !== slot.before) {
      slot.parent.insertBefore(bar.element, slot.before);
    }
    bar.update({
      profiles: demoOn() ? state.loaded.config.profiles.map((p) => ({ ...p, label: demo.label("profile", p.label) })) : state.loaded.config.profiles,
      activeId: profile?.id ?? ALL_PROFILE_ID,
      source: state.loaded.source,
      diagnostic: state.loaded.diagnostic,
      errors: state.loaded.errors,
      emptyProfile: Boolean(profile) && visibility.visibleThreads === 0,
    });
  }

  /** Text for the rows t3+ draws itself, covered in screenshot mode like T3's own. */
  function groupText(kind, value) {
    return demoOn() ? demo.label(kind, value) : value;
  }

  /** Feeds the canvas dither renderer: the conversation pane, or the Settings preview on the Appearance page. */
  function syncDither() {
    const renderer = deps.backdropRenderer;
    if (!renderer) return;
    const g = state.settings.composerGradient;
    const theme = computeComposerTheme(state.settings, state.imageUrl);
    const pane = doc.querySelector(T3_SELECTORS.conversationArea) ?? doc.querySelector(`[${T3PLUS.backdropHostAttr}]`);
    const preview = panel.element.isConnected ? panel.element.querySelector(".t3plus-preview-pane") : null;
    const anchor = Number.parseFloat(doc.documentElement.style.getPropertyValue("--t3plus-composer-x"));
    // On the new-thread page the composer floats mid-pane: center the glow on it.
    let cy = null;
    const hero = findHero();
    if (pane && hero) {
      const card = hero.overlay.querySelector(T3_SELECTORS.composerSurface) ?? hero.stack;
      const p = pane.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      if (p.height > 0 && c.height > 0) cy = Math.max(0, Math.min(1.2, (c.top + c.height * 0.9 - p.top) / p.height));
    }
    renderer.update({
      mode: g.dither ? theme.mode : null,
      settings: state.settings,
      imageSrc: g.imageSource === "upload" && state.image ? state.image.dataUrl : state.imageUrl,
      host: pane ?? preview,
      cx: pane && Number.isFinite(anchor) ? anchor / 100 : 0.5,
      cy,
      wide: Boolean(pane && hero),
    });
  }

  function syncHoverCards() {
    if (!state.settings.sidebar.bots || !state.bots.length) return;
    decorateBotHoverCards(doc, new Map(demoBots(state.bots).map((b) => [b.thread.title.trim(), b])), state.botPrefs);
    demo.applyPopups();
  }

  // T3's hover card is a tooltip popup portaled to a direct child of <body>.
  // Small observers handle it right away (before paint), so the raw marker
  // never flashes; the main watcher's throttle is meant for streaming, not
  // for this. They watch only <body>'s own children and, inside each portal,
  // its subtree, never the app root, so streaming chat text costs nothing here.
  let popupObserver = null;
  let portalObserver = null;
  function watchPopups() {
    const body = doc.body;
    if (!body) return;
    const watched = new WeakSet();
    portalObserver = new win.MutationObserver(() => syncHoverCards());
    const watchPortals = () => {
      for (const el of body.children) {
        if (watched.has(el)) continue;
        watched.add(el);
        // The app root and t3+'s own nodes are not popups.
        if (el.id === "root" || el.hasAttribute(T3PLUS.ownedAttr) || el.querySelector(`[data-workspace-area], ${T3_SELECTORS.sidebarWrapper}`)) continue;
        portalObserver.observe(el, { childList: true, subtree: true, characterData: true });
      }
    };
    popupObserver = new win.MutationObserver(() => {
      watchPortals();
      syncHoverCards();
    });
    popupObserver.observe(body, { childList: true });
    watchPortals();
  }

  /** T3's draft hero: the composer overlay fills the pane instead of docking at the bottom. */
  function findHero() {
    const overlay = doc.querySelector(T3_SELECTORS.composerOverlay);
    if (!overlay || !T3_SELECTORS.heroOverlayClasses.some((c) => overlay.classList.contains(c))) return null;
    const stack = overlay.querySelector(T3_SELECTORS.composerStack);
    return stack ? { overlay, stack } : null;
  }

  const setRootVar = (name, value) => {
    if (doc.documentElement.style.getPropertyValue(name) !== value) doc.documentElement.style.setProperty(name, value);
  };

  // The new-thread layout variables sit on the element that reads them: the hero
  // top on T3's composer overlay (its padding), the width and height on the home
  // cards. content.css registers them as non-inherited, so a change restyles that
  // one element, not the ~1,500 nodes under it. On <html> every change restyled
  // the whole page; they change as the page settles and with the window size.
  const HERO_VARS = ["--t3plus-hero-top"];
  function clearHeroOverlays(keep = null) {
    for (const el of doc.querySelectorAll(`[${T3PLUS.heroAttr}]`)) {
      if (el === keep) continue;
      el.removeAttribute(T3PLUS.heroAttr);
      for (const name of HERO_VARS) el.style.removeProperty(name);
    }
  }

  function syncHome() {
    const hero = state.settings.home.widgets ? findHero() : null;
    if (!hero) {
      if (home.element.isConnected) home.element.remove();
      doc.documentElement.removeAttribute(T3PLUS.homeAttr);
      clearHeroOverlays();
      return;
    }
    if (home.element.parentElement !== hero.stack) hero.stack.append(home.element);
    if (!doc.documentElement.hasAttribute(T3PLUS.homeAttr)) doc.documentElement.setAttribute(T3PLUS.homeAttr, "");
    clearHeroOverlays(hero.overlay);
    if (!hero.overlay.hasAttribute(T3PLUS.heroAttr)) hero.overlay.setAttribute(T3PLUS.heroAttr, "");
    const setHeroVar = (name, value, el = hero.overlay) => {
      if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
    };
    const pane = doc.querySelector(T3_SELECTORS.conversationArea) ?? hero.overlay;
    const p = pane.getBoundingClientRect();
    const s = hero.stack.getBoundingClientRect();
    // Every read that does not depend on the card width comes before the first write,
    // so the check forces one layout, not three.
    const overlayHeight = hero.overlay.clientHeight;
    const above = hero.stack.querySelector(":scope > .absolute.bottom-full")?.offsetHeight ?? 84;
    if (p.width > 0) {
      // Centered on the composer (T3 shifts it when the details card is open), but
      // never wider than the room on its narrower side, so it stays inside the pane.
      const center = s.left + s.width / 2;
      const room = 2 * Math.min(center - p.left, p.left + p.width - center) - 48;
      setHeroVar("--t3plus-home-width", `${Math.round(Math.max(0, Math.min(s.width, room)))}px`, home.element);
    }
    // Place the whole hero block (headline, composer, widgets) just above the
    // pane's middle: 45% of the spare height above it, 55% below, so the top
    // has room and the bottom is not left empty. It scales with the screen;
    // the widgets stay clear of the bottom edge.
    if (overlayHeight > 0) {
      const free = overlayHeight - (above + s.height + 16 + home.element.scrollHeight);
      const top = Math.max(24, Math.min(free - 24, free * 0.45));
      setHeroVar("--t3plus-hero-top", `${Math.round(top + above)}px`);
    }
    if (p.height > 0) setHeroVar("--t3plus-home-max-height", `${Math.round(Math.max(160, p.top + p.height - s.top - s.height - 40))}px`, home.element);
    maybeRefreshHome();
    home.update({ feed: state.homeFeed, profile: activeProfile() });
  }

  // Screenshot mode: a read-only cover over T3's visible text (demoMode.js): stand-in thread
  // titles, projects, branches, machines, profiles, bot names and message
  // text. Toggled in Settings -> t3+ or with Alt+Shift+D.
  const demo = createDemoMode(doc);
  const demoOn = () => state.settings.demo.enabled;
  const demoBots = (bots) => (demoOn() ? bots.map((b) => ({ ...b, titleLabel: demo.label("bot", b.titleLabel || "Bot") })) : bots);
  let demoPrune = 0;
  function syncDemo() {
    const on = demoOn();
    doc.documentElement.toggleAttribute(T3PLUS.demoAttr, on);
    if (on) {
      demo.apply({ sidebarInner: findSidebarInner(doc) });
      if ((demoPrune += 1) % 50 === 0) demo.prune();
    } else if (demo.active) demo.restore();
  }
  function onDemoKey(event) {
    if (event.code !== "KeyD" || !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    actions.setDemo(!demoOn());
  }

  // When T3's thread details show "Usage limits", t3+ replaces its rows with
  // the pool chart of the provider in the composer (Codex or Claude), the same
  // card as on the home page. On the new-thread page the section is hidden by
  // CSS, because the widgets below the composer already show both pools.
  function syncThreadDetails() {
    const card = doc.querySelector(T3_SELECTORS.threadDetailsCard);
    const section = card?.querySelector(T3_SELECTORS.threadDetailsUsage) ?? null;
    // On the new-thread page the section is hidden (usageHiddenAttr). CSS keyed
    // it on <html>'s home attribute before, and each page switch then restyled
    // every element with an aria-label (the whole sidebar).
    const onHome = doc.documentElement.hasAttribute(T3PLUS.homeAttr);
    for (const old of doc.querySelectorAll(`[${T3PLUS.usageHiddenAttr}]`)) if (old !== section || !onHome) old.removeAttribute(T3PLUS.usageHiddenAttr);
    if (section && onHome && !section.hasAttribute(T3PLUS.usageHiddenAttr)) section.setAttribute(T3PLUS.usageHiddenAttr, "");
    const picker = doc.querySelector(T3_SELECTORS.modelPicker);
    const kind = providerKind(picker?.getAttribute("aria-label") ?? picker?.textContent);
    const show = Boolean(section && kind && state.settings.home.widgets && !onHome);
    for (const old of doc.querySelectorAll(`[${T3PLUS.detailsPoolAttr}]`)) {
      if (old !== section || !show) old.removeAttribute(T3PLUS.detailsPoolAttr);
    }
    if (!show) {
      if (detailsPool.element.isConnected) detailsPool.element.remove();
      return;
    }
    if (detailsPool.element.parentElement !== section || section.lastElementChild !== detailsPool.element) section.append(detailsPool.element);
    if (section.getAttribute(T3PLUS.detailsPoolAttr) !== kind) section.setAttribute(T3PLUS.detailsPoolAttr, kind);
    maybeRefreshHome();
    detailsPool.update({ feed: state.homeFeed, kind });
  }

  // The home feed is read only while its widgets are on screen (the new-thread
  // page, or the pool card in thread details): on arrival when the copy is
  // older than one poll, every poll while they stay, and when the tab comes back.
  let homeLoading = false;
  let lastHomeFetch = -Infinity;
  const nowMs = () => win.performance?.now?.() ?? Date.now();
  const homeFeedWanted = () => Boolean(deps.homeFeed) && state.settings.home.widgets && Boolean(findHero() || detailsPool.element.isConnected);
  function maybeRefreshHome() {
    if (!homeLoading && (!state.homeFeed || nowMs() - lastHomeFetch > HOME_FEED_POLL_MS) && homeFeedWanted()) refreshHomeFeed();
  }
  /** Callers check homeFeedWanted() first. */
  async function refreshHomeFeed() {
    homeLoading = true;
    lastHomeFetch = nowMs();
    try {
      const next = await deps.homeFeed.load().catch(() => null);
      if (next) state.homeFeed = next;
    } finally {
      homeLoading = false;
    }
    watcher.schedule();
  }

  // Compact sidebar header: t3+ marks T3's logo row (the "T3 Code home" link's
  // own wrapper, see findLogoRow) and CSS hides it; while the sidebar is open in
  // a chat, CSS also moves T3's own fixed sidebar control ([data-sidebar-control])
  // to the header, right before the breadcrumbs. Nothing is moved in the DOM: T3 keeps its button,
  // its shortcut and its collapsed layout.
  let sidebarResize = null;
  let sidebarObserved = null;
  const HEADER_GRACE_MS = 400;
  let headerGoneSince = null;
  let headerRecheck = null;
  function syncCompactHeader() {
    const root = doc.documentElement;
    const on = state.settings.sidebar.compactHeader;
    if (root.hasAttribute(T3PLUS.compactAttr) !== on) root.toggleAttribute(T3PLUS.compactAttr, on);
    if (root.hasAttribute(T3PLUS.titleFirstAttr) !== state.settings.sidebar.titleFirst) root.toggleAttribute(T3PLUS.titleFirstAttr, state.settings.sidebar.titleFirst);
    const logoRows = new Set([...doc.querySelectorAll(T3_SELECTORS.sidebarInner)].map(findLogoRow).filter(Boolean));
    for (const el of doc.querySelectorAll(`[${T3PLUS.logoRowAttr}]`)) if (!logoRows.has(el)) el.removeAttribute(T3PLUS.logoRowAttr);
    for (const el of logoRows) if (!el.hasAttribute(T3PLUS.logoRowAttr)) el.setAttribute(T3PLUS.logoRowAttr, "");
    const wrapper = doc.querySelector(T3_SELECTORS.sidebarWrapper);
    const inner = findSidebarInner(doc) ?? doc.querySelector(T3_SELECTORS.sidebarInner);
    const right = inner?.getBoundingClientRect().right ?? 0;
    const wanted = on && wrapper?.getAttribute("data-sidebar-state") === "expanded" && right > 40;
    let inHeader = wanted && Boolean(doc.querySelector(T3_SELECTORS.chatHeader) && doc.querySelector(T3_SELECTORS.sidebarControl));
    // T3 drops its chat header for a moment while it swaps pages. The control
    // stays put unless the header is still gone 400 ms later: toggling this
    // attribute on <html> restyles the page, twice per thread switch.
    if (wanted && !inHeader && root.hasAttribute(T3PLUS.controlInHeaderAttr)) {
      headerGoneSince ??= nowMs();
      if (nowMs() - headerGoneSince < HEADER_GRACE_MS) {
        inHeader = true;
        headerRecheck ??= win.setTimeout(() => { headerRecheck = null; watcher.schedule(); }, HEADER_GRACE_MS + 50);
      }
    } else headerGoneSince = null;
    if (root.hasAttribute(T3PLUS.controlInHeaderAttr) !== inHeader) root.toggleAttribute(T3PLUS.controlInHeaderAttr, inHeader);
    if (inHeader) setRootVar("--t3plus-sidebar-right", `${Math.round(right)}px`);
    // Dragging the sidebar wider changes no DOM we watch: follow its size.
    if (inner && inner !== sidebarObserved && win.ResizeObserver) {
      sidebarResize?.disconnect();
      sidebarResize = new win.ResizeObserver(() => watcher.schedule());
      sidebarResize.observe(inner);
      sidebarObserved = inner;
    }
  }

  // An owned "t3+" entry after Appearance in T3's Settings sidebar. Opening it
  // is a view mode (see settingsSection.js); it closes on any T3 settings link
  // or when the path changes.
  const settingsNav = createSettingsNavItem(doc, () => {
    settingsOpenAt = win.location.pathname;
    checkDom();
    doc.querySelector(T3_SELECTORS.settingsPageScroll)?.scrollTo?.(0, 0);
  });
  let settingsOpenAt = null;
  let openedFromHash = false;
  function onSettingsClick(event) {
    const link = event.target?.closest?.(T3_SELECTORS.settingsSectionLink);
    if (!link || link.hasAttribute(T3PLUS.ownedAttr) || settingsOpenAt === null) return;
    settingsOpenAt = null;
    syncSettingsSection();
  }
  function syncSettingsSection() {
    const path = win.location.pathname;
    if (settingsOpenAt !== null && settingsOpenAt !== path) settingsOpenAt = null;
    const anchor = SETTINGS_ROUTE.test(path) ? findSettingsNavAnchor(doc) : null;
    // Opened from the toolbar icon (…/settings/appearance#t3plus): show t3+ once.
    if (anchor && !openedFromHash && win.location.hash === "#t3plus") {
      openedFromHash = true;
      settingsOpenAt = path;
    }
    let container = null;
    if (anchor) {
      settingsNav.mount(anchor);
      if (settingsOpenAt !== null) container = findSettingsPage(doc);
    } else {
      if (settingsNav.element.isConnected) settingsNav.element.remove();
      settingsOpenAt = null;
      // Older T3 without the settings nav hook: the panel stays under Appearance.
      container = findAppearanceContainer(doc, path);
    }
    const open = Boolean(anchor && container);
    settingsNav.setActive(open);
    doc.documentElement.toggleAttribute(T3PLUS.settingsAttr, open);
    if (container) {
      ensurePanelMounted(container, panel.element);
      if (panelStale) renderPanel();
    } else if (panel.element.isConnected) panel.element.remove();
  }

  function checkDom() {
    // After the extension reloads, this old copy loses its chrome APIs. Bow out
    // so it does not fight the fresh copy over the panel.
    if (deps.isAlive && !deps.isAlive()) {
      api.stop();
      return;
    }
    heroShown = Boolean(findHero());
    syncSettingsSection();
    const result = syncComposerSurfaces(doc, state.settings.glass.enabled);
    syncGlassMaterial(doc, win);
    syncBackdropHosts(doc, state.settings.composerGradient.enabled);
    if (result.orphanEditors > 0 && !warnedOrphans) {
      warnedOrphans = true;
      win.console?.warn?.("t3+: found a composer editor without T3's surface/body hooks. Update src/config.js selectors.");
    }
    syncSidebar();
    if (state.group) assistantHome.sync();
    else assistantHome.stop();
    syncCompactHeader();
    syncHome();
    syncThreadDetails();
    floatingPreview.sync();
    draftDetails.sync();
    usageDither.sync();
    syncDemo();
    // Last: the glow is measured from the composer, which the steps above can
    // move (the home widgets lay the new-thread hero out top-down, and the
    // details card shifts it sideways). Measuring first placed the glow where
    // the composer was a moment before, then moved it on the next check.
    syncBackdropAnchor(doc);
    syncDither();
  }

  // Preview changes (slider drags, color picking) repaint without writing storage.
  function preview(update) {
    state.settings = update(state.settings);
    render();
  }
  const gradient = (patch) => (s) => ({ ...s, composerGradient: { ...s.composerGradient, ...patch } });
  const glass = (patch) => (s) => ({ ...s, glass: { ...s.glass, ...patch } });

  // Saves run one at a time and always write the latest local state, so quick
  // successive changes (toggle, then mode) cannot overwrite each other. A
  // failed save is logged; callers that await persist() still see it reject.
  let saveQueue = Promise.resolve();
  let pendingSaves = 0;
  function persist(update, message = "") {
    preview(update);
    pendingSaves += 1;
    saveQueue = saveQueue
      .catch(() => {}) // an earlier failed save (already logged) does not stop this one
      .then(() => settingsStore.save(state.settings))
      .finally(() => {
        pendingSaves -= 1;
      })
      .then(() => {
        state.message = message;
        render();
      });
    saveQueue.catch(warnStorage);
    return saveQueue;
  }

  // Writes of the local override from this tab; their storage echo is ignored.
  let ownLocalWrites = 0;
  async function saveLocal(patch) {
    ownLocalWrites += 1;
    try {
      state.local = await configProvider.saveLocal(patch);
    } finally {
      ownLocalWrites -= 1;
    }
  }

  async function reloadConfig({ refresh = true, message = "" } = {}) {
    setLoaded(await configProvider.load({ refresh }));
    state.local = await configProvider.readLocal();
    state.configMessage = message;
    render();
    watcher.flush();
  }

  const actions = {
    /** Moves a project into a profile (null: back to what t3plus.json says). */
    setProjectProfile: (key, profileId) => assignProject(key, profileId),
    setEnabled: (enabled) => persist(gradient({ enabled })),
    setMode: (mode) => persist(gradient({ mode })),
    previewAccent: (accent) => preview(gradient({ accent })),
    setAccent: (accent) => persist(gradient({ accent })),
    previewIntensity: (intensity) => preview(gradient({ intensity })),
    setIntensity: (intensity) => persist(gradient({ intensity })),
    setDither: (dither) => persist(gradient({ dither })),
    setDitherSize: (ditherSize) => persist(gradient({ ditherSize })),
    setDitherStyle: (ditherStyle) => persist(gradient({ ditherStyle })),
    setLook: (look) => persist(gradient(look === "smooth" ? { dither: false } : { dither: true, ditherStyle: look })),
    setImageSource: (imageSource) => {
      if (!IMAGE_SOURCES.includes(imageSource) || (imageSource === "upload" && !state.image)) return;
      return persist(gradient({ imageSource }));
    },
    setGlass: (enabled) => persist(glass({ enabled })),
    previewGlassStrength: (strength) => preview(glass({ strength })),
    setGlassStrength: (strength) => persist(glass({ strength })),
    setSidebarFeature: (name, on) => persist((s) => ({ ...s, sidebar: { ...s.sidebar, [name]: on } })),
    setHomeWidgets: (on) => persist((s) => ({ ...s, home: { ...s.home, widgets: on } })),
    setDemo: (on) => persist((s) => ({ ...s, demo: { ...s.demo, enabled: on } })),
    async chooseImage(file) {
      state.message = "Preparing image…";
      render();
      try {
        const record = await prepareImage(file);
        state.image = await imageStore.save(record);
        await persist(gradient({ imageSource: "upload" }), `Saved ${state.image.name} in this browser.`);
      } catch (error) {
        state.message = error instanceof Error ? error.message : "Could not use that image.";
        render();
      }
    },
    async removeImage() {
      await imageStore.remove();
      state.image = null;
      await persist(gradient(state.settings.composerGradient.imageSource === "upload" ? { imageSource: "sample" } : {}), "Removed the uploaded image.");
    },
    async exportSettings() {
      if (!deps.backup) return;
      try {
        const data = await deps.backup.export();
        const blob = new win.Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
        const url = win.URL.createObjectURL(blob);
        const link = doc.createElement("a");
        link.href = url;
        link.download = `t3plus-settings-${new Date().toISOString().slice(0, 10)}.json`;
        doc.body.append(link);
        link.click();
        link.remove();
        win.setTimeout(() => win.URL.revokeObjectURL(url), 5000);
        state.message = "Exported your t3+ settings.";
      } catch (error) {
        state.message = error instanceof Error ? error.message : "Could not export.";
      }
      render();
    },
    async importSettings(file) {
      if (!deps.backup) return;
      try {
        const keys = await deps.backup.import(JSON.parse(await file.text()));
        // The stores follow storage changes, so every open T3 tab updates by itself.
        state.message = `Restored ${keys.length} saved setting${keys.length === 1 ? "" : "s"} from ${file.name}.`;
      } catch (error) {
        state.message = error instanceof SyntaxError ? "That file is not valid JSON." : error instanceof Error ? error.message : "Could not import.";
      }
      render();
    },
    async reset() {
      await saveQueue.catch(() => {}); // wait for pending saves; a failure was already logged
      state.settings = await settingsStore.reset();
      state.message = "t3+ appearance reset.";
      render();
    },

    async selectProfile(id) {
      const exists = id === ALL_PROFILE_ID || state.loaded.config.profiles.some((p) => p.id === id);
      if (!exists) return;
      const routeKey = threadKeyFromPath(win.location.pathname);
      const profile = id === ALL_PROFILE_ID ? null : state.loaded.config.profiles.find((p) => p.id === id);
      const target = threadToRestore({
        profileId: id,
        view: state.view,
        currentThreadKey: routeKey,
        isMember: (key) => isMember(profile, key),
        isAvailable: (key) => findThreadRow(key) !== null,
      });
      state.view = { ...state.view, activeProfileId: id };
      lastRecordedThread = routeKey; // switching tabs is not "opening" the current thread under the new tab
      watcher.flush();
      if (target) openThread(target);
      await profileViewStore.save(state.view);
    },
    refreshConfig: () => reloadConfig({ refresh: true, message: "Reloaded." }),

    toggleAssistant() {
      state.groupView = { ...state.groupView, assistant: !state.groupView.assistant };
      watcher.flush();
      groupViewStore.save(state.groupView).catch(warnStorage);
    },
    toggleRoutines() {
      state.groupView = { ...state.groupView, routines: !state.groupView.routines };
      watcher.flush();
      groupViewStore.save(state.groupView).catch(warnStorage);
    },
    async setConfigSource(use) {
      await saveLocal({ use });
      await reloadConfig({ refresh: true });
    },
    async saveLocalConfig(text) {
      const parsed = parseT3PlusConfigText(text);
      if (!parsed.parsed) {
        state.configMessage = `Not saved. ${parsed.errors[0]}`;
        render();
        return;
      }
      await saveLocal({ text });
      const note = parsed.errors.length ? ` ${parsed.errors.length} warning(s) listed above.` : "";
      await reloadConfig({ refresh: false, message: `Saved the local override.${note}` });
    },

    async updateBot(key, patch) {
      try {
        state.botPrefs = await botStore.update(key, patch);
        state.botMessage = "";
      } catch (error) {
        state.botMessage = error instanceof Error ? error.message : "Could not save that bot setting.";
      }
      render();
    },
    async forgetBot(key) {
      state.botPrefs = await botStore.forget(key);
      const { [key]: _removed, ...rest } = state.knownBots;
      state.knownBots = rest;
      state.botMessage = "Forgot that bot's settings.";
      render();
    },
  };

  function savedAssistantThread(withRoutines) {
    const key = threadKeyFromPath(win.location.pathname);
    if (!key || !assistantGroup?.projectId) return null;
    const environmentId = state.botFeed?.environmentId;
    if (environmentId && !key.startsWith(`${environmentId}:`)) return null;
    const id = threadIdFromKey(key);
    const entry = state.botFeed?.threads?.get(id) ?? (withRoutines ? state.botFeed?.entries?.get(id) : null) ?? null;
    return entry?.projectId === assistantGroup.projectId
      ? { environmentId: environmentId ?? key.slice(0, key.indexOf(":")), threadId: id }
      : null;
  }
  const panel = createAppearancePanel(doc, actions, { assetUrl });
  const home = createHomeView(doc);
  const detailsPool = createHomeView(doc, { variant: "pool" });
  const draftDetails = createDraftDetails({
    win, doc, now: nowMs, schedule: () => watcher.schedule(),
    feeds: { tasks: deps.tasksFeed, calendar: deps.calendarFeed },
    assistant: { projectId: assistantGroup?.projectId, environmentId: () => state.botFeed?.environmentId },
    // Saved one-off threads of the Assistant's project: the widgets show there.
    savedAssistant: () => savedAssistantThread(false),
    homeRect: () => (home.element.isConnected ? home.element.getBoundingClientRect() : null),
    // A task's agent thread lives in the Assistant's environment.
    openThread: (threadId) => {
      const environmentId = state.botFeed?.environmentId;
      if (environmentId) openFromStandIn(() => openThread(`${environmentId}:${threadId}`, { navigate: true }));
    },
    threadStatus: (threadId) => {
      const environmentId = state.botFeed?.environmentId;
      const thread = environmentId ? lastScan?.threads.find((t) => t.key === `${environmentId}:${threadId}`) : null;
      if (!thread) return null;
      const status = parseRowStatus(thread.ariaLabel, thread.title);
      return status === "attention" ? requestKind(thread) ?? status : status;
    },
    // floatingPreview syncs first in checkDom, so its strip is measured.
    previewDock: (card) => floatingPreview.dockLimit(card),
  });
  const usageDither = createUsageDither(doc);
  const assistantHome = createAssistantHome({
    win,
    doc,
    group: assistantGroup,
    environmentId: () => state.botFeed?.environmentId ?? null,
    projectTitle: () => (state.botFeed?.assistant?.projectId === assistantGroup?.projectId ? state.botFeed.assistant.title : ""),
  });
  const floatingPreview = createFloatingPreview({ win, doc });

  const bar = createProfileBar(doc, actions);
  // Streaming chat text lands inside T3's message list, which holds nothing
  // t3+ decorates or measures: those mutations never schedule a check.
  let timeline = null;
  let timelineLookup = -Infinity;
  const isNoise = (node, record) => {
    // Class changes are watched only for the composer overlay (see isUrgent)
    // and a bot's title, whose state classes the shown name copies.
    if (record?.type === "attributes" && record.attributeName === "class") return !node.matches?.(T3_SELECTORS.composerOverlay) && !node.hasAttribute?.(T3PLUS.botTitleAttr);
    if (demoOn()) return false; // screenshot mode covers message text too
    if (!timeline?.isConnected) {
      // Look it up again at most every 250 ms (pages without a chat have none).
      const t = win.performance?.now?.() ?? Date.now();
      if (t - timelineLookup < 250) return false;
      timelineLookup = t;
      timeline = doc.querySelector(T3_SELECTORS.messageList);
    }
    return Boolean(timeline && timeline !== node && timeline.contains(node));
  };
  // Switching between the new-thread page and a thread moves T3's composer
  // (a new overlay, or its hero class flipping). The glow and the home
  // cards follow in the same frame instead of after the throttle: route events
  // do not always reach the content script, and T3 may move the composer
  // after the route changes.
  // Usage limits appearing on the new-thread page are hidden before paint.
  const unmarkedUsage = `${T3_SELECTORS.threadDetailsCard} ${T3_SELECTORS.threadDetailsUsage}:not([${T3PLUS.usageHiddenAttr}])`;
  const isUrgent = () =>
    Boolean(findHero()) !== heroShown ||
    (doc.documentElement.hasAttribute(T3PLUS.homeAttr) && Boolean(doc.querySelector(unmarkedUsage)));
  const watcher = createDomWatcher({ win, doc, check: checkDom, throttleMs: deps.throttleMs ?? DOM_CHECK_THROTTLE_MS, isNoise, isUrgent,
    attributeFilter: [...DRAFT_DETAILS_ATTRIBUTES, "class", T3_SELECTORS.detailsPanelAttr],
  });

  let feedTimer = null;
  async function refreshBotFeed() {
    if (!deps.botFeed || !state.settings.sidebar.bots) return;
    const next = await deps.botFeed.load().catch(() => null);
    if (!next && state.botFeed) return;
    state.botFeed = next;
    forgetGoneBots();
    render();
  }

  /** The feed is read while bots are on screen, or the Assistant group is (its stand-ins and counts). */
  const botFeedWanted = () => state.bots.length > 0 || Boolean(state.group);

  const onVisibility = () => {
    if (doc.visibilityState !== "visible") return;
    if (configProvider.isStale(state.loaded)) reloadConfig({ refresh: true }).catch(warnStorage);
    if (botFeedWanted()) refreshBotFeed();
    if (homeFeedWanted()) refreshHomeFeed();
    watcher.schedule();
  };

  const api = {
    state,
    panel,
    bar,
    watcher,
    actions,
    async start() {
      // A copy orphaned by an extension reload may have left its UI behind.
      doc.getElementById(panel.element.id)?.remove();
      doc.getElementById(bar.element.id)?.remove();
      for (const old of doc.querySelectorAll(`[${T3PLUS.settingsNavAttr}]`)) old.closest("li")?.remove();
      doc.addEventListener("click", onSettingsClick, true);
      unsubscribers.push(() => doc.removeEventListener("click", onSettingsClick, true));
      doc.addEventListener("keydown", onDemoKey, true);
      unsubscribers.push(() => doc.removeEventListener("keydown", onDemoKey, true));
      const [settings, image, view, botPrefs, knownBots, local, groupView] = await Promise.all([
        settingsStore.load(),
        imageStore.load(),
        profileViewStore.load(),
        botStore.load(),
        botStore.loadKnown(),
        configProvider.readLocal(),
        groupViewStore.load(),
      ]);
      Object.assign(state, { settings, image, view, botPrefs, knownBots, local, groupView });
      if (projectProfileStore) {
        const [assignments, knownProjects] = await Promise.all([projectProfileStore.load(), projectProfileStore.loadKnown()]);
        Object.assign(state, { projectAssignments: assignments, knownProjects });
        unsubscribers.push(
          projectProfileStore.subscribe((next) => setAssignments(next)),
          projectProfileStore.subscribeKnown((next) => {
            state.knownProjects = next;
            if (panel.element.isConnected) renderPanel();
          }),
        );
        const folderMenu = createFolderProfileMenu({
          doc,
          win,
          choices: (key) => projectProfileChoices(state.loaded.config, key),
          onChoose: (key, profileId) => assignProject(key, profileId),
        });
        unsubscribers.push(() => folderMenu.stop());
      }
      // Paint from the cached server copy first; refresh from the network right after.
      setLoaded(await configProvider.load({ refresh: false }));
      unsubscribers.push(
        // Other tabs (or this one) saving keeps every open T3 tab in sync.
        settingsStore.subscribe((next) => {
          // While this tab is saving, its local state is newer than the echo.
          if (pendingSaves > 0) return;
          state.settings = next;
          render();
        }),
        imageStore.subscribe((next) => {
          state.image = next;
          render();
        }),
        profileViewStore.subscribe((next) => {
          state.view = next;
          render();
        }),
        botStore.subscribe((next) => {
          state.botPrefs = next;
          render();
        }),
        groupViewStore.subscribe((next) => {
          if (next.assistant === state.groupView.assistant) return;
          state.groupView = next;
          watcher.schedule();
        }),
        botStore.subscribeKnown((next) => {
          state.knownBots = next;
          render();
        }),
        configProvider.subscribeLocal((value) => {
          // This tab's own write already reloaded; only follow other tabs.
          if (ownLocalWrites > 0 || (value?.use === state.local.use && value?.text === state.local.text)) return;
          reloadConfig({ refresh: false }).catch(warnStorage);
        }),
      );
      const materialObserver = new win.MutationObserver(() => watcher.schedule());
      materialObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "data-theme-id", "style"] });
      unsubscribers.push(() => materialObserver.disconnect());
      for (const query of ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) {
        const media = win.matchMedia?.(query);
        const onMaterialPreference = () => watcher.schedule();
        media?.addEventListener?.("change", onMaterialPreference);
        unsubscribers.push(() => media?.removeEventListener?.("change", onMaterialPreference));
      }
      doc.addEventListener("visibilitychange", onVisibility);
      unsubscribers.push(() => doc.removeEventListener("visibilitychange", onVisibility));
      const onResize = () => watcher.schedule();
      win.addEventListener?.("resize", onResize, { passive: true });
      unsubscribers.push(() => win.removeEventListener?.("resize", onResize));
      if (deps.botFeed) {
        state.botFeed = await deps.botFeed.readCache().catch(() => null);
        feedTimer = win.setInterval(() => {
          if (doc.visibilityState !== "hidden" && botFeedWanted()) refreshBotFeed();
        }, BOT_FEED_POLL_MS);
        unsubscribers.push(() => win.clearInterval(feedTimer));
        refreshBotFeed();
      }
      if (deps.homeFeed) {
        state.homeFeed = await deps.homeFeed.readCache().catch(() => null);
        const homeTimer = win.setInterval(() => {
          if (doc.visibilityState !== "hidden" && homeFeedWanted()) refreshHomeFeed();
        }, HOME_FEED_POLL_MS);
        unsubscribers.push(() => win.clearInterval(homeTimer));
      }
      draftDetails.start();
      watchPopups();
      unsubscribers.push(() => {
        popupObserver?.disconnect();
        portalObserver?.disconnect();
      });
      floatingPreview.start();
      watcher.start();
      render();
      if (state.loaded.source === "cache") reloadConfig({ refresh: true }).catch(warnStorage);
    },
    stop() {
      watcher.stop();
      floatingPreview.stop();
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      panel.element.remove();
      settingsNav.element.remove();
      bar.element.remove();
      home.element.remove();
      home.destroy();
      detailsPool.element.remove();
      detailsPool.destroy();
      draftDetails.stop();
      assistantHome.stop();
      usageDither.clear();
      for (const el of doc.querySelectorAll(`[${T3PLUS.detailsPoolAttr}]`)) el.removeAttribute(T3PLUS.detailsPoolAttr);
      sidebarResize?.disconnect();
      doc.documentElement.removeAttribute(T3PLUS.compactAttr);
      doc.documentElement.removeAttribute(T3PLUS.titleFirstAttr);
      demo.restore();
      doc.documentElement.removeAttribute(T3PLUS.demoAttr);
      doc.documentElement.removeAttribute(T3PLUS.settingsAttr);
      doc.documentElement.removeAttribute(T3PLUS.controlInHeaderAttr);
      if (headerRecheck !== null) win.clearTimeout(headerRecheck);
      headerRecheck = null;
      doc.documentElement.removeAttribute(T3PLUS.homeAttr);
      clearHeroOverlays();
      for (const el of doc.querySelectorAll(`[${T3PLUS.usageHiddenAttr}]`)) el.removeAttribute(T3PLUS.usageHiddenAttr);
      clearProfileVisibility(doc.documentElement);
      clearAssistantGroup(doc.documentElement);
      clearBotDecoration(doc.documentElement);
      syncComposerSurfaces(doc, false);
      clearGlassMaterial(doc);
      syncBackdropHosts(doc, false);
      deps.backdropRenderer?.clear();
      const cleared = [...Object.keys(computeComposerTheme(state.settings, null).vars), "--t3plus-composer-x"].map((name) => [name, null]);
      applyComposerTheme(doc, { mode: null, glass: false, vars: Object.fromEntries(cleared) });
      if (objectUrl) win.URL.revokeObjectURL(objectUrl);
      objectUrl = null;
      objectUrlFor = null;
    },
  };
  return api;
}
