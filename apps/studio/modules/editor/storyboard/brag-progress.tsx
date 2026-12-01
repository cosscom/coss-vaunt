"use client";

import { Button } from "@coss/ui/components/button";
import { cn } from "@coss/ui/lib/utils";
import { BRAG_STEPS } from "@coss/vaunt-engine/ai/brag";
import type * as React from "react";
import type { BragProgress } from "./use-brag-run";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.storyboard.brag;

/** What the current step says: the recording count while recording, "Syncing to music" only with music. */
export function bragStepLabel({ step, music, recording }: BragProgress): string {
  if (step === "recording" && recording) return copy.recordingCount(recording.done, recording.total);
  if (step === "syncing" && !music) return copy.steps.syncingNoMusic;
  return copy.steps[step];
}

/** How full a step's segment is: done, still to come, or the current one's share. */
function segmentFill(position: number, current: number, share: number): number {
  if (position < current) return 1;
  return position > current ? 0 : share;
}

/**
 * A brag run's progress: the step it's on, four segments for Drafting → Syncing → Recording → Finishing (the
 * recording one filling as scenes finish), and Stop. Announced politely as the step changes.
 */
export function BragProgressBar({
  progress,
  onStop,
  className,
}: {
  progress: BragProgress;
  onStop: () => void;
  className?: string;
}): React.ReactElement {
  const index = BRAG_STEPS.indexOf(progress.step);
  const recorded = progress.recording ? progress.recording.done / Math.max(1, progress.recording.total) : 0;
  return (
    <div className={cn("flex items-center gap-3", className)} data-slot="brag-progress">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div aria-live="polite" className="flex min-w-0 items-baseline gap-1.5 text-xs" role="status">
          <span className="shrink-0 text-muted-foreground">{copy.progressLabel}</span>
          <span aria-hidden="true" className="text-muted-foreground/48">
            ·
          </span>
          <span className="truncate font-medium text-foreground tabular-nums">{bragStepLabel(progress)}</span>
        </div>
        <div aria-hidden="true" className="flex gap-1">
          {BRAG_STEPS.map((step, position) => {
            const fill = segmentFill(position, index, step === "recording" ? recorded : 0.5);
            return (
              <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted" key={step}>
                <span
                  className="block h-full origin-left rounded-full bg-info transition-transform duration-300 ease-out motion-reduce:transition-none"
                  style={{ transform: `scaleX(${fill})` }}
                />
              </span>
            );
          })}
        </div>
      </div>
      <Button onClick={onStop} size="sm" variant="secondary">
        <span aria-hidden="true" className="size-2 rounded-[2px] bg-current" />
        {copy.stop}
      </Button>
    </div>
  );
}
