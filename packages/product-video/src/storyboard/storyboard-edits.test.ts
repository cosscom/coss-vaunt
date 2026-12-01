import { describe, expect, it } from "vitest";
import { captureHash, captureSpecFor } from "../recording/capture-hash";
import {
  addKeyframesAt,
  addVideoTrack,
  clipLocalTime,
  copyKeyframes,
  duplicateClip,
  duplicateClips,
  duplicateVideoTrack,
  editLocalTime,
  editTimeFor,
  ensureVideoTrack,
  findClip,
  frameLocalTime,
  incomingOverlap,
  keyframePasteTime,
  keyframeTimes,
  keyPoseBefore,
  keyStaticPose,
  moveClip,
  moveClips,
  moveKeyframe,
  nearestValidStart,
  pasteClips,
  pasteKeyframes,
  placeClip,
  placeClipNearest,
  quantiseClipKeyframes,
  quantiseProjectKeyframes,
  removeClip,
  removeKeyframe,
  removeLanes,
  removeTransition,
  removeVideoTrack,
  resetCamera,
  resetPropertyGroup,
  setClipDuration,
  setCompoundPropertyAt,
  setKeyframeEase,
  setPropertyAt,
  setTransitionLength,
  shiftKeyframes,
  snapToFrame,
  spansAreValid,
  splitClip,
  toggleKeyframeAt,
  toggleKeyframesAt,
  trimClip,
} from "./storyboard-edits";
import { createProject, createRecordingClip, createTextClip } from "./storyboard-factories";
import { type Clip, type Project, projectSchema } from "./storyboard-schema";

const clip: Clip = {
  id: "c",
  name: "Clip",
  start: 0,
  duration: 4,
  transitionIn: "crossfade",
  properties: {},
  source: { kind: "text", text: "Hi", size: "title", align: "center", weight: 600 },
};

describe("setPropertyAt", () => {
  it("changes the static value when the property has no keyframes", () => {
    const next = setPropertyAt(clip, "rotateY", 2, 25);
    expect(next.properties.rotateY).toEqual({ value: 25, keyframes: [] });
  });

  it("adds a keyframe at the playhead when the property is already keyframed", () => {
    const keyed = toggleKeyframeAt(clip, "zoom", 0);
    const next = setPropertyAt(keyed, "zoom", 3, 1.6);
    expect(next.properties.zoom?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [0, 1],
      [3, 1.6],
    ]);
  });

  it("clamps to the property's range", () => {
    expect(setPropertyAt(clip, "zoom", 0, 99).properties.zoom?.value).toBe(10);
  });
});

describe("toggleKeyframeAt", () => {
  it("removes the keyframe at the playhead and keeps its value when it was the last one", () => {
    const keyed = setPropertyAt(toggleKeyframeAt(clip, "fov", 1), "fov", 1, 50);
    const cleared = toggleKeyframeAt(keyed, "fov", 1);
    expect(cleared.properties.fov).toEqual({ value: 50, keyframes: [] });
  });
});

function projectWith(...clips: Clip[]): Project {
  const project = createProject({ name: "Edits", now: new Date("2026-11-17T10:00:00Z") });
  return clips.reduce((current, next) => placeClip(current, 0, next), project);
}

const text = (id: string, start: number, duration = 3): Clip => ({
  ...createTextClip({ text: id, start, duration }),
  id,
});

const starts = (project: Project, trackIndex = 0) =>
  project.videoTracks[trackIndex]?.clips.map((candidate) => [
    candidate.id,
    candidate.start,
    candidate.duration,
  ]);

describe("spansAreValid", () => {
  it("matches the track schema", () => {
    expect(
      spansAreValid([
        { start: 0, duration: 3 },
        { start: 2.4, duration: 3 },
      ])
    ).toBe(true);
    expect(
      spansAreValid([
        { start: 0, duration: 5 },
        { start: 2.5, duration: 3 },
      ])
    ).toBe(false);
    expect(
      spansAreValid([
        { start: 0, duration: 1 },
        { start: 0, duration: 3 },
      ])
    ).toBe(false);
  });
});

describe("nearestValidStart", () => {
  it("keeps a valid start", () => {
    expect(nearestValidStart([{ start: 0, duration: 3 }], 3, 2.4)).toBe(2.4);
  });

  it("clamps an overlap to two seconds", () => {
    expect(nearestValidStart([{ start: 0, duration: 6 }], 4, 3)).toBe(4);
  });

  it("never covers a short clip", () => {
    expect(nearestValidStart([{ start: 0, duration: 1 }], 3, 0)).toBeCloseTo(0.1);
  });
});

describe("placeClip", () => {
  it("places at the clip's start when it fits, otherwise after the last clip", () => {
    const project = projectWith(text("a", 0), text("b", 0));
    expect(starts(project)).toEqual([
      ["a", 0, 3],
      ["b", 3, 3],
    ]);
    expect(projectSchema.safeParse(project).success).toBe(true);
  });
});

describe("moveClip", () => {
  it("creates an overlap when dragged over the previous clip", () => {
    const project = moveClip(projectWith(text("a", 0), text("b", 3)), "b", { start: 2.4, trackIndex: 0 });
    expect(starts(project)).toEqual([
      ["a", 0, 3],
      ["b", 2.4, 3],
    ]);
    expect(incomingOverlap(project.videoTracks[0], "b")).toBeCloseTo(0.6);
  });

  it("clamps rather than producing an invalid track", () => {
    const project = moveClip(projectWith(text("a", 0, 6), text("b", 6, 4)), "b", { start: 1, trackIndex: 0 });
    expect(findClip(project, "b")?.start).toBe(4);
    expect(projectSchema.safeParse(project).success).toBe(true);
  });

  it("moves a clip to another track", () => {
    const base = addVideoTrack(projectWith(text("a", 0), text("b", 3)), "Video 2");
    const project = moveClip(base, "b", { start: 1, trackIndex: 1 });
    expect(starts(project, 0)).toEqual([["a", 0, 3]]);
    expect(starts(project, 1)).toEqual([["b", 1, 3]]);
  });
});

describe("trimClip", () => {
  it("caps recordings at a minute", () => {
    const recording = { ...createRecordingClip({ name: "Rec", route: "/home" }), id: "r" };
    expect(findClip(trimClip(projectWith(recording), "r", "end", 90), "r")?.duration).toBe(60);
  });

  it("stops the end edge at the next clip's overlap limit", () => {
    const project = trimClip(projectWith(text("a", 0, 3), text("b", 3, 3)), "a", "end", 9);
    expect(findClip(project, "a")?.duration).toBe(5);
    expect(projectSchema.safeParse(project).success).toBe(true);
  });

  it("keeps camera shots on the same moments when trimming the start", () => {
    const shot = { ...text("a", 0, 4), shots: [{ kind: "push-in" as const, start: 1.5, end: 3.5 }] };
    const clip = findClip(trimClip(projectWith(shot), "a", "start", 1), "a");
    expect(clip?.shots).toEqual([{ kind: "push-in", start: 0.5, end: 2.5 }]);
  });

  it("keeps keyframes in place when trimming the start", () => {
    const keyed = setPropertyAt(toggleKeyframeAt(text("a", 0, 4), "zoom", 2), "zoom", 2, 1.5);
    const project = trimClip(projectWith(keyed), "a", "start", 1);
    const clip = findClip(project, "a");
    expect([clip?.start, clip?.duration, clip?.properties.zoom?.keyframes[0]?.at]).toEqual([1, 3, 1]);
  });

  it("pulls keyframes inside when trimming the end", () => {
    const keyed = toggleKeyframeAt(text("a", 0, 4), "zoom", 3.5);
    const clip = findClip(setClipDuration(projectWith(keyed), "a", 2), "a");
    expect(clip?.properties.zoom?.keyframes[0]?.at).toBe(2);
  });

  it("moves an import's trim with its start edge", () => {
    const imported: Clip = {
      ...text("i", 2, 4),
      source: {
        kind: "import",
        file: "imports/a.mp4",
        trimStart: 1,
        fileDuration: 10,
        width: 1920,
        height: 1080,
      },
    };
    const project = trimClip(projectWith(imported), "i", "start", 0);
    const clip = findClip(project, "i");
    expect([clip?.start, clip?.duration, clip?.source.kind === "import" && clip.source.trimStart]).toEqual([
      1, 5, 0,
    ]);
  });

  describe("recordings", () => {
    const recorded = (): Clip => {
      const base = createRecordingClip({ name: "Rec", route: "/home" });
      if (base.source.kind !== "recording") throw new Error("not a recording");
      return {
        ...base,
        id: "r",
        start: 0,
        duration: 10,
        source: {
          ...base.source,
          take: "0123456789abcdef",
          actions: [
            { kind: "press", at: 1, key: "Tab" },
            { kind: "press", at: 6, key: "Enter" },
          ],
        },
      };
    };
    const sourceOf = (project: ReturnType<typeof projectWith>) => {
      const clip = findClip(project, "r");
      if (clip?.source.kind !== "recording") throw new Error("not a recording");
      return { clip, source: clip.source };
    };

    it("plays the take from the trimmed point when the start edge moves later", () => {
      const before = projectWith(recorded());
      const after = trimClip(before, "r", "start", 4);
      const { clip, source } = sourceOf(after);
      expect([clip.start, clip.duration, source.trimStart, source.captureLength]).toEqual([4, 6, 4, 10]);
      expect(source.actions.map((action) => action.at)).toEqual([1, 6]);
      expect(projectSchema.safeParse(after).success).toBe(true);
      expect(captureSpecFor({ project: after, clip }).duration).toBe(10);
      expect(captureHash(captureSpecFor({ project: after, clip }))).toBe(
        captureHash(captureSpecFor({ project: before, clip: recorded() }))
      );
    });

    it("keeps the trim when the end is then extended, and lets the start back out to the take's start", () => {
      const trimmed = trimClip(projectWith(recorded()), "r", "start", 4);
      const extended = sourceOf(trimClip(trimmed, "r", "end", 20));
      expect([extended.clip.duration, extended.source.trimStart, extended.source.captureLength]).toEqual([
        16, 4, 20,
      ]);
      const restored = sourceOf(trimClip(trimmed, "r", "start", -3));
      expect([restored.clip.start, restored.clip.duration, restored.source.trimStart]).toEqual([
        0,
        10,
        undefined,
      ]);
      expect(restored.source.captureLength).toBeUndefined();
    });

    it("splits a trimmed recording at the right point in its take", () => {
      const trimmed = trimClip(projectWith(recorded()), "r", "start", 4);
      const split = splitClip(trimmed, "r", 5);
      if (!split) throw new Error("didn't split");
      const { project, clipId } = split;
      const tail = findClip(project, clipId);
      if (tail?.source.kind !== "recording") throw new Error("not a recording");
      expect(tail.source.actions.map((action) => action.at)).toEqual([1]);
      expect(projectSchema.safeParse(project).success).toBe(true);
    });
  });
});

describe("removeClip and duplicateClip", () => {
  it("duplicates after the original with fresh ids", () => {
    const keyed = toggleKeyframeAt(text("a", 0), "zoom", 1);
    const result = duplicateClip(projectWith(keyed), "a");
    const copy = result && findClip(result.project, result.clipId);
    expect(copy?.start).toBe(3);
    expect(copy?.properties.zoom?.keyframes[0]?.id).not.toBe(keyed.properties.zoom?.keyframes[0]?.id);
    expect(removeClip(result?.project ?? projectWith(), "a").videoTracks[0].clips).toHaveLength(1);
  });
});

describe("keyframe edits", () => {
  const keyed = setPropertyAt(toggleKeyframeAt(toggleKeyframeAt(clip, "zoom", 0), "zoom", 3), "zoom", 3, 1.6);
  const late = keyed.properties.zoom?.keyframes[1]?.id ?? "";

  it("retimes a keyframe within the clip", () => {
    expect(moveKeyframe(keyed, "zoom", late, 2).properties.zoom?.keyframes.map((k) => k.at)).toEqual([0, 2]);
    expect(moveKeyframe(keyed, "zoom", late, 9).properties.zoom?.keyframes[1]?.at).toBe(4);
  });

  it("sets a keyframe's ease", () => {
    expect(setKeyframeEase(keyed, "zoom", late, "hold").properties.zoom?.keyframes[1]?.ease).toBe("hold");
  });

  it("removes a keyframe", () => {
    expect(removeKeyframe(keyed, "zoom", late).properties.zoom?.keyframes).toHaveLength(1);
  });
});

describe("clipLocalTime", () => {
  it("holds at the clip's ends", () => {
    expect([clipLocalTime(clip, -1), clipLocalTime(clip, 2), clipLocalTime(clip, 9)]).toEqual([0, 2, 4]);
  });
});

describe("splitClip", () => {
  it("cuts a clip in two that animate the same", () => {
    const keyed = setPropertyAt(
      toggleKeyframeAt(toggleKeyframeAt(text("a", 0, 4), "zoom", 0), "zoom", 4),
      "zoom",
      4,
      2
    );
    const result = splitClip(projectWith(keyed), "a", 1);
    const head = result && findClip(result.project, "a");
    const tail = result && findClip(result.project, result.clipId);
    expect([head?.duration, tail?.start, tail?.duration]).toEqual([1, 1, 3]);
    const headKeys = head?.properties.zoom?.keyframes.map((k) => [k.at, k.value]);
    const tailKeys = tail?.properties.zoom?.keyframes.map((k) => [k.at, k.value]);
    expect(headKeys?.[1]?.[0]).toBe(1);
    expect(tailKeys?.[0]).toEqual([0, headKeys?.[1]?.[1]]);
    expect(tailKeys?.[1]).toEqual([3, 2]);
    expect(result && projectSchema.safeParse(result.project).success).toBe(true);
  });

  it("splits camera shots with the clip, re-pointing the tail's action targets", () => {
    const recording: Clip = {
      ...createRecordingClip({ name: "Rec", route: "/home", duration: 6 }),
      id: "r",
      source: {
        kind: "recording",
        route: "/home",
        actions: [
          { kind: "click", at: 1, target: "#a" },
          { kind: "click", at: 4, target: "#b" },
        ],
      },
      shots: [
        { kind: "push-in", start: 0.5, end: 3.4, target: { actionIndex: 0 } },
        { kind: "rack-focus", start: 3, end: 6, target: { actionIndex: 1 } },
      ],
    };
    const result = splitClip(projectWith(recording), "r", 3.2);
    const head = result && findClip(result.project, "r");
    const tail = result && findClip(result.project, result.clipId);
    expect(head?.shots?.map((shot) => [shot.kind, shot.start, shot.end])).toEqual([
      ["push-in", 0.5, 3.2],
      ["rack-focus", 3, 3.2],
    ]);
    expect(tail?.shots).toEqual([
      { kind: "push-in", start: 0, end: 0.2, target: "attention" },
      { kind: "rack-focus", start: 0, end: 2.8, target: { actionIndex: 0 } },
    ]);
    expect(result && projectSchema.safeParse(result.project).success).toBe(true);
  });

  it("refuses a cut at the edge", () => {
    expect(splitClip(projectWith(text("a", 0)), "a", 0)).toBeNull();
  });
});

describe("multi-clip edits", () => {
  it("duplicates a selection after its span, keeping spacing", () => {
    const result = duplicateClips(projectWith(text("a", 0, 2), text("b", 3, 2)), ["a", "b"]);
    expect(result.project.videoTracks[0].clips.map((c) => c.start)).toEqual([0, 3, 5, 8]);
  });

  it("pastes at a time on the original tracks", () => {
    const base = addVideoTrack(projectWith(text("a", 0, 2)), "Video 2");
    const result = pasteClips(base, [{ clip: text("t", 1, 2), trackIndex: 1 }], 6);
    expect(starts(result.project, 1)?.map(([, start]) => start)).toEqual([6]);
  });

  it("moves a selection together or not at all", () => {
    const base = projectWith(text("a", 0, 2), text("b", 2, 2), text("c", 6, 2));
    expect(starts(moveClips(base, ["a", "b"], 1) ?? base)?.map(([, start]) => start)).toEqual([1, 3, 6]);
    expect(moveClips(base, ["a", "b"], -1)).toBeNull();
    expect(moveClips(base, ["a", "b"], 6)).toBeNull();
  });
});

describe("track edits", () => {
  it("duplicates a track with fresh ids and keeps the last track", () => {
    const base = projectWith(text("a", 0));
    const copied = duplicateVideoTrack(base, 0, "Video 2");
    expect(copied.videoTracks[1]?.clips[0]?.id).not.toBe("a");
    expect(removeVideoTrack(base, 0)).toBe(base);
    expect(removeVideoTrack(copied, 0).videoTracks).toHaveLength(1);
  });

  it("adds a track only for the index one above the top track", () => {
    const base = projectWith(text("a", 0));
    expect(ensureVideoTrack(base, 0, "Video 2")).toBe(base);
    const added = ensureVideoTrack(base, 1, "Video 2");
    expect(added.videoTracks.map((track) => track.name)).toEqual([base.videoTracks[0]?.name, "Video 2"]);
    expect(moveClip(added, "a", { start: 0, trackIndex: 1 }).videoTracks[1]?.clips[0]?.id).toBe("a");
  });
});

describe("transition edits", () => {
  it("sets and removes the overlap", () => {
    const base = projectWith(text("a", 0), text("b", 3));
    expect(findClip(setTransitionLength(base, "b", 1), "b")?.start).toBe(2);
    expect(findClip(setTransitionLength(base, "b", 5), "b")?.start).toBe(1);
    expect(findClip(removeTransition(setTransitionLength(base, "b", 1), "b"), "b")?.start).toBe(3);
  });
});

describe("keyframe group edits", () => {
  it("adds, toggles and shifts keyframes together", () => {
    const camera = ["cameraX", "zoom"] as const;
    const keyed = addKeyframesAt(clip, camera, 1);
    expect(keyframeTimes(keyed)).toEqual([1]);
    expect(keyframeTimes(toggleKeyframesAt(keyed, camera, 1))).toEqual([]);
    const refs = camera.map((key) => ({ key, keyframeId: keyed.properties[key]?.keyframes[0]?.id ?? "" }));
    expect(keyframeTimes(shiftKeyframes(keyed, refs, 9))).toEqual([4]);
    expect(resetCamera(keyed).properties).toEqual({});
  });
});

describe("removeLanes", () => {
  it("resets the lanes' properties to their defaults, keyframes and value, and leaves the rest", () => {
    const keyed = setPropertyAt(setPropertyAt(toggleKeyframeAt(clip, "zoom", 0), "zoom", 0, 1), "zoom", 2, 2);
    const posed = { ...keyed, properties: { ...keyed.properties, scale: { value: 0.5, keyframes: [] } } };
    const next = removeLanes(posed, ["zoom", "fov"]);
    expect(next.properties.zoom).toBeUndefined();
    expect(next.properties.fov).toBeUndefined();
    expect(next.properties.scale).toEqual({ value: 0.5, keyframes: [] });
  });
});

describe("placeClipNearest", () => {
  it("drops onto the nearest valid start", () => {
    const project = placeClipNearest(projectWith(text("a", 0, 4)), 0, text("b", 1, 3));
    expect(findClip(project, "b")?.start).toBe(2);
  });
});

describe("keyframe copy and paste", () => {
  const keyed = setPropertyAt(
    setPropertyAt(toggleKeyframeAt(toggleKeyframeAt(clip, "zoom", 1), "zoom", 1.5), "zoom", 1.5, 2),
    "zoom",
    1,
    1.2
  );
  const refs = (keyed.properties.zoom?.keyframes ?? []).map((k) => ({
    key: "zoom" as const,
    keyframeId: k.id,
  }));

  it("pastes five frames after the anchor", () => {
    expect(keyframePasteTime(1, 60)).toBeCloseTo(1 + 5 / 60);
    expect(keyframePasteTime(2, 30)).toBeCloseTo(2 + 1 / 6);
  });

  it("keeps relative timing, values and eases, and returns the new refs", () => {
    const copied = copyKeyframes(keyed, refs);
    const result = pasteKeyframes(keyed, copied, 2.5);
    expect(result.clip.properties.zoom?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [1, 1.2],
      [1.5, 2],
      [2.5, 1.2],
      [3, 2],
    ]);
    expect(result.refs).toHaveLength(2);
  });

  it("clamps within the clip and can target another lane", () => {
    const result = pasteKeyframes(keyed, copyKeyframes(keyed, refs), 3.8, "scale");
    expect(result.clip.properties.scale?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [3.8, 1.2],
      [4, 2],
    ]);
  });
});

describe("frame grid", () => {
  it("snaps project time to frames and converts to clip time", () => {
    expect(snapToFrame(0.0342, 30)).toBeCloseTo(1 / 30);
    expect(snapToFrame(1.01, 30)).toBeCloseTo(1);
    expect(frameLocalTime({ start: 3.7, duration: 4 }, 3.7342, 30)).toBeCloseTo(3.7333 - 3.7, 3);
  });

  it("normalises off-grid keyframes in project time and keeps one per frame", () => {
    const offGrid: Clip = {
      ...text("a", 3.7, 4),
      properties: {
        rotateX: {
          value: 0,
          keyframes: [
            { id: "k1", at: 0.0407, value: -22.5, ease: "ease-in-out" },
            { id: "k2", at: 0.045, value: -20, ease: "ease-in-out" },
            { id: "k3", at: 3.2675, value: 7, ease: "ease-in-out" },
          ],
        },
      },
    };
    const fixed = quantiseClipKeyframes(offGrid, 30);
    const frames = fixed.properties.rotateX?.keyframes.map((k) => (fixed.start + k.at) * 30);
    expect(frames?.map((frame) => Math.abs(frame - Math.round(frame)) < 1e-6)).toEqual([true, true]);
    expect(fixed.properties.rotateX?.keyframes.map((k) => k.value)).toEqual([-20, 7]);
    expect(quantiseClipKeyframes(fixed, 30)).toBe(fixed);
  });

  it("leaves an on-grid project untouched", () => {
    const project = projectWith(toggleKeyframeAt(text("a", 0), "zoom", 1));
    expect(quantiseProjectKeyframes(project)).toBe(project);
  });
});

describe("setCompoundPropertyAt", () => {
  it("keys every rotation axis once any axis is keyed", () => {
    const keyed = setPropertyAt(toggleKeyframeAt(clip, "rotateX", 0), "rotateX", 0, -20);
    const edited = setCompoundPropertyAt(keyed, "rotateY", 2, 30);
    expect(Object.keys(edited.properties).sort()).toEqual(["rotateX", "rotateY", "rotateZ"]);
    expect(edited.properties.rotateY?.keyframes.map((k) => [k.at, k.value])).toEqual([[2, 30]]);
    expect(edited.properties.rotateZ?.keyframes.map((k) => [k.at, k.value])).toEqual([[2, 0]]);
    expect(edited.properties.rotateX?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [0, -20],
      [2, -20],
    ]);
  });

  it("changes only the static value when no axis is keyed, and never touches another compound", () => {
    const edited = setCompoundPropertyAt(toggleKeyframeAt(clip, "cameraY", 0), "rotateY", 1, 15);
    expect(edited.properties.rotateY).toEqual({ value: 15, keyframes: [] });
    expect(edited.properties.rotateZ).toBeUndefined();
  });
});

describe("editTimeFor", () => {
  const keyed = toggleKeyframeAt(clip, "rotateX", 1);
  const ref = { key: "rotateX" as const, keyframeId: keyed.properties.rotateX?.keyframes[0]?.id ?? "" };

  it("prefers a selected keyframe within half a frame of the playhead", () => {
    expect(editTimeFor(keyed, ["rotateX", "rotateY"], [ref], 1.01, 30)).toBe(1);
  });

  it("uses the playhead when the selected keyframe is further away or on another property", () => {
    expect(editTimeFor(keyed, ["rotateX"], [ref], 1.5, 30)).toBe(1.5);
    expect(editTimeFor(keyed, ["cameraX"], [ref], 1.01, 30)).toBe(1.01);
  });
});

describe("editLocalTime", () => {
  const recording = { start: 2.5, duration: 4 };

  it("lands an edit at or past the clip's end on its last drawn frame", () => {
    expect(editLocalTime(recording, 6.5, 60)).toBeCloseTo(4 - 1 / 60);
    expect(editLocalTime(recording, 9, 60)).toBeCloseTo(4 - 1 / 60);
    expect(editLocalTime({ start: 3.7, duration: 4 }, 7.7, 30)).toBeCloseTo(230 / 30 - 3.7);
  });

  it("keeps frames inside the clip and holds before its start", () => {
    expect(editLocalTime(recording, 3.8, 60)).toBeCloseTo(1.3);
    expect(editLocalTime(recording, 6.5 - 1 / 60, 60)).toBeCloseTo(4 - 1 / 60);
    expect(editLocalTime(recording, 1, 60)).toBe(0);
  });
});

describe("keyStaticPose", () => {
  it("keys static values that differ from the default and leaves default or keyed ones alone", () => {
    const posed = setPropertyAt(setPropertyAt(clip, "rotateX", 0, -25), "rotateZ", 0, 0);
    const keyed = keyStaticPose(posed, ["rotateX", "rotateY", "rotateZ"], 0);
    expect(keyed.properties.rotateX?.keyframes.map((k) => [k.at, k.value])).toEqual([[0, -25]]);
    expect(keyed.properties.rotateY).toBeUndefined();
    expect(keyed.properties.rotateZ?.keyframes).toEqual([]);
    expect(keyStaticPose(keyed, ["rotateX"], 2)).toBe(keyed);
  });
});

describe("keyPoseBefore", () => {
  const rotation = ["rotateX", "rotateY", "rotateZ"] as const;
  const posed = setCompoundPropertyAt(setCompoundPropertyAt(clip, "rotateX", 0, -25), "rotateY", 0, -40);

  it("animates from a static pose to an edit made at a later time", () => {
    const end = 4 - 1 / 60;
    const edited = setCompoundPropertyAt(keyPoseBefore(posed, rotation, end, 0), "rotateX", end, 20);
    expect(edited.properties.rotateX?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [0, -25],
      [end, 20],
    ]);
    expect(edited.properties.rotateY?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [0, -40],
      [end, -40],
    ]);
    expect(edited.properties.rotateZ?.keyframes.map((k) => [k.at, k.value])).toEqual([[end, 0]]);
  });

  it("keys a pose set mid-clip at the clip start when the next edit is later", () => {
    const edited = keyPoseBefore(posed, rotation, 3, 1.3);
    expect(keyframeTimes(edited)).toEqual([0]);
  });

  it("keeps the pose at its own time when the next edit is earlier", () => {
    const edited = keyPoseBefore(posed, rotation, 1, 3);
    expect(keyframeTimes(edited)).toEqual([3]);
  });

  it("stays static for edits at the same frame and for poses at their defaults", () => {
    expect(keyPoseBefore(posed, rotation, 1 / 240, 0)).toBe(posed);
    expect(keyPoseBefore(clip, rotation, 3, 0)).toBe(clip);
  });

  it("keeps the start pose when the first diamond is clicked later in the clip", () => {
    const toggled = toggleKeyframesAt(keyPoseBefore(posed, rotation, 3, 0), rotation, 3);
    const edited = setCompoundPropertyAt(toggled, "rotateX", 3, 20);
    expect(edited.properties.rotateX?.keyframes.map((k) => [k.at, k.value])).toEqual([
      [0, -25],
      [3, 20],
    ]);
  });
});

describe("resetPropertyGroup", () => {
  it("resets one group's properties and leaves the others", () => {
    const keyed: Clip = {
      ...clip,
      properties: {
        rotateY: { value: 30, keyframes: [] },
        scale: { value: 0.5, keyframes: [{ id: "k", at: 1, value: 0.5, ease: "linear" }] },
        opacity: { value: 0.4, keyframes: [] },
      },
    };
    expect(Object.keys(resetPropertyGroup(keyed, "clip").properties)).toEqual(["rotateY"]);
    expect(Object.keys(resetPropertyGroup(keyed, "device").properties)).toEqual(["scale", "opacity"]);
  });
});
