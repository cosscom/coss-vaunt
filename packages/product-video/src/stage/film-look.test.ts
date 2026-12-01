import { describe, expect, it } from "vitest";
import { lookSchema } from "../storyboard/storyboard-schema";
import {
  frameIndexAt,
  grainNoise,
  grainOffset,
  LOOK_CINEMATIC,
  LOOK_NONE,
  LOOK_PRESET_VALUES,
  LOOK_PRESETS,
  LOOK_SUBTLE,
  lookPresetOf,
  MOTION_BLUR_MAX_SAMPLES,
  motionBlurSamples,
  resolveLook,
  shutterOffsets,
  subPixelJitter,
} from "./film-look";

describe("look presets", () => {
  it("are valid looks", () => {
    for (const preset of LOOK_PRESETS) expect(lookSchema.parse(LOOK_PRESET_VALUES[preset])).toBeTruthy();
  });

  it("are recognised from their values", () => {
    expect(lookPresetOf(undefined)).toBe("none");
    expect(lookPresetOf(LOOK_NONE)).toBe("none");
    expect(lookPresetOf({ ...LOOK_SUBTLE })).toBe("subtle");
    expect(lookPresetOf(LOOK_CINEMATIC)).toBe("cinematic");
    expect(lookPresetOf({ ...LOOK_CINEMATIC, grain: 0.1 })).toBe("custom");
    expect(lookPresetOf({ ...LOOK_NONE, grainSize: 2 })).toBe("none");
  });

  it("draw nothing when absent or off, so old projects render as before", () => {
    expect(resolveLook(undefined)).toBeNull();
    expect(resolveLook(LOOK_NONE)).toBeNull();
    expect(resolveLook(LOOK_CINEMATIC)?.shutter).toBe(0.5);
  });

  it("keep the subtle preset below the cinematic one", () => {
    for (const key of ["vignette", "grain", "light"] as const) {
      expect(LOOK_SUBTLE[key]).toBeLessThan(LOOK_CINEMATIC[key]);
    }
  });
});

describe("shutterOffsets", () => {
  it("spreads samples evenly across a shutter centred on the frame", () => {
    const offsets = shutterOffsets(180, 30, 4);
    const open = 0.5 / 30;
    expect(offsets).toHaveLength(4);
    expect(offsets[0]).toBeCloseTo(-open * 0.375);
    expect(offsets[3]).toBeCloseTo(open * 0.375);
    expect(offsets.reduce((sum, offset) => sum + offset, 0)).toBeCloseTo(0);
  });

  it("is a single sample at the frame when the shutter is closed", () => {
    expect(shutterOffsets(0, 30, 8)).toEqual([0]);
    expect(shutterOffsets(180, 30, 1)).toEqual([0]);
  });

  it("never spans more than a frame", () => {
    const offsets = shutterOffsets(720, 24, 16);
    expect(offsets).toHaveLength(16);
    expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThan(1 / 24);
  });
});

describe("motionBlurSamples", () => {
  it("draws a still frame once", () => {
    expect(motionBlurSamples(0)).toBe(1);
    expect(motionBlurSamples(0.2)).toBe(1);
    expect(motionBlurSamples(Number.NaN)).toBe(1);
  });

  it("adds sub-frames as the picture travels further, up to a cap", () => {
    expect(motionBlurSamples(2)).toBe(2);
    expect(motionBlurSamples(30)).toBeGreaterThan(motionBlurSamples(10));
    expect(motionBlurSamples(10_000)).toBe(MOTION_BLUR_MAX_SAMPLES);
  });
});

describe("grain seeding", () => {
  it("finds the frame a time falls on despite float error", () => {
    expect(frameIndexAt(0.1, 30)).toBe(3);
    expect(frameIndexAt(7 / 60, 60)).toBe(7);
    expect(frameIndexAt(-0.01, 30)).toBe(0);
  });

  it("is the same pattern for the same frame and a new one each frame", () => {
    expect(grainOffset(42)).toEqual(grainOffset(42));
    const seen = new Set(Array.from({ length: 200 }, (_, index) => grainOffset(index).join(",")));
    expect(seen.size).toBe(200);
    for (const value of grainOffset(7)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1024);
    }
  });
});

describe("grainNoise", () => {
  it("is the same tile every time, spread across the whole range", () => {
    const tile = grainNoise(64);
    expect(tile).toEqual(grainNoise(64));
    const mean = tile.reduce((sum, value) => sum + value, 0) / tile.length;
    expect(mean).toBeGreaterThan(117);
    expect(mean).toBeLessThan(138);
    expect(Math.min(...tile)).toBeLessThan(8);
    expect(Math.max(...tile)).toBeGreaterThan(247);
  });
});

describe("subPixelJitter", () => {
  it("stays within half a pixel and spreads across it", () => {
    const offsets = Array.from({ length: 16 }, (_, index) => subPixelJitter(index));
    for (const [x, y] of offsets) {
      expect(Math.abs(x)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(y)).toBeLessThanOrEqual(0.5);
    }
    const meanX = offsets.reduce((sum, [x]) => sum + x, 0) / offsets.length;
    const meanY = offsets.reduce((sum, [, y]) => sum + y, 0) / offsets.length;
    expect(Math.abs(meanX)).toBeLessThan(0.05);
    expect(Math.abs(meanY)).toBeLessThan(0.05);
    expect(new Set(offsets.map((offset) => offset.join(","))).size).toBe(16);
  });
});
