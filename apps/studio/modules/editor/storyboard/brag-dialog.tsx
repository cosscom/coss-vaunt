"use client";

import { Button } from "@coss/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@coss/ui/components/dialog";
import { Field, FieldDescription, FieldLabel } from "@coss/ui/components/field";
import { Form } from "@coss/ui/components/form";
import { SegmentedControl, SegmentedControlItem } from "@coss/ui/components/segmented-control";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@coss/ui/components/select";
import { Textarea } from "@coss/ui/components/textarea";
import { type BragMusic, type BragRequest, DEFAULT_BRAG_LOOK } from "@coss/vaunt-engine/ai/brag";
import type { FileAsset } from "@coss/vaunt-engine/project-store/project-assets";
import { LOOK_PRESETS, type LookPreset } from "@coss/vaunt-engine/stage/film-look";
import { VIDEO_THEMES } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import type * as React from "react";
import { useId, useRef, useState } from "react";
import { useMediaImport } from "../media/use-media-import";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.storyboard.brag;
/** The music select's "No music" value; files all start with `imports/`. */
const NO_MUSIC = "none";

type Theme = (typeof VIDEO_THEMES)[number];

/** The project's music: its imported audio that has a known length, by file. */
export function musicChoices(files: readonly FileAsset[]): BragMusic[] {
  return files.flatMap((file) =>
    file.kind === "audio" && file.template?.kind === "audio"
      ? [{ file: file.file, name: file.name, fileDuration: file.template.clip.fileDuration }]
      : []
  );
}

function Segmented<Value extends string>({
  label,
  value,
  values,
  labels,
  onChange,
}: {
  label: string;
  value: Value;
  values: readonly Value[];
  labels: Record<Value, string>;
  onChange: (value: Value) => void;
}): React.ReactElement {
  const labelId = useId();
  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium text-foreground text-sm" id={labelId}>
        {label}
      </span>
      <SegmentedControl aria-labelledby={labelId} className="w-full" role="radiogroup" size="sm">
        {values.map((option) => (
          <SegmentedControlItem
            aria-checked={value === option}
            className="flex-1"
            data-checked={value === option ? "" : undefined}
            key={option}
            onClick={() => onChange(option)}
            role="radio">
            {labels[option]}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    </div>
  );
}

/**
 * The brag director's form: what to show (required), music from the project or a new upload, the look (cinematic
 * unless changed) and the recording theme (the project's unless changed). Submitting closes it and starts the run;
 * ⌘↵ submits from the brief.
 */
export function BragDialog({
  open,
  onOpenChange,
  projectId,
  audioFiles,
  defaultTheme,
  onAudioImported,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** The project's imported files; its audio is offered as music. */
  audioFiles: readonly FileAsset[];
  defaultTheme: Theme;
  /** An upload landed, so the asset listing should refresh. */
  onAudioImported: () => void;
  onSubmit: (request: BragRequest) => void;
}): React.ReactElement {
  const [brief, setBrief] = useState("");
  const [musicFile, setMusicFile] = useState(NO_MUSIC);
  const [uploaded, setUploaded] = useState<BragMusic[]>([]);
  const [look, setLook] = useState<LookPreset>(DEFAULT_BRAG_LOOK);
  const [theme, setTheme] = useState<Theme>(defaultTheme);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setLook(DEFAULT_BRAG_LOOK);
      setTheme(defaultTheme);
    }
  }
  const media = useMediaImport(projectId);
  const fileInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);

  const listed = musicChoices(audioFiles);
  const choices = [
    ...listed,
    ...uploaded.filter((item) => !listed.some((other) => other.file === item.file)),
  ];
  const items = [
    { value: NO_MUSIC, label: copy.noMusic },
    ...choices.map((choice) => ({ value: choice.file, label: choice.name })),
  ];
  const ready = brief.trim() !== "";

  const upload = async (picked: File[]) => {
    const [clip] = await media.importAudioFiles(picked);
    if (!clip) return;
    const music = { file: clip.file, name: clip.name, fileDuration: clip.fileDuration };
    setUploaded((current) => [...current, music]);
    setMusicFile(music.file);
    onAudioImported();
  };

  const submit = () => {
    if (!ready || media.importing) return;
    const music = choices.find((choice) => choice.file === musicFile);
    onSubmit({ brief: brief.trim(), look, theme, ...(music ? { music } : {}) });
    setBrief("");
    onOpenChange(false);
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <Form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          ref={form}>
          <DialogPanel className="flex flex-col gap-5">
            <Field>
              <FieldLabel>{copy.brief}</FieldLabel>
              <Textarea
                autoFocus={typeof window !== "undefined" && !("ontouchstart" in window)}
                maxLength={4000}
                onChange={(event) => setBrief(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    form.current?.requestSubmit();
                  }
                }}
                placeholder={copy.briefPlaceholder}
                required
                rows={3}
                value={brief}
              />
              <FieldDescription>{copy.briefHint}</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>{copy.music}</FieldLabel>
              <div className="flex w-full gap-2">
                <Select
                  items={items}
                  onValueChange={(next) => next !== null && setMusicFile(next)}
                  value={musicFile}>
                  <SelectTrigger className="min-w-0 flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  loading={media.importing}
                  onClick={() => fileInput.current?.click()}
                  type="button"
                  variant="outline">
                  {media.importing ? copy.uploading : copy.uploadMusic}
                </Button>
                <input
                  accept="audio/*"
                  className="hidden"
                  onChange={(event) => {
                    const picked = [...(event.target.files ?? [])];
                    event.target.value = "";
                    void upload(picked);
                  }}
                  ref={fileInput}
                  type="file"
                />
              </div>
              <FieldDescription>{copy.musicHint}</FieldDescription>
            </Field>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-[3fr_2fr]">
              <Segmented
                label={copy.look}
                labels={copy.looks}
                onChange={setLook}
                value={look}
                values={LOOK_PRESETS}
              />
              <Segmented
                label={copy.theme}
                labels={copy.themes}
                onChange={setTheme}
                value={theme}
                values={VIDEO_THEMES}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>{copy.cancel}</DialogClose>
            <Button disabled={!ready || media.importing} type="submit">
              {copy.submit}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
}
