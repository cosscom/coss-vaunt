import type { BoardNodeKind } from "@coss/vaunt-engine/storyboard/board-schema";
import type { ClipSource } from "@coss/vaunt-engine/storyboard/storyboard-schema";

/**
 * Each kind of scene's colour, the same on its storyboard node and its timeline clip. Imports and images are one
 * "media" scene on the board, so they share a tone: a clip always matches the node it came from.
 */
export type ClipKindTone = {
  /** The kind's icon. */
  icon: string;
  /** The accent stripe at the start edge, drawn by the caller's `before:` box. */
  stripe: string;
  /** A faint wash fading from the stripe, layered over the surface's own background so hover and selection show. */
  tint: string;
};

// Static strings so Tailwind finds every class.
export const CLIP_KIND_TONE: Record<BoardNodeKind, ClipKindTone> = {
  recording: {
    icon: "text-(--studio-recording)",
    stripe: "before:bg-(--studio-recording)",
    tint: "bg-linear-to-r from-(--studio-recording)/12 to-(--studio-recording)/3",
  },
  media: {
    icon: "text-(--studio-media)",
    stripe: "before:bg-(--studio-media)",
    tint: "bg-linear-to-r from-(--studio-media)/12 to-(--studio-media)/3",
  },
  text: {
    icon: "text-(--studio-text)",
    stripe: "before:bg-(--studio-text)",
    tint: "bg-linear-to-r from-(--studio-text)/12 to-(--studio-text)/3",
  },
};

/** The board kind a clip's source becomes, as the storyboard sync maps it. */
export const SOURCE_SCENE_KIND: Record<ClipSource["kind"], BoardNodeKind> = {
  recording: "recording",
  import: "media",
  image: "media",
  text: "text",
};

export function toneOfSource(kind: ClipSource["kind"]): ClipKindTone {
  return CLIP_KIND_TONE[SOURCE_SCENE_KIND[kind]];
}
