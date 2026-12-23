'use strict';
const $ = (id) => document.getElementById(id);
let gainMode = 'HARDWARE';
const UI_KEY = 'espSdrUi';
function loadUiPrefs() {
  try {
    const v = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (e) { return {}; }
}
function saveUiPrefs(patch) {
  try { localStorage.setItem(UI_KEY, JSON.stringify({ ...loadUiPrefs(), ...patch })); } catch (e) {}
}
const uiPrefs = loadUiPrefs();
let waterfallThemeName = uiPrefs.waterfallTheme === 'classic' ? 'classic' : 'websdr';
let settingsOpen = uiPrefs.settingsOpen !== false;

function typingTarget(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !['checkbox', 'radio', 'button', 'submit', 'range', 'color'].includes(el.type);
  return false;
}

function makeLut(stops) {
  return Array.from({ length: 256 }, (_, i) => {
    const p = (i / 255) * (stops.length - 1),
      j = Math.min(stops.length - 2, Math.floor(p)),
      t = p - j;
    return stops[j].map((v, k) => Math.round(v * (1 - t) + stops[j + 1][k] * t));
  });
}
function makeLut32(palette) {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = palette[i];
    t[i] = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  }
  return t;
}
const WATERFALL_THEMES = {
  classic: {
    label: 'Classic',
    background: '#080b12',
    stops: [[3,8,23],[18,31,81],[38,63,153],[30,139,181],[66,213,174],[217,237,103],[255,162,61],[255,244,228]],
  },
  websdr: {
    label: 'WebSDR',
    background: '#000014',
    stops: [[0,0,0],[0,0,40],[20,0,80],[90,0,140],[170,40,170],[255,120,80],[255,255,255]],
  },
};
function waterfallPalette(name) {
  const theme = WATERFALL_THEMES[name] || WATERFALL_THEMES.classic;
  if (!theme._lut) { theme._lut = makeLut(theme.stops); theme._lut32 = makeLut32(theme._lut); }
  return { name: WATERFALL_THEMES[name] ? name : 'classic', background: theme.background, lut: theme._lut, lut32: theme._lut32 };
}
let activePalette = waterfallPalette(waterfallThemeName);

// ---- sonification (Web Audio, off by default) ------------------------------
// Not demodulation: maps spectrum position -> pitch and level -> loudness.
function sonifyFreqHz(frac, minHz = 180, maxHz = 2200) {
  const f = clamp(Number(frac) || 0, 0, 1);
  return minHz * Math.pow(maxHz / minHz, f);
}
function sonifyLevel(dbfs, squelchDbfs, floorDbfs = -120) {
  const d = Number(dbfs);
  if (!Number.isFinite(d) || d < squelchDbfs) return 0;
  const denom = Math.max(6, squelchDbfs - floorDbfs);
  return clamp((d - squelchDbfs) / denom, 0, 1);
}

// ---- panorama (sweep) pure helpers ----------------------------------------
// Each step tunes to a whole MHz center, captures one span, and keeps the
// middle 80% (trimming 10% from each edge). With a 0.75 x span step the
// kept slices overlap slightly, so they tile without seams.
const PANO_STEP_FRAC = 0.75;
const PANO_CORE_FRAC = 0.8;
function panoramaCoreFrac(stepFrac) {
  // Keep a little overlap even at 0.8 x span so whole-MHz center rounding
  // cannot leave seams between stitched slices.
  return clamp((Number(stepFrac) || PANO_STEP_FRAC) + 0.08, 0.8, 0.95);
}
function panoramaCenters(start, stop, spanMhz, min, max, stepFrac = PANO_STEP_FRAC, coreFrac = panoramaCoreFrac(stepFrac)) {
  const a = Math.round(Number(start)),
    b = Math.round(Number(stop));
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(spanMhz > 0)) return [];
  const lo = clamp(a, min, max),
    hi = clamp(b, min, max);
  if (hi <= lo) return [];
  const step = Math.max(1, spanMhz * stepFrac),
    edge = (spanMhz * (1 - coreFrac)) / 2;
  const centers = [clamp(Math.round(lo + edge - 0.05 * step), min, max)];
  while (centers.length < 10000) {
    const last = centers[centers.length - 1];
    if (last >= max || last + edge >= hi) break;
    const next = clamp(Math.round(last + step), min, max);
    if (next === last) break;
    centers.push(next);
  }
  return centers;
}
// Stitch fresh captures onto [start, stop] with `bins` output columns.
// Captures with fresh:false (or no spectrum) contribute nothing: those columns
// stay NaN so the renderer shows a visible gap instead of old data.
function stitchPanorama(captures, start, stop, bins, coreFrac = panoramaCoreFrac(PANO_STEP_FRAC)) {
  const out = new Float32Array(bins).fill(NaN),
    coverage = new Uint8Array(bins),
    width = stop - start;
  if (!(width > 0) || !(bins > 0)) return { spectrum: out, coverage };
  const trim = (1 - clamp(coreFrac, 0.5, 0.98)) / 2;
  for (const cap of captures) {
    if (!cap || !cap.fresh || !cap.spectrum?.length || !(cap.rate > 0)) continue;
    const n = cap.spectrum.length,
      spanMhz = cap.rate / 1e6;
    const j0 = trim * n,
      j1 = (1 - trim) * n;
    for (let i = 0; i < bins; i++) {
      const fMHz = start + ((i + 0.5) / bins) * width;
      const j = ((fMHz - cap.centerMHz) / spanMhz + 0.5) * n;
      if (j < j0 || j > j1) continue;
      const a = Math.max(0, Math.floor(j)),
        b = Math.min(n - 1, Math.ceil(j));
      const v = a === b ? cap.spectrum[a] : cap.spectrum[a] + (cap.spectrum[b] - cap.spectrum[a]) * (j - a);
      if (!Number.isFinite(v)) continue;
      // Overlapping cores: average in linear power for 'avg', or take max.
      if (!coverage[i]) { out[i] = v; coverage[i] = 1; }
      else if (cap.combine === 'max' || out[i] === undefined) out[i] = Math.max(out[i], v);
      else out[i] = 10 * Math.log10((10 ** (out[i] / 10) + 10 ** (v / 10)) / 2);
    }
  }
  return { spectrum: out, coverage };
}
// Combine several fresh snapshots from one tuned center into one dBFS spectrum.
function combineSpectra(snapshots, mode) {
  const list = (snapshots || []).filter((s) => s && s.length);
  if (!list.length) return null;
  const n = Math.min(...list.map((s) => s.length)),
    out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (mode === 'max') {
      let best = -Infinity;
      for (const s of list) if (Number.isFinite(s[i]) && s[i] > best) best = s[i];
      out[i] = best;
    } else {
      let sum = 0, count = 0;
      for (const s of list) {
        const v = s[i];
        if (Number.isFinite(v)) { sum += 10 ** (v / 10); count++; }
      }
      out[i] = count ? 10 * Math.log10(sum / count) : NaN;
    }
  }
  return out;
}
function clampSweepNumber(value, min, max, fallback) {
  const n = Number(value);
  return clamp(Number.isFinite(n) ? Math.round(n) : fallback, min, max);
}
function estimatePanorama(start, stop, spanMhz, min, max, opts = {}) {
  const stepFrac = clamp(Number(opts.stepFrac) || PANO_STEP_FRAC, 0.25, 0.8),
    coreFrac = panoramaCoreFrac(stepFrac),
    centers = panoramaCenters(start, stop, spanMhz, min, max, stepFrac, coreFrac),
    snapshots = clampSweepNumber(opts.snapshots, 1, 20, 1),
    settleMs = clampSweepNumber(opts.settleMs, 0, 2000, 150),
    perCaptureMs = Math.max(0, Number(opts.perCaptureMs) || 10);
  const estimatedMs = centers.length * (settleMs + snapshots * perCaptureMs) + (centers.length > 1 ? 30 : 0);
  return { centers, steps: centers.length, stepFrac, coreFrac, snapshots, settleMs, estimatedMs };
}
function formatSweepTime(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  if (total < 60000) return `${(total / 1000).toFixed(1)} s`;
  return `${Math.floor(total / 60000)} min ${String(Math.round((total % 60000) / 1000)).padStart(2, '0')} s`;
}
function panoramaFrequencyAt(frac, start, stop) {
  return start + clamp(Number(frac) || 0, 0, 1) * (stop - start);
}
// Axis/grid/header display config for a stitched sweep in Hz.
function panoramaDisplayRange(start, stop) {
  const lo = Number(start), hi = Number(stop);
  return { frequency: (lo + hi) / 2, rate: (hi - lo) * 1e6 };
}
// Expand stitched sweep history (newest first) into waterfall pixel rows of
// `rowHeight` each, clipped to the panel height. null entries stay null so the
// painter draws a visible gap; remaining space is filled with the background.
function expandPanoRows(history, height, rowHeight) {
  const H = Math.max(0, Math.floor(Number(height) || 0)),
    rh = Math.max(1, Math.floor(Number(rowHeight) || 1));
  const out = [];
  if (!(H > 0) || !Array.isArray(history)) return out;
  for (let i = 0; i < history.length && out.length < H; i++) {
    const entry = history[i],
      row = entry && typeof entry === 'object' && 'spectrum' in entry ? entry.spectrum : entry;
    for (let k = 0; k < rh && out.length < H; k++) out.push(row || null);
  }
  return out;
}

const sonify = {
  ctx: null,
  osc: null,
  gain: null,
  enabled: false,
  muted: false,
  mode: (uiPrefs.sonifyMode === 'cursor' ? 'cursor' : 'peak'),
  squelch: Number.isFinite(Number(uiPrefs.sonifySquelch)) ? clamp(Number(uiPrefs.sonifySquelch), -140, -20) : -90,
  volume: Number.isFinite(Number(uiPrefs.sonifyVolume)) ? clamp(Number(uiPrefs.sonifyVolume), 0, 100) : 20,
  cursorFrac: 0.5,
  cursorDbfs: -140,
};

function sonifyEnsure() {
  if (sonify.ctx) return sonify.ctx;
  const Ctx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || null;
  if (!Ctx) return null;
  const ctx = new Ctx();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 440;
  gain.gain.value = 0.0001;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  sonify.ctx = ctx;
  sonify.osc = osc;
  sonify.gain = gain;
  return ctx;
}

async function sonifySetEnabled(on) {
  sonify.enabled = !!on;
  saveUiPrefs({ sonifyOn: sonify.enabled });
  if (!sonify.enabled) { sonifyApply(0, 440); return; }
  const ctx = sonifyEnsure();
  if (ctx && ctx.state === 'suspended') {
    try { await ctx.resume(); } catch (e) {}
  }
}

function sonifyApply(level, freqHz) {
  if (!sonify.gain || !sonify.osc || !sonify.ctx) return;
  const now = sonify.ctx.currentTime;
  const vol = sonify.muted ? 0 : (sonify.volume / 100);
  // gentle loudness curve; keep it quiet
  const target = clamp(level, 0, 1) * vol * 0.18;
  const f = clamp(freqHz || 440, 80, 4000);
  sonify.gain.gain.cancelScheduledValues(now);
  sonify.gain.gain.setTargetAtTime(Math.max(0.0001, target), now, 0.05);
  sonify.osc.frequency.cancelScheduledValues(now);
  sonify.osc.frequency.setTargetAtTime(f, now, 0.06);
}

function sonifyUpdateFromSpectrum(values) {
  if (!sonify.enabled || !sonify.ctx) return;
  if (!values || !values.length) { sonifyApply(0, 440); return; }
  let frac = sonify.cursorFrac;
  let dbfs = sonify.cursorDbfs;
  if (sonify.mode !== 'cursor') {
    let best = 0;
    for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
    frac = best / Math.max(1, values.length - 1);
    dbfs = values[best];
  } else if (latest && latest.spectrum && latest.spectrum.length) {
    const i = Math.max(0, Math.min(latest.spectrum.length - 1, Math.round(frac * (latest.spectrum.length - 1))));
    dbfs = latest.spectrum[i];
  }
  sonifyApply(sonifyLevel(dbfs, sonify.squelch, Number($('floor').value) || -120), sonifyFreqHz(frac));
}

function applyWaterfallTheme(name, persist) {
  waterfallThemeName = WATERFALL_THEMES[name] ? name : 'classic';
  activePalette = waterfallPalette(waterfallThemeName);
  if (persist) saveUiPrefs({ waterfallTheme: waterfallThemeName });
  const sel = $('waterfallTheme');
  if (sel && sel.value !== waterfallThemeName) sel.value = waterfallThemeName;
  if (typeof redrawWater === 'function') {
    if (typeof water !== 'undefined' && water) { wc.fillStyle = activePalette.background; wc.fillRect(0, 0, water.width, water.height); }
    redrawWater();
  }
}

function preferredSampleRate(rates = radio.rxRates) {
  return rates.includes(80000000) ? 80000000 : Math.max(...rates);
}
function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
function normalizeTuneMHz(value, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return Math.round((Number(min) + Number(max)) / 2);
  return clamp(n, Number(min), Number(max));
}
const MEMORIES_KEY = 'espSdrMemories';
function normalizeMemory(raw, min = 100, max = 6000) {
  if (!raw || typeof raw !== 'object' || !Number.isFinite(Number(raw.frequency))) return null;
  const frequency = normalizeTuneMHz(raw.frequency, min, max);
  const rate = Number(raw.rate), bandwidth = Number(raw.bandwidth), gain = Number(raw.gain);
  return {
    id: String(raw.id || `${frequency}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    label: String(raw.label ?? '').trim().slice(0, 40) || `${frequency} MHz`,
    frequency,
    rate: Number.isFinite(rate) && rate > 0 ? Math.round(rate) : 80000000,
    bandwidth: Number.isFinite(bandwidth) && bandwidth >= 0 ? Math.round(bandwidth) : 0,
    gainMode: raw.gainMode === 'MANUAL' ? 'MANUAL' : 'HARDWARE',
    gain: Number.isFinite(gain) ? Math.round(clamp(gain, 0, 127)) : 40,
  };
}
function parseMemories(text, min = 100, max = 6000) {
  let data;
  try { data = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return null; }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.memories) ? data.memories : null;
  if (!list) return null;
  const out = [], seen = new Set();
  for (const item of list) {
    const m = normalizeMemory(item, min, max);
    if (!m) continue;
    let id = m.id, k = 2;
    while (seen.has(id)) id = `${m.id}-${k++}`;
    m.id = id;
    seen.add(id);
    out.push(m);
  }
  return out;
}
function serializeMemories(list) {
  return JSON.stringify({ version: 1, memories: Array.isArray(list) ? list : [] }, null, 2);
}
function mergeMemories(existing, imported) {
  const out = Array.isArray(existing) ? existing.slice() : [];
  for (const m of imported || []) {
    const idx = out.findIndex((e) => e.id === m.id);
    if (idx >= 0) out[idx] = m;
    else out.push(m);
  }
  return out;
}
function syncNumberPair(rangeEl, numEl) {
  if (!rangeEl || !numEl) return;
  numEl.min = rangeEl.min; numEl.max = rangeEl.max; numEl.step = rangeEl.step; numEl.value = rangeEl.value;
}
function setControlValue(id, value) {
  const r = $(id), n = $(id + 'Num');
  if (r) r.value = String(value);
  if (n) n.value = String(r ? r.value : value);
}
function applyRadioProfile() {
  const tuning = radio.frequencyInput();
  $('frequency').min = tuning.min;
  $('frequency').max = tuning.max;
  $('frequency').step = tuning.step;
  const ss = $('sweepStart'), se = $('sweepStop');
  if (ss && se) {
    for (const el of [ss, se]) { el.min = tuning.min; el.max = tuning.max; el.step = tuning.step; }
    const lo = clamp(tuneFrequency - 40, tuning.min, tuning.max);
    const hi = clamp(tuneFrequency + 40, tuning.min, tuning.max);
    ss.value = String(lo);
    se.value = String(hi);
  }
  $('gain').min = radio.gainMin;
  $('gain').max = radio.gainMax;
  $('gain').step = radio.gainStep;
  $('gain').value = Math.min(Math.max(40, radio.gainMin), radio.gainMax);
  syncNumberPair($('gain'), $('gainNum'));
  $('gainValue').textContent = `${$('gain').value} / ${radio.gainMax}`;
  const sg = $('sweepGain');
  if (sg && typeof pano !== 'undefined') {
    sg.min = radio.gainMin;
    sg.max = radio.gainMax;
    sg.step = radio.gainStep;
    pano.gain = clamp(pano.gain, radio.gainMin, radio.gainMax);
    sg.value = String(pano.gain);
    syncNumberPair(sg, $('sweepGainNum'));
    if ($('sweepGainControl')) $('sweepGainControl').hidden = !radio.hasGain;
    if (typeof syncSweepUi === 'function') syncSweepUi();
  }
  if (!radio.hasGain || (!radio.hasHardwareAgc && gainMode === 'HARDWARE')) gainMode = 'MANUAL';
  for (const [id, rates] of [['rate', radio.rxRates]]) {
    for (const o of $(id).options) o.disabled = !rates.includes(Number(o.value));
    $(id).value = String(preferredSampleRate(rates));
  }
  const bandwidth = radio.bandwidthRange;
  analogBandwidth = bandwidth
    ? bandwidth[0] <= 20 && bandwidth[1] >= 20 && (20 - bandwidth[0]) % bandwidth[2] === 0
      ? 20
      : bandwidth[3]
    : 0;
  $('bandwidthControl').hidden = !bandwidth;
  if (bandwidth) {
    $('bandwidth').min = bandwidth[0];
    $('bandwidth').max = bandwidth[1];
    $('bandwidth').step = bandwidth[2];
    $('bandwidth').value = analogBandwidth || bandwidth[1];
  }
  for (const option of $('bits').options) option.disabled = !radio.sampleBits.includes(Number(option.value));
  if (!radio.sampleBits.includes(Number($('bits').value))) $('bits').value = String(radio.sampleBits[0]);

  if (!radio.validFrequency(tuneFrequency)) {
    tuneFrequency = 2412;
    $('frequency').value = '2412';
  } else if (typeof radio.nearestFrequency === 'function') {
    tuneFrequency = radio.nearestFrequency(tuneFrequency);
    $('frequency').value = String(tuneFrequency);
  }
  state();
  labels();
}
let spectrumMode = false,
  connectionBusy = false,
  firmwareHandoff = false;
let firmwareCheck = 0,
  firmwareUpdate = null;
let connected = false,
  paused = false,
  latest = null,
  trace = null,
  maximum = null,
  previous = 0,
  key = '',
  running = false,
  tuneFrequency = 2412,
  analogBandwidth = 20;
let loopDone = Promise.resolve();
const pano = {
  active: false,
  running: false,
  cancel: false,
  start: 2400,
  stop: 2484,
  bins: 2048,
  centers: [],
  captures: [],
  history: [],
  current: null,
  spectrum: null,
  coverage: null,
  elapsedMs: 0,
  lastSweepMs: 0,
  totalElapsedMs: 0,
  sweepCount: 0,
  gaps: 0,
  repeat: uiPrefs.sweepRepeat === true,
  rowHeight: Number.isFinite(Number(uiPrefs.sweepRowHeight))
    ? clamp(Math.round(Number(uiPrefs.sweepRowHeight)), 1, 20)
    : 6,
  stepFrac: clamp(Number(uiPrefs.sweepStepFrac) || PANO_STEP_FRAC, 0.25, 0.8),
  snapshots: clampSweepNumber(uiPrefs.sweepSnapshots, 1, 20, 1),
  combine: uiPrefs.sweepCombine === 'max' ? 'max' : 'avg',
  settleMs: clampSweepNumber(uiPrefs.sweepSettleMs, 0, 2000, 150),
  gain: Number.isFinite(Number(uiPrefs.sweepGain)) ? Math.round(Number(uiPrefs.sweepGain)) : 40,
  saved: null,
};
const spec = $('spectrum'),
  water = $('waterfall'),
  sc = spec.getContext('2d'),
  wc = water.getContext('2d');
const lut = activePalette.lut;

// ---- display zoom (wheel), pan (drag), reset (double-click) -------------
// view = visible fraction [a, b] of the received span; the waterfall keeps its
// rows (newest first) so it can be redrawn for any view.
let view = { a: 0, b: 1 },
  waterHist = [],
  drag = null,
  suppressClick = false,
  keepView = false,
  tuneClick = null;
var specCov = 0; // fraction of the received samples that went through an on-chip FFT
function viewFrac(x, el) {
  const r = el.getBoundingClientRect();
  return view.a + ((x - r.left) / r.width) * (view.b - view.a);
}
function setView(a, b, free) {
  const nb = (latest && latest.fft) || 2048,
    minW = Math.max(8 / nb, 1 / 1024);
  let w = Math.max(minW, Math.min(1, b - a));
  if (free) {
    b = a + w;
  } else if (w >= 1) {
    a = 0;
    b = 1;
  } else {
    a = Math.max(0, Math.min(1 - w, a));
    b = a + w;
  }
  view = { a, b };
  redrawWater();
  draw();
  labels();
}
// released beyond the received span: retune the LO by whole MHz so the view centre is covered
function retuneToView() {
  const c = latest || config(),
    span = c.rate / 1e6,
    shift = Math.round(((view.a + view.b) / 2 - 0.5) * span);
  if (!connected || !shift) {
    setView(view.a, view.b);
    return;
  }
  const lo0 = loFrequency();
  tuneFrequency = radio.nearestFrequency(tuneFrequency + shift);
  $('frequency').value = tuneFrequency;
  const d = (loFrequency() - lo0) / span;
  keepView = true;
  setView(view.a - d, view.b - d);
}
function wmap(W, nb) {
  if (!waterMap || waterMap.W !== W || waterMap.nb !== nb || waterMap.a !== view.a || waterMap.b !== view.b) {
    const lo = new Uint16Array(W),
      hi = new Uint16Array(W),
      span = view.b - view.a;
    for (let x = 0; x < W; x++) {
      const f0 = view.a + (x / W) * span,
        f1 = view.a + ((x + 1) / W) * span;
      lo[x] = Math.max(0, Math.min(nb, Math.floor(f0 * nb)));
      hi[x] = Math.max(lo[x], Math.min(nb, Math.ceil(f1 * nb)));
    }
    waterMap = { W, nb, a: view.a, b: view.b, lo, hi };
  }
  return waterMap;
}
function paintRows(rows, y0) {
  const n = rows.length;
  if (!n) return;
  const W = water.width,
    nb = rows[0].length,
    m = wmap(W, nb),
    floor = Number($('floor').value),
    range = Number($('range').value),
    scale = 255 / range;
  const lut32 = activePalette.lut32;
  const img = wc.createImageData(W, n),
    px = new Uint32Array(img.data.buffer),
    lo = m.lo,
    hi = m.hi;
  for (let r = 0; r < n; r++) {
    const row = rows[r],
      base = r * W;
    for (let x = 0; x < W; x++) {
      let v = hi[x] > lo[x] ? row[lo[x]] : -Infinity;
      for (let j = lo[x] + 1; j < hi[x]; j++) if (row[j] > v) v = row[j];
      let q = (v - floor) * scale;
      q = q < 0 ? 0 : q > 255 ? 255 : q | 0;
      px[base + x] = lut32[q];
    }
  }
  wc.putImageData(img, 0, y0);
}
function pushWater(rowsNewestFirst) {
  waterHist = rowsNewestFirst.concat(waterHist);
  if (waterHist.length > water.height) waterHist.length = water.height;
}
const PANO_GAP_COLOR = '#3a2024';
function paintPanoRows(rows, y0) {
  const n = rows.length;
  if (!n) return;
  const W = water.width,
    floor = Number($('floor').value),
    range = Number($('range').value),
    scale = 255 / range,
    lut32 = activePalette.lut32,
    gap32 = ((255 << 24) | (0x24 << 16) | (0x20 << 8) | 0x3a) >>> 0;
  const img = wc.createImageData(W, n),
    px = new Uint32Array(img.data.buffer);
  for (let r = 0; r < n; r++) {
    const row = rows[r],
      base = r * W;
    if (!row) { px.fill(gap32, base, base + W); continue; }
    for (let x = 0; x < W; x++) {
      const v = row[Math.min(row.length - 1, Math.floor((x / W) * row.length))];
      if (!Number.isFinite(v)) { px[base + x] = gap32; continue; }
      let q = (v - floor) * scale;
      q = q < 0 ? 0 : q > 255 ? 255 : q | 0;
      px[base + x] = lut32[q];
    }
  }
  wc.putImageData(img, 0, y0);
}
function redrawWater() {
  wc.fillStyle = activePalette.background;
  wc.fillRect(0, 0, water.width, water.height);
  if (typeof pano !== 'undefined' && pano.active) {
    const rows = expandPanoRows(pano.history, water.height, pano.rowHeight);
    // Thin preview of the sweep in progress at the top, above committed history.
    if (pano.current) rows.unshift(pano.current);
    paintPanoRows(rows.slice(0, water.height), 0);
    return;
  }
  paintRows(waterHist.slice(0, water.height), 0);
}
for (const el of [spec, water, $('axisCanvas')]) {
  el.addEventListener(
    'wheel',
    (e) => {
      if (typeof pano !== 'undefined' && pano.active) return;
      clearTimeout(tuneClick);
      e.preventDefault();
      const f = viewFrac(e.clientX, el),
        k = e.deltaY < 0 ? 0.8 : 1.25,
        a = f - (f - view.a) * k;
      setView(a, a + (view.b - view.a) * k);
    },
    { passive: false },
  );
  el.addEventListener('mousedown', (e) => {
    clearTimeout(tuneClick);
    if (e.button === 0 && !(typeof pano !== 'undefined' && pano.active))
      drag = { x: e.clientX, a: view.a, b: view.b, el, moved: false };
  });
  el.addEventListener('dblclick', (e) => {
    if (typeof pano !== 'undefined' && pano.active) return;
    clearTimeout(tuneClick);
    e.preventDefault();
    setView(0, 1);
  });
  el.title = 'Wheel: zoom · drag: pan (past the edge = retune) · double-click: full span · click: tune';
}
window.addEventListener('mousemove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (!drag.moved && Math.abs(dx) < 4) return;
  drag.moved = true;
  const r = drag.el.getBoundingClientRect(),
    d = (dx / r.width) * (drag.b - drag.a);
  setView(drag.a - d, drag.b - d, connected);
});
window.addEventListener('mouseup', () => {
  if (drag && drag.moved) suppressClick = true;
  const was = drag && drag.moved;
  drag = null;
  if (was && (view.a < -1e-9 || view.b > 1 + 1e-9)) retuneToView();
});
// ---- frequency axis: nice 1-2-5 ticks, shared with the spectrum grid -------
function axisTicks(c, W) {
  const span = (view.b - view.a) * c.rate,
    f0 = c.frequency * 1e6 + (view.a - 0.5) * c.rate,
    f1 = f0 + span;
  const raw = span / Math.max(2, W / 110),
    p = 10 ** Math.floor(Math.log10(raw)),
    m = raw / p,
    step = (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p,
    minor = step / (step / p === 2 ? 4 : 5);
  const x = (f) => ((f - f0) / span) * W,
    major = [],
    minors = [];
  for (let f = Math.ceil(f0 / minor) * minor; f <= f1; f += minor) {
    const r = Math.round(f / minor) * minor;
    if (Math.abs(r / step - Math.round(r / step)) < 1e-6) major.push(r);
    else minors.push(r);
  }
  return { step, major, minors, x };
}
function drawAxis(c) {
  const el = $('axisCanvas');
  if (!el) return;
  const d = Math.min(devicePixelRatio || 1, 2),
    W = Math.round(el.clientWidth * d),
    H = Math.round(el.clientHeight * d);
  if (el.width !== W || el.height !== H) {
    el.width = W;
    el.height = H;
  }
  const g = el.getContext('2d');
  g.fillStyle = '#0c111c';
  g.fillRect(0, 0, W, H);
  if (!c || !c.rate) return;
  const t = axisTicks(c, W),
    dec = Math.max(0, Math.ceil(-Math.log10(t.step / 1e6) - 1e-9));
  g.strokeStyle = '#4b5878';
  g.lineWidth = d;
  g.beginPath();
  for (const f of t.minors) {
    const x = Math.round(t.x(f)) + 0.5;
    g.moveTo(x, 0);
    g.lineTo(x, 4 * d);
  }
  g.stroke();
  g.strokeStyle = '#a1adb2';
  g.beginPath();
  for (const f of t.major) {
    const x = Math.round(t.x(f)) + 0.5;
    g.moveTo(x, 0);
    g.lineTo(x, 9 * d);
  }
  g.stroke();
  g.font = `${13 * d}px Carlito,sans-serif`;
  g.fillStyle = '#c0c9cd';
  g.textBaseline = 'bottom';
  for (const f of t.major) {
    const s = (f / 1e6).toFixed(dec),
      tw = g.measureText(s).width;
    g.fillText(s, Math.max(2 * d, Math.min(W - tw - 2 * d, t.x(f) - tw / 2)), H - 3 * d);
  }
  const mark = (fMHz, col) => {
    const x = t.x(fMHz * 1e6);
    if (x < 0 || x > W) return;
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x - 5 * d, 0);
    g.lineTo(x + 5 * d, 0);
    g.lineTo(x, 7 * d);
    g.closePath();
    g.fill();
  };
  mark(c.frequency, '#e0a040');
  if (!(typeof pano !== 'undefined' && pano.active) && tuneFrequency !== c.frequency)
    mark(tuneFrequency, '#38bdf8');
}
// ---- 0 Hz handling / offset LO ---------------------------------------------
try {
  const v = localStorage.getItem('espSdrDcMode');
  if (v && $('dcMode').querySelector(`option[value="${v}"]`)) $('dcMode').value = v;
} catch (e) {}
function loOffset(rate) {
  return $('dcMode').value === 'offset' ? (rate >= 40000000 ? 5 : 2) : 0;
}
function loFrequency() {
  const o = loOffset(Number($('rate').value));
  if (!o) return tuneFrequency;
  for (const f of [tuneFrequency - o, tuneFrequency + o]) if (radio.validFrequency(f)) return f;
  return tuneFrequency;
}
$('dcMode').onchange = () => {
  try {
    localStorage.setItem('espSdrDcMode', $('dcMode').value);
  } catch (e) {}
  labels();
  draw();
};

async function api(path, body) {
  let value;
  if (path === 'connect') value = await radio.connect({ port: body.port });
  else if (path === 'disconnect') {
    value = await radio.run(() => radio.close());
  } else if (path === 'frame') value = await radio.capture(body);
  else throw Error('Unknown operation');
  return { json: async () => value };
}
function error(e, communication = false) {
  const box = $('error'),
    text = $('errorText');
  text.textContent = e?.message || e;
  box.hidden = !e;
  if (e && communication) {
    const link = document.createElement('a');
    link.href = 'flash.html';
    link.textContent = 'Install / update ESP-SDR firmware';
    link.onclick = openFirmwareInstaller;
    text.append(' ', link);
  }
}
$('dismissError').onclick = () => error('');
function config() {
  return {
    frequency: loFrequency(),
    rate: Number($('rate').value),
    bits: Number($('bits').value),
    fft: Number($('fft').value),
    bandwidth: analogBandwidth,
    gainMode: gainMode,
    gain: Number($('gain').value),
    trigger: { mode: 'free' },
  };
}
function clear() {
  trace = null;
  maximum = null;
  waterHist = [];
  if (!keepView) view = { a: 0, b: 1 };
  keepView = false;
  wc.fillStyle = activePalette.background;
  wc.fillRect(0, 0, water.width, water.height);
  draw();
}
function resize() {
  const d = Math.min(devicePixelRatio || 1, 2);
  spec.width = Math.round(spec.clientWidth * d);
  spec.height = Math.round(spec.clientHeight * d);
  water.width = Math.round(water.clientWidth);
  water.height = Math.round(water.clientHeight);
  wc.fillStyle = activePalette.background;
  wc.fillRect(0, 0, water.width, water.height);
  redrawWater();
  draw();
  labels();
}
function fmtHz(hz) {
  const a = Math.abs(hz);
  return a >= 1e9
    ? (hz / 1e9).toFixed(6) + ' GHz'
    : a >= 1e6
      ? (hz / 1e6).toFixed(3) + ' MHz'
      : a >= 1e3
        ? (hz / 1e3).toFixed(1) + ' kHz'
        : hz.toFixed(0) + ' Hz';
}
function measBar(c, opts) {
  const p = opts || {},
    isPano = typeof pano !== 'undefined' && pano.active,
    spec = connected && spectrumMode && !isPano,
    n = p.fft || (spec ? specConfig().fft : c.fft),
    center = c.frequency * 1e6,
    span = c.rate;
  // Hann window: 3 dB bandwidth 1.44 bins; in panorama the RBW is set by the
  // capture rate, while Start/Center/Stop/Span describe the stitched sweep.
  const rbw = (1.44 * (p.captureRate || c.rate)) / n,
    top = Number($('floor').value) + Number($('range').value),
    div = Number($('range').value) / 4;
  const det = p.det || (spec ? ($('specDetector').value === 'max' ? 'max-hold' : 'average') : 'average');
  const acq = p.acq || (spec
    ? specLast
      ? `${((specLast.pairs / c.rate) * 1e3).toFixed(2)} ms · ${specLast.ffts} FFT · ${radio.spectrumContinuous(Number($('rate').value), Number($('fft').value)) ? 'continuous capture' : 'snapshot'}`
      : '—'
    : latest?.samples
      ? `${((latest.samples / c.rate) * 1e3).toFixed(3)} ms burst`
      : '—');
  const item = (k, v) => `<span>${k} <b style="color:#e8eef0;font-weight:600">${v}</b></span>`;
  $('meas').innerHTML = [
    item('Start', fmtHz(center - span / 2)),
    item('Center', fmtHz(center)),
    item('Span', fmtHz(span)),
    item('Stop', fmtHz(center + span / 2)),
    item('RBW', fmtHz(rbw)),
    item('Bins', `${n}`),
    item('Ref', `${top} dBFS`),
    item('Div', `${div} dB`),
    item('Det', det),
    item('Acq', acq),
    item('Mode', p.mode || (spec ? 'SPEC on-chip' : 'burst IQ')),
  ].join('');
}
function labels(f) {
  tuningWarning();
  const isPano = typeof pano !== 'undefined' && pano.active;
  const c = isPano ? panoDisplayConfig() : f || config();
  drawAxis(c);
  measBar(c, isPano ? panoMeasOptions() : undefined);
}
function drawPanoTrace(values, floor, range) {
  if (!values) return;
  const w = spec.width,
    h = spec.height,
    d = Math.min(devicePixelRatio || 1, 2);
  sc.beginPath();
  let started = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) { started = false; continue; }
    const x = ((i + 0.5) / values.length) * w,
      y = Math.max(0, Math.min(h, (1 - (v - floor) / range) * h));
    if (started) sc.lineTo(x, y);
    else { sc.moveTo(x, y); started = true; }
  }
  sc.strokeStyle = '#38bdf8';
  sc.lineWidth = 1.2 * d;
  sc.stroke();
}
function draw() {
  const w = spec.width,
    h = spec.height,
    d = Math.min(devicePixelRatio || 1, 2),
    floor = Number($('floor').value),
    range = Number($('range').value);
  sc.fillStyle = '#0c111c';
  sc.fillRect(0, 0, w, h);
  sc.lineWidth = d;
  sc.font = `${14 * d}px Carlito,sans-serif`;
  drawLevelGrid(w, h, d, floor, range);
  const isPano = typeof pano !== 'undefined' && pano.active;
  drawFrequencyGrid(w, h, d, isPano ? panoDisplayConfig() : latest || config());
  if (isPano) {
    if (pano.spectrum) drawPanoTrace(pano.spectrum, floor, range);
    refreshReadout();
    return;
  }
  if ($('hold').checked) drawTrace(maximum, '#e6b969', false, floor, range);
  drawTrace(trace, '#38bdf8', true, floor, range);
  refreshReadout();
}
// Horizontal lines with dB labels.
function drawLevelGrid(w, h, d, floor, range) {
  for (let i = 0; i <= 4; i++) {
    const y = (i * h) / 4;
    sc.strokeStyle = '#222c42';
    sc.beginPath();
    sc.moveTo(0, y);
    sc.lineTo(w, y);
    sc.stroke();
    sc.fillStyle = '#a1adb2';
    sc.fillText(`${Math.round(floor + range - (i * range) / 4)}`, 8 * d, Math.max(16 * d, y - 5 * d));
  }
}
// Vertical frequency lines, plus a dashed line at a pending retune.
function drawFrequencyGrid(w, h, d, override) {
  const c = override || (latest ? { frequency: latest.frequency, rate: latest.rate } : config()),
    t = axisTicks(c, w);
  for (const [ticks, color] of [
    [t.minors, '#131a29'],
    [t.major, '#222c42'],
  ]) {
    sc.strokeStyle = color;
    sc.beginPath();
    for (const f of ticks) {
      const x = Math.round(t.x(f)) + 0.5;
      sc.moveTo(x, 0);
      sc.lineTo(x, h);
    }
    sc.stroke();
  }
  if (!override && tuneFrequency !== c.frequency) {
    const x = t.x(tuneFrequency * 1e6);
    sc.save();
    sc.setLineDash([4 * d, 4 * d]);
    sc.strokeStyle = '#38bdf890';
    sc.beginPath();
    sc.moveTo(x, 0);
    sc.lineTo(x, h);
    sc.stroke();
    sc.restore();
  }
  drawAxis(c);
}
// One spectrum trace over the visible part of the view, optionally filled.
function drawTrace(values, color, fill, floor, range) {
  if (!values) return;
  const w = spec.width,
    h = spec.height,
    d = Math.min(devicePixelRatio || 1, 2);
  sc.beginPath();
  const L = values.length - 1,
    sp = view.b - view.a,
    i0 = Math.max(0, Math.floor(view.a * L) - 1),
    i1 = Math.min(L, Math.ceil(view.b * L) + 1);
  for (let i = i0; i <= i1; i++) {
    const v = values[i],
      x = ((i / L - view.a) / sp) * w,
      y = Math.max(0, Math.min(h, (1 - (v - floor) / range) * h));
    if (i > i0) sc.lineTo(x, y);
    else sc.moveTo(x, y);
  }
  sc.strokeStyle = color;
  sc.lineWidth = 1.2 * d;
  sc.stroke();
  if (fill) {
    sc.lineTo(w, h);
    sc.lineTo(0, h);
    sc.closePath();
    const g = sc.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#38bdf845');
    g.addColorStop(1, '#38bdf803');
    sc.fillStyle = g;
    sc.fill();
  }
}
function render(f) {
  if (typeof pano !== 'undefined' && pano.active) return;
  const k = [
    f.frequency,
    f.rate,
    f.bits,
    f.fft,
    f.bandwidth,
    f.gainMode,
    f.gainMode === 'MANUAL' ? f.gain : 'HARDWARE',
  ].join('/');
  if (key !== k) {
    key = k;
    clear();
  }
  latest = f;
  const a = Number($('average').value);
  trace = f.spectrum.map((v, i) =>
    trace ? 10 * Math.log10(a * 10 ** (trace[i] / 10) + (1 - a) * 10 ** (v / 10)) : v,
  );
  maximum = f.spectrum.map((v, i) => (maximum ? Math.max(maximum[i], v) : v));
  draw();
  wc.drawImage(water, 0, 0, water.width, water.height - 1, 0, 1, water.width, water.height - 1);
  pushWater([Float32Array.from(f.spectrum)]);
  paintRows([waterHist[0]], 0);
  autoScale(trace);
  if (typeof sonifyUpdateFromSpectrum === 'function') sonifyUpdateFromSpectrum(trace);
  // The Wi-Fi AGC does not back off for strong continuous signals, so say when the ADC clips.
  const clipping = f.clipped > 0.001 ? ' · clipping: lower the gain' : '';
  $('gainStatus').textContent =
    (f.gain_actual?.mode === 'HARDWARE'
      ? 'Hardware AGC'
      : f.gain_actual
        ? `Manual · index ${f.gain_actual.index}`
        : 'Update SDR firmware for gain control.') + clipping;
  $('empty').hidden = true;
  labels(f);
  $('fpsLabel').textContent = 'frames/s';
  $('throughputLabel').textContent = 'kS/s delivered';
  $('latencyLabel').textContent = 'ms / capture + transfer';
  const now = performance.now();
  $('fps').textContent = previous ? (1000 / (now - previous)).toFixed(1) : '—';
  previous = now;
  $('throughput').textContent = f.delivered_ksps.toFixed(1);
  $('latency').textContent = f.elapsed_ms.toFixed(1);
  $('peak').textContent = (f.peak_hz / 1e6).toFixed(4);
  $('crc').textContent =
    `CRC OK · #${f.sequence}${f.dropped_captures ? ` · ${f.dropped_captures} dropped · ${f.samples} samples` : ''}`;
}
async function loop() {
  if (running) return loopDone;
  running = true;
  let finishLoop;
  loopDone = new Promise((resolve) => {
    finishLoop = resolve;
  });
  try {
    while (connected && !paused) {
      try {
        if (spectrumMode && radio.hasSpec) await specLoop();
        else {
          const f = await (await api('frame', config())).json();
          if (connected && !paused && !radio.changingBaud && selectRxFrame(f)) render(f);
        }
        if (!radio.changingBaud) error('');
      } catch (e) {
        if (radio.changingBaud) break;
        paused = true;
        const disconnected = !!radio.failed;
        if (disconnected) {
          connected = false;
          await radio.run(() => radio.close()).catch(() => {});
        }
        state();
        error(disconnected ? e : `${e?.message || e} Change the settings and select Resume.`, disconnected);
        break;
      }
      if (connected && !paused) await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    running = false;
    finishLoop();
  }
}
let serialWarningDismissedAt = 0;
function serialWarning() {
  const warning = $('serialWarning'),
    button = $('lowerBaud');
  const errors = radio.droppedCaptures + radio.spectrumCrcErrors;
  // Counters reset on a new device identity; dismissal never clears diagnostics.
  if (!connected || errors < serialWarningDismissedAt) serialWarningDismissedAt = 0;
  warning.hidden = !connected || errors - serialWarningDismissedAt < 3;
  const available = radio.supportsBaudChange && radio.transport === 'UART' && radio.baudRate > 1000000;
  button.hidden = !available;
  button.disabled = !!radio.changingBaud || !!radio.changingGpio;
  button.textContent = radio.changingBaud ? 'Switching…' : 'Switch to 1 MBaud';
  $('serialWarningText').textContent = available
    ? 'Repeated capture / CRC errors. A slower serial connection may help; the RF sample rate stays the same.'
    : radio.transport === 'UART' && radio.baudRate === 1000000
      ? 'Capture / CRC errors continue at 1 MBaud. Check the USB connection or try a smaller FFT.'
      : radio.transport === 'USB'
        ? 'Repeated capture / CRC errors. Check the USB connection or try a smaller FFT.'
        : 'Repeated capture / CRC errors. Check the USB connection. Updated firmware enables a slower UART connection.';
}
$('dismissSerialWarning').onclick = () => {
  serialWarningDismissedAt = radio.droppedCaptures + radio.spectrumCrcErrors;
  serialWarning();
};
// Bring every control in line with the connection and receiver state.
function state() {
  firmwareWarning();
  updateGpioControls();
  if (!connected || !spectrumMode) $('chipStats').hidden = true;
  serialWarning();
  tuningWarning();
  // Controls stay locked while the firmware is switching baud rate or GPIOs.
  const busy = !!radio.changingBaud || !!radio.changingGpio;
  const usable = connected && !busy;
  updateConnectionControls();
  for (const control of document.querySelectorAll('aside input,aside select'))
    if (!control.hasAttribute('data-memory-ui')) control.disabled = !usable;
  updateCaptureModeControls(usable);
  updateRateAndFftOptions();
  updateGainAndBandwidthControls(usable);
  if (typeof updatePanoramaControls === 'function') updatePanoramaControls(usable);
  if (typeof updateSweepEstimate === 'function') updateSweepEstimate();
  for (const id of ['floor', 'range']) { const n = $(id + 'Num'); const r = $(id); if (n && r) n.disabled = r.disabled; }
  try { syncGainDisplay(); } catch (e) {}
  try { syncFloorRangeDisplay(); } catch (e) {}
}
function updateConnectionControls() {
  $('baudStatus').hidden = !connected || radio.transport !== 'UART';
  $('baudStatus').textContent = radio.transport === 'UART' ? `${radio.baudRate / 1000000} MBaud` : '';
  $('connect').disabled = connectionBusy || !!radio.changingBaud || !!radio.changingGpio;
  $('openOther').disabled = connected || $('connect').disabled || !navigator.serial;
  $('openUSB').disabled = connected || $('connect').disabled || !navigator.usb;
  $('openRecent').disabled = connected || $('connect').disabled || !savedPort();
  $('deviceModel').textContent = connected ? radio.deviceName || 'ESP32-' + radio.family : '';
  $('deviceModel').hidden = !connected;
  $('chipIdentity').hidden = !connected;
  $('status').textContent = connected ? (paused ? 'Paused' : 'Receiving') : 'Disconnected';
  $('connect').textContent = connected ? 'Disconnect' : 'Connect ESP-SDR';
  $('light').classList.toggle('on', connected && !paused);
  $('pause').textContent = paused ? 'Resume' : 'Pause';
}
// I/Q streaming vs. on-chip spectrum: only offer spectra where the firmware has them.
function updateCaptureModeControls(usable) {
  const specOk = connected && radio.canStreamSpectrum;
  if (!specOk) spectrumMode = false;
  $('specControls').hidden = !specOk;
  $('specMode').disabled = !specOk || !usable;
  $('iqMode').disabled = !usable;
  $('iqMode').setAttribute('aria-pressed', String(!spectrumMode));
  $('specMode').setAttribute('aria-pressed', String(spectrumMode));
  $('iqControls').hidden = spectrumMode;
  $('specOptions').hidden = !spectrumMode;
  const options = $(spectrumMode ? 'specOptions' : 'iqControls');
  if ($('fftControl').parentElement !== options) options.prepend($('fftControl'));
  $('specRow').disabled = !specOk || !spectrumMode || !usable;
  $('specDetector').disabled = $('specRow').disabled;
  if (connected && spectrumMode) $('bits').disabled = true;
  $('pause').disabled = !usable;
}
// In spectrum mode, only rates and FFT sizes from the firmware's profiles are valid.
function updateRateAndFftOptions() {
  const specOn = connected && spectrumMode;
  for (const o of $('rate').options) {
    o.disabled = specOn && !radio.spectrumProfiles(Number(o.value)).length;
    o.hidden = o.disabled;
  }
  if (specOn && !radio.spectrumProfiles(Number($('rate').value)).length)
    $('rate').value = String(radio.specCapabilities.profiles[0][0]);
  const rate = Number($('rate').value);
  const sizes = specOn ? specSizes(rate) : [512, 1024, 2048, 4096];
  for (const o of $('fft').options) {
    o.disabled = !sizes.includes(Number(o.value));
    o.hidden = o.disabled;
  }
  // Some chips capture continuously only at some FFT sizes; the note names them.
  const continuous = specOn ? sizes.filter((n) => radio.spectrumContinuous(rate, n)) : [];
  const fft = Number($('fft').value);
  if (!sizes.includes(fft)) $('fft').value = String(specOn ? sizes.at(-1) : 2048);
  $('specNote').hidden = !specOn;
  $('specNote').textContent = radio.spectrumContinuous(rate, Number($('fft').value))
    ? 'Continuous capture: the recorded signal has no gaps, but the chip analyzes only part of it (FFT coverage, below the spectrum).'
    : 'On-chip FFT of repeated snapshots. Reception has gaps between snapshots.' +
      (continuous.length ? ` Choose ${continuous.join('/')} bins for continuous capture.` : '');
}
function updateGainAndBandwidthControls(usable) {
  for (const b of document.querySelectorAll('[data-freq]'))
    b.disabled =
      !usable ||
      (+b.dataset.freq === 5500 && radio.family !== 'C5') ||
      !radio.validFrequency(+b.dataset.freq);
  const gainDisabled = !usable || !radio.hasGain;
  $('gainAgc').disabled = gainDisabled || !radio.hasHardwareAgc;
  $('gainManual').disabled = gainDisabled;
  $('gainAgc').setAttribute('aria-pressed', String(gainMode === 'HARDWARE'));
  $('gainManual').setAttribute('aria-pressed', String(gainMode === 'MANUAL'));
  $('gain').disabled = gainDisabled || gainMode !== 'MANUAL';
  if ($('gainNum')) $('gainNum').disabled = $('gain').disabled;
  const bandwidthDisabled = !usable || !radio.bandwidthRange;
  $('bandwidthOpen').disabled = bandwidthDisabled;
  $('bandwidthFilter').disabled = bandwidthDisabled;
  $('bandwidthOpen').setAttribute('aria-pressed', String(analogBandwidth === 0));
  $('bandwidthFilter').setAttribute('aria-pressed', String(analogBandwidth !== 0));
  $('bandwidth').disabled = bandwidthDisabled || analogBandwidth === 0;
}
let dismissedTuningFrequency = null;
function tuningWarning() {
  const warning = connected ? radio.frequencyWarning(tuneFrequency) : '';
  if (!warning) dismissedTuningFrequency = null;
  $('tuningWarningText').textContent = warning;
  $('tuningWarning').hidden = !warning || dismissedTuningFrequency === tuneFrequency;
  $('frequency').classList.toggle('offband', !!warning);
  $('frequency').title = warning;
}
$('dismissTuningWarning').onclick = () => {
  dismissedTuningFrequency = tuneFrequency;
  tuningWarning();
};
let dismissedFirmwareVersion = null;
function firmwareWarning() {
  const version = radio.firmwareVersion,
    panel = $('firmwareWarning');
  if (!connected) dismissedFirmwareVersion = null;
  panel.hidden = !connected || !version || version === dismissedFirmwareVersion;
  $('deviceModel').title =
    connected && version?.status === 'known'
      ? `Firmware: ${version.revision}\nBuilt: ${version.build_timestamp}`
      : '';
  if (panel.hidden) return;
  const result =
    version.status === 'missing'
      ? {
          status: 'outdated',
          message: 'This firmware does not report its version. Update the firmware to the latest build.',
        }
      : firmwareUpdate;
  panel.hidden = result?.status !== 'outdated';
  $('firmwareWarningText').textContent = result?.message || '';
}
$('dismissFirmwareWarning').onclick = () => {
  dismissedFirmwareVersion = radio.firmwareVersion;
  firmwareWarning();
};
async function checkFirmwareUpdate() {
  const check = ++firmwareCheck,
    installed = radio.firmwareVersion;
  firmwareUpdate = null;
  firmwareWarning();
  if (!installed || installed.status === 'missing') return;
  const controller = new AbortController(),
    timeout = setTimeout(() => controller.abort(), 5000);
  let result;
  try {
    const response = await fetch('firmware/manifest.json', { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw Error('Firmware catalog unavailable');
    result = firmwareUpdateStatus(installed, await response.json());
  } catch {
    result = { status: 'unknown', message: 'Firmware update check unavailable.' };
  } finally {
    clearTimeout(timeout);
  }
  // An old connection's request must never update a newly connected device.
  if (check !== firmwareCheck || !connected || radio.firmwareVersion !== installed) return;
  firmwareUpdate = result;
  firmwareWarning();
}
function updateGpioControls() {
  const panel = $('gpioControls');
  panel.hidden = !connected || !radio.hasGpio;
  if (panel.hidden) return;
  const list = $('gpioPins'),
    pins = radio.gpioPins;
  const signature = pins.map((p) => p.pin).join(',');
  if (list.dataset.pins !== signature) {
    list.replaceChildren();
    list.dataset.pins = signature;
    for (const { pin } of pins) {
      const row = document.createElement('div');
      row.className = 'gpio-row';
      const label = document.createElement('span');
      label.id = `gpioLabel${pin}`;
      label.textContent = `GPIO ${pin}`;
      const buttons = document.createElement('div');
      buttons.className = 'gain-modes gpio-modes';
      buttons.setAttribute('role', 'group');
      buttons.setAttribute('aria-labelledby', label.id);
      for (const value of ['Z', '0', '1']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = value;
        button.dataset.pin = String(pin);
        button.dataset.state = value;
        button.title =
          value === 'Z' ? 'High impedance (no pulls)' : value === '0' ? 'Drive low' : 'Drive high';
        button.onclick = () => changeGpio(pin, value);
        buttons.append(button);
      }
      row.append(label, buttons);
      list.append(row);
    }
  }
  for (const button of list.querySelectorAll('button')) {
    const entry = pins.find((p) => p.pin === Number(button.dataset.pin));
    button.setAttribute('aria-pressed', String(entry.state === button.dataset.state));
    button.disabled = connectionBusy || !!radio.changingBaud || !!radio.changingGpio;
  }
  $('gpioEmpty').hidden = pins.length !== 0;
}
async function changeGpio(pin, value) {
  if (!connected || connectionBusy || radio.changingBaud || radio.changingGpio) return;
  const wasPaused = paused;
  let succeeded = false;
  paused = true;
  radio.changingGpio = true;
  state();
  try {
    // Let the current burst finish, or stop/drain a spectrum stream, before
    // issuing a text command. Keep the acknowledged selection until success.
    await loopDone;
    if (!connected || radio.failed) throw radio.failed || Error('Disconnected');
    // GPIO writes do not change the receiver configuration, so keep the
    // waterfall, max hold and trace averaging intact across the brief pause.
    await radio.setGpio(pin, value);
    error('');
    succeeded = true;
  } catch (e) {
    if (radio.failed) {
      connected = false;
      await radio.run(() => radio.close()).catch(() => {});
    }
    error(e);
  } finally {
    radio.changingGpio = false;
    paused = succeeded ? wasPaused : true;
    previous = 0;
    state();
    if (connected && !paused) loop();
  }
}
function bandwidthChanged() {
  if ($('bandwidth').disabled) return;
  if (!$('bandwidth').checkValidity()) {
    $('bandwidth').reportValidity();
    return;
  }
  analogBandwidth = Number($('bandwidth').value);
  state();
  clear();
}
$('bandwidthOpen').onclick = () => {
  if ($('bandwidthOpen').disabled || analogBandwidth === 0) return;
  $('bandwidth').value = analogBandwidth;
  analogBandwidth = 0;
  state();
  clear();
};
$('bandwidthFilter').onclick = () => {
  if ($('bandwidthFilter').disabled || analogBandwidth !== 0) return;
  $('bandwidth').disabled = false;
  bandwidthChanged();
};
$('bandwidth').onchange = bandwidthChanged;
$('bandwidth')
  .closest('label')
  .addEventListener(
    'wheel',
    (e) => {
      const input = $('bandwidth');
      if (input.disabled || !e.deltaY || e.ctrlKey) return;
      e.preventDefault();
      const previous = input.value;
      if (e.deltaY < 0) input.stepUp();
      else input.stepDown();
      if (input.value !== previous) bandwidthChanged();
    },
    { passive: false },
  );
$('gainAgc').onclick = () => {
  if ($('gainAgc').disabled) return;
  gainMode = 'HARDWARE';
  state();
  clear();
};
$('gainManual').onclick = () => {
  if ($('gainManual').disabled) return;
  gainMode = 'MANUAL';
  state();
  clear();
};
function syncGainDisplay() {
  const gv = $('gainValue'), g = $('gain');
  if (gv && g) gv.textContent = `${g.value} / ${radio.gainMax}`;
  const n = $('gainNum');
  if (n && g && n.value !== g.value) n.value = g.value;
}
$('gain').oninput = () => {
  syncGainDisplay();
  clear();
};
if ($('gainNum')) $('gainNum').oninput = () => {
  if ($('gainNum').disabled) return;
  if (!$('gainNum').checkValidity()) return;
  $('gain').value = $('gainNum').value;
  syncGainDisplay();
  clear();
};
radio.onCaptureError = serialWarning;
$('lowerBaud').onclick = async () => {
  if (!connected || radio.changingBaud || radio.changingGpio) return;
  paused = true;
  radio.changingBaud = true;
  state();
  try {
    await radio.setBaudRate(1000000);
    checkFirmwareUpdate();
    paused = false;
    previous = 0;
    latest = null;
    clear();
    error('');
  } catch (e) {
    connected = !!radio.port && !radio.failed;
    error(e, !connected);
  } finally {
    radio.changingBaud = false;
    state();
    if (connected && !paused) loop();
  }
};
// Reuse a previously granted port only when its USB identity is unambiguous.
// The picker includes UART bridges as well as native USB boards.
const PORT_KEY = 'espSdrPort';
function savedPort() {
  try {
    return JSON.parse(localStorage.getItem(PORT_KEY) || 'null');
  } catch (e) {
    return null;
  }
}
function rememberPort(p) {
  try {
    const i = p.getInfo?.() || {};
    if (i.usbVendorId)
      localStorage.setItem(
        PORT_KEY,
        JSON.stringify({ vid: i.usbVendorId, pid: i.usbProductId, kind: SerialConnection.kind(p) }),
      );
  } catch (e) {}
}
async function choosePort(ev) {
  if (!SerialConnection.supported()) throw Error('WebSerial or WebUSB support is required in this browser.');
  if (!ev?.choosePort) {
    const saved = savedPort(),
      ports = await SerialConnection.getPorts(saved?.kind);
    const matches = saved
      ? ports.filter((p) => {
          const i = p.getInfo?.() || {};
          return i.usbVendorId === saved.vid && i.usbProductId === saved.pid;
        })
      : [];
    if (matches.length === 1) return matches[0];
    if (ev?.auto) return null;
  }
  return SerialConnection.requestPort(ev?.kind);
}
$('connect').title = 'Connect to the remembered port';
function closeConnectMenu(focus = false) {
  $('connectMenu').hidden = true;
  $('choosePort').setAttribute('aria-expanded', 'false');
  if (focus) $('choosePort').focus();
}
function openConnectMenu() {
  state();
  $('connectMenu').hidden = false;
  $('choosePort').setAttribute('aria-expanded', 'true');
  $('connectMenu').querySelector('button:not(:disabled),a').focus();
}
$('choosePort').onclick = () => {
  $('connectMenu').hidden ? openConnectMenu() : closeConnectMenu(true);
};
$('choosePort').onkeydown = (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    openConnectMenu();
  }
};
$('openRecent').onclick = () => {
  closeConnectMenu(true);
  return $('connect').onclick();
};
$('openOther').onclick = () => {
  closeConnectMenu(true);
  return $('connect').onclick({ choosePort: true, kind: 'webserial' });
};
$('openUSB').onclick = () => {
  closeConnectMenu(true);
  return $('connect').onclick({ choosePort: true, kind: 'webusb' });
};
$('openFlasher').onclick = openFirmwareInstaller;
$('updateFirmware').onclick = openFirmwareInstaller;
$('connectMenu').onkeydown = (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeConnectMenu(true);
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const items = Array.from($('connectMenu').querySelectorAll('button:not(:disabled),a')),
      at = items.indexOf(document.activeElement);
    items[
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    ].focus();
  }
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.connect-buttons')) closeConnectMenu();
});
document.addEventListener('focusin', (e) => {
  if (!e.target.closest('.connect-buttons')) closeConnectMenu();
});
async function disconnectRadio() {
  connected = false;
  state();
  const done = api('disconnect', {});
  let timer;
  try {
    const timedOut = await Promise.race([
      done.then(() => false),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), 2000);
      }),
    ]);
    if (timedOut) {
      await radio.closePort();
      await done.catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
}
async function openFirmwareInstaller(event) {
  event.preventDefault();
  closeConnectMenu(true);
  if (connectionBusy || radio.changingBaud || radio.changingGpio) {
    error('Wait for the current device operation to finish, then open the firmware installer again.');
    return;
  }
  const url = event.currentTarget.href;
  connectionBusy = true;
  firmwareHandoff = true;
  let installer;
  try {
    // Open a blank tab during the click, then load the installer only after USB is free.
    installer = window.open('about:blank', '_blank');
    if (installer) installer.opener = null;
    if (connected || radio.port) await disconnectRadio();
    if (installer && !installer.closed) installer.location.replace(url);
    else window.location.assign(url);
  } catch (e) {
    installer?.close();
    firmwareHandoff = false;
    error(e);
  } finally {
    connectionBusy = false;
    state();
  }
}
$('connect').onclick = async (ev) => {
  closeConnectMenu();
  if (
    connectionBusy ||
    radio.changingBaud ||
    radio.changingGpio ||
    (ev?.auto && (connected || firmwareHandoff))
  )
    return;
  if (!ev?.auto) firmwareHandoff = false;
  connectionBusy = true;
  state();
  try {
    if (connected) {
      await disconnectRadio();
    } else {
      const port = await choosePort(ev);
      if (!port) return;
      await api('connect', { port });
      rememberPort(port);
      connected = true;
      checkFirmwareUpdate();
      spectrumMode = radio.canStreamSpectrum;
      applyRadioProfile();
      paused = false;
      previous = 0;
      latest = null;
      clear();
      loop();
    }
    error('');
  } catch (e) {
    error(e, !['NotFoundError', 'AbortError'].includes(e?.name));
  } finally {
    connectionBusy = false;
    state();
  }
};
$('pause').onclick = () => {
  paused = !paused;
  previous = 0;
  state();
  if (!paused) {
    error('');
    loop();
  }
};
$('clear').onclick = clear;
for (const id of ['rate', 'bits', 'fft'])
  $(id).onchange = () => {
    state();
    labels();
  };
function setTuneFrequency(mhz) {
  const input = $('frequency');
  const min = Number(input.min) || 100;
  const max = Number(input.max) || 6000;
  const clamped = normalizeTuneMHz(mhz, min, max);
  tuneFrequency = (typeof radio !== 'undefined' && radio && radio.nearestFrequency) ? radio.nearestFrequency(clamped) : clamped;
  // keep in input range even if nearestFrequency snaps oddly
  tuneFrequency = clamp(Math.round(tuneFrequency), min, max);
  input.value = String(tuneFrequency);
  labels();
}
$('frequency').onchange = () => {
  setTuneFrequency(Number($('frequency').value));
};
$('frequency').onkeydown = (e) => {
  if (e.key === 'Enter') {
    $('frequency').blur();
    return;
  }
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    const dir = e.key === 'ArrowUp' ? 1 : -1;
    const step = e.shiftKey ? 5 : 1;
    setTuneFrequency(tuneFrequency + dir * step);
  }
};
$('frequency')
  .closest('label')
  .addEventListener(
    'wheel',
    (e) => {
      const input = $('frequency');
      if (input.disabled || !e.deltaY || e.ctrlKey) return;
      e.preventDefault();
      const value = Number(input.value),
        current = input.value !== '' && Number.isFinite(value) ? value : tuneFrequency;
      setTuneFrequency(Math.round(current) - Math.sign(e.deltaY));
    },
    { passive: false },
  );
for (const b of document.querySelectorAll('[data-freq]'))
  b.onclick = () => {
    const f = Number(b.dataset.freq);
    if (typeof radio !== 'undefined' && radio.nearestFrequency) { setTuneFrequency(f); return; }
    tuneFrequency = f;
    $('frequency').value = b.dataset.freq;
    labels();
  };
for (const b of document.querySelectorAll('.freq-step'))
  b.onclick = () => {
    setTuneFrequency(tuneFrequency + Number(b.dataset.step));
  };
function syncFloorRangeDisplay() {
  const floor = $('floor'), range = $('range');
  if (!floor || !range) return;
  const fv = $('floorValue'), rv = $('rangeValue'), sc = $('scale');
  if (fv) fv.textContent = floor.value + ' dBFS';
  if (rv) rv.textContent = range.value + ' dB';
  if (sc) sc.textContent = `${floor.value} → ${Number(floor.value) + Number(range.value)} dBFS`;
  const fn = $('floorNum'), rn = $('rangeNum');
  if (fn && fn.value !== floor.value) fn.value = floor.value;
  if (rn && rn.value !== range.value) rn.value = range.value;
}
for (const id of ['floor', 'range']) {
  $(id).oninput = () => { syncFloorRangeDisplay(); redrawWater(); draw(); };
  const n = $(id + 'Num');
  if (n) n.oninput = () => {
    if (n.disabled || !n.checkValidity()) return;
    $(id).value = n.value;
    syncFloorRangeDisplay();
    redrawWater();
    draw();
  };
}
syncFloorRangeDisplay();
$('hold').onchange = () => {
  maximum = null;
  draw();
};
// MHz at view position x (0..1 across the received span), or null when the tune
// is not usable yet, e.g. a half-typed frequency before the first frame.
function readoutFrequency(c, x) {
  if (!c || !c.rate || !(c.frequency >= 100)) return null;
  return (c.frequency * 1e6 + (x - 0.5) * c.rate) / 1e6;
}
function cursorReadout(e, el) {
  const isPano = typeof pano !== 'undefined' && pano.active;
  const c = isPano ? panoDisplayConfig() : latest || config();
  if (!c || !c.rate) return;
  const x = viewFrac(e.clientX, el);
  const freqMhz = readoutFrequency(c, x);
  if (freqMhz === null) {
    $('cursor').textContent = '';
    return;
  }
  const spectrum = isPano ? pano.spectrum : latest && latest.spectrum;
  let level = '';
  if (spectrum && spectrum.length) {
    const i = Math.max(0, Math.min(spectrum.length - 1, Math.floor(x * spectrum.length)));
    level = Number.isFinite(spectrum[i]) ? ` · ${spectrum[i].toFixed(1)} dBFS` : ' · gap';
    sonify.cursorFrac = clamp(x, 0, 1);
    sonify.cursorDbfs = spectrum[i];
    if (sonify.enabled && sonify.mode === 'cursor') sonifyUpdateFromSpectrum(spectrum);
  } else {
    sonify.cursorFrac = clamp(x, 0, 1);
  }
  $('cursor').textContent = `${freqMhz.toFixed(5)} MHz${level}`;
}
// Remember where the pointer rests so that new frames, retunes and zooming
// recompute the readout instead of leaving an old value on screen.
let pointer = null;
function refreshReadout() {
  if (pointer) cursorReadout(pointer, pointer.el);
}
function trackPointer(e, el) {
  pointer = { clientX: e.clientX, el };
  refreshReadout();
}
function leavePlot() {
  pointer = null;
  $('cursor').textContent =
    typeof pano !== 'undefined' && pano.active
      ? `${pano.start.toFixed(3)} – ${pano.stop.toFixed(3)} MHz · click a signal to return`
      : '';
}
spec.onmousemove = (e) => trackPointer(e, spec);
water.onmousemove = (e) => trackPointer(e, water);
spec.onmouseleave = leavePlot;
water.onmouseleave = leavePlot;
function queueTune(e, el) {
  if (typeof pano !== 'undefined' && pano.active) {
    if (e.detail > 1) return;
    const r = el.getBoundingClientRect();
    exitPanorama(panoramaFrequencyAt((e.clientX - r.left) / r.width, pano.start, pano.stop));
    return;
  }
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  if (e.detail > 1) return;
  clearTimeout(tuneClick);
  const x = e.clientX;
  tuneClick = setTimeout(() => {
    if (connected && latest) {
      tuneFrequency = radio.nearestFrequency(
        latest.frequency + ((viewFrac(x, el) - 0.5) * latest.rate) / 1e6,
      );
      $('frequency').value = tuneFrequency;
      labels();
    }
  }, 250);
}
spec.onclick = (e) => queueTune(e, spec);
water.onclick = (e) => queueTune(e, water);
$('axisCanvas').onclick = (e) => queueTune(e, $('axisCanvas'));
new ResizeObserver(resize).observe(spec);
labels();
state();

// Keep a frame-selection boundary for future signal-based triggering.
function selectRxFrame(f) {
  return (
    f.frequency === loFrequency() &&
    f.rate === Number($('rate').value) &&
    (!f.trigger || f.trigger.mode === 'free')
  );
}

// Firmware-computed spectrum stream.
let specPending = [],
  specLast = null,
  specRAF = 0,
  specCount = [],
  specInfo = null,
  autoT = 0,
  waterMap = null,
  lut32 = null;
// Firmware bins are |FFT(I+jQ)|^2 in FFT order; this app displays conj(I+jQ)
// (see capture(): q is negated), so web bin j holds firmware bin (n/2-j) mod n.
// code/step = 10log10|X|^2 with X = FFT(IQ10*64*hann)/n; 84.3 dB maps that to
// the dBFS scale of spectrum() (full scale 512, Hann power normalization), for any n.
// Code 0 includes below-floor powers; display it at the nominal encoding floor.
function specToDbfs(bins, step, n) {
  const out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const v = bins[(n / 2 - j + n) % n];
    out[j] = v / step - 84.3;
  }
  // zero-IF DC offset / LO leakage (35-45 dB over the floor, VSG60 test): bridge DC +-1 bin
  if ($('dcMode').value === 'fill') {
    const c = n / 2,
      m = 10 * Math.log10((10 ** (out[c - 2] / 10) + 10 ** (out[c + 2] / 10)) / 2);
    out[c - 1] = out[c] = out[c + 1] = m;
  }
  return out;
}
function specSizes(rate) {
  return radio.spectrumProfiles(rate).map((p) => p[2]);
}
function specDisplayKey(c) {
  return [
    'spec',
    c.rate,
    c.fft,
    c.frequency,
    c.bandwidth,
    c.gainMode,
    c.gain,
    c.maxHold,
    $('dcMode').value,
    $('specRow').value,
  ].join('/');
}
function specConfig() {
  const c = config(),
    profiles = radio.spectrumProfiles(c.rate);
  const profile = profiles.find((p) => p[2] === c.fft) || profiles[0];
  if (!profile) return { ...c, stride: 1, upf: 1 };
  const [rate, , fft, stride, upf0] = profile;
  // S3/S31 continuous: one bank unit is 12288 pairs (0.77 ms at 16 MS/s). ~2 frames per
  // waterfall row are enough; the chip merges the rest (far less dB coding/CRC/USB work).
  const unitMs = 12288e3 / rate,
    rowMs = Number($('specRow').value) || 0;
  const upf =
    ['S3', 'S31'].includes(radio.family) && radio.spectrumContinuous(rate, fft)
      ? Math.min(1000, Math.max(upf0, Math.floor(rowMs / unitMs / 2)))
      : upf0;
  return { ...c, rate, fft, bits: 10, stride, upf, maxHold: $('specDetector').value === 'max' };
}
async function specLoop() {
  specPending = [];
  specLast = null;
  specCount = [];
  specCov = null;
  const c = specConfig(),
    n = c.fft,
    rowMs = Number($('specRow').value),
    agg = new SpectrumAccumulator(n, c.maxHold),
    dcMode = $('dcMode').value;
  let aggT = 0;
  const displayKey = specDisplayKey(c),
    queueRow = () => {
      const row = agg.finish();
      if (row) {
        row.key = displayKey;
        specPending.push(row);
      }
    };
  const changed = () => {
    const m = specConfig();
    return (
      $('dcMode').value !== dcMode ||
      m.frequency !== c.frequency ||
      m.gainMode !== c.gainMode ||
      m.gain !== c.gain ||
      m.bandwidth !== c.bandwidth ||
      m.maxHold !== c.maxHold ||
      m.rate !== c.rate ||
      m.fft !== c.fft ||
      Number($('specRow').value) !== rowMs
    );
  };
  if (!specRAF) specRAF = requestAnimationFrame(specFrame);
  specInfo = await radio.spec(
    c,
    (h, bins, info) => {
      if (changed()) return;
      specInfo = info;
      if (info.stats) specCov = info.stats.coverage / 100;
      else if (h.pairs && radio.spectrumContinuous(c.rate, n)) specCov = (h.ffts * n) / h.pairs;
      else specCov = null;
      const s = specToDbfs(bins, h.step, n);
      if (!agg.weight) aggT = h.t;
      agg.add(s, h.ffts);
      specLast = h;
      specCount.push(performance.now());
      // A frame's timestamp is its start, not its end. Include its sample span.
      if (agg.weight && h.t + h.pairs / c.rate - aggT >= rowMs / 1000) queueRow();
      // hidden tab: no animation frames, so bound the backlog here
      if (specPending.length > 1024) specPending.splice(0, specPending.length - 512);
      if (specCount.length > 4096) {
        const t = performance.now() - 1000;
        let i = 0;
        while (i < specCount.length && specCount[i] < t) i++;
        specCount.splice(0, i);
      }
    },
    () => !connected || paused || !spectrumMode || changed(),
  );
  if (!changed() && spectrumMode) {
    queueRow();
    if (specPending.length && !specRAF) specRAF = requestAnimationFrame(specFrame);
  }
}
function specFrame() {
  specRAF = 0;
  if (specPending.length) {
    const rows = specPending;
    specPending = [];
    renderSpec(rows);
  }
  if (connected && !paused && spectrumMode) specRAF = requestAnimationFrame(specFrame);
}
function renderSpec(rows) {
  if (typeof pano !== 'undefined' && pano.active) return;
  const c = specConfig(),
    k = specDisplayKey(c);
  rows = rows.filter((row) => row.key === k);
  if (!spectrumMode || !rows.length) return;
  const nb = rows[0].bins.length;
  if (key !== k) {
    key = k;
    clear();
  }
  const batch = new SpectrumAccumulator(nb, c.maxHold);
  for (const r of rows) batch.add(r.bins, r.weight);
  const cur = batch.finish().bins;
  const a = Number($('average').value);
  if (trace && trace.length !== nb) {
    trace = null;
    maximum = null;
  }
  trace = Array.from(cur, (v, i) =>
    trace ? 10 * Math.log10(a * 10 ** (trace[i] / 10) + (1 - a) * 10 ** (v / 10)) : v,
  );
  // Preserve brief peaks even when several spectra/rows arrive in one paint.
  if (!maximum) maximum = Array(nb).fill(-Infinity);
  for (const r of rows) for (let i = 0; i < nb; i++) maximum[i] = Math.max(maximum[i], r.peak[i]);
  latest = { frequency: c.frequency, rate: c.rate, fft: nb, spectrum: trace };
  draw();
  const n = Math.min(rows.length, water.height),
    floor = Number($('floor').value),
    range = Number($('range').value),
    W = water.width;
  wc.drawImage(water, 0, 0, W, water.height - n, 0, n, W, water.height - n);
  // one pixel column = max of the bins it covers in the current view
  const newest = [];
  for (let r = 0; r < n; r++) newest.push(rows[rows.length - 1 - r].bins);
  pushWater(newest);
  paintRows(newest, 0);
  autoScale(trace);
  if (typeof sonifyUpdateFromSpectrum === 'function') sonifyUpdateFromSpectrum(trace);
  let peak = 0;
  for (let j = 1; j < nb; j++) if (cur[j] > cur[peak]) peak = j;
  const now = performance.now();
  while (specCount.length && specCount[0] < now - 1000) specCount.shift();
  $('empty').hidden = true;
  labels(c);
  $('fps').textContent = `${specCount.length}`;
  $('fpsLabel').textContent = 'spectra/s';
  {
    const st = specInfo && specInfo.stats,
      el = $('chipStats');
    el.hidden = !st || performance.now() - st.t > 3000;
    if (!el.hidden)
      el.textContent = `Core 0: ${st.core0.toFixed(0)} % · Core 1: ${st.dual ? st.core1.toFixed(0) + ' %' : 'off'}\nFFT coverage: ${st.coverage.toFixed(1)} % (${(st.fftsPerS / 1e3).toFixed(1)} k/s)\nRAM free: ${(st.heapFree / 1024).toFixed(0)} KB · Largest block: ${(st.heapLargest / 1024).toFixed(0)} KB\nMax lateness: ${st.lateMax} · Skipped: ${st.abandoned}\nQueue: ${st.queue.toFixed(0)} %`;
  }
  $('throughput').textContent = ((specCount.length * (32 + nb)) / 1e3).toFixed(0);
  $('throughputLabel').textContent =
    `kB/s ${radio.transport} · ${c.rate / 1e6} MS/s${specCov === null ? '' : ` · ${specCov < 0.01 ? (specCov * 100).toFixed(1) : Math.round(specCov * 100)} % FFT coverage`}`;
  // Signal time per spectrum; short spans (3.2 µs for 256 bins at 80 MS/s) in µs.
  const span = specLast ? specLast.pairs / c.rate : null,
    micro = span !== null && span < 1e-4;
  $('latency').textContent = span === null ? '—' : micro ? (span * 1e6).toFixed(1) : (span * 1e3).toFixed(2);
  $('latencyLabel').textContent =
    `${micro ? 'µs' : 'ms'} / spectrum · ${c.maxHold ? 'max' : 'mean'} of ${specLast?.ffts ?? '—'} FFT`;
  $('peak').textContent = ((c.frequency * 1e6 + ((peak - nb / 2) * c.rate) / nb) / 1e6).toFixed(4);
  const g = specInfo?.gain;
  $('gainStatus').textContent =
    g?.mode === 'HARDWARE' ? 'Hardware AGC' : g ? `Manual · index ${g.index}` : '';
  $('crc').textContent =
    `${radio.spectrumContinuous(Number($('rate').value), Number($('fft').value)) ? 'continuous capture' : 'snapshots with gaps'} · #${specLast?.frame ?? 0}${specLast?.drops ? ` · ${specLast.drops} dropped` : ''}${specInfo?.crcErrors ? ` · ${specInfo.crcErrors} CRC err` : ''}${specInfo?.hostDropped ? ` · ${Math.round(specInfo.hostDropped / 1024)} kB skipped (page busy)` : ''}`;
}
$('iqMode').onclick = () => {
  spectrumMode = false;
  state();
  labels();
};
$('specMode').onclick = () => {
  if (!radio.canStreamSpectrum) return;
  spectrumMode = true;
  state();
  labels();
};
// Auto scale: floor a little under the noise (20th percentile), top a little
// above the strongest bin; applied at most twice a second, smoothed, without
// clearing the waterfall.
let autoPk = null;
// Calm auto scale: floor = 20th percentile - 10 dB in 5 dB steps (4 dB hysteresis),
// top = slowly decaying peak hold + 5 dB in 10 dB steps; evaluated once a second.
function autoScale(values) {
  if (!$('autoscale').checked || !values?.length) return;
  const now = performance.now();
  if (now - autoT < 1000) return;
  autoT = now;
  const v = Array.from(values)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (v.length < 8) return;
  const nf = v[Math.floor(v.length * 0.2)] - 10,
    pk = v[v.length - 1];
  autoPk = autoPk === null ? pk : Math.max(pk, autoPk - 2);
  const f0 = Number($('floor').value),
    r0 = Number($('range').value);
  let floor = Math.abs(nf - f0) > 4 ? Math.round(nf / 5) * 5 : f0,
    top = f0 + r0;
  if (autoPk + 5 > top || autoPk + 25 < top) top = Math.ceil((autoPk + 5) / 10) * 10;
  floor = Math.max(-140, Math.min(-40, floor));
  const range = Math.max(20, Math.min(120, top - floor));
  if (floor === f0 && range === r0) return;
  $('floor').value = floor;
  $('range').value = range;
  $('floorValue').textContent = floor + ' dBFS';
  $('rangeValue').textContent = range + ' dB';
  $('scale').textContent = `${floor} → ${floor + range} dBFS`;
  redrawWater();
  draw();
}
$('autoscale').onchange = () => {
  autoT = 0;
  autoPk = null;
};
// ---- spectrum / waterfall splitter ----------------------------------------
{
  const sp = $('splitter'),
    def = [220, 380],
    set = (hs, hw) => {
      spec.style.height = hs + 'px';
      water.style.height = hw + 'px';
      resize();
      redrawWater();
    };
  try {
    const v = JSON.parse(localStorage.getItem('espSdrSplit') || 'null');
    if (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(n) && n >= 80 && n <= 1200))
      set(v[0], v[1]);
  } catch (e) {}
  let sd = null;
  sp.addEventListener('pointerdown', (e) => {
    sd = { y: e.clientY, hs: spec.clientHeight, hw: water.clientHeight };
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('drag');
    e.preventDefault();
  });
  sp.addEventListener('pointermove', (e) => {
    if (!sd) return;
    const tot = sd.hs + sd.hw,
      hs = Math.max(80, Math.min(tot - 80, sd.hs + e.clientY - sd.y));
    set(hs, tot - hs);
  });
  sp.addEventListener('pointercancel', () => {
    sd = null;
    sp.classList.remove('drag');
  });
  sp.addEventListener('pointerup', () => {
    if (!sd) return;
    sd = null;
    sp.classList.remove('drag');
    try {
      localStorage.setItem('espSdrSplit', JSON.stringify([spec.clientHeight, water.clientHeight]));
    } catch (e) {}
  });
  sp.addEventListener('dblclick', () => {
    set(def[0], def[1]);
    try {
      localStorage.removeItem('espSdrSplit');
    } catch (e) {}
  });
}

function applySettingsOpen(open, persist) {
  settingsOpen = !!open;
  const layout = $('layout');
  if (layout) layout.classList.toggle('settings-collapsed', !settingsOpen);
  const btn = $('settingsToggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(settingsOpen));
    btn.textContent = settingsOpen ? 'Hide settings' : 'Show settings';
    btn.title = (settingsOpen ? 'Hide settings' : 'Show settings') + ' (S)';
  }
  if (persist) saveUiPrefs({ settingsOpen });
  // Canvas width changes with layout; resize after reflow.
  requestAnimationFrame(() => { resize(); labels(); });
}

$('settingsToggle').onclick = () => applySettingsOpen(!settingsOpen, true);
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key !== 's' && e.key !== 'S') return;
  if (typingTarget(document.activeElement)) return;
  e.preventDefault();
  applySettingsOpen(!settingsOpen, true);
});
applySettingsOpen(settingsOpen, false);
applyWaterfallTheme(waterfallThemeName, false);
const themeSel = $('waterfallTheme');
if (themeSel) themeSel.onchange = () => applyWaterfallTheme(themeSel.value, true);

// Sonification UI wiring
function syncSonifyUi() {
  const on = $('sonifyOn'); if (on) on.checked = sonify.enabled;
  const mode = $('sonifyMode'); if (mode) mode.value = sonify.mode;
  const sq = $('sonifySquelch'), sqn = $('sonifySquelchNum'), sqv = $('sonifySquelchValue');
  if (sq) sq.value = String(sonify.squelch);
  if (sqn) sqn.value = String(sonify.squelch);
  if (sqv) sqv.textContent = `${sonify.squelch} dBFS`;
  const v = $('sonifyVolume'), vn = $('sonifyVolumeNum'), vv = $('sonifyVolumeValue');
  if (v) v.value = String(sonify.volume);
  if (vn) vn.value = String(sonify.volume);
  if (vv) vv.textContent = `${sonify.volume}%`;
  const m = $('sonifyMute');
  if (m) { m.setAttribute('aria-pressed', String(sonify.muted)); m.textContent = sonify.muted ? 'Unmute' : 'Mute'; }
}
if ($('sonifyOn')) $('sonifyOn').onchange = async (e) => { await sonifySetEnabled(e.target.checked); };
if ($('sonifyMode')) $('sonifyMode').onchange = (e) => { sonify.mode = e.target.value === 'cursor' ? 'cursor' : 'peak'; saveUiPrefs({ sonifyMode: sonify.mode }); };
function setSonifySquelch(v) { sonify.squelch = clamp(Math.round(Number(v)), -140, -20); saveUiPrefs({ sonifySquelch: sonify.squelch }); syncSonifyUi(); }
function setSonifyVolume(v) { sonify.volume = clamp(Math.round(Number(v)), 0, 100); saveUiPrefs({ sonifyVolume: sonify.volume }); syncSonifyUi(); }
if ($('sonifySquelch')) $('sonifySquelch').oninput = (e) => setSonifySquelch(e.target.value);
if ($('sonifySquelchNum')) $('sonifySquelchNum').oninput = (e) => { if (e.target.checkValidity()) setSonifySquelch(e.target.value); };
if ($('sonifyVolume')) $('sonifyVolume').oninput = (e) => setSonifyVolume(e.target.value);
if ($('sonifyVolumeNum')) $('sonifyVolumeNum').oninput = (e) => { if (e.target.checkValidity()) setSonifyVolume(e.target.value); };
if ($('sonifyMute')) $('sonifyMute').onclick = () => { sonify.muted = !sonify.muted; syncSonifyUi(); if (sonify.enabled) sonifyUpdateFromSpectrum((latest && latest.spectrum) || null); else sonifyApply(0, 440); };
syncSonifyUi();

// ---- frequency memories ---------------------------------------------------
let memories = [];
let memoriesEditingId = null;
function loadMemories() {
  try { memories = parseMemories(localStorage.getItem(MEMORIES_KEY)) || []; }
  catch (e) { memories = []; }
}
function saveMemories() {
  try { localStorage.setItem(MEMORIES_KEY, serializeMemories(memories)); } catch (e) {}
}
function renderMemories() {
  const list = $('memoryList');
  if (!list) return;
  list.replaceChildren();
  const count = $('memoryCount');
  if (count) count.textContent = String(memories.length);
  for (const m of memories) {
    const row = document.createElement('div');
    row.className = 'memory-row';
    if (memoriesEditingId === m.id) {
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 40;
      input.value = m.label;
      input.setAttribute('aria-label', 'Rename memory');
      input.onkeydown = (e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { memoriesEditingId = null; renderMemories(); } };
      const commit = () => {
        const label = input.value.trim().slice(0, 40);
        if (label) { m.label = label; saveMemories(); }
        memoriesEditingId = null;
        renderMemories();
      };
      const ok = document.createElement('button');
      ok.type = 'button'; ok.textContent = 'Save'; ok.onclick = commit;
      const cancel = document.createElement('button');
      cancel.type = 'button'; cancel.textContent = 'Cancel';
      cancel.onclick = () => { memoriesEditingId = null; renderMemories(); };
      row.append(input, ok, cancel);
      list.append(row);
      input.focus();
      input.select();
      continue;
    }
    const tune = document.createElement('button');
    tune.type = 'button';
    tune.className = 'memory-tune';
    tune.textContent = m.label;
    const meta = document.createElement('small');
    meta.textContent = `${m.frequency} MHz · ${(m.rate / 1e6).toFixed(0)} MHz span · ${m.bandwidth ? `${m.bandwidth} MHz LPF` : 'LPF open'} · ${m.gainMode === 'MANUAL' ? `gain ${m.gain}` : 'AGC'}`;
    tune.append(meta);
    tune.onclick = () => recallMemory(m.id);
    const rename = document.createElement('button');
    rename.type = 'button'; rename.textContent = 'Rename';
    rename.onclick = () => { memoriesEditingId = m.id; renderMemories(); };
    const del = document.createElement('button');
    del.type = 'button'; del.textContent = 'Delete';
    del.onclick = () => {
      memories = memories.filter((x) => x.id !== m.id);
      if (memoriesEditingId === m.id) memoriesEditingId = null;
      saveMemories();
      renderMemories();
    };
    row.append(tune, rename, del);
    list.append(row);
  }
}
function saveMemory() {
  const tuning = radio.frequencyInput();
  const label = ($('memoryLabel') && $('memoryLabel').value.trim()) || `${tuneFrequency} MHz`;
  const m = normalizeMemory(
    {
      label,
      frequency: tuneFrequency,
      rate: Number($('rate').value),
      bandwidth: analogBandwidth,
      gainMode,
      gain: Number($('gain').value),
    },
    tuning.min,
    tuning.max,
  );
  memories.push(m);
  saveMemories();
  if ($('memoryLabel')) $('memoryLabel').value = '';
  renderMemories();
  if ($('memoryNote')) $('memoryNote').textContent = `Saved "${m.label}" · ${m.frequency} MHz`;
}
function recallMemory(id) {
  const m = memories.find((x) => x.id === id);
  if (!m) return;
  const tuning = radio.frequencyInput();
  const rateOption = Array.from($('rate').options).find((o) => Number(o.value) === m.rate && !o.disabled);
  if (rateOption) $('rate').value = rateOption.value;
  if (radio.bandwidthRange) {
    analogBandwidth = clamp(m.bandwidth, radio.bandwidthRange[0], radio.bandwidthRange[1]);
    if ($('bandwidth')) $('bandwidth').value = String(analogBandwidth);
  }
  if (radio.hasGain) {
    gainMode = m.gainMode === 'MANUAL' || !radio.hasHardwareAgc ? 'MANUAL' : 'HARDWARE';
    $('gain').value = clamp(m.gain, radio.gainMin, radio.gainMax);
    syncNumberPair($('gain'), $('gainNum'));
  }
  syncGainDisplay();
  if (typeof pano !== 'undefined' && pano.active) exitPanorama();
  state();
  clear();
  setTuneFrequency(normalizeTuneMHz(m.frequency, tuning.min, tuning.max));
  if ($('memoryNote')) $('memoryNote').textContent = `Recalled "${m.label}" · ${m.frequency} MHz`;
}
if ($('memorySave')) $('memorySave').onclick = saveMemory;
if ($('memoryLabel')) $('memoryLabel').onkeydown = (e) => { if (e.key === 'Enter') saveMemory(); };
if ($('memoryExport')) $('memoryExport').onclick = () => {
  const blob = new Blob([serializeMemories(memories)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'esp-sdr-memories.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
if ($('memoryImport') && $('memoryImportFile')) {
  $('memoryImport').onclick = () => $('memoryImportFile').click();
  $('memoryImportFile').onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const parsed = parseMemories(await file.text());
    if (!parsed) {
      if ($('memoryNote')) $('memoryNote').textContent = 'Import failed: not a valid memories JSON file.';
    } else {
      memories = mergeMemories(memories, parsed);
      saveMemories();
      renderMemories();
      if ($('memoryNote')) $('memoryNote').textContent = `Imported ${parsed.length} memorie${parsed.length === 1 ? '' : 's'}.`;
    }
    e.target.value = '';
  };
}
loadMemories();
renderMemories();

// ---- panorama (sweep) -----------------------------------------------------
// The stitched sweep covers [start, stop] MHz; axis, grid, markers, cursor and
// Start/Center/Stop readouts all use this, not the last tune or capture span.
function panoDisplayConfig() {
  return panoramaDisplayRange(pano.start, pano.stop);
}
function panoMeasOptions() {
  return {
    pano: true,
    captureRate: Number($('rate').value),
    fft: pano.bins,
    det: pano.snapshots > 1 ? (pano.combine === 'max' ? 'max of snapshots' : 'avg of snapshots') : 'single snapshot',
    acq: `${pano.snapshots} snapshot${pano.snapshots === 1 ? '' : 's'} / step · ${pano.settleMs} ms settle · LPF open${radio.hasGain ? ` · gain ${clamp(pano.gain, radio.gainMin, radio.gainMax)}` : ''}`,
    mode: 'panorama',
  };
}
function panoConfig() {
  return {
    frequency: (pano.start + pano.stop) / 2,
    rate: Number($('rate').value),
    bits: Number($('bits').value),
    fft: pano.bins,
    bandwidth: analogBandwidth,
    gainMode: gainMode,
    gain: Number($('gain').value),
    trigger: { mode: 'free' },
  };
}
function panoStatus(text) {
  const el = $('sweepStatus');
  if (el) el.textContent = text;
}
function updatePanoramaControls(usable) {
  const go = $('sweepGo'), stop = $('sweepStopBtn');
  if (go) go.disabled = !usable || pano.active || pano.running;
  if (stop) {
    stop.disabled = !pano.running && !pano.active;
    stop.textContent = pano.running ? 'Stop' : 'Close panorama';
  }
}
function panoRender(stitched, step, total) {
  labels();
  draw();
  redrawWater();
  const done = step + 1;
  panoStatus(
    `Sweep ${pano.sweepCount}${pano.repeat ? ' (repeat)' : ''} · ${done}/${total} · ${pano.centers[step]} MHz · ${(pano.elapsedMs / 1000).toFixed(1)} s` +
      (pano.gaps ? ` · ${pano.gaps} gap${pano.gaps === 1 ? '' : 's'}` : ''),
  );
  if (!pointer)
    $('cursor').textContent = `${pano.start.toFixed(3)} – ${pano.stop.toFixed(3)} MHz · click a signal to return`;
  $('empty').hidden = true;
  const finite = Array.from(stitched.spectrum).filter(Number.isFinite);
  $('peak').textContent = finite.length
    ? ((pano.start + (stitched.spectrum.indexOf(Math.max(...finite)) / pano.bins) * (pano.stop - pano.start))).toFixed(3)
    : '—';
}
// Restore the analog filter, gain mode and gain index captured before a sweep.
function restoreSweepSettings() {
  const s = pano.saved;
  if (!s) return;
  analogBandwidth = s.analogBandwidth;
  gainMode = s.gainMode;
  if ($('bandwidth') && s.bandwidthInput != null) $('bandwidth').value = s.bandwidthInput;
  if (s.gain != null && $('gain')) $('gain').value = s.gain;
  syncNumberPair($('gain'), $('gainNum'));
  syncGainDisplay();
  state();
}
// Open filter and a fixed manual gain keep the sweep response comparable across
// tuned centers; previous settings are restored by restoreSweepSettings().
function sweepCaptureConfig() {
  const c = config();
  c.bandwidth = 0;
  if (radio.hasGain) {
    c.gainMode = 'MANUAL';
    c.gain = clamp(pano.gain, radio.gainMin, radio.gainMax);
  }
  return c;
}
function updateSweepEstimate() {
  const el = $('sweepEstimate');
  if (!el) return;
  const tuning = radio.frequencyInput(),
    startEl = $('sweepStart'),
    stopEl = $('sweepStop');
  if (!startEl || !stopEl) return;
  const a = Number(startEl.value), b = Number(stopEl.value);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) {
    el.textContent = 'Set a stop frequency above start.';
    return;
  }
  const est = estimatePanorama(a, b, Number($('rate').value) / 1e6, tuning.min, tuning.max, {
    stepFrac: pano.stepFrac,
    snapshots: pano.snapshots,
    settleMs: pano.settleMs,
  });
  el.textContent = `Estimated: ${est.steps} step${est.steps === 1 ? '' : 's'} · ${pano.snapshots} snapshot${pano.snapshots === 1 ? '' : 's'}/step · ${est.estimatedMs < 1000 ? `${est.estimatedMs} ms` : formatSweepTime(est.estimatedMs)}`;
}
function exitPanorama(freq) {
  if (!pano.active) return;
  const saved = pano.saved;
  pano.active = false;
  pano.running = false;
  pano.cancel = true;
  pano.current = null;
  pano.history = [];
  if (saved) {
    tuneFrequency = saved.tuneFrequency;
    view = saved.view;
    trace = saved.trace;
    maximum = saved.maximum;
    latest = saved.latest;
    waterHist = saved.waterHist;
    key = saved.key;
  }
  restoreSweepSettings();
  paused = false;
  if (freq != null) setTuneFrequency(freq);
  panoStatus(freq != null ? `Closed panorama; tuned to ${Math.round(freq)} MHz.` : 'Panorama closed.');
  clear();
  state();
  if (connected) loop();
}
async function runPanorama() {
  if (!connected || pano.running || connectionBusy || radio.changingBaud || radio.changingGpio) return;
  const tuning = radio.frequencyInput();
  const startEl = $('sweepStart'), stopEl = $('sweepStop');
  const start = clamp(Math.round(Number(startEl.value)), tuning.min, tuning.max);
  const stop = clamp(Math.round(Number(stopEl.value)), tuning.min, tuning.max);
  if (!Number.isFinite(start) || !Number.isFinite(stop) || start >= stop) {
    error('Panorama stop frequency must be above start frequency, within the receiver range.');
    return;
  }
  startEl.value = String(start);
  stopEl.value = String(stop);
  const spanMhz = Number($('rate').value) / 1e6;
  const est = estimatePanorama(start, stop, spanMhz, tuning.min, tuning.max, {
    stepFrac: pano.stepFrac,
    snapshots: pano.snapshots,
    settleMs: pano.settleMs,
  });
  const centers = est.centers,
    coreFrac = est.coreFrac,
    snapshots = est.snapshots,
    settleMs = est.settleMs;
  if (!centers.length) return;
  paused = true;
  await loopDone;
  pano.saved = {
    tuneFrequency,
    view,
    trace,
    maximum,
    latest,
    waterHist,
    key,
    analogBandwidth,
    gainMode,
    bandwidthInput: $('bandwidth') ? $('bandwidth').value : null,
    gain: $('gain') ? $('gain').value : null,
  };
  view = { a: 0, b: 1 };
  pano.active = true;
  pano.running = true;
  pano.cancel = false;
  pano.start = start;
  pano.stop = stop;
  pano.bins = Number($('fft').value) || 2048;
  pano.centers = centers;
  pano.captures = [];
  pano.history = [];
  pano.current = null;
  pano.spectrum = null;
  pano.coverage = null;
  pano.elapsedMs = 0;
  pano.lastSweepMs = 0;
  pano.totalElapsedMs = 0;
  pano.sweepCount = 0;
  pano.gaps = 0;
  let lastSeq = radio.sequence;
  let aborted = false;
  error('');
  panoStatus(
    `Starting ${est.steps} steps · ${snapshots} snapshot${snapshots === 1 ? '' : 's'}/step (${pano.combine}) · est. ${formatSweepTime(est.estimatedMs)}…`,
  );
  state();
  const allStart = performance.now();
  do {
    pano.sweepCount++;
    pano.captures = [];
    pano.gaps = 0;
    const t0 = performance.now();
    let stitched = null;
    panoStatus(`Sweep ${pano.sweepCount}${pano.repeat ? ' (repeat)' : ''} 0/${centers.length} · starting…`);
    for (let idx = 0; idx < centers.length && !pano.cancel; idx++) {
      const center = centers[idx];
      const c = { ...sweepCaptureConfig(), frequency: center };
      const taken = [];
      try {
        if (!connected || radio.failed) throw radio.failed || Error('Disconnected');
        // Retune first and let the synthesizer/front end settle before capturing.
        await radio.run(() => radio.tune(center, c.bandwidth || 0));
        await new Promise((r) => setTimeout(r, settleMs));
        for (let s = 0; s < snapshots && !pano.cancel; s++) {
          const f = await (await api('frame', c)).json();
          // Discard stale frames: must be a new capture at the requested center/settings.
          if (
            f &&
            f.frequency === center &&
            f.rate === c.rate &&
            f.fft === c.fft &&
            f.sequence > lastSeq &&
            f.crc_ok !== false
          ) {
            lastSeq = f.sequence;
            taken.push(Float32Array.from(f.spectrum));
          }
        }
      } catch (e) {
        if (radio.failed) {
          connected = false;
          await radio.run(() => radio.close()).catch(() => {});
          pano.running = false;
          aborted = true;
          error(e, true);
          panoStatus(`Sweep aborted: ${e?.message || e}`);
          restoreSweepSettings();
          state();
          return;
        }
        // A failed tune or missing fresh capture becomes a visible gap, never old data.
      }
      const spectrum = combineSpectra(taken, pano.combine);
      const cap = {
        centerMHz: center,
        rate: c.rate,
        spectrum,
        combine: pano.combine,
        fresh: !!spectrum,
      };
      pano.captures.push(cap);
      stitched = stitchPanorama(pano.captures, start, stop, pano.bins, coreFrac);
      pano.current = stitched.spectrum;
      pano.spectrum = stitched.spectrum;
      pano.coverage = stitched.coverage;
      if (!spectrum) pano.gaps++;
      pano.elapsedMs = performance.now() - t0;
      panoRender(stitched, idx, centers.length);
      await new Promise((r) => setTimeout(r, 0));
    }
    pano.elapsedMs = performance.now() - t0;
    if (!pano.cancel && stitched) {
      // One stitched waterfall row block per completed sweep; Repeat adds more.
      pano.history.unshift({ spectrum: stitched.spectrum, coverage: stitched.coverage });
      const maxHistory = Math.ceil(water.height / pano.rowHeight) + 1;
      if (pano.history.length > maxHistory) pano.history.length = maxHistory;
      pano.current = null;
      pano.lastSweepMs = pano.elapsedMs;
      pano.totalElapsedMs = performance.now() - allStart;
      labels();
      draw();
      redrawWater();
      panoStatus(
        `Sweep ${pano.sweepCount}${pano.repeat ? ' (repeat)' : ''}: ${start}–${stop} MHz · ${centers.length} steps · ${(pano.lastSweepMs / 1000).toFixed(1)} s` +
          (pano.gaps ? ` · ${pano.gaps} gap${pano.gaps === 1 ? '' : 's'}` : '') +
          (pano.repeat ? ` · total ${(pano.totalElapsedMs / 1000).toFixed(1)} s` : ''),
      );
    } else {
      panoStatus(`Stopped: ${start}–${stop} MHz · ${pano.captures.length}/${centers.length} steps · ${(pano.elapsedMs / 1000).toFixed(1)} s`);
    }
    if (!pano.repeat || pano.cancel || !connected || radio.failed) break;
    await new Promise((r) => setTimeout(r, 30));
  } while (!pano.cancel && connected && !radio.failed);
  const stopped = pano.cancel;
  pano.running = false;
  pano.cancel = false;
  if (!aborted) restoreSweepSettings();
  if (stopped && !aborted)
    panoStatus(
      `Stopped: ${start}–${stop} MHz · ${pano.sweepCount} sweep${pano.sweepCount === 1 ? '' : 's'} · ${((performance.now() - allStart) / 1000).toFixed(1)} s` +
        (pano.history.length ? ` · ${pano.history.length} waterfall row block${pano.history.length === 1 ? '' : 's'}` : ''),
    );
  state();
}
function syncSweepUi() {
  const rep = $('sweepRepeat');
  if (rep) rep.checked = pano.repeat;
  const r = $('sweepRowHeight'), n = $('sweepRowHeightNum'), o = $('sweepRowHeightValue');
  if (r) r.value = String(pano.rowHeight);
  if (n) n.value = String(pano.rowHeight);
  if (o) o.textContent = `${pano.rowHeight} px`;
  const sf = $('sweepStepFrac'), sfn = $('sweepStepFracNum'), sfo = $('sweepStepFracValue');
  if (sf) sf.value = String(pano.stepFrac);
  if (sfn) sfn.value = String(pano.stepFrac);
  if (sfo) sfo.textContent = `${pano.stepFrac.toFixed(2)} × span`;
  if ($('sweepSnapshots')) $('sweepSnapshots').value = String(pano.snapshots);
  if ($('sweepCombine')) $('sweepCombine').value = pano.combine;
  if ($('sweepSettle')) $('sweepSettle').value = String(pano.settleMs);
  if ($('sweepGain')) {
    $('sweepGain').value = String(clamp(pano.gain, radio.gainMin, radio.gainMax));
    syncNumberPair($('sweepGain'), $('sweepGainNum'));
  }
  if ($('sweepGainValue')) $('sweepGainValue').textContent = String(clamp(pano.gain, radio.gainMin, radio.gainMax));
  updateSweepEstimate();
}
function setSweepRowHeight(v) {
  const h = clamp(Math.round(Number(v)), 1, 20);
  if (!Number.isFinite(h)) return;
  pano.rowHeight = h;
  saveUiPrefs({ sweepRowHeight: h });
  syncSweepUi();
  if (pano.active) {
    const maxHistory = Math.ceil(water.height / pano.rowHeight) + 1;
    if (pano.history.length > maxHistory) pano.history.length = maxHistory;
    redrawWater();
  }
}
function setSweepSetting(key, value, preference, min, max, fallback) {
  const n = clampSweepNumber(value, min, max, fallback);
  pano[key] = n;
  saveUiPrefs({ [preference]: n });
  syncSweepUi();
}
if ($('sweepRepeat')) $('sweepRepeat').onchange = (e) => {
  pano.repeat = e.target.checked;
  saveUiPrefs({ sweepRepeat: pano.repeat });
};
if ($('sweepRowHeight')) $('sweepRowHeight').oninput = (e) => setSweepRowHeight(e.target.value);
if ($('sweepRowHeightNum')) $('sweepRowHeightNum').oninput = (e) => {
  if (e.target.checkValidity()) setSweepRowHeight(e.target.value);
};
if ($('sweepStepFrac')) $('sweepStepFrac').oninput = (e) => {
  const v = clamp(Number(e.target.value) || PANO_STEP_FRAC, 0.25, 0.8);
  pano.stepFrac = v;
  saveUiPrefs({ sweepStepFrac: v });
  syncSweepUi();
};
if ($('sweepStepFracNum')) $('sweepStepFracNum').oninput = (e) => {
  if (!e.target.checkValidity()) return;
  const v = clamp(Number(e.target.value) || PANO_STEP_FRAC, 0.25, 0.8);
  pano.stepFrac = v;
  saveUiPrefs({ sweepStepFrac: v });
  syncSweepUi();
};
if ($('sweepSnapshots')) $('sweepSnapshots').oninput = (e) => {
  if (e.target.checkValidity()) setSweepSetting('snapshots', e.target.value, 'sweepSnapshots', 1, 20, 1);
};
if ($('sweepCombine')) $('sweepCombine').onchange = (e) => {
  pano.combine = e.target.value === 'max' ? 'max' : 'avg';
  saveUiPrefs({ sweepCombine: pano.combine });
  syncSweepUi();
};
if ($('sweepSettle')) $('sweepSettle').oninput = (e) => {
  if (e.target.checkValidity()) setSweepSetting('settleMs', e.target.value, 'sweepSettleMs', 0, 2000, 150);
};
if ($('sweepGain')) $('sweepGain').oninput = (e) => setSweepSetting('gain', e.target.value, 'sweepGain', radio.gainMin, radio.gainMax, 40);
if ($('sweepGainNum')) $('sweepGainNum').oninput = (e) => {
  if (e.target.checkValidity()) setSweepSetting('gain', e.target.value, 'sweepGain', radio.gainMin, radio.gainMax, 40);
};
for (const id of ['sweepStart', 'sweepStop', 'rate']) {
  const el = $(id);
  if (el) el.addEventListener('change', () => updateSweepEstimate());
}
if ($('sweepGo')) $('sweepGo').onclick = () => runPanorama();
if ($('sweepStopBtn')) $('sweepStopBtn').onclick = () => {
  if (pano.running) { pano.cancel = true; panoStatus('Stopping sweep…'); }
  else if (pano.active) exitPanorama();
};
syncSweepUi();

// Start without a click: connect to the remembered port as soon as the page
// loads and whenever a device is plugged in (only ports this site was granted).
if (SerialConnection.supported()) {
  SerialConnection.onConnect(() => setTimeout(() => $('connect').onclick({ auto: true }), 500));
  setTimeout(() => $('connect').onclick({ auto: true }), 300);
}
