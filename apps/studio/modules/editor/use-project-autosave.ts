"use client";

import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { useEffect, useRef, useState } from "react";
import { type ProjectSaver, StaleProjectError } from "./project-save-queue";

export type SaveStatus = "saved" | "saving" | "error";

export function useProjectAutosave(project: Project, save: ProjectSaver, delayMs = 500): SaveStatus {
  const [status, setStatus] = useState<SaveStatus>("saved");
  const lastSaved = useRef(project);

  useEffect(() => {
    if (project === lastSaved.current) return;
    setStatus("saving");
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        await save(project);
        lastSaved.current = project;
        if (!cancelled) setStatus("saved");
      } catch (error) {
        // A stale copy is reloading; it isn't a failed save to show.
        if (!cancelled && !(error instanceof StaleProjectError)) setStatus("error");
      }
    }, delayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [project, save, delayMs]);

  return status;
}
