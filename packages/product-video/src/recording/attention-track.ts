import type { FrameInput } from "./action-schedule";
import type { AttentionSample, CursorSample, Rect } from "./recording-manifest";

/** The caret keeps the eye this long after the last keystroke, so a pause mid-word doesn't send focus away. */
export const TYPING_HOLD_SECONDS = 0.5;
/** A click or focus keeps the eye on its element this long, so the cursor setting off again doesn't steal it at once. */
export const CLICK_HOLD_SECONDS = 0.8;
/** Below this many CSS px between frames the cursor counts as still. */
const MOVE_EPSILON = 0.5;

/** What the recorder saw on one frame, in viewport CSS px; everything the attention point is chosen from. */
export type AttentionFrame = {
  cursor: CursorSample;
  /** What the schedule sent on this frame. */
  inputs: readonly FrameInput[];
  /** The caret in the focused field, when the recorder measured it (see `typingFrames`). */
  caret: Rect | null;
  /** The focused element, when something other than the page itself has focus and it's on screen. */
  active: Rect | null;
};

const typed = (input: FrameInput) => input.kind === "text" || input.kind === "key" || input.kind === "focus";

/** Frames within the typing hold of a keystroke: the only ones worth measuring the caret on. */
export function typingFrames(inputs: ReadonlyArray<readonly FrameInput[]>, fps: number): boolean[] {
  const hold = Math.round(TYPING_HOLD_SECONDS * fps);
  let last = Number.NEGATIVE_INFINITY;
  return inputs.map((frame, index) => {
    if (frame.some(typed)) last = index;
    return index - last <= hold;
  });
}

const centre = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Where the viewer should be looking on each frame, first match wins: the caret while typing (or the field, when
 * the caret can't be measured); the clicked or focused element just after a click or focus; the cursor while it
 * moves; else wherever the eye last was, so an idle cursor never pulls focus back. Clicks land on the target's
 * centre, so the click point is the clicked element's centre; focus that moved elsewhere (a dialog's input) wins.
 */
export function attentionTrack(
  frames: readonly AttentionFrame[],
  fps: number
): Array<AttentionSample | null> {
  const typing = typingFrames(
    frames.map((frame) => frame.inputs),
    fps
  );
  const clickHold = Math.round(CLICK_HOLD_SECONDS * fps);
  let lastClick = Number.NEGATIVE_INFINITY;
  let clickPoint: { x: number; y: number } | null = null;
  let last: AttentionSample | null = null;

  return frames.map((frame, index) => {
    const { cursor, inputs, caret, active } = frame;
    const pressed = inputs.some((input) => input.kind === "down");
    if (pressed || inputs.some((input) => input.kind === "focus")) {
      lastClick = index;
      clickPoint = pressed && cursor.visible ? { x: cursor.x, y: cursor.y } : null;
    }

    let next: AttentionSample | null = null;
    if (typing[index] && caret) {
      next = { ...centre(caret), source: "caret" };
    } else if (typing[index] && active) {
      next = { ...centre(active), source: "element" };
    } else if (index - lastClick <= clickHold) {
      const point =
        clickPoint && (!active || contains(active, clickPoint)) ? clickPoint : active && centre(active);
      if (point) next = { ...point, source: "element" };
    }
    if (!next && cursor.visible) {
      const previous = frames[index - 1]?.cursor;
      const moving =
        previous?.visible && Math.hypot(cursor.x - previous.x, cursor.y - previous.y) > MOVE_EPSILON;
      // The very first sight of the cursor seeds the track; after that only movement moves it.
      if (moving || !last) next = { x: cursor.x, y: cursor.y, source: "cursor" };
    }
    if (next) last = { x: round2(next.x), y: round2(next.y), source: next.source };
    return last;
  });
}

function contains(rect: Rect, point: { x: number; y: number }): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}
