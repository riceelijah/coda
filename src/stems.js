// Export stems (DESIGN §45): one WAV per part, all the same length, in a zip.
import { renderStems, wavBytes } from "./play.js";
import { tracks } from "./model.js";

// A file name for each part: "<part>.wav", unsafe characters replaced, repeats numbered.
export function stemNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const base = String(n).replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").trim().slice(0, 100) || "Part";
    const k = seen.get(base.toLowerCase()) || 0;
    seen.set(base.toLowerCase(), k + 1);
    return `${k ? `${base} (${k + 1})` : base}.wav`;
  });
}

// The zip's bytes and a status line, for the tracks of `score` that are on.
export async function stemsZip(score, onStatus = () => {}, opts = {}) {
  const parts = tracks(score).filter((t) => t.on);
  if (!parts.length) throw new Error("every track is off: turn one on in Tracks");
  const { stems, status } = await renderStems(score, parts, onStatus, opts.rate, opts.waitMs, opts.loop ?? true);
  const names = stemNames(stems.map((s) => s.name)), files = {};
  stems.forEach((s, k) => { files[names[k]] = [wavBytes(s.buffer), { level: 0 }]; }); // WAV barely compresses
  onStatus("Zipping…");
  return { zip: fflate.zipSync(files), names, status };
}
