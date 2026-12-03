// Your own instrument sounds (DESIGN §18): one audio file, the note it was recorded at, and the
// range of notes it plays. Kept in the browser's Cache API, one entry per sound, with the details
// in headers, so nothing else has to stay in step with it.
import { sampleInfo } from "./sfz.js";

const CACHE = "coda-user-sounds-v1";
export const MAX_BYTES = 100 * 1024 * 1024;
const url = (id) => new URL("coda-user-sound/" + id, location.href).href;
const int = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isInteger(n) ? Math.max(lo, Math.min(hi, n)) : d; };

function meta(id, res) {
  const h = res.headers;
  let name = "Sound";
  try { name = decodeURIComponent(h.get("x-name") || "") || name; } catch { /* bad header */ }
  const root = int(h.get("x-root"), 0, 127, 60);
  return { id, name: name.slice(0, 80), root, low: int(h.get("x-low"), 0, 127, 0), high: int(h.get("x-high"), 0, 127, 127) };
}

// Throws when the browser can't decode it, so nothing unplayable is stored.
export async function checkAudio(bytes) {
  const c = new OfflineAudioContext(1, 1, 44100);
  await c.decodeAudioData(bytes.slice(0));
}

export async function addSound(bytes, type, { name, root, low, high }, { cacheName = CACHE, id = crypto.randomUUID() } = {}) {
  const c = await caches.open(cacheName);
  await c.put(url(id), new Response(bytes, { headers: {
    "content-type": type || "application/octet-stream", "x-name": encodeURIComponent(String(name).slice(0, 80)),
    "x-root": String(root), "x-low": String(Math.min(low, high)), "x-high": String(Math.max(low, high)),
  } }));
  return id;
}

export async function listSounds({ cacheName = CACHE } = {}) {
  try {
    const c = await caches.open(cacheName);
    const out = [];
    for (const req of await c.keys()) {
      const res = await c.match(req);
      if (res) out.push(meta(decodeURIComponent(req.url.split("/").pop()), res));
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; } // no Cache API (private mode, plain http)
}

// {id, name, root, low, high, bytes}, or null when it isn't there.
export async function getSound(id, { cacheName = CACHE } = {}) {
  try {
    const res = await (await caches.open(cacheName)).match(url(id));
    return res ? { ...meta(id, res), bytes: await res.arrayBuffer() } : null;
  } catch { return null; }
}

export async function removeSound(id, { cacheName = CACHE } = {}) {
  try { await (await caches.open(cacheName)).delete(url(id)); } catch { /* blocked */ }
}

// ---------- SFZ instruments (DESIGN §45) ----------
// One import (a folder or zip) is a pack: its .sfz files, parsed, in one JSON entry, and each
// sample it uses once, as stored. A part's sound id is "sfz:<pack>:<n>", the pack's nth instrument.
const SFZ_CACHE = "coda-sfz-v1";
// a folder is read one sample at a time; a zip is held in memory whole, so it gets less
export const SFZ_MAX_BYTES = 4 * 1024 ** 3, SFZ_MAX_ZIP = 2 * 1024 ** 3;
const sfzUrl = (pack, what) => new URL(`coda-sfz/${pack}/${what}`, location.href).href;
export const isSfz = (id) => typeof id === "string" && id.startsWith("sfz:");
const splitId = (id) => { const [, pack, n] = id.split(":"); return { pack, n: +n }; };

// set: collectSfz's result; name: the pack's (the folder or zip). Returns {pack, instruments: [{id, name, report}]}.
// Throws when there's no .sfz file, or no region has its sample, or storage fails (nothing is kept).
export async function addSfz(set, name, { cacheName = SFZ_CACHE, pack = crypto.randomUUID(), info = sampleInfo, onProgress = () => {} } = {}) {
  const { instruments, samples } = set;
  if (!instruments.length) throw new Error("No .sfz file in it");
  if (!instruments.some((i) => i.regions.length)) throw new Error("None of its samples were found");
  const c = await caches.open(cacheName);
  try {
    const meta = [];
    for (const [k, s] of samples.entries()) { // one sample in memory at a time
      const bytes = s.bytes ?? await s.read();
      meta.push({ path: s.path, ...info(bytes, k) });
      await c.put(sfzUrl(pack, "s" + k), new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
      onProgress(k + 1, samples.length);
    }
    const index = { name: String(name).slice(0, 80), kind: set.kind || "sfz", samples: meta,
      instruments: instruments.map((i) => ({ name: i.name.slice(0, 80), regions: i.regions, report: i.report, bank: i.bank, program: i.program, cc: i.cc })) };
    await c.put(sfzUrl(pack, "index.json"), new Response(JSON.stringify(index), { headers: { "content-type": "application/json" } }));
  } catch (e) { await removeSfz(pack, { cacheName }); throw e; }
  return { pack, instruments: instruments.map((i, n) => ({ id: `sfz:${pack}:${n}`, name: i.name, report: i.report })) };
}

async function sfzIndex(c, pack) {
  const res = await c.match(sfzUrl(pack, "index.json"));
  return res ? res.json() : null;
}

// Every SFZ instrument in this browser: [{id, pack, name, packName, regions, drums}], by name.
export async function listSfz({ cacheName = SFZ_CACHE } = {}) {
  try {
    const c = await caches.open(cacheName), out = [];
    for (const req of await c.keys()) {
      if (!req.url.endsWith("/index.json")) continue;
      const pack = req.url.split("/").slice(-2)[0], idx = await sfzIndex(c, pack);
      idx?.instruments.forEach((i, n) => out.push({ id: `sfz:${pack}:${n}`, pack, n, name: i.name, packName: idx.name, kind: idx.kind || "sfz", regions: i.regions.length, drums: i.report?.drums || 0 }));
    }
    // by library, then in the library's own order (an SF2's bank and program)
    return out.sort((a, b) => a.packName.localeCompare(b.packName) || a.pack.localeCompare(b.pack) || a.n - b.n);
  } catch { return []; }
}

// One instrument: {id, name, regions, samples: [{path, rate, loop, root}]}, without the audio; null when gone.
// (An SF2 pack's index holds every preset; play.js keeps what it reads.)
export async function getSfz(id, { cacheName = SFZ_CACHE } = {}) {
  try {
    const { pack, n } = splitId(id), idx = await sfzIndex(await caches.open(cacheName), pack), inst = idx?.instruments[n];
    return inst ? { id, name: inst.name, regions: inst.regions, samples: idx.samples } : null;
  } catch { return null; }
}

// The bytes of sample k of an instrument's pack, or null.
export async function getSfzSample(id, k, { cacheName = SFZ_CACHE } = {}) {
  try {
    const res = await (await caches.open(cacheName)).match(sfzUrl(splitId(id).pack, "s" + k));
    return res ? await res.arrayBuffer() : null;
  } catch { return null; }
}

// Delete a whole pack (every instrument imported with it).
export async function removeSfz(pack, { cacheName = SFZ_CACHE } = {}) {
  try {
    const c = await caches.open(cacheName), pre = sfzUrl(pack, "");
    for (const req of await c.keys()) if (req.url.startsWith(pre)) await c.delete(req);
  } catch { /* blocked */ }
}
