import { attentionFocusAt, type FocusSource } from "../../stage/cursor-focus";
import { ACTION_SETTLE_SECONDS } from "../../stage/shot-targets";
import type { Action, Clip, Shot, ShotKind } from "../../storyboard/storyboard-schema";
import { AIMED_SHOTS, cameraShot } from "./camera-shots";

/** The camera starts moving toward an action this long before it happens, so it arrives with it. */
export const SHOT_LEAD_SECONDS = 0.5;
/** Consecutive shots overlap this long and crossfade. */
export const SHOT_OVERLAP_SECONDS = 0.4;
/** The closing pull-out. */
const PULL_OUT_SECONDS = 1.6;
/** Below this, a lead-in before the first action isn't worth an establishing shot. */
const MIN_ESTABLISH_SECONDS = 1;
/** A push-in or rack settles in this long; a hold longer than that drifts. */
const SETTLE_SECONDS = 2.4;
/** Actions this close together are one beat for the camera (a click into a field, then typing). */
const BEAT_MERGE_SECONDS = 0.9;
/** Beats further apart than this on the device (fractions of its half-size) rack focus rather than follow. */
const RACK_DISTANCE = 0.5;
const MIN_SHOT_SECONDS = 0.5;
const EPSILON = 1e-6;

type Directable = Pick<Clip, "duration" | "source">;
/** One moment the camera plays to: an action the viewer should see, in clip-local seconds. */
type Beat = { index: number; time: number; action: Action };

function trimOf(clip: Directable): number {
  return clip.source.kind === "recording" || clip.source.kind === "import" ? (clip.source.trimStart ?? 0) : 0;
}

function actionsOf(clip: Directable): Action[] {
  return clip.source.kind === "recording" ? clip.source.actions : [];
}

/** The clip's clicks, typing and key presses inside it, in order; cursor moves are travel, not beats. */
export function clipSteps(clip: Directable, actions: readonly Action[] = actionsOf(clip)): Beat[] {
  const trim = trimOf(clip);
  return actions
    .map((action, index) => ({ index, time: action.at - trim, action }))
    .filter(({ action, time }) => action.kind !== "move" && time >= 0 && time < clip.duration - 0.2)
    .sort((a, b) => a.time - b.time);
}

function beatsOf(steps: Beat[]): Beat[] {
  const beats: Beat[] = [];
  for (const step of steps) {
    const last = beats.at(-1);
    if (last && step.time - last.time < BEAT_MERGE_SECONDS) continue;
    beats.push(step);
  }
  return beats;
}

const targetOf = (action: Action) => (action.kind === "press" ? null : action.target);

/** Whether two beats are far enough apart to pull focus between, from the recording when it's loaded. */
function farApart(
  from: Beat,
  to: Beat,
  clip: Directable,
  attention: FocusSource | null | undefined
): boolean {
  if (attention) {
    const trim = trimOf(clip);
    const at = (beat: Beat) => attentionFocusAt(attention, trim + beat.time + ACTION_SETTLE_SECONDS, 0.5);
    const a = at(from);
    const b = at(to);
    if (a && b) return Math.hypot(a.x - b.x, a.y - b.y) > RACK_DISTANCE;
  }
  const next = targetOf(to.action);
  return next !== null && next !== targetOf(from.action);
}

/** Shots kept inside the clip, long enough to read, each overlapping only the one before it. */
function tidy(shots: Shot[], duration: number): Shot[] {
  const kept: Shot[] = [];
  for (const shot of shots) {
    const start = Math.max(0, shot.start);
    const end = Math.min(duration, shot.end);
    if (end - start < MIN_SHOT_SECONDS - EPSILON) continue;
    const before = kept.at(-2);
    if (before && before.end > start + EPSILON) continue;
    kept.push({ ...shot, start: round(start), end: round(end) });
  }
  return kept;
}

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * A default shot list for a clip from its actions: an establishing shot while the page settles, a push-in that
 * arrives with the first action, a rack focus to each later one that's somewhere else on screen (a follow when
 * it's nearby), drift through long holds, and a pull-out to close. A clip without actions establishes and then
 * orbits. Pure: the same clip always gets the same plan. `attention`, when the recording is loaded, tells near from
 * far; without it, a change of target counts as far.
 */
export function directShots(
  clip: Directable,
  actions: readonly Action[] = actionsOf(clip),
  attention?: FocusSource | null
): Shot[] {
  const duration = clip.duration;
  const beats = beatsOf(clipSteps(clip, actions));
  if (duration < 2.5) {
    const first = beats[0];
    return first
      ? [{ kind: "push-in", start: 0, end: duration, target: { actionIndex: first.index } }]
      : [{ kind: "drift", start: 0, end: duration }];
  }
  if (beats.length === 0) {
    const settle = Math.min(2, duration * 0.35);
    return tidy(
      [
        { kind: "establish", start: 0, end: settle + SHOT_OVERLAP_SECONDS },
        { kind: "hero-orbit", start: settle, end: duration },
      ],
      duration
    );
  }

  const shots: Shot[] = [];
  const last = beats[beats.length - 1];
  const pullOut =
    duration >= 4.5 && last.time + SETTLE_SECONDS * 0.6 <= duration - PULL_OUT_SECONDS
      ? duration - PULL_OUT_SECONDS
      : null;
  const opening = beats[0].time - SHOT_LEAD_SECONDS;
  const established = opening >= MIN_ESTABLISH_SECONDS;
  if (established) shots.push({ kind: "establish", start: 0, end: opening + SHOT_OVERLAP_SECONDS });

  beats.forEach((beat, index) => {
    const start = index === 0 && !established ? 0 : Math.max(0, beat.time - SHOT_LEAD_SECONDS);
    const following = beats[index + 1];
    const until = following ? following.time - SHOT_LEAD_SECONDS : (pullOut ?? duration);
    const previous = beats[index - 1];
    let kind: ShotKind = "push-in";
    if (index > 0) kind = farApart(previous, beat, clip, attention) ? "rack-focus" : "follow";
    const target = kind === "follow" ? ("attention" as const) : { actionIndex: beat.index };
    if (until - start > SETTLE_SECONDS + cameraShot("drift").defaultSeconds * 0.5) {
      const settled = start + SETTLE_SECONDS;
      shots.push({ kind, start, end: settled, target });
      shots.push({ kind: "drift", start: settled - SHOT_OVERLAP_SECONDS, end: until + SHOT_OVERLAP_SECONDS });
    } else {
      shots.push({ kind, start, end: until + SHOT_OVERLAP_SECONDS, target });
    }
  });
  if (pullOut !== null) shots.push({ kind: "pull-out", start: pullOut, end: duration });
  return tidy(shots, duration);
}

/** A camera beat from the storyboard: a shot kind, optionally on the scene's Nth step (1-based). */
export type ShotBeat = { kind: ShotKind; action?: number };

/**
 * The storyboard's camera beats laid onto a recorded clip: a beat on a step starts just before that step, one
 * without starts the clip when it's first (or closes it when it's a last pull-out), else halfway between its
 * neighbours. Each runs until the next begins, overlapping it to crossfade. Steps the take doesn't have are
 * dropped with their beat; with no beat left it's the auto-director's plan.
 */
export function shotsFromBeats(
  beats: readonly ShotBeat[],
  clip: Directable,
  actions: readonly Action[] = actionsOf(clip)
): Shot[] {
  const duration = clip.duration;
  const steps = clipSteps(clip, actions);
  type Placed = { beat: ShotBeat; position: number; step: Beat | undefined };
  const placed = beats.flatMap((beat, position): Placed[] => {
    if (beat.action === undefined) return [{ beat, position, step: undefined }];
    const step = steps[beat.action - 1];
    return step ? [{ beat, position, step }] : [];
  });
  if (placed.length === 0) return directShots(clip, actions);

  const anchors: Array<number | null> = placed.map(({ beat, step }, index) => {
    if (step) return Math.max(0, step.time - SHOT_LEAD_SECONDS);
    if (index === 0) return 0;
    if (index === placed.length - 1 && beat.kind === "pull-out")
      return Math.max(0, duration - PULL_OUT_SECONDS);
    return null;
  });
  const times = anchors.map((anchor, index) => {
    if (anchor !== null) return anchor;
    const before = anchors.slice(0, index).findLast((value) => value !== null) ?? 0;
    const after = anchors.slice(index + 1).find((value) => value !== null) ?? duration;
    return (before + after) / 2;
  });
  const ordered = placed
    .map((entry, index) => ({ ...entry, start: times[index] }))
    .sort((a, b) => a.start - b.start || a.position - b.position);
  const shots = ordered.map(({ beat, step, start }, index): Shot => {
    const next = ordered[index + 1];
    const end = next ? next.start + SHOT_OVERLAP_SECONDS : duration;
    if (!AIMED_SHOTS.has(beat.kind)) return { kind: beat.kind, start, end };
    return { kind: beat.kind, start, end, target: step ? { actionIndex: step.index } : "attention" };
  });
  // Two beats on one moment: the later one wins, starting a moment after.
  const spaced = shots.filter((shot, index) => {
    const next = shots[index + 1];
    return !next || next.start - shot.start >= MIN_SHOT_SECONDS;
  });
  const result = tidy(spaced, duration);
  return result.length > 0 ? result : directShots(clip, actions);
}
