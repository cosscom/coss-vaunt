import { z } from "zod";
import type { DiscoveredPage } from "../discovery/page-discovery";
import { boardSchema } from "../storyboard/board-schema";
import { BoardDraftError, type BoardPlanner, type DraftedBoard, draftBoard } from "./board-draft";
import { barSeconds } from "./brag";

/*
 * The brag director's planning step, on the server: the Director drafts the board with the launch-video rules
 * below on top of its usual ones. The studio's brag run calls it through `POST /api/projects/<id>/brag`.
 */

const round2 = (value: number) => Math.round(value * 100) / 100;

/** The rules a launch video adds to the planner's, and the music's bar length when there's music with a beat. */
export function bragDirection({ bpm }: { bpm?: number } = {}): string {
  const lines = [
    "A launch video that brags about one feature, in the style of Linear's: confident, quiet, product first.",
    "- Hook: open on one text scene of at most 8 words: the problem or the promise. No other text before the product.",
    "- Product first: recordings carry the story. Text scenes only between recordings, never over them, and only where the story needs a beat; usually one between a few recordings at most.",
    "- Every recording sets `shots`: two to four camera beats that move (an establish or push-in, a rack or follow onto the key action, a pull-out or hero orbit to close). Never a still camera.",
    "- End card: close on one text scene with the call to action (what to do next, or where to get it).",
    "- Pace: tight. Cuts and crossfades; at most one zoom-through, for the hero moment.",
  ];
  if (bpm && bpm > 0) {
    const bar = barSeconds(bpm);
    lines.push(
      `- Music: it runs at ${Math.round(bpm)} BPM, so one bar is ${round2(bar)} s. Make every scene's duration a whole number of bars (1 bar = ${round2(bar)} s, 2 bars = ${round2(2 * bar)} s, 4 bars = ${round2(4 * bar)} s), so the cuts land on the music.`
    );
  }
  return lines.join("\n");
}

/** The body of a brag draft request: the author's brief, and what the run knows about the music. */
export const bragDraftRequestSchema = z.object({
  brief: z.string().trim().min(1).max(4000),
  bpm: z.number().positive().max(400).optional(),
  totalSeconds: z.number().min(5).max(180).optional(),
  /** The board to revise; absent or empty for a fresh draft. */
  board: boardSchema.optional(),
});

export type BragDraftBody = z.infer<typeof bragDraftRequestSchema>;

/** What the brag route streams, one JSON object per line. */
export type BragDraftEvent =
  | { type: "status"; label: string }
  | ({ type: "board" } & DraftedBoard)
  | { type: "error"; message: string };

export type BragDraftDeps = {
  pages: readonly DiscoveredPage[];
  appNotes?: string;
  /** Tests swap the model's planner for a fake. */
  planner?: BoardPlanner;
};

/** Drafts the brag board: the author's brief as the request, the launch-video rules as direction. */
export function draftBragBoard(
  { brief, bpm, totalSeconds, board }: BragDraftBody,
  { pages, appNotes = "", planner }: BragDraftDeps
): Promise<DraftedBoard> {
  return draftBoard({
    prompt: brief,
    pages,
    appNotes,
    direction: bragDirection({ bpm }),
    ...(totalSeconds === undefined ? {} : { totalSeconds }),
    ...(board && board.nodes.length > 0 ? { board } : {}),
    ...(planner ? { planner } : {}),
  });
}

/** The draft as a stream of events: a status while the Director plans, then the board or why it couldn't. */
export function streamBragDraft(
  body: BragDraftBody,
  deps: BragDraftDeps,
  { abortSignal }: { abortSignal?: AbortSignal } = {}
): ReadableStream<BragDraftEvent> {
  return new ReadableStream<BragDraftEvent>({
    async start(controller) {
      controller.enqueue({ type: "status", label: "Drafting the storyboard…" });
      try {
        const drafted = await draftBragBoard(body, deps);
        if (!abortSignal?.aborted) controller.enqueue({ type: "board", ...drafted });
      } catch (error) {
        if (!abortSignal?.aborted)
          controller.enqueue({
            type: "error",
            message:
              error instanceof BoardDraftError || error instanceof Error
                ? error.message
                : "The Director couldn't draft the video",
          });
      } finally {
        controller.close();
      }
    },
  });
}
