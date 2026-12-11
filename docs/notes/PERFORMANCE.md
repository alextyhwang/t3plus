# 2026-12-10: a check loop, and work kept across page loads

Same harness, same Chromium 1248, medians of 3 runs. 0.24.3 had lost most of
the November gains: with nothing happening, `checkDom` ran every 200 ms.

Main-thread ms per phase (`TaskDuration`), fixture alone, 0.24.3, after:

| phase | fixture alone | 0.24.3 | after |
|---|---|---|---|
| load | 79 | 471 | 390 |
| idle (12 s) | 6 | 332 | 26 |
| stream (12 s) | 228 | 579 | 248 |
| return | 4 | 99 | 14 |
| navigate (4 routes) | 16 | 1086 | 45 |
| draft | 29 | 792 | 318 |
| reload | 22 | 320 | 102 |

`checkDom` calls: idle 60 -> 7 (the feed polls), navigate 337 -> 11.

1. **The Working stand-in was re-inserted on every check.** A running
   Assistant thread that T3 does not render is drawn in Working
   (`assistantGroup.js` `placeWorkingStandIn`). It was moved before T3's next
   shelf even when it already sat there. That childList change woke the DOM
   watcher, whose next check moved it again: a check every 200 ms forever, and
   one per frame during the 600 ms navigation burst (it runs unthrottled).
   With two such rows, "move to the end" also swapped them on every check. It
   now moves only when it is outside its span (after the Working header,
   before the next shelf). Test: "a DOM check on an unchanged sidebar writes
   nothing".
2. **Bot faces were encoded on every page load**: about 80 canvas PNG encodes
   (the sheets and each APNG frame). `artCache.js` keeps the encodings in
   `chrome.storage.local` (`t3plus.artCache.v1`), keyed by a hash of the
   pixels, size, palette and timing, so a stored face is byte-identical to a
   fresh one. Canvas encodes on the draft and reload phases: 79 -> 0. The SVG
   fallback paths are also built only when there is no PNG.
3. **The glow was rendered on every page load** (~70 ms of pixel math and
   encoding). `createGlowCache` keeps the last 4 renders by the renderer's own
   render key (everything the render reads), each as its own storage item
   (~100 KB) under a small index, written once a render has stayed current for
   3 s. Reload: `glowPixelArt` 2 -> 0 calls.
4. **The browser preview queried the page on every scroll frame** while no
   preview was open (chat autoscroll included). Scroll and resize now schedule
   it only when it decorates a preview.

## On the real T3 app

`tools/livePerf.mjs` measures an agent tab of General agent Chrome on
`app.t3.codes` (signed in, the real sidebar), loading the built `dist/` with
an in-memory `chrome.*` stub, and alternates runs with and without t3+. Left
idle, a T3 tab with no running thread costs almost nothing either way. The
cost showed when switching 8 times between a thread and the new-thread page
over 20 s (medians of 3, main-thread ms):

| build | main thread | style recalc |
|---|---|---|
| T3 alone | 1,474-1,596 | 335-355 |
| 0.24.3 | 4,910 | 3,295 |
| after fixes 1-4 | 5,086 | (not split) |
| after fixes 5-7 | 3,027 | 1,421 |

A Chrome trace with invalidation tracking showed the time was style recalc,
not script: t3+ made each switch restyle the whole document several times.
Style time for 4 switches went 2,764 -> 1,372 (fix 5) -> ~900 ms (fixes 6, 7);
T3 alone takes 188 ms.

5. **The details-card rules used `:root:has(aside[...])`.** A `:has()` on the
   root is re-checked on every DOM change in the page and restyles the whole
   document when it flips, which it does on every switch. The three rules now
   anchor on `[data-chat-canvas]:has(...)`, the nearest container of both the
   aside and the lanes they move (the test checks no root `:has()` remains).
6. **The glow's y position was one inherited variable on `<html>`** shared by
   the thread page (near glow) and the new-thread page (wide glow), so each
   switch changed it and restyled every element. The wide glow now reads
   `--t3plus-glow-y-wide`, so once both pages have been seen a switch sets
   neither (test: "switching between a thread and the new-thread page changes
   no glow variable once both were placed").
7. **The new-thread hero set three variables on `<html>`** (width, top, max
   height) and styled T3's overlay through `html[data-t3plus-home] ...`
   selectors, so toggling the page restyled the document. The variables now
   go on the overlay itself, marked `data-t3plus-hero`, and the rules key on
   that attribute; they are cleared when the page goes.

Checked on live T3 against 0.24.3 with the details card pinned: the chat and
composer lanes keep the same padding (378 px on the right), and the glow, the
hero and the composer sit in the same place on both pages. All 17
`harness/screenshot.mjs` scenarios are pixel-identical to 0.24.3.

Still costing after that pass: with t3+ CSS loaded, T3's own full-page
recalcs took longer (~65 vs ~37 ms; the stylesheet is large). The
`section[aria-label="Usage limits"]` rule and the draft page's extra style work
are covered in the next section.

## Second pass: background tabs and light switching (2026-12-10)

The usual day is a T3 tab left open, often in the background, with a switch
between threads now and then. Measured with `tools/livePerf.mjs` as above
(8 switches over 20 s, medians of 3; idle is 30 s with nothing happening).

| case | T3 alone | 0.24.3 / start of pass | now |
|---|---|---|---|
| background tab, 30 s | n/a | t3+ script 8-18 ms | same: the watcher disconnects while hidden |
| visible idle, 30 s (main thread) | 665-707 | 1,021 (style 204) | 656-778 (style ~3, t3+ script 0-13) |
| thread <-> thread, elements restyled | 18,471 | 104,786 | 18,287 |
| thread <-> thread, style ms | 155-282 | 689 | 173-327 |
| thread <-> thread, t3+ script ms | n/a | n/a | ~80 (about 10 per switch) |
| thread <-> new-thread, main thread | 1,400-1,700 | 4,910 / 3,027 | 2,355-2,700 |
| thread <-> new-thread, t3+ script | n/a | 600-690 | ~320 |

Bare numbers move by 15% or more between runs on the test machine, so compare within a
row, not across runs.

8. **No `:has()` outside the title-first row rules.** Any `:has()` in t3+'s
   sheet, even in rules for t3+'s own panel, made Chrome re-check it on T3's
   DOM changes and restyle about 6x more elements per thread switch. Each one
   is now an attribute t3+ sets: `data-t3plus-bot-tone` (bot title tone, from
   `botTitleTone`), `data-t3plus-details-pinned` (the canvas around a pinned
   details card), `data-t3plus-group-items`, `data-checked` and
   `data-focus-visible` (settings choices), `data-unmarked`, `data-linked`,
   `data-toast` (tasks), `data-t3plus-greeting="host"`. Test: "content.css
   uses :has() only in the title-first sidebar row rules".
9. **Usage hidden by an attribute on the section**
   (`data-t3plus-usage-hidden`), not `html[data-t3plus-home] ... section[aria-label]`,
   which invalidated every `aria-label` element when the page toggled.
10. **Nothing on `<html>` is cleared while T3 swaps pages.** Mid-route, T3
    briefly has no composer, chat header or pane. The glass material, the
    glow renderer and the composer theme now keep their `<html>` variables
    when the element is missing (they clear only for a shown composer without
    glass), and the header control waits 400 ms before leaving the header.
    Before, each switch cleared and reset them: two whole-page restyles.
11. **Theme colors without a probe element.** The glow read colors through a
    temporary span and `getComputedStyle` on every check; it now reads the
    variable straight from `<html>`, probes only `light-dark()`/`var()`
    values, and caches by a theme stamp (root class, `data-theme`,
    `data-theme-id`, T3's inline variables).
12. **Cached `Intl.DateTimeFormat`** for bot next-run times.
13. **The new-thread layout variables are non-inherited.** `--t3plus-hero-top`
    sits on T3's overlay, the width and max height on the home cards, and all
    three are registered with `@property { inherits: false }`, so a change no
    longer restyles the ~400 nodes under them. `syncHome` also does every
    layout read before its first write. t3+ script time on thread <->
    new-thread went from ~650 to ~320 ms.

Tried and dropped (no measurable change, or worse):

- Running burst checks once per animation frame instead of after every T3
  render pass: within noise in an A/B of 4x2 runs.
- Moving the title-first `:has()` from `.relative.z-10` to the sidebar row:
  80.5k vs 82.7k elements restyled.
- Mounting the home cards on the overlay instead of inside T3's composer
  stack: 176k elements restyled, the whole page each time.

What remains on the new-thread page is mostly the home cards' own render:
skipping `home.update` cuts elements restyled from ~80k to ~47k (T3 alone
~26k). The cards live inside T3's composer stack, which has a
`.group/composer-stack:has([data-composer-shoulder-tab]) *` rule, so changes
under it restyle the stack's subtree. Forced layout reads in each check
(`syncCompactHeader`'s sidebar rect is the first and pays the most) and 45
t3+ selectors in Chrome's universal bucket are the other leads.

`tools/livePerf.mjs` options added for this pass: `--switch a,b` (two
threads), `--selectors [n]` (SelectorStats, elements restyled; with
`INVALIDATIONS=1` invalidation reasons, with `BIG_RECALCS=n` the largest style
passes), `--css-only`, `--css <file>`, `--js <file>`, `--settings '<json>'`,
`--all-top`, `--probe <expr>`, `--setup <expr>`, `--root-writes`, `--forced`
(t3+'s layout reads by caller) and `--hidden`. Row keys contain a colon
(`project:thread`); separate two with a comma.

# What t3+ costs a T3 tab (2026-11-17)

Measured with `harness/perf.mjs` on the harness fixture, in Playwright's
Chromium 1248 (headless, software compositing, 1333x959 at 1.5x).

```
npm run build
CHROME=~/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe npm run perf -- --runs 3 --out perf.json
npm run perf -- --bare        # the fixture alone: content.js served empty
```

## The session

One thread page with the glow, glass, three bots (one working, one needing
you), the Assistant group and tasks. Each phase is measured on its own:

| phase | what happens |
|---|---|
| load | open the thread page, wait 4 s |
| idle | 12 s, nothing happens |
| stream | 12 s of a reply streaming into `.messages-timeline-scroll` (30 tokens/s, autoscroll, a new paragraph every 10 tokens) plus a status line outside the list ticking every second |
| hidden | the same stream for 12 s with the tab hidden |
| return | 3 s after the tab shows again |
| navigate | 4 client-side route changes, one per second |
| draft | open the new-thread page (home widgets, tasks), wait 12 s |
| reload | open the thread page again |

Intervals of 30 s or more run 20 times faster, so a 60 s feed poll fires every
3 s and each 12 s phase covers four bot-feed polls. Counts come from wrappers
installed before any page script (observers, timers, layout reads, storage,
Chrome Sync, runtime messages, canvas encodes) and from V8 call counts
(`checkDom`, `glowPixelArt`, ...). Times are Chrome's own `Performance.getMetrics`
deltas (`TaskDuration` = all main-thread work, including style, layout and paint)
and the CPU profile time under `content.js`. Medians of 3 runs.

Headless Chromium never hides a tab, so the session overrides
`document.visibilityState` and fires `visibilitychange`; the page keeps
rendering, so "hidden" counts t3+'s own work, not Chrome's throttling. GPU cost
(backdrop-filter, compositing) is not measured: the run uses software compositing.

## Baseline (origin/main, fbfea65)

Main-thread time per phase, ms (`TaskDuration`):

| phase | fixture alone | with t3+ | t3+ adds |
|---|---|---|---|
| load | 60 | 277 | 216 |
| idle (12 s) | 4.6 | 86 | 82 |
| stream (12 s) | 132 | 197 | 65 |
| hidden (12 s) | 151 | 201 | 50 |
| draft | 22 | 356 | 335 |
| reload | 13 | 196 | 183 |

## Hot spots, by measured cost

1. **Bot face animation: 60 style recalcs a second for as long as a bot works or
   needs you.** The faces stepped a sprite sheet with a `background-position`
   keyframe animation. Chrome cannot run that on the compositor, so it
   recalculated style every frame (729 recalcs in 12 idle seconds, 0 without
   t3+), though the face changes only every 175-200 ms. About 7 ms of main-thread
   work a second, every second, plus a 60 fps main-frame loop.
2. **The glow rendered twice on every page load.** The first DOM check runs
   before the wallpaper URL is set; the glow's render key included that URL
   (and the pane size), which the glow never draws. Two extra sprite renders and
   PNG encodes per load, about 50 ms.
3. **DOM checks kept running in hidden tabs.** A reply streaming into a
   background tab ran 17 checks in 12 s (119 layout reads, 72 style reads).
4. **Feed caches rewritten on every poll.** Each bot-feed poll (every minute) and
   home-feed poll (every 2 minutes) wrote its cache even when the text was the
   same: a storage write and 8 `storage.onChanged` callbacks in every T3 tab.
5. **Chrome Sync rewritten on every page load.** `mirrorToSync` pushed every
   synced key (settings, bots, profile view, local config) on each page load and
   in each tab, unchanged or not, and rewrote the page-storage copy.

## Fixes and their numbers

| fix | metric | before | after |
|---|---|---|---|
| 1. Animated faces are animated PNGs (`src/apng.js`); Chrome plays them off the main thread | idle main-thread ms / 12 s | 86.4 | 16.4 |
| | idle style recalcs / 12 s | 729 | 8 |
| | stream style recalcs / 12 s | 779 | 56 |
| | load style recalcs | 245 | 8 |
| 2. Glow render key holds only what the render reads | glow renders per page load | 2 | 1 |
| | t3+ script ms, load / draft / reload | 165 / 197 / 134 | 112 / 132 / 79 |
| | main-thread ms, draft / reload | 284 / 162 | 210 / 108 |
| 3. No DOM checks while hidden; one synchronous check on show | checkDom while hidden / 12 s | 16 | 0 |
| | t3+ script ms while hidden | 6.9 | 0 |
| | layout + style reads while hidden | 112 + 67 | 0 + 0 |
| 4. Unchanged feed polls are not written | storage writes, idle / 12 s (4 polls) | 4 | 0 |
| | onChanged callbacks, idle / draft | 32 / 72 | 0 / 16 |
| 5. Sync and the page copy are written only when a value differs | Sync items written per reload | 3 (446 B) | 1 (65 B: the profile view, which did change) |
| | page-storage writes per reload | 8 | 6 |

Before/after for each fix are consecutive commits on the branch, measured the
same way; the "before" of each fix is the "after" of the previous one.

All together (main-thread ms that t3+ adds over the fixture alone):

| phase | before | after | change |
|---|---|---|---|
| load | 216 | 132 | -39% |
| idle (12 s) | 82 | 11 | -86% |
| stream (12 s) | 65 | 18 | -73% |
| hidden (12 s) | 50 | ~0 | -100% |
| draft | 335 | 187 | -44% |
| reload | 183 | 93 | -49% |

## Proving it is invisible

- The animated PNG's frames, decoded with Pillow, are byte-identical to the sprite
  sheet's frames, with the same delays (200 ms working, 175 ms needs-you).
- In Chromium, 3.5 s of back-to-back captures of each animated avatar give the
  same set of distinct images on origin/main and on the branch (8 and 4), changing
  every ~200 ms on both.
- `harness/screenshot.mjs` on origin/main and on the branch, same Chromium: all 15
  scenarios are pixel-identical.
- Reduced motion and forced colors keep the old rules (frame 0 of the sheet;
  Highlight). Without an encoder (tests, SVG fallback) the keyframes still run.

## Not changed, and why

- **Glow render cost itself** (~50 ms for the two sprites at load and after a
  resize). Faster math would have to stay bit-exact (`Math.hypot`, `**`); the
  saving is a few tens of ms on rare events. Rendering the wide sprite lazily
  would delay the first new-thread page.
- **backdrop-filter blur** on the glass composer and widgets. It is the look; any
  cheaper blur changes pixels. Not measurable here (software compositing).
- **The approval bridge's document-wide MutationObserver.** With no approval card
  its callback does nothing (a few microseconds per mutation batch). The gain is
  too small for security-sensitive code.
- **`t3plus.json` cache write per page load.** One write per load; its `fetchedAt`
  feeds the "cached copy" diagnostic when the server is unreachable.
- **DOM checks while streaming in a visible tab.** Already filtered: text in the
  message list never schedules a check; a 1 s status tick costs ~0.5 ms per check.
