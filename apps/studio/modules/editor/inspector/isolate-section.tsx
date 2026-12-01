"use client";

import { Button } from "@coss/ui/components/button";
import { Input } from "@coss/ui/components/input";
import { Spinner } from "@coss/ui/components/spinner";
import { CircleAlertIcon, CircleCheckIcon, FocusIcon, PlusIcon, XIcon } from "@coss/ui/icons";
import { suggestIsolation } from "@coss/vaunt-engine/stage/isolate";
import {
  type Clip,
  ISOLATE_DEFAULTS,
  type Isolate,
  type IsolateBackdrop,
} from "@coss/vaunt-engine/storyboard/storyboard-schema";
import type * as React from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { useProjectSaver } from "../project-save-queue";
import { announceRecordingFinished } from "../recording/recording-finished";
import type { EditorState } from "../use-editor-state";
import { InspectorNumberRow } from "./inspector-number-row";
import { InspectorRow } from "./inspector-row";
import { InspectorSection } from "./inspector-section";
import { type IsolateMeasureStatus, isolateUrl } from "./isolate-status";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.isolate;
const MIN_ISOLATE_SECONDS = 0.5;
const STATUS_DELAY_MS = 600;
const POLL_MS = 1000;
const BACKDROP_KEYS = ["dim", "blur", "recede"] as const;

/** Selectors the clip's own steps act on: the likeliest things worth lifting out, or a start for a container. */
function knownTargets(clip: Clip): string[] {
  if (clip.source.kind !== "recording") return [];
  const targets = clip.source.actions.flatMap((action) => ("target" in action ? [action.target] : []));
  return [...new Set(targets)];
}

/** An isolate to start from: around the clip's longest typing, else the middle of the clip on its first target. */
function startingIsolate(clip: Clip): Isolate {
  const suggested = suggestIsolation(clip);
  if (suggested) return suggested;
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    selector: knownTargets(clip)[0] ?? "main",
    start: round(clip.duration * 0.2),
    end: round(clip.duration * 0.85),
  };
}

/** Whether the clip's takes know where the element is, polled while a measuring run goes. */
function useMeasureStatus(projectId: string, clip: Clip, selector: string) {
  const [status, setStatus] = useState<IsolateMeasureStatus | null>(null);
  const [tick, setTick] = useState(0);
  const url = `${isolateUrl(projectId, clip.id)}?selector=${encodeURIComponent(selector)}`;

  useEffect(() => {
    void tick;
    let cancelled = false;
    const timer = setTimeout(
      () => {
        fetch(url, { cache: "no-store" })
          .then((response) => (response.ok ? (response.json() as Promise<IsolateMeasureStatus>) : null))
          .then((next) => {
            if (cancelled || !next) return;
            setStatus((previous) => {
              // A run that just finished wrote the rects: the stage reloads the take's manifest to draw them.
              if (previous?.running && !next.running) announceRecordingFinished();
              return next;
            });
          })
          .catch(() => undefined);
      },
      tick === 0 ? STATUS_DELAY_MS : POLL_MS
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [url, tick]);

  const running = status?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const interval = setInterval(() => setTick((value) => value + 1), POLL_MS);
    return () => clearInterval(interval);
  }, [running]);

  const refresh = useCallback(() => {
    setStatus((previous) => (previous ? { ...previous, running: true, error: null } : previous));
    setTick((value) => value + 1);
  }, []);
  return { status, refresh };
}

function MeasureStatus({
  editor,
  clip,
  isolate,
}: {
  editor: EditorState;
  clip: Clip;
  isolate: Isolate;
}): React.ReactElement | null {
  const saveProject = useProjectSaver();
  const { status, refresh } = useMeasureStatus(editor.project.id, clip, isolate.selector.trim());
  if (!status) return null;
  const measure = async () => {
    refresh();
    await saveProject(editor.project).catch(() => undefined);
    await fetch(isolateUrl(editor.project.id, clip.id), { method: "POST" }).catch(() => null);
    refresh();
  };
  if (!status.recorded) return <p className="text-muted-foreground text-xs">{copy.notRecorded}</p>;
  if (status.running)
    return (
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <Spinner className="size-3.5" />
        {copy.measuring}
      </p>
    );
  if (status.measured)
    return (
      <p className="flex items-center gap-1.5 text-xs">
        <CircleCheckIcon aria-hidden="true" className="size-3.5 text-success-foreground" />
        {copy.measured}
      </p>
    );
  return (
    <div className="flex flex-col gap-2">
      {status.error ? (
        <p className="flex items-start gap-1.5 text-destructive-foreground text-xs">
          <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span className="wrap-anywhere">
            {copy.failed}: {status.error}
          </span>
        </p>
      ) : (
        <p className="text-muted-foreground text-xs">{copy.notMeasured}</p>
      )}
      <Button className="self-start" onClick={() => void measure()} size="xs" variant="outline">
        <FocusIcon aria-hidden="true" />
        {copy.measure}
      </Button>
    </div>
  );
}

/**
 * Lifts one element of a recording out of the app over part of the clip: which element (a CSS selector, with the
 * clip's own targets offered), when, how far it comes forward, and what the rest of the app does meanwhile.
 */
export function IsolateSection({
  clip,
  editor,
}: {
  clip: Clip;
  editor: EditorState;
}): React.ReactElement | null {
  const selectorId = useId();
  const listId = useId();
  const isolate = clip.isolate;
  const [draft, setDraft] = useState(isolate?.selector ?? "");
  useEffect(() => setDraft(isolate?.selector ?? ""), [isolate?.selector]);
  if (clip.source.kind !== "recording") return null;

  const set = (next: Isolate | undefined, group?: string) =>
    editor.editClip(clip.id, (current) => ({ ...current, isolate: next }), group);
  const change = (patch: Partial<Isolate>, field: string) =>
    isolate && set({ ...isolate, ...patch }, `isolate:${clip.id}:${field}`);
  const backdrop = (key: keyof IsolateBackdrop, value: number) =>
    isolate && change({ backdrop: { ...isolate.backdrop, [key]: value } }, `backdrop.${key}`);

  if (!isolate) {
    return (
      <InspectorSection bodyClassName="gap-2" title={copy.title}>
        <p className="text-muted-foreground text-xs">{copy.description}</p>
        <Button className="self-start" onClick={() => set(startingIsolate(clip))} size="xs" variant="outline">
          <PlusIcon aria-hidden="true" />
          {copy.add}
        </Button>
      </InspectorSection>
    );
  }

  const targets = knownTargets(clip);
  return (
    <InspectorSection
      action={
        <Button aria-label={copy.remove} onClick={() => set(undefined)} size="icon-xs" variant="ghost">
          <XIcon aria-hidden="true" />
        </Button>
      }
      bodyClassName="gap-2"
      title={copy.title}>
      <InspectorRow htmlFor={selectorId} label={copy.selector}>
        <Input
          id={selectorId}
          list={listId}
          maxLength={300}
          onBlur={() => setDraft(isolate.selector)}
          onChange={(event) => {
            setDraft(event.target.value);
            if (event.target.value.trim()) change({ selector: event.target.value.trim() }, "selector");
          }}
          placeholder={copy.selectorPlaceholder}
          size="sm"
          spellCheck={false}
          value={draft}
        />
        <datalist id={listId}>
          {targets.map((target) => (
            <option key={target} label={copy.suggestions} value={target} />
          ))}
        </datalist>
      </InspectorRow>
      <MeasureStatus clip={clip} editor={editor} isolate={isolate} />
      <InspectorNumberRow
        hint={copy.seconds(isolate.end - isolate.start)}
        label={copy.start}
        max={Math.max(0, isolate.end - MIN_ISOLATE_SECONDS)}
        min={0}
        onChange={(start) => change({ start }, "start")}
        sliderRange={null}
        step={0.1}
        value={isolate.start}
      />
      <InspectorNumberRow
        label={copy.end}
        max={clip.duration}
        min={Math.min(clip.duration, isolate.start + MIN_ISOLATE_SECONDS)}
        onChange={(end) => change({ end }, "end")}
        sliderRange={null}
        step={0.1}
        value={isolate.end}
      />
      <InspectorNumberRow
        label={copy.scale}
        max={3}
        min={0.5}
        onChange={(scale) => change({ scale }, "scale")}
        sliderRange={[1, 2]}
        step={0.01}
        value={isolate.scale ?? ISOLATE_DEFAULTS.scale}
      />
      <InspectorNumberRow
        label={copy.lift}
        max={2}
        min={0}
        onChange={(lift) => change({ lift }, "lift")}
        step={0.05}
        value={isolate.lift ?? ISOLATE_DEFAULTS.lift}
      />
      <p className="pt-1 text-muted-foreground text-xs">{copy.backdrop}</p>
      {BACKDROP_KEYS.map((key) => (
        <InspectorNumberRow
          key={key}
          label={copy[key]}
          max={1}
          min={0}
          onChange={(value) => backdrop(key, value)}
          step={0.05}
          value={isolate.backdrop?.[key] ?? ISOLATE_DEFAULTS.backdrop[key]}
        />
      ))}
    </InspectorSection>
  );
}
