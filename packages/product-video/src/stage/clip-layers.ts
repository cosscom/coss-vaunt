import { applyEase, evaluateClipProperties, type PropertyValues } from "../storyboard/property-evaluation";
import { PROPERTY_KEYS, PROPERTY_SPECS } from "../storyboard/property-specs";
import { type ActiveClip, mediaTime } from "../storyboard/track-resolution";
import { fitFrameWorldSize, type Size } from "./camera-rig";
import { aimPan, driftView } from "./clip-drift";
import {
  attentionFocusAt,
  CLOSE_UP_FOLLOW_SECONDS,
  type FocusSource,
  withBlurOnAttention,
} from "./cursor-focus";
import { applyShotPose, directedPoseAt } from "./shot-camera";
import { shotTargetAt } from "./shot-targets";

/** One clip to draw, bottom first, with its transition folded into plain render parameters. */
export type ClipLayer = {
  active: ActiveClip;
  /** Device and camera values; during an overlap both clips share the blend of the two clips'. */
  view: PropertyValues;
  opacity: number;
  /** Texture blur for cross-blur, 0 → 1. */
  blur: number;
  scale: number;
  /** Frame fractions, y down. */
  x: number;
  y: number;
};

const ZOOM_THROUGH_OUT_SCALE = 2;
const ZOOM_THROUGH_IN_SCALE = 0.6;

/** `own` with its device and camera values eased from the outgoing clip's to the incoming clip's. */
function blendView(
  own: PropertyValues,
  from: PropertyValues,
  to: PropertyValues,
  amount: number
): PropertyValues {
  const values = { ...own };
  for (const key of PROPERTY_KEYS) {
    if (PROPERTY_SPECS[key].group !== "clip") values[key] = from[key] + (to[key] - from[key]) * amount;
  }
  return values;
}

/** Sizes a drift's focus point needs to become camera pan; without them the drift aims at the centre. */
export type LayerSizes = {
  frame: Size;
  deviceFor: (clipId: string) => Size | null;
  /** The clip's recorded cursor and attention track, for a close-up or blur that follows them. */
  focusFor?: (clipId: string) => FocusSource | null;
};

/** How far past the device's edge a shot may pan, as a fraction of the frame: a sliver of bezel reads as depth. */
const SHOT_PAN_SLACK = 0.04;

/** The clip's view with its directed camera shots on top (see `shot-camera.ts`); `view` itself without any. */
function withShots(
  entry: ActiveClip,
  view: PropertyValues,
  source: FocusSource | null | undefined,
  sizes: LayerSizes | undefined
): PropertyValues {
  const { clip, localTime } = entry;
  if (!clip.shots?.length) return view;
  const device = sizes?.deviceFor(clip.id);
  const frame = sizes?.frame;
  const pose = directedPoseAt(clip.shots, clip.duration, localTime, {
    targetAt: (shot, time) => shotTargetAt(clip, source, shot, time),
    aim: (point) => (device && frame ? aimPan(point, device, frame, view.fov) : { panX: 0, panY: 0 }),
  });
  if (!pose) return view;
  if (!device || !frame) return applyShotPose(view, pose);
  const fit = fitFrameWorldSize(device, frame, view.fov);
  const halfX = device.width / fit.width / 2;
  const halfY = device.height / fit.height / 2;
  return applyShotPose(view, pose, (zoom) => ({
    x: Math.max(0, halfX - 0.5 / zoom) + SHOT_PAN_SLACK,
    y: Math.max(0, halfY - 0.5 / zoom) + SHOT_PAN_SLACK,
  }));
}

function ownView(entry: ActiveClip, sizes: LayerSizes | undefined): PropertyValues {
  const source = sizes?.focusFor?.(entry.clip.id);
  const takeTime = mediaTime(entry.clip, entry.localTime);
  const keyed = withBlurOnAttention(
    entry.clip,
    evaluateClipProperties(entry.clip, entry.localTime),
    takeTime,
    source
  );
  const own = withShots(entry, keyed, source, sizes);
  const drift = entry.clip.drift;
  if (!drift) return own;
  const followed =
    drift.followCursor && source ? attentionFocusAt(source, takeTime, CLOSE_UP_FOLLOW_SECONDS) : null;
  const focus = followed ?? drift.focus;
  const device = sizes?.deviceFor(entry.clip.id);
  const aim = device && sizes ? aimPan(focus, device, sizes.frame, own.fov) : { panX: 0, panY: 0 };
  return driftView(own, drift, entry.localTime / entry.clip.duration, aim);
}

/** Folds each video clip's properties, drift and transition into what the stage draws. */
export function resolveClipLayers(active: ActiveClip[], sizes?: LayerSizes): ClipLayer[] {
  const videos = active.filter((entry) => entry.clip.source.kind !== "text");
  const resolved = videos.map((entry) => ({ entry, own: ownView(entry, sizes) }));

  return resolved.flatMap(({ entry, own }): ClipLayer[] => {
    const base = { active: entry, opacity: own.opacity, blur: 0, scale: own.scale, x: own.x, y: own.y };
    const transition = entry.transition;
    if (!transition) return [{ ...base, view: own }];
    if (transition.kind === "cut") {
      return transition.role === "outgoing" ? [] : [{ ...base, view: own }];
    }

    const partner = resolved.find(
      ({ entry: other }) =>
        other.trackIndex === entry.trackIndex &&
        other.transition !== null &&
        other.transition.role !== transition.role
    );
    const partnerValues = partner?.own ?? own;
    const [outgoing, incoming] = transition.role === "outgoing" ? [own, partnerValues] : [partnerValues, own];
    const eased = applyEase("ease-in-out", transition.progress);
    const view = blendView(own, outgoing, incoming, eased);
    const presence = entry.presence;

    switch (transition.kind) {
      case "crossfade":
        return [{ ...base, view, opacity: base.opacity * presence }];
      case "cross-blur":
        return [{ ...base, view, opacity: base.opacity * presence, blur: 1 - presence }];
      case "zoom-through": {
        const factor =
          transition.role === "outgoing"
            ? 1 + (ZOOM_THROUGH_OUT_SCALE - 1) * eased
            : ZOOM_THROUGH_IN_SCALE + (1 - ZOOM_THROUGH_IN_SCALE) * eased;
        return [{ ...base, view, opacity: base.opacity * presence, scale: base.scale * factor }];
      }
    }
    // slide
    return [{ ...base, view, x: base.x + (transition.role === "outgoing" ? -eased : 1 - eased) }];
  });
}
