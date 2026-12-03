// SFZ multisample instruments (DESIGN §45): the parser, region choice and sample headers. Pure: no
// DOM, no audio, no storage (usersounds.js stores them, play.js plays them).

// Region opcodes that are read; every other opcode is counted in the report, never dropped silently.
const READ = new Set(["sample", "lokey", "hikey", "key", "pitch_keycenter", "lovel", "hivel", "loop_mode", "loop_start",
  "loop_end", "ampeg_release", "transpose", "tune", "volume", "pitch_keytrack", "offset", "trigger"]);
const ALIAS = { loopmode: "loop_mode", loopstart: "loop_start", loopend: "loop_end", loop_type: null };
const CONTROL = new Set(["default_path", "note_offset", "octave_offset"]);
const LOOP_MODES = new Set(["no_loop", "one_shot", "loop_continuous", "loop_sustain"]);

// A note number from an SFZ value: 60, c4, C#4, eb-1 (c4 is middle C, 60). null when it isn't one.
export function noteNum(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (/^-?\d+$/.test(s)) return +s;
  const m = /^([a-g])([#b♯♭]?)(-?\d+)$/i.exec(s);
  if (!m) return null;
  const pc = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[m[1].toLowerCase()] + (m[2] === "#" || m[2] === "♯" ? 1 : m[2] ? -1 : 0);
  return 12 * (+m[3] + 1) + pc;
}

const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Text with comments removed and #define'd $names replaced, #include files spliced in (when
// `include(path)` returns their text). Counts what it can't follow in `report`.
function preprocess(text, include, report, depth = 0) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1"); // not the // in a URL-like path
  const defs = new Map(), out = [];
  for (let line of text.split(/\r?\n/)) {
    const def = /^\s*#define\s+(\$\w+)\s+(.*?)\s*$/.exec(line);
    if (def) { defs.set(def[1], def[2]); continue; }
    if (defs.size) for (const [k, v] of [...defs].sort((a, b) => b[0].length - a[0].length)) line = line.split(k).join(v);
    const inc = /^\s*#include\s+"([^"]+)"/.exec(line);
    if (inc) {
      const t = depth < 8 ? include?.(inc[1]) : null;
      if (t == null) report.missingIncludes.push(inc[1]); else out.push(preprocess(t, include, report, depth + 1));
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

// Parse SFZ text into {regions, control, report}. Opcodes set in <global>, <master> and <group> are
// inherited by the regions under them; a region's own opcodes win. Each region:
// {sample, lokey, hikey, keycenter, lovel, hivel, loopMode, loopStart, loopEnd, release, transpose,
// tune, volume, keytrack, offset} (keys as note numbers, loop points in sample frames or null,
// release in seconds). opts.include(path) -> text, for #include.
export function parseSfz(text, { include = null } = {}) {
  const report = { unread: {}, headers: {}, missingIncludes: [], skipped: { release: 0, generated: 0, noSample: 0 } };
  const src = preprocess(String(text), include, report);
  const control = {}, levels = { global: {}, master: {}, group: {} }, regions = [];
  let header = null, cur = null; // the opcodes of the header being read
  const flush = () => {
    if (header === "region") regions.push({ ...levels.global, ...levels.master, ...levels.group, ...cur });
  };
  for (const line of src.split("\n")) {
    const re = /<(\w+)>|([A-Za-z0-9_$]+)=/g, marks = [];
    for (let m; (m = re.exec(line));) marks.push({ at: m.index, end: re.lastIndex, header: m[1], key: m[2] });
    marks.forEach((mk, i) => {
      if (mk.header) {
        flush();
        header = mk.header.toLowerCase();
        if (header === "global") { levels.global = {}; levels.master = {}; levels.group = {}; cur = levels.global; }
        else if (header === "master") { levels.master = {}; levels.group = {}; cur = levels.master; }
        else if (header === "group") { levels.group = {}; cur = levels.group; }
        else if (header === "region") cur = {};
        else if (header === "control") cur = control;
        else { report.headers[header] = (report.headers[header] || 0) + 1; cur = null; } // <curve>, <effect>, <midi>…
        return;
      }
      // a value runs to the next opcode or header; only sample= keeps spaces inside it
      let v = line.slice(mk.end, marks[i + 1]?.at ?? line.length).trim();
      let key = mk.key.toLowerCase();
      if (key in ALIAS) key = ALIAS[key];
      if (key !== "sample" && key !== "default_path") v = v.split(/\s+/)[0];
      if (!cur || key == null) { if (mk.key) report.unread[mk.key] = (report.unread[mk.key] || 0) + 1; return; }
      if (header === "control" ? CONTROL.has(key) : READ.has(key)) cur[key] = v;
      else report.unread[key] = (report.unread[key] || 0) + 1;
    });
  }
  flush();
  const shift = Math.round(num(control.note_offset, 0) + 12 * num(control.octave_offset, 0));
  const out = [];
  for (const o of regions) {
    if (o.trigger && o.trigger !== "attack" && o.trigger !== "first" && o.trigger !== "legato") { report.skipped.release++; continue; }
    if (!o.sample) { report.skipped.noSample++; continue; }
    if (o.sample.startsWith("*")) { report.skipped.generated++; continue; } // *sine, *noise: built-in oscillators
    const key = noteNum(o.key), hasCenter = o.pitch_keycenter != null || key != null;
    const lokey = clamp(noteNum(o.lokey) ?? key ?? 0, 0, 127), hikey = clamp(noteNum(o.hikey) ?? key ?? 127, 0, 127);
    // a one-key region with no key centre plays as recorded (a drum hit), not repitched from 60
    let keycenter = noteNum(o.pitch_keycenter) ?? key ?? (lokey === hikey ? lokey : 60);
    if (String(o.pitch_keycenter).toLowerCase() === "sample") keycenter = null; // the file's own root note, from its header
    const loopMode = LOOP_MODES.has(o.loop_mode) ? o.loop_mode : null; // null: the sample's own loop decides
    const ls = num(o.loop_start, null), le = num(o.loop_end, null);
    out.push({
      sample: (control.default_path || "") + o.sample,
      lokey: Math.min(lokey, hikey) + shift, hikey: Math.max(lokey, hikey) + shift, keycenter: keycenter == null ? null : keycenter + shift,
      lovel: clamp(Math.round(num(o.lovel, 1)), 1, 127), hivel: clamp(Math.round(num(o.hivel, 127)), 1, 127),
      loopMode, loopStart: ls, loopEnd: le,
      release: Math.max(0, num(o.ampeg_release, 0.001)),
      transpose: Math.round(num(o.transpose, 0)), tune: num(o.tune, 0), volume: num(o.volume, 0),
      keytrack: num(o.pitch_keytrack, 100), offset: Math.max(0, Math.round(num(o.offset, 0))),
      unpitched: !hasCenter && lokey === hikey || num(o.pitch_keytrack, 100) === 0,
    });
  }
  return { regions: out, control, report };
}

// The region that plays note m at velocity vel (1–127): the first whose key and velocity ranges
// both hold it; else, of those holding the key, the one with the nearest velocity range; else null.
// perc: a drum part, which plays only the regions mapped to that drum (drumMap).
export function pickRegion(regions, m, vel = 80, perc = false) {
  vel = clamp(Math.round(vel), 1, 127);
  const keyed = regions.filter((r) => m >= r.lokey && m <= r.hikey && (!perc || r.unpitched || r.lokey === r.hikey));
  if (!keyed.length) return null;
  const hit = keyed.find((r) => vel >= r.lovel && vel <= r.hivel);
  if (hit) return hit;
  const dist = (r) => (vel < r.lovel ? r.lovel - vel : vel - r.hivel);
  return keyed.reduce((a, b) => (dist(b) < dist(a) ? b : a));
}

// Unpitched (drum) regions by key: GM drum number -> its regions. A kit laid out on the GM drum
// map (35 kick, 38 snare, 42 closed hat…) lines up with drum parts note for note.
export function drumMap(regions) {
  const map = new Map();
  for (const r of regions) if (r.unpitched || r.lokey === r.hikey) for (let k = r.lokey; k <= r.hikey; k++) {
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

// The playback rate for note m on region r, whose sample was recorded at `root` (when the region
// takes its key centre from the file). Drum regions on a drum part play as recorded.
export function rateFor(r, m, root = 60, perc = false) {
  const center = r.keycenter ?? root;
  const keys = perc && r.unpitched ? 0 : ((m - center) * r.keytrack) / 100;
  return 2 ** ((keys + r.transpose + r.tune / 100) / 12);
}

// What an audio file's header says: {rate (frames per second), loop: [start, end] frames or null,
// root: the note it was recorded at or null}. WAV (fmt and smpl chunks), FLAC (STREAMINFO), Ogg
// Vorbis and Opus. Anything else: {rate: null, loop: null, root: null}.
export function sampleInfo(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), tag = (o, n = 4) => String.fromCharCode(...b.subarray(o, o + n));
  const out = { rate: null, loop: null, root: null };
  if (b.length >= 12 && tag(0) === "RIFF" && tag(8) === "WAVE") {
    for (let o = 12; o + 8 <= b.length;) {
      const id = tag(o), size = dv.getUint32(o + 4, true), body = o + 8;
      if (id === "fmt " && body + 8 <= b.length) out.rate = dv.getUint32(body + 4, true);
      if (id === "smpl" && body + 36 <= b.length) {
        out.root = dv.getUint32(body + 12, true);
        if (dv.getUint32(body + 28, true) > 0 && body + 36 + 24 <= b.length) out.loop = [dv.getUint32(body + 36 + 8, true), dv.getUint32(body + 36 + 12, true)];
        if (out.root > 127) out.root = null;
      }
      o = body + size + (size & 1);
    }
  } else if (b.length >= 42 && tag(0) === "fLaC") {
    out.rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4); // STREAMINFO is always first
  } else if (b.length >= 40 && tag(0) === "OggS") {
    const body = 27 + b[26]; // past the segment table
    if (tag(body, 7) === "\x01vorbis") out.rate = dv.getUint32(body + 12, true);
    else if (tag(body, 8) === "OpusHead") out.rate = 48000; // Opus always decodes at 48 kHz
  }
  return out;
}

// ---------- files: a folder or a zip ----------

export const SFZ_SAMPLE = /\.(wav|wave|flac|ogg|oga)$/i;
// "a/b/../c\\D.wav" -> "a/c/d.wav": a path as SFZ files write them, for case-blind matching.
export function normPath(p) {
  const out = [];
  for (const part of String(p).replace(/\\/g, "/").split("/")) {
    if (part === "..") out.pop(); else if (part && part !== ".") out.push(part);
  }
  return out.join("/").toLowerCase();
}

// The instruments in a set of files ([{path, bytes}], paths relative to the folder or zip; a
// sample may come as {path, read} instead, read only if it's used, so big libraries aren't held in memory): one
// per .sfz file, each with its regions pointing at sample numbers. Returns {instruments: [{name,
// regions, report}], samples: [{path, bytes}] (only those used, each once)}. A region whose sample
// isn't there is dropped and counted (report.missing).
export function collectSfz(files) {
  const byPath = new Map(), dec = new TextDecoder();
  for (const f of files) byPath.set(normPath(f.path), f);
  const text = (f) => (f.bytes ? dec.decode(f.bytes) : null);
  const samples = [], sampleNo = new Map(), instruments = [];
  for (const f of files.filter((x) => /\.sfz$/i.test(x.path)).sort((a, b) => a.path.localeCompare(b.path))) {
    const dir = f.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
    const include = (p) => { const g = byPath.get(normPath(dir + "/" + p)); return g ? text(g) : null; };
    const { regions, report } = parseSfz(dec.decode(f.bytes), { include });
    report.missing = [];
    const kept = [];
    for (const r of regions) {
      const key = normPath(dir + "/" + r.sample), file = byPath.get(key);
      if (!file) { if (!report.missing.includes(r.sample)) report.missing.push(r.sample); continue; }
      if (!sampleNo.has(key)) { sampleNo.set(key, samples.length); samples.push({ path: file.path, bytes: file.bytes, read: file.read }); }
      kept.push({ ...r, sample: sampleNo.get(key) });
    }
    report.regions = kept.length;
    report.drums = [...drumMap(kept).keys()].filter((k) => k >= 27 && k <= 87).length;
    instruments.push({ name: f.path.replace(/\\/g, "/").split("/").pop().replace(/\.sfz$/i, ""), regions: kept, report });
  }
  return { instruments, samples };
}

// One line about what an instrument's import left out, or "".
export function sfzNote(report) {
  const parts = [];
  if (report.missing?.length) parts.push(`${report.missing.length} sample file${report.missing.length > 1 ? "s" : ""} not found (${report.missing.slice(0, 3).join(", ")}${report.missing.length > 3 ? "…" : ""})`);
  const un = Object.entries(report.unread || {});
  if (un.length) parts.push(`not read: ${un.map(([k, n]) => `${k} ×${n}`).slice(0, 6).join(", ")}${un.length > 6 ? ` and ${un.length - 6} more` : ""}`);
  const hd = Object.keys(report.headers || {});
  if (hd.length) parts.push(`sections not read: ${hd.map((h) => `<${h}>`).join(" ")}`);
  if (report.skipped?.release) parts.push(`${report.skipped.release} release-trigger region${report.skipped.release > 1 ? "s" : ""} skipped`);
  if (report.skipped?.generated) parts.push(`${report.skipped.generated} generated-sound region${report.skipped.generated > 1 ? "s" : ""} skipped`);
  if (report.missingIncludes?.length) parts.push(`#include not found: ${report.missingIncludes.join(", ")}`);
  return parts.join("; ");
}
