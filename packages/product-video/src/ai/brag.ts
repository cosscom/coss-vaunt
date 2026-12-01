import { z } from "zod";
import { findAudioClip, updateAudioClip } from "../audio/audio-edits";
import { BEATS_PER_BAR, type BeatGrid, beatPeriod } from "../audio/beat-analysis";
import { beatSyncProject, snapProjectActionsToBeats } from "../audio/beat-snap";
import { refreshSoundEffects } from "../audio/sound-effect-plan";
import { directShots, shotsFromBeats } from "../catalogues/camera-shots/direct-shots";
import { LOOK_PRESET_VALUES, LOOK_PRESETS, type LookPreset } from "../stage/film-look";
import { layoutBoard } from "../storyboard/board-edits";
import { applyGeneratedClips } from "../storyboard/board-generation";
import { boardOrder } from "../storyboard/board-order";
import { type Board, type BoardNode, EMPTY_BOARD } from "../storyboard/board-schema";
import { createAudioTrack, createRecordingClip, createTextClip } from "../storyboard/storyboard-factories";
import {
  type AudioClip,
  type Clip,
  MAX_AUDIO_FADE_SECONDS,
  type Project,
  VIDEO_THEMES,
} from "../storyboard/storyboard-schema";
import { clipEnd } from "../storyboard/track-resolution";

/*
 * The brag director: one brief in, a finished launch video out. Draft the board with the Director, lay its scenes on
 * the timeline, put the music under them and land the cuts on its beat, record every scene (each take's clicks
 * snapped to the beat before it records), then finish with a film look, sound effects and a moving camera on every
 * recording. The steps are pure project edits plus a few injected effects (the planner, the beat grid, the
 * recorder), so the editor runs it and every change lands as an undoable, safe-saved edit, and tests run it with
 * fakes. Nothing here touches the disk or a model directly.
 */

export const BRAG_STEPS = ["drafting", "syncing", "recording", "finishing"] as const;
export type BragStep = (typeof BRAG_STEPS)[number];

/** A brag video is a launch film: the cinematic look unless the author picks another. */
export const DEFAULT_BRAG_LOOK: LookPreset = "cinematic";
export const MUSIC_TRACK_NAME = "Music";
export const SOUND_EFFECTS_TRACK_NAME = "Sound effects";
/** The music fades out over this long as the video ends. */
export const MUSIC_FADE_OUT_SECONDS = 1.5;

export const bragMusicSchema = z.object({
  /** Project-relative, under `imports/`. */
  file: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  fileDuration: z.number().positive(),
});

/** What the author asks for: the feature to brag about, and optionally music, a look, a theme and a length. */
export const bragRequestSchema = z.object({
  brief: z.string().trim().min(1).max(4000),
  music: bragMusicSchema.optional(),
  look: z.enum(LOOK_PRESETS).optional(),
  theme: z.enum(VIDEO_THEMES).optional(),
  /** Seconds; without one the video runs as long as its scenes need. */
  length: z.number().min(5).max(180).optional(),
});

export type BragMusic = z.infer<typeof bragMusicSchema>;
export type BragRequest = z.infer<typeof bragRequestSchema>;

/** What a brag run reports as it goes, for the studio's step list. */
export type BragEvent =
  | { type: "step"; step: BragStep }
  | { type: "drafted"; scenes: number; seconds: number; rationale: string }
  | { type: "synced"; bpm: number | null; snappedCuts: number }
  /** Scenes finished (recorded or failed) out of those generating. */
  | { type: "recording"; done: number; total: number }
  | { type: "finished"; look: LookPreset; soundEffects: number; filledShots: number; failed: string[] }
  | { type: "stopped" }
  | { type: "error"; message: string };

/** How a generation of the board ended: the scenes that made clips, those that didn't, and whether it was stopped. */
export type BragRecordOutcome = { done: string[]; failed: string[]; stopped: boolean };

export type BragDraftRequest = {
  brief: string;
  /** The music's tempo, for scene lengths in whole bars. */
  bpm?: number;
  totalSeconds?: number;
  /** The board to revise; absent for a fresh one. */
  board?: Board;
  signal?: AbortSignal;
};

export type BragDeps = {
  /** Drafts the board with the Director and brag direction (see `draftBragBoard`). */
  draft: (request: BragDraftRequest) => Promise<{ board: Board; rationale: string }>;
  /** The music file's beat grid, or null when it has no steady beat. */
  beatGrid: (file: string) => Promise<BeatGrid | null>;
  /** The project as it is now, after every edit so far (and anything the author did meanwhile). */
  project: () => Project;
  /**
   * Applies one undoable edit to the latest project; false when it was refused (a locked track, an invalid
   * result). `replace` is a board replaced wholesale, as a draft does.
   */
  edit: (step: string, update: (project: Project) => Project, options?: { replace?: boolean }) => boolean;
  /** Generates the board's scenes with the existing generation flow and resolves when it ends. */
  record: (
    request: { board: Board; beatSync?: { musicClipId: string } },
    onProgress: (done: number, total: number) => void
  ) => Promise<BragRecordOutcome>;
  newId?: () => string;
  signal?: AbortSignal;
};

export type BragOutcome =
  | { status: "finished"; failed: string[] }
  | { status: "stopped" }
  | { status: "failed"; message: string };

class BragStopped extends Error {}

// ---------------------------------------------------------------------------------------------------------
// Steps, each a pure project edit

/** The end of the last visible video clip: how long the video runs. */
export function videoEnd(project: Pick<Project, "videoTracks">): number {
  return Math.max(
    0,
    ...project.videoTracks.filter((track) => !track.hidden).flatMap((track) => track.clips.map(clipEnd))
  );
}

/** A stand-in clip for a scene that hasn't been generated: the right kind, length and camera, but no take yet. */
function placeholderClip(node: BoardNode, previousRecording: Clip | null): Clip | null {
  if (node.kind === "text") {
    const text = node.words.trim();
    if (!text) return null;
    const clip = createTextClip({ text, name: node.title, duration: node.duration });
    if (clip.source.kind !== "text" || !node.effect) return clip;
    return { ...clip, source: { ...clip.source, effectIn: node.effect } };
  }
  if (node.kind !== "recording") return null;
  const clip = createRecordingClip({ name: node.title, route: node.route, duration: node.duration });
  const source = {
    kind: "recording" as const,
    route: node.route,
    actions: [],
    ...(node.startFrom === "previous" && previousRecording
      ? { startFrom: { clipId: previousRecording.id } }
      : {}),
  };
  const directed = { duration: node.duration, source };
  return {
    ...clip,
    source,
    shots: node.shots ? shotsFromBeats(node.shots, directed) : directShots(directed),
  };
}

const clipsOf = (project: Project, nodeId: string) =>
  project.videoTracks.flatMap((track) => track.clips.filter((clip) => clip.storyboardNodeId === nodeId));

/**
 * The board synced onto the timeline before anything records: every scene without a clip gets a stand-in in story
 * order (text cards with their words, recordings with no take yet), so the cuts can be put on the beat first and
 * generation then replaces each stand-in where it sits. Media scenes wait for their file.
 */
export function layDraftClips(project: Project, board: Board = project.storyboard ?? EMPTY_BOARD): Project {
  let working = project;
  let previousRecording: Clip | null = null;
  for (const node of boardOrder(board)) {
    const existing = clipsOf(working, node.id);
    if (existing.length > 0) {
      if (node.kind === "recording") previousRecording = existing[0];
      continue;
    }
    const clip = placeholderClip(node, previousRecording);
    if (!clip) continue;
    working = applyGeneratedClips(working, node.id, [clip], board);
    if (node.kind === "recording") previousRecording = clipsOf(working, node.id)[0] ?? clip;
  }
  return working;
}

/** The music clip trimmed to end with the video, fading out over its last moments. */
export function fitMusic(project: Project, musicClipId: string): Project {
  const end = videoEnd(project);
  const found = findAudioClip(project, musicClipId);
  if (!found || end <= found.clip.start) return project;
  return updateAudioClip(project, musicClipId, (clip) => {
    const duration = Math.min(clip.fileDuration - clip.trimStart, end - clip.start);
    const fadeOut = Math.min(MUSIC_FADE_OUT_SECONDS, MAX_AUDIO_FADE_SECONDS, duration / 3);
    const fadeIn = Math.min(clip.fadeIn, duration - fadeOut);
    return { ...clip, duration, fadeIn, fadeOut };
  });
}

/**
 * The music under the video from its start: the clip already playing this file when there is one (so running
 * again doesn't stack a second copy), else a new clip on a new music track. Returns the clip's id.
 */
export function placeMusic(
  project: Project,
  music: BragMusic,
  newId: () => string = () => crypto.randomUUID()
): { project: Project; musicClipId: string } {
  for (const track of project.audioTracks) {
    const existing = track.clips.find((clip) => clip.kind === "music" && clip.file === music.file);
    if (existing) return { project: fitMusic(project, existing.id), musicClipId: existing.id };
  }
  const clip: AudioClip = {
    id: newId(),
    name: music.name,
    file: music.file,
    kind: "music",
    start: 0,
    duration: music.fileDuration,
    trimStart: 0,
    fileDuration: music.fileDuration,
    volume: { value: 1, keyframes: [] },
    fadeIn: 0,
    fadeOut: 0,
  };
  const track = { ...createAudioTrack(MUSIC_TRACK_NAME), clips: [clip] };
  const placed = { ...project, audioTracks: [...project.audioTracks, track] };
  return { project: fitMusic(placed, clip.id), musicClipId: clip.id };
}

/**
 * Puts the music under the video and the video on the music: places it, lands the cuts (and any recorded clicks)
 * on its beats with the end on a beat, then trims the music to the new end. Without a grid it only places it.
 */
export function syncToMusic(
  project: Project,
  music: BragMusic,
  grid: BeatGrid | null,
  newId?: () => string
): { project: Project; musicClipId: string; snappedCuts: number } {
  const placed = placeMusic(project, music, newId);
  if (!grid) return { ...placed, snappedCuts: 0 };
  const synced = beatSyncProject(placed.project, placed.musicClipId, grid, {
    cuts: true,
    actions: true,
    snapEnd: true,
  });
  return {
    project: fitMusic(synced.project, placed.musicClipId),
    musicClipId: placed.musicClipId,
    snappedCuts: synced.snappedCuts,
  };
}

/**
 * One scripted take's clicks, key presses and typing moved onto the music's beats, and its camera re-directed to
 * the moved steps: what generation runs on each take before it records (the `beforeRecord` hook).
 */
export function snapTakeToBeats(
  project: Project,
  clipId: string,
  musicClipId: string,
  grid: Pick<BeatGrid, "beats" | "downbeats">
): Project {
  const { project: snapped, changedClipIds } = snapProjectActionsToBeats(project, musicClipId, grid, {
    clipIds: [clipId],
  });
  if (changedClipIds.length === 0) return project;
  const node = (id: string | undefined) => snapped.storyboard?.nodes.find((candidate) => candidate.id === id);
  return {
    ...snapped,
    videoTracks: snapped.videoTracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => {
        if (clip.id !== clipId || clip.source.kind !== "recording") return clip;
        const scene = node(clip.storyboardNodeId);
        const beats = scene?.kind === "recording" ? scene.shots : undefined;
        return { ...clip, shots: beats ? shotsFromBeats(beats, clip) : directShots(clip) };
      }),
    })),
  };
}

/** Every recording without camera shots gets the auto-director's plan, so none is a still frame. */
export function fillMissingShots(project: Project): { project: Project; filled: number } {
  let filled = 0;
  const videoTracks = project.videoTracks.map((track) => {
    if (track.locked) return track;
    const clips = track.clips.map((clip) => {
      if (clip.source.kind !== "recording" || (clip.shots && clip.shots.length > 0)) return clip;
      filled++;
      return { ...clip, shots: directShots(clip) };
    });
    return { ...track, clips };
  });
  return filled > 0 ? { project: { ...project, videoTracks }, filled } : { project, filled };
}

/**
 * The finishing pass: the film look, a camera on every recording, the music trimmed to the final cut, and sound
 * effects that follow the picture (refreshed, so running it again doesn't stack them).
 */
export function finishBrag(
  project: Project,
  { look, musicClipId }: { look: LookPreset; musicClipId?: string }
): { project: Project; soundEffects: number; filledShots: number } {
  const looked = { ...project, settings: { ...project.settings, look: { ...LOOK_PRESET_VALUES[look] } } };
  const { project: shot, filled } = fillMissingShots(looked);
  // TODO(isolation): once recording clips have an `isolate` field, apply `suggestIsolation(clip)` here to each
  // recording that has none, so the hero element of every take is lifted off its page.
  const fitted = musicClipId ? fitMusic(shot, musicClipId) : shot;
  const finished = refreshSoundEffects(fitted, SOUND_EFFECTS_TRACK_NAME);
  const soundEffects = finished.audioTracks.reduce(
    (count, track) => count + track.clips.filter((clip) => clip.auto).length,
    0
  );
  return { project: finished, soundEffects, filledShots: filled };
}

/** A bar's length at `bpm`, for the planner. */
export function barSeconds(bpm: number): number {
  return BEATS_PER_BAR * beatPeriod({ bpm });
}

// ---------------------------------------------------------------------------------------------------------
// The run

/**
 * Runs the brag pipeline: draft → lay out and sync to the music → record → finish, reporting each step through
 * `emit`. Music is placed and the cuts snapped before anything records, and each take's clicks are snapped to the
 * beat as it records, so no take is recorded twice. Stopping (`deps.signal`) ends it between steps, or stops the
 * recording; scenes that finished keep their clips and failed ones can be generated again from the board.
 */
export async function runBrag(
  request: BragRequest,
  emit: (event: BragEvent) => void,
  deps: BragDeps
): Promise<BragOutcome> {
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const look = request.look ?? DEFAULT_BRAG_LOOK;
  const checkStopped = () => {
    if (deps.signal?.aborted) throw new BragStopped();
  };
  try {
    checkStopped();
    emit({ type: "step", step: "drafting" });
    const grid = request.music ? await deps.beatGrid(request.music.file) : null;
    checkStopped();
    const current = deps.project().storyboard;
    const { board: planned, rationale } = await deps.draft({
      brief: request.brief,
      ...(grid ? { bpm: grid.bpm } : {}),
      ...(request.length === undefined ? {} : { totalSeconds: request.length }),
      ...(current && current.nodes.length > 0 ? { board: current } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    checkStopped();
    const board = layoutBoard({ ...planned, brief: request.brief });
    const placed = deps.edit(
      "draft",
      (project) => ({
        ...project,
        storyboard: board,
        settings: request.theme ? { ...project.settings, theme: request.theme } : project.settings,
      }),
      { replace: true }
    );
    if (!placed) throw new Error("The drafted board couldn't be placed on the timeline");
    emit({
      type: "drafted",
      scenes: board.nodes.length,
      seconds: board.nodes.reduce((sum, node) => sum + node.duration, 0),
      rationale,
    });

    emit({ type: "step", step: "syncing" });
    deps.edit("lay out", (project) => layDraftClips(project));
    let musicClipId: string | undefined;
    let snappedCuts = 0;
    if (request.music) {
      const music = request.music;
      const placedMusic = deps.edit("music", (project) => {
        const synced = syncToMusic(project, music, grid, newId);
        musicClipId = synced.musicClipId;
        snappedCuts = synced.snappedCuts;
        return synced.project;
      });
      if (!placedMusic) {
        musicClipId = undefined;
        snappedCuts = 0;
      }
    }
    emit({ type: "synced", bpm: grid?.bpm ?? null, snappedCuts });
    checkStopped();

    emit({ type: "step", step: "recording" });
    const synced = deps.project().storyboard ?? board;
    const recorded = await deps.record(
      { board: synced, ...(grid && musicClipId ? { beatSync: { musicClipId } } : {}) },
      (done, total) => emit({ type: "recording", done, total })
    );
    if (recorded.stopped) throw new BragStopped();
    checkStopped();

    emit({ type: "step", step: "finishing" });
    let soundEffects = 0;
    let filledShots = 0;
    deps.edit("finish", (project) => {
      const finished = finishBrag(project, { look, ...(musicClipId ? { musicClipId } : {}) });
      soundEffects = finished.soundEffects;
      filledShots = finished.filledShots;
      return finished.project;
    });
    emit({ type: "finished", look, soundEffects, filledShots, failed: recorded.failed });
    return { status: "finished", failed: recorded.failed };
  } catch (error) {
    if (error instanceof BragStopped || deps.signal?.aborted) {
      emit({ type: "stopped" });
      return { status: "stopped" };
    }
    const message = error instanceof Error ? error.message : String(error);
    emit({ type: "error", message });
    return { status: "failed", message };
  }
}
