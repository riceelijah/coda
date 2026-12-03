// Coda — UI wiring. See docs/DESIGN.md §4 and §6.
import * as M from "./model.js";
import { render, SHEET_W, LYRIC_LINE } from "./render.js";
import { play, stop, isPlaying, audition, prefetch, noteName, forgetUserSound, forgetSfz, renderAudio, wavBytes, recordType, recordCompressed } from "./play.js";
import { collectSfz, sfzNote, SFZ_SAMPLE } from "./sfz.js";
import { parseSf2, sf2Set } from "./sf2.js";
import * as usnd from "./usersounds.js";
import { GM, FAMILIES } from "./gm.js";
import { demoScore } from "./demo.js";
import * as store from "./store.js";
import { DRUMS } from "./drums.js";
import { startRecording, decodeFile } from "./listen.js";

const $ = (id) => document.getElementById(id);
const PREFIX = "coda."; // library keys: coda.doc.<id>, coda.current (DESIGN §12)
const DUR_NAMES = { w: "Whole note", h: "Half note", q: "Quarter note", 8: "Eighth note", 16: "16th note", 32: "32nd note", 64: "64th note" };
const KEY_LABELS = {
  "-7": "C♭ major / A♭ minor (7♭)", "-6": "G♭ major / E♭ minor (6♭)", "-5": "D♭ major / B♭ minor (5♭)",
  "-4": "A♭ major / F minor (4♭)", "-3": "E♭ major / C minor (3♭)", "-2": "B♭ major / G minor (2♭)",
  "-1": "F major / D minor (1♭)", 0: "C major / A minor", 1: "G major / E minor (1♯)",
  2: "D major / B minor (2♯)", 3: "A major / F♯ minor (3♯)", 4: "E major / C♯ minor (4♯)",
  5: "B major / G♯ minor (5♯)", 6: "F♯ major / D♯ minor (6♯)", 7: "C♯ major / A♯ minor (7♯)",
};

const state = {
  score: null,
  docId: null, // library entry of the open score; written on the first edit
  caret: { staff: 0, bar: 0 },
  sel: null,
  selEnd: null, // other end of a range on the same staff, {bar, idx} (DESIGN §11.7)
  clip: null,
  armed: { dur: "q", dots: 0, rest: false, alter: null, chord: false, grace: false, tup: null },
  lastTup: [3, 2], // ratio 9 / ; re-arms (DESIGN §14.4)
  tool: "entry", // or "select" (DESIGN §14.2)
  layer: 0, // active layer 0–3 (NotePad's layers 1–4, DESIGN §15)
  undo: [], redo: [],
  hit: null,
};

// ---------- persistence ----------

function getCurrent() {
  try { return sessionStorage.getItem(PREFIX + "current") || localStorage.getItem(PREFIX + "current"); } catch { return null; }
}

function setCurrent(id) {
  try { sessionStorage.setItem(PREFIX + "current", id); localStorage.setItem(PREFIX + "current", id); } catch { /* blocked */ }
}

// Pick the score to show: ?demo, else this tab's score, else the newest saved one, else a blank one.
function loadInitial() {
  let ls = null;
  try { ls = localStorage; } catch { /* blocked */ }
  if (ls) store.migrate(ls, PREFIX, "coda.score");
  state.docId = store.newId();
  if (new URLSearchParams(location.search).has("demo")) return demoScore();
  if (ls) {
    for (const id of [getCurrent(), ...store.list(ls, PREFIX).filter((e) => e.ok).map((e) => e.id)]) {
      const sc = id && store.load(ls, PREFIX, id);
      if (sc) { state.docId = id; setCurrent(id); return sc; }
    }
  }
  return M.newScore({ bars: 16 });
}

let saveFailed = false;
function autosave() {
  let ok = false;
  try { ok = store.save(localStorage, PREFIX, state.docId, state.score); } catch { /* blocked */ }
  if (ok) {
    setCurrent(state.docId);
    if (saveFailed) { saveFailed = false; message("Saved in this browser again"); }
  } else {
    saveFailed = true;
    message("Couldn't save in this browser (storage full or blocked). Use Save to keep a file.", true, true);
  }
}

// ---------- editing core ----------

// Every score change goes through here: snapshot, run, roll back on failure, re-render, save.
function edit(fn, { keepRedo = false } = {}) {
  const snap = JSON.stringify(state.score);
  let reason;
  try { reason = M.withLayer(state.score, state.layer, () => fn(state.score)); if (!reason) { M.clearBrokenTies(state.score); M.clearBrokenSpans(state.score); } } catch (e) { console.error(e); reason = "Something went wrong"; }
  if (reason) {
    state.score = JSON.parse(snap);
    message(reason, true);
    return false;
  }
  state.undo.push(snap);
  if (state.undo.length > 200) state.undo.shift();
  if (!keepRedo) state.redo = [];
  refresh();
  autosave();
  return true;
}

// Show a different score. A new id unless `id` is given; written now when `save` is true
// (a blank New score is written on its first edit, so abandoned ones don't pile up).
function replaceScore(sc, { id = null, save = true } = {}) {
  stop();
  state.score = sc;
  state.docId = id || store.newId();
  state.undo = []; state.redo = [];
  state.sel = null;
  state.caret = { staff: 0, bar: 0 };
  refresh();
  if (save) autosave(); else setCurrent(state.docId);
}

function undo() {
  if (!state.undo.length) return;
  state.redo.push(JSON.stringify(state.score));
  state.score = JSON.parse(state.undo.pop());
  fixRefs(); refresh(); autosave();
}

function redo() {
  if (!state.redo.length) return;
  state.undo.push(JSON.stringify(state.score));
  state.score = JSON.parse(state.redo.pop());
  fixRefs(); refresh(); autosave();
}

// Keep caret/selection pointing at things that exist.
function fixRefs() {
  const sc = state.score;
  state.caret.staff = Math.min(state.caret.staff, sc.staves.length - 1);
  state.caret.bar = Math.min(state.caret.bar, sc.measures.length - 1);
  const s = state.sel;
  if (s && !(sc.staves[s.staff] && lb(s.staff)[s.bar]?.[s.idx])) state.sel = null;
  const e = state.selEnd;
  if (e && !(state.sel && lb(state.sel.staff)[e.bar]?.[e.idx])) state.selEnd = null;
}

let printing = false; // print without the greyed-out layers
addEventListener("beforeprint", () => { printing = true; refresh(); });
addEventListener("afterprint", () => { printing = false; refresh(); });

// NotePad-style layers 1–4 (DESIGN §15). Switching clears the selection; nothing is created
// until a note is entered.
function setLayer(v) {
  state.layer = v;
  state.sel = null; state.selEnd = null;
  document.querySelectorAll("#layers button").forEach((b, i) => b.setAttribute("aria-checked", String(i === v)));
  refresh();
  message(`Layer ${v + 1}${v ? ": notes you enter go in this layer (stems down in layers 2 and 4)" : ""}`);
}

// Bars of the active layer for staff s (empty bars when that layer doesn't exist yet). Read-only:
// edits go through edit(), which swaps the active layer in (M.withLayer).
function lb(s) {
  const st = state.score.staves[s];
  return M.layerBars(st, state.layer) || st.bars.map(() => []);
}

function selEvent() {
  const s = state.sel;
  return s ? lb(s.staff)[s.bar]?.[s.idx] || null : null;
}

// ---------- rendering + chrome ----------

function refresh() {
  fixRefs();
  const sc = state.score;
  showSwing();
  $("title").textContent = sc.title || "Untitled";
  $("composer").textContent = sc.composer || "";
  $("tempo").value = sc.tempo;
  document.title = (sc.title || "Untitled") + " — Coda";
  const layered = state.layer > 0 || sc.staves.some((st) => st.layers);
  state.hit = render(state.concert ? M.concertView(sc) : sc, $("systems"), state.sel && { ...state.sel, end: state.selEnd }, { layer: state.layer, dim: layered && !printing, mmr: !!playOpts.mmr });
  if (state.hit.errors.length) message(state.hit.errors.join("; "), true);
  $("b-undo").disabled = !state.undo.length;
  $("b-redo").disabled = !state.redo.length;
  $("b-delbar").disabled = sc.measures.length <= 1;
  drawCaret();
  updatePalette();
  updateStatus();
}

function cellRect(cells) {
  // client-space rectangle (relative to #sheet) covering the given hit-map cells
  if (!cells.length) return null;
  const svg = cells[0].svg;
  const r = svg.getBoundingClientRect(), sheet = $("sheet").getBoundingClientRect();
  const k = r.width / SHEET_W, top = svg.viewBox.baseVal.y; // the drawing may start above 0
  const x0 = Math.min(...cells.map((c) => c.x0)), x1 = Math.max(...cells.map((c) => c.x1));
  const y0 = Math.min(...cells.map((c) => c.yTop)) - 14, y1 = Math.max(...cells.map((c) => c.yBottom)) + 14;
  return { left: r.left - sheet.left + x0 * k, top: r.top - sheet.top + (y0 - top) * k, width: (x1 - x0) * k, height: (y1 - y0) * k };
}

function place(el, rect) {
  if (!rect) { el.style.display = "none"; return; }
  Object.assign(el.style, { display: "block", left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px" });
}

// Does a hit cell draw this bar? A multi-bar rest's cell draws a run of bars (DESIGN §41).
const holds = (c, bar) => c.bar <= bar && bar <= (c.last ?? c.bar);

function drawCaret() {
  if (!state.hit) return;
  const c = state.hit.cells.filter((c) => c.staff === state.caret.staff && holds(c, state.caret.bar));
  place($("caret-hl"), cellRect(c));
}

function updateStatus() {
  const sc = state.score, { staff, bar } = state.caret;
  const a = state.armed;
  const parts = [`Bar ${M.barNumber(state.score, bar)}`, `Staff ${staff + 1}${sc.staves[staff].name ? " (" + sc.staves[staff].name + ")" : ""}`];
  if (state.layer || sc.staves.some((st) => st.layers)) parts.push(`Layer ${state.layer + 1}`);
  const ev = selEvent();
  const n = range().length;
  if (n > 1) parts.push(`${n} notes selected`);
  else if (ev) parts.push("Selected: " + (ev.pitches.length ? ev.pitches.map((p) => M.pitchName(shown(state.sel.staff, p))).join(" ") : "rest") + " " + DUR_NAMES[ev.dur].toLowerCase());
  else parts.push(["", "Dotted ", "Double-dotted "][a.dots] + (a.dots ? DUR_NAMES[a.dur].toLowerCase() : DUR_NAMES[a.dur]) + (a.rest ? " rest" : "") + (a.tup ? ` · ${a.tup[0]}:${a.tup[1]} tuplet` : "") + (a.chord ? " · chord mode" : ""));
  if (a.grace) parts.push("grace notes (Esc to stop)");
  $("status-pos").textContent = parts.join(" · ");
  updateTracksButton();
}

let msgTimer = 0;
function message(text, warn = false, sticky = false) {
  const el = $("status-msg");
  el.textContent = text;
  el.classList.toggle("warn", warn);
  $("status-hint").hidden = !!text;
  clearTimeout(msgTimer);
  if (!sticky) msgTimer = setTimeout(() => { el.textContent = ""; $("status-hint").hidden = false; }, 3500);
}

// ---------- palette ----------

const NOTE_HEAD = (filled) => `<ellipse cx="10" cy="18" rx="4.6" ry="3.3" transform="rotate(-20 10 18)" ${filled ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="1.6"'}/>`;
const STEM = '<line x1="14.2" y1="17" x2="14.2" y2="3" stroke="currentColor" stroke-width="1.4"/>';
const FLAG = (y) => `<path d="M14.2 ${y} c0 3 5 4 4.5 9 c1-4-2-5-4.5-6" fill="currentColor"/>`;
const ICONS = {
  w: '<ellipse cx="12" cy="13" rx="5.5" ry="3.8" fill="none" stroke="currentColor" stroke-width="2"/>',
  h: NOTE_HEAD(false) + STEM,
  q: NOTE_HEAD(true) + STEM,
  8: NOTE_HEAD(true) + STEM + FLAG(3),
  16: NOTE_HEAD(true) + STEM + FLAG(3) + FLAG(7),
  32: NOTE_HEAD(true) + STEM + FLAG(3) + FLAG(6.5) + FLAG(10),
  64: NOTE_HEAD(true) + STEM + FLAG(2) + FLAG(4.8) + FLAG(7.6) + FLAG(10.4),
  rest: '<path d="M10 3 l5 6 l-4 5 l5 5 c-3-1-5 0-3 4 c-4-3-3-6 0-6 l-5-5 l4-4z" fill="currentColor"/>',
  dot: '<circle cx="12" cy="12" r="3" fill="currentColor"/>',
  sharp: '<g stroke="currentColor"><line x1="9.5" y1="3" x2="9.5" y2="21" stroke-width="1.4"/><line x1="14.5" y1="2" x2="14.5" y2="20" stroke-width="1.4"/><line x1="6" y1="10" x2="18" y2="7" stroke-width="2.6"/><line x1="6" y1="16" x2="18" y2="13" stroke-width="2.6"/></g>',
  flat: '<path d="M9 2 v19 c4-2 8-5 8-8 c0-3-4-4-8-1" fill="none" stroke="currentColor" stroke-width="1.7"/>',
  natural: '<g stroke="currentColor" fill="none"><path d="M8.5 3 v14 l7-2.5" stroke-width="1.5"/><path d="M15.5 21 v-14 l-7 2.5" stroke-width="1.5"/></g>',
  tie: '<path d="M3 11 q9 9 18 0 q-9 6 -18 0z" fill="currentColor"/>',
  tup: '<path d="M3 9 v-4 h7 M14 5 h7 v4" fill="none" stroke="currentColor" stroke-width="1.4"/><text x="12" y="10" font-size="9" text-anchor="middle" fill="currentColor" font-family="serif" font-style="italic" font-weight="bold">3</text><g fill="currentColor"><ellipse cx="5" cy="19" rx="2.6" ry="1.9"/><ellipse cx="12" cy="19" rx="2.6" ry="1.9"/><ellipse cx="19" cy="19" rx="2.6" ry="1.9"/></g>',
  select: '<path d="M6 3 l12 10 l-5.5 1 l3.2 6.2 l-2.4 1.2 l-3.2 -6.2 l-4.1 3.6z" fill="currentColor"/>',
  entry: '<path d="M4 20 l1.2-4.6 l10.6-10.6 l3.4 3.4 l-10.6 10.6z M14.6 6 l3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  chord: '<g fill="currentColor"><ellipse cx="9" cy="19" rx="4.4" ry="3.1" transform="rotate(-20 9 19)"/><ellipse cx="9" cy="12" rx="4.4" ry="3.1" transform="rotate(-20 9 12)"/></g><line x1="13" y1="18" x2="13" y2="2" stroke="currentColor" stroke-width="1.4"/>',
  grace: '<ellipse cx="9" cy="18" rx="3.4" ry="2.4" transform="rotate(-20 9 18)" fill="currentColor"/><path d="M12 17.5 V5 q3 2 5 5" fill="none" stroke="currentColor" stroke-width="1.3"/><line x1="7" y1="14" x2="17" y2="7" stroke="currentColor" stroke-width="1.3"/>',
};
const svg = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>`;

function setTool(t) {
  state.tool = t;
  $("systems").classList.toggle("select-tool", t === "select");
  $("ghost").style.display = "none";
  endDrag();
  document.querySelectorAll(".pal[data-tool]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.tool === t)));
  $("status-hint").textContent = t === "select"
    ? "Selection tool: click a note, drag a box around notes, Shift+click to extend · right-click for actions · V for note entry"
    : "Click a staff to add a note · A–G to type · Shift+A–G or Shift+click for chords · ? for help";
}

function buildPalette() {
  const pal = $("palette");
  const tools = document.createElement("div");
  tools.setAttribute("role", "radiogroup");
  tools.setAttribute("aria-label", "Tool");
  tools.style.display = "contents";
  for (const [t, title] of [["select", "Selection tool (V)"], ["entry", "Note entry tool (V)"]]) {
    const b = document.createElement("button");
    b.className = "pal"; b.dataset.tool = t;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-label", title.replace(/ \(.*\)$/, ""));
    b.setAttribute("aria-checked", String(t === state.tool));
    b.title = title;
    b.innerHTML = svg(t);
    b.onclick = () => setTool(t);
    tools.appendChild(b);
  }
  pal.appendChild(tools);
  pal.appendChild(document.createElement("hr"));
  const durKeys = { w: 7, h: 6, q: 5, 8: 4, 16: 3, 32: 2, 64: 1 };
  const group = document.createElement("div");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "Duration");
  group.style.display = "contents";
  for (const d of M.DURS) {
    const b = document.createElement("button");
    b.className = "pal"; b.dataset.dur = d;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-label", DUR_NAMES[d]);
    b.title = `${DUR_NAMES[d]} (${durKeys[d]})`;
    b.innerHTML = svg(d); // static icon markup, no user data
    b.onclick = () => setDuration(d);
    group.appendChild(b);
  }
  pal.appendChild(group);
  pal.appendChild(document.createElement("hr"));
  const toggles = [
    ["rest", "Rest (R enters one)", () => { state.armed.rest = !state.armed.rest; updatePalette(); updateStatus(); }],
    ["dot", "Dot (.)", () => toggleDot()],
    ["tup", "Tuplet: triplets and other groups (9 or ; for the last one)", () => (state.armed.tup ? toggleTuplet() : openTuplet())],
    ["sharp", "Sharp (+)", () => accidental(1)],
    ["flat", "Flat (-)", () => accidental(-1)],
    ["natural", "Natural (N)", () => accidental(0)],
    ["tie", "Tie to next note (T)", () => tie()],
    ["chord", "Chord mode: clicks add notes to the selected note (or Shift+A–G)", () => { state.armed.chord = !state.armed.chord; state.armed.grace = false; updatePalette(); updateStatus(); }],
    ["grace", "Grace notes: clicks or A–G add one before the selected note; Delete removes them", () => graceMode(!state.armed.grace)],
  ];
  toggles.forEach(([k, title, fn], i) => {
    if (i === 3 || i === 6) pal.appendChild(document.createElement("hr"));
    const b = document.createElement("button");
    b.className = "pal"; b.dataset.tog = k;
    b.title = title;
    b.setAttribute("aria-label", title.replace(/ \(.*\)$/, ""));
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = svg(k);
    b.onclick = fn;
    pal.appendChild(b);
  });
  buildMarkPalettes(pal);
}

// Marking palettes (DESIGN §35): a palette button opens a small grid of tools beside it, as a
// sub-palette does. Each tool runs the same command as its menu item and stays open for the next
// selection; Escape, the button again or another palette closes it.
const SVG_ICON = {
  tremolo: '<line x1="12" y1="2" x2="12" y2="22" stroke="currentColor" stroke-width="1.4"/><g stroke="currentColor" stroke-width="2.2"><line x1="7" y1="10" x2="17" y2="7"/><line x1="7" y1="14" x2="17" y2="11"/><line x1="7" y1="18" x2="17" y2="15"/></g>',
  arpeggio: '<path d="M12 2 q4 2 0 4 q-4 2 0 4 q4 2 0 4 q-4 2 0 4 q4 2 0 4" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  slur: '<path d="M3 15 q9 -10 18 0 q-9 -7 -18 0z" fill="currentColor"/>',
  // beams (DESIGN §41): two eighths, apart or joined; small notes for cues
  beamBreak: '<g fill="currentColor"><ellipse cx="5" cy="19" rx="3" ry="2.2"/><ellipse cx="17" cy="19" rx="3" ry="2.2"/></g><g stroke="currentColor" stroke-width="1.3"><line x1="7.6" y1="19" x2="7.6" y2="5"/><line x1="19.6" y1="19" x2="19.6" y2="5"/></g><g stroke="currentColor" stroke-width="3"><line x1="7" y1="6" x2="10" y2="6"/><line x1="16" y1="6" x2="20" y2="6"/></g><line x1="13" y1="2" x2="13" y2="22" stroke="currentColor" stroke-dasharray="2 2"/>',
  beamJoin: '<g fill="currentColor"><ellipse cx="5" cy="19" rx="3" ry="2.2"/><ellipse cx="17" cy="19" rx="3" ry="2.2"/></g><g stroke="currentColor" stroke-width="1.3"><line x1="7.6" y1="19" x2="7.6" y2="5"/><line x1="19.6" y1="19" x2="19.6" y2="5"/></g><line x1="7" y1="6" x2="20.2" y2="6" stroke="currentColor" stroke-width="3"/>',
  beamAuto: '<g fill="currentColor"><ellipse cx="5" cy="19" rx="3" ry="2.2"/><ellipse cx="17" cy="19" rx="3" ry="2.2"/></g><g stroke="currentColor" stroke-width="1.3"><line x1="7.6" y1="19" x2="7.6" y2="5"/><line x1="19.6" y1="19" x2="19.6" y2="5"/></g><line x1="7" y1="6" x2="20.2" y2="6" stroke="currentColor" stroke-width="3" opacity=".45"/><text x="12" y="15" font-size="7" text-anchor="middle" fill="currentColor" font-family="system-ui">A</text>',
  cue: '<g fill="currentColor"><ellipse cx="7" cy="17" rx="2.6" ry="1.9"/><ellipse cx="16" cy="13" rx="2.6" ry="1.9"/></g><g stroke="currentColor" stroke-width="1"><line x1="9.2" y1="17" x2="9.2" y2="7"/><line x1="18.2" y1="13" x2="18.2" y2="5"/><line x1="9" y1="7" x2="18.4" y2="5" stroke-width="2.2"/></g>',
  cresc: '<path d="M21 6 L3 12 L21 18" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  dim: '<path d="M3 6 L21 12 L3 18" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  gliss: '<line x1="4" y1="19" x2="20" y2="5" stroke="currentColor" stroke-width="1.8"/>',
  lyrics: '<text x="12" y="17" font-size="13" text-anchor="middle" fill="currentColor" font-family="Georgia, serif">La</text><line x1="4" y1="20" x2="20" y2="20" stroke="currentColor"/>',
  text: '<text x="12" y="16" font-size="10" text-anchor="middle" fill="currentColor" font-family="Georgia, serif" font-style="italic">Abc</text>',
  rehearsal: '<rect x="5" y="4" width="14" height="16" fill="none" stroke="currentColor" stroke-width="1.5"/><text x="12" y="17" font-size="12" text-anchor="middle" fill="currentColor" font-family="Georgia, serif" font-weight="bold">A</text>',
  tempo: '<text x="12" y="16" font-size="10" text-anchor="middle" fill="currentColor" font-family="Georgia, serif">♩=</text>',
  chord: '<text x="12" y="16" font-size="12" text-anchor="middle" fill="currentColor" font-family="Georgia, serif">C7</text>',
  finger: '<text x="12" y="17" font-size="14" text-anchor="middle" fill="currentColor" font-family="Georgia, serif">1 3</text>',
  none: '<path d="M6 6 L18 18 M18 6 L6 18" stroke="currentColor" stroke-width="1.8"/>',
  ped: '<text x="12" y="15" font-size="10" text-anchor="middle" fill="currentColor" font-family="Georgia, serif" font-style="italic" font-weight="bold">Ped.</text><path d="M4 19 H20 V14" fill="none" stroke="currentColor"/>',
  ...Object.fromEntries(["8va", "8vb", "15ma", "15mb"].map((o) => [o, `<text x="${o.length > 3 ? 3 : 4}" y="${o.endsWith("b") ? 19 : 11}" font-size="${o.length > 3 ? 8 : 10}" fill="currentColor" font-family="Georgia, serif" font-style="italic">${o}</text>` +
    `<path d="M${o.endsWith("b") ? "4 8 H20 V4" : "4 16 H20 V20"}" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>`])),
};
const dynIcon = (d) => `<text x="12" y="16" font-size="${d.length > 2 ? 10 : 13}" text-anchor="middle" fill="currentColor" font-family="Georgia, serif" font-style="italic" font-weight="bold">${d}</text>`;
const MARK_GLYPH = { fermata: "fermataAbove", staccato: "articStaccatoAbove", accent: "articAccentAbove", tenuto: "articTenutoAbove", marcato: "articMarcatoAbove",
  breath: "breathMarkComma", caesura: "caesura", trill: "ornamentTrill", invMordent: "ornamentShortTrill", mordent: "ornamentMordent", turn: "ornamentTurn",
  scoop: "brassScoop", fall: "brassFallLipShort", doit: "brassDoitMedium" };
const PALETTES = [
  ["Articulations", "accent", ["fermata", "staccato", "accent", "tenuto", "marcato", "breath", "caesura"].map((m) => "n-" + m)],
  ["Ornaments", "trill", ["n-trill", "n-invMordent", "n-mordent", "n-turn", "n-tremolo", "n-arpeggio"]],
  ["Dynamics", "mf", [...M.DYNS.map((d) => "d-" + d), "d-none"]],
  ["Beams and cue notes", "beamBreak", ["n-beamBreak", "n-beamJoin", "n-beamAuto", "n-cue"]],
  ["Slurs and lines", "slur", ["n-slur", "n-cresc", "n-dim", "n-8va", "n-8vb", "n-15ma", "n-15mb", "n-ped"]],
  ["Brass effects", "fall", ["n-scoop", "n-fall", "n-doit", "n-gliss"]],
  ["Text, chords, fingering, lyrics and tempo", "text", ["n-text", "n-chord", "n-finger", "n-lyrics", "b-rehearsal", "b-tempo"]],
];
const ICON_OF = { "n-beamBreak": "beamBreak", "n-beamJoin": "beamJoin", "n-beamAuto": "beamAuto", "n-cue": "cue", "n-slur": "slur", "n-cresc": "cresc", "n-dim": "dim", "n-gliss": "gliss", "n-tremolo": "tremolo", "n-arpeggio": "arpeggio",
  "n-8va": "8va", "n-8vb": "8vb", "n-15ma": "15ma", "n-15mb": "15mb", "n-ped": "ped",
  "n-lyrics": "lyrics", "n-text": "text", "n-chord": "chord", "n-finger": "finger", "b-rehearsal": "rehearsal", "b-tempo": "tempo", "d-none": "none" };
// An icon from the score's own music font, cropped to the glyph.
function glyphIcon(code) {
  const box = document.createElement("div");
  box.style.cssText = "position:absolute;left:-999px;top:0";
  document.body.appendChild(box);
  const r = new Vex.Flow.Renderer(box, Vex.Flow.Renderer.Backends.SVG);
  r.resize(60, 60);
  Vex.Flow.Glyph.renderGlyph(r.getContext(), 20, 40, 34, code);
  const g = box.querySelector("svg"), b = g.getBBox(), pad = 2, side = Math.max(b.width, b.height) + pad * 2;
  const out = `<svg viewBox="${b.x + b.width / 2 - side / 2} ${b.y + b.height / 2 - side / 2} ${side} ${side}" aria-hidden="true" class="glyph">${g.innerHTML}</svg>`;
  box.remove();
  return out;
}
function iconFor(id) {
  if (id.startsWith("d-") && id !== "d-none") return svgOf(dynIcon(id.slice(2)));
  if (ICON_OF[id]) return svgOf(SVG_ICON[ICON_OF[id]]);
  return glyphIcon(MARK_GLYPH[id.slice(2)]);
}
const svgOf = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
function buildMarkPalettes(pal) {
  const fly = $("flyout");
  let open = null;
  const close = () => { fly.hidden = true; open?.setAttribute("aria-expanded", "false"); open = null; };
  PALETTES.forEach(([name, icon, ids], k) => {
    const b = document.createElement("button");
    b.className = "pal"; b.title = name; b.setAttribute("aria-label", name);
    b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.innerHTML = icon === "mf" ? svgOf(dynIcon("mf")) : SVG_ICON[icon] ? svgOf(SVG_ICON[icon]) : iconFor("n-" + icon);
    b.onclick = () => {
      if (open === b) { close(); return; }
      close();
      fly.replaceChildren(...ids.map((id) => {
        const t = document.createElement("button");
        t.className = "pal"; t.dataset.cmd = id; t.setAttribute("role", "menuitem");
        const label = $(id).childNodes[0].textContent.trim().replace(/…$/, ""), key = $(id).dataset.short;
        t.ariaLabel = label; t.title = key ? `${label} (${key})` : label;
        t.innerHTML = iconFor(id); // static icon markup, no user data
        t.onclick = () => { CMD[id].run(); enableItems(fly); };
        return t;
      }));
      fly.setAttribute("aria-label", name);
      const r = b.getBoundingClientRect(), row = pal.offsetWidth > pal.offsetHeight;
      fly.hidden = false;
      const w = fly.offsetWidth, h = fly.offsetHeight; // kept inside the window
      fly.style.left = Math.max(4, Math.min(innerWidth - w - 4, row ? r.left : r.right + 6)) + "px";
      fly.style.top = Math.max(4, Math.min(innerHeight - h - 4, row ? r.bottom + 6 : r.top)) + "px";
      enableItems(fly);
      b.setAttribute("aria-expanded", "true");
      open = b;
    };
    if (k === 0) pal.appendChild(document.createElement("hr"));
    pal.appendChild(b);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) close(); });
  addEventListener("resize", () => { if (open) close(); });
}

function updatePalette() {
  if (!$("flyout").hidden) enableItems($("flyout"));
  const a = state.armed, ev = selEvent();
  const dur = ev ? ev.dur : a.dur, dots = ev ? ev.dots : a.dots;
  document.querySelectorAll(".pal[data-dur]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.dur === dur)));
  // accidental buttons show what is armed for the next note, not the selection
  const pressed = { rest: a.rest, dot: dots > 0, sharp: a.alter === 1, flat: a.alter === -1, natural: a.alter === 0, tie: !!(ev && ev.tie), chord: a.chord, grace: a.grace, tup: !!a.tup };
  document.querySelectorAll(".pal[data-tog]").forEach((b) => b.setAttribute("aria-pressed", String(pressed[b.dataset.tog])));
}

// ---------- commands used by palette + keyboard ----------

// Run fn(score, staff, pos, event) on every selected event in one edit: all or nothing (DESIGN §14.2).
function eachSel(fn) {
  const s = state.sel, r = range();
  return edit((sc) => {
    for (const p of r) { const e = fn(sc, s.staff, p, sc.staves[s.staff].bars[p.bar][p.idx]); if (e) return e; }
    return null;
  });
}

// Change the length of every selected event, then check each bar once, so swapping values
// around inside a full bar works.
function retime(fn) {
  const s = state.sel, r = range();
  return edit((sc) => {
    const bars = sc.staves[s.staff].bars;
    for (const p of r) {
      const e = bars[p.bar][p.idx];
      fn(e);
      if (!M.okDur(e.dur, e.dots)) return "A 64th note takes one dot at most";
      if (e.tup && !M.tupletOk(e.dur, e.dots, e.tup)) delete e.tup;
    }
    for (const b of new Set(r.map((p) => p.bar))) if (M.barTicks(bars[b]) > M.barLen(sc, b)) return "Bar is full";
    return null;
  });
}

function setDuration(d) {
  state.armed.dur = d;
  if (!M.okDur(d, state.armed.dots)) state.armed.dots = 1; // a 64th takes one dot at most (DESIGN §40)
  if (state.sel) retime((e) => (e.dur = d));
  else { updatePalette(); updateStatus(); }
}

function toggleDot() {
  const s = state.sel;
  if (s) {
    const ev = selEvent();
    let dots = (ev.dots + 1) % 3;
    // if a second dot doesn't fit, go back to none rather than getting stuck at one
    if (dots === 2 && M.setDuration(JSON.parse(JSON.stringify(state.score)), s.staff, s.bar, s.idx, ev.dur, 2)) dots = 0;
    state.armed.dots = dots;
    retime((e) => (e.dots = dots));
  } else {
    state.armed.dots = (state.armed.dots + 1) % 3;
    if (!M.okDur(state.armed.dur, state.armed.dots)) state.armed.dots = 0;
    updatePalette(); updateStatus();
  }
}

// 9 (NotePad) or ;: arm or disarm the last-used tuplet ratio for the next notes.
function toggleTuplet() {
  state.armed.tup = state.armed.tup ? null : [...state.lastTup];
  if (state.armed.tup && !M.tupletOk(state.armed.dur, state.armed.dots, state.armed.tup)) message(`A ${state.armed.tup[0]}:${state.armed.tup[1]} tuplet doesn't fit that note value`, true);
  updatePalette(); updateStatus();
}

function accidental(v) {
  const s = state.sel;
  if (s && range().some((p) => lb(s.staff)[p.bar][p.idx].pitches.length)) {
    if (eachSel((sc, st, p, e) => (e.pitches.length ? M.setAlter(sc, st, p.bar, p.idx, v) : null)) && range().length === 1) hear(selEvent());
  } else {
    state.armed.alter = state.armed.alter === v ? null : v;
    updatePalette(); updateStatus();
  }
}

// Toggle a mark (fermata, staccato…) over the selection (DESIGN §16).
function mark(m) {
  if (!state.sel) { message("Select a note first", true); return; }
  const s = state.sel, r = range();
  edit((sc) => M.toggleMark(r.map((p) => sc.staves[s.staff].bars[p.bar][p.idx]), m) ? null : "Only a fermata can go on a rest");
}

// Set or clear the dynamic on the first selected note or rest (DESIGN §22).
function dynamic(d) {
  if (!state.sel) { message("Select a note first", true); return; }
  const s = state.sel, p = range()[0];
  edit((sc) => { M.toggleDyn(sc.staves[s.staff].bars[p.bar][p.idx], d); return null; });
}

// Slur or hairpin over the selected range (DESIGN §23); again removes it.
function span(kind, type) {
  if (!state.sel) { message("Select a note first", true); return; }
  const s = state.sel, r = range();
  edit((sc) => {
    const st = sc.staves[s.staff], evs = r.map((p) => st.bars[p.bar][p.idx]);
    if (kind === "slur") return M.toggleSlur(st.bars.flat(), evs);
    return M.toggleSpan(evs, kind, type);
  });
}

// ---------- lyrics (DESIGN §24) ----------
// A box under the selected note: Space or Tab moves on, "-" moves on with a hyphen, "_" with an
// extender line over the notes up to the next syllable (DESIGN §37), Shift+Tab
// goes back, Enter or clicking away finishes, Escape drops what's typed. Each syllable is one edit.
// ↑/↓ change verse (state.verse, kept for next time).
function openLyrics() {
  const s = state.sel;
  if (!s || !selEvent()?.pitches.length) { message("Select the note the lyrics start on", true); return; }
  state.selEnd = null;
  state.verse ??= 0;
  message(`Lyrics, verse ${state.verse + 1} (↑/↓ for another verse)`, false, true);
  placeLyricBox();
  const box = $("lyric-box");
  box.hidden = false; box.focus(); box.select();
}

function placeLyricBox() {
  const box = $("lyric-box"), s = state.sel, ev = selEvent();
  const cell = state.hit.cells.find((c) => c.staff === s.staff && holds(c, s.bar));
  const n = cell?.notes.find((q) => q.idx === s.idx);
  if (!cell || !n) { box.hidden = true; return; }
  const r = cell.svg.getBoundingClientRect(), sheet = $("sheet").getBoundingClientRect(), k = r.width / SHEET_W;
  box.value = ev.lyrics?.[state.verse]?.text || "";
  // on the verse's line: verse 1's baseline from the drawing when this staff has lyrics there
  const base = state.hit.lyricY?.[cell.sys + ":" + s.staff] ?? cell.yBottom + 32;
  box.style.left = r.left - sheet.left + (n.x + 6) * k - 55 + "px";
  box.style.top = r.top - sheet.top + (base - 14 + state.verse * LYRIC_LINE - cell.svg.viewBox.baseVal.y) * k + "px";
}

function commitLyric(hyph, ext = extOf()) {
  const s = state.sel, ev = selEvent(), text = $("lyric-box").value.trim(), v = state.verse, l = ev?.lyrics?.[v];
  if (!s || !ev || ((l?.text || "") === text && !!l?.hyph === (hyph && !!text) && !!l?.ext === (ext && !!text))) return;
  edit((sc) => { M.setLyric(sc.staves[s.staff].bars[s.bar][s.idx], text, hyph, v, ext); return null; });
}

// Next (dir 1) or previous note with pitches in the layer; false at either end.
function lyricStep(dir) {
  const step = dir > 0 ? M.nextEventPos : M.prevEventPos, staff = state.sel.staff, bars = M.layerBars(state.score.staves[staff], state.layer);
  let p = state.sel;
  do { const n = step(state.score, staff, p.bar, p.idx, state.layer); p = n && { staff, ...n }; }
  while (p && !bars[p.bar][p.idx].pitches.length);
  if (!p) return false;
  state.sel = p; state.caret = { staff: p.staff, bar: p.bar };
  refresh(); placeLyricBox();
  $("lyric-box").focus(); $("lyric-box").select();
  return true;
}

function closeLyrics() { const box = $("lyric-box"); box.hidden = true; box.blur(); message(""); }
const hyphOf = () => !!selEvent()?.lyrics?.[state.verse]?.hyph; // Enter, Shift+Tab and ↑/↓ keep the hyphen and extender
const extOf = () => !!selEvent()?.lyrics?.[state.verse]?.ext;

function onLyricKey(e) {
  const k = e.key;
  if (k === " " || (k === "Tab" && !e.shiftKey) || k === "-" || k === "_") {
    e.preventDefault();
    commitLyric(k === "-", k === "_");
    if (!lyricStep(1)) closeLyrics();
  } else if (k === "Tab") { e.preventDefault(); commitLyric(hyphOf()); lyricStep(-1); }
  else if (k === "Enter") { e.preventDefault(); commitLyric(hyphOf()); closeLyrics(); }
  else if (k === "ArrowUp" || k === "ArrowDown") {
    e.preventDefault();
    const v = state.verse + (k === "ArrowDown" ? 1 : -1);
    if (v < 0 || v >= M.MAX_VERSES) return;
    commitLyric(hyphOf());
    state.verse = v;
    message(`Lyrics, verse ${v + 1}`, false, true);
    placeLyricBox(); $("lyric-box").select();
  }
  else if (k === "Escape") { e.preventDefault(); closeLyrics(); }
}

// Slide each selected note into the next (DESIGN §31); over a range, the whole phrase glides.
// If they all already slide, the slides come off.
function glide() {
  const s = state.sel;
  if (!s) { message("Select a note first", true); return; }
  const r = range();
  if (r.length === 1) { edit((sc) => M.toggleGliss(sc, s.staff, s.bar, s.idx)); return; }
  const body = r.slice(0, -1), bars = lb(s.staff);
  const all = body.every((p) => bars[p.bar][p.idx].gliss || !bars[p.bar][p.idx].pitches.length);
  let n = 0, why = null;
  edit((sc) => {
    for (const p of body) {
      const ev = sc.staves[s.staff].bars[p.bar][p.idx];
      if (all) delete ev.gliss;
      else if (!ev.gliss && ev.pitches.length) { const e = M.toggleGliss(sc, s.staff, p.bar, p.idx); if (e) why = e; else n++; }
    }
    return all || n ? null : why || "Nothing to slide to";
  });
}

function tie() {
  const s = state.sel;
  if (!s) { message("Select a note first", true); return; }
  const r = range();
  if (r.length === 1) { edit((sc) => M.toggleTie(sc, s.staff, s.bar, s.idx)); return; }
  // a range: tie every note that can be tied to the next; if they all already are, untie them
  const body = r.slice(0, -1), bars = lb(s.staff);
  const allTied = body.every((p) => bars[p.bar][p.idx].tie || !bars[p.bar][p.idx].pitches.length);
  let n = 0;
  edit((sc) => {
    for (const p of body) {
      const ev = sc.staves[s.staff].bars[p.bar][p.idx];
      if (allTied) ev.tie = false;
      else if (!ev.tie && !M.toggleTie(sc, s.staff, p.bar, p.idx)) n++;
    }
    return allTied || n ? null : "Nothing to tie to";
  });
}

function makeEvent(pitch) {
  const a = state.armed;
  const ev = { dur: a.dur, dots: a.dots, tie: false, pitches: pitch ? [pitch] : [] };
  if (a.tup && M.tupletOk(a.dur, a.dots, a.tup)) ev.tup = [...a.tup];
  else if (a.tup) message(`A ${a.tup[0]}:${a.tup[1]} tuplet doesn't fit that note value, so this note isn't one`, true);
  return ev;
}

function withAlter(step, oct) { return entered(state.caret.staff, state.caret.bar, { step, oct }); }
// A note entered at a line or space (DESIGN §38): its accidental from the key shown, then, in the
// concert-pitch view, moved to where a transposing part writes it. Every entry path comes here.
const concertOf = (staff) => { const st = state.score.staves[staff]; return state.concert && !M.isPerc(st) && st.transpose ? st.transpose : null; };
function entered(staff, bar, p) {
  const t = concertOf(staff), key = t ? M.attrsAt(state.score, bar).key : M.keyAt(state.score, staff, bar);
  const shown = { step: p.step, oct: p.oct, alter: state.armed.alter ?? M.keyAlter(key, p.step) };
  return M.fitPitch(state.score.staves[staff], t ? M.shiftPitch(shown, -t[0], -t[1]) : shown);
}
// A written pitch as the view shows it.
function shown(staff, p) { const t = concertOf(staff); return p && t ? M.shiftPitch(p, t[0], t[1]) : p; }

// Append at the caret, auto-advancing to (or creating) the next bar with room.
function enterAtCaret(pitch) {
  const ev = makeEvent(pitch);
  const need = M.eventTicks(ev);
  const sl = state.sel;
  // after the selected note when it's in the caret bar and not the last one: insert there, no auto-advance
  if (sl && sl.staff === state.caret.staff && sl.bar === state.caret.bar && sl.idx < lb(sl.staff)[sl.bar].length - 1) {
    const ok = edit((sc) => {
      const r = M.insertEvent(sc, sl.staff, sl.bar, sl.idx + 1, ev);
      if (r) return r;
      state.sel = { staff: sl.staff, bar: sl.bar, idx: sl.idx + 1 };
      state.selEnd = null;
      return null;
    });
    if (ok) hear(selEvent());
    return ok;
  }
  const ok = edit((sc) => {
    const s = state.caret.staff;
    let b = state.caret.bar;
    const room = (bb) => M.barLen(sc, bb) - M.barTicks(sc.staves[s].bars[bb]);
    while (room(b) < need) {
      if (need > M.barLen(sc, b)) return "That note is longer than a bar";
      b++;
      if (b >= sc.measures.length) M.addMeasure(sc, sc.measures.length - 1);
    }
    const r = M.appendEvent(sc, s, b, ev);
    if (r) return r;
    state.caret.bar = b;
    state.sel = { staff: s, bar: b, idx: sc.staves[s].bars[b].length - 1 };
    state.selEnd = null;
    return null;
  });
  if (ok) hear(selEvent());
  return ok;
}

// Sound the pitches of an event (DESIGN §11.2).
function hear(ev) {
  const st = state.score.staves[state.sel?.staff ?? 0];
  if (ev && ev.pitches.length) audition(ev.pitches.map((p) => M.soundingMidi(st, p)), M.isPerc(st) ? -1 : st.program ?? 0, st.sound);
}

// Shift+A–G: add that letter above the selected note's top pitch (DESIGN §11.1).
// ---------- MIDI keyboard (DESIGN §42) ----------
// Step entry: each key enters a note of the armed duration at the caret; keys pressed while others
// are held join that chord. Real-time recording is out of scope.
const held = new Set();
let midiOn = false, midiAccess = null, chordAt = null; // chordAt: the note the chord's first key entered
function onMidi([st, m, vel]) {
  const type = st & 0xf0;
  if (type === 0x80 || (type === 0x90 && !vel)) { held.delete(m); return; }
  if (type !== 0x90 || document.querySelector("dialog[open]") || !$("lyric-box").hidden) return;
  const first = !held.size;
  held.add(m);
  if (first) chordAt = null;
  else if (!chordAt) return; // the chord's first key entered nothing
  const s = first ? state.caret.staff : chordAt.staff, b = first ? state.caret.bar : chordAt.bar;
  const p = M.pitchFromMidi(state.score, s, b, m);
  if (!p) { message(`No drum on that key (${m})`, true); return; }
  if (first) { if (enterAtCaret(p)) chordAt = { ...state.sel }; return; }
  const ev = lb(s)[b]?.[chordAt.idx], st0 = state.score.staves[s];
  if (!ev || ev.pitches.some((q) => M.soundingMidi(st0, q) === M.soundingMidi(st0, p))) return;
  if (edit((sc) => M.toggleChordPitch(sc, s, b, chordAt.idx, p))) { state.sel = { ...chordAt }; state.selEnd = null; hear(selEvent()); }
}
function listenMidi(access) {
  midiAccess = access;
  const attach = () => { for (const input of access.inputs.values()) input.onmidimessage = (e) => onMidi(e.data); };
  attach();
  access.onstatechange = attach;
  midiOn = true;
  showMidi();
  return access.inputs.size;
}
function showMidi() { $("m-midi").setAttribute("aria-checked", midiOn); $("m-midi").textContent = (midiOn ? "✓ " : "") + "MIDI keyboard"; }
async function toggleMidi(quiet = false) {
  if (midiOn) {
    midiOn = false; showMidi(); held.clear();
    try { localStorage.removeItem(PREFIX + "midi"); } catch { /* blocked */ }
    midiAccess.onstatechange = null;
    midiAccess.inputs.forEach((i) => { i.onmidimessage = null; });
    return;
  }
  if (!navigator.requestMIDIAccess) { if (!quiet) message("This browser can't read a MIDI keyboard: try Chrome, Edge or Firefox", true); return; }
  audition([]); // this click starts the sound, so keys played later are heard
  try {
    const n = listenMidi(await navigator.requestMIDIAccess());
    try { localStorage.setItem(PREFIX + "midi", "1"); } catch { /* blocked */ }
    if (!quiet) message(n ? "MIDI keyboard on: play a key to enter a note at the caret" : "MIDI on: no keyboard found yet, plug one in");
  } catch { if (!quiet) message("MIDI access wasn't allowed", true); }
}
// After a reload, reconnect without asking when the browser already allows it.
async function resumeMidi() {
  try {
    if (localStorage.getItem(PREFIX + "midi") && (await navigator.permissions.query({ name: "midi" })).state === "granted") toggleMidi(true);
  } catch { /* no MIDI or no permissions API */ }
}

// ---------- grace notes (DESIGN §26) ----------
function graceMode(on) {
  state.armed.grace = on;
  if (on) { state.armed.chord = false; message("Click a note, or select one and type A–G, to put a grace note before it"); }
  updatePalette(); updateStatus();
}

function addGrace(s, pitch) {
  pitch = M.fitPitch(state.score.staves[s.staff], pitch);
  if (edit((sc) => M.addGrace(sc.staves[s.staff].bars[s.bar][s.idx], pitch))) { hear({ pitches: [pitch] }); message(M.pitchName(shown(s.staff, pitch)) + " grace note added"); }
}

// A–G in grace mode: the nearest such note to the last grace note, else to the note's top
function graceLetter(letter) {
  const s = state.sel, ev = selEvent();
  if (!s || !ev?.pitches.length) { message("Select the note the grace note goes before", true); return; }
  const ref = M.diatonic(shown(s.staff, ev.grace?.[ev.grace.length - 1] || ev.pitches[ev.pitches.length - 1]));
  const step = "CDEFGAB".indexOf(letter);
  let d = Math.round((ref - step) / 7) * 7 + step;
  addGrace(s, entered(s.staff, s.bar, M.fromDiatonic(d))); // in concert view the letter is the sounding note
}

function clearGrace() {
  const r = range().filter((p) => lb(state.sel.staff)[p.bar][p.idx].grace);
  if (!r.length) { message("No grace notes on the selection", true); return; }
  edit((sc) => { for (const p of r) delete sc.staves[state.sel.staff].bars[p.bar][p.idx].grace; return null; });
}

function chordLetter(letter) {
  const s = state.sel;
  if (!s) { message("Select a note first, then Shift+letter adds to it", true); return; }
  const step = "CDEFGAB".indexOf(letter);
  const ev = selEvent();
  let base = shown(s.staff, ev.pitches[ev.pitches.length - 1]);
  if (!base) { // a rest: start from the nearest such letter to the previous note
    const prev = shown(s.staff, lastPitchBefore()) || { step: 0, oct: 4 };
    base = M.fromDiatonic(M.diatonic(prev) - 4);
  }
  const p = M.chordAbove(base, step);
  const pitch = entered(s.staff, s.bar, p);
  if (inChordAlready(ev, p, pitch)) return;
  if (edit((sc) => M.toggleChordPitch(sc, s.staff, s.bar, s.idx, pitch))) { hear(selEvent()); message(M.pitchName(shown(s.staff, pitch)) + " added"); }
}

// On a drum staff a position with no drum of its own snaps to one that may already be in the
// chord: say so rather than toggling it off (DESIGN §27). The drum's own position still toggles.
function inChordAlready(ev, at, pitch) {
  if (!pitch.drum || (at.step === pitch.step && at.oct === pitch.oct) || !ev.pitches.some((p) => p.drum === pitch.drum)) return false;
  message(M.pitchName(pitch) + " is already in the chord", true);
  return true;
}

function lastPitchBefore() {
  const sc = state.score, s = state.caret.staff;
  const ev = selEvent();
  if (ev && ev.pitches.length && state.sel.staff === s) return ev.pitches[0];
  for (let b = state.caret.bar; b >= 0; b--) {
    const bar = lb(s)[b];
    for (let i = bar.length - 1; i >= 0; i--) if (bar[i].pitches.length) return bar[i].pitches[0];
  }
  return null;
}

function typeLetter(letter) {
  const step = "CDEFGAB".indexOf(letter);
  const prev = shown(state.caret.staff, lastPitchBefore());
  const target = prev ? M.diatonic(prev) : M.BOTTOM_LINE[M.clefAt(state.score.staves[state.caret.staff], state.caret.bar)] + 4;
  let best = null;
  for (let oct = 0; oct <= 8; oct++) {
    const d = oct * 7 + step;
    if (!best || Math.abs(d - target) < Math.abs(best - target)) best = d;
  }
  const { oct } = M.fromDiatonic(best);
  enterAtCaret(withAlter(step, oct));
}

// Selected positions in score order (one, or a Shift+arrow range).
function range() {
  const s = state.sel;
  if (!s) return [];
  return state.selEnd ? M.rangePositions(state.score, s.staff, s, state.selEnd, state.layer) : [{ bar: s.bar, idx: s.idx }];
}

function extendSel(dir) {
  const s = state.sel;
  if (!s) { moveSel(dir); return; }
  const from = state.selEnd || { bar: s.bar, idx: s.idx };
  const n = dir > 0 ? M.nextEventPos(state.score, s.staff, from.bar, from.idx, state.layer) : M.prevEventPos(state.score, s.staff, from.bar, from.idx, state.layer);
  if (n) { state.selEnd = n; state.caret.bar = n.bar; refresh(); }
}

function copySel(cut) {
  const r = range();
  if (!r.length) return false;
  const bars = lb(state.sel.staff);
  state.clip = JSON.parse(JSON.stringify(r.map((p) => bars[p.bar][p.idx])));
  state.clipTr = state.score.staves[state.sel.staff].transpose || [0, 0]; // to keep the sound in another part
  state.clipPerc = M.isPerc(state.score.staves[state.sel.staff]);
  message(`${r.length} note${r.length > 1 ? "s" : ""} copied`);
  if (cut) deleteSel();
  return true;
}

function paste() {
  if (!state.clip) return false;
  const s = state.sel, last = range().slice(-1)[0];
  const staff = s ? s.staff : state.caret.staff;
  const bar = last ? last.bar : state.caret.bar;
  const idx = last ? last.idx + 1 : lb(staff)[bar].length;
  const hasNotes = state.clip.some((e) => e.pitches.length);
  if (hasNotes && !!state.clipPerc !== M.isPerc(state.score.staves[staff])) { message(state.clipPerc ? "Drum notes paste only into a drum part" : "Pitched notes don't paste into a drum part", true); return true; }
  edit((sc) => {
    const placed = [], [c, d] = state.clipTr || [0, 0], [c2, d2] = sc.staves[staff].transpose || [0, 0];
    const clip = c === c2 && d === d2 ? state.clip
      : state.clip.map((e) => { const n = { ...e }; M.shiftEvent(n, c - c2, d - d2); return n; });
    const r = M.pasteEvents(sc, staff, bar, idx, clip, placed);
    if (r) return r;
    const first = placed[0], last = placed[placed.length - 1];
    state.sel = { staff, ...first };
    state.selEnd = placed.length > 1 ? last : null;
    state.caret = { staff, bar: last.bar };
    return null;
  });
  return true;
}

function moveSel(dir) {
  state.selEnd = null;
  const sc = state.score;
  let s = state.sel;
  if (!s) {
    const bar = lb(state.caret.staff)[state.caret.bar];
    if (bar.length) state.sel = { staff: state.caret.staff, bar: state.caret.bar, idx: bar.length - 1 };
    refresh();
    return;
  }
  const n = dir > 0 ? M.nextEventPos(sc, s.staff, s.bar, s.idx, state.layer) : M.prevEventPos(sc, s.staff, s.bar, s.idx, state.layer);
  if (n) { state.sel = { staff: s.staff, bar: n.bar, idx: n.idx }; state.caret.bar = n.bar; refresh(); }
}

function deleteSel() {
  const s = state.sel, r = range();
  if (!s) return;
  const prev = M.prevEventPos(state.score, s.staff, r[0].bar, r[0].idx, state.layer);
  edit((sc) => {
    M.deleteRange(sc, s.staff, r[0], r[r.length - 1]);
    state.sel = prev ? { staff: s.staff, bar: prev.bar, idx: prev.idx } : null;
    state.selEnd = null;
    return null;
  });
}

// ---------- mouse ----------

function locate(e, forceStaff = null) {
  const sysEl = e.target.closest?.(".system");
  if (!sysEl || !state.hit) return null;
  const si = state.hit.systems.findIndex((s) => s.el === sysEl);
  if (si < 0) return null;
  const svgEl = state.hit.systems[si].svg;
  const r = svgEl.getBoundingClientRect();
  const k = SHEET_W / r.width;
  const x = (e.clientX - r.left) * k, y = (e.clientY - r.top) * k + svgEl.viewBox.baseVal.y;
  const cells = state.hit.cells.filter((c) => c.sys === si);
  if (!cells.length) return null;
  // staff: nearest band (midpoints between staves)
  const staffIds = [...new Set(cells.map((c) => c.staff))];
  let staff = staffIds[0], bestD = Infinity;
  for (const s of staffIds) {
    const c = cells.find((cc) => cc.staff === s);
    const d = y < c.yTop ? c.yTop - y : y > c.yBottom ? y - c.yBottom : 0;
    if (d < bestD) { bestD = d; staff = s; }
  }
  if (forceStaff !== null && staffIds.includes(forceStaff)) staff = forceStaff;
  const row = cells.filter((c) => c.staff === staff);
  let cell = row.find((c) => x >= c.x0 && x < c.x1);
  if (!cell) cell = x < row[0].x0 ? row[0] : row[row.length - 1];
  const clef = M.clefAt(state.score.staves[staff], cell.bar);
  const p = M.yToPitch(cell.yBottom, cell.spacing, clef, y);
  const near = cell.notes.reduce((best, n) => {
    const d = Math.abs(n.x + 5 - x);
    return d < 14 && (!best || d < best.d) ? { idx: n.idx, d } : best;
  }, null);
  return { cell, staff, bar: cell.bar, pitch: p, near, k, svgEl, x, y };
}

function onClick(e) {
  if (state.tool === "select") return; // handled by onDown / onDrag
  const L = locate(e);
  if (!L) return;
  state.caret = { staff: L.staff, bar: L.bar };
  state.selEnd = null;
  if (state.armed.grace) { // grace mode: a click on a note adds a grace note at the clicked pitch
    if (!L.near) { message("Click a note to put a grace note before it", true); return; }
    state.sel = { staff: L.staff, bar: L.bar, idx: L.near.idx };
    addGrace(state.sel, withAlter(L.pitch.step, L.pitch.oct));
    return;
  }
  const chord = e.shiftKey || state.armed.chord;
  const s = state.sel;
  // chord target: the clicked note, else (chord mode) the selection in this staff and bar
  const target = L.near ? L.near.idx : chord && s && s.staff === L.staff && s.bar === L.bar ? s.idx : null;
  if (target !== null && (chord || L.near)) {
    state.sel = { staff: L.staff, bar: L.bar, idx: target };
    if (chord) {
      const pitch = entered(L.staff, L.bar, L.pitch);
      if (inChordAlready(selEvent(), L.pitch, pitch)) return;
      if (edit((sc) => M.toggleChordPitch(sc, L.staff, L.bar, target, pitch))) hear(selEvent());
    } else {
      refresh();
      hear(selEvent());
    }
    return;
  }
  const pitch = state.armed.rest ? null : withAlter(L.pitch.step, L.pitch.oct);
  const ok = edit((sc) => {
    const at = L.cell.notes.filter((n) => n.x < L.x).length; // insert by position (DESIGN §11.5)
    const r = M.insertEvent(sc, L.staff, L.bar, at, makeEvent(pitch));
    if (r) return r;
    state.sel = { staff: L.staff, bar: L.bar, idx: at };
    return null;
  });
  if (ok && pitch) { message(M.pitchName(shown(L.staff, pitch))); hear(selEvent()); }
}

function onMove(e) {
  const g = $("ghost");
  // mouse, or an Apple Pencil hovering over the screen; a finger has no hover (DESIGN §43)
  if (state.tool === "select" || e.pointerType === "touch") { g.style.display = "none"; return; }
  const L = locate(e);
  const chordish = state.armed.chord || state.armed.grace || e.shiftKey;
  if (!L || (L.near && !chordish) || (state.armed.rest && !chordish)) { g.style.display = "none"; return; }
  const sheet = $("sheet").getBoundingClientRect(), r = L.svgEl.getBoundingClientRect();
  const k = r.width / SHEET_W;
  const pos = Math.round((L.cell.yBottom - L.y) / (L.cell.spacing / 2));
  const clamped = Math.max(-10, Math.min(18, pos));
  const ySnap = L.cell.yBottom - clamped * (L.cell.spacing / 2);
  const w = L.cell.spacing * 1.3 * k, h = L.cell.spacing * 0.95 * k;
  Object.assign(g.style, {
    display: "block", width: w + "px", height: h + "px",
    left: r.left - sheet.left + L.x * k - w / 2 + "px", top: r.top - sheet.top + (ySnap - L.svgEl.viewBox.baseVal.y) * k - h / 2 + "px",
  });
}

// ---------- Selection tool (DESIGN §14.2) ----------

let drag = null, dragged = false; // dragged: swallow the click that ends a box drag
const nearestIdx = (L) => (L.cell.notes.length
  ? L.cell.notes.reduce((b, n) => (Math.abs(n.x - L.x) < Math.abs(b.x - L.x) ? n : b)).idx : null);

function onDown(e) {
  dragged = false;
  if (state.tool !== "select" || e.button !== 0 || e.target.closest("input, button:not(#title, #composer)")) return;
  e.preventDefault();
  const L = locate(e), sh = $("sheet").getBoundingClientRect();
  // any drag past 4 px draws a selection box, wherever it starts
  // a finger dragging scrolls the page, so only a mouse or pen draws a box (DESIGN §42)
  if (!e.shiftKey && e.pointerType !== "touch") drag = { x: e.clientX - sh.left, y: e.clientY - sh.top, staff: L?.staff, moved: false };
  if (!L) return;
  state.caret = { staff: L.staff, bar: L.bar };
  const idx = nearestIdx(L);
  if (idx === null) { if (!e.shiftKey) { state.sel = null; state.selEnd = null; } refresh(); return; } // empty bar
  const pos = { bar: L.bar, idx }, s = state.sel;
  if (e.shiftKey && s && s.staff === L.staff) {
    state.selEnd = s.bar === pos.bar && s.idx === pos.idx ? null : pos;
  } else {
    state.sel = { staff: L.staff, ...pos };
    state.selEnd = null;
    hear(selEvent());
  }
  refresh();
}

function endDrag() {
  if (drag?.moved) dragged = true;
  drag = null;
  $("sel-box").style.display = "none";
}

// Events whose heads are inside the box (sheet coordinates): [{staff, bar, idx}].
function boxHits(box, sh) {
  const hits = [];
  state.hit.systems.forEach((sys, si) => {
    const r = sys.svg.getBoundingClientRect(), k = r.width / SHEET_W, vy = sys.svg.viewBox.baseVal.y;
    const px = (x) => r.left - sh.left + x * k, py = (y) => r.top - sh.top + (y - vy) * k;
    for (const c of state.hit.cells) {
      if (c.sys !== si) continue;
      for (const n of c.notes) {
        const x = px(n.x + 5), ys = n.ys.length ? n.ys : [(c.yTop + c.yBottom) / 2];
        if (x >= box.l && x <= box.r && ys.some((y) => py(y) >= box.t && py(y) <= box.b)) hits.push({ staff: c.staff, bar: c.bar, idx: n.idx });
      }
    }
  });
  return hits;
}

function onDrag(e) {
  if (!drag) return;
  if (!e.buttons) { endDrag(); return; } // released outside the window
  const sh = $("sheet").getBoundingClientRect(), x = e.clientX - sh.left, y = e.clientY - sh.top;
  if (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < 4) return;
  drag.moved = true;
  const box = { l: Math.min(x, drag.x), r: Math.max(x, drag.x), t: Math.min(y, drag.y), b: Math.max(y, drag.y) };
  Object.assign($("sel-box").style, { display: "block", left: box.l + "px", top: box.t + "px", width: box.r - box.l + "px", height: box.b - box.t + "px" });
  // a range stays on one staff: the one pressed on if the box holds notes there, else the top one
  const hits = boxHits(box, sh);
  const staff = hits.some((h) => h.staff === drag.staff) ? drag.staff : Math.min(...hits.map((h) => h.staff));
  const on = hits.filter((h) => h.staff === staff).sort((a, b) => a.bar - b.bar || a.idx - b.idx);
  const first = on[0], last = on[on.length - 1];
  const sel = first ? { staff, bar: first.bar, idx: first.idx } : null;
  const end = first && (last.bar !== first.bar || last.idx !== first.idx) ? { bar: last.bar, idx: last.idx } : null;
  const same = (a, b) => (!a && !b) || (a && b && a.staff === b.staff && a.bar === b.bar && a.idx === b.idx);
  if (same(sel, state.sel) && same(end && { staff, ...end }, state.selEnd && { staff, ...state.selEnd })) return;
  state.sel = sel; state.selEnd = end;
  if (sel) state.caret = { staff, bar: (end || sel).bar };
  refresh();
}

// ---------- keyboard ----------

function onKey(e) {
  if (document.querySelector("dialog[open]") || openMenu()) return;
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) return;
  // let a focused button handle its own Space/Enter
  if (t && t.tagName === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (mod && runShortcut(e)) return;
  if (mod && k.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
  if (mod && (k === "ArrowUp" || k === "ArrowDown")) { e.preventDefault(); transposeSel(k === "ArrowUp" ? 7 : -7); return; }
  if (mod || e.altKey) return;
  const durKey = { 7: "w", 6: "h", 5: "q", 4: "8", 3: "16", 2: "32", 1: "64" }[k];
  let handled = true;
  if (e.shiftKey && /^[A-G]$/.test(k)) chordLetter(k);
  else if (state.armed.grace && /^[a-gA-G]$/.test(k)) graceLetter(k.toUpperCase());
  else if (/^[a-gA-G]$/.test(k)) typeLetter(k.toUpperCase());
  else if (k === "r" || k === "R" || k === "0") enterAtCaret(null); // 0: NotePad's rest key
  else if (durKey) setDuration(durKey);
  else if (k === ".") toggleDot();
  else if (k === "+" || k === "=") accidental(1);
  else if (k === "-" || k === "_") accidental(-1);
  else if (k === "n" || k === "N") accidental(0);
  else if (k === "t" || k === "T") tie();
  else if (k === "s" || k === "S") span("slur", true);
  else if (k === "l" || k === "L") openLyrics();
  else if (k === "ArrowUp") transposeSel(e.shiftKey ? 7 : 1); // Shift: an octave, as in NotePad
  else if (k === "ArrowDown") transposeSel(e.shiftKey ? -7 : -1);
  else if (k === "ArrowLeft") e.shiftKey ? extendSel(-1) : moveSel(-1);
  else if (k === "ArrowRight") e.shiftKey ? extendSel(1) : moveSel(1);
  else if (k === ";" || k === "9") toggleTuplet();
  else if ((k === "Delete" || k === "Backspace") && state.armed.grace && state.sel) clearGrace();
  else if (k === "Delete" || k === "Backspace") deleteSel();
  else if (k === "Escape" && state.armed.grace) graceMode(false);
  else if (k === "Escape") { endDrag(); state.sel = null; state.selEnd = null; refresh(); }
  else if (k === " ") togglePlay();
  else if (k === "?") $("help").showModal();
  else if (k === "ContextMenu" || (e.shiftKey && k === "F10")) ctxFromKeyboard();
  else if (k === "v" || k === "V") setTool(state.tool === "select" ? "entry" : "select");
  else handled = false;
  if (handled) e.preventDefault();
}

// Drum notes up or down a line or space, same drum (DESIGN §28).
function moveDrums(steps) {
  const s = state.sel, r = range().filter((p) => lb(s.staff)[p.bar][p.idx].pitches.length);
  if (!r.length) { message("Rests have no drum", true); return; }
  edit((sc) => { for (const p of r) { const e = M.moveDrumNote(sc, s.staff, p.bar, p.idx, steps); if (e) return e; } return null; });
}

function transposeSel(steps) {
  const s = state.sel;
  if (!s) { message("Select a note first", true); return; }
  const r = range().filter((p) => lb(s.staff)[p.bar][p.idx].pitches.length);
  if (!r.length) { message("Rests have no pitch", true); return; }
  if (!edit((sc) => { for (const p of r) M.transpose(sc, s.staff, p.bar, p.idx, steps); return null; })) return;
  if (r.length > 1) return;
  const ev = selEvent();
  if (ev && ev.pitches.length) { message(ev.pitches.map((p) => M.pitchName(shown(s.staff, p))).join(" ")); hear(ev); }
}

// ---------- playback ----------

function togglePlay() { isPlaying() ? stopPlay() : startPlay(); }

// Playback options (DESIGN §39): preferences of this browser, not part of the score.
const PLAY_OPTS = ["click", "countIn", "loop"];
const optBtn = (k) => $(k === "mmr" ? "m-mmr" : "p-" + k);
const playOpts = (() => { try { return JSON.parse(localStorage.getItem(PREFIX + "play")) || {}; } catch { return {}; } })();
function showPlayOpts() {
  for (const k of [...PLAY_OPTS, "mmr"]) {
    const b = optBtn(k);
    b.dataset.label ||= b.textContent;
    b.setAttribute("aria-checked", !!playOpts[k]);
    b.textContent = (playOpts[k] ? "✓ " : "") + b.dataset.label;
  }
}
function togglePlayOpt(k) {
  playOpts[k] = !playOpts[k];
  try { localStorage.setItem(PREFIX + "play", JSON.stringify(playOpts)); } catch { /* blocked */ }
  showPlayOpts();
  if (isPlaying()) message("Applies the next time you press Play");
}

// The bars to play: the selection's when Loop is on and notes are selected, else from the caret on.
function playRange() {
  const r = range();
  if (!playOpts.loop || !r.length) return { from: state.caret.bar, to: null };
  return { from: r[0].bar, to: r[r.length - 1].bar };
}

// Where a tick in a bar is drawn: [tick, x] at each note of the bar, on every staff (DESIGN §39).
function barPoints(bar) {
  const cells = state.hit.cells.filter((c) => holds(c, bar)).map((c) => { // a bar's share of a multi-bar rest
    if (!c.last) return c;
    const w = (c.x1 - c.x0) / (c.last - c.bar + 1), x0 = c.x0 + w * (bar - c.bar);
    return { ...c, x0, x1: x0 + w };
  }), pts = [];
  for (const c of cells) {
    const evs = lb(c.staff)[bar] || [];
    let t = 0;
    const at = evs.map((e) => { const a = t; t += M.eventTicks(e); return a; });
    // a whole-bar rest is drawn mid-bar, so it says nothing about where the beat is
    for (const n of c.notes) if (at[n.idx] !== undefined && !(evs.length === 1 && !evs[0].pitches.length)) pts.push([at[n.idx], n.x]);
  }
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const len = M.barLen(state.score, bar), one = pts.filter((p, k) => !k || p[0] !== pts[k - 1][0]); // leftmost per tick
  if (cells.length) { if (!one.length || one[0][0]) one.unshift([0, (one[0]?.[1] ?? cells[0].x0 + 20) - 4]); one.push([len, cells[0].x1 - 6]); }
  return { cells, pts: one };
}

function startPlay() {
  const hl = $("play-hl"), cur = $("play-cur"), sc = M.tracksOn(state.score);
  if (!sc) { message("Every track is off: turn one on in Tracks", true); return; }
  const { from, to } = playRange();
  let shown = -1, bp = null;
  play(sc, from, (bar, tick) => {
    if (bar === null) { hl.style.display = cur.style.display = "none"; $("b-play").disabled = false; return; }
    if (bar !== shown) {
      shown = bar; bp = barPoints(bar);
      place(hl, cellRect(bp.cells));
      hl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    const r = cellRect(bp.cells), { pts } = bp;
    if (!r || !pts.length) { cur.style.display = "none"; return; }
    let k = 0;
    while (k + 1 < pts.length && pts[k + 1][0] <= tick) k++;
    const [ta, xa] = pts[k], [tb, xb] = pts[k + 1] || pts[k];
    const x = tick <= ta || tb === ta ? xa : xa + ((xb - xa) * (tick - ta)) / (tb - ta);
    const x0 = Math.min(...bp.cells.map((c) => c.x0)), x1 = Math.max(...bp.cells.map((c) => c.x1));
    place(cur, { left: r.left + ((x - x0) * r.width) / (x1 - x0), top: r.top, width: 2, height: r.height });
  }, (text) => (text ? message(text, /couldn't/.test(text), text.endsWith("…")) : message("")), { ...playOpts, to })
    .catch((e) => { stopPlay(); message("Audio could not start: " + e.message, true); });
  $("b-play").disabled = true;
}

function stopPlay() {
  stop();
  if ($("status-msg").textContent === "Loading sounds…") message("");
  $("play-hl").style.display = $("play-cur").style.display = "none";
  $("b-play").disabled = false;
}

// ---------- tracks (DESIGN §32) ----------
// Which parts play and export. Each change is an edit (saved with the score, undoable).

function openTracks() { fillTracks(); $("tracks").showModal(); }

function fillTracks() {
  $("track-rows").replaceChildren(...M.tracks(state.score).map((t) => {
    const row = document.createElement("div"), box = document.createElement("input"), lab = document.createElement("label"), only = document.createElement("button");
    row.className = "track";
    box.type = "checkbox"; box.checked = t.on; box.id = "trk-" + t.staves[0];
    box.onchange = () => setTracks((sc) => M.setTrackOn(sc, t.staves[0], box.checked));
    lab.htmlFor = box.id; lab.textContent = t.name + (t.staves.length > 1 ? " (2 staves)" : "");
    only.type = "button"; only.className = "btn"; only.textContent = "Only this";
    only.onclick = () => setTracks((sc) => { for (const u of M.tracks(sc)) M.setTrackOn(sc, u.staves[0], u.staves[0] === t.staves[0]); return null; });
    row.append(box, lab, only);
    return row;
  }));
}

function setTracks(fn) {
  edit(fn);
  fillTracks();
  if (isPlaying()) message("Track changes apply the next time you press Play");
}

function updateTracksButton() {
  const ts = M.tracks(state.score), on = ts.filter((t) => t.on).length, b = $("b-tracks");
  b.textContent = on === ts.length ? "Tracks: all" : `Tracks: ${on} of ${ts.length}`;
  b.classList.toggle("some", on < ts.length);
}

// The score an export uses: the tracks that are on. Throws when none are.
function exportScore() {
  const sc = M.tracksOn(state.score);
  if (!sc) throw new Error("every track is off: turn one on in Tracks");
  return sc;
}
// Said after an export that left parts out.
const leftOut = () => {
  const off = M.tracks(state.score).filter((t) => !t.on).map((t) => t.name);
  return off.length ? `Left out (track off): ${off.join(", ")}.` : "";
};

// ---------- setup dialog ----------

function buildKeySelect(id) {
  const sel = $(id);
  for (let k = -7; k <= 7; k++) {
    const o = document.createElement("option");
    o.value = k; o.textContent = KEY_LABELS[k];
    if (k === 0) o.selected = true;
    sel.appendChild(o);
  }
}

function openSetup(isNew) {
  const d = $("setup"), sc = state.score;
  $("setup-head").textContent = isNew ? "New score" : "Score details";
  $("setup-ok").textContent = isNew ? "Create" : "Apply";
  d.querySelectorAll(".new-only").forEach((el) => (el.hidden = !isNew));
  $("f-title").value = isNew ? "Untitled" : sc.title;
  $("f-composer").value = isNew ? "" : sc.composer;
  $("f-tempo").value = isNew ? 100 : sc.tempo;
  if (isNew) $("f-sound").value = $("f-preset").value === "satb" ? 52 : 0;
  d.dataset.mode = isNew ? "new" : "edit";
  if (!M.parseTime($("f-time").value)) $("f-time").value = "4/4"; // hidden in Score details, where a bad value would block Apply
  d.returnValue = "";
  d.showModal();
  $("f-title").select();
}

function closeSetup() {
  const d = $("setup");
  if (d.returnValue !== "ok") return;
  const title = $("f-title").value.trim() || "Untitled";
  const composer = $("f-composer").value.trim();
  const tempo = M.clampBpm(+$("f-tempo").value);
  if (d.dataset.mode === "new") {
    const t = M.parseTime($("f-time").value);
    if (!t) { message(`"${$("f-time").value}" isn't a time signature (try 7/8, 5/4, C or C|)`, true); return; }
    const sc = M.newScore({
      title, composer, tempo, preset: $("f-preset").value, key: +$("f-key").value,
      ...t, bars: +$("f-bars").value || 16, program: +$("f-sound").value || 0,
    });
    const pick = +$("f-pickup").value; // a pickup bar (DESIGN §33), as in a setup wizard
    if (pick > 0 && pick < t.time[0] && M.setBarLen(sc, 0, Math.round((pick * 1920) / t.time[1]))) message("That pickup isn't a length a bar can have, so bar 1 is full", true);
    replaceScore(sc, { save: false });
  } else {
    edit((sc) => { sc.title = title; sc.composer = composer; return M.setTempo(sc, 0, tempo); });
  }
}

// A <select> of the 128 General MIDI sounds, grouped by family (DESIGN §13.3).
function fillSounds(sel, value) {
  sel.textContent = "";
  for (const fam of FAMILIES) {
    const g = document.createElement("optgroup");
    g.label = fam;
    for (const it of GM.filter((x) => x.family === fam)) g.appendChild(new Option(it.name, it.program));
    sel.appendChild(g);
  }
  // drums are a kind of part (DESIGN §27), listed here too so they're found where sounds are
  const d = document.createElement("optgroup");
  d.label = "Drums"; d.appendChild(new Option("Drum kit", "drums"));
  sel.appendChild(d);
  sel.value = value;
}

// ---------- instruments (DESIGN §13.3) ----------

// A part's sound menu value: the GM program number, or "u:<id>" for one of your sounds.
const soundValue = (st) => (st.sound ? "u:" + st.sound : String(st.program ?? 0));

// Your sounds as an extra group in each part's menu; `picks` keeps choices made before a refresh.
async function fillOwnSounds(picks = null) {
  const [one, sfz] = await Promise.all([usnd.listSounds(), usnd.listSfz()]);
  // one group per imported library (DESIGN §45), its programs or presets in its own order, then
  // single recordings; a drum part lists drum kits only
  const libs = new Map();
  for (const u of sfz) {
    if (!libs.has(u.pack)) libs.set(u.pack, { label: `${u.packName} (${u.kind.toUpperCase()})`, items: [] });
    libs.get(u.pack).items.push({ id: u.id, name: u.drums ? `${u.name} (drum kit)` : u.name, drums: u.drums });
  }
  for (const sel of $("inst-rows").querySelectorAll("select.snd:not(:disabled)")) {
    const keep = picks?.get(sel) ?? sel.value, perc = sel.classList.contains("perc");
    sel.querySelectorAll("optgroup.own").forEach((g) => g.remove());
    const groups = [...libs.values()].map((l) => ({ label: l.label, items: perc ? l.items.filter((u) => u.drums) : l.items }));
    if (!perc) groups.push({ label: "Your recordings", items: one });
    if (keep.startsWith("u:") && !groups.some((g) => g.items.some((u) => "u:" + u.id === keep))) groups.push({ label: "Your sounds", items: [{ id: keep.slice(2), name: "(sound no longer in this browser)" }] });
    for (const { label, items } of groups.filter((x) => x.items.length).reverse()) {
      const g = document.createElement("optgroup");
      g.className = "own"; g.label = label;
      for (const u of items) g.appendChild(new Option(u.name, "u:" + u.id));
      sel.prepend(g);
    }
    sel.value = keep;
  }
}

// Transposition presets (DESIGN §21): [chromatic, diatonic] from written to sounding.
const TRANSPOSITIONS = [
  ["0,0", "Concert pitch"], ["-2,-1", "B♭ (clarinet, trumpet, soprano sax)"], ["-3,-2", "A (clarinet)"],
  ["-7,-4", "F (horn, English horn)"], ["-9,-5", "E♭ (alto sax, alto clarinet)"], ["3,2", "E♭ (E♭ clarinet, sounds higher)"],
  ["-14,-8", "B♭ low (tenor sax, bass clarinet)"], ["-21,-12", "E♭ low (baritone sax)"],
  ["-12,-7", "Octave lower (guitar, bass)"], ["12,7", "Octave higher (piccolo, glockenspiel)"],
];
const trValue = (st) => (st.transpose ? st.transpose.join(",") : "0,0");

const KIND_LABEL = { treble: "Treble staff", bass: "Bass staff", alto: "Alto staff", tenor: "Tenor staff", grand: "Grand staff", percussion: "Drum staff" };

// One row of the parts list (DESIGN §20). The rows are the draft: Apply reads them in order.
function partRow({ from, kind, name, value, tr = "0,0" }) {
  const row = document.createElement("div"), nm = document.createElement("input"), sel = document.createElement("select");
  const trs = document.createElement("select");
  trs.className = "tr"; trs.setAttribute("aria-label", "Transposition"); trs.title = "Transposition: written notes keep sounding the same";
  for (const [v, label] of TRANSPOSITIONS) trs.appendChild(new Option(label, v));
  const other = (v) => new Option(`Other (${v.replace(",", " semitones, ")} steps)`, v);
  if (!TRANSPOSITIONS.some(([v]) => v === tr)) trs.appendChild(other(tr));
  trs.appendChild(new Option("Other…", "?"));
  trs.value = tr;
  trs.dataset.was = tr;
  // any interval a file can carry can be typed here too (DESIGN §21)
  trs.onchange = async () => {
    if (trs.value !== "?") { trs.dataset.was = trs.value; return; }
    const t = M.parseTranspose(await ask("Transposition", "Semitones, letter steps from written to sounding (B♭: -2, -1; F: -7, -4)", trs.dataset.was.replace(",", ", ")) ?? "");
    const v = t ? t.join(",") : trs.dataset.was;
    if (t && ![...trs.options].some((o) => o.value === v)) trs.insertBefore(other(v), trs.lastChild);
    trs.value = trs.dataset.was = v;
  };
  row.className = "part-row"; row.setAttribute("role", "listitem");
  row.dataset.from = from ?? ""; row.dataset.kind = kind;
  nm.className = "nm"; nm.maxLength = 60; nm.value = name; nm.placeholder = "Part name"; nm.setAttribute("aria-label", "Part name");
  sel.className = "snd"; sel.setAttribute("aria-label", "Sound");
  fillSounds(sel, 0);
  sel.addEventListener("change", () => { // an existing part can't become drums: say where drums come from
    if (sel.value !== "drums") return;
    sel.value = sel.dataset.was ?? "0";
    message("For drums, add a part below: Add a part ▸ Drums (drum kit)", true);
    $("inst-kind").value = "percussion";
  });
  sel.addEventListener("focus", () => { sel.dataset.was = sel.value; });
  sel.dataset.want = value;
  if (kind === "percussion") { // the built-in kit (DESIGN §27): no instrument or transposition to choose
    sel.replaceChildren(new Option("Drum kit (built in)", "0")); sel.classList.add("perc"); trs.disabled = true; // or an SFZ kit
  }
  const btn = (text, label, fn) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn"; b.textContent = text; b.title = label; b.setAttribute("aria-label", label);
    b.onclick = () => { fn(); updatePartButtons(); };
    return b;
  };
  const up = btn("↑", "Move up", () => row.previousElementSibling?.before(row));
  const down = btn("↓", "Move down", () => row.nextElementSibling?.after(row));
  const del = btn("✕", "Remove part", () => row.remove());
  const k = document.createElement("div");
  k.className = "kind";
  k.textContent = KIND_LABEL[kind] + (from === null ? " (new)" : "");
  row.append(nm, sel, up, down, del, trs, k);
  return row;
}
const updatePartButtons = () => {
  const rows = [...$("inst-rows").children];
  rows.forEach((r, i) => {
    const [up, down, del] = r.querySelectorAll("button");
    up.disabled = i === 0; down.disabled = i === rows.length - 1; del.disabled = rows.length === 1;
  });
};
const kindOf = (sc, g) => (g.length > 1 ? "grand" : sc.staves[g[0]].clef);

function openInstruments() {
  const sc = state.score, box = $("inst-rows");
  box.replaceChildren(...M.partGroups(sc).map((g) => partRow({
    from: g[0], kind: kindOf(sc, g), name: sc.staves[g[0]].name || "", value: soundValue(sc.staves[g[0]]), tr: trValue(sc.staves[g[0]]) })));
  const want = new Map([...box.querySelectorAll("select.snd")].map((x) => [x, x.dataset.want]));
  updatePartButtons();
  $("instruments").returnValue = "";
  $("instruments").showModal();
  fillOwnSounds(want);
}

function addPartRow() {
  const kind = $("inst-kind").value, row = partRow({ from: null, kind, name: "", value: "0" });
  $("inst-rows").appendChild(row);
  fillOwnSounds(new Map([[row.querySelector("select.snd"), "0"]]));
  updatePartButtons();
  row.querySelector("input").focus();
}

function closeInstruments() {
  if ($("instruments").returnValue !== "ok") return;
  const sc = state.score, groups = M.partGroups(sc);
  const rows = [...$("inst-rows").children].map((r) => ({
    from: r.dataset.from === "" ? null : +r.dataset.from, kind: r.dataset.kind,
    name: r.querySelector("input.nm").value, value: r.querySelector("select.snd").value, tr: r.querySelector("select.tr").value }));
  const same = rows.length === groups.length && rows.every((r, i) => r.from === groups[i][0] &&
    r.name.trim() === (sc.staves[r.from].name || "") && r.value === soundValue(sc.staves[r.from]) && r.tr === trValue(sc.staves[r.from]));
  if (same) return;
  // removed parts that hold notes (any layer): ask first, as Delete bar does
  const kept = new Set(rows.map((r) => r.from));
  const lost = groups.filter((g) => !kept.has(g[0]) && g.some((s) => M.allLayers(sc.staves[s]).some((bars) => bars.some((b) => b.length))));
  if (lost.length && !confirm(`Remove ${lost.length === 1 ? `"${sc.staves[lost[0][0]].name || "a part"}"` : `${lost.length} parts`} and the notes in ${lost.length === 1 ? "it" : "them"}? (Undo brings ${lost.length === 1 ? "it" : "them"} back.)`)) return;
  state.sel = null; state.selEnd = null; // the selection's staff index may not survive
  const ok = edit((score) => {
    const e = M.arrangeParts(score, rows.map((r) => ({ from: r.from, kind: r.kind, name: r.name })));
    if (e) return e;
    // sounds, by position in the new order
    let s = 0;
    for (const r of rows) {
      if (r.kind === "percussion") { // the built-in kit or an SFZ kit
        const e2 = M.setStaffSound(score, s, r.value.startsWith("u:") ? r.value.slice(2) : null);
        if (e2) return e2;
        s++; continue;
      }
      const err = r.value.startsWith("u:") ? M.setStaffSound(score, s, r.value.slice(2))
        : M.setStaffSound(score, s, null) || M.setStaffProgram(score, s, +r.value);
      if (err) return err;
      // keeps the sound: the written notes move (DESIGN §21)
      if (r.tr !== trValue(score.staves[s])) { const e2 = M.setStaffTranspose(score, s, r.tr.split(",").map(Number)); if (e2) return e2; }
      s += r.kind === "grand" ? 2 : 1;
    }
    return null;
  });
  if (ok) prefetch(state.score);
}

// ---------- your own sounds (DESIGN §18) ----------

function fillNoteSelect(sel, value) {
  sel.textContent = "";
  for (let m = 21; m <= 108; m++) sel.appendChild(new Option(noteName(m) + (m === 60 ? " (middle C)" : ""), m));
  sel.value = value;
}

async function listOwnSounds() {
  const list = $("us-list");
  const [own, sfz] = await Promise.all([usnd.listSounds(), usnd.listSfz()]); // read first, then fill in one go (calls can overlap)
  const items = own.map((u) => {
    const li = document.createElement("li"), name = document.createElement("span"), del = document.createElement("button");
    name.textContent = `${u.name} — recorded at ${noteName(u.root)}, plays ${noteName(u.low)}–${noteName(u.high)}`;
    del.type = "button"; del.className = "btn"; del.textContent = "Delete";
    del.onclick = async () => {
      if (!confirm(`Delete "${u.name}" from this browser? Parts using it will play their instrument instead.`)) return;
      await usnd.removeSound(u.id);
      forgetUserSound(u.id);
      listOwnSounds();
    };
    li.append(name, del);
    return li;
  });
  const packs = new Map();
  for (const u of sfz) { if (!packs.has(u.pack)) packs.set(u.pack, []); packs.get(u.pack).push(u); }
  for (const insts of packs.values()) {
    const li = document.createElement("li"), name = document.createElement("span"), del = document.createElement("button");
    const kind = insts[0].kind.toUpperCase(), what = kind === "SF2" ? "preset" : "program";
    name.textContent = insts.length > 4 ? `${insts[0].packName} (${kind}, ${insts.length} ${what}s)`
      : insts.map((u) => `${u.name} (${kind}, ${u.regions} region${u.regions === 1 ? "" : "s"}${u.drums ? `, ${u.drums} GM drums` : ""})`).join(" · ");
    del.type = "button"; del.className = "btn"; del.textContent = "Delete";
    del.onclick = async () => {
      const what = insts.length > 1 ? `"${insts[0].packName}" (${insts.length} instruments)` : `"${insts[0].name}"`;
      if (!confirm(`Delete ${what} from this browser? Parts using ${insts.length > 1 ? "them" : "it"} will play their instrument instead.`)) return;
      await usnd.removeSfz(insts[0].pack);
      insts.forEach((u) => forgetSfz(u.id));
      listOwnSounds();
    };
    li.append(name, del);
    items.push(li);
  }
  if (!items.length) { const li = document.createElement("li"); li.textContent = "No sounds yet."; items.push(li); }
  list.replaceChildren(...items);
}

// SFZ instruments from a folder, a zip, or loose files (DESIGN §45).
async function importSfz(input) {
  const say = (t) => { $("sfz-msg").textContent = t; };
  const picked = [...input.files];
  input.value = "";
  if (!picked.length) return;
  const size = picked.reduce((a, f) => a + f.size, 0), zips = picked.filter((f) => /\.zip$/i.test(f.name));
  const gb = (n) => `${n / 1024 ** 3} GB`;
  if (size > usnd.SFZ_MAX_BYTES) { say(`That's too big (the limit is ${gb(usnd.SFZ_MAX_BYTES)}).`); return; }
  if (picked.some((f) => /\.sf2$/i.test(f.name) && f.size > usnd.SFZ_MAX_ZIP)) { say(`That SoundFont is too big (the limit is ${gb(usnd.SFZ_MAX_ZIP)}).`); return; }
  if (zips.some((f) => f.size > usnd.SFZ_MAX_ZIP)) { say(`That zip is too big (the limit is ${gb(usnd.SFZ_MAX_ZIP)}). Unzip it and import the folder instead.`); return; }
  say("Reading…");
  // samples are read only when stored, one at a time; .sfz and #include files are read now
  const isText = (name, n) => !SFZ_SAMPLE.test(name) && n < 4 * 1024 * 1024;
  const files = [];
  try {
    for (const f of picked) {
      if (/\.zip$/i.test(f.name)) {
        const zip = new Uint8Array(await f.arrayBuffer()), names = [];
        const texts = fflate.unzipSync(zip, { filter: (z) => {
          if (z.name.endsWith("/") || z.name.startsWith("__MACOSX/")) return false;
          names.push(z.name);
          return isText(z.name, z.originalSize);
        } });
        for (const path of names) files.push(texts[path] ? { path, bytes: texts[path] } : { path, read: async () => fflate.unzipSync(zip, { filter: (z) => z.name === path })[path] });
      } else {
        const path = f.webkitRelativePath || f.name;
        files.push(isText(f.name, f.size) ? { path, bytes: new Uint8Array(await f.arrayBuffer()) } : { path, read: async () => new Uint8Array(await f.arrayBuffer()) });
      }
    }
  } catch { say("Couldn't read that zip."); return; }
  // SoundFonts: each is its own library
  const sf2s = files.filter((f) => /\.sf2$/i.test(f.path)), said = [];
  for (const f of sf2s) {
    try {
      const bytes = f.bytes || await f.read(), lib = f.path.split("/").pop().replace(/\.sf2$/i, "");
      say(`Reading ${lib}…`);
      const parsed = parseSf2(bytes), set = sf2Set(bytes, parsed);
      if (!set.instruments.length) { said.push(`${lib}: no presets with samples.`); continue; }
      await usnd.addSfz(set, parsed.name || lib, { onProgress: (k, n) => say(`Storing ${lib} samples… ${k} of ${n}`) });
      const note = sfzNote(set.instruments[0].report);
      said.push(`Added "${parsed.name || lib}" (${set.instruments.length} preset${set.instruments.length > 1 ? "s" : ""}).${note ? " " + note[0].toUpperCase() + note.slice(1) + "." : ""}`);
    } catch (e) { said.push(e.name === "QuotaExceededError" ? "Not added: this browser ran out of storage space for it." : `Not added: ${e.message || e}.`); }
  }
  if (sf2s.length && !files.some((f) => /\.sfz$/i.test(f.path))) { say(said.join(" ") + " Pick a preset for a part in the Instruments list."); listOwnSounds(); return; }
  const first = picked[0], sfzFile = files.find((f) => /\.sfz$/i.test(f.path));
  const name = (first.webkitRelativePath ? first.webkitRelativePath.split("/")[0] : /\.zip$/i.test(first.name) ? first.name : sfzFile?.path.split("/").pop() || "SFZ").replace(/\.(zip|sfz)$/i, "");
  let added;
  try { added = await usnd.addSfz(collectSfz(files), name, { onProgress: (k, n) => say(`Storing samples… ${k} of ${n}`) }); }
  catch (e) {
    say(/sfz|samples/i.test(e.message) ? `Not added: ${e.message.toLowerCase()}.`
      : e.name === "QuotaExceededError" ? "Not added: this browser ran out of storage space for it. Deleting other sounds or freeing disk space may help."
        : "Couldn't store it (browser storage may be full or blocked).");
    return;
  }
  say(said.join(" ") + (said.length ? " " : "") + added.instruments.map((i) => {
    const note = sfzNote(i.report);
    return `Added "${i.name}" (${i.report.regions} region${i.report.regions === 1 ? "" : "s"}${i.report.drums ? `, ${i.report.drums} GM drums` : ""}).${note ? " " + note[0].toUpperCase() + note.slice(1) + "." : ""}`;
  }).join(" ") + " Pick one for a part in the Instruments list.");
  listOwnSounds();
}

function openOwnSounds() {
  fillNoteSelect($("us-root"), 60); fillNoteSelect($("us-low"), 36); fillNoteSelect($("us-high"), 84);
  $("us-file").value = ""; $("us-name").value = "";
  const msg = $("us-msg");
  msg.dataset.text ||= msg.textContent;
  msg.textContent = msg.dataset.text;
  $("sfz-msg").textContent = "";
  listOwnSounds();
  $("usounds").showModal();
}

async function addOwnSound() {
  const say = (t) => { $("us-msg").textContent = t; };
  const file = $("us-file").files[0];
  if (!file) { say("Choose an audio file first."); return; }
  if (file.size > usnd.MAX_BYTES) { say(`That file is too big (the limit is ${usnd.MAX_BYTES / 1048576} MB).`); return; }
  const bytes = await file.arrayBuffer();
  try { await usnd.checkAudio(bytes); } catch { say("This browser can't play that file. Try WAV, MP3 or OGG."); return; }
  const name = $("us-name").value.trim() || file.name.replace(/\.[^.]+$/, "") || "Sound";
  try {
    await usnd.addSound(bytes, file.type, { name, root: +$("us-root").value, low: +$("us-low").value, high: +$("us-high").value });
  } catch { say("Couldn't store the sound (browser storage may be full or blocked)."); return; }
  say(`Added "${name}". Pick it for a part in the Instruments list.`);
  $("us-file").value = ""; $("us-name").value = "";
  listOwnSounds();
}

// ---------- drum sound (DESIGN §27) ----------

function openDrum() {
  const s = state.sel;
  if (!s || !M.isPerc(state.score.staves[s.staff])) { message("Select notes in a drum part first", true); return; }
  const pick = $("drum-pick");
  if (!pick.options.length) for (const d of DRUMS.values()) pick.appendChild(new Option(`${d.name} (${d.n})`, d.n));
  const top = selEvent()?.pitches.slice(-1)[0];
  if (top) pick.value = top.drum;
  $("drum").returnValue = "";
  $("drum").showModal();
}

function closeDrum() {
  if ($("drum").returnValue !== "ok" || !state.sel) return;
  const s = state.sel, n = +$("drum-pick").value, r = range().filter((p) => lb(s.staff)[p.bar][p.idx].pitches.length);
  if (!r.length) { message("Rests have no drum", true); return; }
  if (edit((sc) => { for (const p of r) { const e = M.setDrum(sc, s.staff, p.bar, p.idx, n); if (e) return e; } return null; })) hear(selEvent());
}

// ---------- tuplets (DESIGN §14.4) ----------

function openTuplet() {
  const has = !!state.sel;
  $("t-ratio").value = state.lastTup.join(":");
  $("tuplet-ok").textContent = has ? "Apply to selection" : "Use for next notes";
  $("tuplet").returnValue = "";
  $("tuplet").showModal();
}

// Score ▸ Transpose… (DESIGN §38): the whole score by an interval, up or down, plus octaves.
function openTranspose() {
  if (!$("x-int").options.length) { M.INTERVALS.forEach(([name], k) => $("x-int").add(new Option(name, k))); $("x-int").value = "2"; }
  $("transpose").returnValue = "";
  $("transpose").showModal();
}
function closeTranspose() {
  if ($("transpose").returnValue !== "ok") return;
  const [name, c0, d0] = M.INTERVALS[+$("x-int").value], o = +$("x-oct").value, dir = +$("x-dir").value;
  if (edit((sc) => M.transposeScore(sc, dir * (c0 + 12 * o), dir * (d0 + 7 * o))))
    message(`Transposed ${dir > 0 ? "up" : "down"} ${/^[AEIO]/.test(name) ? "an" : "a"} ${name.toLowerCase()}${o ? ` and ${o} octave${o > 1 ? "s" : ""}` : ""}`);
}

function closeTuplet() {
  if ($("tuplet").returnValue !== "ok") return;
  const tup = M.parseTuplet($("t-ratio").value);
  if (!tup) { message(`"${$("t-ratio").value}" isn't a group: type it as 5:3 (5 notes in the space of 3)`, true); return; }
  state.lastTup = tup;
  if (state.sel) { tupletSel(tup); return; }
  state.armed.tup = tup;
  updatePalette(); updateStatus();
  if (!M.tupletOk(state.armed.dur, state.armed.dots, tup)) message(`A ${tup[0]}:${tup[1]} tuplet doesn't fit that note value`, true);
}

// Set (or with null, remove) a tuplet ratio on every selected event, all or nothing.
function tupletSel(tup) {
  const s = state.sel;
  if (!s) { message("Select notes first", true); return; }
  const r = range();
  edit((sc) => {
    for (const p of r) { const e = M.setTuplet(sc, s.staff, p.bar, p.idx, tup); if (e) return e; }
    // a group cut short mid-bar can't be written to a file correctly (DESIGN §14.4)
    for (const b of new Set(r.map((p) => p.bar))) {
      const bar = sc.staves[s.staff].bars[b];
      if (M.tupletRuns(bar).some((run) => run.ticks % run.unit && run.idx[run.idx.length - 1] !== bar.length - 1))
        return tup ? `Select a whole group: ${tup[0]} notes of the same value, or the same total length` : "That would leave part of a tuplet group";
    }
    return null;
  });
}

// ---------- key / time change at a bar (DESIGN §11.3) ----------

function openAttrs() {
  const b = state.caret.bar, sc = state.score;
  const at = M.attrsAt(sc, b);
  const m = sc.measures[b];
  $("attrs-head").textContent = `Key and time from bar ${M.barNumber(state.score, b)}`;
  $("a-key").value = at.key;
  $("a-key").previousElementSibling.textContent = sc.staves.some((st) => st.transpose) ? "Key (concert)" : "Key";
  $("a-time").value = M.timeLabel(at);
  $("attrs-remove").hidden = b === 0 || (m.key === undefined && !m.time);
  $("attrs").returnValue = "";
  $("attrs").showModal();
}

function closeAttrs() {
  const how = $("attrs").returnValue, b = state.caret.bar;
  if (how === "remove") edit((sc) => M.clearAttrs(sc, b));
  else if (how === "ok") {
    const t = M.parseTime($("a-time").value);
    if (!t) { message(`"${$("a-time").value}" isn't a time signature (try 7/8, 5/4, C or C|)`, true); return; }
    const changed = M.timeLabel(t) !== M.timeLabel(M.attrsAt(state.score, b));
    // only pass time when it changes, so a key change never trips the bar-fit check
    edit((sc) => M.setAttrs(sc, b, changed ? { key: +$("a-key").value, ...t } : { key: +$("a-key").value }));
  }
}

// A one-line question in a dialog (window.prompt is blocked in some embedded browsers).
// Resolves to the text, or null when cancelled.
function ask(head, label, value) {
  const d = $("ask");
  if (d.open) return Promise.resolve(null); // one question at a time
  $("ask-head").textContent = head; $("ask-label").textContent = label; $("ask-in").value = value;
  d.returnValue = "";
  d.showModal();
  $("ask-in").select();
  return new Promise((res) => d.addEventListener("close", () => res(d.returnValue === "ok" ? $("ask-in").value : null), { once: true }));
}

// ---------- repeats and navigation (DESIGN §28) ----------
// Marks go on the caret bar, like the rest of the Score menu; an ending covers the selected range
// of bars (or the caret bar).

const repBar = () => state.caret.bar;
// Choosing a mark the bar already has removes it; the menu shows a ✓ on the ones it has.
function barMark(k, val) {
  const b = repBar(), m = state.score.measures[b], on = val === true ? !m[k] : m[k] !== val;
  const name = k === "jump" ? M.JUMPS[val] : $("r-" + k).dataset.label || $("r-" + k).textContent;
  if (edit((sc) => M.setBarMark(sc, b, k, on && val))) message(`${on ? "" : "Removed: "}${name} at bar ${M.barNumber(state.score, b)}`);
}
const REP_KEYS = [...M.BAR_FLAGS, "repEnd", "jump", "volta"];
const hasRepeats = () => REP_KEYS.some((k) => state.score.measures[repBar()]?.[k] !== undefined);
// The bars of the ending the caret bar is in (an ending can span several bars).
function endingRun(b) {
  const ms = state.score.measures, v = ms[b].volta;
  let a = b, z = b;
  while (a > 0 && M.sameVolta(ms[a - 1].volta, v)) a--;
  while (z + 1 < ms.length && M.sameVolta(ms[z + 1].volta, v)) z++;
  return [a, z];
}
function clearRepeats() {
  const b = repBar(), [a, z] = state.score.measures[b].volta ? endingRun(b) : [b, b];
  if (edit((sc) => { for (const k of REP_KEYS.slice(0, -1)) M.setBarMark(sc, b, k, false); return M.setVolta(sc, a, z, null); }))
    message(`Repeat marks removed from bar ${M.barNumber(state.score, b)}`);
}
// text above a note and rehearsal marks (DESIGN §30): empty removes
async function noteText() {
  const s = state.sel, ev = selEvent();
  if (!ev) { message("Select a note or rest first", true); return; }
  const v = await ask(`Text above bar ${M.barNumber(state.score, s.bar)}`, "Text, such as dolce or pizz. (empty to remove)", ev.text || "");
  if (v === null) return;
  edit((sc) => M.setText(sc.staves[s.staff].bars[s.bar][s.idx], v)); // inside edit, bars is the current layer
}
// Chord symbol over the selected note or rest (DESIGN §38): typed as Cm7, Bb7, F#m7b5, C/E.
async function chordSymbol() {
  const s = state.sel, ev = selEvent();
  if (!ev) { message("Select a note or rest first", true); return; }
  const t = concertOf(s.staff), move = (h, k) => { const e = { pitches: [], harm: h }; M.shiftEvent(e, k * t[0], k * t[1]); return e.harm; };
  const seen = ev.harm && t ? move(ev.harm, 1) : ev.harm; // in concert view, as it sounds
  const now = seen ? M.chordText(seen).replace(/𝄫/g, "bb").replace(/𝄪/g, "##").replace(/♭/g, "b").replace(/♯/g, "#") : "";
  const v = await ask(`Chord symbol, bar ${M.barNumber(state.score, s.bar)}`, "Such as C, Am7, Bb7, F#m7b5 or C/E (empty to remove)", now);
  if (v === null) return;
  let h = v.trim() ? M.parseChord(v) : null;
  if (v.trim() && !h) { message(`"${v.trim().slice(0, 20)}" isn't a chord symbol Coda can read`, true); return; }
  if (h && t) h = move(h, -1);
  edit((sc) => { const e = sc.staves[s.staff].bars[s.bar][s.idx]; if (h) e.harm = h; else delete e.harm; return null; });
}
async function fingering() {
  const s = state.sel, ev = selEvent();
  if (!ev?.pitches.length) { message("Select a note first", true); return; }
  const now = ev.pitches.map((p) => p.finger || "-").join(" ").replace(/( -)+$/, "");
  const v = await ask("Fingering", ev.pitches.length > 1 ? "Fingers from the lowest note up, e.g. 1 3 5 (empty to remove)" : "Finger 0–5, or a change such as 3-1 (empty to remove)", now === "-" ? "" : now);
  if (v === null) return;
  edit((sc) => M.setFingers(sc.staves[s.staff].bars[s.bar][s.idx], v));
}
async function rehearsal() {
  const b = repBar(), sc = state.score;
  const v = await ask(`Rehearsal mark at bar ${M.barNumber(state.score, b)}`, `Up to ${M.MAX_REHEARSAL} letters or digits (empty to remove)`, sc.measures[b].rehearsal || M.nextRehearsal(sc, b));
  if (v === null) return;
  edit((x) => M.setRehearsal(x, b, v));
}
// tempo changes (DESIGN §29): empty, or the tempo before, removes the change
async function tempoFrom() {
  const b = repBar(), sc = state.score;
  const v = await ask(`Tempo from bar ${M.barNumber(state.score, b)}`, "Quarter notes a minute (20–400)" + (b ? "; empty for no change" : ""), M.tempoAt(sc, b));
  if (v === null) return;
  const bpm = v.trim() === "" && b ? M.tempoAt(sc, b - 1) : +v;
  if (!M.okBpm(bpm)) { message("A tempo is a whole number from 20 to 400", true); return; }
  if (edit((s) => M.setTempo(s, b, bpm))) message(`Tempo ${bpm} from bar ${M.barNumber(state.score, b)}`);
}
// Notes ▸ Beams and cue notes (DESIGN §41)
function setBeam(kind) {
  const r = range();
  if (!r.length) { message("Select notes first", true); return; }
  eachSel((sc, s, p, e) => { if (kind) e.beam = kind; else delete e.beam; return null; });
  message(kind === "break" ? "Beam broken before the selected note" : kind === "join" ? "Beamed to the note before" : "Beamed as usual");
}
function toggleCue() {
  const r = range();
  if (!r.length) { message("Select notes first", true); return; }
  const on = !r.every((p) => lb(state.sel.staff)[p.bar][p.idx].cue);
  eachSel((sc, s, p, e) => { if (on) e.cue = true; else delete e.cue; return null; });
  message(on ? "Cue notes: drawn small, not played" : "Normal notes");
}

// Edit ▸ Go to bar… (DESIGN §41): by the printed number, so a pickup is bar 0
async function goToBar() {
  const sc = state.score, first = M.barNumber(sc, 0), last = M.barNumber(sc, sc.measures.length - 1);
  const v = await ask("Go to bar", `Bar number (${first}–${last})`, String(M.barNumber(sc, state.caret.bar)));
  if (v === null) return;
  const b = +v.trim() - first;
  if (!Number.isInteger(b) || b < 0 || b >= sc.measures.length) { message(`There's no bar ${v.trim().slice(0, 10)}`, true); return; }
  state.sel = null; state.selEnd = null;
  state.caret = { staff: state.caret.staff, bar: b };
  refresh();
  $("caret-hl").scrollIntoView({ block: "center", behavior: "smooth" });
}

// Score ▸ Breaks (DESIGN §41): a new line or page from the caret's bar
function setBreak(kind) {
  const b = repBar();
  if (edit((sc) => M.setBreak(sc, b, kind))) message(kind ? `${M.BREAKS[kind]} before bar ${M.barNumber(state.score, b)}` : "Break removed");
}

// rit., accel. and a tempo on a bar; swing for the score (DESIGN §39)
function setRamp(kind) {
  const b = repBar();
  if (edit((sc) => M.setRamp(sc, b, kind))) message(kind ? `${M.RAMPS[kind]} from bar ${M.barNumber(state.score, b)}` : "Removed");
}
function setSwing(k) {
  const w = M.SWINGS[k][1];
  if (edit((sc) => { if (w) sc.swing = [...w]; else delete sc.swing; return null; })) message(w ? `Swing ${w[0]}:${w[1]}: eighth notes play long-short` : "Swing off: eighth notes play evenly");
}
function showSwing() {
  M.SWINGS.forEach(([, w], k) => { const on = String(w) === String(state.score.swing ?? null); $("sw-" + k).setAttribute("aria-checked", on); $("sw-" + k).dataset.label ||= $("sw-" + k).textContent; $("sw-" + k).textContent = (on ? "✓ " : "") + $("sw-" + k).dataset.label; });
}

// short bars (DESIGN §33): a pickup, or the bar that completes it at the end
async function barLength() {
  const b = repBar(), sc = state.score, { time } = M.attrsAt(sc, b), beat = 1920 / time[1];
  const v = await ask(`Length of bar ${M.barNumber(state.score, b)}`, `Beats, counting in the time signature's ${time[0]}/${time[1]} (empty for a full bar)`, M.barLen(sc, b) / beat);
  if (v === null) return;
  const n = v.trim() === "" ? time[0] : +v;
  if (!(Math.round(n * beat) >= 60) || n > time[0]) { message(`A bar holds from a part of a beat up to ${time[0]} beats`, true); return; }
  if (edit((s) => M.setBarLen(s, b, Math.round(n * beat)))) message(n < time[0] ? `Bar ${M.barNumber(state.score, b)} is ${n} beat${n === 1 ? "" : "s"} long` : `Bar ${M.barNumber(state.score, b)} is a full bar`);
}
async function repeatTimes() {
  const b = repBar(), v = await ask(`End repeat at bar ${M.barNumber(state.score, b)}`, `Times the section plays (2–${M.MAX_REPEAT})`, state.score.measures[b].repEnd || 3);
  if (v === null) return;
  if (!(+v >= 2 && +v <= M.MAX_REPEAT && Number.isInteger(+v))) { message(`Play a section 2 to ${M.MAX_REPEAT} times`, true); return; }
  edit((sc) => M.setBarMark(sc, b, "repEnd", +v));
}
async function ending(nums) {
  let a = state.sel && state.selEnd ? state.sel.bar : repBar(), z = state.sel && state.selEnd ? state.selEnd.bar : a;
  if (!nums && a === z && state.score.measures[a].volta) [a, z] = endingRun(a); // remove the whole ending
  if (nums === "?") {
    const v = await ask("Ending", "Numbers, such as 1, 2 or 1-3", state.score.measures[a].volta?.join(", ") || "1, 2");
    if (v === null) return;
    nums = M.parseVolta(v);
    if (!nums) { message(`Type ending numbers from 1 to ${M.MAX_REPEAT}, such as 1, 2`, true); return; }
  }
  if (edit((sc) => M.setVolta(sc, a, z, nums))) message(nums ? `Ending ${M.voltaLabel(nums)} over bar${a === z ? ` ${a + 1}` : `s ${Math.min(a, z) + 1}–${Math.max(a, z) + 1}`}` : "Ending removed");
}

// ---------- commands (DESIGN §14.1) ----------
// One table for the menu bar, the context menu and modifier shortcuts, keyed by menu item id.

const hasSel = () => !!state.sel;
const CMD = {
  "b-new": { run: () => openSetup(true) },
  "b-open": { run: () => $("file").click() },
  "b-lib": { run: () => openLibrary() },
  "b-transcribe": { run: () => openTranscribe() },
  "b-save": { run: () => saveFile() },
  "x-pdf": { run: () => { if (leftOut()) message("Print and PDF show every part; tracks that are off only leave playback and exports."); window.print(); } },
  "b-print": { run: () => window.print() },
  "m-tracks": { run: () => openTracks() },
  ...Object.fromEntries(["x-musicxml", "x-mxl", "x-mscz", "x-midi", "x-wav", "x-stems", "x-mp3", "x-audio"].map((id) => [id, { run: () => exportAs(id), on: () => !exporting && (id !== "x-audio" || !!recordType()) }])),
  "b-undo": { run: () => undo(), on: () => state.undo.length > 0 },
  "b-redo": { run: () => redo(), on: () => state.redo.length > 0 },
  "m-cut": { run: () => copySel(true), on: hasSel },
  "m-copy": { run: () => copySel(false), on: hasSel },
  "m-paste": { run: () => paste(), on: () => !!state.clip },
  "m-delete": { run: () => deleteSel(), on: hasSel },
  "m-zoomin": { run: () => setZoom(zoom * 1.2) },
  "m-zoomout": { run: () => setZoom(zoom / 1.2) },
  "m-zoom1": { run: () => setZoom(1) },
  "m-goto": { run: () => goToBar() },
  "m-midi": { run: () => toggleMidi() },
  "n-beamBreak": { run: () => setBeam("break"), on: hasSel },
  "n-beamJoin": { run: () => setBeam("join"), on: hasSel },
  "n-beamAuto": { run: () => setBeam(null), on: hasSel },
  "n-cue": { run: () => toggleCue(), on: hasSel },
  ...Object.fromEntries(["line", "page"].map((k) => ["k-" + k, { run: () => setBreak(k), on: () => repBar() > 0 }])),
  "k-none": { run: () => setBreak(null), on: () => !!state.score.measures[repBar()]?.brk },
  "p-play": { run: () => startPlay() },
  "p-stop": { run: () => stopPlay() },
  ...Object.fromEntries(PLAY_OPTS.map((k) => ["p-" + k, { run: () => togglePlayOpt(k) }])),
  "m-mmr": { run: () => { // a view preference of this browser (DESIGN §41)
    playOpts.mmr = !playOpts.mmr;
    try { localStorage.setItem(PREFIX + "play", JSON.stringify(playOpts)); } catch { /* blocked */ }
    showPlayOpts();
    refresh();
  } },
  "m-concert": { run: () => { // a view, not part of the score or undo (DESIGN §38)
    state.concert = !state.concert;
    $("m-concert").setAttribute("aria-checked", state.concert);
    $("m-concert").textContent = (state.concert ? "✓ " : "") + "Concert pitch";
    refresh();
    message(state.concert ? "Showing concert pitch: transposing parts as they sound" : "Showing transposing parts as written");
  } },
  "n-selall": { run: () => selectAll() },
  "n-up": { run: () => transposeSel(1), on: hasSel },
  "n-down": { run: () => transposeSel(-1), on: hasSel },
  "n-octup": { run: () => transposeSel(7), on: hasSel },
  "n-octdown": { run: () => transposeSel(-7), on: hasSel },
  "n-tie": { run: () => tie(), on: hasSel },
  "n-gliss": { run: () => glide(), on: hasSel },
  "n-dsharp": { run: () => accidental(2) },
  "n-dflat": { run: () => accidental(-2) },
  ...Object.fromEntries(M.MARKS.map((m) => ["n-" + m, { run: () => mark(m), on: hasSel }])),
  ...Object.fromEntries(M.DYNS.map((d) => ["d-" + d, { run: () => dynamic(d), on: hasSel }])),
  "d-none": { run: () => dynamic(null), on: hasSel },
  "n-slur": { run: () => span("slur", true), on: hasSel },
  "n-lyrics": { run: () => openLyrics(), on: hasSel },
  "n-grace": { run: () => graceMode(!state.armed.grace) },
  "n-nograce": { run: () => clearGrace(), on: hasSel },
  "n-cresc": { run: () => span("hp", "<"), on: hasSel },
  "n-dim": { run: () => span("hp", ">"), on: hasSel },
  ...Object.fromEntries(Object.keys(M.OTT_SHIFT).map((o) => ["n-" + o, { run: () => span("ott", o), on: hasSel }])),
  "n-ped": { run: () => span("ped", true), on: hasSel },
  "n-layer1": { run: () => setLayer(0) },
  "n-layer2": { run: () => setLayer(1) },
  "n-layer3": { run: () => setLayer(2) },
  "n-layer4": { run: () => setLayer(3) },
  "n-tuplet": { run: () => openTuplet() },
  "n-drum": { run: () => openDrum(), on: () => hasSel() && M.isPerc(state.score.staves[state.sel.staff]) },
  ...Object.fromEntries([["n-drumup", 1], ["n-drumdown", -1]].map(([id, d]) => [id, { run: () => moveDrums(d), on: () => hasSel() && M.isPerc(state.score.staves[state.sel.staff]) }])),
  "n-untup": { run: () => tupletSel(null), on: () => range().some((p) => lb(state.sel.staff)[p.bar][p.idx].tup) },
  ...Object.fromEntries(M.CLEFS.map((c) => ["c-" + c, { run: () => edit((sc) => M.setClef(sc, state.caret.staff, state.caret.bar, c)) }])),
  "b-addbar": { run: () => edit((sc) => { M.addMeasure(sc, state.caret.bar); state.caret.bar++; return null; }) },
  "b-delbar": { run: () => {
    const b = state.caret.bar;
    const has = state.score.staves.some((s) => M.allLayers(s).some((bars) => bars[b].length));
    if (has && !confirm(`Delete bar ${M.barNumber(state.score, b)} and its notes?`)) return;
    edit((sc) => M.deleteMeasure(sc, b));
  }, on: () => state.score.measures.length > 1 },
  "b-attrs": { run: () => openAttrs() },
  ...Object.fromEntries(M.BAR_FLAGS.map((k) => ["r-" + k, { run: () => barMark(k, true), checked: () => !!state.score.measures[repBar()][k] }])),
  "r-repEnd": { run: () => barMark("repEnd", 2), checked: () => state.score.measures[repBar()].repEnd === 2 },
  "r-times": { run: () => repeatTimes(), checked: () => state.score.measures[repBar()].repEnd > 2 },
  "r-clear": { run: () => clearRepeats(), on: hasRepeats },
  "b-tempo": { run: () => tempoFrom() },
  ...Object.fromEntries(["rit", "accel", "atempo"].map((k) => ["t-" + k, { run: () => setRamp(k) }])),
  "t-none": { run: () => setRamp(null), on: () => !!state.score.measures[repBar()]?.ramp },
  ...Object.fromEntries(M.SWINGS.map((_, k) => ["sw-" + k, { run: () => setSwing(k) }])),
  "b-len": { run: () => barLength() },
  "b-rehearsal": { run: () => rehearsal() },
  "n-text": { run: () => noteText(), on: hasSel },
  "n-chord": { run: () => chordSymbol(), on: hasSel },
  "b-transpose": { run: () => openTranspose() },
  "n-respell": { run: () => { const s = state.sel, r = range(); edit((sc) => M.respell(sc, s.staff, r.map((p) => ({ bar: p.bar, idx: p.idx })))); }, on: hasSel },
  "n-finger": { run: () => fingering(), on: hasSel },
  ...Object.fromEntries(Object.keys(M.JUMPS).map((j) => ["r-" + j, { run: () => barMark("jump", j), checked: () => state.score.measures[repBar()].jump === j }])),
  "r-volta1": { run: () => ending([1]), checked: () => state.score.measures[repBar()].volta?.join() === "1" },
  "r-volta2": { run: () => ending([2]), checked: () => state.score.measures[repBar()].volta?.join() === "2" },
  "r-volta": { run: () => ending("?"), checked: () => !!state.score.measures[repBar()].volta && !["1", "2"].includes(state.score.measures[repBar()].volta.join()) },
  "r-novolta": { run: () => ending(null), on: () => !!state.score.measures[repBar()].volta },
  "m-details": { run: () => openSetup(false) },
  "m-instruments": { run: () => openInstruments() },
  "b-help": { run: () => $("help").showModal() },
  "m-about": { run: () => $("about").showModal() },
};

// "mod+Shift+Z" style names, from each menu item's data-short.
const SHORTS = {};
function setupCommands() {
  for (const [id, c] of Object.entries(CMD)) $(id).onclick = () => c.run();
  for (const b of document.querySelectorAll('#menubar [data-short^="mod+"]')) SHORTS[b.dataset.short.toUpperCase()] = b.id;
}

// Run the command bound to a modifier shortcut. True when one ran.
function runShortcut(e) {
  const id = SHORTS[("mod+" + (e.shiftKey ? "Shift+" : "") + e.key).toUpperCase()];
  const c = id && CMD[id];
  if (!c || (c.on && !c.on())) return false;
  e.preventDefault();
  c.run();
  return true;
}

function enableItems(list) {
  for (const b of list.querySelectorAll("button")) {
    const c = CMD[b.dataset.cmd || b.id];
    b.disabled = !!(c && c.on && !c.on());
    if (c?.checked) { // a mark this bar has: ✓, and choosing it again removes it
      b.dataset.label ||= b.textContent;
      const on = c.checked();
      b.setAttribute("role", "menuitemcheckbox"); b.setAttribute("aria-checked", on);
      b.textContent = (on ? "✓ " : "") + b.dataset.label;
    }
  }
}


function selectAll() {
  const s = state.sel ? state.sel.staff : state.caret.staff, sc = state.score;
  const v = state.layer, n = sc.measures.length;
  const first = M.nextEventPos(sc, s, 0, -1, v), last = M.prevEventPos(sc, s, n - 1, lb(s)[n - 1].length, v);
  if (!first) { message("This staff is empty", true); return; }
  state.sel = { staff: s, ...first };
  state.selEnd = last && (last.bar !== first.bar || last.idx !== first.idx) ? last : null;
  refresh();
}

// ---------- context menu (DESIGN §14.3) ----------

const CTX_NOTE = ["m-cut", "m-copy", "m-paste", "m-delete", "-", "n-up", "n-down", "n-tie", "n-tuplet", "n-untup", "n-drum", "-", "n-fermata", "n-staccato", "n-accent", "-", "b-attrs", "m-instruments"];
const CTX_STAFF = ["m-paste", "-", "b-addbar", "b-delbar", "-", "b-attrs", "m-instruments"];

function openCtx(x, y, ids) {
  closeMenus();
  const box = $("ctx");
  box.replaceChildren();
  for (const id of ids) {
    if (id === "-") { box.appendChild(document.createElement("hr")); continue; }
    const b = $(id).cloneNode(true); // same label and shortcut as the menu bar
    b.removeAttribute("id");
    b.dataset.cmd = id;
    b.onclick = () => { box.hidden = true; CMD[id].run(); };
    box.appendChild(b);
  }
  enableItems(box);
  box.hidden = false;
  box.style.left = Math.max(4, Math.min(x, innerWidth - box.offsetWidth - 4)) + "px";
  box.style.top = Math.max(4, Math.min(y, innerHeight - box.offsetHeight - 4)) + "px";
  box.querySelector("button:not(:disabled)")?.focus();
}

function onContext(e) {
  const L = locate(e);
  if (!L) return; // off the staves: the browser's own menu
  e.preventDefault();
  state.caret = { staff: L.staff, bar: L.bar };
  const idx = L.near ? L.near.idx : null;
  if (idx !== null && !(state.sel && state.sel.staff === L.staff && range().some((p) => p.bar === L.bar && p.idx === idx))) {
    state.sel = { staff: L.staff, bar: L.bar, idx };
    state.selEnd = null;
  }
  refresh();
  openCtx(e.clientX, e.clientY, withRepeats(idx !== null ? CTX_NOTE : CTX_STAFF));
}
// A bar with repeat marks: right-click can change or remove them (DESIGN §28).
function withRepeats(ids) {
  if (!hasRepeats()) return ids;
  const m = state.score.measures[repBar()];
  return [...ids, "-", ...(m.repEnd ? ["r-times"] : []), ...(m.volta ? ["r-volta"] : []), "r-clear"];
}

// Long-press on a touch screen opens the same menu. iOS never sends contextmenu for a held
// finger, so time it here; a finger that moves or lifts first is a tap or a scroll (DESIGN §43).
const press = { t: 0, x: 0, y: 0, fired: false };
function setupLongPress() {
  const systems = $("systems");
  const cancel = () => clearTimeout(press.t);
  systems.addEventListener("pointerdown", (e) => {
    press.fired = false;
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    const { clientX: x, clientY: y, target } = e;
    Object.assign(press, { x, y });
    clearTimeout(press.t);
    press.t = setTimeout(() => {
      press.fired = true;
      onContext({ target, clientX: x, clientY: y, preventDefault() {} });
    }, 500);
  });
  systems.addEventListener("pointermove", (e) => { if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancel(); });
  for (const t of ["pointerup", "pointercancel", "pointerleave"]) systems.addEventListener(t, cancel);
  // the lift after a long-press must not also enter a note
  $("sheet").addEventListener("click", (e) => { if (press.fired) { press.fired = false; e.stopPropagation(); e.preventDefault(); } }, true);
}

// Shift+F10 or the Menu key: open it at the caret bar.
function ctxFromKeyboard() {
  const r = $("caret-hl").getBoundingClientRect();
  openCtx(r.left + 8, r.bottom, withRepeats(state.sel ? CTX_NOTE : CTX_STAFF));
}

function setupCtx() {
  const box = $("ctx");
  box.onkeydown = (e) => {
    const items = [...box.querySelectorAll("button:not(:disabled)")], at = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); box.hidden = true; }
  };
  $("systems").addEventListener("contextmenu", (e) => { clearTimeout(press.t); onContext(e); });
  setupLongPress();
  addEventListener("scroll", () => (box.hidden = true), true);
  addEventListener("resize", () => (box.hidden = true));
}

// ---------- menu bar (DESIGN §13.1) ----------

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
// top-level lists only: a submenu is shown by CSS, never by the hidden attribute
const openMenu = () => document.querySelector("#menubar .menu > .mlist:not([hidden]), #ctx:not([hidden])");

function closeMenus(focusButton = false) {
  const list = openMenu();
  if (!list) return;
  if (list.id === "ctx") { list.hidden = true; return; }
  list.hidden = true;
  const mb = list.previousElementSibling;
  mb.setAttribute("aria-expanded", "false");
  if (focusButton) mb.focus();
}

function showMenu(mb, focusFirst) {
  closeMenus();
  const list = mb.nextElementSibling;
  enableItems(list);
  list.hidden = false;
  mb.setAttribute("aria-expanded", "true");
  if (focusFirst) list.querySelector("button:not(:disabled)")?.focus();
}

function setupMenus() {
  const bar = $("menubar"), mbs = [...bar.querySelectorAll(".mb")];
  // shortcut labels
  for (const b of bar.querySelectorAll("[data-short]")) {
    const k = document.createElement("kbd");
    k.textContent = b.dataset.short.replace("mod+", IS_MAC ? "⌘" : "Ctrl+").replace("Shift+", IS_MAC ? "⇧" : "Shift+");
    const label = document.createElement("span");
    label.textContent = b.textContent;
    b.replaceChildren(label, k);
  }
  mbs.forEach((mb, i) => {
    mb.onclick = () => (mb.getAttribute("aria-expanded") === "true" ? closeMenus() : showMenu(mb, false));
    mb.onmouseenter = () => { if (openMenu() && mb.getAttribute("aria-expanded") !== "true") showMenu(mb, false); };
    mb.onkeydown = (e) => {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") { e.preventDefault(); showMenu(mb, true); }
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); mbs[(i + (e.key === "ArrowRight" ? 1 : mbs.length - 1)) % mbs.length].focus(); }
    };
    const list = mb.nextElementSibling;
    list.onkeydown = (e) => {
      // arrows move within the submenu while focus is in it, else among the top-level items
      const sub = document.activeElement?.closest(".sub");
      const inSub = document.activeElement?.closest(".submenu");
      const items = [...(inSub || list).querySelectorAll("button:not(:disabled):not([hidden])")].filter((b) => inSub || !b.closest(".submenu"));
      const at = items.indexOf(document.activeElement);
      if (e.key === "ArrowRight" && document.activeElement?.matches("[aria-haspopup]")) {
        e.preventDefault(); sub.querySelector(".submenu button:not(:disabled):not([hidden])")?.focus(); return;
      }
      if (e.key === "ArrowLeft" && sub && document.activeElement.closest(".submenu")) {
        e.preventDefault(); sub.querySelector("[aria-haspopup]").focus(); return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        showMenu(mbs[(i + (e.key === "ArrowRight" ? 1 : mbs.length - 1)) % mbs.length], true);
      } else if (e.key === "Escape") { e.preventDefault(); closeMenus(true); }
      else if (e.key === "Tab") closeMenus();
    };
    // after an item's own onclick runs: close, and take focus off the menu so Space plays again
    list.addEventListener("click", (e) => {
      const h = e.target.closest(".subhead");
      if (h) { h.focus(); return; } // a tap opens a submenu: Safari doesn't focus a tapped button (DESIGN §42)
      if (!e.target.closest("button") || e.target.closest("[aria-haspopup]")) return;
      closeMenus();
      if (document.activeElement?.closest?.("#menubar")) document.activeElement.blur();
    });
  });
  // capture pointerdown: the Selection tool cancels pointerdown, which would swallow mousedown
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#menubar, #ctx")) closeMenus(); }, true);
}

// View zoom: the sheet's width; the SVGs scale with it and clicks map through their real size.
let zoom = 1;
function setZoom(z) {
  zoom = Math.max(0.5, Math.min(2.5, Math.round(z * 100) / 100));
  const sh = $("sheet");
  if (zoom === 1) { sh.style.width = ""; sh.style.maxWidth = ""; }
  else { sh.style.width = 1100 * zoom + "px"; sh.style.maxWidth = "none"; }
  drawCaret();
  message(`Zoom ${Math.round(zoom * 100)}%`);
}

// ---------- score library dialog (DESIGN §12) ----------

function openLibrary() {
  const ul = $("lib-list");
  ul.replaceChildren();
  let entries = [];
  try { entries = store.list(localStorage, PREFIX); } catch { /* blocked */ }
  if (!entries.length) {
    const li = document.createElement("li");
    li.textContent = "No scores saved in this browser yet.";
    ul.appendChild(li);
  }
  for (const e of entries) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = e.ok ? e.title : "Unreadable score";
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = e.ok
      ? [e.composer, `${e.bars} bar${e.bars === 1 ? "" : "s"}`, new Date(e.modified).toLocaleString(), e.id === state.docId ? "open now" : ""].filter(Boolean).join(" · ")
      : "This entry is damaged and can only be deleted.";
    info.append(name, meta);
    const btns = document.createElement("div");
    const btn = (label, fn) => { const b = document.createElement("button"); b.className = "btn"; b.type = "button"; b.textContent = label; b.onclick = fn; btns.appendChild(b); };
    if (e.ok && e.id !== state.docId) btn("Open", () => libOpen(e.id));
    if (e.ok) btn("Duplicate", () => libDuplicate(e.id));
    btn("Delete", () => libDelete(e));
    li.append(info, btns);
    ul.appendChild(li);
  }
  if (!$("library").open) $("library").showModal();
}

function libOpen(id) {
  const sc = store.load(localStorage, PREFIX, id);
  if (!sc) { message("That score couldn't be read", true); return; }
  $("library").close();
  replaceScore(sc, { id, save: false });
}

function libDuplicate(id) {
  const sc = store.load(localStorage, PREFIX, id);
  if (!sc) return;
  sc.title = (sc.title || "Untitled") + " (copy)";
  if (!store.save(localStorage, PREFIX, store.newId(), sc)) message("Couldn't save the copy (storage full?)", true);
  openLibrary();
}

function libDelete(e) {
  if (!confirm(`Delete “${e.ok ? e.title : "Unreadable score"}” from this browser? This can't be undone.`)) return;
  store.remove(localStorage, PREFIX, e.id);
  if (e.id === state.docId) {
    const next = store.list(localStorage, PREFIX).find((x) => x.ok);
    const sc = next && store.load(localStorage, PREFIX, next.id);
    if (sc) replaceScore(sc, { id: next.id, save: false });
    else replaceScore(M.newScore({ bars: 16 }), { save: false });
  }
  openLibrary();
}

// ---------- files (implemented in src/io, Phase 3+) ----------

const fileBase = () => (state.score.title || "score").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 100);

// ---------- export (DESIGN §19) ----------
// id -> how to make the file. `note` is said after saving, for formats that leave things out.
const EXPORTS = {
  "x-musicxml": { ext: "musicxml", mime: "application/vnd.recordare.musicxml+xml", make: async () => (await import("./io/musicxml.js")).exportMusicXML(exportScore()) },
  "x-mxl": { ext: "mxl", mime: "application/vnd.recordare.musicxml", make: async () => (await import("./io/musicxml.js")).exportMXL(exportScore()) },
  "x-mscz": { ext: "mscz", mime: "application/zip", make: async () => (await import("./io/mscz.js")).exportMSCZ(exportScore()) },
  "x-midi": { ext: "mid", mime: "audio/midi", make: async () => (await import("./io/midi.js")).exportMIDI(exportScore()),
    note: "MIDI keeps notes, tempo, key, time and instruments; note spellings, marks and layers are not kept." },
  "x-wav": { ext: "wav", mime: "audio/wav", audio: true, make: async () => wavBytes((await audioBuffer()).buffer) },
  "x-stems": { ext: "zip", suffix: " stems", mime: "application/zip", audio: true, make: async () => {
    const { stemsZip } = await import("./stems.js");
    const r = await stemsZip(state.score, (t) => message(t || "Rendering audio…", false, true));
    audioNote = [`${r.names.length} stem${r.names.length > 1 ? "s" : ""}: ${r.names.join(", ")}.`, r.status].filter(Boolean).join(" ");
    return r.zip;
  } },
  "x-mp3": { ext: "mp3", mime: "audio/mpeg", audio: true, make: async () => (await import("./mp3.js"))
    .mp3Blob((await audioBuffer()).buffer, (f) => message(`Encoding MP3… ${Math.round(f * 100)}%`, false, true)) },
  "x-audio": { audio: true, make: async () => {
    const { buffer } = await audioBuffer();
    return recordCompressed(buffer, (f) => message(`Recording audio… ${Math.round(f * 100)}% (it takes as long as the piece; Stop cancels)`, false, true));
  } },
};
let exporting = false, audioNote = "";
async function audioBuffer() {
  const r = await renderAudio(exportScore(), (t) => message(t || "Rendering audio…", false, true));
  audioNote = r.status;
  return r;
}

async function exportAs(id) {
  const x = EXPORTS[id];
  if (exporting) return;
  exporting = true; audioNote = "";
  if (x.audio) stopPlay();
  try {
    const data = await x.make();
    const ext = x.ext || { "audio/ogg": "ogg", "audio/webm": "webm", "audio/mp4": "m4a" }[data.type] || "audio";
    const name = `${fileBase()}${x.suffix || ""}.${ext}`;
    download(data instanceof Blob ? data : new Blob([data], { type: x.mime }), name);
    message([`Exported ${name}.`, leftOut(), x.note, audioNote].filter(Boolean).join(" "));
  } catch (e) {
    if (e.message === "Stopped") message("Export stopped");
    else { console.error(e); message("Export failed: " + (e.message || e), true); }
  } finally { exporting = false; }
}

async function saveFile() {
  try {
    const { exportMusicXML } = await import("./io/musicxml.js");
    const xml = exportMusicXML(state.score);
    const name = fileBase() + ".musicxml";
    download(new Blob([xml], { type: "application/vnd.recordare.musicxml+xml" }), name);
    message("Saved " + name);
  } catch (e) { console.error(e); message("Saving is not available yet", true); }
}

// ---------- transcribe audio (DESIGN §44) ----------
// One melody line from the microphone or an audio file, into a new score.

const AUDIO_EXT = /\.(wav|wave|mp3|m4a|aac|ogg|oga|opus|flac|aif|aiff|caf|webm|mp4|mov)$/i;
const isAudioFile = (f) => /^(audio|video)\//.test(f.type) || AUDIO_EXT.test(f.name);
const tr = { rec: null, file: null, busy: false };

function openTranscribe(file = null) {
  tr.file = file;
  $("tr-src").value = file ? "file" : "mic";
  $("tr-file").value = "";
  $("tr-tempo").value = "";
  trMode();
  if (file) $("tr-msg").textContent = `“${file.name}”: set the time and shortest note, then Transcribe.`;
  $("transcribe").showModal();
}

function trMode() {
  const mic = $("tr-src").value === "mic", click = $("tr-click").checked;
  document.querySelectorAll("#transcribe .tr-file").forEach((el) => (el.hidden = mic || !!tr.file));
  document.querySelectorAll("#transcribe .tr-mic").forEach((el) => (el.hidden = !mic));
  if (mic) $("tr-tempo").value = click ? $("tr-tempo").value || M.tempoAt(state.score, 0) : "";
  $("tr-tempo").required = mic && click;
  $("tr-go").textContent = mic ? "Record" : "Transcribe";
  $("tr-go").disabled = false;
  $("tr-meter").hidden = true;
  $("tr-msg").textContent = mic
    ? "Sing, whistle or play one melody line. Headphones keep the click out of the recording. Press Stop when you're done."
    : "Choose a recording of one melody line. Chords and backing tracks come out as their strongest note.";
}

const trOpts = () => ({
  time: $("tr-time").value.split("/").map(Number),
  grid: +$("tr-grid").value,
  bpm: +$("tr-tempo").value > 0 ? Math.max(30, Math.min(300, Math.round(+$("tr-tempo").value))) : null,
});

async function trGo() {
  if (tr.busy) return;
  const o = trOpts();
  if ($("tr-src").value === "file") {
    const file = tr.file || $("tr-file").files[0];
    if (!file) { $("tr-msg").textContent = "Choose an audio file first."; return; }
    tr.busy = true; $("tr-go").disabled = true;
    try {
      $("tr-msg").textContent = "Reading the file…";
      const a = await decodeFile(file);
      await trFinish(a, { ...o, origin: null, name: file.name.replace(/\.[^.]+$/, "") }, file.name);
    } catch (e) { trFail(e); }
    return;
  }
  if (tr.rec) { // second press: stop and transcribe
    const rec = tr.rec; tr.rec = null;
    tr.busy = true; $("tr-go").disabled = true; $("tr-meter").hidden = true;
    try { await trFinish(await rec.stop(), { ...o, name: "Recording" }, "Recording"); } catch (e) { trFail(e); }
    return;
  }
  const click = $("tr-click").checked;
  if (click && !o.bpm) { $("tr-msg").textContent = "Set a tempo for the click."; return; }
  try {
    stopPlay();
    const bar = $("tr-meter").firstElementChild;
    tr.rec = await startRecording({ bpm: o.bpm || 100, time: o.time, click,
      onLevel: (v) => (bar.style.width = Math.round(v * 100) + "%"),
      onTime: (t) => { if (!tr.busy) $("tr-msg").textContent = t < 0 ? `Count-in… ${Math.ceil(-t * o.bpm / 60)}` : `Recording ${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`; } });
    $("tr-meter").hidden = false;
    $("tr-go").textContent = "Stop";
    $("tr-src").disabled = true;
  } catch (e) { tr.rec = null; trFail(e); }
}

async function trFinish(a, opts, label) {
  $("tr-msg").textContent = "Listening for notes…";
  const { transcribe } = await import("./transcribe.js");
  const { score, report } = await transcribe(a.channels, a.sampleRate, {
    ...opts, origin: opts.origin ?? a.origin ?? null,
    onProgress: (p) => ($("tr-msg").textContent = `Listening for notes… ${Math.round(p * 100)}%`),
  });
  tr.busy = false;
  $("transcribe").close("done");
  replaceScore(score);
  prefetch(score);
  showReport(label, report);
}

function trFail(e) {
  console.error(e);
  tr.busy = false;
  $("tr-go").disabled = false;
  $("tr-src").disabled = false;
  if ($("tr-src").value === "mic") $("tr-go").textContent = "Record";
  $("tr-meter").hidden = true;
  $("tr-msg").textContent = e.message || String(e);
}

function closeTranscribe() {
  if (tr.rec) { tr.rec.cancel(); tr.rec = null; }
  tr.busy = false; tr.file = null;
  $("tr-src").disabled = false;
}

async function openFile(file) {
  if (!file) return;
  if (isAudioFile(file)) { openTranscribe(file); return; }
  try {
    const { openFile: open } = await import("./io/open.js");
    const { score, report } = await open(file);
    replaceScore(score);
    prefetch(score);
    showReport(file.name, report);
  } catch (e) {
    console.error(e);
    // a module that won't load is almost always old and new files mixed in the cache just after an update
    const stale = /dynamically imported module|Importing a module script failed|does not provide an export named/i.test(e.message);
    showReport(file.name, { error: stale ? "Part of Coda didn't load, probably because it was just updated. Reload the page and try again." : e.message || String(e) });
  }
  if (new URLSearchParams(location.search).has("debug") && /\.musx$/i.test(file.name)) debugMusx(file);
}

// ?debug: save the decoded EnigmaXML of a .musx file, for confirming the format (PLAN Phase 6).
async function debugMusx(file) {
  try {
    const { decodeMusx } = await import("./io/musx.js");
    const text = decodeMusx(new Uint8Array(await file.arrayBuffer()));
    download(new Blob([text], { type: "application/xml" }), file.name.replace(/\.musx$/i, "") + ".enigma.xml");
  } catch (e) { message("Debug decode failed: " + e.message, true); }
}

// Run from the iPad home screen there's no downloads bar, so hand the file to the share sheet
// (Save to Files, AirDrop, …). Elsewhere, or if sharing is refused, a plain download (DESIGN §43).
async function download(blob, name) {
  if (standalone() && navigator.canShare) {
    const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
    if (navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (e) { if (e.name === "AbortError") return; } // closed the sheet: nothing to save
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

// Home screen app (DESIGN §43): an offline copy of the page, and storage the browser won't clear.
function setupHomeScreen() {
  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* offline copy is optional */ });
  }
  if (standalone()) navigator.storage?.persist?.().catch(() => {});
}

function showReport(name, report) {
  const box = $("report"), head = $("report-head"), list = $("report-list");
  list.textContent = "";
  clearTimeout(showReport.t);
  if (report.error) {
    head.textContent = `Could not open “${name}”. ${report.error}`;
  } else {
    head.textContent = `Opened “${name}” (${report.format}) — ${report.notes} notes.`;
    for (const w of report.warnings || []) {
      const li = document.createElement("li");
      li.textContent = w;
      list.appendChild(li);
    }
    if (!(report.warnings || []).length) showReport.t = setTimeout(() => (box.style.display = "none"), 4000);
  }
  box.style.display = "block";
}

// ---------- wire up ----------

function init() {
  state.score = loadInitial();
  buildPalette();
  buildKeySelect("f-key");
  buildKeySelect("a-key");
  $("attrs").addEventListener("close", closeAttrs);
  $("attrs-cancel").onclick = () => $("attrs").close("cancel");
  $("attrs-remove").onclick = () => $("attrs").close("remove");
  $("title").onclick = $("composer").onclick = () => openSetup(false);
  $("setup").addEventListener("close", closeSetup);
  $("setup-cancel").onclick = () => $("setup").close("cancel");
  $("transcribe").addEventListener("close", closeTranscribe);
  $("tr-cancel").onclick = () => $("transcribe").close("cancel");
  $("tr-go").onclick = trGo;
  $("tr-src").onchange = $("tr-click").onchange = trMode;
  $("tr-file").onchange = () => { const f = $("tr-file").files[0]; if (f) $("tr-msg").textContent = `“${f.name}”: ready to transcribe.`; };
  $("file").onchange = (e) => { openFile(e.target.files[0]); e.target.value = ""; };
  $("b-play").onclick = startPlay;
  $("b-stop").onclick = stopPlay;
  $("instruments").addEventListener("close", closeInstruments);
  $("inst-cancel").onclick = () => $("instruments").close("cancel");
  $("inst-own").onclick = () => openOwnSounds();
  $("inst-add").onclick = () => addPartRow();
  $("us-add").onclick = () => addOwnSound();
  $("sfz-dir").onchange = (e) => importSfz(e.target);
  $("sfz-zip").onchange = (e) => importSfz(e.target);
  $("sfz-dir-b").onclick = () => $("sfz-dir").click();
  $("sfz-zip-b").onclick = () => $("sfz-zip").click();
  $("usounds").addEventListener("close", () => fillOwnSounds());
  fillSounds($("f-sound"), 0);
  $("f-preset").onchange = (e) => { $("f-sound").value = e.target.value === "drums" ? "drums" : e.target.value === "satb" ? 52 : 0; };
  $("f-sound").onchange = (e) => { // Drum kit in the sound list makes a drum score
    if (e.target.value === "drums") $("f-preset").value = "drums";
    else if ($("f-preset").value === "drums") $("f-preset").value = "treble";
  };
  setupCommands();
  document.querySelectorAll("#layers button").forEach((b, i) => (b.onclick = () => setLayer(i)));
  setupCtx();
  $("tuplet").addEventListener("close", closeTuplet);
  $("transpose").addEventListener("close", closeTranspose);
  $("transpose-cancel").onclick = () => $("transpose").close("cancel");
  $("tuplet-cancel").onclick = () => $("tuplet").close("cancel");
  $("drum").addEventListener("close", closeDrum);
  $("b-tracks").onclick = openTracks;
  $("tracks-all").onclick = () => setTracks((sc) => { for (const t of M.tracks(sc)) M.setTrackOn(sc, t.staves[0], true); return null; });
  $("drum-cancel").onclick = () => $("drum").close("cancel");
  $("ask-cancel").onclick = () => $("ask").close("cancel");
  setupMenus();
  showPlayOpts();
  resumeMidi();
  { // compressed audio: whatever this browser can record, or no item at all
    const t = recordType();
    $("x-audio").hidden = !t;
    if (t) $("x-audio").textContent = `Audio, compressed (.${{ "audio/ogg": "ogg", "audio/webm": "webm", "audio/mp4": "m4a" }[t.split(";")[0]]})`;
  }
  $("report-close").onclick = () => ($("report").style.display = "none");
  $("tempo").onchange = (e) => {
    const v = M.clampBpm(+e.target.value);
    edit((sc) => M.setTempo(sc, 0, v));
  };
  const systems = $("systems");
  systems.addEventListener("click", onClick);
  systems.addEventListener("pointermove", onMove);
  systems.addEventListener("pointerleave", () => ($("ghost").style.display = "none"));
  // iOS scrolls for a pen drag as for a finger; with the Selection tool a pencil draws a box instead
  $("sheet").addEventListener("touchstart", (e) => {
    if (state.tool === "select" && [...e.touches].some((t) => t.touchType === "stylus")) e.preventDefault();
  }, { passive: false });
  $("sheet").addEventListener("pointerdown", onDown); // the whole page, so a box can start in the margin
  $("sheet").addEventListener("click", (e) => { if (dragged) { dragged = false; e.stopPropagation(); e.preventDefault(); } }, true);
  document.addEventListener("pointermove", onDrag);
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);
  document.addEventListener("keydown", onKey);
  $("lyric-box").addEventListener("keydown", onLyricKey);
  $("lyric-box").addEventListener("blur", () => { if (!$("lyric-box").hidden) { commitLyric(hyphOf()); closeLyrics(); } });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => { e.preventDefault(); openFile(e.dataTransfer.files[0]); });
  let rt = 0;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(drawCaret, 100); });
  setupHomeScreen();
  refresh();
  window.coda = { state, edit, M, locate, onMidi }; // debugging aid
}

init();
