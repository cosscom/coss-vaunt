"use client";

import { ContextMenu, ContextMenuTrigger } from "@coss/ui/components/context-menu";
import { PROPERTY_KEYS } from "@coss/vaunt-engine/storyboard/property-specs";
import { frameTolerance } from "@coss/vaunt-engine/storyboard/storyboard-edits";
import type { VideoTrack } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { projectDuration } from "@coss/vaunt-engine/storyboard/track-resolution";
import type * as React from "react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { ASSET_DRAG_TYPE, parseAssetDrag } from "../assets/asset-drag";
import { mediaFilesFromDrop } from "../media/clipboard-media";
import type { PlaybackClock } from "../player/playback-clock";
import type { GenerationPlaceholder } from "../storyboard/generation-placeholders";
import type { EditorState } from "../use-editor-state";
import { AudioTracks } from "./audio/audio-tracks";
import { NewVideoTrackRow } from "./new-video-track-row";
import { TimelineScrollFades } from "./scroll-fades";
import { TimelineContextMenu, type TimelineMenuTarget } from "./timeline-context-menu";
import {
  CONTENT_PADDING_PX,
  MIN_VISIBLE_SECONDS,
  RULER_HEIGHT_PX,
  TAIL_SECONDS,
  VIDEO_TRACK_HEIGHT_PX,
} from "./timeline-metrics";
import { RulerPlayheadHead, TimelinePlayhead } from "./timeline-playhead";
import { TimelineRuler } from "./timeline-ruler";
import {
  clampPxPerSecond,
  DEFAULT_PX_PER_SECOND,
  fitPxPerSecond,
  pinchZoomFactor,
  wheelZoomFactor,
  zoomAroundPointer,
  zoomTimeline,
} from "./timeline-scale";
import { TimelineTransport } from "./timeline-transport";
import { DeleteTrackDialog, RenameTrackDialog } from "./track-dialogs";
import {
  TRACK_HEADER_MAX_WIDTH_PX,
  TRACK_HEADER_MIN_WIDTH_PX,
  TrackHeaderWidthContext,
  useTrackHeaderWidthState,
} from "./track-header-width";
import { useTrackHeights } from "./track-heights";
import { TrackResizeHandle } from "./track-resize-handle";
import { useTimelineGestures } from "./use-timeline-gestures";
import { VideoTrackRow } from "./video-track-row";
import { STUDIO_COPY } from "@/modules/studio-copy";

const NO_SHIFTS: ReadonlyMap<string, number> = new Map();

export type TimelineHandle = { zoom: (direction: "in" | "out" | "fit") => void };

type TimelinePanelProps = {
  editor: EditorState;
  clock: PlaybackClock;
  /** Scenes still generating, drawn where their clips will land. */
  placeholders?: readonly GenerationPlaceholder[];
  /** How much later to draw clips that make room for the placeholders, by id (see `generationLayout`). */
  shifts?: ReadonlyMap<string, number>;
  /** The height the timeline needs to show all of itself (transport, ruler and every row), as it changes. */
  onContentHeight?: (height: number) => void;
  ref?: React.Ref<TimelineHandle>;
};

type SafariGestureEvent = Event & { scale: number; clientX: number };

function useElementWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function menuTargetFrom(element: Element | null, time: number): TimelineMenuTarget {
  const source = element?.closest<HTMLElement>("[data-menu]");
  const data = source?.dataset ?? {};
  const trackIndex = Number(data.trackIndex);
  const key = PROPERTY_KEYS.find((candidate) => candidate === data.key);
  switch (data.menu) {
    case "clip":
    case "transition":
      return data.clipId ? { kind: data.menu, clipId: data.clipId } : { kind: "empty", time };
    case "keyframe":
      return data.clipId && key && data.keyframeId
        ? { kind: "keyframe", clipId: data.clipId, key, keyframeId: data.keyframeId }
        : { kind: "empty", time };
    case "lane":
      return data.clipId && key ? { kind: "lane", clipId: data.clipId, key } : { kind: "empty", time };
    case "track":
      return { kind: "track", trackIndex };
    case "video-lane":
    case "audio-lane":
      return { kind: data.menu, trackIndex, time };
    default:
      return { kind: "empty", time };
  }
}

export function TimelinePanel({
  editor,
  clock,
  ref,
  onContentHeight,
  placeholders = [],
  shifts = NO_SHIFTS,
}: TimelinePanelProps): React.ReactElement {
  const { project, selection } = editor;
  const [pxPerSecond, setPxPerSecond] = useState(DEFAULT_PX_PER_SECOND);
  const trackHeights = useTrackHeights();
  const headerColumn = useTrackHeaderWidthState();
  const headerWidth = headerColumn.width;
  const [collapsedTracks, setCollapsedTracks] = useState<ReadonlySet<string>>(new Set());
  const [menuTarget, setMenuTarget] = useState<TimelineMenuTarget | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const importTarget = useRef<{ time: number; trackIndex: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<number | null>(null);
  const zoomState = useRef({ pxPerSecond });
  zoomState.current.pxPerSecond = pxPerSecond;
  const viewportWidth = useElementWidth(scrollRef);
  const gestures = useTimelineGestures({ editor, clock, pxPerSecond, contentRef, bodyRef, headerWidth });

  const view = gestures.draft ?? project;
  const laneWidth = viewportWidth - headerWidth - CONTENT_PADDING_PX * 2;
  const visibleSeconds = Math.max(
    MIN_VISIBLE_SECONDS,
    Math.ceil(
      Math.max(
        projectDuration(view) + Math.max(0, ...shifts.values()),
        ...placeholders.map((p) => p.start + p.duration)
      ) + TAIL_SECONDS
    ),
    Math.floor(laneWidth / pxPerSecond)
  );
  const contentWidth = Math.max(
    visibleSeconds * pxPerSecond + CONTENT_PADDING_PX * 2,
    viewportWidth - headerWidth
  );
  const toX = (seconds: number) => CONTENT_PADDING_PX + seconds * pxPerSecond;

  const zoomAt = (clientX: number, factor: number) => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    const next = zoomAroundPointer({
      pxPerSecond: zoomState.current.pxPerSecond,
      scrollLeft: scroller.scrollLeft,
      pointerX: clientX - content.getBoundingClientRect().left,
      padding: CONTENT_PADDING_PX,
      factor,
    });
    zoomState.current.pxPerSecond = next.pxPerSecond;
    pendingScroll.current = next.scrollLeft;
    setPxPerSecond(next.pxPerSecond);
  };
  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  useLayoutEffect(() => {
    if (pendingScroll.current === null || !scrollRef.current) return;
    scrollRef.current.scrollLeft = pendingScroll.current;
    pendingScroll.current = null;
  });

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let gestureScale = 1;
    let pinching = false;
    // Zoom lands once a frame: a pinch sends several events a frame, and each one re-rendering the
    // timeline makes the zoom jitter.
    let factor = 1;
    let clientX = 0;
    let frame = 0;
    const queueZoom = (x: number, by: number) => {
      factor *= by;
      clientX = x;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const by = factor;
        factor = 1;
        if (by !== 1) zoomAtRef.current(clientX, by);
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      // WebKit reports a trackpad pinch as gesture events and, on some versions, as ⌃-wheel too.
      // Counting both doubled the zoom.
      if (pinching && event.ctrlKey) return;
      queueZoom(event.clientX, wheelZoomFactor(event.deltaY));
    };
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      pinching = true;
      gestureScale = 1;
    };
    const onGestureChange = (event: Event) => {
      const gesture = event as SafariGestureEvent;
      event.preventDefault();
      queueZoom(gesture.clientX, pinchZoomFactor(gesture.scale / gestureScale));
      gestureScale = gesture.scale;
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      pinching = false;
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    scroller.addEventListener("gesturestart", onGestureStart);
    scroller.addEventListener("gesturechange", onGestureChange);
    scroller.addEventListener("gestureend", onGestureEnd);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("gesturestart", onGestureStart);
      scroller.removeEventListener("gesturechange", onGestureChange);
      scroller.removeEventListener("gestureend", onGestureEnd);
    };
    // Subscribed once: re-subscribing on every render reset the pinch's starting scale mid-gesture,
    // so the next update zoomed by the whole pinch so far.
  }, []);

  const zoom = (direction: "in" | "out" | "fit") => {
    if (direction === "fit") {
      pendingScroll.current = 0;
      setPxPerSecond(fitPxPerSecond(projectDuration(project), laneWidth));
      return;
    }
    const scroller = scrollRef.current;
    const content = contentRef.current;
    const playheadX = content ? content.getBoundingClientRect().left + toX(clock.getState().time) : 0;
    const visible = scroller && content ? scroller.getBoundingClientRect() : null;
    const anchor =
      visible && playheadX > visible.left + headerWidth && playheadX < visible.right
        ? playheadX
        : (visible?.left ?? 0) + headerWidth;
    zoomAt(anchor, clampPxPerSecond(zoomTimeline(pxPerSecond, direction)) / pxPerSecond);
  };

  useImperativeHandle(ref, () => ({ zoom }));

  // Reports the transport plus the body's natural height, which doesn't depend on the panel's own height.
  const sectionRef = useRef<HTMLElement>(null);
  const reportHeight = useRef(onContentHeight);
  reportHeight.current = onContentHeight;
  useEffect(() => {
    const body = bodyRef.current;
    const section = sectionRef.current;
    if (!body || !section) return;
    const measure = () => {
      const transport =
        section.firstElementChild instanceof HTMLElement ? section.firstElementChild.offsetHeight : 0;
      reportHeight.current?.(transport + body.offsetHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  const openImport = (time: number, trackIndex: number) => {
    importTarget.current = { time, trackIndex };
    fileInputRef.current?.click();
  };

  const toggleLanes = (trackId: string) =>
    setCollapsedTracks((current) => {
      const next = new Set(current);
      if (!next.delete(trackId)) next.add(trackId);
      return next;
    });

  const selectedClipIds = new Set(selection.clipIds);
  const selectedKeyframeIds = new Set(selection.keyframes.map((keyframe) => keyframe.keyframeId));
  const primaryId = editor.primaryClip?.id ?? null;
  const hasClips = view.videoTracks.some((track) => track.clips.length > 0);
  /** An asset from the assets pane, or files from the desktop; `trackIndex` one above the top track adds one. */
  const dropMedia = (dataTransfer: DataTransfer, clientX: number, trackIndex: number) => {
    const asset = parseAssetDrag(dataTransfer.getData(ASSET_DRAG_TYPE), "video");
    const time = gestures.timeAt(clientX);
    if (asset?.kind === "video" && asset.recordingOf)
      void editor.placeTakeAt(asset.clip, asset.recordingOf, time, trackIndex);
    else if (asset?.kind === "video") editor.placeAssetAt(asset.clip, time, trackIndex);
    else void editor.importMediaAt(mediaFilesFromDrop(dataTransfer), time, trackIndex);
  };
  // Clips making room for a generating scene are drawn where they'll be once it lands; only the drawing moves.
  const drawn = (track: VideoTrack): VideoTrack =>
    shifts.size === 0 || !track.clips.some((clip) => shifts.has(clip.id))
      ? track
      : {
          ...track,
          clips: track.clips.map((clip) => ({ ...clip, start: clip.start + (shifts.get(clip.id) ?? 0) })),
        };
  const videoTracks = view.videoTracks
    .map((track, trackIndex) => ({ track: drawn(track), trackIndex }))
    .reverse();

  return (
    <section
      aria-label={STUDIO_COPY.timeline.label}
      className="flex h-full min-h-0 flex-col"
      ref={sectionRef}>
      <TimelineTransport
        clock={clock}
        onAddClip={editor.addClip}
        onAddTrack={editor.addTrack}
        onImportMedia={() => openImport(clock.getState().time, 0)}
        onImported={editor.insertImported}
        fps={project.settings.fps}
        onZoom={zoom}
        project={project}
        zoomPercent={Math.round((pxPerSecond / DEFAULT_PX_PER_SECOND) * 100)}
      />
      <input
        accept="video/*,image/*"
        className="hidden"
        data-testid="media-file-input"
        multiple
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          const target = importTarget.current;
          event.target.value = "";
          if (target) void editor.importMediaAt(files, target.time, target.trackIndex);
        }}
        ref={fileInputRef}
        type="file"
      />
      <TrackHeaderWidthContext value={headerWidth}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ContextMenu>
            <ContextMenuTrigger
              className="relative min-h-0 flex-1 overflow-auto overscroll-contain"
              onContextMenu={(event) => {
                const target = menuTargetFrom(
                  event.target instanceof Element ? event.target : null,
                  gestures.timeAt(event.clientX)
                );
                if (target.kind === "clip" && !selectedClipIds.has(target.clipId))
                  editor.selectClip(target.clipId);
                if (target.kind === "keyframe" && !selectedKeyframeIds.has(target.keyframeId)) {
                  editor.selectKeyframes(
                    [{ clipId: target.clipId, key: target.key, keyframeId: target.keyframeId }],
                    false
                  );
                }
                setMenuTarget(target);
              }}
              data-timeline-scroller=""
              ref={scrollRef}>
              <div className="relative" ref={bodyRef} style={{ width: headerWidth + contentWidth }}>
                <div
                  className="sticky top-0 z-30 flex border-b bg-background"
                  style={{ height: RULER_HEIGHT_PX }}>
                  <div
                    className="sticky left-0 z-10 shrink-0 border-e bg-background"
                    style={{ width: headerWidth }}
                  />
                  <div className="relative" ref={contentRef} style={{ width: contentWidth }}>
                    <TimelineRuler
                      onPointerDown={gestures.onRulerPointerDown}
                      pxPerSecond={pxPerSecond}
                      toX={toX}
                      visibleSeconds={visibleSeconds}
                    />
                    <RulerPlayheadHead clock={clock} onPointerDown={gestures.onRulerPointerDown} toX={toX} />
                  </div>
                </div>

                <TimelinePlayhead clock={clock} offset={headerWidth} scrollRef={scrollRef} toX={toX} />

                <NewVideoTrackRow
                  contentWidth={contentWidth}
                  left={toX(0)}
                  onDropFiles={(dataTransfer, clientX) =>
                    dropMedia(dataTransfer, clientX, project.videoTracks.length)
                  }
                  trackIndex={project.videoTracks.length}
                />
                {videoTracks.map(({ track, trackIndex }) => (
                  <VideoTrackRow
                    clock={clock}
                    contentWidth={contentWidth}
                    emptyHint={!hasClips && placeholders.length === 0 && trackIndex === 0}
                    placeholders={placeholders.filter((placeholder) => placeholder.trackIndex === trackIndex)}
                    height={trackHeights.heightOf(track.id, VIDEO_TRACK_HEIGHT_PX)}
                    key={track.id}
                    onResetHeight={() => trackHeights.resetHeight(track.id)}
                    onResize={(height) => trackHeights.setHeight(track.id, height)}
                    lanesOpen={!collapsedTracks.has(track.id)}
                    onSelectLane={editor.selectLane}
                    onShowLane={(key) => {
                      editor.showLane(key);
                      setCollapsedTracks((current) => {
                        const next = new Set(current);
                        next.delete(track.id);
                        return next;
                      });
                    }}
                    selectedLanes={editor.selectedLanes}
                    shownLanes={editor.shownLanes}
                    onClipPointerDown={(event, clip, mode) =>
                      gestures.onClipPointerDown(event, clip, trackIndex, mode)
                    }
                    onDropFiles={(dataTransfer, clientX) => dropMedia(dataTransfer, clientX, trackIndex)}
                    onMotionDrop={(clipId, drop) => {
                      editor.applyMotionPreset(clipId, drop.presetId, drop.placement);
                      setCollapsedTracks((current) => {
                        const next = new Set(current);
                        next.delete(track.id);
                        return next;
                      });
                    }}
                    onKeyframePointerDown={(event, clip, keyframe, key) =>
                      gestures.onKeyframePointerDown(event, clip, key, keyframe)
                    }
                    onMarqueePointerDown={gestures.onMarqueePointerDown}
                    onSelectClip={(clipId) => editor.selectClip(clipId)}
                    onSelectTransition={(clipId) => editor.selectClip(clipId, { transition: true })}
                    onToggleHidden={() => editor.setTrackHidden(trackIndex, !track.hidden)}
                    onToggleLocked={() => editor.setTrackLocked(trackIndex, !track.locked)}
                    onToggleLanes={() => toggleLanes(track.id)}
                    primaryClipId={primaryId}
                    pxPerSecond={pxPerSecond}
                    selectedClipIds={selectedClipIds}
                    keyframeTolerance={frameTolerance(project.settings.fps)}
                    selectedKeyframeIds={selectedKeyframeIds}
                    toX={toX}
                    track={track}
                    trackIndex={trackIndex}
                  />
                ))}
                <AudioTracks
                  clock={clock}
                  contentWidth={contentWidth}
                  editor={editor}
                  pxPerSecond={pxPerSecond}
                  toX={toX}
                  trackHeights={trackHeights}
                />
                {gestures.marquee ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute z-25 rounded-xs border border-info/64 bg-info/12"
                    data-testid="marquee"
                    style={gestures.marquee}
                  />
                ) : null}
              </div>
            </ContextMenuTrigger>
            <TimelineContextMenu
              clock={clock}
              editor={editor}
              onDeleteTrack={(trackIndex) => {
                if ((project.videoTracks[trackIndex]?.clips.length ?? 0) > 0) setDeleting(trackIndex);
                else editor.deleteTrack(trackIndex);
              }}
              onImportMedia={openImport}
              onRenameTrack={setRenaming}
              target={menuTarget}
            />
          </ContextMenu>
          <TimelineScrollFades
            content={bodyRef}
            left={headerWidth}
            scroller={scrollRef}
            top={RULER_HEIGHT_PX}
          />
          <TrackResizeHandle
            axis="x"
            className="z-35"
            label={STUDIO_COPY.timeline.resizeTrackHeaders}
            max={TRACK_HEADER_MAX_WIDTH_PX}
            min={TRACK_HEADER_MIN_WIDTH_PX}
            onReset={headerColumn.resetWidth}
            onResize={headerColumn.setWidth}
            style={{ left: headerWidth }}
            value={headerWidth}
          />
        </div>
      </TrackHeaderWidthContext>
      <RenameTrackDialog
        name={renaming === null ? "" : (project.videoTracks[renaming]?.name ?? "")}
        onOpenChange={(open) => !open && setRenaming(null)}
        onSubmit={(name) => {
          if (renaming !== null) editor.renameTrack(renaming, name);
          setRenaming(null);
        }}
        open={renaming !== null}
      />
      <DeleteTrackDialog
        clipCount={deleting === null ? 0 : (project.videoTracks[deleting]?.clips.length ?? 0)}
        name={deleting === null ? "" : (project.videoTracks[deleting]?.name ?? "")}
        onConfirm={() => {
          if (deleting !== null) editor.deleteTrack(deleting);
          setDeleting(null);
        }}
        onOpenChange={(open) => !open && setDeleting(null)}
        open={deleting !== null}
      />
    </section>
  );
}
