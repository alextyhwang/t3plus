import assert from "node:assert/strict";
import { test } from "node:test";
import { artCacheKey, createArtCache, createGlowCache } from "../src/artCache.js";
import { createBackdropRenderer } from "../src/backdropRenderer.js";
import { defaultSettings } from "../src/settings.js";
import { createDom, createFakeChromeStorage } from "./helpers.js";

/** A timer the test fires by hand. */
function fakeWin() {
  const timers = new Map();
  let next = 1;
  return {
    setTimeout(fn) { const id = next++; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    fire() { const fns = [...timers.values()]; timers.clear(); for (const fn of fns) fn(); },
    pending: () => timers.size,
  };
}

const KEY = "t3plus.artCache.v1";
const face = (seed) => Uint8Array.from({ length: 48 }, (_, i) => (i * seed) % 5);

test("artCacheKey: changes with the pixels, size, palette and timing", () => {
  const base = artCacheKey(face(3), 24, 2, ["#000000", "#ffffff"], { frames: 1, frameMs: 0 });
  assert.equal(base, artCacheKey(face(3), 24, 2, ["#000000", "#ffffff"], { frames: 1, frameMs: 0 }));
  const one = face(3);
  one[47] ^= 1;
  for (const other of [
    artCacheKey(one, 24, 2, ["#000000", "#ffffff"]),
    artCacheKey(face(3), 12, 4, ["#000000", "#ffffff"]),
    artCacheKey(face(3), 24, 2, ["#000000", "#fffffe"]),
    artCacheKey(face(3), 24, 2, ["#000000", "#ffffff"], { frames: 2, frameMs: 0 }),
    artCacheKey(face(3), 24, 2, ["#000000", "#ffffff"], { frames: 1, frameMs: 200 }),
  ]) assert.notEqual(other, base);
});

test("art cache: a face is encoded once, saved once after the page's faces, and reused on the next load", async () => {
  const storage = createFakeChromeStorage();
  const win = fakeWin();
  let calls = 0;
  const encoder = (pixels, width, height, fills, { frames = 1 } = {}) => {
    calls += 1;
    return frames > 1 ? { sheet: `sheet-${calls}`, motion: `motion-${calls}` } : `still-${calls}`;
  };
  const first = createArtCache({ area: storage.area, key: KEY, win });
  await first.load();
  const encode = first.wrap(encoder);
  assert.equal(encode(face(3), 24, 2, ["#000000"]), "still-1");
  assert.deepEqual(encode(face(7), 24, 2, ["#000000"], { frames: 2, frameMs: 100 }), { sheet: "sheet-2", motion: "motion-2" });
  assert.equal(encode(face(3), 24, 2, ["#000000"]), "still-1", "the same face is not encoded again");
  assert.equal(calls, 2);
  assert.equal(win.pending(), 1, "one save for every face of the load");
  assert.equal((await storage.area.get(KEY))[KEY], undefined, "nothing written before the save");
  win.fire();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(Object.keys((await storage.area.get(KEY))[KEY].entries).length, 2);

  // Next page load: nothing encoded, nothing written.
  const second = createArtCache({ area: storage.area, key: KEY, win });
  await second.load();
  const reuse = second.wrap(() => assert.fail("must not encode a stored face"));
  assert.equal(reuse(face(3), 24, 2, ["#000000"]), "still-1");
  assert.deepEqual(reuse(face(7), 24, 2, ["#000000"], { frames: 2, frameMs: 100 }), { sheet: "sheet-2", motion: "motion-2" });
  assert.equal(win.pending(), 0, "hits alone write nothing");
});

test("art cache: failed encodes are not kept, malformed stores are ignored, and the store is bounded", async () => {
  const storage = createFakeChromeStorage();
  await storage.area.set({ [KEY]: { format: 1, entries: { a: 42, b: { sheet: 1 } } } });
  const win = fakeWin();
  const cache = createArtCache({ area: storage.area, key: KEY, win });
  await cache.load();
  assert.equal(cache.size(), 0, "malformed entries dropped");
  let fail = true;
  const encode = cache.wrap((pixels) => (fail ? null : `png-${pixels[1]}`));
  assert.equal(encode(face(3), 24, 2, ["#000000"]), null);
  assert.equal(cache.size(), 0, "a failed encode (SVG fallback) is not stored");
  assert.equal(win.pending(), 0);
  fail = false;
  for (let seed = 1; seed <= 120; seed += 1) encode(face(seed).map((v, i) => (i === 0 ? seed % 256 : v)), 24, 2, [`#${String(seed).padStart(6, "0")}`]);
  win.fire();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(Object.keys((await storage.area.get(KEY))[KEY].entries).length, 96, "the oldest faces are dropped");
});

const GLOW_KEY = "t3plus.glowCache.v1";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const nodeWin = (win) => ({ ...win, btoa, atob, Blob });

test("glow cache: a settled render is stored and read back as the same PNG bytes; only the last few keys are kept", async () => {
  const storage = createFakeChromeStorage();
  const win = fakeWin();
  const cache = createGlowCache({ area: storage.area, key: GLOW_KEY, win: nodeWin(win) });
  assert.equal(await cache.get("k1"), null);
  const near = new Blob([Uint8Array.from([137, 80, 78, 71, 0, 255, 7])], { type: "image/png" });
  const wide = new Blob([Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4])], { type: "image/png" });
  cache.put("k0", { near: wide, wide: near });
  cache.put("k1", { near, wide });
  assert.equal(win.pending(), 1, "a newer render replaces the pending one");
  win.fire();
  await flush();
  await flush();
  const stored = await cache.get("k1");
  assert.deepEqual([...new Uint8Array(await stored.near.arrayBuffer())], [137, 80, 78, 71, 0, 255, 7]);
  assert.deepEqual([...new Uint8Array(await stored.wide.arrayBuffer())], [137, 80, 78, 71, 1, 2, 3, 4]);
  assert.equal(stored.near.type, "image/png");
  assert.equal(await cache.get("k0"), null, "a replaced render is never written");
  for (const k of ["k2", "k3", "k4", "k5"]) {
    cache.put(k, { near, wide });
    win.fire();
    await flush();
    await flush();
  }
  assert.deepEqual((await storage.area.get(GLOW_KEY))[GLOW_KEY].keys, ["k2", "k3", "k4", "k5"]);
  const items = [...storage.area.data.keys()].filter((k) => k.startsWith(`${GLOW_KEY}:`));
  assert.equal(items.length, 4, "each kept render is its own item; dropped ones are removed");
  assert.equal(await cache.get("k1"), null);
  assert.ok(await cache.get("k5"));
});

test("glow cache: the renderer shows a stored glow without rendering it, and stores what it renders", async () => {
  const dom = createDom("/", "");
  const doc = dom.window.document;
  const timers = [];
  let urls = 0;
  const win = {
    setTimeout: (fn) => timers.push(fn), clearTimeout: () => {}, devicePixelRatio: 1, performance: { now: () => 0 },
    getComputedStyle: () => ({ color: "rgb(1, 2, 3)" }),
    URL: { createObjectURL: () => `blob:${++urls}`, revokeObjectURL: () => {} },
    ImageData: class { constructor(data, w, h) { Object.assign(this, { data, width: w, height: h }); } },
  };
  let sprites = 0;
  const probe = { clearRect() {}, fillRect() {}, getImageData: () => ({ data: [255, 0, 0, 255] }), putImageData() {} };
  const fakeDoc = { documentElement: doc.documentElement, body: doc.body, createElement: (tag) => (tag === "canvas"
    ? { getContext: () => probe, toBlob: (cb) => { sprites += 1; cb(new Blob(["png"])); } }
    : doc.createElement(tag)) };
  const gets = [];
  const puts = [];
  let stored = { near: new Blob(["n"]), wide: new Blob(["w"]) };
  const glowCache = { get: async (key) => (gets.push(key), stored), put: (key, blobs) => puts.push([key, blobs]) };
  const renderer = createBackdropRenderer({ win, doc: fakeDoc, glowCache });
  const host = doc.createElement("div");
  host.getBoundingClientRect = () => ({ width: 400, height: 300, top: 0, left: 0 });
  const settings = defaultSettings();
  settings.composerGradient = { ...settings.composerGradient, accent: "#ff0000" };

  renderer.update({ mode: "half-circle", settings, imageSrc: null, host, cx: 0.5 });
  timers.shift()();
  await flush();
  assert.equal(gets.length, 1);
  assert.equal(sprites, 0, "a stored glow is not rendered");
  assert.equal(puts.length, 0, "nor stored again");
  assert.equal(doc.documentElement.style.getPropertyValue("--t3plus-dither-image"), 'url("blob:1")');
  assert.equal(doc.documentElement.style.getPropertyValue("--t3plus-wide-image"), 'url("blob:2")');

  stored = null;
  timers.length = 0; // the old images' release
  renderer.update({ mode: "half-circle", settings: { ...settings, composerGradient: { ...settings.composerGradient, intensity: 20 } }, imageSrc: null, host, cx: 0.5 });
  timers.shift()();
  await flush();
  await flush();
  assert.equal(sprites, 2, "both sprites rendered");
  assert.equal(puts.length, 1);
  assert.equal(puts[0][0], gets[1], "stored under the render key it was looked up by");
  assert.equal(doc.documentElement.style.getPropertyValue("--t3plus-dither-image"), 'url("blob:3")');
});
