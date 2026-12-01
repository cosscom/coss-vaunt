import { bragDraftRequestSchema, streamBragDraft } from "@coss/vaunt-engine/ai/brag-draft";
import { studioProjectPages, studioProjectStore } from "@/modules/projects/studio-project-store";

export const dynamic = "force-dynamic";

type BragRouteContext = { params: Promise<{ id: string }> };

/**
 * The brag run's drafting step: the Director plans a launch video from the author's brief (in whole bars of the
 * music when `bpm` is given), streamed as newline-delimited JSON (`BragDraftEvent`): a status, then the board and
 * the planner's reasons, or an error. Body: `{ brief, bpm?, totalSeconds?, board? }`. The rest of the run (music,
 * beat sync, recording through `storyboard/generate`, the finish) happens in the editor, so each step is an undo.
 */
export async function POST(request: Request, { params }: BragRouteContext): Promise<Response> {
  const { id } = await params;
  const project = await studioProjectStore.get(id);
  if (!project) return Response.json({ error: "Project not found" }, { status: 404 });
  const parsed = bragDraftRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message }, { status: 400 });

  // As the agent does: a board can be planned before the app is running, just without its page list.
  const pages = await studioProjectPages(project).catch((error: unknown) => {
    console.warn("Couldn't crawl the app for its pages:", error instanceof Error ? error.message : error);
    return [];
  });
  const app = project.settings.app;
  const events = streamBragDraft(
    parsed.data,
    { pages, appNotes: app?.kind === "web" ? app.instructions : "" },
    { abortSignal: request.signal }
  );
  const lines = events.pipeThrough(
    new TransformStream({
      transform: (event, controller) => controller.enqueue(`${JSON.stringify(event)}\n`),
    })
  );
  return new Response(lines.pipeThrough(new TextEncoderStream()), {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
