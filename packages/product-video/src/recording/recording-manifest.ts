export type Rect = { x: number; y: number; width: number; height: number };

export type CursorSample = { x: number; y: number; pressed: boolean; visible: boolean };

/** Where the viewer's eye belongs on a frame, and what put it there; see `attention-track.ts`. */
export type AttentionSample = { x: number; y: number; source: "caret" | "element" | "cursor" };

/**
 * Written as `manifest.json` beside a recording's frames, at
 * `.studio/<projectId>/recordings/<clipId>/<captureHash>/`. Frames are `frames/<6-digit index>.png`,
 * `viewport × dpr` pixels; every coordinate here is in CSS pixels of the viewport.
 */
export type RecordingManifest = {
  version: 1;
  clipId: string;
  /** Hash of the fields that affect what gets captured; camera, text and audio edits don't change it. */
  captureHash: string;
  theme: "light" | "dark";
  fps: number;
  frameCount: number;
  viewport: { width: number; height: number };
  dpr: number;
  /** One sample per frame. */
  cursor: CursorSample[];
  /** The clip's `focus` selector resolved per frame, or null where it isn't on screen. */
  focus: Array<Rect | null>;
  /**
   * One per frame: the caret while typing, the clicked or focused element just after, else the moving cursor,
   * for the close-up and blur to follow. Null until something draws the eye. Derived from the capture, so it isn't
   * in the capture hash; absent on recordings made before the recorder logged it, which follow the cursor instead.
   */
  attention?: Array<AttentionSample | null>;
  /**
   * Elements a clip isolates (see `isolateSchema`), by selector: measured alongside the frames, or afterwards by
   * a replay without screenshots, so they aren't in the capture hash. Absent until something was isolated.
   */
  elements?: Record<string, RecordedElement>;
  /** Smaller frames for smooth playback in the editor, at `proxy/<6-digit index>.webp`. */
  proxy: { dpr: number } | null;
  /** One H.264 file at viewport size and the recording's fps, frame N at N/fps, for playback and scrubbing; absent on older recordings until backfilled. */
  video?: { file: string; width: number; height: number } | null;
};

/** One selector measured on every frame of a take. */
export type RecordedElement = {
  /** Null where it isn't on screen. */
  rects: Array<Rect | null>;
  /** Its top-left corner radius in CSS px, where it first shows; 0 when it never does. */
  radius: number;
};

export const RECORDING_MANIFEST_FILE = "manifest.json";
export const RECORDING_VIDEO_FILE = "proxy.mp4";

export function frameFileName(frame: number, extension: "png" | "webp" = "png"): string {
  return `${String(frame).padStart(6, "0")}.${extension}`;
}

/** Project-relative folder of one recording, as served by the studio's file route. */
export function recordingDirectory(clipId: string, captureHash: string): string {
  return `recordings/${clipId}/${captureHash}`;
}
