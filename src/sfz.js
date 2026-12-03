// SFZ multisample instruments (DESIGN §45): the parser, region choice and sample headers. Pure: no
// DOM, no audio, no storage (usersounds.js stores them, play.js plays them). SF2 files become the
// same regions in sf2.js.

const ALIAS = { loopmode: "loop_mode", loopstart: "loop_start", loopend: "loop_end", loop_type: null, ampeg_vel2attack: null,
  group: "group", polyphony_group: "group", offby: "off_by" };
// Opcodes read into a region; others are counted in the report (by shape, "tune_ccN"), never dropped silently.
const READ = new Set(["sample", "lokey", "hikey", "key", "pitch_keycenter", "lovel", "hivel", "loop_mode", "loop_start",
  "loop_end", "transpose", "tune", "volume", "pan", "amplitude", "pitch_keytrack", "offset", "trigger", "amp_veltrack",
  "ampeg_delay", "ampeg_attack", "ampeg_hold", "ampeg_decay", "ampeg_sustain", "ampeg_release",
  "seq_length", "seq_position", "lorand", "hirand", "rt_decay", "group", "off_by", "off_mode", "off_time"]);
const CONTROL = new Set(["default_path", "note_offset", "octave_offset"]);
const LOOP_MODES = new Set(["no_loop", "one_shot", "loop_continuous", "loop_sustain"]);
// read for what they say about the default controller settings, not counted as left out
const QUIET = /^(label_cc\d+|label_key\d+|set_cc\d+|set_hdcc\d+|group_label|master_label|global_label|region_label|note_polyphony|ampeg_dynamic|off_mode)$/;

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

// Text with comments removed, #define'd $names replaced (a define holds from where it is, into
// and out of included files) and #include files spliced in, when `include(path)` returns their text.
function preprocess(text, include, report, defs = new Map(), depth = 0) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1"); // not the // in a URL-like path
  const out = [];
  for (let line of text.split(/\r?\n/)) {
    const def = /^\s*#define\s+(\$\w+)\s+(.*?)\s*$/.exec(line);
    if (def) { defs.set(def[1], def[2]); continue; }
    if (defs.size && line.includes("$")) for (const [k, v] of [...defs].sort((a, b) => b[0].length - a[0].length)) line = line.split(k).join(v);
    const inc = /^\s*#include\s+"([^"]+)"/.exec(line);
    if (inc) {
      const t = depth < 16 ? include?.(inc[1]) : null;
      if (t == null) report.missingIncludes.push(inc[1]); else out.push(preprocess(t, include, report, defs, depth + 1));
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}
// The files an .sfz text #includes (its own, not theirs), as written.
export const includesOf = (text) => [...String(text).replace(/\/\*[\s\S]*?\*\//g, " ").matchAll(/^\s*#include\s+"([^"]+)"/gm)].map((m) => m[1]);

// Parse SFZ text into {regions, control, report}. Opcodes set in <global>, <master> and <group> are
// inherited by the regions under them; a region's own opcodes win. Regions whose controller
// conditions (locc/hicc) don't hold at the file's default controller values (set_cc, else 0) are
// left out and counted: they're the switched-off layers (unison voices, mono mode, keyswitches).
// Amplitude controller depths (amplitude_ccN) apply at those values too. Each region is normalized
// (keys as note numbers, loop points in sample frames or null, times in seconds); see `region()`.
// opts.include(path) -> text, for #include.
export function parseSfz(text, { include = null } = {}) {
  const report = { unread: {}, headers: {}, missingIncludes: [], skipped: { generated: 0, noSample: 0, controller: 0 } };
  const src = preprocess(String(text), include, report);
  const control = {}, cc = new Map(), levels = { global: {}, master: {}, group: {} }, raw = [];
  let header = null, cur = null;
  const flush = () => { if (header === "region") raw.push({ ...levels.global, ...levels.master, ...levels.group, ...cur }); };
  const count = (k) => { const s = k.replace(/\d+/g, "N"); report.unread[s] = (report.unread[s] || 0) + 1; };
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
      // a value runs to the next opcode or header; only sample= and default_path= keep spaces inside
      let v = line.slice(mk.end, marks[i + 1]?.at ?? line.length).trim();
      let key = mk.key.toLowerCase();
      if (key in ALIAS) key = ALIAS[key];
      if (key !== "sample" && key !== "default_path") v = v.split(/\s+/)[0];
      if (!cur || key == null) { if (!cur && header !== "curve" && header !== "effect") count(mk.key); return; }
      const setcc = /^set_cc(\d+)$/.exec(key);
      if (setcc) { cc.set(+setcc[1], clamp(num(v, 0), 0, 127)); return; }
      if (header === "control" ? CONTROL.has(key) : READ.has(key) || /^amp_velcurve_\d+$/.test(key) || /^(lo|hi)cc\d+$/.test(key) || /^amplitude_(on)?cc\d+$/.test(key)) cur[key] = v;
      else if (!QUIET.test(key)) count(key);
    });
  }
  flush();
  const shift = Math.round(num(control.note_offset, 0) + 12 * num(control.octave_offset, 0)), out = [];
  for (const o of raw) {
    if (!o.sample) { report.skipped.noSample++; continue; }
    if (o.sample.startsWith("*")) { report.skipped.generated++; continue; } // *sine, *noise: built-in oscillators
    const r = region(o, cc, shift, control.default_path || "");
    if (r) out.push(r); else report.skipped.controller++;
  }
  return { regions: out, control, cc: Object.fromEntries(cc), report };
}

// One region's opcodes -> what play.js needs; null when its controller conditions are off.
function region(o, cc, shift, path) {
  let gain = num(o.amplitude, 100) / 100;
  for (const [k, v] of Object.entries(o)) {
    let m = /^locc(\d+)$/.exec(k);
    if (m && (cc.get(+m[1]) ?? 0) < num(v, 0)) return null;
    m = /^hicc(\d+)$/.exec(k);
    if (m && (cc.get(+m[1]) ?? 0) > num(v, 127)) return null;
    m = /^amplitude_(?:on)?cc(\d+)$/.exec(k); // depth in percent, scaled by the controller (no curves)
    if (m) { const d = Math.min(1, Math.abs(num(v, 0)) / 100), x = (cc.get(+m[1]) ?? 0) / 127; gain *= 1 - d + d * (num(v, 0) >= 0 ? x : 1 - x); }
  }
  const key = noteNum(o.key), hasCenter = o.pitch_keycenter != null || key != null;
  const lokey = clamp(noteNum(o.lokey) ?? key ?? 0, 0, 127), hikey = clamp(noteNum(o.hikey) ?? key ?? 127, 0, 127);
  // a one-key region with no key centre plays as recorded (a drum hit), not repitched from 60
  let keycenter = noteNum(o.pitch_keycenter) ?? key ?? (lokey === hikey ? lokey : 60);
  if (String(o.pitch_keycenter).toLowerCase() === "sample") keycenter = null; // the file's own root note, from its header
  const velcurve = Object.entries(o).filter(([k]) => /^amp_velcurve_\d+$/.test(k))
    .map(([k, v]) => [clamp(+k.slice(13), 0, 127), clamp(num(v, 0), 0, 1)]).sort((a, b) => a[0] - b[0]);
  const trig = String(o.trigger || "attack").toLowerCase();
  const sec = (v, d) => Math.max(0, num(v, d));
  return {
    sample: path + o.sample,
    lokey: Math.min(lokey, hikey) + shift, hikey: Math.max(lokey, hikey) + shift, keycenter: keycenter == null ? null : keycenter + shift,
    lovel: clamp(Math.round(num(o.lovel, 1)), 0, 127), hivel: clamp(Math.round(num(o.hivel, 127)), 0, 127),
    loopMode: LOOP_MODES.has(o.loop_mode) ? o.loop_mode : null, // null: the sample's own loop decides
    loopStart: num(o.loop_start, null), loopEnd: num(o.loop_end, null),
    transpose: Math.round(num(o.transpose, 0)), tune: num(o.tune, 0), volume: num(o.volume, 0), pan: clamp(num(o.pan, 0), -100, 100),
    gain: Math.max(0, gain), keytrack: num(o.pitch_keytrack, 100), offset: Math.max(0, Math.round(num(o.offset, 0))),
    // a drum hit: one key that plays as recorded, or no key tracking
    // (key=38 says "this key"; lokey=hikey with a pitch_keycenter is one note of a pitched instrument)
    unpitched: (lokey === hikey && o.pitch_keycenter == null) || num(o.pitch_keytrack, 100) === 0,
    env: { delay: sec(o.ampeg_delay, 0), attack: sec(o.ampeg_attack, 0), hold: sec(o.ampeg_hold, 0), decay: sec(o.ampeg_decay, 0),
      sustain: clamp(num(o.ampeg_sustain, 100), 0, 100) / 100, release: sec(o.ampeg_release, 0.001) },
    velcurve: velcurve.length ? velcurve : null, veltrack: clamp(num(o.amp_veltrack, 100), -100, 100),
    seqLength: Math.max(1, Math.round(num(o.seq_length, 1))), seqPosition: Math.max(1, Math.round(num(o.seq_position, 1))),
    lorand: num(o.lorand, 0), hirand: num(o.hirand, 1),
    trigger: trig === "release" || trig === "release_key" ? "release" : "attack", rtDecay: Math.max(0, num(o.rt_decay, 0)),
    group: o.group != null ? Math.round(num(o.group, 0)) : 0, offBy: o.off_by != null ? Math.round(num(o.off_by, 0)) : null,
  };
}

// Velocity 0–127 -> amplitude 0–1: amp_velcurve_N points if any (straight lines between them,
// from 0 to 1 at 127 unless given), else the SFZ default curve, (vel/127)² at amp_veltrack 100.
export function velGain(r, vel) {
  const v = clamp(vel, 0, 127);
  if (r.velcurve) {
    const pts = [...(r.velcurve[0][0] > 0 ? [[0, 0]] : []), ...r.velcurve, ...(r.velcurve[r.velcurve.length - 1][0] < 127 ? [[127, 1]] : [])];
    let i = 0;
    while (i + 1 < pts.length && pts[i + 1][0] < v) i++;
    const [x0, y0] = pts[i], [x1, y1] = pts[Math.min(i + 1, pts.length - 1)];
    return x1 === x0 ? y1 : y0 + ((y1 - y0) * (v - x0)) / (x1 - x0);
  }
  const t = r.veltrack / 100, g = (v / 127) ** 2;
  return t >= 0 ? 1 - t + t * g : 1 + t * g;
}

// The regions that play note m at velocity vel (1–127): every region whose key and velocity
// ranges hold it, whose round-robin step matches `rr` (this note's count on its key, from 0) and
// whose lorand–hirand holds `rand` (0–1). If only the key fits, the nearest velocity layer plays.
// perc: a drum part, which plays only the regions mapped to that drum (drumMap). trigger "release":
// the regions that sound when the note is let go.
export function pickRegions(regions, m, vel = 80, { perc = false, rr = 0, rand = 0, trigger = "attack" } = {}) {
  vel = clamp(Math.round(vel), 1, 127);
  const keyed = regions.filter((r) => r.trigger === trigger && m >= r.lokey && m <= r.hikey && (!perc || r.unpitched));
  if (!keyed.length) return [];
  let layer = keyed.filter((r) => vel >= r.lovel && vel <= r.hivel);
  if (!layer.length) { // the nearest velocity layer
    const dist = (r) => (vel < r.lovel ? r.lovel - vel : vel - r.hivel), best = Math.min(...keyed.map(dist));
    layer = keyed.filter((r) => dist(r) === best);
  }
  const step = layer.filter((r) => (rr % r.seqLength) + 1 === r.seqPosition && rand >= r.lorand && (rand < r.hirand || r.hirand >= 1));
  return step.length ? step : layer.slice(0, 1); // a round robin with a step missing plays its first sample
}
// The first region that plays the note, or null (for checks and the menu).
export const pickRegion = (regions, m, vel, perc) => pickRegions(regions, m, vel, { perc })[0] ?? null;

// Unpitched (drum) regions by key: GM drum number -> its regions. A kit laid out on the GM drum
// map (35 kick, 38 snare, 42 closed hat…) lines up with drum parts note for note.
export function drumMap(regions) {
  const map = new Map();
  for (const r of regions) if (r.trigger !== "release" && r.unpitched) for (let k = r.lokey; k <= r.hikey; k++) {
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

// The amplitude envelope's level (0–1 of its peak) t seconds after the note starts, while held.
// Decay falls exponentially towards the sustain level, reaching it (within 1%) at `decay` seconds.
export function envAt(env, t) {
  const { delay, attack, hold, decay, sustain } = env;
  if (t < delay) return 0;
  if (t < delay + attack) return (t - delay) / attack;
  if (t < delay + attack + hold) return 1;
  if (!decay) return sustain;
  return sustain + (1 - sustain) * Math.exp((-4.6 * (t - delay - attack - hold)) / decay);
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
// sample may come as {path, read} instead, read only if it's used, so big libraries aren't held in
// memory): one per .sfz file that no other .sfz file #includes (included ones are pieces of a
// program, not programs), each with its regions pointing at sample numbers. #include paths and
// sample paths are relative to the program's own folder. Returns {instruments: [{name, regions,
// report}], samples: [{path, bytes|read}] (only those used, each once)}. A region whose sample
// isn't there is dropped and counted (report.missing).
export function collectSfz(files) {
  const byPath = new Map(), dec = new TextDecoder(), texts = new Map();
  for (const f of files) byPath.set(normPath(f.path), f);
  const textOf = (f) => { if (!texts.has(f)) texts.set(f, f.bytes ? dec.decode(f.bytes) : null); return texts.get(f); };
  const sfzs = files.filter((x) => /\.sfz$/i.test(x.path)), dirOf = (f) => f.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  // what each file includes, resolved from its own folder and from every folder above it (a
  // fragment's includes are written relative to whichever program uses it)
  const included = new Set(), pieces = new Set(); // pieces: folders of included files, below their programs
  for (const f of sfzs) for (const p of includesOf(textOf(f))) {
    for (let d = dirOf(f).split("/"); ; d = d.slice(0, -1)) {
      const g = byPath.get(normPath([...d, p].join("/")));
      if (g && g !== f) { included.add(g); if (dirOf(g) !== dirOf(f)) pieces.add(dirOf(g)); }
      if (!d.length || (d.length === 1 && !d[0])) break;
    }
  }
  const samples = [], sampleNo = new Map(), instruments = [];
  // a file nothing includes, in a folder of pieces, is a spare piece (an alternative map), not a program
  const programs = sfzs.filter((x) => !included.has(x) && !pieces.has(dirOf(x))).sort((a, b) => a.path.localeCompare(b.path));
  // a program's name: its path below the folder all programs share ("default/02-basic"), no ".sfz"
  const parts = programs.map((f) => f.path.replace(/\\/g, "/").split("/"));
  let common = parts.length ? parts[0].length - 1 : 0;
  for (const p of parts) { let k = 0; while (k < common && k < p.length - 1 && p[k] === parts[0][k]) k++; common = k; }
  const label = new Map(programs.map((f, k) => [f, parts[k].slice(common).join("/").replace(/\.sfz$/i, "")]));
  for (const f of programs) {
    const dir = dirOf(f);
    const include = (p) => { const g = byPath.get(normPath(dir + "/" + p)); return g ? textOf(g) : null; };
    const { regions, report, cc } = parseSfz(textOf(f), { include });
    report.missing = [];
    const kept = [];
    for (const r of regions) {
      const key = normPath(dir + "/" + r.sample), file = byPath.get(key);
      if (!file) { if (!report.missing.includes(r.sample)) report.missing.push(r.sample); continue; }
      if (!sampleNo.has(key)) { sampleNo.set(key, samples.length); samples.push({ path: file.path, bytes: file.bytes, read: file.read }); }
      kept.push({ ...r, sample: sampleNo.get(key) });
    }
    report.regions = kept.length;
    report.drums = drumCount(kept);
    if (!regions.length && !report.missing.length) continue; // only #defines or settings: a piece, not a program
    instruments.push({ name: label.get(f), regions: kept, cc, report });
  }
  return { instruments, samples };
}
// How many General MIDI drums (27–87) a set of regions covers, when it is a kit (most of its
// regions are drum hits); 0 for a pitched instrument.
export function drumCount(regions) {
  const hits = regions.filter((r) => r.trigger !== "release");
  if (hits.filter((r) => r.unpitched).length * 2 < hits.length) return 0;
  return [...drumMap(hits).keys()].filter((k) => k >= 27 && k <= 87).length;
}

// One line about what an instrument's import left out, or "".
export function sfzNote(report) {
  const parts = [];
  if (report.missing?.length) parts.push(`${report.missing.length} sample file${report.missing.length > 1 ? "s" : ""} not found (${report.missing.slice(0, 3).join(", ")}${report.missing.length > 3 ? "…" : ""})`);
  const un = Object.entries(report.unread || {}).sort((a, b) => b[1] - a[1]);
  if (un.length) parts.push(`not read: ${un.map(([k, n]) => `${k} ×${n}`).slice(0, 6).join(", ")}${un.length > 6 ? ` and ${un.length - 6} more` : ""}`);
  const hd = Object.keys(report.headers || {});
  if (hd.length) parts.push(`sections not read: ${hd.map((h) => `<${h}>`).join(" ")}`);
  if (report.skipped?.controller) parts.push(`${report.skipped.controller} region${report.skipped.controller > 1 ? "s" : ""} switched off by the default controller settings`);
  if (report.skipped?.generated) parts.push(`${report.skipped.generated} generated-sound region${report.skipped.generated > 1 ? "s" : ""} skipped`);
  if (report.missingIncludes?.length) parts.push(`#include not found: ${report.missingIncludes.slice(0, 3).join(", ")}${report.missingIncludes.length > 3 ? "…" : ""}`);
  return parts.join("; ");
}
