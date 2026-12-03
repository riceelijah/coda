// SFZ instrument and stem export checks (DESIGN §45), on synthesized samples. No network: every
// note in the rendering checks has an SFZ sample, and fallbacks get 50 ms before the plain tone.
import { parseSfz, pickRegion, drumMap, rateFor, noteNum, sampleInfo, collectSfz, normPath, sfzNote } from "./sfz.js";
import { addSfz, listSfz, getSfz, getSfzSample, removeSfz } from "./usersounds.js";
import { renderAudio } from "./play.js";
import { stemsZip, stemNames } from "./stems.js";

const enc = (t) => new TextEncoder().encode(t);

// 16-bit mono WAV of a sine (seconds long), with an optional smpl chunk (root note, loop frames).
function wav(freq, { sr = 44100, secs = 1, root = null, loop = null } = {}) {
  const n = Math.round(sr * secs), smpl = root != null ? 36 + (loop ? 24 : 0) : 0;
  const dv = new DataView(new ArrayBuffer(44 + n * 2 + (smpl ? 8 + smpl : 0)));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); dv.setUint32(4, dv.byteLength - 8, true); str(8, "WAVEfmt "); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  let o = 36;
  if (smpl) {
    str(o, "smpl"); dv.setUint32(o + 4, smpl, true);
    dv.setUint32(o + 8 + 12, root, true); dv.setUint32(o + 8 + 28, loop ? 1 : 0, true);
    if (loop) { dv.setUint32(o + 8 + 36 + 8, loop[0], true); dv.setUint32(o + 8 + 36 + 12, loop[1], true); }
    o += 8 + smpl;
  }
  str(o, "data"); dv.setUint32(o + 4, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(o + 8 + i * 2, Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * freq * i) / sr)), true);
  return new Uint8Array(dv.buffer);
}

// The main frequency of x[a..b) (seconds), from zero crossings; and its loudness.
function freqOf(ch, sr, a, b) {
  let z = 0, prev = ch[Math.floor(a * sr)];
  for (let i = Math.floor(a * sr) + 1; i < b * sr; i++) { if ((prev < 0) !== (ch[i] < 0)) z++; prev = ch[i]; }
  return z / 2 / (b - a);
}
function rms(ch, sr, a, b) {
  let s = 0, n = 0;
  for (let i = Math.floor(a * sr); i < Math.min(ch.length, b * sr); i++, n++) s += ch[i] * ch[i];
  return Math.sqrt(s / Math.max(1, n));
}
const near = (f, want, tol = 0.03) => Math.abs(f - want) / want < tol;

// A one-bar-per-note score at 120 BPM (2 s bars): staves [{clef, sound, notes: [[bar, midi|drum]…]}].
function scoreOf(staves, bars = 2) {
  const q = (p) => ({ dur: "w", dots: 0, tie: false, pitches: p == null ? [] : [p] });
  return {
    title: "t", composer: "", tempo: 120, measures: Array.from({ length: bars }, (_, i) => (i ? {} : { key: 0, time: [4, 4] })),
    staves: staves.map((s) => ({
      name: s.name, clef: s.clef || "treble", brace: false, ...(s.sound ? { sound: s.sound } : {}), ...(s.off ? { off: true } : {}),
      bars: Array.from({ length: bars }, (_, b) => {
        const n = s.notes.find(([bb]) => bb === b);
        if (!n) return [q(null)];
        if (s.clef === "percussion") return [q({ step: 2, oct: 5, alter: 0, drum: n[1] })];
        const m = n[1], pc = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6][m % 12], alt = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0][m % 12];
        return [q({ step: pc, oct: Math.floor(m / 12) - 1, alter: alt })];
      }),
    })),
  };
}

export async function run({ check, eq }) {
  await check("sfz: note names, comments, #define, group inheritance, region overrides", () => {
    const { regions, report } = parseSfz(`
      // a comment
      #define $VEL 64
      <control> default_path=Samples/
      <global> ampeg_release=0.5 volume=-3
      <group> lovel=1 hivel=$VEL loop_mode=loop_continuous loop_start=100 loop_end=900 /* block
        comment */
      <region> sample=Piano C4 soft.wav lokey=c4 hikey=d#4 pitch_keycenter=c4
      <region> sample=Piano E4 soft.wav key=e4 ampeg_release=1.2
      <group> lovel=65 hivel=127
      <region> sample=hard.flac lokey=48 hikey=71 pitch_keycenter=60 tune=-10 transpose=1 amp_velcurve_1=0.2
      <region> sample=rel.wav trigger=release
      <region> sample=*sine
    `);
    if (regions.length !== 3) return `regions ${regions.length}`;
    const [a, b, c] = regions;
    if (a.sample !== "Samples/Piano C4 soft.wav" || a.lokey !== 60 || a.hikey !== 63 || a.keycenter !== 60) return "a " + JSON.stringify(a);
    if (a.lovel !== 1 || a.hivel !== 64 || a.loopMode !== "loop_continuous" || a.loopStart !== 100 || a.loopEnd !== 900) return "a group " + JSON.stringify(a);
    if (a.release !== 0.5 || a.volume !== -3) return "a global " + JSON.stringify(a);
    if (b.lokey !== 64 || b.hikey !== 64 || b.keycenter !== 64 || b.release !== 1.2) return "b " + JSON.stringify(b);
    if (c.lovel !== 65 || c.loopMode !== null || c.tune !== -10 || c.transpose !== 1 || c.release !== 0.5) return "c (new group resets) " + JSON.stringify(c);
    if (!eq(report.unread, { amp_velcurve_1: 1 }) || report.skipped.release !== 1 || report.skipped.generated !== 1) return JSON.stringify(report);
    if (!/amp_velcurve_1 ×1/.test(sfzNote(report))) return sfzNote(report);
    return noteNum("c4") === 60 && noteNum("A0") === 21 && noteNum("eb-1") === 3 && noteNum("x") === null || "noteNum";
  });

  await check("sfz: <master> and <global> levels, octave_offset, aliases", () => {
    const { regions } = parseSfz(`<control> octave_offset=1
      <global> hivel=100
      <master> loopmode=one_shot
      <group> lokey=10
      <region> sample=a.wav hikey=20
      <master>
      <region> sample=b.wav loopstart=5 loopend=50`);
    const [a, b] = regions;
    if (a.lokey !== 22 || a.hikey !== 32 || a.hivel !== 100 || a.loopMode !== "one_shot") return "a " + JSON.stringify(a);
    return (b.loopMode === null && b.lokey === 12 && b.loopStart === 5 && b.loopEnd === 50 && b.hivel === 100) || "b " + JSON.stringify(b);
  });

  await check("sfz: region by note and velocity; nearest velocity layer when none holds it", () => {
    const { regions } = parseSfz(`
      <region> sample=lo-soft.wav lokey=0 hikey=59 hivel=63
      <region> sample=lo-loud.wav lokey=0 hikey=59 lovel=64
      <region> sample=hi.wav lokey=60 hikey=72 lovel=20 hivel=90`);
    const s = (m, v) => pickRegion(regions, m, v)?.sample ?? null;
    if (s(40, 30) !== "lo-soft.wav" || s(40, 100) !== "lo-loud.wav" || s(59, 64) !== "lo-loud.wav") return "layers";
    if (s(65, 10) !== "hi.wav" || s(65, 127) !== "hi.wav") return "nearest layer";
    return s(80, 80) === null || "out of range";
  });

  await check("sfz: unpitched drum regions map by key to GM drum numbers", () => {
    const { regions } = parseSfz(`
      <group> pitch_keytrack=0
      <region> sample=kick.wav key=36
      <region> sample=snare.wav lokey=38 hikey=38 pitch_keycenter=60
      <group>
      <region> sample=hat.wav lokey=42 hikey=42
      <region> sample=bass.wav lokey=24 hikey=35 pitch_keycenter=28`);
    const map = drumMap(regions);
    if (!eq([...map.keys()].sort((a, b) => a - b), [36, 38, 42])) return "keys " + [...map.keys()];
    const snare = pickRegion(regions, 38, 80, true), hat = pickRegion(regions, 42, 80, true);
    if (snare.sample !== "snare.wav" || rateFor(snare, 38, 60, true) !== 1) return "snare plays as recorded";
    if (!hat.unpitched || rateFor(hat, 42, 60, true) !== 1) return "one-key region with no key centre";
    if (pickRegion(regions, 30, 80, true) !== null) return "a pitched range isn't a drum";
    const bass = pickRegion(regions, 30, 80);
    return Math.abs(rateFor(bass, 40, 60) - 2) < 1e-9 || "pitched: an octave up per 12 keys";
  });

  await check("sfz: sample headers (WAV fmt and smpl, FLAC, Ogg Vorbis)", () => {
    const w = sampleInfo(wav(440, { sr: 22050, secs: 0.1, root: 69, loop: [10, 2000] }));
    if (!eq(w, { rate: 22050, loop: [10, 2000], root: 69 })) return "wav " + JSON.stringify(w);
    const flac = new Uint8Array(42); flac.set(enc("fLaC"));
    const r = 96000; flac[18] = r >> 12; flac[19] = (r >> 4) & 0xff; flac[20] = (r & 0xf) << 4;
    if (sampleInfo(flac).rate !== 96000) return "flac";
    const ogg = new Uint8Array(64); ogg.set(enc("OggS")); ogg[26] = 1; ogg[27] = 30; ogg.set(enc("\x01vorbis"), 28);
    new DataView(ogg.buffer).setUint32(28 + 12, 32000, true);
    return sampleInfo(ogg).rate === 32000 || "ogg";
  });

  await check("sfz: files from a folder: paths resolved case-blind, shared samples once, missing counted", () => {
    const files = [
      { path: "Kit/kit.sfz", bytes: enc("<region> sample=samples\\Kick.WAV key=36\n<region> sample=../Kit/samples/kick.wav key=35\n<region> sample=gone.wav key=40\n#include \"more.sfzh\"") },
      { path: "Kit/more.sfzh", bytes: enc("<region> sample=samples/snare.wav key=38") },
      { path: "Kit/second.sfz", bytes: enc("<region> sample=samples/snare.wav lokey=0 hikey=127") },
      { path: "Kit/samples/kick.wav", bytes: wav(60, { secs: 0.05 }) },
      { path: "Kit/samples/snare.wav", bytes: wav(200, { secs: 0.05 }) },
      { path: "Kit/samples/unused.wav", bytes: wav(300, { secs: 0.05 }) },
    ];
    if (normPath("a\\B/../c/./D.wav") !== "a/c/d.wav") return "normPath";
    const { instruments, samples } = collectSfz(files);
    if (!eq(instruments.map((i) => i.name), ["kit", "second"])) return "names";
    if (samples.length !== 2) return `samples ${samples.map((s) => s.path)}`;
    const [kit, second] = instruments;
    if (!eq(kit.regions.map((r) => r.sample), [0, 0, 1]) || second.regions[0].sample !== 1) return "sample numbers";
    if (!eq(kit.report.missing, ["gone.wav"]) || kit.report.drums !== 3) return JSON.stringify(kit.report);
    return /1 sample file not found \(gone\.wav\)/.test(sfzNote(kit.report)) || sfzNote(kit.report);
  });

  await check("sfz: samples given as read() are read only if used, one at a time", async () => {
    const reads = [];
    const lazy = (path, f) => ({ path, read: async () => { reads.push(path); return wav(f, { secs: 0.05 }); } });
    const set = collectSfz([{ path: "p.sfz", bytes: enc("<region> sample=a.wav key=60") }, lazy("a.wav", 440), lazy("b.wav", 880)]);
    if (reads.length) return "read before storing";
    const { pack } = await addSfz(set, "Lazy", { cacheName: "coda-sfz-test" });
    await removeSfz(pack, { cacheName: "coda-sfz-test" });
    return eq(reads, ["a.wav"]) || reads.join();
  });

  await check("sfz: stored in the Cache API, listed, read back, deleted", async () => {
    const opts = { cacheName: "coda-sfz-test" };
    const set = collectSfz([{ path: "a.sfz", bytes: enc("<region> sample=a.wav") }, { path: "a.wav", bytes: wav(440, { secs: 0.05, root: 69 }) }]);
    const { pack, instruments } = await addSfz(set, "Test pack", opts);
    try {
      const list = await listSfz(opts);
      if (!list.some((u) => u.id === instruments[0].id && u.packName === "Test pack" && u.regions === 1)) return JSON.stringify(list);
      const d = await getSfz(instruments[0].id, opts);
      if (d.samples[0].rate !== 44100 || d.samples[0].root !== 69) return JSON.stringify(d.samples);
      const b = await getSfzSample(instruments[0].id, 0, opts);
      if (b.byteLength !== set.samples[0].bytes.length) return "bytes";
      let threw = false;
      try { await addSfz(collectSfz([{ path: "x.sfz", bytes: enc("<region> sample=missing.wav") }]), "x", opts); } catch { threw = true; }
      if (!threw) return "kept an instrument with no samples";
    } finally { await removeSfz(pack, opts); }
    return (await listSfz(opts)).length === 0 || "not deleted";
  });

  // a pitched instrument (A4 sine, looped, key centre from the file), and a drum kit on the GM map
  const inst = await addSfz(collectSfz([
    { path: "Lead/lead.sfz", bytes: enc("<region> sample=a4.wav lokey=48 hikey=84 pitch_keycenter=sample ampeg_release=0.05\n<region> sample=a4.wav lokey=48 hikey=84 lovel=100 volume=-12 pitch_keycenter=sample") },
    { path: "Lead/a4.wav", bytes: wav(440, { secs: 0.5, root: 69, loop: [0, 22049] }) },
    { path: "Lead/kit.sfz", bytes: enc("<group> pitch_keytrack=0\n<region> sample=snare.wav key=38 loop_mode=one_shot") },
    { path: "Lead/snare.wav", bytes: wav(250, { secs: 0.4 }) },
  ]), "Lead");
  const id = (name) => inst.instruments.find((i) => i.name === name).id, lead = id("lead"), kit = id("kit");
  try {
    await check("sfz: plays, repitched from the sample's own root, looped past its length", async () => {
      const sc = scoreOf([{ name: "Lead", sound: lead, notes: [[0, 81], [1, 57]] }]);
      const { buffer, status } = await renderAudio(sc, () => {}, 44100, 50);
      const ch = buffer.getChannelData(0), sr = buffer.sampleRate;
      if (status) return "status: " + status;
      const f1 = freqOf(ch, sr, 0.3, 1.8), f2 = freqOf(ch, sr, 2.3, 3.8); // the sample is 0.5 s: the loop holds the note
      return (near(f1, 880) && near(f2, 220) && rms(ch, sr, 1.5, 1.8) > 0.05) || `f ${f1.toFixed(1)} ${f2.toFixed(1)} rms ${rms(ch, sr, 1.5, 1.8)}`;
    });

    await check("sfz: notes it has no region for play the part's instrument, with a status line", async () => {
      const sc = scoreOf([{ name: "Lead", sound: lead, notes: [[0, 30]] }], 1);
      const { status } = await renderAudio(sc, () => {}, 44100, 50);
      return /1 note outside your sound's range/.test(status) || status;
    });

    await check("stems: a zip of same-length WAVs from bar 1, one per part that's on, each part alone", async () => {
      const sc = scoreOf([
        { name: "Lead", sound: lead, notes: [[0, 69]] },
        { name: "Lead", sound: lead, notes: [[1, 81]] }, // same name: numbered
        { name: "Drums", clef: "percussion", sound: kit, notes: [[1, 38]] },
        { name: "Muted", off: true, notes: [[0, 60]] },
      ]);
      const { zip, names, status } = await stemsZip(sc, () => {}, { waitMs: 50 });
      if (status) return "status: " + status;
      if (!eq(names, ["Lead.wav", "Lead (2).wav", "Drums.wav"])) return names.join();
      const files = fflate.unzipSync(zip);
      if (!eq(Object.keys(files), names)) return Object.keys(files).join();
      const bufs = [];
      for (const n of names) bufs.push(await new OfflineAudioContext(2, 1, 44100).decodeAudioData(files[n].slice().buffer));
      const len = bufs[0].length;
      if (bufs.some((b) => b.length !== len) || Math.abs(len / 44100 - (4 + 2.5)) > 0.01) return "lengths " + bufs.map((b) => b.length);
      const [a, b, d] = bufs.map((x) => x.getChannelData(0));
      // part 1 sounds in bar 1 only, from the very start; part 2 in bar 2 only; drums in bar 2, as recorded
      if (rms(a, 44100, 0, 0.01) < 0.02 || rms(a, 44100, 2.5, 4) > 0.001) return "stem 1 " + rms(a, 44100, 0, 0.01);
      if (rms(b, 44100, 0, 1.9) > 0.001 || !near(freqOf(b, 44100, 2.2, 3.5), 880)) return "stem 2";
      if (rms(d, 44100, 0, 1.9) > 0.001 || !near(freqOf(d, 44100, 2.05, 2.3), 250)) return "drums " + freqOf(d, 44100, 2.05, 2.3);
      return !near(freqOf(a, 44100, 0.2, 1.5), 440) ? "stem 1 pitch" : true;
    });
  } finally { await removeSfz(inst.pack); }

  await check("stems: file names made safe and unique", () =>
    eq(stemNames(["Violin I", "a/b:c", "violin i", "", "Violin I"]), ["Violin I.wav", "a_b_c.wav", "violin i (2).wav", "Part.wav", "Violin I (3).wav"]) || stemNames(["Violin I", "a/b:c", "violin i", "", "Violin I"]).join());
}
