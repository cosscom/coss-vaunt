import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureSoundEffectFile } from "./sound-effect-files";
import { parsePeaksFile } from "./waveform-peaks";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vaunt-sfx-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ensureSoundEffectFile", () => {
  it("writes a built-in effect and its peaks on first request, once", async () => {
    expect(await ensureSoundEffectFile(dir, "sfx/click-1.wav.peaks.json")).toBe(true);
    const wav = await readFile(path.join(dir, "sfx/click-1.wav"));
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(
      parsePeaksFile(JSON.parse(await readFile(path.join(dir, "sfx/click-1.wav.peaks.json"), "utf8")))
    ).not.toBeNull();
    const before = (await stat(path.join(dir, "sfx/click-1.wav"))).mtimeMs;
    expect(await ensureSoundEffectFile(dir, "sfx/click-1.wav")).toBe(false);
    expect((await stat(path.join(dir, "sfx/click-1.wav"))).mtimeMs).toBe(before);
  });

  it("ignores files that aren't built-in effects, and projects that don't exist", async () => {
    expect(await ensureSoundEffectFile(dir, "sfx/other.wav")).toBe(false);
    expect(await ensureSoundEffectFile(dir, "imports/click-1.wav")).toBe(false);
    expect(await ensureSoundEffectFile(path.join(dir, "missing"), "sfx/click-1.wav")).toBe(false);
  });
});
