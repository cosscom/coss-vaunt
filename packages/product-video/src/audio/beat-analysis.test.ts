import { describe, expect, it } from "vitest";
import { analyseBeats, BEAT_SAMPLE_RATE, type BeatGrid, beatsFilePath, parseBeatGrid } from "./beat-analysis";

const SR = BEAT_SAMPLE_RATE;

/** A seeded generator, so a failing case fails the same way every run. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

type Hit = { at: number; kind: "click" | "kick" | "hat"; gain?: number };

function render(duration: number, hits: Hit[], { noise = 0, seed = 1 } = {}): Float32Array {
  const samples = new Float32Array(Math.round(duration * SR));
  const next = random(seed);
  for (let index = 0; index < samples.length; index++) samples[index] = (next() * 2 - 1) * noise;
  for (const { at, kind, gain = 0.8 } of hits) {
    const from = Math.round(at * SR);
    const decay = kind === "kick" ? 0.06 : kind === "hat" ? 0.004 : 0.008;
    for (let index = 0; index < SR * 0.25 && from + index < samples.length; index++) {
      const envelope = Math.exp(-index / (SR * decay)) * gain;
      const tone = kind === "kick" ? Math.sin((2 * Math.PI * 55 * index) / SR) : next() * 2 - 1;
      samples[from + index] += tone * envelope;
    }
  }
  return samples;
}

/** Beat times at `bpm` from `first`, each nudged by up to ±`jitter` seconds. */
function beatTimes(bpm: number, first: number, until: number, jitter = 0, seed = 7): number[] {
  const next = random(seed);
  const times: number[] = [];
  for (let at = first; at < until; at += 60 / bpm) times.push(at + (next() * 2 - 1) * jitter);
  return times;
}

/** The largest distance from a true beat to the nearest detected one, over true beats in [from, to). */
function worstError(grid: BeatGrid, truth: number[], from = 1, to = Number.POSITIVE_INFINITY): number {
  let worst = 0;
  for (const at of truth) {
    if (at < from || at >= to) continue;
    const nearest = grid.beats.reduce((best, beat) =>
      Math.abs(beat - at) < Math.abs(best - at) ? beat : best
    );
    worst = Math.max(worst, Math.abs(nearest - at));
  }
  return worst;
}

describe("analyseBeats", () => {
  it.each([75, 97.3, 120, 128, 174])("finds %s BPM in a jittery, noisy click track", (bpm) => {
    const truth = beatTimes(bpm, 0.37, 30, 0.004);
    const grid = analyseBeats(
      render(
        30,
        truth.map((at) => ({ at, kind: "click" })),
        { noise: 0.02 }
      ),
      SR
    );
    expect(grid).not.toBeNull();
    expect(Math.abs((grid as BeatGrid).bpm - bpm)).toBeLessThanOrEqual(1);
    expect(worstError(grid as BeatGrid, truth)).toBeLessThan(0.02);
    expect((grid as BeatGrid).confidence).toBeGreaterThan(0.8);
    expect((grid as BeatGrid).sections).toHaveLength(1);
  });

  it("counts kicks with quieter hi-hats on the eighths as the kick tempo, not double", () => {
    const kicks = beatTimes(100, 0.5, 30);
    const hats = kicks.map((at) => at + 0.3);
    const grid = analyseBeats(
      render(30, [
        ...kicks.map((at) => ({ at, kind: "kick" as const })),
        ...kicks.map((at) => ({ at, kind: "hat" as const, gain: 0.5 })),
        ...hats.map((at) => ({ at, kind: "hat" as const, gain: 0.3 })),
      ]),
      SR
    ) as BeatGrid;
    expect(Math.abs(grid.bpm - 100)).toBeLessThanOrEqual(1);
    expect(worstError(grid, kicks)).toBeLessThan(0.02);
  });

  it("puts the downbeats on the accented beat of each bar", () => {
    const truth = beatTimes(118, 0.25, 40);
    const hits = truth.flatMap((at, index): Hit[] =>
      index % 4 === 1
        ? [
            { at, kind: "kick" },
            { at, kind: "click", gain: 0.5 },
          ]
        : [{ at, kind: "click", gain: 0.5 }]
    );
    const grid = analyseBeats(render(40, hits, { noise: 0.01 }), SR) as BeatGrid;
    const accented = truth.filter((_, index) => index % 4 === 1);
    expect(grid.downbeats.length).toBeGreaterThan(8);
    for (const downbeat of grid.downbeats) {
      expect(Math.min(...accented.map((at) => Math.abs(at - downbeat)))).toBeLessThan(0.02);
    }
  });

  it("follows a tempo change part-way through", () => {
    const slow = beatTimes(100, 0.4, 45, 0.003);
    const fast = beatTimes(128, (slow.at(-1) as number) + 60 / 100, 90, 0.003, 11);
    const grid = analyseBeats(
      render(
        90,
        [...slow, ...fast].map((at) => ({ at, kind: "click" })),
        { noise: 0.02 }
      ),
      SR
    ) as BeatGrid;
    expect(grid.sections).toHaveLength(2);
    expect(Math.abs(grid.sections[0].bpm - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(grid.sections[1].bpm - 128)).toBeLessThanOrEqual(1);
    expect(Math.abs(grid.sections[1].start - (fast[0] as number))).toBeLessThan(0.6);
    expect(worstError(grid, slow, 1, 43)).toBeLessThan(0.02);
    expect(worstError(grid, fast, 48)).toBeLessThan(0.02);
  });

  it("finds no grid in silence or in a clip too short to have a tempo", () => {
    expect(analyseBeats(new Float32Array(SR * 20), SR)).toBeNull();
    expect(analyseBeats(render(1, [{ at: 0.2, kind: "click" }]), SR)).toBeNull();
  });
});

describe("beat grid file", () => {
  it("sits beside the audio file and round-trips", () => {
    expect(beatsFilePath("imports/a-bed.mp3")).toBe("imports/a-bed.mp3.beats.json");
    const grid = analyseBeats(
      render(
        12,
        beatTimes(120, 0.1, 12).map((at) => ({ at, kind: "click" }))
      ),
      SR
    );
    expect(parseBeatGrid(JSON.parse(JSON.stringify(grid)))).toEqual(grid);
    expect(parseBeatGrid({ bpm: 120 })).toBeNull();
  });
});
