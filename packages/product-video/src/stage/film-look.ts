import type { Look } from "../storyboard/storyboard-schema";

function isLookOff(look: Look): boolean {
  return look.vignette <= 0 && look.grain <= 0 && look.shutterAngle <= 0 && look.light <= 0;
}

function hash32(value: number): number {
  let n = value | 0;
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

function halton(index: number, base: number): number {
  let result = 0;
  let fraction = 1 / base;
  for (let rest = index; rest > 0; rest = Math.floor(rest / base)) {
    result += (rest % base) * fraction;
    fraction /= base;
  }
  return result;
}

export const LOOK_PRESETS = ["none", "subtle", "cinematic"] as const;
export type LookPreset = (typeof LOOK_PRESETS)[number];

/** Draws nothing: what a project without a look gets. */
export const LOOK_NONE: Look = {
  vignette: 0,
  vignetteSoftness: 0.5,
  grain: 0,
  grainSize: 1,
  shutterAngle: 0,
  light: 0,
};

/** Barely there: edges settle, gradients stop banding, fast moves smear like a camera's. */
export const LOOK_SUBTLE: Look = {
  vignette: 0.25,
  vignetteSoftness: 0.6,
  grain: 0.2,
  grainSize: 1,
  shutterAngle: 180,
  light: 0.35,
};

/** Shot through a lens: darker corners, visible fine grain and a soft light falling from above. */
export const LOOK_CINEMATIC: Look = {
  vignette: 0.5,
  vignetteSoftness: 0.5,
  grain: 0.4,
  grainSize: 1.25,
  shutterAngle: 180,
  light: 0.7,
};

export const LOOK_PRESET_VALUES: Record<LookPreset, Look> = {
  none: LOOK_NONE,
  subtle: LOOK_SUBTLE,
  cinematic: LOOK_CINEMATIC,
};

/** The preset a look's values match, or "custom" once any value has been moved off it. */
export function lookPresetOf(look: Look | undefined): LookPreset | "custom" {
  const values = look ?? LOOK_NONE;
  const keys = Object.keys(LOOK_NONE) as (keyof Look)[];
  const match = LOOK_PRESETS.find((preset) =>
    keys.every((key) => Math.abs(LOOK_PRESET_VALUES[preset][key] - values[key]) < 1e-6)
  );
  if (match) return match;
  return isLookOff(values) ? "none" : "custom";
}

/** Most sub-frames averaged per output frame; faster moves than this covers show faint steps. */
export const MOTION_BLUR_MAX_SAMPLES = 16;
/** Px of a 1080 px tall frame the picture may travel between sub-frames before steps show. */
export const MOTION_BLUR_STEP_PX = 4;

/** A look ready to draw; null when it draws nothing, so the stage skips every extra pass. */
export type ResolvedLook = Look & {
  /** Fraction of the frame interval the shutter stays open. */
  shutter: number;
};

export function resolveLook(look: Look | undefined): ResolvedLook | null {
  if (!look || isLookOff(look)) return null;
  return { ...look, shutter: Math.min(1, Math.max(0, look.shutterAngle / 360)) };
}

/**
 * Seconds from the frame's time to each sub-frame, spread evenly across a shutter centred on the frame,
 * so a blurred frame stays where the sharp one would be. A closed shutter is one sample at the frame.
 */
export function shutterOffsets(shutterAngle: number, fps: number, samples: number): number[] {
  const open = Math.min(1, Math.max(0, shutterAngle / 360)) / Math.max(1, fps);
  const count = Math.max(1, Math.floor(samples));
  if (open <= 0 || count === 1) return [0];
  return Array.from({ length: count }, (_, index) => ((index + 0.5) / count - 0.5) * open);
}

/** The output frame a time falls on, rounding off float error (0.1 s at 30 fps is frame 3, not 2). */
export function frameIndexAt(time: number, fps: number): number {
  return Math.max(0, Math.round(time * fps));
}

/**
 * Where frame `index`'s grain pattern starts, in grain cells: a pure function of the frame, so every frame
 * gets a fresh pattern and an export draws the same grain every time.
 */
export function grainOffset(index: number): [number, number] {
  const range = 1024;
  return [(hash32(index * 2 + 1) / 2 ** 32) * range, (hash32(index * 2 + 2) / 2 ** 32) * range];
}

/**
 * Sub-frames for a shutter across which the picture travels `travel` px of a 1080 px tall frame: one when
 * nothing moves, so a still frame costs a single draw, and enough that steps stay under a few px. Measured
 * against the frame's height, so the editor and an export at any size take the same samples.
 */
export function motionBlurSamples(travel: number): number {
  if (!(travel > 0.5)) return 1;
  return Math.min(MOTION_BLUR_MAX_SAMPLES, Math.max(2, Math.ceil(travel / MOTION_BLUR_STEP_PX) + 1));
}

/** Side of the square tile of grain noise; it repeats every this many grain cells. */
export const GRAIN_TEXTURE_SIZE = 256;

/** The grain tile: uniform noise from a fixed seed, the same on every machine. */
export function grainNoise(size = GRAIN_TEXTURE_SIZE): Uint8Array {
  const values = new Uint8Array(size * size);
  for (let index = 0; index < values.length; index++) values[index] = hash32(index + 0x9e3779b9) >>> 24;
  return values;
}

/**
 * From this many sub-frames up, each is drawn without multisampling and nudged by `subPixelJitter`, so the
 * average smooths edges as well as multisampling would at a fraction of the cost; fewer keep multisampling.
 */
export const JITTERED_SAMPLES = 4;

/** Sub-frame `index`'s offset in pixels, within half a pixel each way, evenly covering the pixel. */
export function subPixelJitter(index: number): [number, number] {
  return [halton(index + 1, 2) - 0.5, halton(index + 1, 3) - 0.5];
}
