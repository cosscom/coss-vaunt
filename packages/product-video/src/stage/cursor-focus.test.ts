import { describe, expect, it } from "vitest";
import type { AttentionSample } from "../recording/recording-manifest";
import { evaluateClipProperties } from "../storyboard/property-evaluation";
import { attentionFocusAt, cursorFocusAt, type FocusSource, withBlurOnAttention } from "./cursor-focus";

const viewport = { width: 1000, height: 500 };
function source(
  points: Array<[number, number] | null>,
  attention?: Array<[number, number] | null>
): FocusSource {
  const cursor = points.map((point) =>
    point
      ? { x: point[0], y: point[1], pressed: false, visible: true }
      : { x: 0, y: 0, pressed: false, visible: false }
  );
  const toSample = (point: [number, number] | null): AttentionSample | null =>
    point && { x: point[0], y: point[1], source: "caret" };
  return { fps: 10, viewport, cursor, attention: attention?.map(toSample) };
}

describe("cursorFocusAt", () => {
  it("puts the cursor on the device in device fractions", () => {
    expect(cursorFocusAt(source([[750, 125]]), 0, 0)).toEqual({ x: 0.5, y: -0.5 });
  });

  it("averages over the window, so a jump arrives gradually", () => {
    const jump = source([...Array(10).fill([0, 250]), ...Array(10).fill([1000, 250])]);
    const before = cursorFocusAt(jump, 0.5, 1.2)?.x ?? 0;
    const middle = cursorFocusAt(jump, 0.95, 1.2)?.x ?? 0;
    const after = cursorFocusAt(jump, 1.6, 1.2)?.x ?? 0;
    expect(before).toBeLessThan(middle);
    expect(middle).toBeLessThan(after);
    expect(middle).toBeGreaterThan(-0.5);
    expect(middle).toBeLessThan(0.5);
  });

  it("is null while the cursor is hidden", () => {
    expect(cursorFocusAt(source([null, null, [500, 250]]), 0, 0.1)).toBeNull();
  });
});

describe("attentionFocusAt", () => {
  it("follows the attention track rather than the cursor", () => {
    const take = source(Array(5).fill([750, 125]), Array(5).fill([250, 375]));
    expect(attentionFocusAt(take, 0.2, 0)).toEqual({ x: -0.5, y: 0.5 });
  });

  it("falls back to the cursor for takes without one", () => {
    expect(attentionFocusAt(source([[750, 125]]), 0, 0)).toEqual({ x: 0.5, y: -0.5 });
  });

  it("falls back to the cursor where the track has no point yet", () => {
    const take = source(Array(10).fill([750, 125]), [...Array(5).fill(null), ...Array(5).fill([250, 375])]);
    expect(attentionFocusAt(take, 0.1, 0.2)).toEqual({ x: 0.5, y: -0.5 });
    expect(attentionFocusAt(take, 0.8, 0.2)).toEqual({ x: -0.5, y: 0.5 });
  });

  it("glides between targets over the window, the same at every call", () => {
    const take = source(Array(20).fill(null), [...Array(10).fill([0, 250]), ...Array(10).fill([1000, 250])]);
    const middle = attentionFocusAt(take, 0.95, 1.2)?.x ?? 0;
    expect(middle).toBeGreaterThan(-1);
    expect(middle).toBeLessThan(1);
    expect(attentionFocusAt(take, 0.95, 1.2)?.x).toBe(middle);
  });

  it("is null with neither a cursor nor attention", () => {
    expect(attentionFocusAt(source([null], [null]), 0, 0.2)).toBeNull();
  });
});

describe("withBlurOnAttention", () => {
  const values = evaluateClipProperties({ properties: {} }, 0);
  const blur = { enabled: true, mode: "radial" as const, focus: "auto" as const };

  it("moves the blur focus onto the cursor only when the blur follows it", () => {
    const cursor = source([[750, 125]]);
    expect(withBlurOnAttention({ blur: { ...blur, followCursor: true } }, values, 0, cursor)).toMatchObject({
      focusX: 0.5,
      focusY: -0.5,
    });
    expect(withBlurOnAttention({ blur }, values, 0, cursor)).toBe(values);
  });

  it("puts the blur focus on the attention point when the take has one", () => {
    const take = source([[750, 125]], [[250, 375]]);
    expect(withBlurOnAttention({ blur: { ...blur, followCursor: true } }, values, 0, take)).toMatchObject({
      focusX: -0.5,
      focusY: 0.5,
    });
  });
});
