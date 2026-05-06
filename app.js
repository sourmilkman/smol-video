// smol video — main app
// FFmpeg is loaded as a UMD <script> tag in index.html (window.FFmpegWASM)
// so the worker stays a classic, self-contained, same-origin file.
const { FFmpeg } = window.FFmpegWASM;

// Bump on every push so we can tell at a glance which build is running
// (also drives the SW cache key — keep them in sync with sw.js).
const APP_VERSION = '0.5.0';

// Tiny stand-ins for @ffmpeg/util's helpers — saves a CDN dependency.
async function fetchFile(input) {
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  const res = await fetch(input);
  return new Uint8Array(await res.arrayBuffer());
}
async function toBlobURL(url, mimeType) {
  const buf = await (await fetch(url)).arrayBuffer();
  return URL.createObjectURL(new Blob([buf], { type: mimeType }));
}

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const dropzone = $('dropzone');
const fileInput = $('fileInput');
const pickBtn = $('pickBtn');
const editor = $('editor');
const preview = $('preview');
const badgeFormat = $('badgeFormat');
const badgeDims = $('badgeDims');
const badgeSize = $('badgeSize');
const badgeDuration = $('badgeDuration');
const resSlider = $('resSlider');
const resValue = $('resValue');
const resHint = $('resHint');
const qSlider = $('qSlider');
const qValue = $('qValue');
const estimate = $('estimate');
const filenameInput = $('filename');
const destPicker = $('destPicker');
const destFolder = $('destFolder');
const chooseFolderBtn = $('chooseFolderBtn');
const folderHint = $('folderHint');
const processBtn = $('processBtn');
const resetBtn = $('resetBtn');
const progressWrap = $('progressWrap');
const progressBar = $('progressBar');
const progressText = $('progressText');
const resultWrap = $('resultWrap');
const resultDelta = $('resultDelta');
const downloadLink = $('downloadLink');
const saveAgainBtn = $('saveAgainBtn');
const installBtn = $('installBtn');
const toast = $('toast');

// ---------- State ----------
const state = {
  file: null,         // File
  meta: null,         // { width, height, duration, sizeBytes, ext }
  outBlob: null,      // last result Blob
  outName: null,      // last suggested name
  folderHandle: null, // FileSystemDirectoryHandle (session only)
  ffmpeg: null,       // lazily loaded FFmpeg instance
};

const QUALITY_LABELS = ['tiny', 'small', 'medium', 'nice', 'visually lossless'];
const QUALITY_CRF    = [32,    28,      23,       20,     17];
// Empirical multipliers vs. typical "medium" (CRF 23) at the same resolution.
const QUALITY_FACTOR = [0.35,  0.55,    1.0,      1.55,   2.4];

const FFMPEG_VERSION = '0.12.10';
const CORE_BASE = `https://unpkg.com/@ffmpeg/core@${FFMPEG_VERSION}/dist/umd`;

// ---------- Init ----------
window.addEventListener('load', () => {
  showVersion();
  registerSW();
  hookInstallPrompt();
  hookDropzone();
  hookEditor();
  detectCapabilities();
});

function showVersion() {
  console.log(`%c[smol video] v${APP_VERSION}`, 'color:#a78bfa;font-weight:bold');
  const el = document.getElementById('appVersion');
  if (el) el.textContent = `v${APP_VERSION}`;
}

function registerSW() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  // Bust any HTTP caches on the SW script itself, so a refresh always picks up
  // the newest service worker code.
  navigator.serviceWorker
    .register(`./sw.js?v=${APP_VERSION}`, { updateViaCache: 'none' })
    .then((reg) => {
      // Re-check every minute while the tab is open in case we ship a fix
      // while the user has the app open.
      setInterval(() => reg.update().catch(() => {}), 60_000);
      reg.addEventListener('updatefound', () => {
        const incoming = reg.installing;
        if (!incoming) return;
        incoming.addEventListener('statechange', () => {
          // A new worker has installed AND we already had a controller —
          // i.e. this is an update, not the first install.
          if (incoming.state === 'installed' && navigator.serviceWorker.controller) {
            showToast('New version available — reloading…', 'good', 2000);
            setTimeout(() => location.reload(), 1500);
          }
        });
      });
    })
    .catch(() => {});
}

function hookInstallPrompt() {
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installBtn.hidden = false;
  });
  installBtn.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    installBtn.hidden = true;
  });
  window.addEventListener('appinstalled', () => { installBtn.hidden = true; });
}

function detectCapabilities() {
  const hasPicker = typeof window.showSaveFilePicker === 'function';
  const hasDir = typeof window.showDirectoryPicker === 'function';
  if (!hasPicker) destPicker.disabled = true;
  if (!hasDir) destFolder.disabled = true;
}

// ---------- Dropzone ----------
function hookDropzone() {
  pickBtn.addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) loadFile(fileInput.files[0]);
  });

  ['dragenter', 'dragover'].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    })
  );
  dropzone.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) loadFile(f);
  });
  // Make accidental drops elsewhere not navigate away.
  ['dragover', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => e.preventDefault()));
}

// ---------- Editor ----------
function hookEditor() {
  resSlider.addEventListener('input', updateResolutionUI);
  qSlider.addEventListener('input', updateQualityUI);
  destFolder.addEventListener('change', () => { chooseFolderBtn.hidden = !destFolder.checked; });
  destPicker.addEventListener('change', () => { chooseFolderBtn.hidden = true; });
  document.querySelector('input[name="dest"][value="downloads"]').addEventListener('change', () => {
    chooseFolderBtn.hidden = true;
  });

  chooseFolderBtn.addEventListener('click', async () => {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      state.folderHandle = handle;
      folderHint.hidden = false;
      folderHint.textContent = `Saving to: ${handle.name} (remembered for this session)`;
    } catch (e) {
      if (e?.name !== 'AbortError') showToast('Folder pick failed: ' + e.message, 'error');
    }
  });

  processBtn.addEventListener('click', () => transcodeAndSave());
  resetBtn.addEventListener('click', () => resetEditor());
  saveAgainBtn.addEventListener('click', () => saveBlob(state.outBlob, state.outName));
}

// ---------- Load file ----------
async function loadFile(file) {
  if (!isPlausibleVideo(file)) {
    showToast('That doesn’t look like a video file.', 'warn');
    return;
  }

  state.file = file;
  state.outBlob = null;
  resultWrap.hidden = true;
  progressWrap.hidden = true;

  // Probe metadata via a hidden video element (separate from the visible preview,
  // so we still get a width/height for files the browser can't actually decode for playback).
  // Mobile Chromium often won't bother loading metadata for an off-DOM element, so attach it.
  const probe = document.createElement('video');
  probe.preload = 'metadata';
  probe.muted = true;
  probe.playsInline = true;
  probe.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(probe);
  const url = URL.createObjectURL(file);
  probe.src = url;

  const meta = await new Promise((resolve) => {
    let resolved = false;
    const finish = (data) => {
      if (resolved) return;
      resolved = true;
      probe.removeAttribute('src');
      probe.load();
      probe.remove();
      resolve(data);
    };
    const onMeta = () => finish({
      width: probe.videoWidth || 0,
      height: probe.videoHeight || 0,
      duration: isFinite(probe.duration) ? probe.duration : 0,
    });
    probe.addEventListener('loadedmetadata', onMeta);
    probe.addEventListener('loadeddata', onMeta);
    probe.addEventListener('error', () => finish({ width: 0, height: 0, duration: 0 }));
    setTimeout(() => finish({ width: 0, height: 0, duration: 0 }), 10000);
  });

  const ext = (file.name.split('.').pop() || '').toLowerCase();
  state.meta = { ...meta, sizeBytes: file.size, ext };

  // Visible preview — may not work for WMV but that's fine; we still let users transcode.
  preview.src = url;

  // UI
  badgeFormat.textContent = (file.type || ext || 'unknown').toString();
  badgeDims.textContent = meta.width
    ? `${meta.width} × ${meta.height}`
    : 'dimensions unknown';
  badgeSize.textContent = formatBytes(file.size);
  badgeDuration.textContent = meta.duration ? formatDuration(meta.duration) : 'duration unknown';

  // Default filename: <stem>_smol.mp4
  const stem = file.name.replace(/\.[^.]+$/, '');
  filenameInput.value = `${stem}_smol.mp4`;
  filenameInput.placeholder = `${stem}_smol.mp4`;

  updateResolutionUI();
  updateQualityUI();
  warnIfRisky(file, ext);

  if (!meta.width || !meta.height) {
    showToast(
      'Your browser can’t preview this video (often HEVC / H.265). Conversion will still try — output will be H.264 and previewable.',
      'warn',
      7000
    );
  }

  dropzone.hidden = true;
  editor.hidden = false;
  editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function isPlausibleVideo(file) {
  if (file.type && file.type.startsWith('video/')) return true;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  return ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', '3gp', 'ts', 'mts'].includes(ext);
}

function warnIfRisky(file, ext) {
  if (ext === 'wmv') {
    showToast(
      'WMV input may not decode — newer VC-1 streams aren’t supported. Try anyway, or convert first.',
      'warn',
      6000
    );
  } else if (file.size > 1.5 * 1024 ** 3) {
    showToast(
      'That’s a big file (>1.5 GB). The browser may run out of memory mid-transcode.',
      'warn',
      6000
    );
  }
}

function resetEditor() {
  if (preview.src) URL.revokeObjectURL(preview.src);
  preview.removeAttribute('src');
  state.file = null;
  state.meta = null;
  state.outBlob = null;
  editor.hidden = true;
  dropzone.hidden = false;
  fileInput.value = '';
  resultWrap.hidden = true;
  progressWrap.hidden = true;
  saveAgainBtn.hidden = true;
}

// ---------- UI calculations ----------
function getOutputDims() {
  const pct = parseInt(resSlider.value, 10) / 100;
  const w = state.meta?.width || 0;
  const h = state.meta?.height || 0;
  if (!w || !h) return { w: 0, h: 0, pct };
  // H.264 requires even dimensions.
  const ow = Math.max(2, Math.round((w * pct) / 2) * 2);
  const oh = Math.max(2, Math.round((h * pct) / 2) * 2);
  return { w: ow, h: oh, pct };
}

function updateResolutionUI() {
  const { w, h, pct } = getOutputDims();
  resValue.textContent = `${Math.round(pct * 100)}%`;
  resHint.textContent = w
    ? `Output: ${w} × ${h}`
    : `Output: ${Math.round(pct * 100)}% of original (dimensions read at encode time)`;
  updateEstimate();
}

function updateQualityUI() {
  const i = parseInt(qSlider.value, 10);
  qValue.textContent = QUALITY_LABELS[i];
  updateEstimate();
}

function updateEstimate() {
  if (!state.meta || !state.file) { estimate.textContent = '—'; return; }
  const { pct } = getOutputDims();
  const q = parseInt(qSlider.value, 10);
  // Pixel-area scaling dominates bitrate at same CRF; quality factor adjusts the CRF effect.
  const factor = pct * pct * QUALITY_FACTOR[q];
  const guess = Math.max(64 * 1024, state.file.size * factor);
  const pctSaved = Math.max(0, 1 - factor);
  estimate.textContent = `~${formatBytes(guess)} (${Math.round(pctSaved * 100)}% smaller)`;
}

// ---------- FFmpeg ----------
async function ensureFfmpeg() {
  if (state.ffmpeg) return state.ffmpeg;
  setProgress(0, 'Loading the engine… (~30 MB, one time)');
  const ff = new FFmpeg();
  ff.on('log', ({ message }) => {
    // Parse stream info to back-fill metadata when the browser couldn't preview the file.
    parseFfmpegLog(message);
    // eslint-disable-next-line no-console
    console.debug('[ffmpeg]', message);
  });
  ff.on('progress', ({ progress }) => {
    const p = Math.max(0, Math.min(1, progress));
    setProgress(p, `Encoding… ${Math.round(p * 100)}%`);
  });
  // No classWorkerURL on purpose. FFmpeg's UMD build defaults to a classic,
  // self-contained worker (vendor/ffmpeg/814.ffmpeg.js, same-origin). Passing
  // classWorkerURL forces type:"module", and the esm.sh module worker has
  // leading-slash imports that 404 from a Blob — that's the silent hang we hit.
  setProgress(0.05, 'Fetching ffmpeg-core (~30 MB)…');
  const [coreURL, wasmURL] = await Promise.all([
    toBlobURL(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
    toBlobURL(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
  ]);

  setProgress(0.1, 'Starting the engine…');
  // Fail loudly instead of hanging if anything inside the worker goes wrong.
  await Promise.race([
    ff.load({ coreURL, wasmURL }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('ffmpeg failed to start within 60 seconds')), 60_000)
    ),
  ]);
  state.ffmpeg = ff;
  return ff;
}

// Parse `ffmpeg -i` style log lines to recover dimensions / duration when
// the browser can't decode the file (e.g. HEVC). Updates the badges live.
function parseFfmpegLog(line) {
  if (!state.meta || !line) return;
  if (!state.meta.width || !state.meta.height) {
    const m = line.match(/Video:[^,]*,[^,]*,\s*(\d{2,5})x(\d{2,5})/);
    if (m) {
      const w = parseInt(m[1], 10);
      const h = parseInt(m[2], 10);
      if (w && h) {
        state.meta.width = w;
        state.meta.height = h;
        badgeDims.textContent = `${w} × ${h}`;
        updateResolutionUI();
      }
    }
  }
  if (!state.meta.duration) {
    const d = line.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (d) {
      const dur = parseInt(d[1], 10) * 3600 + parseInt(d[2], 10) * 60 + parseFloat(d[3]);
      if (dur > 0) {
        state.meta.duration = dur;
        badgeDuration.textContent = formatDuration(dur);
      }
    }
  }
}

async function transcodeAndSave() {
  if (!state.file) return;
  processBtn.disabled = true;
  resultWrap.hidden = true;
  progressWrap.hidden = false;

  try {
    const ff = await ensureFfmpeg();

    const inExt = state.meta.ext || 'mp4';
    const inputName = `in.${inExt}`;
    const outputName = 'out.mp4';

    setProgress(0, 'Reading file…');
    await ff.writeFile(inputName, await fetchFile(state.file));

    const { pct } = getOutputDims();
    const crf = QUALITY_CRF[parseInt(qSlider.value, 10)];

    // Ratio-based scale works whether or not we know source dims.
    // trunc(.../2)*2 keeps the result on even pixels (H.264 requirement).
    const scaleExpr = `scale='trunc(iw*${pct}/2)*2':'trunc(ih*${pct}/2)*2':flags=lanczos`;

    const args = [
      '-i', inputName,
      '-vf', scaleExpr,
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', String(crf),
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outputName,
    ];

    setProgress(0, 'Encoding…');
    const code = await ff.exec(args);
    if (code !== 0) throw new Error('ffmpeg exited with code ' + code);

    setProgress(1, 'Finalizing…');
    const data = await ff.readFile(outputName);
    const blob = new Blob([data.buffer], { type: 'video/mp4' });

    // Tidy MEMFS so a second run doesn't compound.
    try { await ff.deleteFile(inputName); } catch {}
    try { await ff.deleteFile(outputName); } catch {}

    const outName = sanitizeFilename(filenameInput.value || `${state.file.name}_smol.mp4`);
    state.outBlob = blob;
    state.outName = outName;

    await saveBlob(blob, outName);
    showResult(state.file.size, blob.size);
  } catch (err) {
    console.error(err);
    showToast('Couldn’t shrink that file: ' + (err?.message || err), 'error', 7000);
    progressWrap.hidden = true;
  } finally {
    processBtn.disabled = false;
  }
}

function setProgress(p, label) {
  progressBar.style.width = `${Math.round(p * 100)}%`;
  if (label) progressText.textContent = label;
}

function showResult(beforeBytes, afterBytes) {
  const saved = beforeBytes - afterBytes;
  const pct = saved > 0 ? Math.round((saved / beforeBytes) * 100) : 0;
  resultDelta.textContent =
    saved > 0
      ? `${formatBytes(beforeBytes)} → ${formatBytes(afterBytes)} (−${pct}%)`
      : `${formatBytes(afterBytes)} (no size reduction)`;
  if (state.outBlob && state.outName) {
    if (downloadLink.dataset.url) URL.revokeObjectURL(downloadLink.dataset.url);
    const url = URL.createObjectURL(state.outBlob);
    downloadLink.href = url;
    downloadLink.download = state.outName;
    downloadLink.dataset.url = url;
  }
  saveAgainBtn.hidden = !state.folderHandle;
  resultWrap.hidden = false;
  progressWrap.hidden = true;
}

// ---------- Saving ----------
async function saveBlob(blob, suggestedName) {
  if (!blob) return;
  const dest = document.querySelector('input[name="dest"]:checked')?.value || 'downloads';

  if (dest === 'folder' && state.folderHandle) {
    try {
      const perm = await ensureRWPermission(state.folderHandle);
      if (!perm) throw new Error('No permission for the chosen folder.');
      const fileHandle = await state.folderHandle.getFileHandle(suggestedName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      showToast(`Saved to ${state.folderHandle.name}/${suggestedName}`, 'good');
      return;
    } catch (e) {
      console.warn(e);
      showToast('Folder save failed, falling back to Downloads.', 'warn');
    }
  }

  if (dest === 'picker' && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      showToast('Saved.', 'good');
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return; // user cancelled
      console.warn(e);
      showToast('Save dialog failed, falling back to Downloads.', 'warn');
    }
  }

  // Default: trigger a download.
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  showToast('Downloaded.', 'good');
}

async function ensureRWPermission(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  if ((await handle.requestPermission(opts)) === 'granted') return true;
  return false;
}

// ---------- Helpers ----------
function formatBytes(n) {
  if (!n && n !== 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function formatDuration(s) {
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${m}:${String(ss).padStart(2, '0')}`;
}

function sanitizeFilename(name) {
  let n = name.replace(/[\\/:*?"<>|]+/g, '_').trim();
  if (!n) n = 'smol.mp4';
  if (!/\.[a-z0-9]+$/i.test(n)) n += '.mp4';
  return n;
}

let toastTimer;
function showToast(message, kind = '', ms = 3500) {
  toast.textContent = message;
  toast.className = 'toast ' + kind;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, ms);
}
