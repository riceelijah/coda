# Missing features

What Coda can't do yet, grouped by priority. "NotePad" means the free editor Coda replaces; it's
the baseline. Size is a rough guess: **S** under a day, **M** a few days, **L** a week or more.
Sources are at the end.

## 1. Fix first: features that exist but can't be found

| Feature | Today | Fix | Size |
|---|---|---|---|
| **Chords** | **Done (Phase 8).** Shift+A–G adds above the selected note; a palette chord button makes clicks stack; the hint mentions both. (Alt+digit intervals dropped: Alt changes keys on macOS.) | — | — |
| **Hear notes as they're entered** | **Done (Phase 8).** | — | — |
| **Key / time changes mid-score** | **Done (Phase 8):** Key/Time button. | — | — |
| **Double dots** | **Done (Phase 8).** | — | — |
| **Measure numbers** | **Done (Phase 8).** | — | — |

## 2. NotePad parity: things NotePad users will look for

These were all in NotePad 2012's tools (Simple Entry, Tuplet, Articulation, Expression,
Smart Shape, Lyrics, Repeat, Key Signature, Mass Mover).

| Feature | Notes | Size |
|---|---|---|
| **Select a range, then copy / paste / delete / transpose it** | **Done (Phases 9, 15):** Shift+←/→, or the Selection tool (click, drag, Shift+click). Ranges are one staff. | — |
| **Insert notes mid-bar** | **Done (Phase 9):** typing goes after the selected note; clicking between notes inserts there. An overwrite mode is not done. | — |
| **Tuplet entry** | **Done (Phases 9, 17):** 3:2, 2:3, 4:3, 5:4, 6:4 (`9`/`;`, Notes ▸ Tuplet…). 7-tuplets don't fit the tick grid. | — |
| **Second voice** (stems up/down in one staff) | **Done (Phase 18):** layers 1–4, entered with the Layer buttons; open, draw, play and save from MusicXML, MuseScore and .musx. | — |
| **Articulations**: staccato, accent, tenuto, marcato, fermata | **Done (Phase 19):** Notes menu and right-click; MusicXML and MuseScore both read them; staccato plays short. `.musx` articulations too (Phase 25). | — |
| **Dynamics and hairpins** (p, mf, ff, cresc.) | **Done (Phases 26–27):** dynamics and hairpins shape playback and MIDI velocity. Tempo changes, text and rehearsal letters: done (Phases 34–35). | — |
| **Slurs** | **Done (Phase 27).** | — |
| **Lyrics** | **Done (Phase 28):** L, then type; space moves on, hyphen splits a word, ↑/↓ for verses 1–5. | — |
| **Repeats and 1st/2nd endings**, played back | **Done (Phase 33):** repeats, endings, segno/coda, D.C./D.S./Fine, drawn and played. | — |
| **Clef changes mid-score** | **Done (Phase 29):** Score ▸ Clef from this bar. | — |
| **Pickup bar** (anacrusis) | **Done (Phase 39).** | — |
| **Grace notes** | **Done (Phase 30):** grace mode; played on the beat. | — |
| **MIDI keyboard entry** | **Done (Phase 46):** Edit ▸ MIDI keyboard, step entry with chords. Not in Safari (no Web MIDI). Real-time recording is not done. | — |
| **MIDI export** | **Done (Phase 22):** File ▸ Export ▸ MIDI. | — |
| **Up to 8 staves with instrument names** | **Done (Phases 12–13, 23):** Score ▸ Parts and instruments adds, removes, renames and reorders parts and picks their sounds. | — |

## 3. What people praise in other editors (worth copying)

- **Fast keyboard entry that stays out of the way.** Dorico users say input is fast because they
  never stop to fix layout; MuseScore is recommended as the easiest to start with. Coda's
  letter-key entry is the right base. Next would be an always-visible input cursor and
  overwrite/insert modes (section 2).
- **Automatic layout.** Users like not having to drag things around. Coda already does this.
  Keep page layout automatic, with only a few controls (see section 4).
- **Shortcuts other programs use.** Switchers want the shortcuts they already know. MuseScore is
  adding a Finale-style input mode for this reason. Consider letting users switch the duration
  keys between Coda's current set and Dorico's layout.
- **Free, with nothing to install, and files that open elsewhere.** These are Coda's main
  advantages. Reliable MusicXML round-trips matter more than features.
- **Real-time collaboration and version history** (Flat's main selling point). This needs a
  server, so it doesn't fit a static site. A share link with the score compressed into the URL is
  a server-free middle ground. **M**

## 4. Commonly wanted next

Ordered roughly by how often they come up for students, teachers and hobbyists.

| Feature | Notes | Size |
|---|---|---|
| **Transpose the whole score** (by interval or to a new key) | **Done (Phase 42).** Transposing only a selection is not done. | — |
| **Transposing instruments** and a concert-pitch toggle | **Done (Phase 24):** set per part in Parts and instruments; read and written in MusicXML and MuseScore files. `.musx` transpositions read (Phase 25). Concert-pitch view: done (Phase 42). | — |
| **Chord symbols** above the staff | **Done (Phase 42).** Not played back yet. | M |
| **Part extraction** (print one staff on its own) | | M |
| **Better playback sounds** | **Done (Phase 13):** all 128 General MIDI sounds, downloaded on demand. Your own sounds: done (Phase 21). Playback cursor, click, count-in, loop, swing, rit./accel.: done (Phase 43). | — |
| **Export PDF / audio** | **Done (Phase 22):** File ▸ Export: PDF via the print dialog, MusicXML, .mxl, .mscz, MIDI, WAV, compressed audio. Still to do: one-click PDF without the print dialog (needs a PDF library), PNG. | — |
| **Page and system breaks**, staff size, page size | **Breaks done (Phase 45).** Staff and page size are not done. | M |
| **Multi-measure rests** | **Done (Phase 45):** View ▸ Multi-bar rests. | — |
| **Enharmonic respell** (F# ⇄ Gb) | **Done (Phase 42).** | — |
| **Beam control** (break/join beams) | **Done (Phase 45),** with cue notes. | — |
| **Percussion staff** (drum kit) | **Done (Phases 32, 37).** | — |
| **Guitar tab** | | L |
| **Linked parts** (a part's own layout that follows the score) | | L |
| **Cross-staff notes** (piano notes drawn on the other staff) | | M |
| **One-click PDF** without the print dialog | Needs a PDF library: a new dependency, so ask first. | M |
| **Seven-note tuplets** | The 480-ticks-a-quarter grid has no factor of 7; changing it changes every stored length. | M |
| **Touch / tablet entry** | **Partly done (Phases 46, 48):** tapped submenus open, finger drags scroll, long-press opens the right-click menu, Apple Pencil hover previews the note. Not tried on a real tablet. | M |
| **Transcribe audio** (sing or play a melody into notes) | **Done (Phase 49):** File ▸ Transcribe audio…, from the microphone or a file. One line only: chords need a trained model, a new dependency. Not inserted at the caret yet. | — |
| **Accessibility**: screen-reader navigation of the score | MuseScore is investing here for blind musicians. Coda's model makes a text description of the selected note cheap to produce. | M |

## 5. Not planned for now

Optical music recognition (scanning PDFs), plugins/scripting, VST instruments, real-time
multi-user editing, `.mus` (pre-2014 Finale) files.

## Sources

- NotePad 2012 tool list: [NotePad 2012 reference](https://usermanuals.finalemusic.com/NotePad2012Win/Content/NotePad/Reference.htm), [NotePad 2009 what's new](https://usermanuals.finalemusic.com/NotePad2009Win/Content/NotePad/Whats_New.htm)
- NotePad vs MuseScore, row by row (2011): [musescore.org comparison](https://musescore.org/en/comparing-musescore-and-finale-notepad-feature-feature)
- What Finale users asked MuseScore for: [MuseScore near-term plans](https://musescore.org/en/4.5-and-beyond), [MuseScore 4.5 review, Scoring Notes](https://www.scoringnotes.com/news/musescore-studio-4-5/), [MuseScore supporting Finale users](https://musescore.org/en/node/367594)
- User wish lists: [Top features I'd like to see](https://musescore.org/en/node/334724), [MuseScore 4 feature requests](https://musescore.org/en/node/337045)
- What users like in each editor: [r/composer: Dorico or MuseScore](https://pol1.lr.ggtyler.dev/r/composer/comments/1fq1mtz/dorico_or_musescore), [Sibelius vs Dorico (Steinberg forum)](https://forums.steinberg.net/t/sibelius-vs-dorico/997284)
- Browser editors: [Flat vs Noteflight](https://blog.flat.io/flat-for-education-vs-noteflight-which-music-notation-platform-is-right-for-your-classroom-2/), [Finale alternatives 2026](https://blog.flat.io/best-finale-alternatives-2026/)
- Teacher must-haves: [capella feature list](https://www.capella-software.com/us/index.cfm/products/capella/feature-list)
