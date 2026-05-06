# smol video

A tiny installable PWA that does the **opposite of upscaling**. Drop a video, slide
the resolution and quality down, save it back. Everything runs in the browser —
no upload, no server.

## Run it locally

PWAs need either `https://` or `http://localhost`. The simplest way:

```bash
# any of these works:
npx serve .
python3 -m http.server 8080
# then open http://localhost:8080
```

Then click **Install app** in the top-right (Chromium browsers) to install it
to your launcher / dock.

## Deploy

Just copy these files to any static host (GitHub Pages, Netlify, Cloudflare
Pages, S3, …). The included service worker sets `Cross-Origin-Opener-Policy`
and `Cross-Origin-Embedder-Policy` so `SharedArrayBuffer` is available — you
don't need to configure host headers.

## How saving works (and why it's weird)

The browser **never sees the original file's path**. Dragging in a file gives
us its bytes and name, nothing else. So "save it back into the same folder
the source came from" is fundamentally not possible from a web app. The app
offers three alternatives:

- **Downloads** — works in every browser. The file lands in your usual
  Downloads folder with the `_smol` suffix.
- **Pick a location each time** — Chromium's `showSaveFilePicker`. A native
  save dialog opens for each export.
- **Pick a folder, save here every time** — Chromium's `showDirectoryPicker`.
  The handle is remembered for the rest of the session; the browser will
  re-prompt for permission on a fresh tab.

Safari and Firefox don't expose those APIs yet, so they fall back to
Downloads automatically.

## Limitations (the honest list)

- **HEVC / H.265 won't preview in Android Chrome or Firefox** — those browsers
  refuse to decode HEVC in `<video>`, so the in-app preview shows a broken
  image and the metadata badges read "unknown". The convert still works:
  FFmpeg.wasm decodes HEVC just fine and the H.264 output is previewable.
  Common with iPhone-recorded videos and newer Android cameras.
- **WMV is not guaranteed.** WMV1/WMV2 usually decodes; newer VC-1 (WMV3 /
  WVC1) often doesn't, because the codec's not in the stock FFmpeg.wasm core.
- **~2 GB memory ceiling.** Transcoding runs in WebAssembly. Files much over
  ~1.5 GB (especially 4K) can run out of memory.
- **It's slower than native FFmpeg** — 5–10× slower. Long clips take
  minutes. There's no GPU acceleration.
- **Output is always H.264 + AAC in MP4.** That's what's in the bundled core.
  No HEVC, no AV1.
- **iOS PWAs are stricter** on memory; large files may not finish on iPhone.
- **No batch / queue.** One file at a time.

## Files

```
index.html              UI
styles.css              UI styling
app.js                  Drop-zone, FFmpeg.wasm orchestration, save flows
sw.js                   Service worker — PWA cache + COOP/COEP headers
manifest.webmanifest    PWA manifest
icons/                  App icons (SVG)
```

FFmpeg.wasm is loaded from the public CDN at runtime (`unpkg`/`esm.sh`). To
make the app fully self-hosted, vendor `@ffmpeg/ffmpeg`, `@ffmpeg/util`, and
`@ffmpeg/core` into a `vendor/` folder and update the URLs in `app.js`.
