import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { runCommand } from "../imports/run-command";
import { vauntTool } from "../setup/vaunt-bin";
import type { Project } from "../storyboard/storyboard-schema";
import { findAudioClip } from "./audio-edits";
import { analyseBeats, BEAT_SAMPLE_RATE, type BeatGrid, beatsFilePath, parseBeatGrid } from "./beat-analysis";
import { type BeatSyncResult, beatSyncProject } from "./beat-snap";

const DECODE_TIMEOUT_MS = 5 * 60 * 1000;

/** Analyses in flight or done this run, by absolute audio path, so concurrent requests share one decode. */
const pending = new Map<string, Promise<BeatGrid | null>>();

/** Decodes the first audio stream of `file` to mono 32-bit float PCM at `sampleRate`. */
export async function decodeMonoPcm(
  file: string,
  sampleRate: number,
  signal?: AbortSignal
): Promise<Float32Array> {
  const pcm = path.join(path.dirname(file), `.beats-${randomUUID()}.pcm`);
  try {
    await runCommand(
      vauntTool("ffmpeg"),
      [
        "-v",
        "error",
        "-y",
        "-i",
        file,
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        String(sampleRate),
        "-f",
        "f32le",
        pcm,
      ],
      { timeout: DECODE_TIMEOUT_MS, signal }
    );
    // Copied out of the Buffer, whose offset into a shared pool needn't be 4-byte aligned.
    const bytes = new Uint8Array(await readFile(pcm));
    return new Float32Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 4));
  } finally {
    await rm(pcm, { force: true });
  }
}

/** The beat grid cached beside `file` (project-relative), or null when there's none yet. */
export async function readBeatGrid(projectDir: string, file: string): Promise<BeatGrid | null> {
  const json = await readFile(path.join(projectDir, beatsFilePath(file)), "utf8").catch(() => null);
  if (json === null) return null;
  try {
    return parseBeatGrid(JSON.parse(json));
  } catch {
    return null;
  }
}

/**
 * The beat grid of a project's audio file, analysed and written to `<file>.beats.json` the first time it's
 * asked for. Null when the file can't be decoded or has no steady beat; that answer is remembered for the
 * rest of the run rather than written, so a later, better analyser gets another go.
 */
export function ensureBeatGrid({
  projectDir,
  file,
  signal,
}: {
  projectDir: string;
  file: string;
  signal?: AbortSignal;
}): Promise<BeatGrid | null> {
  const absolute = path.join(projectDir, file);
  const inFlight = pending.get(absolute);
  if (inFlight) return inFlight;
  const work = (async () => {
    const cached = await readBeatGrid(projectDir, file);
    if (cached) return cached;
    const samples = await decodeMonoPcm(absolute, BEAT_SAMPLE_RATE, signal);
    const grid = analyseBeats(samples, BEAT_SAMPLE_RATE);
    if (grid) await writeFile(path.join(projectDir, beatsFilePath(file)), JSON.stringify(grid));
    return grid;
  })().catch(() => {
    // A failed decode (an aborted request, a file mid-write) is worth retrying next time.
    pending.delete(absolute);
    return null;
  });
  pending.set(absolute, work);
  return work;
}

/**
 * `beatSyncProject` for a project on disk: analyses (or reads) the music clip's beat grid first. Null when the
 * clip isn't in the project or its music has no beat to find.
 */
export async function beatSyncProjectFile({
  projectDir,
  project,
  musicClipId,
  options,
}: {
  projectDir: string;
  project: Project;
  musicClipId: string;
  options?: Parameters<typeof beatSyncProject>[3];
}): Promise<(BeatSyncResult & { grid: BeatGrid }) | null> {
  const clip = findAudioClip(project, musicClipId)?.clip;
  if (!clip) return null;
  const grid = await ensureBeatGrid({ projectDir, file: clip.file });
  return grid ? { ...beatSyncProject(project, musicClipId, grid, options), grid } : null;
}
