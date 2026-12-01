import type { AttentionSample, CursorSample, RecordedElement } from "../recording/recording-manifest";
import type { PropertyValues } from "../storyboard/property-evaluation";
import type { Clip } from "../storyboard/storyboard-schema";
import type { Size } from "./camera-rig";

/** What a close-up or blur that follows the recording reads: its per-frame paths and the viewport they're in. */
export type FocusSource = {
  fps: number;
  /** The CSS px the samples are measured in. */
  viewport: Size;
  /** The recorder's cursor samples; hidden ones don't count. */
  cursor: readonly CursorSample[];
  /** Where the viewer's eye belongs per frame; absent on recordings made before the recorder logged it. */
  attention?: ReadonlyArray<AttentionSample | null> | null;
  /** Elements the take measured for isolating, by selector; see `stage/isolate.ts`. */
  elements?: Readonly<Record<string, RecordedElement>> | null;
};

/** The close-up glides after its target over this many seconds, so it eases rather than snapping to every move. */
export const CLOSE_UP_FOLLOW_SECONDS = 1.2;
/** Blur follows more tightly: the sharp spot should stay on what's happening. */
export const BLUR_FOLLOW_SECONDS = 0.3;

type Point = { x: number; y: number };

/**
 * `points` (one per frame, null where absent) in device fractions (−1..1, y down), averaged over `window` seconds
 * centred on `time` with weights falling off towards the edges: a pure function of time, so scrubbing and export
 * agree. Null when no point shows in the window.
 */
function averagedFocus(
  points: (frame: number) => Point | null,
  length: number,
  { fps, viewport }: FocusSource,
  time: number,
  window: number
): Point | null {
  const half = window / 2;
  const first = Math.max(0, Math.floor((time - half) * fps));
  const last = Math.min(length - 1, Math.ceil((time + half) * fps));
  let [x, y, total] = [0, 0, 0];
  for (let frame = first; frame <= last; frame++) {
    const point = points(frame);
    if (!point) continue;
    const weight = half > 0 ? Math.max(0, 1 - Math.abs(frame / fps - time) / half) : 1;
    if (weight === 0) continue;
    x += point.x * weight;
    y += point.y * weight;
    total += weight;
  }
  if (total === 0) return null;
  const clamp = (value: number) => Math.min(1, Math.max(-1, value));
  return { x: clamp((x / total / viewport.width) * 2 - 1), y: clamp((y / total / viewport.height) * 2 - 1) };
}

/** The cursor on the device, smoothed over `window`; null while it's hidden throughout. */
export function cursorFocusAt(source: FocusSource, time: number, window: number): Point | null {
  const { cursor } = source;
  return averagedFocus(
    (frame) => (cursor[frame]?.visible ? cursor[frame] : null),
    cursor.length,
    source,
    time,
    window
  );
}

/**
 * Where a follow should aim, smoothed over `window`: the recording's attention track (the caret while typing, a
 * clicked element, the moving cursor), or the cursor for recordings without one or before it has a point.
 */
export function attentionFocusAt(source: FocusSource, time: number, window: number): Point | null {
  const attention = source.attention;
  const followed = attention
    ? averagedFocus((frame) => attention[frame] ?? null, attention.length, source, time, window)
    : null;
  return followed ?? cursorFocusAt(source, time, window);
}

/** The clip's values with the blur's focus point on the attention track, when its blur follows it and it shows. */
export function withBlurOnAttention(
  clip: Pick<Clip, "blur">,
  values: PropertyValues,
  /** Seconds into the take, where the recording's tracks are timed. */
  takeTime: number,
  source: FocusSource | null | undefined
): PropertyValues {
  if (!clip.blur?.followCursor || !source) return values;
  const focus = attentionFocusAt(source, takeTime, BLUR_FOLLOW_SECONDS);
  return focus ? { ...values, focusX: focus.x, focusY: focus.y } : values;
}
