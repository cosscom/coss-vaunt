import type { RecordingManifest } from "@coss/vaunt-engine/recording/recording-manifest";
import type { FocusSource } from "@coss/vaunt-engine/stage/cursor-focus";
import { type CursorTrack, createCursorTrack } from "@coss/vaunt-engine/stage/cursor-track";

export type LoadedCursorTrack = { track: CursorTrack; viewport: RecordingManifest["viewport"] };

const tracks = new WeakMap<RecordingManifest, LoadedCursorTrack | null>();
const focusSources = new WeakMap<RecordingManifest, FocusSource | null>();

/** A take's cursor path, read once per manifest; null for recordings that have none. */
export function cursorTrackOf(manifest: RecordingManifest): LoadedCursorTrack | null {
  if (!tracks.has(manifest)) {
    const track = createCursorTrack(manifest.cursor, manifest.fps);
    tracks.set(manifest, track ? { track, viewport: manifest.viewport } : null);
  }
  return tracks.get(manifest) ?? null;
}

/**
 * What a close-up or blur that follows a take reads: its attention track, with the cursor behind it for takes
 * recorded before there was one. Null when the take has neither, e.g. typing only into a page with no cursor.
 */
export function focusSourceOf(manifest: RecordingManifest): FocusSource | null {
  if (!focusSources.has(manifest)) {
    const cursor = manifest.cursor ?? [];
    const attention = manifest.attention?.some(Boolean) ? manifest.attention : null;
    const elements = manifest.elements ?? null;
    const usable = attention || elements || cursor.some((sample) => sample.visible);
    focusSources.set(
      manifest,
      usable ? { fps: manifest.fps, viewport: manifest.viewport, cursor, attention, elements } : null
    );
  }
  return focusSources.get(manifest) ?? null;
}
