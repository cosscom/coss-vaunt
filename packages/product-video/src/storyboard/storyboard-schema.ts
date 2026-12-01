import { z } from "zod";
import { boardSchema } from "./board-schema";
import { PROPERTY_KEYS, PROPERTY_SPECS, type PropertyKey } from "./property-specs";
import {
  MAX_CLIP_SECONDS,
  MAX_RECORDING_SECONDS,
  MAX_TRANSITION_SECONDS,
  SHOT_KINDS,
  TRANSITION_KINDS,
} from "./storyboard-limits";

export { MAX_CLIP_SECONDS, MAX_RECORDING_SECONDS, MAX_TRANSITION_SECONDS, SHOT_KINDS, TRANSITION_KINDS };

const id = z.string().min(1);
const seconds = z.number().min(0);

/** Recorded clips are short so a frame-stepped recording stays a few minutes of work. */
export const DEFAULT_IMAGE_CLIP_SECONDS = 3;

export const ASPECT_RATIOS = ["9:16", "4:5", "1:1", "16:9"] as const;
export const VIDEO_THEMES = ["light", "dark"] as const;
export const EASES = ["linear", "ease-in", "ease-out", "ease-in-out", "hold"] as const;
export const TEXT_SIZES = ["display", "title", "body"] as const;
export const TEXT_ALIGNS = ["start", "center", "end"] as const;
export const BLUR_MODES = ["lens", "radial", "directional", "tilt-shift"] as const;
export const DRIFT_MOTIONS = ["none", "slide", "tilt", "slide-tilt"] as const;
/** Which way the media travels across the frame. */
export const DRIFT_DIRECTIONS = ["left", "right", "up", "down"] as const;
export const BLUR_FOCUS_MODES = ["auto", "manual"] as const;
export const CURSOR_STYLES = ["arrow", "dot"] as const;

export const aspectRatioSchema = z.enum(ASPECT_RATIOS);

export const actionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("move"), at: seconds, target: z.string().min(1) }),
  z.object({ kind: z.literal("click"), at: seconds, target: z.string().min(1) }),
  z.object({ kind: z.literal("type"), at: seconds, target: z.string().min(1), text: z.string() }),
  z.object({ kind: z.literal("press"), at: seconds, key: z.string().min(1) }),
]);

const bezierX = z.number().min(0).max(1);
const bezierY = z.number().min(-1).max(2);
/** CSS `cubic-bezier(x1, y1, x2, y2)`; x outside [0, 1] would make time run backwards. */
export const cubicEaseSchema = z.object({ cubic: z.tuple([bezierX, bezierY, bezierX, bezierY]) });

export const keyframeSchema = z.object({
  id,
  /** Seconds from the start of the clip. */
  at: seconds,
  value: z.number(),
  /** Easing of the segment that ends at this keyframe. */
  ease: z.union([z.enum(EASES), cubicEaseSchema]),
});

export const animatedPropertySchema = z.object({
  /** Used when the property has no keyframes. */
  value: z.number(),
  keyframes: z.array(keyframeSchema),
});

const clipPropertiesSchema = z.partialRecord(z.enum(PROPERTY_KEYS), animatedPropertySchema);

/** Depth of field settings that don't animate; strength, range and focus are keyframed properties. */
/**
 * A close-up that drifts: the camera zooms in on `focus` (a point on the media, as fractions of its half-size,
 * y down) and the media travels steadily across the clip, through that point at its middle. It sits on top of
 * the clip's keyframes rather than replacing them.
 */
export const driftSchema = z.object({
  focus: z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }),
  zoom: z.number().min(1).max(4),
  motion: z.enum(DRIFT_MOTIONS),
  direction: z.enum(DRIFT_DIRECTIONS),
  /** 0 holds still; 1 is the most travel. */
  intensity: z.number().min(0).max(1),
  /** Frames the recorded cursor instead of `focus`, easing after it. */
  followCursor: z.boolean().optional(),
});

/**
 * What a camera shot looks at: the recording's attention track (the caret, a click, the moving cursor), where the
 * eye is just after one of the clip's actions, or a fixed point on the media (fractions of its half-size, y down).
 */
export const shotTargetSchema = z.union([
  z.literal("attention"),
  /** The clip's isolated element while it's lifted out (see `isolateSchema`); the attention track otherwise. */
  z.literal("isolate"),
  z.object({ actionIndex: z.number().int().min(0) }),
  z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }),
]);

/**
 * A camera move over part of a clip, in clip-local seconds, evaluated at render time on top of the clip's
 * keyframes (see `stage/shot-camera.ts`). Consecutive shots hand off without jumps; one that starts before the
 * last ends crossfades with it.
 */
export const shotSchema = z
  .object({
    kind: z.enum(SHOT_KINDS),
    start: seconds,
    end: z.number().positive(),
    /** Absent looks at the attention track. */
    target: shotTargetSchema.optional(),
    /** 1 is the catalogue's tuning; 0 holds the previous framing, 2 doubles every move. */
    intensity: z.number().min(0).max(2).optional(),
  })
  .refine((shot) => shot.end > shot.start, { message: "A shot ends after it starts", path: ["end"] });

/** What happens to the rest of the app while an element is isolated; each 0 → 1. */
export const isolateBackdropSchema = z.object({
  /** Darkens the device. */
  dim: z.number().min(0).max(1),
  /** Softens the device, as if out of focus. */
  blur: z.number().min(0).max(1),
  /** Pushes the device away from the camera. */
  recede: z.number().min(0).max(1),
});

/** What an isolate leaves out; see `stage/isolate.ts` for how each value draws. */
export const ISOLATE_DEFAULTS = {
  scale: 1.15,
  lift: 1,
  backdrop: { dim: 0.55, blur: 0.6, recede: 0.5 },
} as const;

/**
 * One element of a recording (a chat panel, a card) lifted out of the app over part of the clip, in clip-local
 * seconds: it's cropped from the same recorded frame, comes toward the camera and grows while the rest of the app
 * dims, softens and falls back. The recorder logs the selector's rect per frame, so the element is followed as it
 * moves or grows; it isn't in the capture hash, so changing it never re-records frames.
 */
export const isolateSchema = z
  .object({
    selector: z.string().trim().min(1),
    start: seconds,
    end: z.number().positive(),
    /** Size of the lifted element against its place in the app; absent is `ISOLATE_DEFAULTS.scale`. */
    scale: z.number().min(0.5).max(3).optional(),
    /** How far it comes toward the camera, 0 → 2; 1 is the default. */
    lift: z.number().min(0).max(2).optional(),
    backdrop: isolateBackdropSchema.partial().optional(),
    /** Corner radius in CSS px; absent uses the element's own, as recorded. */
    radius: z.number().min(0).max(200).optional(),
  })
  .refine((isolate) => isolate.end > isolate.start, {
    message: "An isolate ends after it starts",
    path: ["end"],
  });

export const blurSettingsSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(BLUR_MODES),
  /** Auto focuses on the focus point on the device, so focus follows it as it turns; manual on a distance. */
  focus: z.enum(BLUR_FOCUS_MODES),
  /** Keeps the focus point on the recorded cursor instead of Focus X/Y. */
  followCursor: z.boolean().optional(),
});

export const cursorSettingsSchema = z.object({
  visible: z.boolean(),
  size: z.number().min(0.5).max(3),
  style: z.enum(CURSOR_STYLES),
});

export const clipSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("recording"),
    route: z.string().startsWith("/"),
    actions: z.array(actionSchema),
    /** Capture hash of an earlier take the author pinned; without it the clip shows the take matching its current script. */
    take: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .optional(),
    /** The recording clip this one continues: the recorder replays its actions, uncaptured, before capturing. */
    startFrom: z.object({ clipId: id }).optional(),
    /**
     * Seconds the recorder captures when the clip shows less than the take (its end trimmed shorter, or its
     * start trimmed later), so the take recorded at that length still plays.
     */
    captureLength: z.number().positive().optional(),
    /**
     * Seconds into the take where the clip begins, after its start edge was trimmed. Actions stay timed from
     * the take's start; absent means the clip shows the take from its first frame.
     */
    trimStart: z.number().positive().optional(),
    /** The cursor drawn over the recording; absent means visible, size 1, arrow. */
    cursor: cursorSettingsSchema.optional(),
    /**
     * The page's clock when the scene was scripted, so the take shows the day the agent explored (this week's
     * bookings, not some other week's). Absent on older clips, which keep the recorder's fixed clock.
     */
    clockTime: z.iso.datetime().optional(),
  }),
  z.object({
    kind: z.literal("import"),
    /** Path relative to the project folder, e.g. `imports/<file>.mp4`. */
    file: z.string().min(1),
    /** Seconds into the file where the clip starts. */
    trimStart: seconds,
    /** Length of the whole file, so trims can be bounded. */
    fileDuration: z.number().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("image"),
    /** Path relative to the project folder, e.g. `imports/<file>.png`. */
    file: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string().trim().min(1).max(200),
    /** Ids from the animate-text catalogue. */
    effectIn: z.string().min(1).optional(),
    effectOut: z.string().min(1).optional(),
    size: z.enum(TEXT_SIZES),
    align: z.enum(TEXT_ALIGNS),
    weight: z.number().int().min(300).max(800),
  }),
]);

export const clipSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(80),
    /** Seconds from the start of the video. */
    start: seconds,
    duration: z.number().positive().max(MAX_CLIP_SECONDS),
    /** Played over the overlap with the previous clip on the same track; ignored without an overlap. */
    transitionIn: z.enum(TRANSITION_KINDS),
    properties: clipPropertiesSchema,
    blur: blurSettingsSchema.optional(),
    drift: driftSchema.optional(),
    /** Directed camera moves, by clip-local time; absent or empty leaves the camera to the keyframes. */
    shots: z.array(shotSchema).max(32).optional(),
    /** A recording's element lifted out of the app over part of the clip; ignored on other clips. */
    isolate: isolateSchema.optional(),
    /** CSS selector inside a recording that depth of field focuses on. */
    focus: z.string().min(1).optional(),
    source: clipSourceSchema,
    /** The storyboard node this clip was generated from, so regenerating a scene replaces only its clip. */
    storyboardNodeId: z.string().min(1).optional(),
  })
  .superRefine((clip, ctx) => {
    if (clip.source.kind === "recording" && clip.duration > MAX_RECORDING_SECONDS) {
      ctx.addIssue({
        code: "custom",
        path: ["duration"],
        message: `Recorded clips are at most ${MAX_RECORDING_SECONDS} seconds`,
      });
    }
    if (
      clip.source.kind === "import" &&
      clip.source.trimStart + clip.duration > clip.source.fileDuration + 1e-6
    ) {
      ctx.addIssue({ code: "custom", path: ["duration"], message: "Clip runs past the end of the file" });
    }
    for (const [key, property] of Object.entries(clip.properties) as Array<[PropertyKey, AnimatedProperty]>) {
      const spec = PROPERTY_SPECS[key];
      for (const [index, value] of [property.value, ...property.keyframes.map((k) => k.value)].entries()) {
        if (value < spec.min || value > spec.max) {
          ctx.addIssue({
            code: "custom",
            path: ["properties", key, index === 0 ? "value" : `keyframes.${index - 1}`],
            message: `${spec.label} must be between ${spec.min} and ${spec.max}`,
          });
        }
      }
      property.keyframes.forEach((keyframe, index) => {
        if (keyframe.at > clip.duration + 1e-6) {
          ctx.addIssue({
            code: "custom",
            path: ["properties", key, "keyframes", index, "at"],
            message: "Keyframe is after the clip ends",
          });
        }
      });
    }
    if (clip.source.kind !== "recording") return;
    const { captureLength } = clip.source;
    const trimStart = clip.source.trimStart ?? 0;
    if (
      captureLength !== undefined &&
      (captureLength <= clip.duration ||
        captureLength > MAX_RECORDING_SECONDS ||
        captureLength < trimStart + clip.duration - 1e-6)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["source", "captureLength"],
        message: `Capture length must cover the clip and its trimmed start, and be at most ${MAX_RECORDING_SECONDS} seconds`,
      });
    }
    if (trimStart > 0 && captureLength === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["source", "trimStart"],
        message: "A recording trimmed at its start needs a capture length that covers the trim",
      });
    }
    clip.source.actions.forEach((action, index) => {
      if (action.at > (captureLength ?? clip.duration) + 1e-6) {
        ctx.addIssue({
          code: "custom",
          path: ["source", "actions", index, "at"],
          message: "Action is after the clip ends",
        });
      }
    });
  });

export const videoTrackSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(40),
    clips: z.array(clipSchema),
    /** Hidden tracks stay in the project but don't draw. */
    hidden: z.boolean().optional(),
    /** Locked tracks still draw, but their clips can't be selected or edited in the editor. */
    locked: z.boolean().optional(),
  })
  .superRefine((track, ctx) => {
    const clips = [...track.clips].sort((a, b) => a.start - b.start);
    for (let index = 1; index < clips.length; index++) {
      const previous = clips[index - 1];
      const clip = clips[index];
      const overlap = previous.start + previous.duration - clip.start;
      if (overlap <= 1e-6) continue;
      const path = ["clips", track.clips.indexOf(clip), "start"];
      if (overlap > MAX_TRANSITION_SECONDS + 1e-6) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Overlap is at most ${MAX_TRANSITION_SECONDS} seconds`,
        });
      }
      if (overlap >= Math.min(previous.duration, clip.duration) - 1e-6) {
        ctx.addIssue({ code: "custom", path, message: "A clip can't cover another clip completely" });
      }
      const beforePrevious = clips[index - 2];
      if (beforePrevious && beforePrevious.start + beforePrevious.duration > clip.start + 1e-6) {
        ctx.addIssue({ code: "custom", path, message: "A clip can overlap only the clip before it" });
      }
    }
  });

export const MAX_AUDIO_FADE_SECONDS = 5;

const fadeSeconds = z.number().min(0).max(MAX_AUDIO_FADE_SECONDS);

export const audioClipSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(80),
    /** Path relative to the project folder, e.g. `imports/<file>.mp3`; its peaks are at `<file>.peaks.json`. */
    file: z.string().min(1),
    /** Music ducks under sound effects while they play. */
    kind: z.enum(["music", "sfx"]),
    start: seconds,
    duration: z.number().positive(),
    /** Seconds into the file where the clip starts. */
    trimStart: seconds,
    fileDuration: z.number().positive(),
    /** Gain 0..1; keyframe times are seconds from the start of the clip. */
    volume: animatedPropertySchema,
    fadeIn: fadeSeconds,
    fadeOut: fadeSeconds,
    /**
     * Placed by "Add sound effects" from the clips' clicks, typing and transitions: refreshing replaces these
     * (and only these), and they don't duck music. Absent on clips the author added.
     */
    auto: z.literal(true).optional(),
  })
  .superRefine((clip, ctx) => {
    if (clip.trimStart + clip.duration > clip.fileDuration + 1e-6) {
      ctx.addIssue({ code: "custom", path: ["duration"], message: "Clip runs past the end of the file" });
    }
    if (clip.fadeIn + clip.fadeOut > clip.duration + 1e-6) {
      ctx.addIssue({ code: "custom", path: ["fadeOut"], message: "Fades are longer than the clip" });
    }
    for (const [index, value] of [
      clip.volume.value,
      ...clip.volume.keyframes.map((k) => k.value),
    ].entries()) {
      if (value < 0 || value > 1) {
        ctx.addIssue({
          code: "custom",
          path: ["volume", index === 0 ? "value" : `keyframes.${index - 1}`],
          message: "Volume must be between 0 and 1",
        });
      }
    }
    clip.volume.keyframes.forEach((keyframe, index) => {
      if (keyframe.at > clip.duration + 1e-6) {
        ctx.addIssue({
          code: "custom",
          path: ["volume", "keyframes", index, "at"],
          message: "Keyframe is after the clip ends",
        });
      }
    });
  });

export const audioTrackSchema = z.object({
  id,
  name: z.string().trim().min(1).max(40),
  clips: z.array(audioClipSchema),
  /** Muted tracks stay in the project but don't play. */
  muted: z.boolean().optional(),
  /** Locked tracks still play, but their clips can't be selected or edited in the editor. */
  locked: z.boolean().optional(),
});

export const APP_INSTRUCTIONS_MAX = 4000;

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Projects saved before recording became app-agnostic named their app "cal" or "custom". */
function legacyApp(app: unknown): unknown {
  const kind = (app as { kind?: unknown } | null)?.kind;
  if (kind === "cal") return { kind: "web", instructions: "" };
  if (kind === "custom") return { ...(app as object), kind: "web" };
  return app;
}

/** What the project records: a web app running on this machine, or nothing (only imported files). */
export const projectAppSchema = z.preprocess(
  legacyApp,
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("web"), instructions: z.string().max(APP_INSTRUCTIONS_MAX) }),
    z.object({ kind: z.literal("none") }),
  ])
);
export type ProjectApp = z.infer<typeof projectAppSchema>;

/**
 * The finishing look drawn over the whole frame: lens vignette, film grain, motion blur from the shutter
 * and a soft top light on the background. Every amount at 0 (or the field absent) draws nothing extra.
 */
export const lookSchema = z.object({
  vignette: z.number().min(0).max(1),
  /** 0 is a tight falloff near the corners, 1 reaches in towards the centre. */
  vignetteSoftness: z.number().min(0).max(1),
  grain: z.number().min(0).max(1),
  /** Grain cell size in px of a frame 1080 px tall. */
  grainSize: z.number().min(0.5).max(4),
  /** Degrees of the frame interval the shutter is open; 0 is no motion blur, 180 the film standard. */
  shutterAngle: z.number().min(0).max(360),
  light: z.number().min(0).max(1),
});
export type Look = z.infer<typeof lookSchema>;

export const projectSettingsSchema = z.object({
  aspectRatio: aspectRatioSchema,
  theme: z.enum(VIDEO_THEMES),
  fps: z.union([z.literal(30), z.literal(60)]),
  background: z.object({ kind: z.enum(["color", "gradient"]), value: z.string().min(1) }),
  device: z.object({
    cornerRadius: z.number().min(0).max(64),
    contactShadow: z.boolean(),
    plinth: z.boolean(),
    reflection: z.number().min(0).max(1),
  }),
  baseUrl: z.url(),
  /** Absent on projects made before apps could be chosen; those record a web app with no instructions. */
  app: projectAppSchema.optional(),
  /** The page's timezone while recording, so an app that compares it with the user's profile doesn't ask to switch. */
  timezone: z.string().max(64).refine(isTimeZone, "Not a timezone like Europe/London").optional(),
  /** Absent on projects made before looks existed, and means no look. */
  look: lookSchema.optional(),
});

export const projectSchema = z.object({
  version: z.literal(2),
  id,
  name: z.string().trim().min(1).max(120),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  settings: projectSettingsSchema,
  /** Index 0 is the bottom track; later tracks draw over earlier ones. */
  videoTracks: z.array(videoTrackSchema).min(1),
  audioTracks: z.array(audioTrackSchema),
  storyboard: boardSchema.optional(),
});

export type AspectRatio = z.infer<typeof aspectRatioSchema>;
export type Action = z.infer<typeof actionSchema>;
export type EaseName = (typeof EASES)[number];
export type CubicEase = z.infer<typeof cubicEaseSchema>;
export type CubicPoints = CubicEase["cubic"];
export type Drift = z.infer<typeof driftSchema>;
export type Shot = z.infer<typeof shotSchema>;
export type ShotKind = Shot["kind"];
export type ShotTarget = z.infer<typeof shotTargetSchema>;
export type Isolate = z.infer<typeof isolateSchema>;
export type IsolateBackdrop = z.infer<typeof isolateBackdropSchema>;
export type Ease = z.infer<typeof keyframeSchema>["ease"];
export type Keyframe = z.infer<typeof keyframeSchema>;
export type AnimatedProperty = z.infer<typeof animatedPropertySchema>;
export type ClipSource = z.infer<typeof clipSourceSchema>;
export type BlurSettings = z.infer<typeof blurSettingsSchema>;
export type BlurMode = (typeof BLUR_MODES)[number];
export type BlurFocusMode = (typeof BLUR_FOCUS_MODES)[number];
export type CursorSettings = z.infer<typeof cursorSettingsSchema>;
export type CursorStyle = (typeof CURSOR_STYLES)[number];
export type Clip = z.infer<typeof clipSchema>;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];
export type VideoTrack = z.infer<typeof videoTrackSchema>;
export type AudioClip = z.infer<typeof audioClipSchema>;
export type AudioTrack = z.infer<typeof audioTrackSchema>;
export type ProjectSettings = z.infer<typeof projectSettingsSchema>;
export type Project = z.infer<typeof projectSchema>;
