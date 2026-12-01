"use client";

import { Button } from "@coss/ui/components/button";
import { toastManager } from "@coss/ui/components/toast";
import { snapProjectActionsToBeats, snapProjectCutsToBeats } from "@coss/vaunt-engine/audio/beat-snap";
import type { AudioClip } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import type * as React from "react";
import { InspectorSection } from "../inspector/inspector-section";
import { useBeatGrid } from "../timeline/audio/use-beat-grid";
import type { EditorState } from "../use-editor-state";
import { AUDIO_COPY } from "./audio-copy";

const copy = AUDIO_COPY.beat;
/** Below this share of beats with an onset on them, say snapping may miss. */
const WEAK_CONFIDENCE = 0.3;

/**
 * A music clip's tempo, and the two beat-sync edits: cuts onto the beat, and recordings' actions onto the beat
 * (which re-records them). Each is one undo step.
 */
export function BeatSyncSection({
  clip,
  editor,
}: {
  clip: AudioClip;
  editor: EditorState;
}): React.ReactElement {
  const state = useBeatGrid(editor.project.id, clip.file);
  const grid = state.status === "ready" ? state.grid : null;
  const aside = grid ? copy.bpm(grid.bpm) : state.status === "loading" ? copy.finding : copy.none;

  const snapCuts = () => {
    if (!grid) return;
    let snapped = 0;
    const edit = editor.editScenes((current) => {
      const result = snapProjectCutsToBeats(current, clip.id, grid);
      snapped = result.snapped;
      return result.project;
    });
    // A refused edit (a locked track) has already said why.
    if (!edit.applied) return;
    toastManager.add({ type: "info", title: snapped > 0 ? copy.cutsSnapped(snapped) : copy.noCutsSnapped });
  };
  const snapActions = () => {
    if (!grid) return;
    let changed = 0;
    const edit = editor.editScenes((current) => {
      const result = snapProjectActionsToBeats(current, clip.id, grid);
      changed = result.changedClipIds.length;
      return result.project;
    });
    if (!edit.applied) return;
    toastManager.add({
      type: "info",
      title: changed > 0 ? copy.actionsSnapped(changed) : copy.noActionsSnapped,
    });
  };

  return (
    <InspectorSection aside={aside} title={copy.title}>
      {grid && grid.sections.length > 1 ? (
        <p className="text-muted-foreground text-xs">{copy.tempoChanges(grid.sections.length - 1)}</p>
      ) : null}
      {grid && grid.confidence < WEAK_CONFIDENCE ? (
        <p className="text-muted-foreground text-xs">{copy.weak}</p>
      ) : null}
      <div className="flex flex-col gap-1">
        <Button disabled={!grid} onClick={snapCuts} size="xs" title={copy.snapCutsHint} variant="outline">
          {copy.snapCuts}
        </Button>
        <p className="text-muted-foreground text-xs">{copy.snapCutsHint}</p>
      </div>
      <div className="flex flex-col gap-1">
        <Button
          disabled={!grid}
          onClick={snapActions}
          size="xs"
          title={copy.snapActionsHint}
          variant="outline">
          {copy.snapActions}
        </Button>
        <p className="text-muted-foreground text-xs">{copy.snapActionsHint}</p>
      </div>
    </InspectorSection>
  );
}
