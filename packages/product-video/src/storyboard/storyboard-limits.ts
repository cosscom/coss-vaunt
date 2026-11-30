/** Long enough for a whole flow in one take; a scene that crosses a few moments can still split at its breaks. */
export const MAX_RECORDING_SECONDS = 60;
export const MAX_CLIP_SECONDS = 60;
export const MAX_TRANSITION_SECONDS = 2;
export const TRANSITION_KINDS = ["cut", "crossfade", "cross-blur", "zoom-through", "slide"] as const;
