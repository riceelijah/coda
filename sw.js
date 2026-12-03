// Offline shell for the home screen app (DESIGN §43).
// Network first, so an online launch always gets the latest files; the cache is only a fallback.
// Instrument sounds are cached by play.js itself and are not touched here.
const CACHE = "coda-shell-v1";
const SHELL = [
  "./", "index.html", "favicon.svg", "manifest.webmanifest", "icons/apple-touch-icon.png",
  "vendor/vexflow.js", "vendor/fflate.js",
  "src/app.js", "src/model.js", "src/render.js", "src/play.js", "src/usersounds.js", "src/gm.js",
  "src/demo.js", "src/store.js", "src/drums.js", "src/drumsynth.js", "src/mp3.js", "src/transcribe.js", "src/listen.js", "src/sfz.js", "src/sf2.js", "src/stems.js",
  "src/io/open.js", "src/io/util.js", "src/io/musicxml.js", "src/io/mscz.js", "src/io/midi.js", "src/io/musx.js",
];

self.addEventListener("install", (e) => {
  // one missing file shouldn't stop the rest from caching
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("coda-shell-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  }).catch(async () => (await caches.match(req, { ignoreSearch: true }))
    || (req.mode === "navigate" && await caches.match("index.html"))
    || Response.error()));
});
