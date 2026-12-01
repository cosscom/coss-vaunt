"use client";

import { toastManager } from "@coss/ui/components/toast";
import { STOPPED_MESSAGE } from "@coss/vaunt-engine/ai/generation-events";
import type { Board } from "@coss/vaunt-engine/storyboard/board-schema";
import type { Clip, Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { useEffect, useRef, useState } from "react";
import type { ProjectSaver } from "../project-save-queue";
import { appliedScenes, saveAppliedScenes } from "./generation-applied";
import {
  applyGenerationEvent,
  failUnfinished,
  isDoneEvent,
  type NodeGeneration,
  parseGenerationStream,
  scenesToLand,
} from "./generation-stream";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.storyboard.prompt;

async function errorMessage(response: Response): Promise<string> {
  if (response.status === 404) return copy.unavailable;
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error : response.statusText;
}

/**
 * Sends the board to the agent and follows its job stream. Statuses are per node and live only here. Scenes
 * finish in any order; each one's clips are handed to `onClips` in story order, as soon as the scenes before it
 * have landed, so every node lands as its own undo step. Opening the editor picks up the project's latest job, so
 * clips finished while it was closed still land.
 */
/** How a generation this window started ended: the scenes that landed clips, those that failed, and a stop. */
export type GenerationOutcome = { done: string[]; failed: string[]; stopped: boolean };

export type GenerateOptions = {
  /** Snaps each take's clicks onto this music clip's beats before it records. */
  beatSync?: { musicClipId: string };
  /** The project to save before starting, when the caller just edited it and this render hasn't caught up. */
  project?: Project;
  /** Scenes finished (landed or failed) out of all queued, as they finish. */
  onProgress?: (finished: number, total: number) => void;
};

export type BoardGeneration = {
  statuses: Record<string, NodeGeneration>;
  /** The scenes this job is making whose clips haven't landed yet, which the timeline draws as placeholders. */
  pending: ReadonlySet<string>;
  running: boolean;
  /** Resolves when the job's stream ends, with how it went; null when this click didn't start or follow one. */
  generate: (
    board: Board,
    nodeIds?: string[],
    options?: GenerateOptions
  ) => Promise<GenerationOutcome | null>;
  /** Stops the running job; finished scenes keep their clips, the rest fail as stopped. */
  stop: () => Promise<void>;
};

export function useBoardGeneration(
  project: Project,
  onClips: (nodeId: string, clips: Clip[]) => void,
  /** The editor's saver: the job reads the project from disk, so it's saved first. */
  saveProject: ProjectSaver
): BoardGeneration {
  const [statuses, setStatuses] = useState<Record<string, NodeGeneration>>({});
  const [running, setRunning] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const abort = useRef<AbortController | null>(null);
  /** Set from the click until the job's stream ends, so a second click can't abort the stream it started. */
  const generating = useRef(false);
  const onClipsRef = useRef(onClips);
  onClipsRef.current = onClips;
  const projectRef = useRef(project);
  projectRef.current = project;
  const projectId = project.id;
  const base = `/api/projects/${encodeURIComponent(projectId)}/storyboard/generate`;

  /** Applies the job's finished clips once each; `showStatus` is off when catching up on a finished job. */
  const follow = async (
    jobId: string,
    signal: AbortSignal,
    showStatus: boolean,
    onProgress?: GenerateOptions["onProgress"]
  ): Promise<GenerationOutcome> => {
    const applied = appliedScenes(localStorage, projectId, jobId);
    const stream = await fetch(`${base}/${encodeURIComponent(jobId)}`, {
      headers: { Accept: "text/event-stream" },
      signal,
    });
    if (!stream.ok || !stream.body) throw new Error(await errorMessage(stream));
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    // The job queues its scenes in story order before any finishes, so the queue order is the landing order.
    const order: string[] = [];
    const finished = new Map<string, Clip[] | null>();
    const land = (nodeIds: readonly string[]) => {
      for (const nodeId of nodeIds) {
        const clips = finished.get(nodeId);
        if (!clips || applied.has(nodeId)) continue;
        onClipsRef.current(nodeId, clips);
        applied.add(nodeId);
      }
      if (nodeIds.length > 0) saveAppliedScenes(localStorage, projectId, jobId, applied);
      if (showStatus)
        setPending(new Set(order.filter((id) => !applied.has(id) && finished.get(id) !== null)));
    };
    const failed = new Map<string, string>();
    const outcome = (): GenerationOutcome => ({
      done: order.filter((id) => finished.has(id) && !failed.has(id)),
      failed: order.filter((id) => failed.has(id) || !finished.has(id)),
      stopped: [...failed.values()].includes(STOPPED_MESSAGE),
    });
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return outcome();
      const parsed = parseGenerationStream(buffer + value);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        // The job is over: whatever finished lands now, even behind a scene that never reported back.
        if (isDoneEvent(event)) {
          land(order.filter((id) => finished.has(id)));
          return outcome();
        }
        if (showStatus) setStatuses((current) => applyGenerationEvent(current, event));
        if (event.status === "queued" && !order.includes(event.nodeId)) order.push(event.nodeId);
        if (event.status === "failed") {
          finished.set(event.nodeId, null);
          failed.set(event.nodeId, event.message ?? "");
        }
        if (event.status === "done" && (event.clips || !finished.has(event.nodeId))) {
          finished.set(event.nodeId, event.clips ?? null);
          failed.delete(event.nodeId);
        }
        if (event.status === "done" || event.status === "failed") onProgress?.(finished.size, order.length);
        land(scenesToLand(order, finished, applied));
      }
    }
  };

  const run = async (
    start: (signal: AbortSignal) => Promise<{ jobId: string; showStatus: boolean } | null>,
    onProgress?: GenerateOptions["onProgress"]
  ): Promise<GenerationOutcome | null> => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    try {
      const job = await start(controller.signal);
      if (!job) return null;
      if (job.showStatus) setRunning(true);
      return await follow(job.jobId, controller.signal, job.showStatus, onProgress);
    } catch (error) {
      if (controller.signal.aborted) return null;
      const message = error instanceof Error ? error.message : copy.generateFailed;
      toastManager.add({ type: "error", title: copy.generateFailed, description: message });
      setStatuses((current) => failUnfinished(current, message));
      return null;
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        setRunning(false);
        setPending(new Set());
        setStatuses((current) => failUnfinished(current, copy.generateFailed));
      }
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: catches up once per project; `run` reads refs.
  useEffect(() => {
    void run(async (signal) => {
      const response = await fetch(base, { signal });
      if (!response.ok) return null;
      const job = (await response.json()) as { jobId: string; finished: boolean };
      return { jobId: job.jobId, showStatus: !job.finished };
    });
    return () => abort.current?.abort();
  }, [base]);

  const generate = async (
    board: Board,
    nodeIds?: string[],
    { beatSync, project: toSave, onProgress }: GenerateOptions = {}
  ): Promise<GenerationOutcome | null> => {
    if (generating.current) return null;
    generating.current = true;
    const targets = nodeIds ?? board.nodes.map((node) => node.id);
    setStatuses((current) => ({
      ...current,
      ...Object.fromEntries(targets.map((id): [string, NodeGeneration] => [id, { status: "queued" }])),
    }));
    try {
      return await run(async (signal) => {
        await saveProject(toSave ?? projectRef.current);
        const started = await fetch(base, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ board, ...(nodeIds ? { nodeIds } : {}), ...(beatSync ? { beatSync } : {}) }),
          signal,
        });
        // Already generating (another window, or a stream this one lost): follow that job instead.
        if (started.status === 409) {
          const latest = await fetch(base, { signal });
          if (!latest.ok) throw new Error(await errorMessage(started));
          const job = (await latest.json()) as { jobId: string; finished: boolean };
          return { jobId: job.jobId, showStatus: true };
        }
        if (!started.ok) throw new Error(await errorMessage(started));
        const { jobId } = (await started.json()) as { jobId: string };
        return { jobId, showStatus: true };
      }, onProgress);
    } finally {
      generating.current = false;
    }
  };

  const stop = async () => {
    const response = await fetch(base, { method: "DELETE" }).catch(() => null);
    // 404: it ended on its own meanwhile.
    if (response && !response.ok && response.status !== 404) {
      toastManager.add({ type: "error", title: copy.stopFailed, description: await errorMessage(response) });
    }
  };

  return { statuses, pending, running, generate, stop };
}
