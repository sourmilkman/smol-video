# claude.md — smol video project notes

A handover doc for future Claude (or me-tomorrow) on this project. The user
runs this with Claude Code on the web; sessions are short-lived, so anything
that isn't here will need to be re-derived from scratch.

## What this is

**smol video** is an installable PWA at `sourmilkman/smol-video` that shrinks
video files entirely in the browser using FFmpeg.wasm — the opposite of
upscaling. User drops a video, slides resolution and quality down, gets back
an H.264 / AAC MP4. No upload, no server.

Deployed to GitHub Pages at `https://sourmilkman.github.io/smol-video/`
(roughly — exact path depends on Pages config; the user manages this).

## Working branch

Per the repo's git development rules: `claude/smol-video-pwa-aShZe`.
Always commit and push there. Don't push to main without explicit permission.

## Versioning

Every push bumps `APP_VERSION` in `app.js` **and** the matching `VERSION` in
`sw.js`. They must stay in sync. They also feed the `?v=X.Y.Z` query strings
on `<script>` and `<link>` tags in `index.html`.

Why: GitHub Pages + installed PWA + service worker = three layers that can
serve stale code. The version system gives us:

1. A visible chip in the topbar (`v0.5.0` etc.) so the user can confirm at a
   glance which build is actually running.
2. SW cache key rotation so old shells get cleaned up on activate.
3. URL-level cache busting on assets.
4. Auto-reload on `updatefound` (in `app.js`'s `registerSW`) — when a newly
   installed SW takes over with an existing controller already present, the
   page toasts and reloads.
5. A `GET_VERSION` postMessage handler in the SW for debugging mismatches.

When you make changes that the user needs to test, **bump the version** so
they can verify the new code reached their device.

## Architecture

Plain static site, no build step:

```
index.html              UI scaffold + script tags
styles.css              Glassmorphism / dark theme, custom range sliders
app.js                  All app logic; loaded as a module
sw.js                   Service worker: app-shell cache + COOP/COEP headers
manifest.webmanifest    PWA manifest (SVG icons, standalone display)
icons/                  icon.svg (any), icon-maskable.svg (maskable)
vendor/ffmpeg/
  ffmpeg.js             @ffmpeg/ffmpeg@0.12.10 UMD bundle  (~4 KB)
  814.ffmpeg.js         the worker chunk it loads          (~3 KB)
README.md               User-facing docs / limitations
claude.md               This file
```

`@ffmpeg/core` (the ~30 MB wasm) is **not** vendored — too big for a git
repo. It's fetched from `unpkg.com/@ffmpeg/core@0.12.10/dist/umd/...` at
runtime via `toBlobURL`, which bytes-it then wraps in a same-origin Blob
URL. That's fine because the wasm just gets passed into FFmpeg as bytes; no
worker construction issues there.

## The FFmpeg.wasm load path (read this before changing it)

This is the part that took multiple attempts to get right. The current
working setup:

1. `<script src="./vendor/ffmpeg/ffmpeg.js">` runs first and sets
   `window.FFmpegWASM`.
2. `app.js` does `const { FFmpeg } = window.FFmpegWASM;`.
3. `new FFmpeg().load({ coreURL, wasmURL })` is called **without**
   `classWorkerURL`. FFmpeg then constructs a **classic** Worker pointing at
   `vendor/ffmpeg/814.ffmpeg.js` (same directory as `ffmpeg.js`, resolved via
   webpack's automatic publicPath).

### Do NOT set `classWorkerURL`

The trap (we hit it as v0.3): when `classWorkerURL` is provided, FFmpeg's
load() forces `new Worker(url, { type: "module" })`. The esm.sh
worker.js is a transformed module with leading-slash imports
(`/@ffmpeg/.../foo.js`). Blobbing it makes those imports resolve to **our**
origin → 404 → worker silently dies → no LOAD reply → `ff.load()` hangs
forever, button stays disabled. The user saw this as "stuck on Loading the
engine, Make it smol greyed out".

The default classic-worker path (no classWorkerURL) works because
`814.ffmpeg.js` is webpack-bundled — fully self-contained, no internal
imports. Same-origin classic Worker. Boring and reliable.

### Failure-mode safety net

`ensureFfmpeg()` wraps `ff.load()` in a `Promise.race` against a 60-second
timeout. If the worker ever silently dies again (regression), the user gets
a clean error toast instead of a stuck UI.

## Service worker behavior

- **Network-first** for fetches; falls back to cache only when offline.
- Adds **COOP / COEP** headers to every response so SharedArrayBuffer is
  available if we ever need the multi-threaded FFmpeg core. (We currently
  use single-thread, so this is defensive.)
- **CORP cross-origin** added to all responses so cross-origin subresources
  satisfy COEP credentialless.
- `skipWaiting()` on install + `clients.claim()` on activate, so an updated
  SW takes over the next page load without manual cache-clear.
- `updateViaCache: 'none'` on registration so the SW script itself is never
  HTTP-cached.
- Re-checks for updates every 60 s while the page is open.
- Offline cache lookup uses `{ ignoreSearch: true }` so cache-busted URLs
  (`app.js?v=0.5.0`) still match the precached shell entry.

## Save flow

The user asked for "save in the same folder as the original" — **not
possible** in a browser. Browsers never expose source paths. The app offers
three alternatives (UI in the "Output & saving" disclosure):

1. **Downloads** (default, works everywhere) — programmatic `<a download>`.
2. **Pick a location each time** — `showSaveFilePicker` (Chromium only).
3. **Pick a folder, save here every time** — `showDirectoryPicker` +
   stored `FileSystemDirectoryHandle` (Chromium only). Session-only — not
   persisted across reloads to avoid permission complications.

Capabilities are detected at startup; unsupported radios are disabled.

## Encode pipeline (current)

```
ffmpeg -i in.<ext>
       -vf scale='trunc(iw*P/2)*2':'trunc(ih*P/2)*2':flags=lanczos
       -c:v libx264 -preset fast -crf <CRF> -pix_fmt yuv420p
       -c:a aac -b:a 128k
       -movflags +faststart
       out.mp4
```

- Always outputs MP4/H.264/AAC. (FFmpeg.wasm core supports x264 + aac. No
  HEVC/AV1 encode in this build.)
- Resolution slider is a percentage (10–100%). The `iw`/`ih`-based scale
  expression works whether or not we know the source dimensions in advance,
  which matters for HEVC inputs the browser couldn't probe.
- `trunc(.../2)*2` keeps even pixels (H.264 requirement).
- Quality slider maps to CRF: 32 / 28 / 23 / 20 / 17 (tiny → visually
  lossless). `QUALITY_FACTOR` in `app.js` is an empirical multiplier used
  for the size estimate.
- Default filename: `<original-stem>_smol.mp4`.

## Metadata probing

Two fallbacks for source dimensions / duration:

1. A hidden `<video>` element off-DOM (now attached to the DOM with
   `display: none` style — needed for mobile Chromium to bother loading
   metadata). 10 s timeout. Listens to both `loadedmetadata` and
   `loadeddata`.
2. If (1) fails (common with HEVC, which Android Chrome / Firefox refuse to
   decode in `<video>`), `parseFfmpegLog` listens to FFmpeg's `log` event
   during encode and back-fills width / height / duration into the badges
   the moment FFmpeg announces them on its stderr.

## Known limitations (documented in README + About card)

- HEVC inputs won't preview but DO convert (FFmpeg decodes them).
- WMV is not guaranteed; VC-1 (WMV3 / WVC1) often fails.
- ~2 GB WASM memory ceiling; >1.5 GB triggers a warning toast.
- 5–10× slower than native FFmpeg.
- Output format is fixed: H.264 + AAC in MP4.
- iOS PWAs have stricter memory limits.
- File System Access API is Chromium-only; Safari / Firefox fall back to
  Downloads.

## Running locally

```bash
cd smol-video
python3 -m http.server 8080   # or: npx serve .
open http://localhost:8080
```

PWA needs `https://` or `localhost`. `file://` won't work because SW won't
register.

## Version history

- **0.1.0** Initial PWA. ESM imports from esm.sh. FFmpeg.wasm loaded
  cross-origin. Worked on `localhost` only — would break on any deployed
  origin.
- **0.2.0** Handle videos the browser can't preview (HEVC etc). Ratio-based
  scale filter so the resolution slider works without metadata. Log-parse
  fallback to back-fill badges. Probe attached to DOM, longer timeout.
- **0.3.0** Tried to fix cross-origin Worker error by passing
  `classWorkerURL: blobURL(esm.sh worker.js)`. Replaced one bug (cross-origin
  rejection) with a worse one (silent infinite hang from broken module
  imports inside the blobbed worker).
- **0.4.0** Added the visible version chip + auto-update + 60 s SW update
  poll, so future fixes can be validated quickly.
- **0.5.0** Real fix: vendor `@ffmpeg/ffmpeg` UMD locally (`vendor/ffmpeg/`).
  Drop `classWorkerURL`. Worker is now a same-origin classic, self-contained
  webpack chunk. Added `Promise.race` timeout so a regression surfaces
  cleanly. Inlined `fetchFile` / `toBlobURL` so `@ffmpeg/util` is no longer
  a runtime dep.

## Sandbox quirks for future me

This Claude session can reach `registry.npmjs.org`, `github.com`, and
`raw.githubusercontent.com`, but **not** `unpkg.com`, `cdn.jsdelivr.net`,
or `esm.sh` (host_not_allowed 403). If you need to inspect or vendor a
package, pull the tarball directly from npm:

```bash
curl -sL 'https://registry.npmjs.org/@scope/pkg/-/pkg-X.Y.Z.tgz' | tar xz
```

This is how I got a definitive read on `ffmpeg.js`'s `load()` source to
confirm the `classWorkerURL` -> module-worker forcing.

## Open questions / likely next work

- The user reported every mobile attempt failing so far. As of v0.5.0 the
  worker should actually start; if a specific phone-recorded file still
  errors, the FFmpeg log will name the codec.
- Cancel-during-encode is not implemented. `transcodeAndSave` just runs to
  completion. A cancel button would call `ff.terminate()` and reset state.
- No batch / queue. Single file per run.
- iOS-specific testing has not been done.
