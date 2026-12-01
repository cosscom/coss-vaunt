import type { CubicPoints, ShotKind } from "../../storyboard/storyboard-schema";

/** A point on the media in fractions of its half-size, y down: the focus point's space. */
export type ShotPoint = { x: number; y: number };

/**
 * What a shot adds to the clip's own view. Zoom multiplies; pan (frame fractions), camera and device angles
 * (degrees) and blur strength add. The focus point is premultiplied by `focusWeight`, how much of the depth of
 * field's focus the shot owns, so poses blend linearly and a shot that doesn't aim the focus leaves it alone.
 */
export type ShotPose = {
  zoom: number;
  panX: number;
  panY: number;
  cameraX: number;
  cameraY: number;
  rotateX: number;
  rotateY: number;
  blur: number;
  focusX: number;
  focusY: number;
  focusWeight: number;
};

export const NEUTRAL_POSE: ShotPose = {
  zoom: 1,
  panX: 0,
  panY: 0,
  cameraX: 0,
  cameraY: 0,
  rotateX: 0,
  rotateY: 0,
  blur: 0,
  focusX: 0,
  focusY: 0,
  focusWeight: 0,
};

/** What a shot's poses are worked out from, at one moment. */
export type ShotContext = {
  /** 1 is the tuning below. */
  intensity: number;
  /** Where the shot looks right now; null when there's nothing to look at (no recording loaded, no target). */
  target: ShotPoint | null;
  /** Camera pan that centres a point of the media in the frame. */
  aim: (point: ShotPoint) => { panX: number; panY: number };
  /** The pose the shot starts from: the previous shot's, or its own opening when it opens the clip. */
  start: ShotPose;
  /** Alternates shot to shot, so consecutive drifts and orbits don't all swing the same way. */
  side: 1 | -1;
};

export type CameraShot = {
  id: ShotKind;
  name: string;
  /** One line for the author and the director model. */
  description: string;
  /** Length the auto-director and the inspector give a new one. */
  defaultSeconds: number;
  /** The pose a shot opening the clip (starting at 0) starts from; otherwise it starts where the last one was. */
  from?: (context: ShotContext) => ShotPose;
  /** Where it's headed; called every frame, so a target that moves is followed. */
  to: (context: ShotContext) => ShotPose;
  /** Progress over the whole shot. Every curve starts soft so hand-offs between shots don't kick. */
  ease: CubicPoints;
  /** The focus point lands over this many seconds (a rack), not the whole shot. */
  focusSeconds?: number;
  focusEase?: CubicPoints;
};

/** Soft start, very long settle: the house curve for a camera move. */
const GLIDE: CubicPoints = [0.45, 0, 0.12, 1];
/** Arrives already moving, then settles slowly: the clip's first shot. */
const SETTLE: CubicPoints = [0.2, 0.35, 0.1, 1];
/** Symmetric and slow: floats and orbits that should never visibly start or stop. */
const FLOAT: CubicPoints = [0.37, 0, 0.63, 1];
/** A focus pull: quick through the middle, soft at both ends. */
const RACK: CubicPoints = [0.65, 0, 0.25, 1];

/** How far toward centring the target a shot pans; the rest keeps the device's composition. */
const AIM_SHARE = 0.7;

const scaledPan = (context: ShotContext, share: number) => {
  if (!context.target) return { panX: 0, panY: 0 };
  const pan = context.aim(context.target);
  return { panX: pan.panX * share, panY: pan.panY * share };
};

const focusOn = (target: ShotPoint | null, fallback: ShotPose) =>
  target
    ? { focusX: target.x, focusY: target.y, focusWeight: 1 }
    : { focusX: fallback.focusX, focusY: fallback.focusY, focusWeight: fallback.focusWeight };

export const CAMERA_SHOTS: readonly CameraShot[] = [
  {
    id: "establish",
    name: "Establish",
    description: "opens wide and slightly from above and the side, then settles almost square on",
    defaultSeconds: 1.8,
    from: ({ intensity: k, side }) => ({
      ...NEUTRAL_POSE,
      zoom: 1 - 0.07 * k,
      cameraX: 7 * k,
      cameraY: -9 * k * side,
      panY: 0.015 * k,
    }),
    to: ({ intensity: k, side }) => ({
      ...NEUTRAL_POSE,
      cameraX: 2 * k,
      cameraY: -2.5 * k * side,
    }),
    ease: SETTLE,
  },
  {
    id: "push-in",
    name: "Push in",
    description: "eases in toward where the action is, sharpening focus there",
    defaultSeconds: 2.4,
    to: (context) => {
      const { intensity: k, start, target } = context;
      return {
        ...NEUTRAL_POSE,
        ...scaledPan(context, AIM_SHARE),
        zoom: 1 + 0.26 * k,
        // Squares up toward the subject: whatever angle the last shot left fades by more than half.
        cameraX: start.cameraX * 0.4,
        cameraY: start.cameraY * 0.4,
        rotateX: start.rotateX * 0.4,
        rotateY: start.rotateY * 0.4,
        blur: 0.12 * k,
        ...focusOn(target, start),
      };
    },
    ease: GLIDE,
  },
  {
    id: "follow",
    name: "Follow",
    description: "holds a close framing and glides after the action as it moves",
    defaultSeconds: 3,
    from: (context) => ({
      ...NEUTRAL_POSE,
      ...scaledPan(context, AIM_SHARE),
      zoom: 1 + 0.18 * context.intensity,
      ...focusOn(context.target, NEUTRAL_POSE),
    }),
    to: (context) => {
      const { intensity: k, start, target } = context;
      return {
        ...start,
        ...scaledPan(context, AIM_SHARE),
        zoom: Math.max(start.zoom, 1 + 0.18 * k) * (1 + 0.015 * k),
        ...focusOn(target, start),
      };
    },
    ease: FLOAT,
  },
  {
    id: "rack-focus",
    name: "Rack focus",
    description: "pulls focus to the next thing that happens, with a small reframe toward it",
    defaultSeconds: 2.2,
    to: (context) => {
      const { intensity: k, start, target } = context;
      const aimed = scaledPan(context, AIM_SHARE);
      return {
        ...start,
        panX: start.panX + (aimed.panX - start.panX) * 0.5,
        panY: start.panY + (aimed.panY - start.panY) * 0.5,
        zoom: start.zoom * (1 + 0.04 * k),
        blur: Math.max(start.blur, 0.1 * k),
        ...focusOn(target, start),
      };
    },
    ease: GLIDE,
    focusSeconds: 0.8,
    focusEase: RACK,
  },
  {
    id: "drift",
    name: "Drift",
    description: "a slow lateral float that keeps a held moment alive",
    defaultSeconds: 3,
    to: ({ intensity: k, start, side }) => ({
      ...start,
      // Pan is in zoom-1 frames; dividing keeps the on-screen travel the same however close the camera is.
      panX: start.panX + (0.035 * k * side) / start.zoom,
      panY: start.panY - (0.008 * k) / start.zoom,
      cameraY: start.cameraY + 3.5 * k * side,
      zoom: start.zoom * (1 + 0.025 * k),
    }),
    ease: FLOAT,
  },
  {
    id: "hero-orbit",
    name: "Hero orbit",
    description: "a gentle 3D swing around the device, for a calm hero moment",
    defaultSeconds: 4,
    from: ({ intensity: k, side }) => ({
      ...NEUTRAL_POSE,
      zoom: 1 - 0.06 * k,
      cameraX: 8 * k,
      cameraY: -14 * k * side,
    }),
    to: ({ intensity: k, start, side }) => ({
      ...NEUTRAL_POSE,
      zoom: Math.min(start.zoom, 1) * (1 - 0.02 * k),
      panX: start.panX * 0.3,
      panY: start.panY * 0.3,
      cameraX: 6 * k,
      cameraY: 12 * k * side,
      blur: start.blur * 0.5,
    }),
    ease: FLOAT,
  },
  {
    id: "pull-out",
    name: "Pull out",
    description: "eases back to reveal the whole screen, turning slightly, to close the scene",
    defaultSeconds: 1.8,
    from: (context) => ({
      ...NEUTRAL_POSE,
      ...scaledPan(context, AIM_SHARE),
      zoom: 1 + 0.3 * context.intensity,
      ...focusOn(context.target, NEUTRAL_POSE),
    }),
    to: ({ intensity: k, side }) => ({
      ...NEUTRAL_POSE,
      zoom: 1 - 0.08 * k,
      cameraX: 5 * k,
      cameraY: 6 * k * side,
    }),
    ease: [0.5, 0, 0.1, 1],
  },
];

const BY_ID = new Map(CAMERA_SHOTS.map((shot) => [shot.id, shot]));

export function cameraShot(kind: ShotKind): CameraShot {
  const shot = BY_ID.get(kind);
  if (!shot) throw new Error(`No camera shot ${kind}`);
  return shot;
}

/** Kinds that look at something; the others frame the whole device. */
export const AIMED_SHOTS: ReadonlySet<ShotKind> = new Set(["push-in", "follow", "rack-focus"]);
