// SoundFont 2 files (DESIGN §45): presets become the same regions as an SFZ file (sfz.js), and
// each sample a mono WAV, so storage and playback are shared. Pure: no DOM, no audio.

// Generators read (SF2.04 §8.1.2); others are counted by name.
const G = { startAddrsOffset: 0, endAddrsOffset: 1, startloopAddrsOffset: 2, endloopAddrsOffset: 3, startAddrsCoarseOffset: 4,
  endAddrsCoarseOffset: 12, pan: 17, delayVolEnv: 33, attackVolEnv: 34, holdVolEnv: 35, decayVolEnv: 36, sustainVolEnv: 37,
  releaseVolEnv: 38, instrument: 41, keyRange: 43, velRange: 44, startloopAddrsCoarseOffset: 45, initialAttenuation: 48,
  endloopAddrsCoarseOffset: 50, coarseTune: 51, fineTune: 52, sampleID: 53, sampleModes: 54, scaleTuning: 56,
  exclusiveClass: 57, overridingRootKey: 58 };
const READ = new Set(Object.values(G));
const NAMES = ["startAddrsOffset", "endAddrsOffset", "startloopAddrsOffset", "endloopAddrsOffset", "startAddrsCoarseOffset",
  "modLfoToPitch", "vibLfoToPitch", "modEnvToPitch", "initialFilterFc", "initialFilterQ", "modLfoToFilterFc", "modEnvToFilterFc",
  "endAddrsCoarseOffset", "modLfoToVolume", "unused1", "chorusEffectsSend", "reverbEffectsSend", "pan", "unused2", "unused3",
  "unused4", "delayModLFO", "freqModLFO", "delayVibLFO", "freqVibLFO", "delayModEnv", "attackModEnv", "holdModEnv", "decayModEnv",
  "sustainModEnv", "releaseModEnv", "keynumToModEnvHold", "keynumToModEnvDecay", "delayVolEnv", "attackVolEnv", "holdVolEnv",
  "decayVolEnv", "sustainVolEnv", "releaseVolEnv", "keynumToVolEnvHold", "keynumToVolEnvDecay", "instrument", "reserved1",
  "keyRange", "velRange", "startloopAddrsCoarseOffset", "keynum", "velocity", "initialAttenuation", "reserved2",
  "endloopAddrsCoarseOffset", "coarseTune", "fineTune", "sampleID", "sampleModes", "reserved3", "scaleTuning", "exclusiveClass",
  "overridingRootKey"];
// generators that are effects or modulation sources, set in nearly every file: not worth a line each
const QUIET = new Set([15, 16]); // chorus and reverb sends
const ENV_DEFAULT = -12000; // timecents: about a millisecond
// Each SoundFont attenuation unit sounds as 0.4 cB, as in FluidSynth, which most SoundFonts are voiced for.
const ATTENUATION = 0.4;

const tc = (v) => Math.min(100, 2 ** (v / 1200)); // timecents -> seconds

// Parse a .sf2 file's bytes. Returns {name, presets: [{name, bank, program, regions}], samples:
// [{name, start, end, rate, link, type}], report}. Region sample numbers index `samples`; loop
// points and offsets count frames from that sample's start, as in its WAV (sf2Wav).
export function parseSf2(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const str = (o, n) => { let s = ""; for (let i = 0; i < n && b[o + i]; i++) s += String.fromCharCode(b[o + i]); return s.trim(); };
  if (b.length < 12 || tag(0) !== "RIFF" || tag(8) !== "sfbk") throw new Error("Not a SoundFont 2 file");
  const chunks = {};
  const walk = (o, end) => {
    while (o + 8 <= end) {
      const id = tag(o), size = dv.getUint32(o + 4, true), body = o + 8;
      if (id === "LIST") walk(body + 4, Math.min(end, body + size));
      else chunks[id] = { o: body, size: Math.min(size, end - body) };
      o = body + size + (size & 1);
    }
  };
  walk(12, b.length);
  for (const k of ["phdr", "pbag", "pgen", "inst", "ibag", "igen", "shdr", "smpl"]) if (!chunks[k]) throw new Error(`Damaged SoundFont (no ${k} chunk)`);
  const report = { unread: {}, sm24: !!chunks.sm24, modulators: 0, skipped: { rom: 0, badSample: 0 } };
  const recs = (id, n, f) => { const { o, size } = chunks[id]; return Array.from({ length: Math.floor(size / n) }, (_, i) => f(o + i * n)); };
  const phdr = recs("phdr", 38, (o) => ({ name: str(o, 20), program: dv.getUint16(o + 20, true), bank: dv.getUint16(o + 22, true), bag: dv.getUint16(o + 24, true) }));
  const pbag = recs("pbag", 4, (o) => dv.getUint16(o, true)), ibag = recs("ibag", 4, (o) => dv.getUint16(o, true));
  const gen = (o) => ({ op: dv.getUint16(o, true), lo: b[o + 2], hi: b[o + 3], s: dv.getInt16(o + 2, true), u: dv.getUint16(o + 2, true) });
  const pgen = recs("pgen", 4, gen), igen = recs("igen", 4, gen);
  const inst = recs("inst", 22, (o) => ({ name: str(o, 20), bag: dv.getUint16(o + 20, true) }));
  const shdr = recs("shdr", 46, (o) => ({ name: str(o, 20), start: dv.getUint32(o + 20, true), end: dv.getUint32(o + 24, true),
    loopStart: dv.getUint32(o + 28, true), loopEnd: dv.getUint32(o + 32, true), rate: dv.getUint32(o + 36, true),
    pitch: b[o + 40], correction: dv.getInt8(o + 41), link: dv.getUint16(o + 42, true), type: dv.getUint16(o + 44, true) }));
  report.modulators = (chunks.pmod ? chunks.pmod.size / 10 - 1 : 0) + (chunks.imod ? chunks.imod.size / 10 - 1 : 0);
  const name = chunks.INAM ? str(chunks.INAM.o, chunks.INAM.size) : "SoundFont";
  const seen = new Set(); // each generator record counted once, however many presets share it
  const count = (g) => { if (seen.has(g)) return; seen.add(g); const op = g.op; if (!READ.has(op) && !QUIET.has(op)) { const k = NAMES[op] || `generator ${op}`; report.unread[k] = (report.unread[k] || 0) + 1; } };

  // zones of a preset or instrument: [{gens: Map op -> gen}], the global zone (no instrument /
  // sample generator, first) separate
  const zones = (bags, gens, from, to, last) => {
    const out = [];
    for (let z = from; z < to; z++) {
      const m = new Map();
      for (let g = bags[z]; g < (bags[z + 1] ?? gens.length) && g < gens.length; g++) { m.set(gens[g].op, gens[g]); count(gens[g]); }
      out.push(m);
    }
    const global = out.length && !out[0].has(last) ? out.shift() : new Map();
    return { global, zones: out.filter((m) => m.has(last)) };
  };
  const range = (m, op) => (m.has(op) ? [m.get(op).lo, m.get(op).hi] : [0, 127]);
  const pick = (iz, ig, op, d = 0) => (iz.has(op) ? iz.get(op).s : ig.has(op) ? ig.get(op).s : d);
  const add = (pz, pg, op) => (pz.has(op) ? pz.get(op).s : pg.has(op) ? pg.get(op).s : 0); // preset values add to the instrument's

  const presets = [];
  for (let p = 0; p + 1 < phdr.length; p++) { // the last record is the terminal "EOP"
    const P = phdr[p], pz = zones(pbag, pgen, P.bag, phdr[p + 1].bag, G.instrument), regions = [];
    for (const z of pz.zones) {
      const ii = z.get(G.instrument).u, I = inst[ii], next = inst[ii + 1];
      if (!I || !next) continue;
      const iz = zones(ibag, igen, I.bag, next.bag, G.sampleID);
      const pk = range(z.has(G.keyRange) ? z : pz.global, G.keyRange), pv = range(z.has(G.velRange) ? z : pz.global, G.velRange);
      for (const y of iz.zones) {
        const ik = range(y.has(G.keyRange) ? y : iz.global, G.keyRange), iv = range(y.has(G.velRange) ? y : iz.global, G.velRange);
        const lokey = Math.max(pk[0], ik[0]), hikey = Math.min(pk[1], ik[1]), lovel = Math.max(pv[0], iv[0]), hivel = Math.min(pv[1], iv[1]);
        if (lokey > hikey || lovel > hivel) continue;
        const sid = y.get(G.sampleID).u, S = shdr[sid];
        if (!S || sid >= shdr.length - 1) { report.skipped.badSample++; continue; }
        if (S.type & 0x8000) { report.skipped.rom++; continue; } // in the synth's ROM, not the file
        const v = (op, d = 0) => pick(y, iz.global, op) + add(z, pz.global, op) + (y.has(op) || iz.global.has(op) ? 0 : d);
        const coarse = (fine, crs) => v(fine) + 32768 * v(crs);
        const start = S.start + coarse(G.startAddrsOffset, G.startAddrsCoarseOffset), end = S.end + coarse(G.endAddrsOffset, G.endAddrsCoarseOffset);
        const ls = S.loopStart + coarse(G.startloopAddrsOffset, G.startloopAddrsCoarseOffset) - S.start;
        const le = S.loopEnd + coarse(G.endloopAddrsOffset, G.endloopAddrsCoarseOffset) - S.start - 1; // SFZ's loop end is the last frame
        const root = pick(y, iz.global, G.overridingRootKey, -1);
        const modes = pick(y, iz.global, G.sampleModes) & 3, cls = pick(y, iz.global, G.exclusiveClass);
        const env = (op) => tc(v(op, ENV_DEFAULT));
        regions.push({
          sample: sid, lokey, hikey, keycenter: root >= 0 ? root : S.pitch <= 127 ? S.pitch : 60,
          lovel: Math.max(1, lovel), hivel,
          loopMode: modes === 1 ? "loop_continuous" : modes === 3 ? "loop_sustain" : "no_loop", loopStart: ls, loopEnd: le,
          transpose: v(G.coarseTune), tune: v(G.fineTune) + S.correction, volume: (-ATTENUATION * Math.max(0, v(G.initialAttenuation))) / 10,
          pan: Math.max(-100, Math.min(100, v(G.pan) / 5)), gain: 1, keytrack: v(G.scaleTuning, 100),
          offset: Math.max(0, start - S.start), end: Math.max(0, end - S.start),
          unpitched: P.bank === 128 || v(G.scaleTuning, 100) === 0,
          env: { delay: env(G.delayVolEnv), attack: env(G.attackVolEnv), hold: env(G.holdVolEnv), decay: env(G.decayVolEnv),
            sustain: 10 ** (-Math.max(0, Math.min(1440, v(G.sustainVolEnv))) / 200), release: env(G.releaseVolEnv) },
          velcurve: null, veltrack: 100, seqLength: 1, seqPosition: 1, lorand: 0, hirand: 1, trigger: "attack", rtDecay: 0,
          group: cls || 0, offBy: cls || null, // an exclusive class stops itself: a closed hi-hat cuts the open one
        });
      }
    }
    presets.push({ name: P.name || `Preset ${P.program + 1}`, bank: P.bank, program: P.program, regions });
  }
  presets.sort((x, y) => x.bank - y.bank || x.program - y.program);
  const samples = shdr.slice(0, -1).map((S) => ({ name: S.name, start: S.start, end: S.end, rate: S.rate, link: S.link, type: S.type }));
  return { name, presets, samples, report, data: chunks.smpl };
}

// One sample of a parsed SoundFont as a 16-bit mono WAV (the file's own rate).
export function sf2Wav(bytes, parsed, k) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), S = parsed.samples[k], { o, size } = parsed.data;
  const from = o + 2 * S.start, n = Math.max(0, Math.min(S.end, size / 2) - S.start);
  const out = new Uint8Array(44 + n * 2), dv = new DataView(out.buffer);
  const str = (p, t) => { for (let i = 0; i < t.length; i++) out[p + i] = t.charCodeAt(i); };
  str(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, S.rate || 44100, true); dv.setUint32(28, (S.rate || 44100) * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); str(36, "data"); dv.setUint32(40, n * 2, true);
  out.set(b.subarray(from, from + n * 2), 44);
  return out;
}

// A parsed SoundFont as a set for addSfz: one instrument per preset, named "bank:program name"
// ("028 Electric Guitar (clean)" in bank 0), and only the samples a preset uses, read when stored.
export function sf2Set(bytes, parsed = parseSf2(bytes)) {
  const used = new Map(), samples = [];
  const instruments = parsed.presets.filter((p) => p.regions.length).map((p) => {
    const regions = p.regions.map((r) => {
      if (!used.has(r.sample)) { used.set(r.sample, samples.length); const k = r.sample; samples.push({ path: parsed.samples[k].name, read: async () => sf2Wav(bytes, parsed, k) }); }
      return { ...r, sample: used.get(r.sample) };
    });
    const num = String(p.program).padStart(3, "0");
    const drums = p.bank === 128 ? new Set(regions.flatMap((r) => Array.from({ length: r.hikey - r.lokey + 1 }, (_, i) => r.lokey + i)).filter((k) => k >= 27 && k <= 87)).size : 0;
    return { name: `${p.bank ? `${p.bank}:` : ""}${num} ${p.name}`, bank: p.bank, program: p.program, regions,
      report: { regions: regions.length, drums, unread: {}, skipped: {} } };
  });
  const r = parsed.report, note = { ...r.unread };
  if (r.modulators > 0) note.modulators = r.modulators;
  if (r.sm24) note["24-bit sample data (played as 16-bit)"] = 1;
  if (instruments[0]) Object.assign(instruments[0].report, { unread: note, skipped: { rom: r.skipped.rom, badSample: r.skipped.badSample } });
  return { instruments, samples, kind: "sf2" };
}
