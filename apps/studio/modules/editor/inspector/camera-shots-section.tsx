"use client";

import { Button } from "@coss/ui/components/button";
import { PlusIcon, SparklesIcon, XIcon } from "@coss/ui/icons";
import { AIMED_SHOTS, cameraShot } from "@coss/vaunt-engine/catalogues/camera-shots/camera-shots";
import {
  clipSteps,
  directShots,
  SHOT_OVERLAP_SECONDS,
} from "@coss/vaunt-engine/catalogues/camera-shots/direct-shots";
import { resolveBlurSettings } from "@coss/vaunt-engine/storyboard/blur-settings";
import {
  type Action,
  type Clip,
  SHOT_KINDS,
  type Shot,
  type ShotKind,
} from "@coss/vaunt-engine/storyboard/storyboard-schema";
import type * as React from "react";
import type { EditorState } from "../use-editor-state";
import { InspectorNumberRow } from "./inspector-number-row";
import { InspectorSection } from "./inspector-section";
import { InspectorSelectRow } from "./inspector-select-row";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.shots;
const MIN_SHOT_SECONDS = 0.3;
const KIND_ITEMS = SHOT_KINDS.map((kind) => ({ value: kind, label: copy.kinds[kind] }));

function actionLabel(action: Action): string {
  if (action.kind === "press") return `press ${action.key}`;
  if (action.kind === "type") return `type “${action.text.slice(0, 18)}”`;
  return `${action.kind} ${action.target}`;
}

/** The target select's value for a shot: "attention", "isolate", an action's index, or "point" for a fixed point. */
function targetValue(shot: Shot): string {
  const target = shot.target ?? "attention";
  if (target === "attention" || target === "isolate") return target;
  return "actionIndex" in target ? String(target.actionIndex) : "point";
}

function ShotCard({
  shot,
  index,
  clip,
  onChange,
  onRemove,
}: {
  shot: Shot;
  index: number;
  clip: Clip;
  onChange: (shot: Shot) => void;
  onRemove: () => void;
}): React.ReactElement {
  const steps = clipSteps(clip);
  const targetItems = [
    { value: "attention", label: copy.targets.attention },
    ...(clip.isolate || targetValue(shot) === "isolate"
      ? [{ value: "isolate", label: copy.targets.isolate }]
      : []),
    ...steps.map((step, position) => ({
      value: String(step.index),
      label: copy.targets.action(position + 1, actionLabel(step.action)),
    })),
    ...(targetValue(shot) === "point" ? [{ value: "point", label: copy.targets.point }] : []),
  ];
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-muted/24 p-2">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <InspectorSelectRow<ShotKind>
            items={KIND_ITEMS}
            label={copy.kind}
            onChange={(kind) => onChange({ ...shot, kind })}
            value={shot.kind}
          />
        </div>
        <Button aria-label={copy.remove(index + 1)} onClick={onRemove} size="icon-xs" variant="ghost">
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <InspectorNumberRow
        hint={copy.seconds(shot.end - shot.start)}
        label={copy.start}
        max={Math.max(0, shot.end - MIN_SHOT_SECONDS)}
        min={0}
        onChange={(start) => onChange({ ...shot, start })}
        sliderRange={null}
        step={0.1}
        value={shot.start}
      />
      <InspectorNumberRow
        label={copy.end}
        max={clip.duration}
        min={Math.min(clip.duration, shot.start + MIN_SHOT_SECONDS)}
        onChange={(end) => onChange({ ...shot, end })}
        sliderRange={null}
        step={0.1}
        value={shot.end}
      />
      {AIMED_SHOTS.has(shot.kind) ? (
        <InspectorSelectRow<string>
          items={targetItems}
          label={copy.target}
          onChange={(value) => {
            if (value === "point") return;
            onChange({
              ...shot,
              target: value === "attention" || value === "isolate" ? value : { actionIndex: Number(value) },
            });
          }}
          value={targetValue(shot)}
        />
      ) : null}
      <InspectorNumberRow
        label={copy.intensity}
        max={2}
        min={0}
        onChange={(intensity) => onChange({ ...shot, intensity })}
        step={0.05}
        value={shot.intensity ?? 1}
      />
    </div>
  );
}

/**
 * The clip's directed camera: its shots in order, each a kind, a span and what it looks at, with Auto-direct to
 * plan them from the clip's actions. They play on top of the clip's keyframes.
 */
export function CameraShotsSection({
  clip,
  editor,
}: {
  clip: Clip;
  editor: EditorState;
}): React.ReactElement {
  const shots = clip.shots ?? [];
  const set = (next: Shot[] | undefined, group?: string) =>
    editor.editClip(clip.id, (current) => ({ ...current, shots: next }), group);
  const autoDirect = () => set(directShots(clip));
  const last = shots.at(-1);
  const addStart = last ? Math.max(0, last.end - SHOT_OVERLAP_SECONDS) : 0;
  const canAdd = addStart < clip.duration - MIN_SHOT_SECONDS;
  const add = () =>
    set([
      ...shots,
      {
        kind: "drift",
        start: addStart,
        end: Math.min(clip.duration, addStart + cameraShot("drift").defaultSeconds),
      },
    ]);
  const pullsFocus = shots.some((shot) => AIMED_SHOTS.has(shot.kind));
  const blurOff = pullsFocus && !resolveBlurSettings(clip).enabled;

  return (
    <InspectorSection
      action={
        <Button onClick={autoDirect} size="xs" title={copy.autoDirectHint} variant="ghost">
          <SparklesIcon aria-hidden="true" />
          {copy.autoDirect}
        </Button>
      }
      aside={shots.length > 0 ? String(shots.length) : undefined}
      bodyClassName="gap-2"
      title={copy.title}>
      {shots.length === 0 ? <p className="text-muted-foreground text-xs">{copy.description}</p> : null}
      {shots.map((shot, index) => (
        <ShotCard
          clip={clip}
          index={index}
          // Shots have no ids; position is their identity while the list is edited in place.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          key={index}
          onChange={(next) =>
            set(
              shots.map((other, position) => (position === index ? next : other)),
              `shots:${clip.id}:${index}`
            )
          }
          onRemove={() => {
            const rest = shots.filter((_, position) => position !== index);
            set(rest.length > 0 ? rest : undefined);
          }}
          shot={shot}
        />
      ))}
      {blurOff ? <p className="text-muted-foreground text-xs">{copy.blurOff}</p> : null}
      <div className="flex items-center gap-1">
        <Button disabled={!canAdd} onClick={add} size="xs" variant="outline">
          <PlusIcon aria-hidden="true" />
          {copy.add}
        </Button>
        {shots.length > 0 ? (
          <Button onClick={() => set(undefined)} size="xs" variant="ghost">
            {copy.clear}
          </Button>
        ) : null}
      </div>
    </InspectorSection>
  );
}
