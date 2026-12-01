import { readFileSync } from "node:fs";
import { BOARD_NODE_KINDS } from "@coss/vaunt-engine/storyboard/board-schema";
import { describe, expect, it } from "vitest";
import { CLIP_KIND_TONE, SOURCE_SCENE_KIND, toneOfSource } from "./clip-kind-tone";

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");

describe("clip kind tones", () => {
  it("gives every scene kind its own colour", () => {
    const icons = BOARD_NODE_KINDS.map((kind) => CLIP_KIND_TONE[kind].icon);
    expect(new Set(icons).size).toBe(BOARD_NODE_KINDS.length);
  });

  it("uses tokens defined for light and dark", () => {
    for (const kind of BOARD_NODE_KINDS) {
      const token = CLIP_KIND_TONE[kind].icon.match(/--studio-[a-z]+/)?.[0];
      expect(token).toBeDefined();
      expect(css.split(`${token}:`).length - 1).toBe(2);
    }
  });

  it("colours a clip like the node it syncs to", () => {
    expect(SOURCE_SCENE_KIND).toEqual({
      recording: "recording",
      import: "media",
      image: "media",
      text: "text",
    });
    expect(toneOfSource("image")).toBe(CLIP_KIND_TONE.media);
    expect(toneOfSource("recording")).toBe(CLIP_KIND_TONE.recording);
  });
});
