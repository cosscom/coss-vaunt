import { describe, expect, it } from "vitest";
import type { FocusSource } from "../../stage/cursor-focus";
import { reindexShotTargets, shiftShots } from "../../storyboard/shot-timing";
import { createRecordingClip } from "../../storyboard/storyboard-factories";
import { type Action, type Clip, clipSchema, type Shot } from "../../storyboard/storyboard-schema";
import { directShots, shotsFromBeats } from "./direct-shots";

const recording = (actions: Action[], duration: number): Clip => ({
  ...createRecordingClip({ name: "Scene", route: "/", duration }),
  source: { kind: "recording", route: "/", actions },
});

const summary = (shots: Shot[]) => shots.map((shot) => `${shot.kind} ${shot.start}-${shot.end}`);

function expectPlayable(shots: Shot[], duration: number) {
  for (const [index, shot] of shots.entries()) {
    expect(shot.start).toBeGreaterThanOrEqual(0);
    expect(shot.end).toBeLessThanOrEqual(duration + 1e-9);
    expect(shot.end - shot.start).toBeGreaterThanOrEqual(0.5);
    const before = shots[index - 1];
    if (before) expect(shot.start).toBeGreaterThanOrEqual(before.start);
    // Each shot overlaps at most the one before it.
    const twoBack = shots[index - 2];
    if (twoBack) expect(twoBack.end).toBeLessThanOrEqual(shot.start + 1e-9);
  }
}

describe("directShots", () => {
  it("establishes, pushes into the first action, racks to the next and pulls out", () => {
    const actions: Action[] = [
      { kind: "move", at: 0.5, target: "#name" },
      { kind: "click", at: 2, target: "#name" },
      { kind: "type", at: 2.4, target: "#name", text: "Ada" },
      { kind: "click", at: 5, target: "#save" },
    ];
    const shots = directShots(recording(actions, 9), actions);
    expect(summary(shots)).toEqual([
      "establish 0-1.9",
      "push-in 1.5-4.9",
      "rack-focus 4.5-7.8",
      "pull-out 7.4-9",
    ]);
    expect(shots[1].target).toEqual({ actionIndex: 1 });
    expect(shots[2].target).toEqual({ actionIndex: 3 });
    expectPlayable(shots, 9);
  });

  it("follows rather than racks when the next action is nearby on screen", () => {
    const actions: Action[] = [
      { kind: "click", at: 1, target: "#a" },
      { kind: "click", at: 3, target: "#b" },
    ];
    const near: FocusSource = {
      fps: 10,
      viewport: { width: 100, height: 100 },
      cursor: [],
      attention: Array.from({ length: 80 }, () => ({ x: 50, y: 50, source: "element" as const })),
    };
    expect(directShots(recording(actions, 8), actions, near).map((shot) => shot.kind)).toEqual([
      "push-in",
      "follow",
      "drift",
      "pull-out",
    ]);
    expect(directShots(recording(actions, 8), actions).map((shot) => shot.kind)).toContain("rack-focus");
  });

  it("drifts through a long hold after an action settles", () => {
    const actions: Action[] = [{ kind: "click", at: 0.6, target: "#a" }];
    const shots = directShots(recording(actions, 12), actions);
    expect(summary(shots)).toEqual(["push-in 0-2.4", "drift 2-10.8", "pull-out 10.4-12"]);
  });

  it("establishes then orbits a clip without actions", () => {
    expect(summary(directShots(recording([], 6)))).toEqual(["establish 0-2.4", "hero-orbit 2-6"]);
  });

  it("gives a very short clip one shot", () => {
    const actions: Action[] = [{ kind: "click", at: 0.5, target: "#a" }];
    expect(summary(directShots(recording(actions, 2), actions))).toEqual(["push-in 0-2"]);
    expect(summary(directShots(recording([], 2)))).toEqual(["drift 0-2"]);
  });

  it("times actions from the clip's trimmed start", () => {
    const actions: Action[] = [{ kind: "click", at: 4, target: "#a" }];
    const clip = recording(actions, 6);
    const trimmed = {
      ...clip,
      source: { ...clip.source, trimStart: 1, captureLength: 7 },
    } as Clip;
    expect(directShots(trimmed)[1]).toMatchObject({ kind: "push-in", start: 2.5 });
  });

  it("makes plans that are valid on the clip, for any length", () => {
    const actions: Action[] = [
      { kind: "click", at: 0.3, target: "#a" },
      { kind: "type", at: 0.8, target: "#a", text: "hi" },
      { kind: "press", at: 1.6, key: "Enter" },
      { kind: "click", at: 2.2, target: "#b" },
      { kind: "click", at: 2.8, target: "#c" },
    ];
    for (const duration of [0.5, 1.5, 3, 4.5, 7, 20, 60]) {
      const kept = actions.filter((action) => action.at <= duration);
      const clip = recording(kept, duration);
      const shots = directShots(clip);
      expectPlayable(shots, duration);
      expect(clipSchema.safeParse({ ...clip, shots }).success, `${duration} s`).toBe(true);
    }
  });
});

describe("shotsFromBeats", () => {
  const actions: Action[] = [
    { kind: "move", at: 0.4, target: "#a" },
    { kind: "click", at: 2, target: "#a" },
    { kind: "click", at: 4.5, target: "#b" },
  ];
  const clip = recording(actions, 8);

  it("anchors beats on the scene's steps, skipping cursor moves, and fills the rest around them", () => {
    const shots = shotsFromBeats(
      [
        { kind: "establish" },
        { kind: "push-in", action: 1 },
        { kind: "rack-focus", action: 2 },
        { kind: "pull-out" },
      ],
      clip
    );
    expect(summary(shots)).toEqual([
      "establish 0-1.9",
      "push-in 1.5-4.4",
      "rack-focus 4-6.8",
      "pull-out 6.4-8",
    ]);
    expect(shots[1].target).toEqual({ actionIndex: 1 });
    expect(shots[2].target).toEqual({ actionIndex: 2 });
    expect(shots[0].target).toBeUndefined();
  });

  it("drops beats on steps the take doesn't have, and falls back to the auto plan with none left", () => {
    expect(shotsFromBeats([{ kind: "push-in", action: 7 }], clip)).toEqual(directShots(clip));
    expect(shotsFromBeats([], clip)).toEqual(directShots(clip));
  });
});

describe("shot timing", () => {
  const shots: Shot[] = [
    { kind: "push-in", start: 0, end: 2, target: { actionIndex: 0 } },
    { kind: "drift", start: 1.6, end: 5, target: { actionIndex: 2 } },
  ];

  it("keeps shots on the same moments when the clip's start moves", () => {
    expect(shiftShots(shots, 1.5, 3)).toEqual([
      { kind: "push-in", start: 0, end: 0.5, target: { actionIndex: 0 } },
      { kind: "drift", start: 0.1, end: 3, target: { actionIndex: 2 } },
    ]);
    expect(shiftShots(shots, 1.95, 2)).toHaveLength(1);
    expect(shiftShots(undefined, 1, 2)).toBeUndefined();
  });

  it("re-points action targets after actions are filtered", () => {
    expect(reindexShotTargets(shots, [2])?.map((shot) => shot.target)).toEqual([
      "attention",
      { actionIndex: 0 },
    ]);
  });
});

describe("shot schema", () => {
  it("parses old clips without shots, and rejects shots that end before they start", () => {
    const clip = recording([], 4);
    expect(clipSchema.parse(clip).shots).toBeUndefined();
    expect(clipSchema.safeParse({ ...clip, shots: [{ kind: "push-in", start: 2, end: 1 }] }).success).toBe(
      false
    );
    expect(
      clipSchema.safeParse({
        ...clip,
        shots: [
          { kind: "establish", start: 0, end: 1 },
          { kind: "push-in", start: 1, end: 3, target: { actionIndex: 0 }, intensity: 1.4 },
          { kind: "rack-focus", start: 3, end: 4, target: { x: 0.2, y: -0.3 } },
          { kind: "follow", start: 3.5, end: 4, target: "attention" },
        ],
      }).success
    ).toBe(true);
    expect(clipSchema.safeParse({ ...clip, shots: [{ kind: "dolly-zoom", start: 0, end: 1 }] }).success).toBe(
      false
    );
  });
});
