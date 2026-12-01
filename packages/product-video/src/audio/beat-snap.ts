import {
  CURSOR_TRAVEL_SECONDS,
  PRESS_SECONDS,
  TYPE_CHARACTERS_PER_SECOND,
} from "../recording/action-schedule";
import { syncBoard } from "../storyboard/board-sync";
import { MIN_CLIP_SECONDS, maxClipDuration, spansAreValid, trimEnd } from "../storyboard/storyboard-edits";
import type { Action, AudioClip, Clip, Project } from "../storyboard/storyboard-schema";
import { clipEnd } from "../storyboard/track-resolution";
import { findAudioClip } from "./audio-edits";
import type { BeatGrid } from "./beat-analysis";

/*
 * Lands a video on its music: cuts on beats (scene changes on downbeats where that's cheap), and clicks, key
 * presses and the start of typing on beats or half-beats. Both work in project seconds on a grid placed where
 * the music clip plays; both are pure, so the editor commits them as one undoable edit each.
 */

const EPSILON = 1e-6;
/** A recording runs at least this long after its last action finishes, so the result is seen. */
export const ACTION_TAIL_SECONDS = 0.4;
/** How far, in bars, a cut may move to reach a beat. */
const CUT_REACH_BARS = 1;
/** What leaving a cut off the beat costs, in seconds of change: more than any one-beat move. */
const OFF_BEAT_COST = 1.5;
/** What a cut on a beat that isn't a downbeat costs, as a share of a beat. */
const NON_DOWNBEAT_COST = 0.6;
/** What each second a cut lands away from where it was costs, so many small stretches don't add up to a longer video. */
const DRIFT_COST = 0.15;
/** States kept per cut in the search; plenty, since each cut has a handful of beats in reach. */
const MAX_STATES = 64;
/** Actions within this many seconds of the click, key press or typing they lead into move with it. */
const ATTACH_SECONDS = 1.5;
export const DEFAULT_ACTION_TOLERANCE_SECONDS = 0.25;
/** An action on a half-beat costs this much more than one on the beat. */
const HALF_BEAT_COST = 0.05;

/** Beats in project seconds. */
export type ProjectBeats = { beats: number[]; downbeats: number[] };

/** The music clip's beats in project time: those inside the part of the file the clip plays. */
export function beatsInProject(
  clip: Pick<AudioClip, "start" | "duration" | "trimStart">,
  grid: Pick<BeatGrid, "beats" | "downbeats">
): ProjectBeats {
  const place = (times: number[]) =>
    times
      .filter((at) => at >= clip.trimStart - EPSILON && at <= clip.trimStart + clip.duration + EPSILON)
      .map((at) => clip.start + at - clip.trimStart);
  return { beats: place(grid.beats), downbeats: place(grid.downbeats) };
}

/** The typical gap between beats, for scaling costs and reach. */
function typicalBeat(beats: readonly number[]): number {
  if (beats.length < 2) return 0.5;
  const gaps = beats.slice(1).map((at, index) => at - beats[index]);
  return gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
}

// ---------------------------------------------------------------------------------------------------------
// Cuts

export type BeatSnapScene = {
  duration: number;
  /**
   * Seconds from the end of the scene before to the start of this one: negative is an overlap (a transition,
   * whose midpoint is the cut), positive a gap (the cut is this scene's start). Ignored on the first scene.
   */
  join: number;
  minDuration: number;
  maxDuration: number;
  /** What a second of change costs: low for a text card, high for a recording, which may need re-recording. */
  stiffness: number;
};

export type BoardSnap = {
  durations: number[];
  /** Where each scene's outgoing cut (the last one's end) landed, or null when it was left off the beat. */
  cuts: Array<number | null>;
};

/** How far after a scene's end its outgoing cut is. */
const cutOffset = (join: number) => (join > 0 ? join : join / 2);

/**
 * New scene durations that put each cut (the midpoint of a transition, or the start of the scene after a
 * gap) on a beat, preferring downbeats and the smallest change, weighted by each scene's stiffness. Overlaps
 * and gaps keep their length, so every later scene moves with the cuts before it. A cut with no beat in reach
 * (before the music starts, after it ends, or past a scene's limits) keeps its scene's duration.
 *
 * `snapEnd` also lands the last scene's end on a beat, so the video stops on the music.
 */
export function snapBoardToBeats({
  scenes,
  start,
  beats,
  downbeats,
  snapEnd = true,
}: {
  scenes: readonly BeatSnapScene[];
  /** Project time where the first scene starts. */
  start: number;
  snapEnd?: boolean;
} & ProjectBeats): BoardSnap {
  const period = typicalBeat(beats);
  const reach = CUT_REACH_BARS * 4 * period;
  const isDownbeat = new Set(downbeats.map((at) => Math.round(at * 1000)));
  type State = { start: number; cost: number; trail: Array<{ duration: number; cut: number | null }> };
  let states: State[] = [{ start, cost: 0, trail: [] }];
  // Where the scene being placed starts as scripted, before any snapping.
  let scripted = start;

  scenes.forEach((scene, index) => {
    const next = scenes[index + 1];
    const last = !next;
    const join = next?.join ?? 0;
    const offset = last ? 0 : cutOffset(join);
    const overlapIn = index > 0 ? Math.max(0, -scene.join) : 0;
    const overlapOut = Math.max(0, -join);
    const min = Math.max(scene.minDuration, overlapIn + MIN_CLIP_SECONDS, overlapOut + MIN_CLIP_SECONDS);
    const max = scene.maxDuration;
    const scriptedCut = scripted + scene.duration + offset;
    const drift = (cut: number) => DRIFT_COST * Math.abs(cut - scriptedCut);
    scripted += scene.duration + (last ? 0 : join);
    const following = new Map<string, State>();
    const offer = (state: State) => {
      const key = state.start.toFixed(6);
      const existing = following.get(key);
      if (!existing || state.cost < existing.cost) following.set(key, state);
    };
    for (const state of states) {
      const keep = { duration: scene.duration, cut: null };
      const advance = (duration: number) => state.start + duration + (last ? 0 : join);
      const offBeat = last && !snapEnd ? 0 : OFF_BEAT_COST;
      const kept = state.start + scene.duration + offset;
      offer({
        start: advance(scene.duration),
        cost: state.cost + offBeat + drift(kept),
        trail: [...state.trail, keep],
      });
      if (last && !snapEnd) continue;
      const nominal = state.start + scene.duration + offset;
      for (const beat of beats) {
        if (Math.abs(beat - nominal) > reach + EPSILON) continue;
        const duration = beat - offset - state.start;
        if (duration < min - EPSILON || duration > max + EPSILON) continue;
        const cost =
          state.cost +
          scene.stiffness * Math.abs(duration - scene.duration) +
          drift(beat) +
          (isDownbeat.has(Math.round(beat * 1000)) ? 0 : NON_DOWNBEAT_COST * period);
        offer({ start: advance(duration), cost, trail: [...state.trail, { duration, cut: beat }] });
      }
    }
    states = [...following.values()].sort((a, b) => a.cost - b.cost).slice(0, MAX_STATES);
  });

  const best = states.reduce((a, b) => (b.cost < a.cost ? b : a));
  return { durations: best.trail.map((step) => step.duration), cuts: best.trail.map((step) => step.cut) };
}

/** When a recording's last action is done: its time, plus the typing or the press it starts. */
export function lastActionEnd(actions: readonly Action[]): number {
  let end = 0;
  for (const action of actions) {
    const length =
      action.kind === "type"
        ? [...action.text].length / TYPE_CHARACTERS_PER_SECOND
        : action.kind === "click" || action.kind === "press"
          ? PRESS_SECONDS
          : 0;
    end = Math.max(end, action.at + length);
  }
  return end;
}

/** The shortest a scene may become: a recording keeps its last action and a moment after it. */
/** A text card needs time to be read: a beat to land, then about a third of a second a word. */
export const TEXT_READ_BASE_SECONDS = 0.9;
export const TEXT_READ_SECONDS_PER_WORD = 0.3;

function minDurationOf(clip: Clip): number {
  if (clip.source.kind === "text") {
    const words = clip.source.text.split(/\s+/).filter(Boolean).length;
    const reading = TEXT_READ_BASE_SECONDS + words * TEXT_READ_SECONDS_PER_WORD;
    // Never lengthen a card the author made shorter than that; only stop snapping from squeezing it further.
    return Math.max(MIN_CLIP_SECONDS, Math.min(clip.duration, reading));
  }
  if (clip.source.kind !== "recording" || clip.source.actions.length === 0) return MIN_CLIP_SECONDS;
  const needed = lastActionEnd(clip.source.actions) - (clip.source.trimStart ?? 0) + ACTION_TAIL_SECONDS;
  return Math.max(MIN_CLIP_SECONDS, Math.min(clip.duration, needed));
}

const STIFFNESS: Record<Clip["source"]["kind"], number> = {
  text: 0.25,
  image: 0.35,
  import: 0.7,
  recording: 1,
};

/** The video track the scenes play on: the one with the most clips, the lower one on a tie. */
export function sceneTrackIndex(project: Project): number {
  let best = -1;
  project.videoTracks.forEach((track, index) => {
    if (track.clips.length > 0 && (best < 0 || track.clips.length > project.videoTracks[best].clips.length))
      best = index;
  });
  return best;
}

export type CutSnapResult = {
  project: Project;
  /** Cuts that landed on a beat. */
  snapped: number;
  /** Clips whose duration changed. */
  changedClipIds: string[];
};

/** The clip-start shift of the scene whose old span holds `time`; 0 before the first scene. */
function shiftAt(time: number, spans: ReadonlyArray<{ start: number; shift: number }>): number {
  let shift = 0;
  for (const span of spans) {
    if (span.start > time + EPSILON) break;
    shift = span.shift;
  }
  return shift;
}

/**
 * Snaps the cuts between the scenes on the scene track (see `sceneTrackIndex`) to the music clip's beats.
 * Clips on other video tracks and sound effects move with the scene they start in, so overlays and hits stay
 * on their moment; music never moves. Returns the project unchanged when there's no such clip, no beats, or
 * the result would break the track's overlap rules.
 */
export function snapProjectCutsToBeats(
  project: Project,
  musicClipId: string,
  grid: Pick<BeatGrid, "beats" | "downbeats">,
  { snapEnd = true }: { snapEnd?: boolean } = {}
): CutSnapResult {
  const unchanged = { project, snapped: 0, changedClipIds: [] };
  const music = findAudioClip(project, musicClipId)?.clip;
  const trackIndex = sceneTrackIndex(project);
  if (!music || trackIndex < 0) return unchanged;
  const projectBeats = beatsInProject(music, grid);
  if (projectBeats.beats.length === 0) return unchanged;

  const clips = [...project.videoTracks[trackIndex].clips].sort((a, b) => a.start - b.start);
  const scenes = clips.map(
    (clip, index): BeatSnapScene => ({
      duration: clip.duration,
      join: index === 0 ? 0 : clip.start - clipEnd(clips[index - 1]),
      minDuration: minDurationOf(clip),
      maxDuration: Math.max(clip.duration, maxClipDuration(clip)),
      stiffness: STIFFNESS[clip.source.kind],
    })
  );
  const { durations, cuts } = snapBoardToBeats({ scenes, start: clips[0].start, ...projectBeats, snapEnd });

  const changedClipIds: string[] = [];
  const spans: Array<{ start: number; shift: number }> = [];
  let start = clips[0].start;
  const placed = clips.map((clip, index) => {
    if (index > 0) start += durations[index - 1] + scenes[index].join;
    spans.push({ start: clip.start, shift: start - clip.start });
    const duration = durations[index];
    if (Math.abs(duration - clip.duration) > EPSILON) changedClipIds.push(clip.id);
    const resized = Math.abs(duration - clip.duration) > EPSILON ? trimEnd(clip, duration) : clip;
    return Math.abs(start - clip.start) > EPSILON || resized !== clip ? { ...resized, start } : clip;
  });
  if (!spansAreValid(placed)) return unchanged;

  const videoTracks = project.videoTracks.map((track, index) => {
    if (index === trackIndex) return { ...track, clips: placed };
    const shifted = track.clips.map((clip) => {
      const shift = shiftAt(clip.start, spans);
      return Math.abs(shift) > EPSILON ? { ...clip, start: Math.max(0, clip.start + shift) } : clip;
    });
    return spansAreValid(shifted) ? { ...track, clips: shifted } : track;
  });
  const audioTracks = project.audioTracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => {
      if (clip.kind === "music") return clip;
      const shift = shiftAt(clip.start, spans);
      return Math.abs(shift) > EPSILON ? { ...clip, start: Math.max(0, clip.start + shift) } : clip;
    }),
  }));
  return {
    project: { ...project, videoTracks, audioTracks },
    snapped: cuts.filter((cut) => cut !== null).length,
    changedClipIds,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Actions

const isAnchor = (action: Action) => action.kind !== "move";
const isPointer = (action: Action) => action.kind === "move" || action.kind === "click";

/** How long `action` keeps the page busy: typing its text, or holding the press. */
function busyFor(action: Action): number {
  if (action.kind === "type") return [...action.text].length / TYPE_CHARACTERS_PER_SECOND;
  if (action.kind === "click") return PRESS_SECONDS;
  return 0;
}

/** The least time between two consecutive actions: never more than they had, so a snap can't break a script. */
function requiredGap(previous: Action, next: Action): number {
  const need = Math.max(
    busyFor(previous),
    isPointer(previous) && isPointer(next) ? CURSOR_TRAVEL_SECONDS : 0
  );
  return Math.max(0, Math.min(next.at - previous.at, need));
}

/**
 * Moves clicks, key presses and the start of typing onto the nearest beat or half-beat within `tolerance`,
 * in take seconds (as `Action.at` is). Cursor moves leading into one of those move with it. Order is kept, as
 * are the cursor's travel time between pointer actions, typing and press time (or the shorter gap the script
 * already had); nothing moves past `length` or closer to it than the script's tail. Only actions inside
 * `window` (take seconds the clip shows) snap; the others only move when pushed.
 *
 * `takeStart` is the project time of the take's first frame: the clip's start minus its trimmed start.
 */
export function snapActionsToBeats(
  actions: readonly Action[],
  takeStart: number,
  { beats }: Pick<ProjectBeats, "beats">,
  {
    length,
    window = [0, length],
    tolerance = DEFAULT_ACTION_TOLERANCE_SECONDS,
  }: { length: number; window?: [number, number]; tolerance?: number }
): Action[] {
  if (actions.length === 0 || beats.length === 0) return [...actions];
  const points: Array<{ at: number; half: boolean }> = [];
  beats.forEach((beat, index) => {
    points.push({ at: beat - takeStart, half: false });
    const next = beats[index + 1];
    if (next !== undefined) points.push({ at: (beat + next) / 2 - takeStart, half: true });
  });

  const ordered = actions
    .map((action, index) => ({ action, index }))
    .sort((a, b) => a.action.at - b.action.at);
  // Groups move rigidly: an anchor and the cursor moves leading into it, or a lone move.
  const groups: Array<typeof ordered> = [];
  let leading: typeof ordered = [];
  for (const entry of ordered) {
    if (!isAnchor(entry.action)) {
      leading.push(entry);
      continue;
    }
    let split = leading.length;
    while (split > 0 && entry.action.at - leading[split - 1].action.at <= ATTACH_SECONDS) split--;
    for (const lone of leading.slice(0, split)) groups.push([lone]);
    groups.push([...leading.slice(split), entry]);
    leading = [];
  }
  for (const lone of leading) groups.push([lone]);

  const lastEnd = lastActionEnd(actions);
  const tail = Math.min(ACTION_TAIL_SECONDS, Math.max(0, length - lastEnd));
  const result = [...actions];
  // The last action placed, as scripted and as moved.
  let previous: { scripted: Action; placed: Action } | null = null;
  for (const group of groups) {
    const first = group[0].action;
    const final = group[group.length - 1].action;
    const minShift = previous
      ? previous.placed.at + requiredGap(previous.scripted, first) - first.at
      : -first.at;
    const maxShift = Math.max(0, length - tail - busyFor(final) - final.at);
    let shift = Math.min(maxShift, Math.max(minShift, 0));
    const anchor = isAnchor(final) && final.at >= window[0] - EPSILON && final.at <= window[1] + EPSILON;
    if (anchor) {
      let best: { shift: number; cost: number } | null = null;
      for (const point of points) {
        const candidate = point.at - final.at;
        if (Math.abs(candidate) > tolerance + EPSILON) continue;
        if (candidate < minShift - EPSILON || candidate > maxShift + EPSILON) continue;
        const cost = Math.abs(candidate) + (point.half ? HALF_BEAT_COST : 0);
        if (!best || cost < best.cost) best = { shift: candidate, cost };
      }
      if (best) shift = best.shift;
    }
    if (minShift > maxShift) shift = minShift;
    for (const { action, index } of group) {
      const at = Math.min(length, Math.max(0, Math.round((action.at + shift) * 1000) / 1000));
      result[index] = Math.abs(at - action.at) > EPSILON ? { ...action, at } : action;
    }
    const last = group[group.length - 1];
    previous = { scripted: last.action, placed: result[last.index] };
  }
  return result;
}

export type ActionSnapResult = {
  project: Project;
  /** Recording clips whose actions moved: their capture hash changes, so they re-record. */
  changedClipIds: string[];
};

/**
 * Snaps the actions of recording clips (all of them, or `clipIds`) to the music clip's beats where the clip
 * shows them. Moved actions change the clip's script, so each changed clip records a new take.
 */
export function snapProjectActionsToBeats(
  project: Project,
  musicClipId: string,
  grid: Pick<BeatGrid, "beats" | "downbeats">,
  { clipIds, tolerance }: { clipIds?: readonly string[]; tolerance?: number } = {}
): ActionSnapResult {
  const music = findAudioClip(project, musicClipId)?.clip;
  if (!music) return { project, changedClipIds: [] };
  const projectBeats = beatsInProject(music, grid);
  const wanted = clipIds ? new Set(clipIds) : null;
  const changedClipIds: string[] = [];
  const videoTracks = project.videoTracks.map((track) => ({
    ...track,
    clips: track.clips.map((clip) => {
      const { source } = clip;
      if (source.kind !== "recording" || source.actions.length === 0) return clip;
      if (wanted && !wanted.has(clip.id)) return clip;
      const trimStart = source.trimStart ?? 0;
      const actions = snapActionsToBeats(source.actions, clip.start - trimStart, projectBeats, {
        length: source.captureLength ?? clip.duration,
        window: [trimStart, trimStart + clip.duration],
        tolerance,
      });
      if (actions.every((action, index) => action === source.actions[index])) return clip;
      changedClipIds.push(clip.id);
      return { ...clip, source: { ...source, actions } };
    }),
  }));
  return changedClipIds.length > 0
    ? { project: { ...project, videoTracks }, changedClipIds }
    : { project, changedClipIds };
}

export type BeatSyncResult = {
  project: Project;
  snappedCuts: number;
  /** Clips whose length changed to put a cut on the beat. */
  resizedClipIds: string[];
  /** Recording clips whose actions moved onto the beat, which re-record. */
  rerecordClipIds: string[];
};

/**
 * The Brag pipeline's beat sync: given a project and its music clip's beat grid (see `ensureBeatGrid` in
 * `beat-grid-file.ts`, or `beatSyncProjectFile` there to load it for you), returns the project with its cuts
 * on the beat (`snapProjectCutsToBeats`), then, with the clips at their new places, its recordings' clicks,
 * key presses and typing on beats and half-beats (`snapProjectActionsToBeats`), and the storyboard matched to
 * the new timeline. Run it before recording: the recorder then clicks on the beat. Pure; the caller saves.
 */
export function beatSyncProject(
  project: Project,
  musicClipId: string,
  grid: Pick<BeatGrid, "beats" | "downbeats">,
  {
    cuts = true,
    actions = true,
    snapEnd = true,
  }: { cuts?: boolean; actions?: boolean; snapEnd?: boolean } = {}
): BeatSyncResult {
  const cut = cuts
    ? snapProjectCutsToBeats(project, musicClipId, grid, { snapEnd })
    : { project, snapped: 0, changedClipIds: [] };
  const acted = actions
    ? snapProjectActionsToBeats(cut.project, musicClipId, grid)
    : { project: cut.project, changedClipIds: [] };
  return {
    project: acted.project === project ? project : syncBoard(project, acted.project),
    snappedCuts: cut.snapped,
    resizedClipIds: cut.changedClipIds,
    rerecordClipIds: acted.changedClipIds,
  };
}
