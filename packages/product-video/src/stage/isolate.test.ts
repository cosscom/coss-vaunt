import { describe, expect, it } from "vitest";
import type { RecordedElement, Rect } from "../recording/recording-manifest";
import { type Clip, clipSchema, shotSchema } from "../storyboard/storyboard-schema";
import type { FocusSource } from "./cursor-focus";
import {
  elementRectAt,
  ISOLATE_IN_SECONDS,
  ISOLATE_LIFT_DEPTH,
  ISOLATE_OUT_SECONDS,
  isolateCrop,
  isolatedSelectors,
  isolateEnvelope,
  isolateFrameAt,
  isolatePlane,
  suggestIsolation,
} from "./isolate";
import { shotTargetAt } from "./shot-targets";

const VIEWPORT = { width: 1440, height: 900 };

const recordingClip = (overrides: Partial<Clip> = {}): Clip => ({
  id: "chat",
  name: "Ask the app",
  start: 0,
  duration: 8,
  transitionIn: "cut",
  properties: {},
  source: {
    kind: "recording",
    route: "/inbox",
    actions: [
      { kind: "click", at: 0.8, target: "[data-ask]" },
      { kind: "type", at: 1.5, target: "[data-chat] textarea", text: "Summarise this week's bookings" },
      { kind: "press", at: 3.2, key: "Enter" },
    ],
  },
  ...overrides,
});

const panel: Rect = { x: 1000, y: 100, width: 400, height: 700 };
const element = (rects: Array<Rect | null>, radius = 12): RecordedElement => ({ rects, radius });

describe("isolate schema", () => {
  it("parses clips saved before isolating existed", () => {
    const clip = recordingClip();
    expect(clipSchema.parse(clip)).toEqual(clip);
    expect(clipSchema.parse(clip).isolate).toBeUndefined();
  });

  it("keeps an isolate with only its selector and window", () => {
    const clip = recordingClip({ isolate: { selector: "[data-chat]", start: 1, end: 5 } });
    expect(clipSchema.parse(clip).isolate).toEqual({ selector: "[data-chat]", start: 1, end: 5 });
  });

  it("keeps a partial backdrop and rejects a window that ends before it starts", () => {
    const parsed = clipSchema.parse(
      recordingClip({ isolate: { selector: "aside", start: 1, end: 5, backdrop: { dim: 0.2 }, scale: 1.3 } })
    );
    expect(parsed.isolate?.backdrop).toEqual({ dim: 0.2 });
    expect(
      clipSchema.safeParse(recordingClip({ isolate: { selector: "aside", start: 4, end: 2 } })).success
    ).toBe(false);
    expect(
      clipSchema.safeParse(recordingClip({ isolate: { selector: " ", start: 0, end: 2 } })).success
    ).toBe(false);
  });

  it("takes isolate as a shot target, and still the older ones", () => {
    for (const target of ["isolate", "attention", { actionIndex: 1 }, { x: 0.2, y: -0.1 }] as const) {
      expect(shotSchema.safeParse({ kind: "push-in", start: 0, end: 2, target }).success).toBe(true);
    }
  });

  it("measures only a recording's isolate", () => {
    expect(
      isolatedSelectors(recordingClip({ isolate: { selector: " [data-chat] ", start: 0, end: 2 } }))
    ).toEqual(["[data-chat]"]);
    expect(isolatedSelectors(recordingClip())).toEqual([]);
  });
});

describe("isolateCrop", () => {
  it("maps a rect to UVs with the origin at the bottom left", () => {
    const crop = isolateCrop({ x: 360, y: 225, width: 720, height: 450 }, VIEWPORT, 1);
    expect(crop.uv).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
  });

  it("puts a rect at the top of the frame near v = 1", () => {
    const crop = isolateCrop({ x: 0, y: 0, width: 1440, height: 90 }, VIEWPORT, 2);
    expect(crop.uv.y).toBeCloseTo(0.9);
    expect(crop.uv.y + crop.uv.height).toBeCloseTo(1);
  });

  it("grows a fractional rect out to whole device pixels at the recording's DPR", () => {
    const rect = { x: 10.3, y: 20.6, width: 100.2, height: 50.1 };
    const at1 = isolateCrop(rect, VIEWPORT, 1);
    expect(at1.rect).toEqual({ x: 10, y: 20, width: 101, height: 51 });
    const at2 = isolateCrop(rect, VIEWPORT, 2);
    // 20.6 × 2 = 41.2 → 41 px; 110.5 × 2 = 221 px exactly.
    expect(at2.rect).toEqual({ x: 10, y: 20.5, width: 100.5, height: 50.5 });
    expect(at2.uv.x).toBeCloseTo(20 / 2880);
    expect(at2.uv.width).toBeCloseTo(201 / 2880);
    expect(at2.uv.y).toBeCloseTo(1 - 142 / 1800);
  });

  it("leaves a rect already on device pixels alone", () => {
    const rect = { x: 12.5, y: 7.5, width: 100, height: 40.5 };
    expect(isolateCrop(rect, VIEWPORT, 2).rect).toEqual(rect);
  });

  it("clamps a rect hanging off the frame", () => {
    const crop = isolateCrop({ x: 1400, y: -20, width: 100, height: 120 }, VIEWPORT, 1);
    expect(crop.rect).toEqual({ x: 1400, y: 0, width: 40, height: 100 });
    expect(crop.uv.x + crop.uv.width).toBeCloseTo(1);
    expect(crop.uv.y + crop.uv.height).toBeCloseTo(1);
  });

  it("is the same fraction of the frame in a different viewport shape", () => {
    const crop = isolateCrop({ x: 195, y: 422, width: 195, height: 422 }, { width: 390, height: 844 }, 3);
    expect(crop.uv).toEqual({ x: 0.5, y: 0, width: 0.5, height: 0.5 });
  });
});

describe("isolateEnvelope", () => {
  const window = { start: 1, end: 7 };

  it("is 0 outside the window and 1 in its middle", () => {
    expect(isolateEnvelope(window, 0.5)).toBe(0);
    expect(isolateEnvelope(window, 1)).toBe(0);
    expect(isolateEnvelope(window, 4)).toBe(1);
    expect(isolateEnvelope(window, 7)).toBe(0);
    expect(isolateEnvelope(window, 9)).toBe(0);
  });

  it("never jumps between neighbouring frames, at 240 fps", () => {
    let previous = 0;
    for (let time = 0; time <= 8; time += 1 / 240) {
      const value = isolateEnvelope(window, time);
      expect(Math.abs(value - previous)).toBeLessThan(0.03);
      previous = value;
    }
  });

  it("starts and settles each ramp with almost no speed, so nothing kicks", () => {
    const step = 1e-3;
    const slope = (time: number) =>
      (isolateEnvelope(window, time + step) - isolateEnvelope(window, time)) / step;
    expect(Math.abs(slope(window.start + step))).toBeLessThan(0.1);
    expect(Math.abs(slope(window.start + ISOLATE_IN_SECONDS - 2 * step))).toBeLessThan(0.1);
    expect(Math.abs(slope(window.end - ISOLATE_OUT_SECONDS + step))).toBeLessThan(0.1);
    expect(Math.abs(slope(window.end - 2 * step))).toBeLessThan(0.1);
  });

  it("rises monotonically and spends its long tail settling (ease-out)", () => {
    const at = (fraction: number) => isolateEnvelope(window, window.start + ISOLATE_IN_SECONDS * fraction);
    for (let fraction = 0.05; fraction < 1; fraction += 0.05)
      expect(at(fraction)).toBeGreaterThanOrEqual(at(fraction - 0.05));
    expect(at(0.5)).toBeGreaterThan(0.75);
  });

  it("shortens both ramps in a short window, so it still holds", () => {
    const short = { start: 0, end: 1 };
    expect(isolateEnvelope(short, 0.5)).toBe(1);
    expect(isolateEnvelope(short, 0.2)).toBeGreaterThan(0);
    expect(isolateEnvelope(short, 0.2)).toBeLessThan(1);
  });
});

describe("isolateFrameAt", () => {
  const recording = (rects: Array<Rect | null>) => ({
    fps: 30,
    viewport: VIEWPORT,
    dpr: 2,
    elements: { "[data-chat]": element(rects) },
  });
  const clip = recordingClip({ isolate: { selector: "[data-chat]", start: 1, end: 6, scale: 1.5, lift: 2 } });

  it("draws nothing outside the window, or without the selector measured", () => {
    expect(isolateFrameAt(clip, recording([panel]), 0.5, 15)).toBeNull();
    expect(isolateFrameAt(clip, { ...recording([panel]), elements: {} }, 3, 0)).toBeNull();
    expect(isolateFrameAt(recordingClip(), recording([panel]), 3, 0)).toBeNull();
  });

  it("eases scale, lift and the backdrop in with the envelope", () => {
    const rects = Array.from({ length: 240 }, () => panel);
    const held = isolateFrameAt(clip, recording(rects), 3.5, 105);
    expect(held?.amount).toBe(1);
    expect(held?.scale).toBeCloseTo(1.5);
    expect(held?.lift).toBeCloseTo(2 * ISOLATE_LIFT_DEPTH);
    expect(held?.radius).toBe(12);
    const rising = isolateFrameAt(clip, recording(rects), 1.2, 36);
    expect(rising?.amount).toBeGreaterThan(0);
    expect(rising?.amount).toBeLessThan(1);
    expect(rising?.scale).toBeCloseTo(1 + 0.5 * (rising?.amount ?? 0));
  });

  it("follows the rect of the frame on screen, holding briefly where it blinks out", () => {
    const grown = { ...panel, y: 50, height: 750 };
    const rects = [panel, panel, null, grown];
    expect(elementRectAt(element(rects), 3, 30)).toEqual(grown);
    expect(elementRectAt(element(rects), 2, 30)).toEqual(panel);
    expect(elementRectAt(element([panel, ...Array(30).fill(null)]), 30, 30)).toBeNull();
  });

  it("lays the element onto the device where it is on screen", () => {
    const frame = isolateFrameAt(clip, recording(Array(240).fill(panel)), 3.5, 100);
    if (!frame) throw new Error("expected a frame");
    const plane = isolatePlane(frame, VIEWPORT, { width: 1.6, height: 1 });
    // Panel centre at (1200, 450) css: right of centre by 480 / 1440 of the width, level.
    expect(plane.centre[0]).toBeCloseTo((480 / 1440) * 1.6);
    expect(plane.centre[1]).toBeCloseTo(0);
    expect(plane.size[0]).toBeCloseTo((400 / 1440) * 1.6 * 1.5);
    expect(plane.size[1]).toBeCloseTo((700 / 900) * 1.5);
    expect(plane.radius).toBeCloseTo((12 / 900) * 1.5);
  });
});

describe("isolate shot target", () => {
  const source = (rects: Array<Rect | null>): FocusSource => ({
    fps: 30,
    viewport: VIEWPORT,
    cursor: [],
    attention: [{ x: 720, y: 450, source: "cursor" }],
    elements: { "[data-chat]": element(rects) },
  });
  const clip = recordingClip({ isolate: { selector: "[data-chat]", start: 1, end: 6 } });

  it("looks at the isolated element's centre", () => {
    const point = shotTargetAt(clip, source(Array(240).fill(panel)), { target: "isolate" }, 3);
    expect(point?.x).toBeCloseTo((1200 / 1440) * 2 - 1);
    expect(point?.y).toBeCloseTo(0);
  });

  it("falls back to the attention track when the element isn't measured", () => {
    const point = shotTargetAt(recordingClip(), source([]), { target: "isolate" }, 0);
    expect(point).toEqual({ x: 0, y: 0 });
  });
});

describe("suggestIsolation", () => {
  it("wraps the longest typing, on the container when given", () => {
    const suggestion = suggestIsolation(recordingClip(), { container: "[data-chat]" });
    expect(suggestion?.selector).toBe("[data-chat]");
    expect(suggestion?.start).toBeCloseTo(0.9);
    // 30 characters at 20 per second end at 3 s, then the tail.
    expect(suggestion?.end).toBeCloseTo(4.2);
  });

  it("runs on to when the reply finishes streaming, inside the clip", () => {
    expect(suggestIsolation(recordingClip(), { replyEndsAt: 7.5 })?.end).toBe(8);
    expect(suggestIsolation(recordingClip(), { replyEndsAt: 7.5 })?.selector).toBe("[data-chat] textarea");
  });

  it("suggests nothing without typing", () => {
    const clip = recordingClip();
    if (clip.source.kind !== "recording") throw new Error("recording");
    expect(
      suggestIsolation({ ...clip, source: { ...clip.source, actions: clip.source.actions.slice(0, 1) } })
    ).toBeNull();
  });
});
