// Encoded bot faces, kept across page loads.
//
// Every face is a tiny PNG (and, when animated, an APNG of its frames) that
// the content script encodes through a canvas: about 80 canvas encodes on a
// page load with a few bots, some 50 ms of main-thread work each time a T3
// tab opens or reloads. The faces are deterministic, so their encodings are
// kept in extension storage and reused: a load encodes only faces it has
// never seen. The key is a hash of everything the encoder reads (pixels,
// size, palette, timing), so a stored encoding is byte-identical to a fresh
// one. Bump FORMAT when the encoder's output changes.

const FORMAT = 1;
const MAX_ENTRIES = 96;
const SAVE_DELAY_MS = 2000;

/** 64 bits of FNV-1a over the bytes, as hex: two 32-bit lanes with different offsets. */
function hashBytes(bytes) {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i += 1) {
    a = Math.imul(a ^ bytes[i], 0x01000193) >>> 0;
    b = Math.imul(b ^ bytes[i] ^ (i & 0xff), 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** The cache key for one encoder call: FORMAT, size, palette, timing and a hash of the pixels. */
export function artCacheKey(pixels, width, height, fills, { frames = 1, frameMs = 0 } = {}) {
  return [FORMAT, width, height, fills.join(","), frames, frameMs, pixels.length, hashBytes(pixels)].join("|");
}

const isEncoded = (value) =>
  typeof value === "string" || (value && typeof value === "object" && typeof value.sheet === "string" && (value.motion === null || typeof value.motion === "string"));

/**
 * @param {{ area: chrome.storage.StorageArea, key: string, win: Window }} options
 *   area: chrome.storage.local; key: the storage key; win: for the save timer.
 */
export function createArtCache({ area, key, win }) {
  /** Insertion order is age: the oldest entries go first past MAX_ENTRIES. */
  const entries = new Map();
  let dirty = false;
  let timer = null;

  function save() {
    timer = null;
    if (!dirty) return;
    dirty = false;
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    area.set({ [key]: { format: FORMAT, entries: Object.fromEntries(entries) } }).catch(() => {});
  }

  return {
    /** Reads the stored encodings. Call before the first face is drawn. */
    async load() {
      const stored = (await area.get(key).catch(() => ({})))?.[key];
      if (stored?.format !== FORMAT || !stored.entries || typeof stored.entries !== "object") return;
      for (const [k, v] of Object.entries(stored.entries)) if (isEncoded(v) && !entries.has(k)) entries.set(k, v);
    },
    /** `encode` (setBotArtEncoder's signature) with stored results reused and new ones saved. */
    wrap(encode) {
      return (pixels, width, height, fills, options = {}) => {
        const k = artCacheKey(pixels, width, height, fills, options);
        if (entries.has(k)) {
          // Used again: newest, so pruning drops faces no longer drawn first.
          const hit = entries.get(k);
          entries.delete(k);
          entries.set(k, hit);
          return hit;
        }
        const encoded = encode(pixels, width, height, fills, options);
        if (!isEncoded(encoded)) return encoded;
        entries.set(k, encoded);
        dirty = true;
        // One write a little later covers every face the page draws at load.
        timer ??= win.setTimeout(save, SAVE_DELAY_MS);
        return encoded;
      };
    },
    size: () => entries.size,
    stop() {
      if (timer !== null) win.clearTimeout(timer);
      timer = null;
    },
  };
}

const GLOW_FORMAT = 1;
const GLOW_ENTRIES = 4;
const GLOW_SAVE_DELAY_MS = 3000;

/**
 * Rendered glow sprites (backdropRenderer.js), kept across page loads. The
 * glow is ~70 ms of pixel math and PNG encoding on every page load; its
 * render key holds everything the render reads (pane size in cells, color,
 * intensity, style), so a stored PNG for the same key is the same image. The
 * last few keys are kept (a window size or two, light and dark). A render is
 * stored only once it has stayed current for a few seconds, so dragging a
 * window wider writes nothing until it settles.
 *
 * Each render is ~100 KB, so each has its own storage item (`<key>:<id>`)
 * and `key` holds only the small index: a new render writes itself and the
 * index, and every open T3 tab is told about that much, not every glow kept.
 * @param {{ area: chrome.storage.StorageArea, key: string, win: Window }} options
 */
export function createGlowCache({ area, key, win }) {
  let pending = null;
  let timer = null;
  const itemKey = (renderKey) => `${key}:${hashBytes(new TextEncoder().encode(renderKey))}`;
  const readIndex = async () => {
    const stored = (await area.get(key).catch(() => ({})))?.[key];
    return stored?.format === GLOW_FORMAT && Array.isArray(stored.keys) ? stored.keys.filter((k) => typeof k === "string") : [];
  };
  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return win.btoa(binary);
  };
  const toBlob = (base64) => {
    const binary = win.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new win.Blob([bytes], { type: "image/png" });
  };
  async function save() {
    timer = null;
    const job = pending;
    pending = null;
    if (!job) return;
    try {
      const near = await toBase64(job.blobs.near);
      const wide = await toBase64(job.blobs.wide);
      const keys = [...(await readIndex()).filter((k) => k !== job.key), job.key];
      const dropped = keys.splice(0, Math.max(0, keys.length - GLOW_ENTRIES));
      await area.set({ [itemKey(job.key)]: { key: job.key, near, wide }, [key]: { format: GLOW_FORMAT, keys } });
      if (dropped.length) await area.remove(dropped.map(itemKey));
    } catch {
      // A cache: the next load renders again.
    }
  }
  return {
    /** The stored sprites for a render key, as { near, wide } blobs, or null. */
    async get(renderKey) {
      try {
        if (!(await readIndex()).includes(renderKey)) return null;
        const id = itemKey(renderKey);
        const entry = (await area.get(id))?.[id];
        if (entry?.key !== renderKey || typeof entry.near !== "string" || typeof entry.wide !== "string") return null;
        return { near: toBlob(entry.near), wide: toBlob(entry.wide) };
      } catch {
        return null;
      }
    },
    /** Stores the sprites of `renderKey` once no other render replaced them for a few seconds. */
    put(renderKey, blobs) {
      if (!blobs?.near || !blobs.wide) return;
      pending = { key: renderKey, blobs };
      if (timer !== null) win.clearTimeout(timer);
      timer = win.setTimeout(save, GLOW_SAVE_DELAY_MS);
    },
    stop() {
      if (timer !== null) win.clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}
