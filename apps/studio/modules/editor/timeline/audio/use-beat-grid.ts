"use client";

import { type BeatGrid, beatsFilePath, parseBeatGrid } from "@coss/vaunt-engine/audio/beat-analysis";
import { useEffect, useState } from "react";
import { projectFileUrl } from "../../audio/project-file-url";

const cache = new Map<string, Promise<BeatGrid | null>>();

/**
 * Cached per URL, so a clip's waveform ticks and the inspector share one fetch. The file route analyses the
 * music the first time it's asked, so the first fetch of an older import can take a second or two.
 */
export function loadBeatGrid(url: string): Promise<BeatGrid | null> {
  const cached = cache.get(url);
  if (cached) return cached;
  const pending = fetch(url)
    .then((response) => (response.ok ? response.json() : null))
    .then(parseBeatGrid)
    .catch(() => null);
  cache.set(url, pending);
  return pending;
}

export type BeatGridState = { status: "loading" } | { status: "ready"; grid: BeatGrid } | { status: "none" };

/** The beat grid beside a music file; skipped (`none`) when `enabled` is false, as for sound effects. */
export function useBeatGrid(projectId: string, file: string, enabled = true): BeatGridState {
  const url = projectFileUrl(projectId, beatsFilePath(file));
  const [loaded, setLoaded] = useState<{ url: string; grid: BeatGrid | null } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void loadBeatGrid(url).then((grid) => {
      if (live) setLoaded({ url, grid });
    });
    return () => {
      live = false;
    };
  }, [url, enabled]);
  if (!enabled) return { status: "none" };
  if (loaded?.url !== url) return { status: "loading" };
  return loaded.grid ? { status: "ready", grid: loaded.grid } : { status: "none" };
}
