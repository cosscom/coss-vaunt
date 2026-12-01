import { describe, expect, it } from "vitest";
import {
  CAMERA_SHOTS,
  NEUTRAL_POSE,
  type ShotPoint,
  type ShotPose,
} from "../catalogues/camera-shots/camera-shots";
import { directShots } from "../catalogues/camera-shots/direct-shots";
import { evaluateClipProperties } from "../storyboard/property-evaluation";
import { createRecordingClip } from "../storyboard/storyboard-factories";
import type { Action, Clip, Shot } from "../storyboard/storyboard-schema";
import { activeClipsAt } from "../storyboard/track-resolution";
import { resolveClipLayers } from "./clip-layers";
import type { FocusSource } from "./cursor-focus";
import { applyShotPose, directedPoseAt, lerpPose, type ShotScene, shotPoseAt } from "./shot-camera";
import { shotTargetAt } from "./shot-targets";

const TARGET: ShotPoint = { x: 0.5, y: -0.4 };
/** Pan that centres a point: proportional, like `aimPan` on a device that fills the frame. */
const scene = (target: ShotPoint | null = TARGET): ShotScene => ({
  targetAt: () => target,
  aim: (point) => ({ panX: point.x / 2, panY: point.y / 2 }),
});

const close = (a: ShotPose, b: ShotPose, digits = 6) => {
  for (const key of Object.keys(NEUTRAL_POSE) as (keyof ShotPose)[]) {
    expect(a[key], key).toBeCloseTo(b[key], digits);
  }
};

/**
 * Biggest change of any pose value between samples `step` seconds apart, scaled so degrees and zoom compare. At
 * half a millisecond apart, a smooth move changes by a few thousandths at most; a jump doesn't shrink with the step.
 */
function largestStep(shots: Shot[], duration: number, view: ShotScene = scene(), step = 1 / 2000): number {
  const weights: Record<keyof ShotPose, number> = {
    zoom: 1,
    panX: 1,
    panY: 1,
    cameraX: 1 / 30,
    cameraY: 1 / 30,
    rotateX: 1 / 30,
    rotateY: 1 / 30,
    blur: 1,
    focusX: 1,
    focusY: 1,
    focusWeight: 1,
  };
  let largest = 0;
  let previous = shotPoseAt(shots, duration, 0, view);
  for (let time = step; time <= duration + EPS; time += step) {
    const pose = shotPoseAt(shots, duration, time, view);
    for (const key of Object.keys(weights) as (keyof ShotPose)[]) {
      largest = Math.max(largest, Math.abs(pose[key] - previous[key]) * weights[key]);
    }
    previous = pose;
  }
  return largest;
}
const EPS = 1e-9;
const JUMP = 0.005;

describe("camera shots", () => {
  for (const kind of CAMERA_SHOTS) {
    it(`${kind.id} starts from its opening (or neutral) pose and lands on its end pose`, () => {
      const shots: Shot[] = [{ kind: kind.id, start: 0, end: 3 }];
      const context = {
        intensity: 1,
        target: TARGET,
        aim: scene().aim,
        start: NEUTRAL_POSE,
        side: 1 as const,
      };
      const opening = kind.from ? kind.from(context) : NEUTRAL_POSE;
      close(shotPoseAt(shots, 3, 0, scene()), opening);
      close(shotPoseAt(shots, 3, 3, scene()), kind.to({ ...context, start: opening }));
      // Holds there after it ends.
      close(shotPoseAt(shots, 4, 3.5, scene()), shotPoseAt(shots, 4, 3, scene()));
    });

    it(`${kind.id} moves smoothly and keeps to subtle magnitudes`, () => {
      const shots: Shot[] = [{ kind: kind.id, start: 0, end: 3 }];
      expect(largestStep(shots, 3)).toBeLessThan(JUMP);
      for (let time = 0; time <= 3; time += 0.1) {
        const pose = shotPoseAt(shots, 3, time, scene());
        expect(pose.zoom).toBeGreaterThan(0.85);
        expect(pose.zoom).toBeLessThan(1.35);
        expect(Math.abs(pose.cameraX)).toBeLessThanOrEqual(15);
        expect(Math.abs(pose.cameraY)).toBeLessThanOrEqual(15);
      }
    });
  }

  it("never moves at a constant speed: every move eases out to a stop", () => {
    const shots: Shot[] = [{ kind: "push-in", start: 0, end: 2 }];
    const zoomAt = (time: number) => shotPoseAt(shots, 2, time, scene()).zoom;
    const early = zoomAt(0.2) - zoomAt(0);
    const middle = zoomAt(1.1) - zoomAt(0.9);
    const late = zoomAt(2) - zoomAt(1.8);
    expect(middle).toBeGreaterThan(late * 3);
    expect(middle).toBeGreaterThan(early);
  });

  it("a push-in zooms toward the target and hands the depth of field's focus to it", () => {
    const end = shotPoseAt([{ kind: "push-in", start: 0, end: 2 }], 2, 2, scene());
    expect(end.zoom).toBeCloseTo(1.26);
    expect(end.panX).toBeCloseTo(0.25 * 0.7);
    expect(end.panY).toBeCloseTo(-0.2 * 0.7);
    expect(end.focusWeight).toBe(1);
    expect(end.focusX).toBeCloseTo(TARGET.x);
    expect(end.blur).toBeGreaterThan(0);
  });

  it("a rack pulls focus within its first second while the frame barely changes", () => {
    const shots: Shot[] = [
      { kind: "push-in", start: 0, end: 2 },
      { kind: "rack-focus", start: 2, end: 5 },
    ];
    let target: ShotPoint = { x: -0.5, y: 0.5 };
    const view: ShotScene = { ...scene(), targetAt: (shot) => (shot.kind === "push-in" ? target : TARGET) };
    target = { x: -0.5, y: 0.5 };
    const before = shotPoseAt(shots, 5, 2, view);
    const pulled = shotPoseAt(shots, 5, 2.8, view);
    expect(before.focusX).toBeCloseTo(-0.5);
    expect(pulled.focusX).toBeCloseTo(TARGET.x, 3);
    expect(Math.abs(pulled.zoom - before.zoom)).toBeLessThan(0.06);
  });

  it("intensity 0 leaves the camera where the previous shot put it", () => {
    const shots: Shot[] = [
      { kind: "push-in", start: 0, end: 2 },
      { kind: "drift", start: 2, end: 4, intensity: 0 },
    ];
    close(shotPoseAt(shots, 4, 4, scene()), shotPoseAt(shots, 4, 2, scene()));
  });
});

describe("blending between shots", () => {
  it("chains: a shot starts exactly where the last one is, with no jump at the hand-off", () => {
    const shots: Shot[] = [
      { kind: "establish", start: 0, end: 1.5 },
      { kind: "push-in", start: 1.5, end: 4 },
      { kind: "drift", start: 4, end: 6 },
      { kind: "pull-out", start: 6, end: 7.5 },
    ];
    for (const at of [1.5, 4, 6]) {
      close(shotPoseAt(shots, 7.5, at - 1e-7, scene()), shotPoseAt(shots, 7.5, at, scene()), 4);
    }
    expect(largestStep(shots, 7.5)).toBeLessThan(JUMP);
  });

  it("crossfades overlapping shots, continuous at both edges of the overlap", () => {
    const shots: Shot[] = [
      { kind: "push-in", start: 0, end: 3 },
      { kind: "hero-orbit", start: 2, end: 5 },
    ];
    const first = [{ kind: "push-in" as const, start: 0, end: 3 }];
    close(shotPoseAt(shots, 5, 2, scene()), shotPoseAt(first, 5, 2, scene()));
    close(shotPoseAt(shots, 5, 3 - 1e-7, scene()), shotPoseAt(shots, 5, 3, scene()), 4);
    expect(largestStep(shots, 5)).toBeLessThan(JUMP);
  });

  it("holds between shots with a gap, and is neutral before the first", () => {
    const shots: Shot[] = [
      { kind: "push-in", start: 1, end: 2 },
      { kind: "pull-out", start: 3, end: 4 },
    ];
    close(shotPoseAt(shots, 4, 0.5, scene()), NEUTRAL_POSE);
    close(shotPoseAt(shots, 4, 2.5, scene()), shotPoseAt(shots, 4, 2, scene()));
    expect(largestStep(shots, 4)).toBeLessThan(JUMP);
  });

  it("follows a moving target without jumping", () => {
    const moving: ShotScene = {
      targetAt: (_shot, time) => ({ x: Math.sin(time) * 0.6, y: Math.cos(time * 0.7) * 0.4 }),
      aim: scene().aim,
    };
    const shots: Shot[] = [
      { kind: "push-in", start: 0, end: 2.4 },
      { kind: "follow", start: 2, end: 6 },
    ];
    expect(largestStep(shots, 6, moving)).toBeLessThan(JUMP);
  });

  it("clamps shots to the clip and ignores ones outside it", () => {
    const shots: Shot[] = [
      { kind: "push-in", start: 0, end: 10 },
      { kind: "pull-out", start: 8, end: 9 },
    ];
    expect(shotPoseAt(shots, 2, 2, scene()).zoom).toBeCloseTo(1.26);
  });

  it("keeps the camera alive: the float moves even after every shot has settled", () => {
    const shots: Shot[] = [{ kind: "push-in", start: 0, end: 1 }];
    const a = directedPoseAt(shots, 10, 5, scene());
    const b = directedPoseAt(shots, 10, 5.5, scene());
    expect(a && b && Math.abs(a.cameraY - b.cameraY)).toBeGreaterThan(0.01);
    expect(directedPoseAt([], 10, 5, scene())).toBeNull();
  });
});

describe("applyShotPose", () => {
  const view = evaluateClipProperties({ properties: {} }, 0);

  it("multiplies zoom, adds pan and angles, and moves focus by the shot's weight", () => {
    const pose = { ...lerpPose(NEUTRAL_POSE, NEUTRAL_POSE, 0), zoom: 1.5, panX: 0.1, cameraY: 4 };
    const applied = applyShotPose(
      { ...view, zoom: 2, focusX: -1 },
      { ...pose, focusX: 0.25, focusWeight: 0.5 }
    );
    expect(applied.zoom).toBe(3);
    expect(applied.panX).toBeCloseTo(0.1);
    expect(applied.cameraY).toBe(4);
    expect(applied.focusX).toBeCloseTo(-0.25);
  });

  it("keeps a shot's pan inside the limit but never pulls back a pan the author keyed", () => {
    const pose = { ...NEUTRAL_POSE, panX: 0.4 };
    expect(applyShotPose(view, pose, () => ({ x: 0.1, y: 0.1 })).panX).toBeCloseTo(0.1);
    expect(applyShotPose({ ...view, panX: 0.3 }, pose, () => ({ x: 0.1, y: 0.1 })).panX).toBeCloseTo(0.3);
  });
});

const recording = (actions: Action[], duration = 6, shots?: Shot[]): Clip => {
  const clip = createRecordingClip({ name: "Scene", route: "/", duration });
  return {
    ...clip,
    id: "rec",
    ...(shots ? { shots } : {}),
    source: { kind: "recording", route: "/", actions },
  };
};

/** A recording where attention sits at the left until 2 s, then at the right. */
const focusSource: FocusSource = {
  fps: 10,
  viewport: { width: 100, height: 100 },
  cursor: Array.from({ length: 60 }, () => ({ x: 50, y: 50, pressed: false, visible: true })),
  attention: Array.from({ length: 60 }, (_, frame) => ({
    x: frame < 20 ? 10 : 90,
    y: 50,
    source: "element" as const,
  })),
};

describe("shot targets", () => {
  const clip = recording([
    { kind: "click", at: 1, target: "#a" },
    { kind: "click", at: 3, target: "#b" },
  ]);

  it("reads an action's point from the recording, so a re-record re-aims it", () => {
    expect(shotTargetAt(clip, focusSource, { target: { actionIndex: 0 } }, 0)?.x).toBeCloseTo(-0.8);
    expect(shotTargetAt(clip, focusSource, { target: { actionIndex: 1 } }, 0)?.x).toBeCloseTo(0.8);
    const moved = { ...focusSource, attention: focusSource.attention?.map((a) => a && { ...a, x: 50 }) };
    expect(shotTargetAt(clip, moved, { target: { actionIndex: 0 } }, 0)?.x).toBeCloseTo(0);
  });

  it("follows the attention track by default, and takes a fixed point as is", () => {
    expect(shotTargetAt(clip, focusSource, {}, 1)?.x).toBeCloseTo(-0.8);
    expect(shotTargetAt(clip, focusSource, {}, 5)?.x).toBeCloseTo(0.8);
    expect(shotTargetAt(clip, null, { target: { x: 0.2, y: 0.1 } }, 0)).toEqual({ x: 0.2, y: 0.1 });
    expect(shotTargetAt(clip, null, {}, 0)).toBeNull();
  });
});

describe("shots on the stage", () => {
  const sizes = {
    frame: { width: 1920, height: 1080 },
    deviceFor: () => ({ width: 16 / 10, height: 1 }),
    focusFor: () => focusSource,
  };
  const actions: Action[] = [{ kind: "click", at: 2.5, target: "#b" }];

  it("layers shots on the clip's keyframes in what the stage draws", () => {
    const plain = recording(actions);
    const directed = recording(actions, 6, directShots(plain, actions));
    const at = (clip: Clip, time: number) =>
      resolveClipLayers(
        activeClipsAt({ videoTracks: [{ id: "t", name: "V", clips: [clip] }] }, time),
        sizes
      )[0].view;
    expect(at(plain, 3.5).zoom).toBe(1);
    expect(at(directed, 3.5).zoom).toBeGreaterThan(1.1);
    // The push-in aims right, where the click happened.
    expect(at(directed, 3.5).panX).toBeGreaterThan(0.05);
    // Scrubbing and playing agree: the same time gives the same view.
    expect(at(directed, 2.7)).toEqual(at(directed, 2.7));
  });
});
