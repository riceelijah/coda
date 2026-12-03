// Audio transcription checks (DESIGN §44), on synthesized tones.
import { transcribe, segment, pitchTrack, prepare, estimateTempo, estimateKey } from "./transcribe.js";
import { brief } from "./io/tests.js";

// notes: [[midi|null, beats]]; a tone with a few harmonics, a 10 ms fade and a short gap after each
function synth(notes, { bpm = 120, sr = 44100, cents = 0, lead = 0.3, gap = 0.03, noise = 0, decay = 0 } = {}) {
  const total = lead + notes.reduce((a, [, b]) => a + (b * 60) / bpm, 0) + 0.3;
  const x = new Float32Array(Math.ceil(total * sr));
  let t = lead;
  for (const [m, beats] of notes) {
    const len = (beats * 60) / bpm;
    if (m != null) {
      const f = 440 * 2 ** ((m - 69 + cents / 100) / 12), i0 = Math.round(t * sr), n = Math.round((len - gap) * sr);
      for (let i = 0; i < n; i++) {
        const env = Math.min(1, i / (0.01 * sr), (n - i) / (0.01 * sr)) * Math.exp((-decay * i) / n), p = (2 * Math.PI * f * i) / sr;
        x[i0 + i] += 0.3 * env * (Math.sin(p) + 0.5 * Math.sin(2 * p) + 0.25 * Math.sin(3 * p));
      }
    }
    t += len;
  }
  if (noise) for (let i = 0; i < x.length; i++) x[i] += (Math.random() * 2 - 1) * noise;
  return { channels: [x], sampleRate: sr, lead };
}

export async function run({ check }) {
  await check("transcribe: a melody at a set tempo, slightly out of tune, with hiss", async () => {
    const a = synth([[60, 1], [62, 1], [64, 1], [65, 1], [67, 2], [67, 1], [null, 1], [72, 4]], { cents: 30, noise: 0.003 });
    const { score, report } = await transcribe(a.channels, a.sampleRate, { bpm: 120, origin: a.lead, grid: 120 });
    const b = brief(score.staves[0]);
    if (b !== "C4:q D4:q E4:q F4:q | G4:h G4:q r:q | C5:w") return b;
    return (score.tempo === 120 && report.format === "Audio" && score.staves[0].clef === "treble") || JSON.stringify(report);
  });

  await check("transcribe: tempo and key detected, low notes get a bass clef", async () => {
    // G major in the bass at 90 BPM, eighths and quarters
    const mel = [[43, 1], [45, 0.5], [47, 0.5], [48, 1], [50, 1], [52, 0.5], [54, 0.5], [55, 1], [50, 1], [47, 1], [43, 2], [54, 1], [55, 3]];
    const a = synth(mel, { bpm: 90, sr: 48000 });
    const { score } = await transcribe(a.channels, a.sampleRate, { grid: 120 });
    const b = brief(score.staves[0]);
    if (score.tempo !== 90) return `tempo ${score.tempo}: ${b}`;
    if (score.measures[0].key !== 1 || score.staves[0].clef !== "bass") return `key ${score.measures[0].key} clef ${score.staves[0].clef}`;
    return b === "G2:q A2:8 B2:8 C3:q D3:q | E3:8 F#3:8 G3:q D3:q B2:q | G2:h F#3:q G3:q~ | G3:h" || b;
  });

  await check("transcribe: a repeated note struck again with no silence is two notes", async () => {
    const a = synth([[69, 1], [69, 1], [69, 2]], { gap: 0.004, decay: 3 });
    const { x, sr } = prepare(a.channels, a.sampleRate);
    const n = segment(await pitchTrack(x, sr));
    return (n.length === 3 && n.every((v) => v.midi === 69)) || JSON.stringify(n);
  });

  await check("transcribe: silence gives a message, not an empty score", async () => {
    try { await transcribe([new Float32Array(44100)], 44100, {}); return "no error"; }
    catch (e) { return /No notes/.test(e.message) || e.message; }
  });

  await check("transcribe: key estimate (F major, D minor) and tempo needs notes", () => {
    const seq = (ms) => ms.map((m, i) => ({ start: i * 0.5, end: i * 0.5 + 0.45, midi: m }));
    const f = estimateKey(seq([65, 67, 69, 70, 72, 74, 76, 77, 72, 65])), d = estimateKey(seq([62, 64, 65, 67, 69, 70, 73, 74, 69, 62]));
    return (f === -1 && d === -1 && estimateTempo(seq([60, 62])) === null) || `${f} ${d}`;
  });
}
