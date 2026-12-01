import type { Shot } from "./storyboard-schema";

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

/**
 * Shots retimed for a clip whose start moved `shift` seconds later in its media and that now runs `duration`:
 * they stay on the same moments, clipped to the clip, dropping any left too short.
 */
export function shiftShots(
  shots: readonly Shot[] | undefined,
  shift: number,
  duration: number
): Shot[] | undefined {
  if (!shots) return shots;
  return shots.flatMap((shot) => {
    const start = round(Math.max(0, shot.start - shift));
    const end = round(Math.min(duration, shot.end - shift));
    return end - start >= 0.1 ? [{ ...shot, start, end }] : [];
  });
}

/**
 * Shots for a clip whose actions were filtered to `kept` (old indices, in their new order): action targets point
 * at the same actions' new indices, or follow the attention track when their action went.
 */
export function reindexShotTargets(
  shots: readonly Shot[] | undefined,
  kept: readonly number[]
): Shot[] | undefined {
  if (!shots) return shots;
  return shots.map((shot) => {
    const target = shot.target;
    if (!target || typeof target !== "object" || !("actionIndex" in target)) return shot;
    const index = kept.indexOf(target.actionIndex);
    return { ...shot, target: index >= 0 ? { actionIndex: index } : "attention" };
  });
}
