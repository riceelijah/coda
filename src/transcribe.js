// Audio to notes: one line of melody from a recording or an audio file. See docs/DESIGN.md §44.
// Pure: samples in, score out. No DOM, no Web Audio (decoding and the microphone live in app.js).
import { PPQ, barCapacity, padBars, noteCount } from "./model.js";
import { staffFromNotes } from "./io/midi.js";
import { Report } from "./io/util.js";

export const MAX_SECONDS = 600;
const RATE = 16000; // analysis rate after decimation
const HOP = 0.01; // seconds per frame
const WIN = 400; // 25 ms window at RATE
const FMIN = 55, FMAX = 1600; // A1 to G6: voices and most melody instruments
const YIN_OK = 0.15, YIN_MAX = 0.3;

// Mix down and drop the rate to about 16 kHz with a box filter. Plenty for pitch, and fast.
export function prepare(channels, sr) {
  const f = Math.max(1, Math.round(sr / RATE)), n = Math.floor(channels[0].length / f);
  const out = new Float32Array(n), k = 1 / (f * channels.length);
  for (const ch of channels) for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < f; j++) s += ch[i * f + j]; out[i] += s * k; }
  return { x: out, sr: sr / f };
}

// YIN pitch per 10 ms frame (de Cheveigné & Kawahara 2002). Returns [{midi|null, rms}].
// Silent frames skip the search. `tick()` is awaited now and then so a long file doesn't freeze the page.
export async function pitchTrack(x, sr, tick = () => {}) {
  const hop = Math.round(sr * HOP), tauMin = Math.floor(sr / FMAX), tauMax = Math.ceil(sr / FMIN);
  const n = Math.max(0, Math.floor((x.length - WIN - tauMax - 1) / hop) + 1);
  const rms = new Float32Array(n);
  for (let f = 0; f < n; f++) { let e = 0; for (let j = 0, i = f * hop; j < WIN; j++) e += x[i + j] * x[i + j]; rms[f] = Math.sqrt(e / WIN); }
  // gate: 35 dB under the loud parts, never under -55 dBFS
  const loud = [...rms].sort((a, b) => a - b)[Math.floor(n * 0.95)] || 0;
  const gate = Math.max(loud * 10 ** (-35 / 20), 10 ** (-55 / 20));
  const d = new Float32Array(tauMax + 2), frames = [];
  for (let f = 0; f < n; f++) {
    if (f % 200 === 0) await tick(f / n);
    if (rms[f] < gate) { frames.push({ midi: null, rms: rms[f] }); continue; }
    const i0 = f * hop;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      let s = 0;
      for (let j = 0; j < WIN; j++) { const v = x[i0 + j] - x[i0 + j + tau]; s += v * v; }
      d[tau] = s;
    }
    // cumulative mean normalised difference, in place
    let run = 0;
    d[0] = 1;
    for (let tau = 1; tau <= tauMax + 1; tau++) { run += d[tau]; d[tau] = run ? (d[tau] * tau) / run : 1; }
    let best = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (d[tau] < YIN_OK) { while (tau + 1 <= tauMax && d[tau + 1] < d[tau]) tau++; best = tau; break; }
    }
    if (best < 0) { // no clear dip: the lowest one, if it's good enough
      let m = Infinity;
      for (let tau = tauMin; tau <= tauMax; tau++) if (d[tau] < m) { m = d[tau]; best = tau; }
      if (m > YIN_MAX) { frames.push({ midi: null, rms: rms[f] }); continue; }
    }
    const a = d[best - 1], b = d[best], c = d[best + 1], den = a - 2 * b + c;
    const t = den > 0 ? best + (0.5 * (a - c)) / den : best;
    frames.push({ midi: 69 + 12 * Math.log2(sr / t / 440), rms: rms[f] });
  }
  return frames;
}

const median = (v) => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]; };

// Frames to notes {start, end, midi} in seconds. A note ends on 30 ms of silence, a held change of
// pitch, or a jump in loudness (the same pitch played again).
export function segment(frames) {
  // smooth single-frame octave slips: median of 5 voiced neighbours
  const m = frames.map((fr, i) => {
    if (fr.midi == null) return null;
    const v = [];
    for (let j = i - 2; j <= i + 2; j++) if (frames[j]?.midi != null) v.push(frames[j].midi);
    return median(v);
  });
  // tuning: the whole recording may sit off A = 440, so centre the notes on it
  const off = m.filter((v) => v != null).map((v) => v - Math.round(v));
  const sh = off.length ? Math.atan2(off.reduce((s, v) => s + Math.sin(2 * Math.PI * v), 0), off.reduce((s, v) => s + Math.cos(2 * Math.PI * v), 0)) / (2 * Math.PI) : 0;
  const notes = [];
  let cur = null, quiet = 0;
  const close = (end) => { if (cur) { cur.end = end; notes.push(cur); cur = null; } };
  for (let i = 0; i < m.length; i++) {
    if (m[i] == null) { if (cur && ++quiet >= 3) close((i - quiet + 1) * HOP); continue; }
    const p = m[i] - sh;
    quiet = 0;
    if (cur) {
      const here = median(cur.v);
      // a change of pitch that holds for 3 frames
      const moved = [0, 1, 2].every((k) => m[i + k] != null && Math.abs(m[i + k] - sh - here) > 0.6 && Math.abs(m[i + k] - m[i]) < 0.6);
      // a fresh attack: 6 dB over the quietest of the last 5 frames, after 80 ms of this note
      let low = Infinity;
      for (let k = Math.max(0, i - 5); k < i; k++) low = Math.min(low, frames[k].rms);
      const again = cur.v.length >= 8 && frames[i].rms > 2 * low && frames[i].rms > 1.4 * frames[i - 1].rms;
      if (moved || again) close(i * HOP);
    }
    if (!cur) cur = { start: i * HOP, v: [] };
    cur.v.push(p);
  }
  close(m.length * HOP);
  return notes.map((n) => ({ start: n.start, end: n.end, midi: Math.round(median(n.v)) }));
}

// Beats per minute from note starts: autocorrelation of a smoothed onset train, weighted towards
// ~110 BPM so a beat isn't read as a half or double (Ellis 2007). Null with too few notes.
export function estimateTempo(notes) {
  if (notes.length < 4) return null;
  const R = 100, len = Math.ceil(notes[notes.length - 1].start * R) + 50, env = new Float32Array(len);
  for (const n of notes) for (let k = -4; k <= 4; k++) { const i = Math.round(n.start * R) + k; if (i >= 0 && i < len) env[i] += Math.exp(-(k * k) / 8); }
  let best = null, bestS = 0;
  for (let bpm = 40; bpm <= 220; bpm++) {
    const lag = (60 / bpm) * R;
    let s = 0;
    for (let i = 0; i + lag < len; i++) { const j = i + lag, a = Math.floor(j), w = j - a; s += env[i] * (env[a] * (1 - w) + (env[a + 1] || 0) * w); }
    s *= Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.9) ** 2);
    if (s > bestS) { bestS = s; best = bpm; }
  }
  return best;
}

// Key signature (fifths) from the notes, weighted by length (Krumhansl–Kessler profiles).
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
export function estimateKey(notes) {
  const h = new Array(12).fill(0);
  for (const n of notes) h[((n.midi % 12) + 12) % 12] += n.end - n.start;
  if (notes.length < 6) return 0;
  const corr = (p, r) => { const mh = h.reduce((a, b) => a + b) / 12, mp = p.reduce((a, b) => a + b) / 12; let xy = 0, xx = 0, yy = 0;
    for (let i = 0; i < 12; i++) { const a = h[(i + r) % 12] - mh, b = p[i] - mp; xy += a * b; xx += a * a; yy += b * b; } return xy / Math.sqrt(xx * yy || 1); };
  let best = 0, tonic = 0;
  for (let r = 0; r < 12; r++) for (const [p, rel] of [[MAJ, 0], [MIN, 3]]) { const c = corr(p, r); if (c > best) { best = c; tonic = (r + rel) % 12; } }
  const fifths = (tonic * 7) % 12; // major tonic to sharps, 0..11
  return fifths > 6 ? fifths - 12 : fifths; // F# rather than Gb, Db rather than C#
}

// Seconds to ticks on a grid, from `origin` (seconds) at `bpm`. Small gaps close up so legato
// singing doesn't fill with 16th rests; notes shorter than one grid step keep one step.
export function quantize(notes, { bpm, origin, grid }) {
  const tk = (s) => Math.round(((s - origin) * bpm * PPQ) / 60 / grid) * grid;
  const out = [];
  for (const n of notes) {
    const start = tk(n.start);
    if (start < 0) continue;
    const prev = out[out.length - 1];
    if (prev && start <= prev.start) continue; // two notes on one grid step: keep the first
    if (prev && prev.end > start) prev.end = start;
    if (prev && start - prev.end <= grid) prev.end = start;
    out.push({ start, end: Math.max(tk(n.end), start + grid), midi: n.midi });
  }
  return out;
}

// Samples to a one-staff score. opts: {name, time:[n,d], bpm|null (detect), origin|null (first
// note on a beat), grid (ticks of the shortest note), onProgress(0..1)}.
export async function transcribe(channels, sampleRate, opts = {}) {
  const { name = "Recording", time = [4, 4], grid = 120, onProgress = () => {} } = opts;
  const report = new Report("Audio");
  report.add("Transcribed from audio: one note at a time, so chords and accompaniment come out as their strongest note. Check it against what you hear.");
  let chs = channels;
  if (chs[0].length / sampleRate > MAX_SECONDS) { chs = chs.map((c) => c.subarray(0, MAX_SECONDS * sampleRate)); report.add(`Only the first ${MAX_SECONDS / 60} minutes were transcribed.`); }
  const { x, sr } = prepare(chs, sampleRate);
  const frames = await pitchTrack(x, sr, (p) => { onProgress(p); return new Promise((r) => setTimeout(r)); });
  let notes = segment(frames);
  const short = notes.filter((n) => n.end - n.start < 0.05).length;
  notes = notes.filter((n) => n.end - n.start >= 0.05);
  if (short) report.count("Very short sounds left out (under 50 ms)", short);
  if (!notes.length) throw new Error("No notes were heard. Try a louder or cleaner recording of a single melody.");
  let bpm = opts.bpm;
  if (!bpm) { bpm = estimateTempo(notes) || 100; report.add(`Tempo detected: ${bpm} BPM. If the rhythm looks doubled or halved, transcribe again with the tempo set.`); }
  let origin = opts.origin;
  if (origin == null) origin = notes[0].start;
  const early = notes.filter((n) => n.start < origin - (30 / bpm) * (grid / PPQ)).length;
  if (early) report.count("Notes before the count-in ended left out", early);
  const q = quantize(notes, { bpm, origin, grid });
  const merged = notes.length - early - q.length;
  if (merged > 0) report.count("Notes too close together for the shortest note value, merged", merged);
  const key = estimateKey(notes);
  const score = { title: name, composer: "", tempo: Math.round(bpm), measures: [{ key, time }], staves: [] };
  const staff = staffFromNotes(q, { name: "Melody", key, L: barCapacity(time), report });
  if (!staff) throw new Error("No notes were heard. Try a louder or cleaner recording of a single melody.");
  score.staves.push(staff);
  padBars(score);
  report.notes = noteCount(score);
  return { score, report: report.done() };
}
