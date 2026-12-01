"use client";

import {
  LOOK_NONE,
  LOOK_PRESET_VALUES,
  LOOK_PRESETS,
  type LookPreset,
  lookPresetOf,
} from "@coss/vaunt-engine/stage/film-look";
import type { Look } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import type * as React from "react";
import { InspectorNumberRow } from "./inspector-number-row";
import { InspectorSection } from "./inspector-section";
import { InspectorSelectRow } from "./inspector-select-row";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.inspector.look;
const percent: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };
const degrees: Intl.NumberFormatOptions = {
  style: "unit",
  unit: "degree",
  unitDisplay: "narrow",
  maximumFractionDigits: 0,
};
const pixels: Intl.NumberFormatOptions = { maximumFractionDigits: 2 };

/** The project's finishing look: a preset to start from, then each amount on its own slider. */
export function LookSection({
  look,
  onChange,
}: {
  look: Look | undefined;
  onChange: (look: Look) => void;
}): React.ReactElement {
  const values = look ?? LOOK_NONE;
  const preset = lookPresetOf(look);
  const items = [
    ...LOOK_PRESETS.map((value) => ({ value: value as LookPreset | "custom", label: copy.presets[value] })),
    ...(preset === "custom" ? [{ value: "custom" as const, label: copy.presets.custom }] : []),
  ];
  const set = (change: Partial<Look>) => onChange({ ...values, ...change });

  return (
    <InspectorSection title={copy.title}>
      <InspectorSelectRow
        items={items}
        label={copy.preset}
        onChange={(next) => next !== "custom" && onChange({ ...LOOK_PRESET_VALUES[next] })}
        value={preset}
      />
      <InspectorNumberRow
        format={percent}
        label={copy.vignette}
        max={1}
        min={0}
        onChange={(vignette) => set({ vignette })}
        step={0.01}
        value={values.vignette}
      />
      <InspectorNumberRow
        disabled={values.vignette <= 0}
        format={percent}
        label={copy.vignetteSoftness}
        max={1}
        min={0}
        onChange={(vignetteSoftness) => set({ vignetteSoftness })}
        step={0.01}
        value={values.vignetteSoftness}
      />
      <InspectorNumberRow
        format={percent}
        label={copy.grain}
        max={1}
        min={0}
        onChange={(grain) => set({ grain })}
        step={0.01}
        value={values.grain}
      />
      <InspectorNumberRow
        disabled={values.grain <= 0}
        format={pixels}
        label={copy.grainSize}
        max={4}
        min={0.5}
        onChange={(grainSize) => set({ grainSize })}
        step={0.05}
        value={values.grainSize}
      />
      <InspectorNumberRow
        format={degrees}
        label={copy.shutterAngle}
        max={360}
        min={0}
        onChange={(shutterAngle) => set({ shutterAngle })}
        step={15}
        value={values.shutterAngle}
      />
      <InspectorNumberRow
        format={percent}
        label={copy.light}
        max={1}
        min={0}
        onChange={(light) => set({ light })}
        step={0.01}
        value={values.light}
      />
    </InspectorSection>
  );
}
