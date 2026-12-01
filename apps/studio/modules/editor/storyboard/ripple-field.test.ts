import { describe, expect, it } from "vitest";
import {
  breatheAt,
  type Dot,
  dotAt,
  fieldFrame,
  GRID,
  glyphKeyframes,
  gridAt,
  phaseAt,
  quietAt,
  RIPPLE,
  RIPPLE_ORIGIN_OFFSET,
  RIPPLE_PERIOD_MS,
  RippleLevel,
} from "./ripple-field";

const dot = (): Dot => ({ x: 0, y: 0, r: 0, base: 0, peak: 0 });

/** React Flow `<Background>`'s first dot centre on one axis, written out the way its SVG pattern computes it. */
function backgroundDot(t: number, zoom: number): number {
  const gap = GRID.gap * zoom;
  const r = (GRID.size * zoom) / 2;
  const tile = (t % gap) - (1 + gap / 2);
  return (((tile + r) % gap) + gap) % gap;
}

describe("gridAt", () => {
  it("puts dots exactly where React Flow's dot pattern does, at any pan and zoom", () => {
    for (const [tx, ty, zoom] of [
      [0, 0, 1],
      [37.5, -12.25, 0.75],
      [-913, 402, 1.5],
      [5, 5, 0.25],
    ] as const) {
      const grid = gridAt(tx, ty, zoom);
      expect(grid.gap).toBeCloseTo(GRID.gap * zoom);
      expect(grid.ox).toBeCloseTo(backgroundDot(tx, zoom));
      expect(grid.oy).toBeCloseTo(backgroundDot(ty, zoom));
      expect(grid.r).toBeCloseTo((GRID.size * zoom) / 2);
    }
  });
});

describe("dotAt", () => {
  it("draws the static grid at rest, whatever the clock or the cards", () => {
    for (const now of [0, 700, 1300, 2599]) {
      const frame = fieldFrame(400, 600, 0.8, 0, now, [{ x: 0, y: 0, w: 400, h: 600 }], false);
      const out = dotAt(120, 300, frame, dot());
      expect(out).toEqual({ x: 120, y: 300, r: (GRID.size * 0.8) / 2, base: GRID.alpha, peak: 0 });
    }
  });

  it("lifts and nudges dots on a crest once the field is up", () => {
    const frame = fieldFrame(400, 600, 1, 1, 0, [], false);
    // On the crest at the origin: bigger and lit, but it has nowhere to be nudged.
    const atOrigin = dotAt(frame.ox, frame.oy, frame, dot());
    expect(atOrigin.r).toBeGreaterThan(RIPPLE.dotSize / 2);
    expect(atOrigin.peak).toBeGreaterThan(0.2);
    // A trough, half a wavelength out: barely lit.
    const trough = dotAt(frame.ox, frame.oy - RIPPLE.wavelength / 2, frame, dot());
    expect(trough.peak).toBeLessThan(atOrigin.peak / 4);
  });

  it("moves the crest outward as the clock runs", () => {
    const y = 600 - RIPPLE_ORIGIN_OFFSET - RIPPLE.wavelength / 4;
    const lit = (now: number) => dotAt(200, y, fieldFrame(400, 600, 1, 1, now, [], false), dot()).peak;
    // A quarter wavelength out is reached a quarter period after the crest leaves the origin.
    expect(lit(RIPPLE_PERIOD_MS / 4)).toBeGreaterThan(lit(0));
    expect(lit(RIPPLE_PERIOD_MS / 4)).toBeGreaterThan(lit(RIPPLE_PERIOD_MS * 0.75));
  });

  it("is held down under cards", () => {
    const card = { x: 150, y: 450, w: 100, h: 140 };
    const open = dotAt(200, 572, fieldFrame(400, 600, 1, 1, 0, [], false), dot());
    const covered = dotAt(200, 572, fieldFrame(400, 600, 1, 1, 0, [card], false), dot());
    expect(covered.peak).toBeCloseTo(open.peak * (1 - RIPPLE.quiet), 5);
  });

  it("under reduced motion only breathes the grid's alpha: no travel, no growth, no light", () => {
    const frame = fieldFrame(400, 600, 1, 1, 1200, [], true);
    const out = dotAt(200, 572, frame, dot());
    expect(out.x).toBe(200);
    expect(out.y).toBe(572);
    expect(out.r).toBe(GRID.size / 2);
    expect(out.peak).toBe(0);
    expect(out.base).toBeCloseTo(GRID.alpha * breatheAt(1200, 1));
    expect(out.base).toBeGreaterThan(GRID.alpha);
  });
});

describe("breatheAt", () => {
  it("is still at rest and between 1 and 1.7 while up", () => {
    expect(breatheAt(1234, 0)).toBe(1);
    expect(breatheAt(0, 1)).toBe(1);
    expect(breatheAt(2400, 1)).toBeCloseTo(1.7);
  });
});

describe("quietAt", () => {
  const rects = [{ x: 100, y: 100, w: 50, h: 50 }];
  it("is 1 − quiet inside a rect, 1 far from it, and eases between", () => {
    expect(quietAt(120, 120, rects)).toBeCloseTo(1 - RIPPLE.quiet);
    expect(quietAt(0, 0, rects)).toBe(1);
    const edge = quietAt(150 + RIPPLE.quietFalloff / 2, 120, rects);
    expect(edge).toBeGreaterThan(1 - RIPPLE.quiet);
    expect(edge).toBeLessThan(1);
    expect(quietAt(150 + RIPPLE.quietFalloff, 120, rects)).toBe(1);
  });
  it("is 1 with no rects or no quiet", () => {
    expect(quietAt(120, 120, [])).toBe(1);
    expect(quietAt(120, 120, rects, 0)).toBe(1);
  });
});

describe("RippleLevel", () => {
  it("eases in over easeInMs and out over easeOutMs", () => {
    const level = new RippleLevel();
    level.set(1, 0);
    expect(level.tick(RIPPLE.easeInMs / 2)).toBeGreaterThan(0.5); // ease-out: front-loaded
    expect(level.tick(RIPPLE.easeInMs)).toBe(1);
    expect(level.settled).toBe(true);
    level.set(0, 1000);
    expect(level.tick(1000 + RIPPLE.easeOutMs / 2)).toBeCloseTo(0.5);
    expect(level.tick(1000 + RIPPLE.easeOutMs)).toBe(0);
    expect(level.settled).toBe(true);
  });

  it("reverses from where it is, over the remaining share", () => {
    const level = new RippleLevel();
    level.set(1, 0);
    const mid = level.tick(300);
    level.set(0, 300);
    expect(level.tick(300)).toBeCloseTo(mid);
    expect(level.tick(300 + RIPPLE.easeOutMs * mid)).toBe(0);
  });

  it("can start up, to settle a draft that just landed", () => {
    const level = new RippleLevel(1);
    expect(level.settled).toBe(true);
    level.set(0, 0);
    expect(level.tick(RIPPLE.easeOutMs)).toBe(0);
  });
});

describe("clock", () => {
  it("crests at the origin once per period, which the glyph keyframes start on", () => {
    expect(phaseAt(0)).toBe(0);
    expect(phaseAt(RIPPLE_PERIOD_MS * 3)).toBe(0);
    const frames = glyphKeyframes();
    expect(frames[0]).toEqual({ offset: 0, opacity: 1 });
    expect(frames.at(-1)).toEqual({ offset: 1, opacity: 1 });
    expect(Math.min(...frames.map((frame) => frame.opacity))).toBeCloseTo(0.28);
  });
});
