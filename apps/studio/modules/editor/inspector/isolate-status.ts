/** Whether the clip's takes know where an isolated element is; what the inspector's Isolate section shows. */
export type IsolateMeasureStatus = {
  /** The clip has a take of its current script to measure into. */
  recorded: boolean;
  /** One of those takes already logs the selector. */
  measured: boolean;
  running: boolean;
  /** The last measuring run's failure, if it failed. */
  error: string | null;
};

export function isolateUrl(projectId: string, clipId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/isolate`;
}
