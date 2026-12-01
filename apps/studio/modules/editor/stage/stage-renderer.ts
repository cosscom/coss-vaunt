import {
  devicePoint,
  type LayerGeometry,
  layerGeometry,
  projectToFrame,
} from "@coss/vaunt-engine/stage/camera-projection";
import { deviceWorldSize } from "@coss/vaunt-engine/stage/camera-rig";
import { type ClipLayer, resolveClipLayers } from "@coss/vaunt-engine/stage/clip-layers";
import type { FocusSource } from "@coss/vaunt-engine/stage/cursor-focus";
import { cursorPlaneLayout } from "@coss/vaunt-engine/stage/cursor-plane-layout";
import { cursorFrameAt } from "@coss/vaunt-engine/stage/cursor-track";
import { depthOfFieldParams } from "@coss/vaunt-engine/stage/depth-of-field";
import {
  frameIndexAt,
  motionBlurSamples,
  type ResolvedLook,
  resolveLook,
  shutterOffsets,
  subPixelJitter,
} from "@coss/vaunt-engine/stage/film-look";
import { isolateFrameAt, isolatePlane } from "@coss/vaunt-engine/stage/isolate";
import { resolveBlurSettings } from "@coss/vaunt-engine/storyboard/blur-settings";
import { resolveCursorSettings } from "@coss/vaunt-engine/storyboard/cursor-settings";
import type { Clip, Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { type ActiveClip, activeClipsAt, mediaTime } from "@coss/vaunt-engine/storyboard/track-resolution";
import { Matrix4, WebGLRenderer, type WebGLRenderTarget } from "three";
import { type ClipView, type ClipViewInput, createClipView } from "./clip-view";
import { cursorTrackOf, focusSourceOf } from "./cursor-tracks";
import { createDepthOfField, type DepthOfField } from "./depth-of-field";
import { createFilmLook, type FilmLook } from "./film-look";
import { createFrameSourcePool } from "./frame-sources/frame-source-pool";
import { recordingFrameAt } from "./frame-sources/recording-frame-source";
import { ISOLATE_LAYER } from "./isolate-view";
import { createStageBackground } from "./stage-background";
import { STAGE_COPY } from "./stage-copy";

/** Motion blur samples are counted against a frame this tall, so preview and export take the same. */
const REFERENCE_FRAME_HEIGHT = 1080;
const CORNERS = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;

export type StageRenderer = {
  setProject: (project: Project) => void;
  /** Reloads every clip's media: recordings, imports, images and cursor paths. */
  refreshMedia: () => void;
  setSize: (width: number, height: number, pixelRatio: number) => void;
  /** The output frame rate, which sets the shutter and grain frames; defaults to the project's. */
  setFrameRate: (fps: number | null) => void;
  /** Export: loads every visible clip's media for `time` at full quality; draw with `render(time, false)` once it resolves. */
  prepare: (time: number) => Promise<void>;
  /** Draws the composition at `time`; `playing` lets video sources run instead of seeking. */
  render: (time: number, playing: boolean) => void;
  /** A recording clip's cursor and attention paths, once loaded, for guides that follow them. */
  focusFor: (clipId: string) => FocusSource | null;
  /** Where a clip drawn by the last render sits, for overlays and canvas tools; null when it wasn't drawn. */
  layerGeometry: (clipId: string) => LayerGeometry | null;
  dispose: () => void;
};

/**
 * The three.js half of the composition: background, then each visible clip with its own camera,
 * bottom track first, and depth of field from the topmost clip that has it on. Renders only when asked.
 */
export function createStageRenderer({
  canvas,
  onInvalidate,
  forExport = false,
}: {
  canvas: HTMLCanvasElement;
  /** A frame source has a new frame to show while paused. */
  onInvalidate: () => void;
  /** Rendering an export: keeps each drawn frame for the screenshot and never swaps sources mid-render. */
  forExport?: boolean;
}): StageRenderer {
  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: "high-performance",
    preserveDrawingBuffer: forExport,
  });
  renderer.autoClear = false;
  const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();

  const background = createStageBackground(renderer);

  let project: Project | null = null;
  let frame = { width: 1, height: 1 };
  let pixelRatio = 1;
  let layers: ClipLayer[] = [];
  const geometries = new Map<string, LayerGeometry>();
  const views = new Map<string, ClipView>();
  const sources = createFrameSourcePool({
    maxAnisotropy,
    placeholderLabel: STAGE_COPY.notRecorded,
    onFrame: onInvalidate,
    upgrade: !forExport,
  });
  let depthOfField: DepthOfField | null = null;
  let filmLook: FilmLook | null = null;
  let look: ResolvedLook | null = null;
  let frameRate: number | null = null;
  let disposed = false;

  const cursorTrack = (clipId: string) => {
    const recording = sources.recordingFor(clipId);
    return recording ? cursorTrackOf(recording.manifest) : null;
  };
  const focusSource = (clipId: string) => {
    const recording = sources.recordingFor(clipId);
    return recording ? focusSourceOf(recording.manifest) : null;
  };

  const cursorFor = (clip: Clip, localTime: number): ClipViewInput["cursor"] => {
    const settings = resolveCursorSettings(clip);
    const loaded = settings?.visible ? cursorTrack(clip.id) : null;
    const pointer = loaded && cursorFrameAt(loaded.track, mediaTime(clip, localTime));
    if (!settings || !loaded || !pointer) return null;
    return { layout: cursorPlaneLayout(pointer, settings, loaded.viewport), style: settings.style };
  };

  /**
   * The clip's isolated element at `localTime`, cut from the media frame on screen at `mediaLocal` (the frame's
   * own time: motion blur's sub-frames move the element, never its pixels).
   */
  const isolateFor = (clip: Clip, localTime: number, mediaLocal: number): ClipViewInput["isolate"] => {
    if (!clip.isolate) return null;
    const recording = sources.recordingFor(clip.id);
    if (!recording) return null;
    const { manifest } = recording;
    const frameIndex = recordingFrameAt(mediaTime(clip, mediaLocal), manifest.fps, manifest.frameCount);
    const isolate = isolateFrameAt(clip, manifest, localTime, frameIndex);
    if (!isolate) return null;
    return {
      frame: isolate,
      plane: isolatePlane(isolate, manifest.viewport, deviceWorldSize(manifest.viewport)),
    };
  };

  const drawComposite = () => {
    background.draw();
    if (look && filmLook) filmLook.clearCoverage();
    for (const layer of layers) {
      const view = views.get(layer.active.clip.id);
      if (!view) continue;
      renderer.clearDepth();
      renderer.render(view.scene, view.camera);
    }
  };

  const ensureDepthOfField = () => {
    if (depthOfField) return depthOfField;
    depthOfField = createDepthOfField(renderer, drawComposite);
    depthOfField.setSize(frame.width, frame.height, pixelRatio);
    return depthOfField;
  };

  const ensureFilmLook = () => {
    if (filmLook) return filmLook;
    filmLook = createFilmLook(renderer);
    filmLook.setSize(frame.width, frame.height, pixelRatio);
    return filmLook;
  };

  /**
   * Resolves the layers visible at `time` and poses their views. `media` is what's on screen at the frame's
   * own time: sub-frames keep its clips and their media frames, moving only cameras, devices and cursors.
   */
  const poseLayers = (time: number, media: ActiveClip[], playing: boolean | null) => {
    if (!project) return;
    let active = media;
    if (playing === null) {
      const moved = new Map(activeClipsAt(project, time).map((entry) => [entry.clip.id, entry]));
      active = media.map((entry) => moved.get(entry.clip.id) ?? entry);
    }
    layers = resolveClipLayers(active, {
      frame,
      deviceFor: (clipId) => {
        const size = sources.get(clipId)?.size;
        return size ? deviceWorldSize(size) : null;
      },
      focusFor: focusSource,
    });
    if (playing !== null) sources.idleExcept(new Set(layers.map((layer) => layer.active.clip.id)));
    geometries.clear();

    for (const layer of layers) {
      const clip = layer.active.clip;
      const source = sources.get(clip.id);
      if (!source) continue;
      if (playing !== null) source.show(mediaTime(clip, layer.active.localTime), playing);
      let view = views.get(clip.id);
      if (!view) {
        view = createClipView({ maxAnisotropy });
        views.set(clip.id, view);
      }
      const geometry = layerGeometry(layer.view, layer, deviceWorldSize(source.size), frame);
      geometries.set(clip.id, geometry);
      view.update({
        ...geometry,
        texture: source.texture,
        opacity: layer.opacity,
        blur: layer.blur,
        settings: project.settings,
        cursor: cursorFor(clip, layer.active.localTime),
        isolate: isolateFor(
          clip,
          layer.active.localTime,
          media.find((entry) => entry.clip.id === clip.id)?.localTime ?? layer.active.localTime
        ),
      });
    }
  };

  /** Shifts every posed camera's picture by a fraction of a pixel, for sub-frames that smooth edges. */
  const jitterViews = (index: number) => {
    const [x, y] = subPixelJitter(index);
    const shift = new Matrix4().makeTranslation(
      (2 * x) / (frame.width * pixelRatio),
      (2 * y) / (frame.height * pixelRatio),
      0
    );
    for (const layer of layers) {
      const camera = views.get(layer.active.clip.id)?.camera;
      if (!camera) continue;
      camera.projectionMatrix.premultiply(shift);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    }
  };

  /** Where each posed device's corners land in the frame, by clip. */
  const deviceCorners = () =>
    new Map(
      [...geometries].map(([clipId, geometry]) => [
        clipId,
        CORNERS.map(([x, y]) => projectToFrame(geometry, devicePoint(geometry, x, y))),
      ])
    );

  /** Draws the posed layers to `target` (null is the canvas), through depth of field when a clip has it on. */
  /** Isolated elements and the cursors riding them, over everything drawn so far and never through its blur. */
  const drawIsolated = (target: WebGLRenderTarget | null) => {
    let drawn = false;
    for (const layer of layers) {
      const view = views.get(layer.active.clip.id);
      if (!view?.isolating()) continue;
      if (!drawn) renderer.setRenderTarget(target);
      drawn = true;
      const mask = view.camera.layers.mask;
      view.camera.layers.set(ISOLATE_LAYER);
      renderer.clearDepth();
      renderer.render(view.scene, view.camera);
      view.camera.layers.mask = mask;
    }
  };

  const drawLayers = (target: WebGLRenderTarget | null) => {
    const focused = layers.findLast(
      (layer) => layer.view.blur > 0 && resolveBlurSettings(layer.active.clip).enabled
    );
    const focusedView = focused ? views.get(focused.active.clip.id) : undefined;
    const focusedGeometry = focused ? geometries.get(focused.active.clip.id) : undefined;
    if (!focused || !focusedView || !focusedGeometry) {
      renderer.setRenderTarget(target);
      drawComposite();
      drawIsolated(target);
      return;
    }
    ensureDepthOfField().render(
      focusedView,
      depthOfFieldParams(resolveBlurSettings(focused.active.clip), focused.view, focusedGeometry),
      target
    );
    drawIsolated(target);
  };

  /**
   * Motion blur averages sub-frames across the shutter, but only while paused or exporting, and only when
   * something moves across it: a still frame or a playing preview draws once.
   */
  const shutterFor = (
    current: ResolvedLook,
    time: number,
    media: ActiveClip[],
    fps: number,
    playing: boolean
  ) => {
    if (playing || current.shutter <= 0) return [0];
    const open = current.shutter / fps;
    poseLayers(time - open / 2, media, null);
    const opening = deviceCorners();
    poseLayers(time + open / 2, media, null);
    const closing = deviceCorners();
    poseLayers(time, media, null);
    let travel = 0;
    for (const [clipId, corners] of closing) {
      const from = opening.get(clipId);
      corners.forEach((corner, index) => {
        const start = from?.[index];
        if (!start || corner.depth <= 0 || start.depth <= 0) return;
        travel = Math.max(travel, Math.hypot(corner.x - start.x, corner.y - start.y));
      });
    }
    const samples = motionBlurSamples((travel / frame.height) * REFERENCE_FRAME_HEIGHT);
    return shutterOffsets(current.shutterAngle, fps, samples);
  };

  return {
    setProject(next) {
      project = next;
      sources.sync(next);
      const live = new Set(next.videoTracks.flatMap((track) => track.clips.map((clip) => clip.id)));
      for (const [clipId, view] of views) {
        if (live.has(clipId)) continue;
        view.dispose();
        views.delete(clipId);
      }
      background.update(next.settings.background, frame);
    },
    focusFor: focusSource,
    async prepare(time) {
      if (!project) return;
      const videos = activeClipsAt(project, time).filter((entry) => entry.clip.source.kind !== "text");
      await Promise.all(
        videos.map(({ clip, localTime }) => sources.prepare(clip.id, mediaTime(clip, localTime)))
      );
    },
    refreshMedia() {
      if (!project) return;
      sources.refresh(project);
    },
    setSize(width, height, ratio) {
      frame = { width: Math.max(1, width), height: Math.max(1, height) };
      pixelRatio = ratio;
      renderer.setPixelRatio(ratio);
      renderer.setSize(frame.width, frame.height, false);
      depthOfField?.setSize(frame.width, frame.height, ratio);
      filmLook?.setSize(frame.width, frame.height, ratio);
      if (project) background.update(project.settings.background, frame);
    },
    setFrameRate(fps) {
      frameRate = fps;
    },
    render(time, playing) {
      if (!project || disposed) return;
      const media = activeClipsAt(project, time);
      poseLayers(time, media, playing);
      look = resolveLook(project.settings.look);
      if (!look) {
        drawLayers(null);
        return;
      }

      // Every look input is the project and the frame's time, so a scrubbed frame matches its export.
      const fps = frameRate ?? project.settings.fps;
      const offsets = shutterFor(look, time, media, fps, playing);
      ensureFilmLook().render(look, frameIndexAt(time, fps), offsets.length, (index, target, jitter) => {
        if (offsets.length > 1) poseLayers(time + (offsets[index] ?? 0), media, null);
        if (jitter) jitterViews(index);
        drawLayers(target);
      });
      // Overlays and canvas tools read the frame's own pose, not the shutter's last sub-frame.
      if (offsets.length > 1) poseLayers(time, media, null);
    },
    layerGeometry: (clipId) => geometries.get(clipId) ?? null,
    dispose() {
      disposed = true;
      sources.dispose();
      for (const view of views.values()) view.dispose();
      views.clear();
      depthOfField?.dispose();
      filmLook?.dispose();
      background.dispose();
      renderer.dispose();
    },
  };
}
