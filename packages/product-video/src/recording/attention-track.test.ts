import { describe, expect, it } from "vitest";
import type { FrameInput } from "./action-schedule";
import { type AttentionFrame, attentionTrack, typingFrames } from "./attention-track";

const FPS = 10;
const field = { x: 100, y: 100, width: 200, height: 40 };
const caret = { x: 140, y: 110, width: 0, height: 20 };

/** `count` frames with the cursor at `at` (hidden when null) and nothing else going on. */
function idle(count: number, at: [number, number] | null = [500, 400]): AttentionFrame[] {
  return Array.from({ length: count }, () => ({
    cursor: at
      ? { x: at[0], y: at[1], pressed: false, visible: true }
      : { x: 0, y: 0, pressed: false, visible: false },
    inputs: [],
    caret: null,
    active: null,
  }));
}

function moving(from: [number, number], to: [number, number], count: number): AttentionFrame[] {
  return idle(count).map((frame, index) => {
    const t = (index + 1) / count;
    const x = from[0] + (to[0] - from[0]) * t;
    const y = from[1] + (to[1] - from[1]) * t;
    return { ...frame, cursor: { ...frame.cursor, x, y } };
  });
}

const typingInput: FrameInput = { kind: "text", actionIndex: 0, text: "a" };
const points = (frames: AttentionFrame[]) =>
  attentionTrack(frames, FPS).map((sample) => sample && [sample.x, sample.y, sample.source]);

describe("attentionTrack", () => {
  it("puts the eye on the caret while typing, not the idle cursor", () => {
    const frames = idle(4).map((frame) => ({ ...frame, inputs: [typingInput], caret, active: field }));
    expect(points(frames)).toEqual(Array(4).fill([140, 120, "caret"]));
  });

  it("falls back to the field while typing when the caret can't be measured", () => {
    const frames = idle(2).map((frame) => ({ ...frame, inputs: [typingInput], active: field }));
    expect(points(frames)[1]).toEqual([200, 120, "element"]);
  });

  it("keeps the caret a moment after the last keystroke, then holds it while the cursor is idle", () => {
    const frames = idle(20).map((frame, index) =>
      index === 0
        ? { ...frame, inputs: [typingInput], caret, active: field }
        : { ...frame, caret, active: field }
    );
    const track = points(frames);
    expect(track[5]).toEqual([140, 120, "caret"]);
    // Past the hold the caret isn't measured any more; the last point stays rather than snapping to the cursor.
    const unmeasured = attentionTrack(
      frames.map((frame, index) => (index > 5 ? { ...frame, caret: null, active: null } : frame)),
      FPS
    );
    expect(unmeasured[19]).toEqual({ x: 140, y: 120, source: "caret" });
  });

  it("holds the clicked element after a click while the cursor sets off again, then follows the cursor", () => {
    const click: AttentionFrame = { ...idle(1, [200, 120])[0], inputs: [{ kind: "down", actionIndex: 0 }] };
    const frames = [click, ...moving([200, 120], [800, 600], 15)];
    const track = points(frames);
    expect(track[0]).toEqual([200, 120, "element"]);
    expect(track[8]).toEqual([200, 120, "element"]);
    expect(track[9]?.[2]).toBe("cursor");
    expect(track[15]).toEqual([800, 600, "cursor"]);
  });

  it("moves to where focus went when a click focuses something elsewhere", () => {
    const dialogInput = { x: 600, y: 300, width: 100, height: 40 };
    const click: AttentionFrame = {
      ...idle(1, [200, 120])[0],
      inputs: [{ kind: "down", actionIndex: 0 }],
      active: dialogInput,
    };
    expect(points([click])[0]).toEqual([650, 320, "element"]);
  });

  it("follows a moving cursor and keeps its last point once it stops", () => {
    const frames = [...moving([500, 400], [900, 100], 5), ...idle(10, [900, 100])];
    const track = points(frames);
    expect(track[2]?.[2]).toBe("cursor");
    expect(track[14]).toEqual([900, 100, "cursor"]);
  });

  it("doesn't snap back to an idle cursor after typing ends", () => {
    const typing = idle(3).map((frame) => ({ ...frame, inputs: [typingInput], caret, active: field }));
    const track = points([...typing, ...idle(20)]);
    expect(track.at(-1)).toEqual([140, 120, "caret"]);
  });

  it("is null until something draws the eye, with no cursor on screen", () => {
    const typing = idle(1, null).map((frame) => ({ ...frame, inputs: [typingInput], caret, active: field }));
    const track = points([...idle(2, null), ...typing]);
    expect(track).toEqual([null, null, [140, 120, "caret"]]);
  });
});

describe("typingFrames", () => {
  it("covers each keystroke and a short hold after it", () => {
    const inputs: FrameInput[][] = Array.from({ length: 10 }, () => []);
    inputs[1] = [typingInput];
    expect(typingFrames(inputs, FPS)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});
