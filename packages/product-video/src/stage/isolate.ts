import { TYPE_CHARACTERS_PER_SECOND } from "../recording/action-schedule";
import type { RecordedElement, Rect } from "../recording/recording-manifest";
import { applyEase } from "../storyboard/property-evaluation";
import {
  type Action,
  type Clip,
  ISOLATE_DEFAULTS,
  type Isolate,
  type IsolateBackdrop,
} from "../storyboard/storyboard-schema";
import type { Size } from "./camera-rig";

/**
 * Lifting one element of a recording out of the app (see `isolateSchema`): when it comes and goes, where its
 * pixels are in the recorded frame, and where its plane sits in front of the device. Every value is a pure
 * function of clip time and the recording, so scrubbing, playback and export agree.
 */

/** The longest the element takes to rise; long, so it settles rather than arrives. */
export const ISOLATE_IN_SECONDS = 1.2;
/** The longest it takes to sink back. */
export const ISOLATE_OUT_SECONDS = 1;
/** Rising or sinking takes at most this share of a short window each, so the element always holds a moment. */
const RAMP_SHARE = 0.4;
/**
 * Both ramps leave with zero speed and settle on a long tail, so neither end kicks: a gentle start, then a
 * Linear-style ease-out that keeps drifting into place.
 */
export const ISOLATE_EASE = { cubic: [0.3, 0, 0.1, 1] as [number, number, number, number] };

/** World units (device heights) the element comes toward the camera at lift 1. */
export const ISOLATE_LIFT_DEPTH = 0.18;
/** World units the device falls back at recede 1. */
export const ISOLATE_RECEDE_DEPTH = 0.45;
/** A missing rect holds the nearest one this close, in seconds; further, the element isn't drawn. */
const RECT_HOLD_SECONDS = 0.25;

/** The selectors a clip wants measured into its takes. */
export function isolatedSelectors(clip: Pick<Clip, "isolate" | "source">): string[] {
  if (clip.source.kind !== "recording" || !clip.isolate) return [];
  const selector = clip.isolate.selector.trim();
  return selector ? [selector] : [];
}

export type ResolvedIsolate = {
  selector: string;
  start: number;
  end: number;
  scale: number;
  lift: number;
  backdrop: IsolateBackdrop;
  radius: number | null;
};

export function resolveIsolate(isolate: Isolate): ResolvedIsolate {
  return {
    selector: isolate.selector.trim(),
    start: isolate.start,
    end: isolate.end,
    scale: isolate.scale ?? ISOLATE_DEFAULTS.scale,
    lift: isolate.lift ?? ISOLATE_DEFAULTS.lift,
    backdrop: { ...ISOLATE_DEFAULTS.backdrop, ...isolate.backdrop },
    radius: isolate.radius ?? null,
  };
}

/**
 * How far the element is lifted out at clip-local `time`, 0 → 1: rising from `start`, held, sinking back to rest
 * by `end`. Continuous, with zero speed where each ramp meets the hold.
 */
export function isolateEnvelope(isolate: Pick<Isolate, "start" | "end">, time: number): number {
  const length = isolate.end - isolate.start;
  if (length <= 0 || time <= isolate.start || time >= isolate.end) return 0;
  const rise = Math.min(ISOLATE_IN_SECONDS, length * RAMP_SHARE);
  const sink = Math.min(ISOLATE_OUT_SECONDS, length * RAMP_SHARE);
  const fromStart = time - isolate.start;
  const toEnd = isolate.end - time;
  if (fromStart < rise) return applyEase(ISOLATE_EASE, fromStart / rise);
  if (toEnd < sink) return applyEase(ISOLATE_EASE, toEnd / sink);
  return 1;
}

/**
 * The element's rect on the recorded frame `frame`, the frame the stage shows; a frame where it isn't on screen
 * holds the nearest one within a quarter second (it can blink out for a frame while re-rendering).
 */
export function elementRectAt(element: RecordedElement, frame: number, fps: number): Rect | null {
  const { rects } = element;
  if (rects.length === 0) return null;
  const index = Math.min(rects.length - 1, Math.max(0, frame));
  const reach = Math.max(1, Math.round(RECT_HOLD_SECONDS * fps));
  for (let offset = 0; offset <= reach; offset++) {
    const before = rects[index - offset];
    if (before) return before;
    const after = rects[index + offset];
    if (after) return after;
  }
  return null;
}

/** A region of the recorded frame: in CSS px, and as a texture's UVs (origin bottom left, as three samples). */
export type IsolateCrop = {
  /** The rect grown out to whole device pixels, so the crop's edges fall between texels and stay crisp. */
  rect: Rect;
  uv: { x: number; y: number; width: number; height: number };
};

/**
 * Where `rect` (CSS px of `viewport`) is in a frame captured at `dpr`: snapped outward to the frame's device
 * pixels and clamped to it. UVs are fractions of the frame, so the crop is the same on the full frames and on
 * the smaller playback proxies.
 */
export function isolateCrop(rect: Rect, viewport: Size, dpr: number): IsolateCrop {
  const scale = Math.max(1e-6, dpr);
  const width = viewport.width * scale;
  const height = viewport.height * scale;
  const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));
  // A hair of tolerance so a rect already on a pixel boundary isn't grown by float noise.
  const left = clamp(Math.floor(rect.x * scale + 1e-6), width);
  const top = clamp(Math.floor(rect.y * scale + 1e-6), height);
  const right = clamp(Math.ceil((rect.x + rect.width) * scale - 1e-6), width);
  const bottom = clamp(Math.ceil((rect.y + rect.height) * scale - 1e-6), height);
  return {
    rect: {
      x: left / scale,
      y: top / scale,
      width: Math.max(0, right - left) / scale,
      height: Math.max(0, bottom - top) / scale,
    },
    uv: {
      x: left / width,
      y: 1 - bottom / height,
      width: Math.max(0, right - left) / width,
      height: Math.max(0, bottom - top) / height,
    },
  };
}

/** What the stage draws for an isolate at one moment. */
export type IsolateFrame = {
  /** The envelope, 0 → 1; 0 draws nothing extra. */
  amount: number;
  crop: IsolateCrop;
  /** Corner radius in CSS px, capped to the crop. */
  radius: number;
  /** Size of the lifted element against its place in the app, eased in with `amount`. */
  scale: number;
  /** World units in front of the device's surface. */
  lift: number;
  /** The device's dimming, softening (as the device's own blur, 0 → 1) and fall-back in world units. */
  dim: number;
  blur: number;
  recede: number;
};

export type IsolateRecording = {
  fps: number;
  viewport: Size;
  dpr: number;
  elements?: Readonly<Record<string, RecordedElement>> | null;
};

/**
 * The clip's isolate at clip-local `time`, with the element's rect read from recorded frame `frame` (the one
 * the stage shows, which during motion blur's sub-frames stays the frame's own). Null outside its window, or
 * when the take hasn't measured the selector or the element isn't on screen.
 */
export function isolateFrameAt(
  clip: Pick<Clip, "isolate" | "source">,
  recording: IsolateRecording | null | undefined,
  time: number,
  frame: number
): IsolateFrame | null {
  if (!clip.isolate || clip.source.kind !== "recording" || !recording) return null;
  const isolate = resolveIsolate(clip.isolate);
  const amount = isolateEnvelope(isolate, time);
  if (amount <= 0) return null;
  const element = recording.elements?.[isolate.selector];
  const rect = element && elementRectAt(element, frame, recording.fps);
  if (!element || !rect || rect.width <= 0 || rect.height <= 0) return null;
  const crop = isolateCrop(rect, recording.viewport, recording.dpr);
  const radius = Math.min(isolate.radius ?? element.radius, crop.rect.width / 2, crop.rect.height / 2);
  return {
    amount,
    crop,
    radius: Math.max(0, radius),
    scale: 1 + (isolate.scale - 1) * amount,
    lift: isolate.lift * ISOLATE_LIFT_DEPTH * amount,
    dim: isolate.backdrop.dim * amount,
    blur: isolate.backdrop.blur * amount,
    recede: isolate.backdrop.recede * ISOLATE_RECEDE_DEPTH * amount,
  };
}

/** The element's plane on the device, before the device turns: world units from its centre, y up. */
export type IsolatePlane = {
  centre: [number, number];
  /** Already scaled. */
  size: [number, number];
  /** In front of the device's surface. */
  lift: number;
  radius: number;
};

/** Lays an isolate frame onto a device plane of world size `device` showing `viewport`. */
export function isolatePlane(frame: IsolateFrame, viewport: Size, device: Size): IsolatePlane {
  const { rect } = frame.crop;
  const perPx = device.height / viewport.height;
  const across = device.width / viewport.width;
  return {
    centre: [
      (rect.x + rect.width / 2 - viewport.width / 2) * across,
      (viewport.height / 2 - (rect.y + rect.height / 2)) * perPx,
    ],
    size: [rect.width * across * frame.scale, rect.height * perPx * frame.scale],
    lift: frame.lift,
    radius: frame.radius * perPx * frame.scale,
  };
}

/**
 * Where a camera aimed at the isolated element looks at take time `time`: its centre in device fractions (y down),
 * averaged over `window` seconds with weights falling off toward the edges, so a panel that grows in steps while
 * a reply streams doesn't jerk the camera. Null when the take hasn't measured it or it isn't on screen.
 */
export function isolateTargetAt(
  clip: Pick<Clip, "isolate" | "source">,
  recording: Pick<IsolateRecording, "fps" | "viewport" | "elements"> | null | undefined,
  time: number,
  window: number
): { x: number; y: number } | null {
  if (!clip.isolate || clip.source.kind !== "recording" || !recording) return null;
  const element = recording.elements?.[clip.isolate.selector.trim()];
  if (!element || element.rects.length === 0) return null;
  const { fps, viewport } = recording;
  const half = window / 2;
  const first = Math.max(0, Math.floor((time - half) * fps));
  const last = Math.min(element.rects.length - 1, Math.ceil((time + half) * fps));
  let [x, y, total] = [0, 0, 0];
  for (let frame = first; frame <= last; frame++) {
    const rect = element.rects[frame];
    if (!rect) continue;
    const weight = half > 0 ? Math.max(0, 1 - Math.abs(frame / fps - time) / half) : 1;
    if (weight === 0) continue;
    x += (rect.x + rect.width / 2) * weight;
    y += (rect.y + rect.height / 2) * weight;
    total += weight;
  }
  if (total === 0) {
    const rect = elementRectAt(element, Math.round(time * fps), fps);
    if (!rect) return null;
    [x, y, total] = [rect.x + rect.width / 2, rect.y + rect.height / 2, 1];
  }
  const clamp = (value: number) => Math.min(1, Math.max(-1, value));
  return { x: clamp((x / total / viewport.width) * 2 - 1), y: clamp((y / total / viewport.height) * 2 - 1) };
}

/** Lead-in before the moment, so the element is up by the time it starts. */
const SUGGEST_LEAD_SECONDS = 0.6;
/** Held after the moment, to read what happened. */
const SUGGEST_TAIL_SECONDS = 1.2;
const SUGGEST_MIN_SECONDS = 2;

/**
 * For the director: an isolate around the clip's longest typing moment, run on to when the app's reply finishes
 * streaming when that's known (`replyEndsAt`, take seconds, from a rehearsal), on `container` (the panel the
 * typing happens in, e.g. the chat) or else the typed-into field itself. Null without any typing to isolate or
 * when the window can't fit. Pure: nothing reads the page.
 */
export function suggestIsolation(
  clip: Pick<Clip, "duration" | "source">,
  { container, replyEndsAt = null }: { container?: string; replyEndsAt?: number | null } = {}
): Isolate | null {
  if (clip.source.kind !== "recording") return null;
  const trim = clip.source.trimStart ?? 0;
  const typed = clip.source.actions.filter(
    (action): action is Extract<Action, { kind: "type" }> => action.kind === "type" && action.text.length > 0
  );
  if (typed.length === 0) return null;
  const longest = typed.reduce((best, action) => (action.text.length > best.text.length ? action : best));
  const typingEnds = longest.at + [...longest.text].length / TYPE_CHARACTERS_PER_SECOND;
  const momentEnds = replyEndsAt !== null && replyEndsAt > typingEnds ? replyEndsAt : typingEnds;
  const start = Math.max(0, longest.at - trim - SUGGEST_LEAD_SECONDS);
  const end = Math.min(clip.duration, momentEnds - trim + SUGGEST_TAIL_SECONDS);
  if (end - start < SUGGEST_MIN_SECONDS) return null;
  const round = (value: number) => Math.round(value * 100) / 100;
  return { selector: container ?? longest.target, start: round(start), end: round(end) };
}
