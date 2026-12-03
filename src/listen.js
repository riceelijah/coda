// Audio in for transcription (DESIGN §44): decode a file, or record the microphone with an optional
// count-in and click. The analysis itself is in transcribe.js.

const AC = () => window.AudioContext || window.webkitAudioContext;

// Decode an audio (or video) file to its channels.
export async function decodeFile(file) {
  const c = new (AC())();
  try {
    const buf = await c.decodeAudioData(await file.arrayBuffer());
    return { channels: Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i)), sampleRate: buf.sampleRate };
  } catch {
    throw new Error("This browser can't read that audio file. WAV, MP3 and M4A work everywhere.");
  } finally { c.close?.(); }
}

// A short noise burst: no pitch for the detector to pick up if it leaks into the microphone.
function clickAt(c, t, accent) {
  const n = Math.round(c.sampleRate * 0.03), b = c.createBuffer(1, n, c.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n) ** 3;
  const s = c.createBufferSource(), g = c.createGain();
  s.buffer = b; g.gain.value = accent ? 0.9 : 0.5;
  s.connect(g).connect(c.destination);
  s.start(t);
}

// Start recording. Call from a click (the audio context needs a user gesture). opts: {bpm, time,
// click, onLevel(0..1), onTime(seconds since the count-in ended, negative during it)}.
// Resolves to {stop(): Promise<{channels, sampleRate, origin}>, cancel()}; origin is where bar 1
// starts in the recording, in seconds, or null without a click.
export async function startRecording({ bpm = 100, time = [4, 4], click = true, onLevel = () => {}, onTime = () => {} } = {}) {
  const c = new (AC())();
  if (c.state === "suspended") c.resume();
  if (!navigator.mediaDevices?.getUserMedia) { c.close(); throw new Error("This browser can't use the microphone here (it needs https)."); }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    c.close();
    throw new Error(e.name === "NotAllowedError" ? "Coda wasn't allowed to use the microphone. Allow it in the browser's site settings and try again." : "No microphone was found.");
  }
  const src = c.createMediaStreamSource(stream);
  // ScriptProcessor is old but runs everywhere, including Safari, without a separate worklet file
  const proc = c.createScriptProcessor(4096, 1, 1), mute = c.createGain();
  mute.gain.value = 0;
  const chunks = [];
  let first = null;
  proc.onaudioprocess = (e) => {
    const d = e.inputBuffer.getChannelData(0);
    if (first === null) first = e.playbackTime - e.inputBuffer.duration;
    chunks.push(new Float32Array(d));
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += d[i] * d[i];
    onLevel(Math.min(1, Math.sqrt(s / (d.length / 4)) * 4));
  };
  src.connect(proc); proc.connect(mute).connect(c.destination);

  // clicks: one bar of count-in, then the beat until stopped (quarters; dotted quarters in 6/8, 9/8…)
  const spt = 60 / bpm / 480, beat = time[1] === 8 && time[0] % 3 === 0 && time[0] > 3 ? 720 : 1920 / time[1];
  const bar = time[0] * (1920 / time[1]);
  const t0 = c.currentTime + 0.5, down = t0 + bar * spt;
  let next = 0, timer = 0, raf = 0;
  const feed = () => { // schedule a second ahead
    while (click && t0 + next * spt < c.currentTime + 1) { clickAt(c, t0 + next * spt, next % bar === 0); next += beat; }
  };
  if (click) { feed(); timer = setInterval(feed, 250); }
  const tickTime = () => { onTime(click ? c.currentTime - down : c.currentTime - t0 + 0.5); raf = requestAnimationFrame(tickTime); };
  tickTime();

  const end = () => {
    clearInterval(timer); cancelAnimationFrame(raf);
    proc.onaudioprocess = null;
    try { src.disconnect(); proc.disconnect(); } catch { /* already gone */ }
    stream.getTracks().forEach((t) => t.stop());
    c.close?.();
  };
  return {
    cancel: end,
    async stop() {
      const rate = c.sampleRate, start = first;
      end();
      const n = chunks.reduce((a, b) => a + b.length, 0), all = new Float32Array(n);
      let o = 0;
      for (const ch of chunks) { all.set(ch, o); o += ch.length; }
      return { channels: [all], sampleRate: rate, origin: click && start !== null ? down - start : null };
    },
  };
}
