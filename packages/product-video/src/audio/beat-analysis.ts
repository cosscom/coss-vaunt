import { z } from "zod";

/*
 * Beat tracking for music beds, in plain TypeScript so it runs anywhere the engine does.
 *
 * 1. Onset strength: a short-time Fourier transform of mono PCM, log-compressed, and its half-wave rectified
 *    spectral flux (how much new energy each frame brings), minus a moving average so loud passages don't win
 *    just by being loud. A second flux over the bass bins feeds the downbeat choice.
 * 2. Tempo: the autocorrelation of that envelope, scored as a comb (lags at 1–4 beat periods) for every tempo
 *    from 70 to 180 BPM in 0.05 BPM steps, with a mild preference for tempos near 120 so a half- or double-time
 *    reading loses to the one a listener taps.
 * 3. Phase: the offset whose comb of beat times collects the most onset strength.
 * 4. Refinement: the onset peak nearest each beat of that grid, fitted with a weighted least-squares line (twice,
 *    dropping outliers), which pins the period to well under a millisecond over a whole track.
 * 5. Downbeats: every fourth beat, on the phase whose beats carry the most bass (then overall) onset energy.
 *
 * Tempo is read over 20 s windows first, so a track that changes tempo part-way (stock tracks often do) gets
 * a grid per section, joined on the beat where the onsets say the new tempo takes over. Within a section the
 * grid is uniform; `confidence` says how many of its beats actually had an onset on them.
 */

/** ffmpeg decodes to mono at this rate for analysis: enough bandwidth for kicks, snares and hats. */
export const BEAT_SAMPLE_RATE = 11025;
export const MIN_BPM = 70;
export const MAX_BPM = 180;
export const BEATS_PER_BAR = 4;

const FRAME_SIZE = 512;
const BASS_HZ = 200;
const COMPRESSION = 100;
/** Half-width of the moving average subtracted from the flux. */
const THRESHOLD_SECONDS = 0.25;
const BPM_STEP = 0.05;
const PRIOR_BPM = 120;
/** In octaves: wide, so it only breaks near-ties between a tempo and its double or half. */
const PRIOR_WIDTH = 1.2;
const COMB_HARMONICS = 4;
/** How strong the half-beat lag must be, against the beat's, to read the tempo as double. */
const DOUBLE_TIME_RATIO = 0.85;
/** Local tempo is read over windows this long, this far apart; tempo changes are found to within a hop. */
const WINDOW_SECONDS = 20;
const WINDOW_HOP_SECONDS = 10;
/** Tempos within 2% of each other are one tempo. */
const SAME_TEMPO = 0.02;
const MIN_SECTION_WINDOWS = 2;
/** Onsets either side of a section that its grid is also fitted to, so its first and last beats are pinned. */
const SECTION_MARGIN_SECONDS = 2;
/** How far an onset lies after the centre of the frame whose flux peaks on it, measured on clicks (see the tests). */
const ONSET_LATENCY_SECONDS = 0.013;

export const beatGridSchema = z.object({
  version: z.literal(1),
  /** The tempo most of the track plays at; see `sections` for changes. */
  bpm: z.number().positive(),
  /** Seconds into the file of the first beat; within a section, beats repeat every 60 / its bpm seconds. */
  offset: z.number().min(0),
  /** Seconds into the file, through its end. */
  beats: z.array(z.number().min(0)),
  /** The beats that start a bar of four. */
  downbeats: z.array(z.number().min(0)),
  /** Where the tempo changes: each section's first beat and its tempo. One section for a steady track. */
  sections: z.array(z.object({ start: z.number().min(0), bpm: z.number().positive() })),
  /** 0..1: the share of beats with an onset on them. Below ~0.3 the music has no steady beat to cut to. */
  confidence: z.number().min(0).max(1),
  /** Seconds of audio analysed. */
  duration: z.number().min(0),
});

export type BeatGrid = z.infer<typeof beatGridSchema>;

export function beatsFilePath(file: string): string {
  return `${file}.beats.json`;
}

export function parseBeatGrid(json: unknown): BeatGrid | null {
  const parsed = beatGridSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export function beatPeriod(grid: Pick<BeatGrid, "bpm">): number {
  return 60 / grid.bpm;
}

export type OnsetEnvelope = {
  /** Frames per second. */
  frameRate: number;
  /** Seconds of the first frame. */
  start: number;
  /** Full-band onset strength, ≥ 0. */
  strength: Float32Array;
  /** Bass-band onset strength, ≥ 0. */
  bass: Float32Array;
};

// ---------------------------------------------------------------------------------------------------------
// FFT

type Fft = { size: number; cos: Float64Array; sin: Float64Array; reversed: Uint32Array };

function createFft(size: number): Fft {
  const bits = Math.log2(size);
  const reversed = new Uint32Array(size);
  for (let index = 0; index < size; index++) {
    let value = 0;
    for (let bit = 0; bit < bits; bit++) value |= ((index >> bit) & 1) << (bits - 1 - bit);
    reversed[index] = value;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index++) {
    cos[index] = Math.cos((-2 * Math.PI * index) / size);
    sin[index] = Math.sin((-2 * Math.PI * index) / size);
  }
  return { size, cos, sin, reversed };
}

/** In-place iterative radix-2 FFT of `real` and `imaginary`, which must already be in bit-reversed order. */
function transform({ size, cos, sin }: Fft, real: Float64Array, imaginary: Float64Array): void {
  for (let span = 2; span <= size; span *= 2) {
    const half = span / 2;
    const step = size / span;
    for (let start = 0; start < size; start += span) {
      for (let offset = 0; offset < half; offset++) {
        const twiddle = offset * step;
        const a = start + offset;
        const b = a + half;
        const tr = real[b] * cos[twiddle] - imaginary[b] * sin[twiddle];
        const ti = real[b] * sin[twiddle] + imaginary[b] * cos[twiddle];
        real[b] = real[a] - tr;
        imaginary[b] = imaginary[a] - ti;
        real[a] += tr;
        imaginary[a] += ti;
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Onset strength

/** `values` minus their moving average over ±`radius`, floored at zero, in place. */
function subtractMovingAverage(values: Float32Array, radius: number): void {
  const prefix = new Float64Array(values.length + 1);
  for (let index = 0; index < values.length; index++) prefix[index + 1] = prefix[index] + values[index];
  const result = new Float32Array(values.length);
  for (let index = 0; index < values.length; index++) {
    const from = Math.max(0, index - radius);
    const to = Math.min(values.length, index + radius + 1);
    result[index] = Math.max(0, values[index] - (prefix[to] - prefix[from]) / (to - from));
  }
  values.set(result);
}

/** Spectral-flux onset strength of mono PCM, about 100 frames a second. */
export function onsetEnvelope(samples: Float32Array, sampleRate: number): OnsetEnvelope {
  const hop = Math.max(1, Math.round(sampleRate / 100));
  const frameRate = sampleRate / hop;
  const frames = Math.max(0, Math.floor((samples.length - FRAME_SIZE) / hop) + 1);
  const strength = new Float32Array(frames);
  const bass = new Float32Array(frames);
  const fft = createFft(FRAME_SIZE);
  const bins = FRAME_SIZE / 2 + 1;
  const bassBins = Math.max(2, Math.round((BASS_HZ * FRAME_SIZE) / sampleRate));
  const window = new Float64Array(FRAME_SIZE);
  for (let index = 0; index < FRAME_SIZE; index++) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FRAME_SIZE);
  }
  const real = new Float64Array(FRAME_SIZE);
  const imaginary = new Float64Array(FRAME_SIZE);
  let previous = new Float64Array(bins);
  let current = new Float64Array(bins);
  for (let frame = 0; frame < frames; frame++) {
    const from = frame * hop;
    for (let index = 0; index < FRAME_SIZE; index++) {
      const target = fft.reversed[index];
      real[target] = (samples[from + index] ?? 0) * window[index];
      imaginary[target] = 0;
    }
    transform(fft, real, imaginary);
    let flux = 0;
    let bassFlux = 0;
    for (let bin = 0; bin < bins; bin++) {
      const magnitude = Math.hypot(real[bin], imaginary[bin]);
      current[bin] = Math.log1p(COMPRESSION * magnitude);
      const rise = frame === 0 ? 0 : current[bin] - previous[bin];
      if (rise > 0) {
        flux += rise;
        if (bin > 0 && bin <= bassBins) bassFlux += rise;
      }
    }
    strength[frame] = flux;
    bass[frame] = bassFlux;
    [previous, current] = [current, previous];
  }
  const radius = Math.max(1, Math.round(THRESHOLD_SECONDS * frameRate));
  subtractMovingAverage(strength, radius);
  subtractMovingAverage(bass, radius);
  const start = FRAME_SIZE / 2 / sampleRate + ONSET_LATENCY_SECONDS;
  return { frameRate, start, strength, bass };
}

// ---------------------------------------------------------------------------------------------------------
// Tempo, phase and grid

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Linear interpolation into `values` at fractional `index`; 0 outside. */
function sampleAt(values: ArrayLike<number>, index: number): number {
  if (index < 0 || index > values.length - 1) return 0;
  const low = Math.floor(index);
  const fraction = index - low;
  const a = values[low] ?? 0;
  return fraction === 0 ? a : a + ((values[low + 1] ?? 0) - a) * fraction;
}

function autocorrelation(values: Float32Array, maxLag: number): Float64Array {
  let mean = 0;
  for (const value of values) mean += value;
  mean /= Math.max(1, values.length);
  const centred = Float64Array.from(values, (value) => value - mean);
  const result = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag && lag < centred.length; lag++) {
    let sum = 0;
    for (let index = 0; index + lag < centred.length; index++) sum += centred[index] * centred[index + lag];
    result[lag] = sum / (centred.length - lag);
  }
  return result;
}

/** The positive mass within two frames of `index`: an onset that falls between frames smears its peak. */
function massAround(values: ArrayLike<number>, index: number): number {
  let mass = 0;
  for (let at = Math.ceil(index - 2); at <= index + 2; at++) mass += Math.max(0, values[at] ?? 0);
  return mass;
}

/** The tempo, in BPM, whose comb of lags the autocorrelation agrees with most. */
export function estimateTempo(envelope: OnsetEnvelope): number | null {
  const { frameRate, strength } = envelope;
  const maxLag = Math.ceil(((COMB_HARMONICS * 60) / MIN_BPM) * frameRate) + 2;
  if (strength.length < (60 / MIN_BPM) * frameRate * 2) return null;
  const acf = autocorrelation(strength, Math.min(maxLag, strength.length - 1));
  let best: { bpm: number; score: number } | null = null;
  for (let bpm = MIN_BPM; bpm <= MAX_BPM + 1e-9; bpm += BPM_STEP) {
    const lag = (60 / bpm) * frameRate;
    let score = 0;
    for (let harmonic = 1; harmonic <= COMB_HARMONICS; harmonic++) score += sampleAt(acf, lag * harmonic);
    const octaves = Math.log2(bpm / PRIOR_BPM) / PRIOR_WIDTH;
    score *= Math.exp(-0.5 * octaves * octaves);
    if (!best || score > best.score) best = { bpm, score };
  }
  if (!best || best.score <= 0) return null;
  // Onsets halfway between the beats as strong as those on them are beats too: the tempo is double.
  const lag = (60 / best.bpm) * frameRate;
  const doubled =
    best.bpm * 2 <= MAX_BPM && massAround(acf, lag / 2) >= DOUBLE_TIME_RATIO * massAround(acf, lag);
  return doubled ? best.bpm * 2 : best.bpm;
}

/** The frame offset in [0, period) whose comb of beats collects the most onset strength. */
function bestPhase(strength: Float32Array, period: number): number {
  let best = { phase: 0, score: -1 };
  for (let phase = 0; phase < period; phase += 0.25) {
    let score = 0;
    for (let at = phase; at < strength.length; at += period) score += sampleAt(strength, at);
    if (score > best.score) best = { phase, score };
  }
  return best.phase;
}

/** The highest sample within ±`radius` of `at`, with its parabolic-interpolated position. */
function peakNear(values: Float32Array, at: number, radius: number): { at: number; value: number } | null {
  const from = Math.max(1, Math.ceil(at - radius));
  const to = Math.min(values.length - 2, Math.floor(at + radius));
  let index = -1;
  for (let candidate = from; candidate <= to; candidate++) {
    if (index < 0 || values[candidate] > values[index]) index = candidate;
  }
  if (index < 0 || values[index] <= 0) return null;
  const left = values[index - 1];
  const middle = values[index];
  const right = values[index + 1];
  const curvature = left - 2 * middle + right;
  const shift = curvature < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / curvature)) : 0;
  return { at: index + shift, value: middle };
}

type Fit = { phase: number; period: number; matched: number; total: number };

/** Fits beat k at `phase + k × period` to the onset peaks near each beat, by weighted least squares. */
function refineGrid(strength: Float32Array, phase: number, period: number): Fit {
  const positive: number[] = [];
  for (const value of strength) if (value > 0) positive.push(value);
  // Peaks below the median onset are noise between beats, not onsets on them.
  const floor = positive.length > 0 ? median(positive) : 0;
  let fit: Fit = { phase, period, matched: 0, total: 0 };
  for (let pass = 0; pass < 3; pass++) {
    const radius = (pass === 0 ? 0.2 : 0.1) * fit.period;
    const points: Array<{ k: number; at: number; weight: number }> = [];
    let total = 0;
    for (let k = 0; fit.phase + k * fit.period < strength.length; k++) {
      total++;
      const expected = fit.phase + k * fit.period;
      const peak = peakNear(strength, expected, radius);
      if (peak && peak.value > floor) points.push({ k, at: peak.at, weight: peak.value });
    }
    if (points.length < 4) return { ...fit, matched: points.length, total };
    let sw = 0;
    let sk = 0;
    let st = 0;
    let skk = 0;
    let skt = 0;
    for (const { k, at, weight } of points) {
      sw += weight;
      sk += weight * k;
      st += weight * at;
      skk += weight * k * k;
      skt += weight * k * at;
    }
    const denominator = sw * skk - sk * sk;
    if (denominator <= 0) return { ...fit, matched: points.length, total };
    const nextPeriod = (sw * skt - sk * st) / denominator;
    const nextPhase = (st - nextPeriod * sk) / sw;
    // A fit that wanders off the tempo the comb found locked onto something else; keep the comb's.
    if (Math.abs(nextPeriod - period) > period * 0.03) return { ...fit, matched: points.length, total };
    fit = { phase: nextPhase, period: nextPeriod, matched: points.length, total };
  }
  return fit;
}

const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

function sliceEnvelope(envelope: OnsetEnvelope, from: number, to: number): OnsetEnvelope {
  return {
    frameRate: envelope.frameRate,
    start: envelope.start + from / envelope.frameRate,
    strength: envelope.strength.subarray(from, to),
    bass: envelope.bass.subarray(from, to),
  };
}

const sameTempo = (a: number, b: number) => Math.abs(a - b) <= SAME_TEMPO * b;

/** A stretch of the track at one tempo, in envelope frames. */
type TempoSection = { from: number; to: number; bpm: number };

/**
 * The track's tempo sections: the local tempo of overlapping windows, grouped where neighbours agree. A group
 * shorter than two windows is a breakdown or a fill rather than a new tempo, and joins its neighbour.
 */
function tempoSections(envelope: OnsetEnvelope): TempoSection[] {
  const { frameRate, strength } = envelope;
  const frames = strength.length;
  const width = Math.round(WINDOW_SECONDS * frameRate);
  const hop = Math.round(WINDOW_HOP_SECONDS * frameRate);
  if (frames < width + 2 * hop) {
    const bpm = estimateTempo(envelope);
    return bpm === null ? [] : [{ from: 0, to: frames, bpm }];
  }
  const starts: number[] = [];
  for (let start = 0; ; start += hop) {
    starts.push(Math.min(start, frames - width));
    if (start + width >= frames) break;
  }
  const local = starts.map((start) => estimateTempo(sliceEnvelope(envelope, start, start + width)));
  const known = local.find((bpm) => bpm !== null);
  if (known === undefined || known === null) return [];
  const tempos: number[] = [];
  for (const bpm of local) {
    const previous = tempos.at(-1) ?? known;
    if (bpm === null) tempos.push(previous);
    else if (sameTempo(bpm / 2, previous)) tempos.push(bpm / 2);
    else if (sameTempo(bpm * 2, previous)) tempos.push(bpm * 2);
    else tempos.push(bpm);
  }

  const groups: Array<{ first: number; tempos: number[] }> = [];
  tempos.forEach((bpm, index) => {
    const group = groups.at(-1);
    if (group && sameTempo(bpm, median(group.tempos))) group.tempos.push(bpm);
    else groups.push({ first: index, tempos: [bpm] });
  });
  for (let index = 0; index < groups.length && groups.length > 1; ) {
    const group = groups[index];
    if (group.tempos.length >= MIN_SECTION_WINDOWS) {
      index++;
      continue;
    }
    const into = index > 0 ? index - 1 : 1;
    const target = groups[into];
    const merged = {
      first: Math.min(group.first, target.first),
      tempos: Array<number>(group.tempos.length + target.tempos.length).fill(median(target.tempos)),
    };
    groups[into] = merged;
    groups.splice(index, 1);
    index = 0;
  }
  if (groups.length === 1) {
    const bpm = estimateTempo(envelope) ?? median(groups[0].tempos);
    return [
      { from: 0, to: frames, bpm: sameTempo(bpm, median(groups[0].tempos)) ? bpm : median(groups[0].tempos) },
    ];
  }
  return groups.map((group, index) => {
    const boundary = (at: number) => Math.round(starts[at - 1] + width / 2 + hop / 2);
    const next = groups[index + 1];
    return {
      from: index === 0 ? 0 : boundary(group.first),
      to: next ? boundary(next.first) : frames,
      bpm: median(group.tempos),
    };
  });
}

/** A section's beat grid in seconds: beat k at `phase + k × period`. */
type SectionGrid = { phase: number; period: number; matched: number; total: number };

/**
 * What the beat phase is chosen on: overall onsets plus bass onsets, each scaled to its mean, so a kick on the
 * beat outweighs a hi-hat or a stab on the off-beat that's as loud overall.
 */
function phaseCue({ strength, bass }: OnsetEnvelope): Float32Array {
  const mean = (values: Float32Array) =>
    values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  const strengthScale = 1 / (mean(strength) || 1);
  const bassScale = 1 / (mean(bass) || 1);
  return Float32Array.from(strength, (value, index) => value * strengthScale + bass[index] * bassScale);
}

function fitSection(envelope: OnsetEnvelope, section: TempoSection): SectionGrid | null {
  const margin = Math.round(SECTION_MARGIN_SECONDS * envelope.frameRate);
  const from = Math.max(0, section.from - margin);
  const slice = sliceEnvelope(envelope, from, Math.min(envelope.strength.length, section.to + margin));
  const coarse = (60 / section.bpm) * envelope.frameRate;
  const fit = refineGrid(slice.strength, bestPhase(phaseCue(slice), coarse), coarse);
  if (fit.matched < 4) return null;
  return {
    phase: slice.start + fit.phase / envelope.frameRate,
    period: fit.period / envelope.frameRate,
    matched: fit.matched,
    total: fit.total,
  };
}

function beatsBetween(grid: SectionGrid, from: number, to: number): number[] {
  const beats: number[] = [];
  for (let k = Math.ceil((from - grid.phase) / grid.period - 1e-9); ; k++) {
    const at = grid.phase + k * grid.period;
    if (at >= to - 1e-9) break;
    beats.push(at);
  }
  return beats;
}

function strengthAt(envelope: OnsetEnvelope, seconds: number, values = envelope.strength): number {
  const frame = (seconds - envelope.start) * envelope.frameRate;
  return peakNear(values, frame, Math.max(1, 0.06 * envelope.frameRate))?.value ?? 0;
}

/**
 * Where the second of two neighbouring grids takes over: the beat of `next`, within a window of the estimated
 * `boundary`, that has the most onset strength on the beats of `previous` before it and of `next` after it.
 */
function joinAt(envelope: OnsetEnvelope, previous: SectionGrid, next: SectionGrid, boundary: number): number {
  const from = boundary - WINDOW_HOP_SECONDS;
  const to = boundary + WINDOW_HOP_SECONDS;
  const before = beatsBetween(previous, from, to).map((at) => ({ at, value: strengthAt(envelope, at) }));
  const after = beatsBetween(next, from, to).map((at) => ({ at, value: strengthAt(envelope, at) }));
  let best = { at: boundary, score: Number.NEGATIVE_INFINITY };
  for (const candidate of after) {
    let score = 0;
    for (const beat of before) if (beat.at < candidate.at - previous.period / 2) score += beat.value;
    for (const beat of after) if (beat.at >= candidate.at) score += beat.value;
    if (score > best.score) best = { at: candidate.at, score };
  }
  return best.at;
}

/** The beat grid of mono PCM, or null when it's too short or has no steady pulse. */
export function analyseBeats(samples: Float32Array, sampleRate: number): BeatGrid | null {
  const duration = samples.length / sampleRate;
  const envelope = onsetEnvelope(samples, sampleRate);
  return beatGridFromEnvelope(envelope, duration);
}

export function beatGridFromEnvelope(envelope: OnsetEnvelope, duration: number): BeatGrid | null {
  const fitted = tempoSections(envelope).flatMap((section) => {
    const grid = fitSection(envelope, section);
    return grid ? [{ section, grid }] : [];
  });
  if (fitted.length === 0) return null;

  const seconds = (frame: number) => envelope.start + frame / envelope.frameRate;
  const joins = fitted.map((entry, index) =>
    index === 0 ? 0 : joinAt(envelope, fitted[index - 1].grid, entry.grid, seconds(entry.section.from))
  );
  const beats: number[] = [];
  const downbeats: number[] = [];
  const sections: Array<{ start: number; bpm: number }> = [];
  fitted.forEach(({ grid }, index) => {
    const nextJoin = joins[index + 1];
    const end = nextJoin === undefined ? duration : nextJoin - grid.period / 2;
    const own = beatsBetween(grid, joins[index], end);
    if (own.length === 0) return;
    // Downbeats: the phase of four whose beats carry the most bass onsets, then the most onsets overall.
    const energy = [0, 0, 0, 0];
    own.forEach((at, beat) => {
      energy[beat % BEATS_PER_BAR] +=
        strengthAt(envelope, at, envelope.bass) + 0.25 * strengthAt(envelope, at);
    });
    const phase = energy.indexOf(Math.max(...energy));
    beats.push(...own);
    downbeats.push(...own.filter((_, beat) => beat % BEATS_PER_BAR === phase));
    sections.push({ start: ms(own[0]), bpm: Math.round((60 / grid.period) * 100) / 100 });
  });
  if (beats.length === 0) return null;
  // The headline tempo is the one most of the track plays at.
  const counts = sections.map((section, index) => {
    const next = sections[index + 1]?.start ?? duration;
    return (next - section.start) * section.bpm;
  });
  const matched = fitted.reduce((sum, { grid }) => sum + grid.matched, 0);
  const total = fitted.reduce((sum, { grid }) => sum + grid.total, 0);
  return {
    version: 1,
    bpm: sections[counts.indexOf(Math.max(...counts))].bpm,
    offset: ms(beats[0]),
    beats: beats.map(ms),
    downbeats: downbeats.map(ms),
    sections,
    confidence: Math.round((total > 0 ? Math.min(1, matched / total) : 0) * 100) / 100,
    duration: ms(duration),
  };
}
