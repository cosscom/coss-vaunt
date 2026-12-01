import {
  cameraShot,
  NEUTRAL_POSE,
  type ShotPoint,
  type ShotPose,
} from "../catalogues/camera-shots/camera-shots";
import { applyEase, type PropertyValues } from "../storyboard/property-evaluation";
import { PROPERTY_SPECS, type PropertyKey } from "../storyboard/property-specs";
import type { Shot } from "../storyboard/storyboard-schema";

const EPSILON = 1e-6;
const POSE_KEYS = Object.keys(NEUTRAL_POSE) as (keyof ShotPose)[];
const FOCUS_KEYS: ReadonlySet<keyof ShotPose> = new Set(["focusX", "focusY", "focusWeight"]);

/** What evaluating shots needs from the clip and the stage. */
export type ShotScene = {
  /** Where `shot` looks at clip-local `time`; null when there's nothing to look at. */
  targetAt: (shot: Shot, time: number) => ShotPoint | null;
  /** Camera pan that centres a point of the media; zero when the device's size isn't known yet. */
  aim: (point: ShotPoint) => { panX: number; panY: number };
};

/** Shots in play order, clamped to the clip, without any that end up empty. */
export function playableShots(shots: readonly Shot[], duration: number): Shot[] {
  return shots
    .map((shot) => ({ ...shot, start: Math.max(0, shot.start), end: Math.min(duration, shot.end) }))
    .filter((shot) => shot.end - shot.start > EPSILON)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

export function lerpPose(from: ShotPose, to: ShotPose, amount: number, focusAmount = amount): ShotPose {
  const pose = { ...from };
  for (const key of POSE_KEYS) {
    const t = FOCUS_KEYS.has(key) ? focusAmount : amount;
    pose[key] = from[key] + (to[key] - from[key]) * t;
  }
  return pose;
}

/** 0 → 1 with zero slope at both ends, so a crossfade never adds a kick of its own. */
function smootherstep(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/**
 * The camera pose the shots put on a clip at clip-local `time`: a pure function of time, so scrubbing and export
 * agree. Each shot eases from the pose it starts in (the previous shot's at that moment, or its own opening pose
 * when it opens the clip) to where it's headed; between shots the last pose holds; where two overlap they
 * crossfade with a smootherstep, so a hand-off never jumps. Before the first shot the camera is neutral.
 */
export function shotPoseAt(
  shots: readonly Shot[],
  duration: number,
  time: number,
  scene: ShotScene
): ShotPose {
  const list = playableShots(shots, duration);
  if (list.length === 0) return NEUTRAL_POSE;
  const starts = new Map<number, ShotPose>();

  const contextFor = (index: number, at: number, start: ShotPose) => {
    const shot = list[index];
    return {
      intensity: shot.intensity ?? 1,
      target: scene.targetAt(shot, at),
      aim: scene.aim,
      start,
      side: (index % 2 === 0 ? 1 : -1) as 1 | -1,
    };
  };

  const startOf = (index: number): ShotPose => {
    const cached = starts.get(index);
    if (cached) return cached;
    const shot = list[index];
    const kind = cameraShot(shot.kind);
    let pose: ShotPose;
    if (index > 0) pose = poseOf(index - 1, shot.start);
    else if (shot.start <= EPSILON && kind.from)
      pose = kind.from(contextFor(index, shot.start, NEUTRAL_POSE));
    else pose = NEUTRAL_POSE;
    starts.set(index, pose);
    return pose;
  };

  const poseOf = (index: number, at: number): ShotPose => {
    const shot = list[index];
    const kind = cameraShot(shot.kind);
    const start = startOf(index);
    const length = shot.end - shot.start;
    const elapsed = Math.max(0, at - shot.start);
    const amount = applyEase({ cubic: kind.ease }, elapsed / length);
    const focusLength = Math.min(length, kind.focusSeconds ?? length);
    const focusAmount = applyEase({ cubic: kind.focusEase ?? kind.ease }, elapsed / focusLength);
    return lerpPose(start, kind.to(contextFor(index, at, start)), amount, focusAmount);
  };

  let current = -1;
  for (let index = 0; index < list.length; index++) if (list[index].start <= time + EPSILON) current = index;
  if (current < 0) return NEUTRAL_POSE;
  const previous = list[current - 1];
  const shot = list[current];
  if (previous && time < previous.end && previous.end > shot.start + EPSILON) {
    const blend = smootherstep((time - shot.start) / (previous.end - shot.start));
    return lerpPose(poseOf(current - 1, time), poseOf(current, time), blend);
  }
  return poseOf(current, time);
}

/**
 * A slow float under every directed clip, so the camera is never quite still, even as a shot settles. Periods are
 * long and unrelated, so it never reads as a loop.
 */
export function floatPose(time: number, intensity = 1): ShotPose {
  const wave = (period: number, phase: number) => Math.sin((2 * Math.PI * time) / period + phase);
  return {
    ...NEUTRAL_POSE,
    panX: 0.0035 * intensity * wave(6.7, 0),
    panY: 0.0025 * intensity * wave(8.3, 1.3),
    cameraX: 0.35 * intensity * wave(11.3, 2.1),
    cameraY: 0.5 * intensity * wave(9.7, 0.4),
  };
}

/** Everything the shots put on a clip at `time`: the directed pose with the float on top. */
export function directedPoseAt(
  shots: readonly Shot[] | undefined,
  duration: number,
  time: number,
  scene: ShotScene
): ShotPose | null {
  if (!shots || shots.length === 0) return null;
  const pose = shotPoseAt(shots, duration, time, scene);
  const float = floatPose(time);
  return {
    ...pose,
    panX: pose.panX + float.panX / pose.zoom,
    panY: pose.panY + float.panY / pose.zoom,
    cameraX: pose.cameraX + float.cameraX,
    cameraY: pose.cameraY + float.cameraY,
  };
}

const clampTo = (key: PropertyKey, value: number) =>
  Math.min(PROPERTY_SPECS[key].max, Math.max(PROPERTY_SPECS[key].min, value));

/**
 * `view` with a shot pose layered on: zoom multiplies; pan, angles and blur add; the focus point moves toward
 * the shot's by its focus weight. `panLimit` (frame fractions per axis at the final zoom) keeps a shot's pan
 * from sliding the device off the frame; a pan the author keyed further out is left alone.
 */
export function applyShotPose(
  view: PropertyValues,
  pose: ShotPose,
  panLimit?: (zoom: number) => { x: number; y: number }
): PropertyValues {
  const zoom = clampTo("zoom", view.zoom * pose.zoom);
  const limit = panLimit?.(zoom);
  const pan = (own: number, added: number, bound: number | undefined) => {
    const next = own + added;
    if (bound === undefined) return next;
    const reach = Math.max(bound, Math.abs(own));
    return Math.min(reach, Math.max(-reach, next));
  };
  const keep = 1 - Math.min(1, Math.max(0, pose.focusWeight));
  return {
    ...view,
    zoom,
    panX: clampTo("panX", pan(view.panX, pose.panX, limit?.x)),
    panY: clampTo("panY", pan(view.panY, pose.panY, limit?.y)),
    cameraX: clampTo("cameraX", view.cameraX + pose.cameraX),
    cameraY: clampTo("cameraY", view.cameraY + pose.cameraY),
    rotateX: clampTo("rotateX", view.rotateX + pose.rotateX),
    rotateY: clampTo("rotateY", view.rotateY + pose.rotateY),
    blur: clampTo("blur", view.blur + pose.blur),
    focusX: clampTo("focusX", view.focusX * keep + pose.focusX),
    focusY: clampTo("focusY", view.focusY * keep + pose.focusY),
  };
}
