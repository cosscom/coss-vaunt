export const AUDIO_COPY = {
  newTrackName: (index: number) => `Audio ${index}`,
  track: {
    mute: (name: string) => `Mute ${name}`,
    unmute: (name: string) => `Unmute ${name}`,
    importAudio: "Import audio",
    noAudio: "Drop music or sound effects here",
    addTrackDrop: "Drop audio or drag a clip here for a new track",
  },
  clip: {
    seconds: (value: number) => `${value.toFixed(1)} s`,
  },
  menu: {
    duplicate: "Duplicate",
    split: "Split at playhead",
    delete: "Delete",
    addVolumeKeyframe: "Add volume keyframe at playhead",
    muteTrack: "Mute track",
    unmuteTrack: "Unmute track",
    ease: "Ease",
    deleteKeyframe: "Delete keyframe",
  },
  lane: {
    volume: "Volume",
    keyframeAt: (time: string) => `Volume keyframe at ${time}`,
  },
  inspector: {
    title: "Audio",
    name: "Name",
    kind: "Kind",
    music: "Music",
    sfx: "Sound effect",
    kindHint: "Music ducks while sound effects play.",
    volume: "Volume",
    fadeIn: "Fade in",
    fadeOut: "Fade out",
    trimStart: "Trim start",
  },
  beat: {
    title: "Beat",
    bpm: (bpm: number) => `${Math.round(bpm)} BPM`,
    finding: "Finding the beat…",
    none: "No steady beat",
    tempoChanges: (count: number) =>
      count === 1
        ? "The tempo changes once; cuts follow it."
        : `The tempo changes ${count} times; cuts follow it.`,
    weak: "The beat is faint here, so snapping may miss.",
    snapCuts: "Snap cuts to beat",
    snapCutsHint: "Lengthens or shortens scenes so each cut lands on a beat, on the bar where it can.",
    snapActions: "Snap actions to beat",
    snapActionsHint:
      "Moves clicks, key presses and typing onto the beat. Recordings with moved actions re-record.",
    cutsSnapped: (count: number) => (count === 1 ? "1 cut is on the beat" : `${count} cuts are on the beat`),
    noCutsSnapped: "No cut is near enough to a beat to move",
    actionsSnapped: (count: number) =>
      count === 1
        ? "1 recording will re-record on the beat"
        : `${count} recordings will re-record on the beat`,
    noActionsSnapped: "No actions needed moving",
  },
} as const;
