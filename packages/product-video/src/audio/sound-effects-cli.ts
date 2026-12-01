import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SOUND_EFFECT_IDS, SOUND_EFFECTS, soundEffectWav } from "./sound-effect-library";

/**
 * Renders the built-in sound effects to a folder to listen to: `bun run --cwd packages/product-video sfx
 * [dir]` (default /tmp/sfx). Projects don't need this; they get the same files on first use.
 */
async function main(): Promise<void> {
  const dir = path.resolve(process.argv[2] ?? "/tmp/sfx");
  await mkdir(dir, { recursive: true });
  let total = 0;
  for (const id of SOUND_EFFECT_IDS) {
    const bytes = new Uint8Array(soundEffectWav(id));
    const file = path.join(dir, `${id}.wav`);
    await writeFile(file, bytes);
    total += bytes.byteLength;
    const { duration, sampleRate } = SOUND_EFFECTS[id];
    console.log(
      `${file}  ${duration}s  ${sampleRate / 1000} kHz  ${(bytes.byteLength / 1024).toFixed(1)} KB`
    );
  }
  console.log(`${SOUND_EFFECT_IDS.length} files, ${(total / 1024).toFixed(1)} KB`);
}

void main();
