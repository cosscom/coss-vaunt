import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  SOUND_EFFECT_IDS,
  SOUND_EFFECTS,
  type SoundEffectId,
  soundEffectFile,
  soundEffectForFile,
  soundEffectWav,
  synthesizeSoundEffect,
} from "./sound-effect-library";
import { computePeaks, peaksFilePath } from "./waveform-peaks";

async function writeAtomically(file: string, data: string | Uint8Array): Promise<void> {
  const partial = `${file}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, data);
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
}

/** Writes one effect's WAV and its waveform peaks under `dir`, at the project-relative path it lives at. */
async function writeSoundEffect(dir: string, id: SoundEffectId): Promise<void> {
  const relative = soundEffectFile(id);
  const file = path.join(dir, relative);
  await mkdir(path.dirname(file), { recursive: true });
  const peaks = computePeaks(synthesizeSoundEffect(id), SOUND_EFFECTS[id].sampleRate);
  await writeAtomically(path.join(dir, peaksFilePath(relative)), JSON.stringify(peaks));
  await writeAtomically(file, new Uint8Array(soundEffectWav(id)));
}

const exists = (file: string) =>
  stat(file).then(
    (info) => info.isFile(),
    () => false
  );

/**
 * Built-in effects are written into a project the first time something asks for one (the file route, for
 * playback, waveforms and export), so they travel with the project folder. `relative` is the requested
 * project path, a WAV or its peaks; anything else, or a project folder that doesn't exist, is left alone. True
 * when it was written just now.
 */
export async function ensureSoundEffectFile(projectDir: string, relative: string): Promise<boolean> {
  const id = soundEffectForFile(relative.replace(/\.peaks\.json$/, ""));
  if (
    !id ||
    !(await stat(projectDir).then(
      (info) => info.isDirectory(),
      () => false
    ))
  )
    return false;
  const wav = path.join(projectDir, soundEffectFile(id));
  const peaks = path.join(projectDir, peaksFilePath(soundEffectFile(id)));
  if ((await exists(wav)) && (await exists(peaks))) return false;
  await writeSoundEffect(projectDir, id);
  return true;
}

/** Every built-in effect under `dir` (in its `sfx/` folder), e.g. to listen to them. Returns the WAV paths. */
export async function writeSoundEffectLibrary(dir: string): Promise<string[]> {
  for (const id of SOUND_EFFECT_IDS) await writeSoundEffect(dir, id);
  return SOUND_EFFECT_IDS.map((id) => path.join(dir, soundEffectFile(id)));
}
