import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantHome, findProjectDraft, greetingFor, keepSidebarScroll } from "../src/assistantHome.js";
import { createDom } from "./helpers.js";

const DRAFTS = "t3code:composer-drafts:v1";
const GROUP = { projectId: "p-home", ownerName: "Sam" };

// T3's draft hero (DraftHeroHeadline.tsx / DraftHeroProjectHeading.tsx) and the composer.
const hero = (project, text = "") => `
  <div data-chat-composer-overlay="true" class="flex items-center">
    <div class="mx-auto"><div class="group/draft-hero relative w-full" data-inline="true">
      <h1 class="flex w-full text-2xl"><span>What should we build in</span>
        <span><button type="button" data-draft-project-trigger=""><span>${project}</span></button></span></h1>
    </div><p id="scratch">or start without a project</p></div>
    <div data-chat-composer-stack="true"><div data-testid="composer-editor" contenteditable="true">${text}</div></div>
  </div>`;

function home(path, html, drafts = null) {
  const dom = createDom(path, html);
  if (drafts) dom.window.localStorage.setItem(DRAFTS, JSON.stringify({ version: 1, state: { draftThreadsByThreadKey: drafts } }));
  const view = createAssistantHome({
    win: dom.window,
    doc: dom.window.document,
    group: GROUP,
    environmentId: () => "env1",
    projectTitle: () => "home",
    now: () => new Date(2026, 10, 17, 19, 30),
  });
  return { dom, doc: dom.window.document, view };
}

test("greeting follows the local hour", () => {
  const at = (h) => greetingFor(new Date(2026, 10, 17, h), "Sam");
  assert.deepEqual([at(4), at(5), at(11), at(12), at(16), at(17), at(23)], [
    "Good evening, Sam", "Good morning, Sam", "Good morning, Sam", "Good afternoon, Sam",
    "Good afternoon, Sam", "Good evening, Sam", "Good evening, Sam",
  ]);
  assert.equal(greetingFor(new Date(2026, 10, 17, 9)), "Good morning");
});

test("findProjectDraft reads T3's unsent draft for the project and nothing else", () => {
  const store = (drafts) => ({ getItem: () => JSON.stringify({ state: { draftThreadsByThreadKey: drafts } }) });
  const drafts = {
    sent: { environmentId: "env1", projectId: "p-home", promotedTo: { threadId: "t" } },
    away: { environmentId: "env2", projectId: "p-home" },
    mine: { environmentId: "env1", projectId: "p-home" },
  };
  assert.equal(findProjectDraft(store(drafts), { projectId: "p-home", environmentId: "env1" }), "mine");
  assert.equal(findProjectDraft(store({ sent: drafts.sent }), { projectId: "p-home" }), null, "a sent draft is a thread now");
  assert.equal(findProjectDraft({ getItem: () => "{not json" }, { projectId: "p-home" }), null);
  assert.equal(findProjectDraft(null, { projectId: "p-home" }), null);
  assert.equal(findProjectDraft(store(drafts), { projectId: null }), null);
});

test("the Assistant's draft greets the owner; other drafts keep T3's headline", () => {
  const { doc, view } = home("/draft/d1", hero("home"), { d1: { environmentId: "env1", projectId: "p-home", threadId: "t1" } });
  view.sync();
  const h1 = doc.querySelector("h1");
  const greeting = doc.querySelector(".t3plus-greeting");
  assert.equal(greeting.textContent, "Good evening, Sam");
  assert.equal(greeting.getAttribute("role"), "heading");
  assert.ok(greeting.classList.contains("text-2xl"), "T3's headline type");
  assert.equal(h1.getAttribute("data-t3plus-greeting"), "picker", "T3's headline stays, trimmed by CSS to its project picker");
  assert.equal(greeting.parentElement.getAttribute("data-t3plus-greeting"), "host", "the hero is a column (CSS, without :has())");
  assert.ok(h1.querySelector("[data-draft-project-trigger]"), "so the project can still be switched");
  assert.equal(doc.getElementById("scratch").getAttribute("data-t3plus-greeting"), "hidden", "the no-project line is hidden");
  assert.equal(view.isOpen(), true);
  view.sync();
  assert.equal(doc.querySelectorAll(".t3plus-greeting").length, 1, "idempotent");
  view.stop();
  assert.equal(doc.querySelector(".t3plus-greeting"), null);
  assert.equal(doc.querySelector("[data-t3plus-greeting]"), null);

  const other = home("/draft/d2", hero("api"), { d2: { environmentId: "env1", projectId: "p-api", threadId: "t2" } });
  other.view.sync();
  assert.equal(other.doc.querySelector(".t3plus-greeting"), null);
  assert.equal(other.view.isOpen(), false);
});

const SIDEBAR = '<div data-slot="sidebar-inner"><button type="button" aria-label="New thread"></button></div>';
const PALETTE = '<div role="dialog" data-command-palette="true"><div role="option"><span>AP</span><span>api</span></div><div role="option" id="pick"><img alt=""><span>home</span><span>desktop</span></div></div>';

test("with no stored draft, Home asks T3's New thread palette for the project's draft", () => {
  const { doc, view } = home("/draft/d2", SIDEBAR + hero("api", "half a thought"), { d2: { environmentId: "env1", projectId: "p-api", threadId: "t2" } });
  let pressed = 0;
  doc.querySelector('[aria-label="New thread"]').addEventListener("click", () => {
    pressed += 1;
    doc.body.insertAdjacentHTML("beforeend", PALETTE);
  });
  let picked = 0;
  doc.addEventListener("click", (event) => { if (event.target.id === "pick") picked += 1; });
  assert.equal(view.open(), true);
  assert.equal(pressed, 1, "T3's own New thread button");
  assert.equal(picked, 1, "the project's entry in T3's palette");
  view.sync();
  assert.deepEqual([pressed, picked], [1, 1], "done");
  assert.equal(doc.querySelector('[data-testid="composer-editor"]').textContent, "half a thought", "the open draft is untouched");
});

test("when T3 opens a draft without its palette, an empty one is retargeted, one with text never", () => {
  let time = 0;
  const make = (text) => {
    const dom = createDom("/draft/d2", SIDEBAR + hero("api", text));
    dom.window.localStorage.setItem(DRAFTS, JSON.stringify({ state: { draftThreadsByThreadKey: { d2: { environmentId: "env1", projectId: "p-api", threadId: "t2" } } } }));
    const doc = dom.window.document;
    const view = createAssistantHome({ win: dom.window, doc, group: GROUP, environmentId: () => "env1", projectTitle: () => "home", clock: () => time });
    let opened = 0;
    doc.querySelector("[data-draft-project-trigger]").addEventListener("click", () => {
      opened += 1;
      doc.body.insertAdjacentHTML("beforeend", '<div role="listbox"><div role="option" id="pick"><span>home</span></div></div>');
    });
    let picked = 0;
    doc.addEventListener("click", (event) => { if (event.target.id === "pick") picked += 1; });
    return { view, counts: () => [opened, picked] };
  };
  const empty = make("");
  time = 0;
  empty.view.open();
  empty.view.sync();
  assert.deepEqual(empty.counts(), [0, 0], "waits for T3's palette first");
  time = 2000;
  empty.view.sync();
  assert.deepEqual(empty.counts(), [1, 0], "then opens the draft's own picker");
  empty.view.sync();
  assert.deepEqual(empty.counts(), [1, 1], "and chooses the project");

  const typed = make("half a thought");
  time = 0;
  typed.view.open();
  time = 2000;
  typed.view.sync();
  typed.view.sync();
  assert.deepEqual(typed.counts(), [0, 0], "a draft with text is never moved");
});

test("keepSidebarScroll undoes T3's reveal scroll until the owner scrolls", () => {
  const dom = createDom("/", '<div id="inner"><div data-slot="scroll-area-viewport" id="v"></div></div>');
  const { document: doc, Event } = dom.window;
  const viewport = doc.getElementById("v");
  viewport.scrollTop = 120;
  const release = keepSidebarScroll(dom.window, doc.getElementById("inner"));
  viewport.scrollTop = 900;
  viewport.dispatchEvent(new Event("scroll"));
  assert.equal(viewport.scrollTop, 120);
  viewport.dispatchEvent(new Event("wheel", { bubbles: true }));
  viewport.scrollTop = 400;
  viewport.dispatchEvent(new Event("scroll"));
  assert.equal(viewport.scrollTop, 400, "the owner's own scroll is kept");
  release();
  assert.equal(typeof keepSidebarScroll(dom.window, null), "function");
});
