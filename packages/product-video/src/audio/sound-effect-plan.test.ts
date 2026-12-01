import { describe, expect, it } from "vitest";
import { createProject, createRecordingClip, createTextClip } from "../storyboard/storyboard-factories";
import {
  type Action,
  type AudioClip,
  type Clip,
  type Project,
  projectSchema,
  type TransitionKind,
} from "../storyboard/storyboard-schema";
import { sfxIntervals } from "./audio-ducking";
import { SOUND_EFFECTS, soundEffectFileDuration, synthesizeSoundEffect } from "./sound-effect-library";
import {
  applySoundEffects,
  hasAutoSoundEffects,
  KEY_TIMING_JITTER_SECONDS,
  MAX_KEY_TICKS_PER_SECOND,
  planSoundEffects,
  refreshSoundEffects,
} from "./sound-effect-plan";

const TRACK = "Sound effects";

function recording(
  id: string,
  start: number,
  duration: number,
  actions: Action[],
  extra: { trimStart?: number; captureLength?: number; transitionIn?: TransitionKind } = {}
): Clip {
  const clip = createRecordingClip({ name: id, route: "/", start, duration });
  return {
    ...clip,
    id,
    transitionIn: extra.transitionIn ?? "cut",
    source: {
      kind: "recording",
      route: "/",
      actions,
      ...(extra.trimStart ? { trimStart: extra.trimStart } : {}),
      ...(extra.captureLength ? { captureLength: extra.captureLength } : {}),
    },
  };
}

function text(id: string, start: number, duration: number, transitionIn: TransitionKind = "cut"): Clip {
  return { ...createTextClip({ text: id, start, duration }), id, transitionIn };
}

function project(clips: Clip[], fps: 30 | 60 = 60): Project {
  const base = createProject({ name: "Sfx", now: new Date("2026-01-01T00:00:00Z") });
  return {
    ...base,
    settings: { ...base.settings, fps },
    videoTracks: [{ ...base.videoTracks[0], clips } as Project["videoTracks"][number]],
  };
}

/** Project time where the effect is loudest. */
const peakOf = (clip: AudioClip) => {
  const id = clip.file.replace(/^sfx\/|\.wav$/g, "") as keyof typeof SOUND_EFFECTS;
  return clip.start - clip.trimStart + SOUND_EFFECTS[id].peakAt;
};
const ofKind = (clips: AudioClip[], prefix: string) =>
  clips.filter((clip) => clip.id.startsWith(`auto-${prefix}-`));

describe("planSoundEffects", () => {
  it("lands a click on the click's press frame", () => {
    const fps = 30;
    const clips = planSoundEffects(
      project([recording("r", 2, 4, [{ kind: "click", at: 1.01, target: "a" }])], fps)
    );
    const [click] = ofKind(clips, "click");
    // round(1.01 × 30) = frame 30 → 1 s into the take → 3 s into the project.
    expect(click).toBeDefined();
    expect(Math.abs(peakOf(click as AudioClip) - 3)).toBeLessThan(1 / fps);
    expect(click?.file).toMatch(/^sfx\/click-[12]\.wav$/);
    expect(click?.auto).toBe(true);
  });

  it("maps take time through the clip's trimmed start and skips actions trimmed away", () => {
    const clips = planSoundEffects(
      project([
        recording(
          "r",
          5,
          3,
          [
            { kind: "click", at: 0.5, target: "trimmed-off-start" },
            { kind: "click", at: 2.5, target: "shown" },
            { kind: "click", at: 4.5, target: "trimmed-off-end" },
          ],
          { trimStart: 1, captureLength: 5 }
        ),
      ])
    );
    const peaks = ofKind(clips, "click").map(peakOf);
    expect(peaks).toHaveLength(1);
    // 2.5 s into the take, 1.5 s into a clip that starts at 5 s.
    expect(Math.abs((peaks[0] ?? 0) - 6.5)).toBeLessThan(1 / 60);
  });

  it("skips clicks hidden by a transition and on hidden tracks", () => {
    const outgoing = recording("a", 0, 4, [{ kind: "click", at: 3.8, target: "x" }]);
    const incoming = recording("b", 3.5, 3, [], { transitionIn: "cut" });
    expect(ofKind(planSoundEffects(project([outgoing, incoming])), "click")).toHaveLength(0);

    const hidden = project([recording("r", 0, 3, [{ kind: "click", at: 1, target: "x" }])]);
    hidden.videoTracks[0] = { ...(hidden.videoTracks[0] as Project["videoTracks"][number]), hidden: true };
    expect(planSoundEffects(hidden)).toEqual([]);
  });

  it("ticks along typing, thinned to the density cap, with jitter of a few milliseconds", () => {
    const clips = planSoundEffects(
      project([
        recording("r", 0, 5, [{ kind: "type", at: 1, target: "input", text: "hello world, it’s me" }]),
      ])
    );
    const keys = ofKind(clips, "key").map(peakOf);
    expect(keys.length).toBeGreaterThan(5);
    expect(keys.length).toBeLessThanOrEqual(Math.ceil((20 / 20) * MAX_KEY_TICKS_PER_SECOND) + 1);
    const gaps = keys.slice(1).map((time, index) => time - (keys[index] ?? 0));
    for (const gap of gaps)
      expect(gap).toBeGreaterThan(1 / MAX_KEY_TICKS_PER_SECOND - 2 * KEY_TIMING_JITTER_SECONDS - 1e-6);
    // Typing starts on the action's frame, give or take the jitter.
    expect(Math.abs((keys[0] ?? 0) - 1)).toBeLessThanOrEqual(KEY_TIMING_JITTER_SECONDS + 1e-6);
    // Several voices, never the same one twice in a row.
    const files = ofKind(clips, "key").map((clip) => clip.file);
    expect(new Set(files).size).toBeGreaterThan(1);
    for (const [index, file] of files.slice(1).entries()) expect(file).not.toBe(files[index]);
    // Gains sit in the quiet range and vary.
    const gains = ofKind(clips, "key").map((clip) => 20 * Math.log10(clip.volume.value));
    for (const gain of gains) expect(gain).toBeGreaterThanOrEqual(-28);
    expect(new Set(gains).size).toBeGreaterThan(1);
  });

  it("centres a whoosh on moving transitions and leaves cuts and crossfades silent", () => {
    const clips = planSoundEffects(
      project([
        recording("a", 0, 3, []),
        recording("b", 2.5, 3, [], { transitionIn: "zoom-through" }),
        recording("c", 4.5, 3, [], { transitionIn: "slide" }),
        recording("d", 7, 3, [], { transitionIn: "crossfade" }),
        recording("e", 9.5, 3, [], { transitionIn: "cut" }),
      ])
    );
    const whooshes = ofKind(clips, "whoosh");
    expect(whooshes.map((clip) => clip.id)).toEqual(["auto-whoosh-b", "auto-whoosh-c"]);
    // b overlaps a over 2.5–3 → midpoint 2.75; c overlaps b over 4.5–5.5 → 5, long enough for the long whoosh.
    expect(peakOf(whooshes[0] as AudioClip)).toBeCloseTo(2.75, 5);
    expect(whooshes[0]?.file).toBe("sfx/whoosh-short.wav");
    expect(peakOf(whooshes[1] as AudioClip)).toBeCloseTo(5, 5);
    expect(whooshes[1]?.file).toBe("sfx/whoosh-long.wav");
  });

  it("trims an effect that would start before 0 instead of moving its peak", () => {
    const clips = planSoundEffects(
      project([recording("a", 0, 0.5, []), recording("b", 0.1, 3, [], { transitionIn: "slide" })])
    );
    const [whoosh] = ofKind(clips, "whoosh");
    expect(whoosh?.start).toBe(0);
    expect(whoosh?.trimStart).toBeGreaterThan(0);
    expect(peakOf(whoosh as AudioClip)).toBeCloseTo(0.3, 5);
  });

  it("builds a riser into the end card and pops other text cards in", () => {
    const clips = planSoundEffects(
      project([text("hook", 0, 2), recording("r", 2, 4, []), text("end", 5.5, 2.5, "zoom-through")])
    );
    const [rise] = ofKind(clips, "rise");
    // The end card blends in over 5.5–6, so it's revealed at 5.75; it gets the riser, not a whoosh.
    expect(peakOf(rise as AudioClip)).toBeCloseTo(5.75, 5);
    expect(ofKind(clips, "whoosh")).toHaveLength(0);
    expect(ofKind(clips, "pop").map((clip) => clip.id)).toEqual(["auto-pop-hook"]);
  });

  it("stops effects at the end of the video so they don't lengthen it", () => {
    const clips = planSoundEffects(
      project([recording("r", 0, 2, [{ kind: "click", at: 1.98, target: "x" }])])
    );
    for (const clip of clips) expect(clip.start + clip.duration).toBeLessThanOrEqual(2 + 1e-6);
  });

  it("is deterministic, and makes clips the schema accepts", () => {
    const make = () =>
      project([
        recording("r", 0, 6, [
          { kind: "click", at: 0.8, target: "a" },
          { kind: "type", at: 1.2, target: "b", text: "Launch week" },
          { kind: "press", at: 2.4, key: "Enter" },
        ]),
        text("end", 5.6, 2, "cross-blur"),
      ]);
    const first = planSoundEffects(make());
    expect(planSoundEffects(make())).toEqual(first);
    const applied = refreshSoundEffects(make(), TRACK);
    expect(() => projectSchema.parse(applied)).not.toThrow();
  });
});

describe("applySoundEffects", () => {
  const authored: AudioClip = {
    id: "mine",
    name: "Mine",
    file: "imports/mine.wav",
    kind: "sfx",
    start: 1,
    duration: 0.5,
    trimStart: 0,
    fileDuration: 0.5,
    volume: { value: 1, keyframes: [] },
    fadeIn: 0,
    fadeOut: 0,
  };

  it("adds a sound effects track, then refreshing replaces only auto clips", () => {
    const base = project([recording("r", 0, 4, [{ kind: "click", at: 1, target: "a" }])]);
    const first = refreshSoundEffects(base, TRACK);
    expect(first.audioTracks).toHaveLength(base.audioTracks.length + 1);
    expect(first.audioTracks.at(-1)?.name).toBe(TRACK);
    expect(hasAutoSoundEffects(first)).toBe(true);

    const withMine = {
      ...first,
      audioTracks: first.audioTracks.map((track, index, all) =>
        index === all.length - 1 ? { ...track, clips: [...track.clips, authored] } : track
      ),
    };
    const moved = {
      ...withMine,
      videoTracks: [
        {
          ...(withMine.videoTracks[0] as Project["videoTracks"][number]),
          clips: [recording("r", 0, 4, [{ kind: "click", at: 2, target: "a" }])],
        },
      ],
    };
    const second = refreshSoundEffects(moved, TRACK);
    expect(second.audioTracks).toHaveLength(first.audioTracks.length);
    const clips = second.audioTracks.at(-1)?.clips ?? [];
    expect(clips.find((clip) => clip.id === "mine")).toEqual(authored);
    expect(clips.filter((clip) => clip.auto).map(peakOf)).toEqual([expect.closeTo(2, 3)]);
  });

  it("clears auto clips when there is nothing left to place, and leaves a locked track alone", () => {
    const placed = refreshSoundEffects(
      project([recording("r", 0, 4, [{ kind: "click", at: 1, target: "a" }])]),
      TRACK
    );
    expect(hasAutoSoundEffects(applySoundEffects(placed, [], TRACK))).toBe(false);

    const locked = {
      ...placed,
      audioTracks: placed.audioTracks.map((track) =>
        track.name === TRACK ? { ...track, locked: true } : track
      ),
    };
    expect(applySoundEffects(locked, [], TRACK)).toBe(locked);
  });

  it("auto effects don't duck music", () => {
    const placed = refreshSoundEffects(
      project([recording("r", 0, 4, [{ kind: "click", at: 1, target: "a" }])]),
      TRACK
    );
    expect(sfxIntervals(placed.audioTracks)).toEqual([]);
  });
});

describe("sound effect library", () => {
  it("synthesises the same samples every time, peaking just under full scale", () => {
    for (const id of Object.keys(SOUND_EFFECTS) as Array<keyof typeof SOUND_EFFECTS>) {
      const samples = synthesizeSoundEffect(id);
      expect(samples).toEqual(synthesizeSoundEffect(id));
      expect(samples.length / SOUND_EFFECTS[id].sampleRate).toBeCloseTo(soundEffectFileDuration(id), 6);
      const peak = samples.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
      expect(peak).toBeCloseTo(10 ** (-1 / 20), 3);
      expect(samples.every(Number.isFinite)).toBe(true);
    }
  });
});
