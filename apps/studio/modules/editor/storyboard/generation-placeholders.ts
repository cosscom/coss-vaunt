import { boardOrder, incomingEdge } from "@coss/vaunt-engine/storyboard/board-order";
import type { Board, BoardNode } from "@coss/vaunt-engine/storyboard/board-schema";
import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { clipEnd } from "@coss/vaunt-engine/storyboard/track-resolution";

/** Where a scene that's still generating will land: drawn on the timeline, never saved. */
export type GenerationPlaceholder = {
  nodeId: string;
  title: string;
  kind: BoardNode["kind"];
  trackIndex: number;
  start: number;
  duration: number;
  /** Finished, and waiting for the scenes before it to land first. */
  ready: boolean;
};

/** Where pending scenes go on the timeline, and how far each later clip is drawn along to make room for them. */
export type GenerationLayout = {
  placeholders: GenerationPlaceholder[];
  /** Seconds each clip on the placeholders' track is drawn later than it is, by id; absent means not moved. */
  shifts: ReadonlyMap<string, number>;
};

const EPSILON = 1e-6;
const NO_LAYOUT: GenerationLayout = { placeholders: [], shifts: new Map() };

/**
 * A placeholder for each pending scene without a clip yet, laid out in story order from the board's lengths and
 * transitions, after the clips of the scenes before it, on the track that holds the board's clips. Placeholders
 * take room like clips: a clip that comes after one is drawn later, as it will sit once the scene lands (landing
 * moves later clips right). Only the drawing moves; the project doesn't change.
 */
export function generationLayout(
  project: Project,
  board: Board,
  pending: ReadonlySet<string>,
  finished: ReadonlySet<string> = new Set()
): GenerationLayout {
  if (pending.size === 0) return NO_LAYOUT;
  const nodeIds = new Set(board.nodes.map((node) => node.id));
  const visible = project.videoTracks.flatMap((track, trackIndex) =>
    track.hidden ? [] : [{ track, trackIndex }]
  );
  const home =
    visible.find(({ track }) =>
      track.clips.some((clip) => clip.storyboardNodeId !== undefined && nodeIds.has(clip.storyboardNodeId))
    ) ?? visible[0];
  if (!home) return NO_LAYOUT;

  const placeholders: GenerationPlaceholder[] = [];
  /** Shift from the board's scenes, by the original start of their first clip. */
  const steps: Array<{ from: number; shift: number }> = [];
  let shift = 0;
  let cursor = 0;
  let afterPlaceholder = false;
  for (const node of boardOrder(board)) {
    const own = home.track.clips.filter((clip) => clip.storyboardNodeId === node.id);
    const edge = incomingEdge(board, node.id);
    const overlap = cursor > 0 && edge && edge.transition !== "cut" ? edge.transitionSeconds : 0;
    if (own.length > 0) {
      const first = Math.min(...own.map((clip) => clip.start));
      const wanted = cursor - overlap;
      if (afterPlaceholder && first + shift < wanted - EPSILON) shift = wanted - first;
      steps.push({ from: first, shift });
      cursor = Math.max(...own.map(clipEnd)) + shift;
      afterPlaceholder = false;
      continue;
    }
    if (!pending.has(node.id)) continue;
    const start = Math.max(0, cursor - overlap);
    placeholders.push({
      nodeId: node.id,
      title: node.title,
      kind: node.kind,
      trackIndex: home.trackIndex,
      start,
      duration: node.duration,
      ready: finished.has(node.id),
    });
    cursor = start + node.duration;
    afterPlaceholder = true;
  }

  // Every clip on the track moves with the scene it starts after, so clips that aren't scenes keep their place too.
  const shifts = new Map<string, number>();
  for (const clip of home.track.clips) {
    const step = steps.filter((candidate) => candidate.from <= clip.start + EPSILON).at(-1);
    if (step && step.shift > 0) shifts.set(clip.id, step.shift);
  }
  return { placeholders, shifts };
}

/** Where a placeholder overlaps the clip or placeholder next to it: the transition the landed scenes will have. */
export type PendingOverlap = { start: number; end: number; outgoingId: string; incomingId: string };

/**
 * The overlaps that involve a placeholder, between neighbours on the track in time order (ids are clip ids and
 * placeholder node ids). Overlaps between two clips are the track's own transitions, drawn already.
 */
export function pendingOverlaps(
  clips: ReadonlyArray<{ id: string; start: number; duration: number }>,
  placeholders: readonly GenerationPlaceholder[]
): PendingOverlap[] {
  if (placeholders.length === 0) return [];
  const spans = [
    ...clips.map((clip) => ({ id: clip.id, start: clip.start, end: clipEnd(clip), pending: false })),
    ...placeholders.map((p) => ({ id: p.nodeId, start: p.start, end: p.start + p.duration, pending: true })),
  ].sort((a, b) => a.start - b.start);
  const overlaps: PendingOverlap[] = [];
  for (const [index, incoming] of spans.entries()) {
    const outgoing = spans[index - 1];
    if (!outgoing || (!outgoing.pending && !incoming.pending)) continue;
    const end = Math.min(outgoing.end, incoming.end);
    if (end - incoming.start <= EPSILON) continue;
    overlaps.push({ start: incoming.start, end, outgoingId: outgoing.id, incomingId: incoming.id });
  }
  return overlaps;
}
