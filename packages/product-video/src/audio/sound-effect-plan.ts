import { frameCountFor, TYPE_CHARACTERS_PER_SECOND } from "../recording/action-schedule";
import { createAudioTrack } from "../storyboard/storyboard-factories";
import type { AudioClip, Clip, Project, TransitionKind } from "../storyboard/storyboard-schema";
import { clipEnd, mediaTrimStart } from "../storyboard/track-resolution";
import {
  SOUND_EFFECTS,
  type SoundEffectId,
  soundEffectFile,
  soundEffectFileDuration,
} from "./sound-effect-library";

const db = (decibels: number) => 10 ** (decibels / 20);

/**
 * How loud each effect plays, as clip volume (music sits at 0 dB). Clicks are the loudest of the small
 * sounds; key ticks sit well under them so typing is texture, not percussion.
 */
export const SOUND_EFFECT_GAINS_DB = {
  click: -18,
  key: -25,
  press: -22,
  whoosh: -20,
  rise: -20,
  pop: -24,
} as const;

/** Typing at the recorder's 20 characters a second would tick like a machine gun; ticks thin out to this. */
export const MAX_KEY_TICKS_PER_SECOND = 12;
/** Each key tick is nudged up to this much either way (and ±2 dB), so typing breathes a little. */
export const KEY_TIMING_JITTER_SECONDS = 0.004;
const KEY_GAIN_JITTER_DB = 2;
/** Overlaps at least this long get the long whoosh. */
const LONG_WHOOSH_SECONDS = 0.8;
/** The riser needs room before the end card to build; earlier end cards don't get one. */
const MIN_RISE_LEAD_SECONDS = 1;
const MIN_EFFECT_SECONDS = 0.02;
/** Transitions with movement in them; a cut or a plain crossfade stays silent. */
const WHOOSH_TRANSITIONS: ReadonlySet<TransitionKind> = new Set(["zoom-through", "slide", "cross-blur"]);

const CLICKS = ["click-1", "click-2"] as const;
const KEYS = ["key-1", "key-2", "key-3", "key-4"] as const;

/** FNV-1a, so each source clip's id seeds its own variation. */
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: 0..1, the same sequence for the same seed. */
function seededRandom(seed: string): () => number {
  let state = hashString(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (value: number) => Math.round(value * 1e6) / 1e6;

type Placement = {
  /** Built from the source clip and a running index, so a refresh gives the same ids. */
  id: string;
  effect: SoundEffectId;
  /** Project time the effect's loudest moment lands on. */
  at: number;
  gainDb: number;
};

/** Where a clip is on screen in project time: a cut shows the incoming clip at once, blends hand over halfway. */
type VisibleSpan = { clip: Clip; trackIndex: number; from: number; until: number };

function visibleSpans(project: Pick<Project, "videoTracks">): VisibleSpan[] {
  return project.videoTracks.flatMap((track, trackIndex) => {
    if (track.hidden) return [];
    const clips = [...track.clips].sort((a, b) => a.start - b.start);
    return clips.map((clip, index): VisibleSpan => {
      const previous = clips[index - 1];
      const next = clips[index + 1];
      const from =
        previous && clipEnd(previous) > clip.start && clip.transitionIn !== "cut"
          ? (clip.start + clipEnd(previous)) / 2
          : clip.start;
      const handOver = next && clipEnd(clip) > next.start ? next : null;
      let until = clipEnd(clip);
      if (handOver) until = handOver.transitionIn === "cut" ? handOver.start : (handOver.start + until) / 2;
      return { clip, trackIndex, from, until };
    });
  });
}

const isVisible = (span: VisibleSpan, time: number) => time >= span.from - 1e-6 && time < span.until - 1e-6;

/**
 * Clicks and key ticks for one recording clip, on the frames the recorder pressed them: an action at take
 * time `at` is captured on frame `round(at × fps)` (see `scheduleActions`), and the clip shows take time
 * `trimStart + local`, so it sounds at `start + frame / fps − trimStart`.
 */
function recordingPlacements(span: VisibleSpan, fps: number): Placement[] {
  const { clip } = span;
  if (clip.source.kind !== "recording") return [];
  const random = seededRandom(clip.id);
  const frameCount = frameCountFor(clip.source.captureLength ?? clip.duration, fps);
  const pressTime = (seconds: number) =>
    Math.min(frameCount - 1, Math.max(0, Math.round(seconds * fps))) / fps;
  const toProject = (takeTime: number) => clip.start + takeTime - mediaTrimStart(clip);
  const placements: Placement[] = [];
  let previousKey = -1;
  const pickKey = (roll = random()) => {
    let index = Math.floor(roll * KEYS.length);
    if (index === previousKey) index = (index + 1) % KEYS.length;
    previousKey = index;
    return KEYS[index] ?? "key-1";
  };

  const ordered = clip.source.actions
    .map((action, index) => ({ action, index }))
    .sort((a, b) => a.action.at - b.action.at);
  for (const { action, index } of ordered) {
    switch (action.kind) {
      case "click": {
        const at = toProject(pressTime(action.at));
        if (!isVisible(span, at)) break;
        placements.push({
          id: `auto-click-${clip.id}-${index}`,
          effect: CLICKS[Math.floor(random() * CLICKS.length)] ?? "click-1",
          at,
          gainDb: SOUND_EFFECT_GAINS_DB.click + (random() - 0.5),
        });
        break;
      }
      case "press": {
        const at = toProject(pressTime(action.at));
        if (!isVisible(span, at)) break;
        placements.push({
          id: `auto-press-${clip.id}-${index}`,
          effect: pickKey(),
          at,
          gainDb: SOUND_EFFECT_GAINS_DB.press,
        });
        break;
      }
      case "type": {
        let lastTick = Number.NEGATIVE_INFINITY;
        [...action.text].forEach((_, character) => {
          const at = toProject(pressTime(action.at + character / TYPE_CHARACTERS_PER_SECOND));
          // Drawn for every character so a dropped tick doesn't shift the variation of the ones after it.
          const roll = random();
          const jitter = (random() * 2 - 1) * KEY_TIMING_JITTER_SECONDS;
          const gain = (random() * 2 - 1) * KEY_GAIN_JITTER_DB;
          // Never denser than the cap, sometimes sparser, so the ticks don't fall into a fixed rhythm.
          const gap = (1 + 0.6 * random()) / MAX_KEY_TICKS_PER_SECOND;
          if (at - lastTick < gap - 1e-6 || !isVisible(span, at)) return;
          lastTick = at;
          placements.push({
            id: `auto-key-${clip.id}-${index}-${character}`,
            effect: pickKey(roll),
            at: at + jitter,
            gainDb: SOUND_EFFECT_GAINS_DB.key + gain,
          });
        });
        break;
      }
      case "move":
        break;
    }
  }
  return placements;
}

/** The last clip to finish, when it is a text card that follows something else: the video's end card. */
function endCard(spans: readonly VisibleSpan[]): VisibleSpan | null {
  const last = spans.reduce<VisibleSpan | null>(
    (latest, span) => (!latest || clipEnd(span.clip) > clipEnd(latest.clip) ? span : latest),
    null
  );
  if (last?.clip.source.kind !== "text") return null;
  return spans.some((span) => span.clip.start < last.clip.start - 1e-6) ? last : null;
}

/** Transition whooshes centred on each moving overlap, so the loudest moment is its midpoint. */
function transitionPlacements(
  project: Pick<Project, "videoTracks">,
  skipIncoming: ReadonlySet<string>
): Placement[] {
  return project.videoTracks.flatMap((track) => {
    if (track.hidden) return [];
    const clips = [...track.clips].sort((a, b) => a.start - b.start);
    return clips.flatMap((clip, index): Placement[] => {
      const previous = clips[index - 1];
      if (!previous || skipIncoming.has(clip.id) || !WHOOSH_TRANSITIONS.has(clip.transitionIn)) return [];
      const overlap = clipEnd(previous) - clip.start;
      if (overlap <= 1e-6) return [];
      return [
        {
          id: `auto-whoosh-${clip.id}`,
          effect: overlap >= LONG_WHOOSH_SECONDS ? "whoosh-long" : "whoosh-short",
          at: clip.start + overlap / 2,
          gainDb: SOUND_EFFECT_GAINS_DB.whoosh,
        },
      ];
    });
  });
}

function toAudioClip(placement: Placement, videoEnd: number): AudioClip | null {
  const spec = SOUND_EFFECTS[placement.effect];
  const fileDuration = soundEffectFileDuration(placement.effect);
  const ideal = placement.at - spec.peakAt;
  const start = Math.max(0, ideal);
  const trimStart = start - ideal;
  const fits = fileDuration - trimStart;
  // Effects stop with the video, so a late tick doesn't make the project longer.
  const duration = Math.min(fits, videoEnd - start);
  if (duration < MIN_EFFECT_SECONDS) return null;
  return {
    id: placement.id,
    name: spec.name,
    file: soundEffectFile(placement.effect),
    kind: "sfx",
    start: round(start),
    duration: round(Math.min(duration, fileDuration - round(trimStart))),
    trimStart: round(trimStart),
    fileDuration,
    volume: { value: round(Math.min(1, db(placement.gainDb))), keyframes: [] },
    fadeIn: 0,
    fadeOut: duration < fits - 1e-6 ? round(Math.min(0.03, duration)) : 0,
    auto: true,
  };
}

/**
 * Sound effects that follow the picture: a click on every visible click's press frame, key ticks along
 * typing (thinned to `MAX_KEY_TICKS_PER_SECOND`, with seeded variation in voice, gain and timing), a
 * whoosh peaking at the middle of every zoom-through, slide and cross-blur, a riser that peaks as the end
 * card appears, and a soft pop when other text cards come in. Pure and deterministic: the same project
 * gives the same clips, ids included.
 */
export function planSoundEffects(project: Pick<Project, "videoTracks" | "settings">): AudioClip[] {
  const spans = visibleSpans(project);
  const videoEnd = Math.max(
    0,
    ...project.videoTracks.filter((track) => !track.hidden).flatMap((track) => track.clips.map(clipEnd))
  );
  const placements: Placement[] = spans.flatMap((span) => recordingPlacements(span, project.settings.fps));

  const card = endCard(spans);
  const reveal = card?.from ?? 0;
  const rises = card && reveal >= MIN_RISE_LEAD_SECONDS;
  if (card && rises) {
    placements.push({
      id: `auto-rise-${card.clip.id}`,
      effect: "rise",
      at: reveal,
      gainDb: SOUND_EFFECT_GAINS_DB.rise,
    });
  }
  const transitions = transitionPlacements(project, new Set(rises && card ? [card.clip.id] : []));
  placements.push(...transitions);

  const whooshed = new Set(transitions.map((placement) => placement.id.replace(/^auto-whoosh-/, "")));
  for (const span of spans) {
    if (span.clip.source.kind !== "text" || span.clip.id === card?.clip.id || whooshed.has(span.clip.id))
      continue;
    placements.push({
      id: `auto-pop-${span.clip.id}`,
      effect: "pop",
      at: span.from,
      gainDb: SOUND_EFFECT_GAINS_DB.pop,
    });
  }

  return placements
    .map((placement) => toAudioClip(placement, videoEnd))
    .filter((clip): clip is AudioClip => clip !== null)
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}

export function hasAutoSoundEffects(project: Pick<Project, "audioTracks">): boolean {
  return project.audioTracks.some((track) => track.clips.some((clip) => clip.auto));
}

/**
 * Puts `clips` on the sound effects track (the one holding earlier auto effects, else one named
 * `trackName` with no music, else a new one), replacing every auto-placed clip and leaving the author's own
 * clips alone. A locked sound effects track is left as it is.
 */
export function applySoundEffects(project: Project, clips: readonly AudioClip[], trackName: string): Project {
  const holding = project.audioTracks.findIndex((track) => track.clips.some((clip) => clip.auto));
  const target =
    holding >= 0
      ? holding
      : project.audioTracks.findIndex(
          (track) => track.name === trackName && track.clips.every((clip) => clip.kind === "sfx")
        );
  if (project.audioTracks[target]?.locked) return project;
  const audioTracks = project.audioTracks.map((track) =>
    track.locked ? track : { ...track, clips: track.clips.filter((clip) => !clip.auto) }
  );
  if (target < 0 && clips.length === 0) return { ...project, audioTracks };
  if (target < 0)
    return {
      ...project,
      audioTracks: [...audioTracks, { ...createAudioTrack(trackName), clips: [...clips] }],
    };
  return {
    ...project,
    audioTracks: audioTracks.map((track, index) =>
      index === target ? { ...track, clips: [...track.clips, ...clips] } : track
    ),
  };
}

/** Plans and applies in one go: what "Add sound effects" and "Refresh sound effects" do. */
export function refreshSoundEffects(project: Project, trackName: string): Project {
  return applySoundEffects(project, planSoundEffects(project), trackName);
}
