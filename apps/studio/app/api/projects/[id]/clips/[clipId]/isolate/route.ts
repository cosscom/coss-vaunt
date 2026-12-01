import path from "node:path";
import { captureHashesForClip } from "@coss/vaunt-engine/recording/capture-hash";
import type { RecordingEvent } from "@coss/vaunt-engine/recording/recording-events";
import {
  followRecordingJob,
  isRecordingJobRunning,
  measureJobKey,
  startRecordingJob,
} from "@coss/vaunt-engine/recording/recording-jobs";
import { recordingDirectory } from "@coss/vaunt-engine/recording/recording-manifest";
import { findClip, readRecordingManifest } from "@coss/vaunt-engine/recording/recording-status";
import type { IsolateMeasureStatus } from "@/modules/editor/inspector/isolate-status";
import { STUDIO_ROOT, studioProjectStore } from "@/modules/projects/studio-project-store";

export const dynamic = "force-dynamic";

type IsolateRouteContext = { params: Promise<{ id: string; clipId: string }> };

async function loadRecordingClip(id: string, clipId: string) {
  const project = await studioProjectStore.get(id);
  const clip = project && findClip(project, clipId);
  if (!project || !clip || clip.source.kind !== "recording") return null;
  return { project, clip };
}

function lastJobError(key: string): string | null {
  let last: RecordingEvent | null = null;
  followRecordingJob(key, (event) => {
    last = event;
  })?.();
  const event = last as RecordingEvent | null;
  return event?.type === "error" ? event.message : null;
}

/** `?selector=` is the selector to look for, since the editor's copy of the clip can be ahead of the saved one. */
export async function GET(request: Request, { params }: IsolateRouteContext): Promise<Response> {
  const { id, clipId } = await params;
  const loaded = await loadRecordingClip(id, clipId);
  if (!loaded) return Response.json({ error: "Recording clip not found" }, { status: 404 });
  const selector =
    new URL(request.url).searchParams.get("selector")?.trim() || loaded.clip.isolate?.selector.trim() || "";
  const projectDir = path.join(STUDIO_ROOT, loaded.project.id);
  const hashes = [
    ...(loaded.clip.source.kind === "recording" && loaded.clip.source.take ? [loaded.clip.source.take] : []),
    ...captureHashesForClip({ project: loaded.project, clip: loaded.clip }),
  ];
  const manifests = await Promise.all(
    hashes.map((hash) => readRecordingManifest(path.join(projectDir, recordingDirectory(clipId, hash))))
  );
  const takes = manifests.filter((manifest) => manifest !== null);
  const key = measureJobKey({ projectId: loaded.project.id, clipId });
  const running = isRecordingJobRunning(key);
  const status: IsolateMeasureStatus = {
    recorded: takes.length > 0,
    measured: selector !== "" && takes.some((manifest) => manifest.elements?.[selector] !== undefined),
    running,
    error: running ? null : lastJobError(key),
  };
  return Response.json(status);
}

/** Measures the saved clip's isolated element into its takes, replaying it without screenshots; poll with GET. */
export async function POST(_request: Request, { params }: IsolateRouteContext): Promise<Response> {
  const { id, clipId } = await params;
  const loaded = await loadRecordingClip(id, clipId);
  if (!loaded) return Response.json({ error: "Recording clip not found" }, { status: 404 });
  if (!loaded.clip.isolate)
    return Response.json({ error: "The clip doesn't isolate anything" }, { status: 400 });
  const { started } = startRecordingJob({
    repoRoot: path.dirname(STUDIO_ROOT),
    studioRoot: STUDIO_ROOT,
    projectId: loaded.project.id,
    clipId,
    theme: loaded.project.settings.theme,
    force: false,
    measure: true,
  });
  return Response.json({ started }, { status: started ? 202 : 409 });
}
