"use client";

import { toastManager } from "@coss/ui/components/toast";
import type { BragToolInput } from "@coss/vaunt-engine/ai/agent-chat";
import {
  type BragDeps,
  type BragEvent,
  type BragMusic,
  type BragRequest,
  type BragStep,
  runBrag,
} from "@coss/vaunt-engine/ai/brag";
import type { BragDraftEvent } from "@coss/vaunt-engine/ai/brag-draft";
import { beatsFilePath } from "@coss/vaunt-engine/audio/beat-analysis";
import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { useEffect, useRef, useState } from "react";
import { projectFileUrl } from "../audio/project-file-url";
import { loadBeatGrid } from "../timeline/audio/use-beat-grid";
import type { EditorState } from "../use-editor-state";
import type { BoardGeneration } from "./use-board-generation";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.storyboard.brag;

export type BragProgress = {
  step: BragStep;
  /** Whether the run has music, so the second step says what it does. */
  music: boolean;
  recording: { done: number; total: number } | null;
};

export type BragRun = {
  /** Null when no brag run is going. */
  progress: BragProgress | null;
  /** The Director is drafting the board, which the empty storyboard shows with its drafting ripple. */
  drafting: boolean;
  start: (request: BragRequest) => void;
  /** The agent's `makeBragVideo`: music named by its file, found among the project's audio. */
  startFromAgent: (input: BragToolInput) => void;
  stop: () => void;
};

/** The music clip already in the project that plays `file`, as brag music; null when there's none. */
export function bragMusicFromProject(project: Project, file: string): BragMusic | null {
  for (const track of project.audioTracks) {
    const clip = track.clips.find((candidate) => candidate.file === file);
    if (clip) return { file: clip.file, name: clip.name, fileDuration: clip.fileDuration };
  }
  return null;
}

/** Reads the brag route's newline-delimited events until the board (or the reason there isn't one) arrives. */
async function fetchDraft(
  projectId: string,
  body: object,
  signal?: AbortSignal
): Promise<{ board: Extract<BragDraftEvent, { type: "board" }>["board"]; rationale: string }> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/brag`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok || !response.body) {
    const error = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof error?.error === "string" ? error.error : response.statusText);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as BragDraftEvent;
      if (event.type === "board") return { board: event.board, rationale: event.rationale };
      if (event.type === "error") throw new Error(event.message);
    }
  }
  throw new Error(copy.failed);
}

/**
 * Runs the brag pipeline (`runBrag`) in the editor: the draft comes from the brag route, recording goes through the
 * board's generation (so its placeholders, statuses and Stop work as usual), and every change lands as an edit of
 * its own that ⌘Z undoes and autosave writes. One run at a time.
 */
export function useBragRun(editor: EditorState, generation: BoardGeneration): BragRun {
  const [progress, setProgress] = useState<BragProgress | null>(null);
  const controller = useRef<AbortController | null>(null);
  const step = useRef<BragStep | null>(null);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const generationRef = useRef(generation);
  generationRef.current = generation;
  const projectId = editor.project.id;

  useEffect(() => () => controller.current?.abort(), []);

  const start = (request: BragRequest) => {
    if (controller.current) return;
    if (generationRef.current.running) {
      toastManager.add({ type: "info", title: copy.busy });
      return;
    }
    const current = new AbortController();
    controller.current = current;
    const music = request.music !== undefined;
    const onEvent = (event: BragEvent) => {
      if (event.type === "step") {
        step.current = event.step;
        setProgress({ step: event.step, music, recording: null });
      } else if (event.type === "recording") {
        setProgress((value) => value && { ...value, recording: { done: event.done, total: event.total } });
      }
    };
    const deps: BragDeps = {
      signal: current.signal,
      project: () => editorRef.current.current(),
      beatGrid: (file) => loadBeatGrid(projectFileUrl(projectId, beatsFilePath(file))),
      draft: ({ signal, ...body }) => fetchDraft(projectId, body, signal),
      edit: (_step, update, options) => editorRef.current.editProject(update, options).applied,
      record: async (input, onProgress) => {
        const outcome = await generationRef.current.generate(input.board, undefined, {
          ...(input.beatSync ? { beatSync: input.beatSync } : {}),
          project: editorRef.current.current(),
          onProgress,
        });
        if (!outcome) throw new Error(copy.failed);
        return outcome;
      },
    };
    void runBrag(request, onEvent, deps)
      .then((outcome) => {
        if (outcome.status === "finished") {
          toastManager.add(
            outcome.failed.length > 0
              ? {
                  type: "warning",
                  title: copy.finished,
                  description: copy.finishedWithFailures(outcome.failed.length),
                }
              : { type: "success", title: copy.finished }
          );
        } else if (outcome.status === "stopped") {
          toastManager.add({ type: "info", title: copy.stopped, description: copy.stoppedHint });
        } else {
          toastManager.add({ type: "error", title: copy.failed, description: outcome.message });
        }
      })
      .finally(() => {
        if (controller.current === current) controller.current = null;
        step.current = null;
        setProgress(null);
      });
  };

  return {
    progress,
    drafting: progress?.step === "drafting",
    start,
    startFromAgent: ({ musicFile, ...rest }) => {
      const music = musicFile ? bragMusicFromProject(editorRef.current.current(), musicFile) : null;
      if (musicFile && !music) toastManager.add({ type: "info", title: copy.musicMissing });
      start({ ...rest, ...(music ? { music } : {}) });
    },
    stop: () => {
      controller.current?.abort();
      // Recording runs as the board's generation job, which has its own Stop.
      if (step.current === "recording") void generationRef.current.stop();
    },
  };
}
