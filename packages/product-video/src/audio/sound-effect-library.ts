import { encodeWav } from "./wav-encoding";

/**
 * Built-in sound effects, synthesised here rather than shipped as recordings, so there is nothing to license
 * and every project gets byte-identical files. They're meant to sit under music: soft, short and dry, closer
 * to a well-made UI than to a cartoon. Each is normalised to −1 dBFS peak; the planner sets how loud it plays.
 */
export const SOUND_EFFECT_IDS = [
  "click-1",
  "click-2",
  "key-1",
  "key-2",
  "key-3",
  "key-4",
  "whoosh-short",
  "whoosh-long",
  "rise",
  "pop",
] as const;
export type SoundEffectId = (typeof SOUND_EFFECT_IDS)[number];

export type SoundEffectSpec = {
  name: string;
  /** Seconds; the file holds exactly `round(duration × sampleRate)` samples. */
  duration: number;
  sampleRate: number;
  /** Seconds into the file where the sound is loudest, so the planner can land that moment on a beat. */
  peakAt: number;
};

/** Project folder the built-in effects are written to on first use; the file route fills it in. */
export const SOUND_EFFECTS_FOLDER = "sfx";

// Transients keep 48 kHz for their detail; the noise sweeps are band-limited well below 16 kHz, so 32 kHz
// halves their size without changing how they sound.
export const SOUND_EFFECTS: Record<SoundEffectId, SoundEffectSpec> = {
  "click-1": { name: "Click", duration: 0.09, sampleRate: 48_000, peakAt: 0.001 },
  "click-2": { name: "Click", duration: 0.09, sampleRate: 48_000, peakAt: 0.001 },
  "key-1": { name: "Key", duration: 0.07, sampleRate: 48_000, peakAt: 0.001 },
  "key-2": { name: "Key", duration: 0.07, sampleRate: 48_000, peakAt: 0.001 },
  "key-3": { name: "Key", duration: 0.07, sampleRate: 48_000, peakAt: 0.001 },
  "key-4": { name: "Key", duration: 0.07, sampleRate: 48_000, peakAt: 0.001 },
  "whoosh-short": { name: "Whoosh", duration: 0.7, sampleRate: 32_000, peakAt: 0.42 },
  "whoosh-long": { name: "Whoosh", duration: 1.3, sampleRate: 32_000, peakAt: 0.8 },
  rise: { name: "Rise", duration: 2.2, sampleRate: 32_000, peakAt: 2.1 },
  pop: { name: "Pop", duration: 0.14, sampleRate: 48_000, peakAt: 0.012 },
};

export function soundEffectFile(id: SoundEffectId): string {
  return `${SOUND_EFFECTS_FOLDER}/${id}.wav`;
}

/** The built-in effect a project-relative path names, or null for any other file. */
export function soundEffectForFile(file: string): SoundEffectId | null {
  return SOUND_EFFECT_IDS.find((id) => soundEffectFile(id) === file) ?? null;
}

export function soundEffectSampleCount(id: SoundEffectId): number {
  const { duration, sampleRate } = SOUND_EFFECTS[id];
  return Math.round(duration * sampleRate);
}

/** Seconds the file lasts, as decoded; what an audio clip's `fileDuration` should be. */
export function soundEffectFileDuration(id: SoundEffectId): number {
  return soundEffectSampleCount(id) / SOUND_EFFECTS[id].sampleRate;
}

/** Deterministic white noise in −1..1 (mulberry32). */
function noiseSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/**
 * Zavalishin's topology-preserving state-variable filter: stays stable while its frequency moves every
 * sample, which the sweeps need. `band` is normalised to unity gain at the centre frequency.
 */
function stateVariableFilter(sampleRate: number) {
  let ic1 = 0;
  let ic2 = 0;
  return (input: number, frequency: number, q: number) => {
    const g = Math.tan((Math.PI * Math.min(frequency, sampleRate * 0.45)) / sampleRate);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = input - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    return { low: v2, band: k * v1, high: input - k * v1 - v2 };
  };
}

function onePoleLowpass(sampleRate: number, cutoff: number) {
  const a = Math.exp((-2 * Math.PI * cutoff) / sampleRate);
  let state = 0;
  return (input: number) => {
    state = (1 - a) * input + a * state;
    return state;
  };
}

function onePoleHighpass(sampleRate: number, cutoff: number) {
  const low = onePoleLowpass(sampleRate, cutoff);
  return (input: number) => input - low(input);
}

/** A sine whose frequency can glide; integrates phase so the glide has no steps. */
function oscillator(sampleRate: number) {
  let phase = 0;
  return (frequency: number) => {
    phase += (2 * Math.PI * frequency) / sampleRate;
    if (phase > Math.PI * 2) phase -= Math.PI * 2;
    return Math.sin(phase);
  };
}

const PEAK = 10 ** (-1 / 20);

/** Ramps the first samples up (no digital step) and the last few down (no tick), then scales to −1 dBFS peak. */
function finish(samples: Float32Array, sampleRate: number, attackSeconds: number): Float32Array {
  const attack = Math.max(1, Math.round(attackSeconds * sampleRate));
  const release = Math.round(0.004 * sampleRate);
  let peak = 0;
  for (let index = 0; index < samples.length; index++) {
    const fromEnd = samples.length - 1 - index;
    const sample = (samples[index] ?? 0) * Math.min(1, index / attack, fromEnd / release);
    samples[index] = sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  const scale = peak > 0 ? PEAK / peak : 0;
  for (let index = 0; index < samples.length; index++) samples[index] = (samples[index] ?? 0) * scale;
  return samples;
}

type ClickVoice = { seed: number; resonance: number; body: number; thump: number };

/**
 * A soft, slightly woody click: a 1 ms noise tap rung through a resonant band (the "wood"), a short
 * damped tone that drops a little in pitch (the body), and a low thump underneath. A gentle low-pass takes
 * off the digital edge so it reads as a trackpad tap, not a beep.
 */
function click(voice: ClickVoice, count: number, sampleRate: number): Float32Array {
  const noise = noiseSource(voice.seed);
  const ring = stateVariableFilter(sampleRate);
  const body = oscillator(sampleRate);
  const thump = oscillator(sampleRate);
  const soften = onePoleLowpass(sampleRate, 6500);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const tap = noise() * Math.exp(-t / 0.0012);
    const wood = ring(tap, voice.resonance, 5).band;
    const tone = body(voice.body * (1 + 0.08 * Math.exp(-t / 0.008))) * Math.exp(-t / 0.009);
    const low = thump(voice.thump) * Math.exp(-t / 0.014);
    out[index] = soften(wood * 1.1 + tone * 0.45 + low * 0.3);
  }
  return finish(out, sampleRate, 0.0004);
}

type KeyVoice = { seed: number; top: number; body: number; bottomDelay: number; bottom: number };

/**
 * A keyboard tick: a brighter, shorter tap than the click, then a quieter "bottom-out" a few milliseconds
 * later, as a key does when it lands. The four voices differ in pitch, decay and that gap, so a typed
 * word doesn't sound like one sample on repeat.
 */
function key(voice: KeyVoice, count: number, sampleRate: number): Float32Array {
  const noise = noiseSource(voice.seed);
  const top = stateVariableFilter(sampleRate);
  const bottom = stateVariableFilter(sampleRate);
  const body = oscillator(sampleRate);
  const soften = onePoleLowpass(sampleRate, 8500);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const n = noise();
    const tap = top(n * Math.exp(-t / 0.0006), voice.top, 4.5).band;
    const tone = body(voice.body) * Math.exp(-t / 0.0035);
    const sinceBottom = t - voice.bottomDelay;
    const land =
      sinceBottom >= 0
        ? bottom(n * Math.exp(-sinceBottom / 0.0016), voice.bottom, 3).band
        : bottom(0, voice.bottom, 3).band;
    out[index] = soften(tap + tone * 0.3 + land * 0.55);
  }
  return finish(out, sampleRate, 0.0003);
}

const logLerp = (from: number, to: number, amount: number) => from * (to / from) ** amount;

/**
 * Air moving past: noise through a wide band that sweeps up to its peak and falls away after, with a
 * fainter band an octave up for breath. The swell is slow and the tail quicker, so it reads as something
 * passing by, peaking at `peakAt`; a high-pass keeps out rumble.
 */
function whoosh(seed: number, count: number, sampleRate: number, peakAt: number): Float32Array {
  const noise = noiseSource(seed);
  const pinker = onePoleLowpass(sampleRate, 1200);
  const band = stateVariableFilter(sampleRate);
  const air = stateVariableFilter(sampleRate);
  const rumble = onePoleHighpass(sampleRate, 140);
  const duration = count / sampleRate;
  const out = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const white = noise();
    const source = white * 0.5 + pinker(white) * 2;
    const rising = t <= peakAt;
    const amount = rising ? t / peakAt : (t - peakAt) / (duration - peakAt);
    const frequency = rising ? logLerp(380, 2100, amount ** 1.4) : logLerp(2100, 650, amount ** 0.7);
    const envelope = rising ? amount ** 2.2 : (1 - amount) ** 1.8;
    const body = band(source, frequency, 0.8).band;
    const breath = air(white, frequency * 2.1, 1.3).band * 0.3;
    out[index] = rumble((body + breath) * envelope);
  }
  return finish(out, sampleRate, 0.002);
}

/**
 * A soft riser into a reveal: a noise band sweeping from low to bright, and under it a quiet open fifth
 * (A3 and E4 with an octave) that glides up a fourth, with a shimmer that quickens as it builds. Both
 * swell steeply into `peakAt`, then let go in a tenth of a second, so the reveal itself lands clean.
 */
function rise(seed: number, count: number, sampleRate: number, peakAt: number): Float32Array {
  const noise = noiseSource(seed);
  const band = stateVariableFilter(sampleRate);
  const tones = [220, 330, 440].map(() => oscillator(sampleRate));
  const rumble = onePoleHighpass(sampleRate, 120);
  const releaseSeconds = (count / sampleRate - peakAt) * 0.9;
  let shimmerPhase = 0;
  const out = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const build = Math.min(1, t / peakAt);
    const release = t <= peakAt ? 1 : Math.max(0, 1 - (t - peakAt) / releaseSeconds);
    const air = band(noise(), logLerp(260, 5200, build ** 1.6), 1.1).band * build ** 3;
    shimmerPhase += (2 * Math.PI * (5 + 9 * build)) / sampleRate;
    const shimmer = 1 - 0.18 * (0.5 + 0.5 * Math.sin(shimmerPhase));
    const glide = 2 ** ((5 / 12) * build ** 2);
    const pad =
      (tones[0]?.(220 * glide) ?? 0) * 0.5 +
      (tones[1]?.(330 * glide) ?? 0) * 0.35 +
      (tones[2]?.(440 * glide) ?? 0) * 0.2;
    out[index] = rumble((air + pad * 0.22 * build ** 2.5 * shimmer) * release ** 2);
  }
  return finish(out, sampleRate, 0.01);
}

/**
 * Something appearing: a round tone that bends up quickly (like a bubble surfacing) with a touch of its
 * octave, and a breath of noise at the start. Short, with no ring-out.
 */
function pop(seed: number, count: number, sampleRate: number): Float32Array {
  const noise = noiseSource(seed);
  const tone = oscillator(sampleRate);
  const overtone = oscillator(sampleRate);
  const soften = onePoleLowpass(sampleRate, 7000);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const frequency = logLerp(360, 1100, Math.min(1, t / 0.03) ** 0.6);
    const envelope = Math.min(1, t / 0.0015) * Math.exp(-t / 0.028);
    const sound = tone(frequency) + overtone(frequency * 2) * 0.12;
    out[index] = soften(sound * envelope + noise() * Math.exp(-t / 0.002) * 0.15);
  }
  return finish(out, sampleRate, 0.0015);
}

const CLICKS: Record<"click-1" | "click-2", ClickVoice> = {
  "click-1": { seed: 11, resonance: 2600, body: 1050, thump: 190 },
  "click-2": { seed: 12, resonance: 2050, body: 820, thump: 160 },
};

const KEYS: Record<"key-1" | "key-2" | "key-3" | "key-4", KeyVoice> = {
  "key-1": { seed: 21, top: 4200, body: 1900, bottomDelay: 0.016, bottom: 1100 },
  "key-2": { seed: 22, top: 3600, body: 1650, bottomDelay: 0.019, bottom: 950 },
  "key-3": { seed: 23, top: 4700, body: 2100, bottomDelay: 0.014, bottom: 1250 },
  "key-4": { seed: 24, top: 3300, body: 1500, bottomDelay: 0.021, bottom: 880 },
};

/** The effect's mono samples in −1..1, identical on every run. */
export function synthesizeSoundEffect(id: SoundEffectId): Float32Array {
  const { sampleRate, peakAt } = SOUND_EFFECTS[id];
  const count = soundEffectSampleCount(id);
  switch (id) {
    case "click-1":
    case "click-2":
      return click(CLICKS[id], count, sampleRate);
    case "key-1":
    case "key-2":
    case "key-3":
    case "key-4":
      return key(KEYS[id], count, sampleRate);
    case "whoosh-short":
      return whoosh(31, count, sampleRate, peakAt);
    case "whoosh-long":
      return whoosh(32, count, sampleRate, peakAt);
    case "rise":
      return rise(41, count, sampleRate, peakAt);
    case "pop":
      return pop(51, count, sampleRate);
  }
}

/** The effect as a 16-bit mono WAV. */
export function soundEffectWav(id: SoundEffectId): ArrayBuffer {
  const samples = synthesizeSoundEffect(id);
  return encodeWav({
    numberOfChannels: 1,
    sampleRate: SOUND_EFFECTS[id].sampleRate,
    length: samples.length,
    getChannelData: () => samples,
  });
}
