import { describe, expect, it } from "vitest";
import { CURSOR_TRAVEL_SECONDS } from "../recording/action-schedule";
import { createProject, createRecordingClip, createTextClip } from "../storyboard/storyboard-factories";
import {
  type Action,
  type AudioClip,
  type Clip,
  type Project,
  projectSchema,
} from "../storyboard/storyboard-schema";
import { clipEnd } from "../storyboard/track-resolution";
import {
  type BeatSnapScene,
  beatSyncProject,
  beatsInProject,
  snapActionsToBeats,
  snapBoardToBeats,
  snapProjectActionsToBeats,
  snapProjectCutsToBeats,
} from "./beat-snap";

/** Beats every `period` from `first` to `until`, with every fourth (from the first) a downbeat. */
function grid(period: number, first = 0, until = 60) {
  const beats: number[] = [];
  for (let at = first; at <= until + 1e-9; at += period) beats.push(Math.round(at * 1000) / 1000);
  return { beats, downbeats: beats.filter((_, index) => index % 4 === 0) };
}

const scene = (duration: number, overrides: Partial<BeatSnapScene> = {}): BeatSnapScene => ({
  duration,
  join: 0,
  minDuration: 0.1,
  maxDuration: 30,
  stiffness: 1,
  ...overrides,
});

const onBeat = (time: number, beats: number[]) => beats.some((beat) => Math.abs(beat - time) < 1e-6);

describe("snapBoardToBeats", () => {
  it("lands every cut and the end on a beat, downbeats when they're as close", () => {
    const beats = grid(0.5);
    const { durations, cuts } = snapBoardToBeats({
      scenes: [scene(2.1), scene(1.9), scene(2.2)],
      start: 0,
      ...beats,
    });
    expect(durations).toEqual([2, 2, 2]);
    expect(cuts).toEqual([2, 4, 6]);
  });

  it("puts the midpoint of a transition on the beat and keeps its length", () => {
    const beats = grid(0.5);
    const scenes = [scene(3.3), scene(2.9, { join: -0.4 })];
    const { durations, cuts } = snapBoardToBeats({ scenes, start: 0, ...beats, snapEnd: false });
    // Cut = end of the first scene minus half the overlap.
    expect(onBeat(durations[0] - 0.2, beats.beats)).toBe(true);
    expect(cuts[0]).toBeCloseTo(durations[0] - 0.2);
    expect(durations[1]).toBe(2.9);
    expect(cuts[1]).toBeNull();
  });

  it("weighs a recording's change dearer than a text card's against the pull of a downbeat", () => {
    const beats = grid(0.5);
    const stiff = snapBoardToBeats({ scenes: [scene(2.6, { stiffness: 1 })], start: 0, ...beats });
    const loose = snapBoardToBeats({ scenes: [scene(2.6, { stiffness: 0.25 })], start: 0, ...beats });
    expect(stiff.durations).toEqual([2.5]);
    expect(loose.durations).toEqual([2]);
  });

  it("never shortens a scene below its minimum", () => {
    const beats = grid(0.5);
    const { durations } = snapBoardToBeats({
      scenes: [scene(2.4, { minDuration: 2.3 })],
      start: 0,
      ...beats,
    });
    expect(durations[0]).toBeGreaterThanOrEqual(2.3);
    expect(onBeat(durations[0], beats.beats)).toBe(true);
  });

  it("leaves cuts with no beat in reach where they are", () => {
    const beats = grid(0.5, 20, 40);
    const { durations, cuts } = snapBoardToBeats({ scenes: [scene(2.1), scene(1.9)], start: 0, ...beats });
    expect(durations).toEqual([2.1, 1.9]);
    expect(cuts).toEqual([null, null]);
  });

  it("follows a scene's moved start into the next cut, so drift doesn't add up", () => {
    const beats = grid(0.5);
    const scenes = Array.from({ length: 8 }, () => scene(1.6, { stiffness: 0.25 }));
    const { durations, cuts } = snapBoardToBeats({ scenes, start: 0.3, ...beats });
    let start = 0.3;
    durations.forEach((duration, index) => {
      start += duration;
      expect(cuts[index]).toBeCloseTo(start);
      expect(onBeat(start, beats.beats)).toBe(true);
    });
    expect(Math.abs(start - (0.3 + 8 * 1.6))).toBeLessThanOrEqual(2);
  });
});

const music = (overrides: Partial<AudioClip> = {}): AudioClip => ({
  id: "music",
  name: "Bed",
  file: "imports/bed.mp3",
  kind: "music",
  start: 0,
  duration: 40,
  trimStart: 0,
  fileDuration: 60,
  volume: { value: 1, keyframes: [] },
  fadeIn: 0,
  fadeOut: 0,
  ...overrides,
});

function recording(start: number, duration: number, actions: Action[], id: string): Clip {
  const clip = createRecordingClip({ name: id, route: "/", start, duration });
  return { ...clip, id, source: { kind: "recording", route: "/", actions } };
}

function projectWith(clips: Clip[], audio: AudioClip[] = [music()]): Project {
  const project = createProject({ name: "Beat", now: new Date("2026-01-01T00:00:00Z") });
  return {
    ...project,
    videoTracks: [{ ...project.videoTracks[0], clips }],
    audioTracks: [{ ...project.audioTracks[0], clips: audio }],
  };
}

describe("beatsInProject", () => {
  it("places the beats the clip plays where it plays them", () => {
    const placed = beatsInProject(music({ start: 10, trimStart: 1, duration: 2 }), grid(0.5, 0, 10));
    expect(placed.beats).toEqual([10, 10.5, 11, 11.5, 12]);
    expect(placed.downbeats).toEqual([11]);
  });
});

describe("snapProjectCutsToBeats", () => {
  it("re-lays the scene track on the beat, keeps transitions, and moves overlays and sound effects along", () => {
    const intro = { ...createTextClip({ text: "Hi", start: 0, duration: 2.2 }), id: "intro" };
    const demo = recording(1.8, 3.4, [{ kind: "click", at: 2.5, target: "#go" }], "demo");
    const outro = { ...createTextClip({ text: "Bye", start: clipEnd(demo), duration: 1.7 }), id: "outro" };
    const overlay = { ...createTextClip({ text: "New", start: 2.0, duration: 1 }), id: "overlay" };
    const sfx = music({ id: "whoosh", kind: "sfx", start: 5.4, duration: 0.5, fileDuration: 1 });
    const base = projectWith([intro, demo, outro], [music(), sfx]);
    const project = {
      ...base,
      videoTracks: [...base.videoTracks, { id: "overlays", name: "Overlays", clips: [overlay] }],
    };
    const beats = grid(60 / 120, 0.1);
    const result = snapProjectCutsToBeats(project, "music", beats);
    expect(projectSchema.safeParse(result.project).success).toBe(true);
    const [a, b, c] = [...result.project.videoTracks[0].clips].sort((x, y) => x.start - y.start);
    // The transition between intro and demo keeps its 0.4 s, and its midpoint is on the beat.
    expect(clipEnd(a) - b.start).toBeCloseTo(0.4);
    expect(onBeat(clipEnd(a) - 0.2, beats.beats)).toBe(true);
    expect(onBeat(c.start, beats.beats)).toBe(true);
    expect(onBeat(clipEnd(c), beats.beats)).toBe(true);
    // The recording keeps its click and a tail after it.
    expect(b.duration).toBeGreaterThanOrEqual(2.5 + 0.1 + 0.4 - 1e-6);
    // The overlay started inside the demo, so it moved with it; the sfx started inside the outro.
    const overlayAfter = result.project.videoTracks[1].clips[0];
    expect(overlayAfter.start - overlay.start).toBeCloseTo(b.start - demo.start);
    const sfxAfter = result.project.audioTracks[0].clips.find((clip) => clip.id === "whoosh");
    expect((sfxAfter?.start ?? 0) - sfx.start).toBeCloseTo(c.start - outro.start);
    expect(result.project.audioTracks[0].clips.find((clip) => clip.id === "music")?.start).toBe(0);
    expect(result.snapped).toBe(3);
  });

  it("keeps a text card long enough to read, but never stretches one the author made shorter", () => {
    // A 2 s hook of five words reads in 0.9 + 5 × 0.3 = 2.4 s, so its floor is its own 2 s.
    const hook = {
      ...createTextClip({ text: "Ship launch videos in minutes", start: 0, duration: 2 }),
      id: "hook",
    };
    const demo = recording(2, 6, [{ kind: "click", at: 1, target: "#go" }], "demo");
    // Long, sparse beats pull the cut hard towards 1 s; the reading floor must hold it.
    const beats = { beats: [0, 1, 3, 5, 7, 9], downbeats: [1, 9] };
    const result = snapProjectCutsToBeats(projectWith([hook, demo]), "music", beats);
    const after = result.project.videoTracks[0].clips.find((clip) => clip.id === "hook");
    expect(after?.duration).toBeGreaterThanOrEqual(2 - 1e-6);
  });

  it("leaves the project alone without the music clip or beats under the scenes", () => {
    const project = projectWith([{ ...createTextClip({ text: "Hi", duration: 2.2 }), id: "t" }]);
    expect(snapProjectCutsToBeats(project, "missing", grid(0.5)).project).toBe(project);
    expect(snapProjectCutsToBeats(project, "music", { beats: [], downbeats: [] }).project).toBe(project);
  });
});

describe("snapActionsToBeats", () => {
  const beats = grid(0.5, 0, 20);

  it("moves clicks, presses and typing onto the nearest beat or half-beat", () => {
    const actions: Action[] = [
      { kind: "click", at: 1.08, target: "#a" },
      { kind: "type", at: 2.3, target: "#b", text: "hi" },
      { kind: "press", at: 3.62, key: "Enter" },
    ];
    const snapped = snapActionsToBeats(actions, 0, beats, { length: 6 });
    expect(snapped.map((action) => action.at)).toEqual([1, 2.25, 3.5]);
  });

  it("works in take time: a clip starting mid-bar snaps to the music, not its own clock", () => {
    const snapped = snapActionsToBeats([{ kind: "click", at: 1, target: "#a" }], 10.1, beats, { length: 4 });
    // Project 11.1 → beat 11 → take 0.9.
    expect(snapped[0].at).toBeCloseTo(0.9);
  });

  it("moves the cursor moves leading into a click with it and keeps the travel time", () => {
    const actions: Action[] = [
      { kind: "move", at: 0.3, target: "#a" },
      { kind: "click", at: 1.12, target: "#a" },
      { kind: "click", at: 1.9, target: "#b" },
    ];
    const snapped = snapActionsToBeats(actions, 0, beats, { length: 5 });
    expect(snapped[1].at).toBe(1);
    expect(snapped[0].at).toBeCloseTo(0.18);
    // 1.9 → 2.0 keeps a full cursor travel from the click before it.
    expect(snapped[2].at - snapped[1].at).toBeGreaterThanOrEqual(CURSOR_TRAVEL_SECONDS - 1e-6);
    expect(snapped[2].at).toBe(2);
  });

  it("won't snap a click closer to the one before it than the cursor needs", () => {
    const actions: Action[] = [
      { kind: "click", at: 1.0, target: "#a" },
      { kind: "click", at: 1.72, target: "#b" },
    ];
    const snapped = snapActionsToBeats(actions, 0, beats, { length: 5 });
    expect(snapped[1].at).toBe(1.75);
    expect(snapped[1].at - snapped[0].at).toBeGreaterThanOrEqual(CURSOR_TRAVEL_SECONDS);
  });

  it("stays inside the clip, keeping the tail after the last action", () => {
    const snapped = snapActionsToBeats([{ kind: "click", at: 2.62, target: "#a" }], 0, beats, { length: 3 });
    expect(snapped[0].at).toBeLessThanOrEqual(3 - 0.4 - 0.1 + 1e-6);
  });

  it("keeps order and never moves an action past the tolerance", () => {
    const actions: Action[] = [
      { kind: "press", at: 1.37, key: "a" },
      { kind: "press", at: 1.38, key: "b" },
    ];
    const snapped = snapActionsToBeats(actions, 0, beats, { length: 5, tolerance: 0.1 });
    expect(snapped[0].at).toBeLessThanOrEqual(snapped[1].at);
    for (const [index, action] of snapped.entries()) {
      expect(Math.abs(action.at - actions[index].at)).toBeLessThanOrEqual(0.1 + 1e-6);
    }
  });
});

describe("snapProjectActionsToBeats and beatSyncProject", () => {
  it("snaps recordings' actions and reports which clips re-record", () => {
    const demo = recording(0.1, 4, [{ kind: "click", at: 0.95, target: "#go" }], "demo");
    const text = { ...createTextClip({ text: "Hi", start: 4.1, duration: 2 }), id: "t" };
    const result = snapProjectActionsToBeats(projectWith([demo, text]), "music", grid(0.5));
    expect(result.changedClipIds).toEqual(["demo"]);
    const source = result.project.videoTracks[0].clips[0].source;
    expect(source.kind === "recording" && source.actions[0].at).toBeCloseTo(0.9);
  });

  it("snaps cuts, then actions at the clips' new places, and matches the storyboard", () => {
    const demo = recording(0, 3.3, [{ kind: "click", at: 1.08, target: "#go" }], "demo");
    const text = { ...createTextClip({ text: "Hi", start: 3.3, duration: 2.1 }), id: "t" };
    const result = beatSyncProject(projectWith([demo, text]), "music", grid(0.5));
    expect(projectSchema.safeParse(result.project).success).toBe(true);
    expect(result.snappedCuts).toBe(2);
    expect(result.rerecordClipIds).toEqual(["demo"]);
    const clips = result.project.videoTracks[0].clips;
    expect(onBeat(clipEnd(clips[0]), grid(0.5).beats)).toBe(true);
  });
});
