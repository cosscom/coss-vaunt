import type { ShotPoint } from "../catalogues/camera-shots/camera-shots";
import type { Clip, Shot } from "../storyboard/storyboard-schema";
import { mediaTime } from "../storyboard/track-resolution";
import { attentionFocusAt, CLOSE_UP_FOLLOW_SECONDS, type FocusSource } from "./cursor-focus";
import { isolateTargetAt } from "./isolate";

/** After an action, the eye has landed on what it did by this many seconds (a click's element, the caret). */
export const ACTION_SETTLE_SECONDS = 0.3;
/** Smoothing for a point read at an action: short, so it's that moment's point rather than a blur of several. */
const ACTION_WINDOW_SECONDS = 0.5;

/**
 * Where `shot` looks at clip-local `time`, read from the recording at render time, so a re-record re-aims every
 * shot without touching it. `attention` follows the attention track; `isolate` the clip's isolated element
 * (the attention track when the take hasn't measured it); an action index holds on where the eye is
 * just after that action, following the caret while it's typed; a fixed point is just that. Null without a
 * loaded recording for anything but a fixed point.
 */
export function shotTargetAt(
  clip: Pick<Clip, "source" | "isolate">,
  source: FocusSource | null | undefined,
  shot: Pick<Shot, "target">,
  time: number
): ShotPoint | null {
  const target = shot.target ?? "attention";
  if (typeof target === "object" && "x" in target) return target;
  if (!source) return null;
  const takeTime = mediaTime(clip, time);
  if (target === "attention") return attentionFocusAt(source, takeTime, CLOSE_UP_FOLLOW_SECONDS);
  if (target === "isolate") {
    const isolated = isolateTargetAt(clip, source, takeTime, CLOSE_UP_FOLLOW_SECONDS);
    return isolated ?? attentionFocusAt(source, takeTime, CLOSE_UP_FOLLOW_SECONDS);
  }
  const actions = clip.source.kind === "recording" ? clip.source.actions : [];
  const action = actions[target.actionIndex];
  if (!action) return attentionFocusAt(source, takeTime, CLOSE_UP_FOLLOW_SECONDS);
  const settled = action.at + ACTION_SETTLE_SECONDS;
  // Typing keeps the eye on the caret until the next action; anything else is one moment.
  const next = actions.slice(target.actionIndex + 1).find((other) => other.at > action.at)?.at;
  const until =
    action.kind === "type" ? Math.max(settled, (next ?? Number.POSITIVE_INFINITY) - 0.1) : settled;
  const at = Math.min(until, Math.max(settled, takeTime));
  return attentionFocusAt(source, at, ACTION_WINDOW_SECONDS);
}
