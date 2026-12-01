/**
 * The storyboard's "drafting" dot field: while the agent drafts a board, calm waves roll out of the drafting pill
 * across React Flow's dot grid. Pure maths only (no DOM), so the canvas component stays a thin renderer and every
 * value here is testable. At rest (level 0) every dot is exactly the static grid React Flow's `<Background>` draws.
 */

/** React Flow's `<Background>` on the storyboard: gap, dot diameter and alpha of `--muted-foreground`. */
export const GRID = { gap: 16, size: 1.5, alpha: 0.24 } as const;

/** The chosen Ripple look, picked from a prototype of four directions. */
export const RIPPLE = {
  /** Distance between crests, screen CSS px (the wave belongs to the pill, not the board, so it ignores zoom). */
  wavelength: 375,
  /** Clock multiplier. */
  speed: 1,
  /** How far a lit dot lifts (size + brightness). */
  intensity: 0.95,
  /** Outward nudge of a dot on the crest's leading slope at full lift, screen CSS px. */
  amplitude: 3.8,
  /** Dot diameter while the field is fully up, CSS px at zoom 1 (the rest size is `GRID.size`). */
  dotSize: 2.4,
  /** Resting alpha of a dot while the field is up. */
  baseOpacity: 0.24,
  /** Extra alpha of a fully lit dot, drawn in `--foreground`. */
  peak: 0.5,
  /** How much the wave is held down under and around scene cards and edge labels, 0..1. */
  quiet: 0.85,
  /** Soft edge of that hold, CSS px. */
  quietFalloff: 28,
  /** Fade in and out of the whole effect, ms. */
  easeInMs: 900,
  easeOutMs: 700,
} as const;

/** One crest leaves the pill every period; the pill's glyph and shimmer run on the same clock. */
export const RIPPLE_PERIOD_MS = 2600 / RIPPLE.speed;

/** The ripple's origin: the drafting pill's centre, this far above the bottom edge of the canvas (bottom-3 + h-8/2). */
export const RIPPLE_ORIGIN_OFFSET = 28;

/** Reduced motion: no travel, only the grid's alpha breathing (up to +70%) over this period. */
export const BREATHE_PERIOD_MS = 4800;
const BREATHE_DEPTH = 0.7;

export type Rect = { x: number; y: number; w: number; h: number };

/**
 * Where React Flow's dot pattern puts its dots on screen: every `gap` px from (`ox`, `oy`), radius `r`.
 * Mirrors `<Background>`: the pattern tile starts at `tx % gap` and is shifted by `-(1 + gap / 2)`; the dot sits
 * `r` into the tile.
 */
export function gridAt(
  tx: number,
  ty: number,
  zoom: number
): { gap: number; ox: number; oy: number; r: number } {
  const gap = GRID.gap * zoom || 1;
  const r = (GRID.size * zoom) / 2;
  const shift = -(1 + gap / 2) + r;
  const mod = (v: number) => (((v + shift) % gap) + gap) % gap;
  return { gap, ox: mod(tx), oy: mod(ty), r };
}

/** The 0..1 crest of a raised cosine at `phase` (radians), sharpened so crests are soft but distinct. */
export function crest(phase: number): number {
  const c = 0.5 + 0.5 * Math.cos(phase);
  return c * c * c;
}

/** The clock: radians of the wave at time `now` (ms on the document timeline). Crest at the origin when 0. */
export function phaseAt(now: number): number {
  return ((now % RIPPLE_PERIOD_MS) / RIPPLE_PERIOD_MS) * Math.PI * 2;
}

/** 1 away from every rect, `1 - quiet` inside one, a smoothstep across `RIPPLE.quietFalloff` px at their edges. */
export function quietAt(x: number, y: number, rects: readonly Rect[], quiet: number = RIPPLE.quiet): number {
  if (quiet <= 0 || rects.length === 0) return 1;
  let d = Number.POSITIVE_INFINITY;
  for (const r of rects) {
    const dx = Math.max(r.x - x, 0, x - (r.x + r.w));
    const dy = Math.max(r.y - y, 0, y - (r.y + r.h));
    const dist = Math.hypot(dx, dy);
    if (dist < d) d = dist;
    if (d === 0) break;
  }
  const s = Math.min(1, d / RIPPLE.quietFalloff);
  return 1 - quiet * (1 - s * s * (3 - 2 * s));
}

/** Reduced motion's alpha multiplier: 1 at rest, a slow breath up to 1.7 while the field is up. */
export function breatheAt(now: number, level: number): number {
  return 1 + BREATHE_DEPTH * level * (0.5 - 0.5 * Math.cos((now / BREATHE_PERIOD_MS) * Math.PI * 2));
}

const easeOutCubic = (x: number) => 1 - (1 - x) ** 3;
const easeInOutCubic = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

/**
 * The field's 0..1 level, tweened in time (frame-rate independent): ease-out over `easeInMs` on the way up, a
 * softer ease-in-out over `easeOutMs` back to the static grid. A reversal mid-way starts from where it is, over the
 * remaining share of the duration.
 */
export class RippleLevel {
  value: number;
  private from: number;
  private to: number;
  private start = 0;
  private duration = 1;

  constructor(initial = 0) {
    this.value = initial;
    this.from = initial;
    this.to = initial;
  }

  get target(): number {
    return this.to;
  }

  get settled(): boolean {
    return this.value === this.to;
  }

  set(target: 0 | 1, now: number): void {
    if (target === this.to) return;
    this.from = this.value;
    this.to = target;
    this.start = now;
    const ms = target === 1 ? RIPPLE.easeInMs : RIPPLE.easeOutMs;
    this.duration = Math.max(1, ms * Math.abs(target - this.value));
  }

  tick(now: number): number {
    if (this.settled) return this.value;
    const p = Math.min(1, Math.max(0, (now - this.start) / this.duration));
    const eased = this.to > this.from ? easeOutCubic(p) : easeInOutCubic(p);
    this.value = p >= 1 ? this.to : this.from + (this.to - this.from) * eased;
    return this.value;
  }
}

export type FieldFrame = {
  /** Level 0..1 from `RippleLevel`. */
  level: number;
  /** `phaseAt(now)`. */
  phase: number;
  zoom: number;
  /** Ripple origin, screen CSS px. */
  ox: number;
  oy: number;
  /** Distance from the origin to the farthest corner, CSS px. */
  reach: number;
  /** Cards and edge labels, screen CSS px. */
  quiet: readonly Rect[];
  reduced: boolean;
  /** `breatheAt(now, level)`, used only when reduced. */
  breathe: number;
};

export type Dot = { x: number; y: number; r: number; base: number; peak: number };

/** Builds a frame for a canvas of `w`×`h` CSS px; the origin is the drafting pill. */
export function fieldFrame(
  w: number,
  h: number,
  zoom: number,
  level: number,
  now: number,
  quiet: readonly Rect[],
  reduced: boolean
): FieldFrame {
  const ox = w / 2;
  const oy = h - RIPPLE_ORIGIN_OFFSET;
  return {
    level,
    phase: phaseAt(now),
    zoom,
    ox,
    oy,
    reach: Math.hypot(Math.max(ox, w - ox), Math.max(oy, h - oy)) || 1,
    quiet,
    reduced,
    breathe: reduced ? breatheAt(now, level) : 1,
  };
}

/**
 * One dot of the field, resting at (`x`, `y`) on React Flow's grid. Writes into `out` (no allocation per dot).
 * Level 0, or reduced motion, never moves or grows a dot; level 0 is exactly the static grid.
 */
export function dotAt(x: number, y: number, f: FieldFrame, out: Dot): Dot {
  const restR = (GRID.size * f.zoom) / 2;
  out.x = x;
  out.y = y;
  out.peak = 0;
  if (f.level <= 0) {
    out.r = restR;
    out.base = GRID.alpha;
    return out;
  }
  if (f.reduced) {
    out.r = restR;
    out.base = Math.min(1, GRID.alpha * f.breathe);
    return out;
  }
  const g = f.level;
  const r0 = restR + ((RIPPLE.dotSize - GRID.size) * f.zoom * g) / 2;
  out.base = GRID.alpha + (RIPPLE.baseOpacity - GRID.alpha) * g;

  const dx = x - f.ox;
  const dy = y - f.oy;
  const d = Math.hypot(dx, dy) || 1;
  const k = (Math.PI * 2) / RIPPLE.wavelength;
  const theta = d * k - f.phase;
  const c = 0.5 + 0.5 * Math.cos(theta);
  // Strongest near the pill, never quite gone at the far edge; a breath of extra light right around the pill.
  const fall = 0.3 + 0.7 * Math.exp(-(d / f.reach) * 1.6);
  const halo = Math.exp(-((d / 90) ** 2)) * 0.35;
  const q = quietAt(x, y, f.quiet);
  const lift = Math.min(1.5, (c * c * c * fall + halo) * g * q * RIPPLE.intensity);
  // Dots nudge outward on the crest's leading slope (the wave's derivative).
  const slope = -Math.sin(theta) * c * c * fall * g * q * RIPPLE.amplitude;
  out.x = x + (dx / d) * slope;
  out.y = y + (dy / d) * slope;
  out.r = r0 * (1 + 0.9 * lift);
  out.peak = Math.min(1, RIPPLE.peak * lift);
  return out;
}

/**
 * The pill glyph: a 3×3 dot matrix lit from the centre out, one crest per period like the field. Each dot's
 * delay is its ring (0 centre, 1 edge, √2 corner) times this, so the pulse reads as leaving the glyph.
 */
export const GLYPH_RING_DELAY_MS = 140;

/** Glyph dot opacity keyframes over one period: the same crest the field uses, sampled. */
export function glyphKeyframes(steps = 24, floor = 0.28): { offset: number; opacity: number }[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const offset = i / steps;
    return { offset, opacity: Number((floor + (1 - floor) * crest(offset * Math.PI * 2)).toFixed(3)) };
  });
}
