"use client";

import { toastManager } from "@coss/ui/components/toast";
import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { createContext, useContext } from "react";
import { saveProjectAction } from "@/modules/projects/project-actions";
import { STUDIO_COPY } from "@/modules/studio-copy";

let queue: Promise<unknown> = Promise.resolve();

/** A save refused because the project on disk is newer than the copy this editor holds. */
export class StaleProjectError extends Error {
  constructor() {
    super(STUDIO_COPY.editor.staleProject);
  }
}

export type ProjectSaver = (project: Project) => Promise<void>;

/**
 * One editor's saves, one at a time and in call order, so an earlier save can't land after a later one. Each save
 * names the version it was based on, starting from the one the editor loaded, and the server refuses it when the
 * file has moved on (another window saved, or a hot reload put an older copy back in this one). Rather than write
 * over the newer project, the editor stops saving and `onStale` loads the latest.
 */
export function createProjectSaver(loadedAt: string, onStale: () => void): ProjectSaver {
  let base = loadedAt;
  let stale = false;
  return (project) => {
    const save = queue.then(async () => {
      if (stale) throw new StaleProjectError();
      const result = await saveProjectAction({ project, base });
      if ("stale" in result) {
        stale = true;
        onStale();
        throw new StaleProjectError();
      }
      base = result.updatedAt;
    });
    queue = save.catch(() => undefined);
    return save;
  };
}

/** Says why, then reloads the page, which opens the project as it is on disk. */
export function reloadStaleProject(): void {
  toastManager.add({ type: "info", title: STUDIO_COPY.editor.staleProject });
  window.location.reload();
}

export const ProjectSaverContext = createContext<ProjectSaver | null>(null);

/** The open editor's saver; recording and generation read the project from disk, so they save through it first. */
export function useProjectSaver(): ProjectSaver {
  const saver = useContext(ProjectSaverContext);
  if (!saver) throw new Error("useProjectSaver needs the editor's ProjectSaverContext");
  return saver;
}
