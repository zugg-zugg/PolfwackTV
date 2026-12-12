// PolfOS system sounds, made in the browser with the Web Audio API. No sound files:
// every tune here is original. Browsers allow sound only after a click or key press,
// so unlock() runs from one.

let ctx;
let master;
let casinoBus;
let enabled = localStorage.getItem("pwtv.sound") !== "off";

/** Volume levels 0-1, like the Windows volume mixer. "tv" is the PolfwackTV player's own slider. */
export const CHANNELS = ["master", "system", "casino", "tv"];
const stored = (name, fallback) => {
  const v = Number(localStorage.getItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`));
  return Number.isFinite(v) && localStorage.getItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`) !== null ? v : fallback;
};
const levels = { master: stored("master", 1), system: stored("system", 1), casino: stored("casino", 0.8), tv: stored("tv", 0.8) };

export const level = (name) => levels[name];
/** Master volume times the channel, and nothing while muted. */
export const effective = (name) => (enabled ? levels.master * levels[name] : 0);
export function setLevel(name, value) {
  levels[name] = Math.min(1, Math.max(0, Number(value)));
  localStorage.setItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`, String(levels[name]));
  applyLevels();
}

export const soundOn = () => enabled;
/** Mute is the speaker's own checkbox: it silences everything, the TV included. */
export function setSound(on) {
  enabled = on;
  localStorage.setItem("pwtv.sound", on ? "on" : "off");
  applyLevels();
}

function applyLevels() {
  if (master) master.gain.value = 0.35 * effective("system");
  if (casinoBus) casinoBus.gain.value = 0.35 * effective("casino");
  window.dispatchEvent(new CustomEvent("pwtv:volume"));
}

/** Call from a click handler. */
export function unlock() {
  if (!ctx) {
    const Ctx = window.AudioContext ?? window.webkitAudioContext;
    if (!Ctx) return;
    ctx = new Ctx();
    master = ctx.createGain();
    master.gain.value = 0.35 * effective("system");
    casinoBus = ctx.createGain();
    casinoBus.gain.value = 0.35 * effective("casino");
    casinoBus.connect(ctx.destination);
    // A short echo gives the chimes some room, like the speakers of the time.
    const delay = ctx.createDelay();
    delay.delayTime.value = 0.23;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.28;
    const wet = ctx.createGain();
    wet.gain.value = 0.35;
    master.connect(ctx.destination);
    master.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    wet.connect(ctx.destination);
  }
  if (ctx.state === "suspended") void ctx.resume();
}

function note(freq, at, length, { type = "sine", volume = 0.5, attack = 0.02, detune = 0, bus } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  osc.detune.value = detune;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain);
  gain.connect(bus ?? master);
  osc.start(t);
  osc.stop(t + length + 0.05);
}

function swell(at, length, volume) {
  const t = ctx.currentTime + at;
  const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * length), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(400, t);
  filter.frequency.exponentialRampToValueAtTime(3200, t + length);
  filter.Q.value = 0.8;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + length * 0.6);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  src.start(t);
}

function play(fn) {
  if (!enabled) return;
  unlock();
  if (ctx) fn();
}

/** The log-on chime: a warm swell, then a rising chord that rings out. */
export const startup = () =>
  play(() => {
    swell(0, 1.1, 0.08);
    // A flat major chord with an added ninth, rolled upwards.
    const notes = [207.65, 311.13, 415.3, 523.25, 622.25, 932.33];
    notes.forEach((f, i) => {
      const at = 0.35 + i * 0.13;
      note(f, at, 2.8 - i * 0.2, { type: "triangle", volume: 0.22, attack: 0.05 });
      note(f * 2, at, 1.8 - i * 0.15, { type: "sine", volume: 0.07, attack: 0.04, detune: 6 });
    });
    // A soft bell on top to finish.
    note(1244.51, 1.3, 2.2, { volume: 0.06, attack: 0.01 });
  });

export const logoff = () =>
  play(() => {
    [932.33, 622.25, 415.3, 311.13].forEach((f, i) =>
      note(f, i * 0.12, 1.4, { type: "triangle", volume: 0.18, attack: 0.03 }),
    );
  });

export const click = () => play(() => note(1800, 0, 0.04, { type: "square", volume: 0.04, attack: 0.002 }));

export const open = () =>
  play(() => {
    note(660, 0, 0.12, { type: "triangle", volume: 0.12 });
    note(990, 0.06, 0.16, { type: "triangle", volume: 0.1 });
  });

export const minimize = () =>
  play(() => {
    note(880, 0, 0.1, { type: "triangle", volume: 0.1 });
    note(587, 0.05, 0.14, { type: "triangle", volume: 0.09 });
  });

export const close = () => play(() => note(440, 0, 0.16, { type: "triangle", volume: 0.12 }));

export const notify = () =>
  play(() => {
    note(784, 0, 0.5, { volume: 0.14, attack: 0.005 });
    note(1175, 0.11, 0.6, { volume: 0.12, attack: 0.005 });
  });

export const error = () =>
  play(() => {
    note(523, 0, 0.35, { type: "triangle", volume: 0.16, attack: 0.005 });
    note(392, 0.14, 0.45, { type: "triangle", volume: 0.16, attack: 0.005 });
  });

// ---- PolfIM ----

function glide(from, to, at, length, { type = "triangle", volume = 0.12 } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.exponentialRampToValueAtTime(to, t + length);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain);
  gain.connect(master);
  osc.start(t);
  osc.stop(t + length + 0.05);
}

/** A buddy came online: a rising slide and a knock. */
export const doorOpen = () =>
  play(() => {
    glide(220, 520, 0, 0.35, { type: "sawtooth", volume: 0.04 });
    note(784, 0.3, 0.25, { type: "triangle", volume: 0.12, attack: 0.005 });
  });

/** A buddy went offline: a falling slide and a soft thud. */
export const doorClose = () =>
  play(() => {
    glide(520, 200, 0, 0.3, { type: "sawtooth", volume: 0.04 });
    note(130, 0.28, 0.2, { type: "sine", volume: 0.25, attack: 0.003 });
  });

/** A message came in: two quick bell notes. */
export const imReceive = () =>
  play(() => {
    note(1046.5, 0, 0.35, { volume: 0.13, attack: 0.003 });
    note(1396.9, 0.08, 0.45, { volume: 0.11, attack: 0.003 });
  });

/** A message went out: a short upward swish. */
export const imSend = () => play(() => glide(500, 1400, 0, 0.12, { type: "sine", volume: 0.08 }));

// ---- Polfwack Casino: on its own channel in the mixer ----

function casino(fn) {
  if (!enabled) return;
  unlock();
  if (ctx) fn();
}

/** A ball touching a peg: a short wooden tick, pitched by the row. */
export const peg = (row = 0) =>
  casino(() => note(900 + row * 45 + Math.random() * 60, 0, 0.05, { type: "triangle", volume: 0.12, attack: 0.002, bus: casinoBus }));

/** Landing: lower for a loss, a little run of notes for a win, a fanfare for a big one. */
export const land = (multiplier) =>
  casino(() => {
    if (multiplier < 1) return note(196, 0, 0.25, { type: "triangle", volume: 0.15, bus: casinoBus });
    const run = multiplier >= 10 ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : multiplier >= 2 ? [659.25, 783.99, 1046.5] : [783.99];
    run.forEach((f, i) => note(f, i * 0.08, 0.5, { type: "square", volume: multiplier >= 10 ? 0.12 : 0.08, attack: 0.005, bus: casinoBus }));
  });

export const coins = () =>
  casino(() => [1567.98, 2093, 1567.98, 2637].forEach((f, i) => note(f, i * 0.06, 0.18, { type: "square", volume: 0.06, attack: 0.002, bus: casinoBus })));
