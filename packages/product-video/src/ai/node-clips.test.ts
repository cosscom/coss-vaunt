import { describe, expect, it } from "vitest";
import type { BoardNode } from "../storyboard/board-schema";
import {
  defaultTextEffect,
  mediaClipForNode,
  recordingClipForNode,
  recordingDuration,
  textClipForNode,
  textEffectFor,
} from "./node-clips";

const text = (
  overrides: Partial<Extract<BoardNode, { kind: "text" }>> = {}
): Extract<BoardNode, { kind: "text" }> => ({
  id: "t",
  kind: "text",
  title: "Hook",
  notes: "",
  duration: 2.5,
  position: { x: 0, y: 0 },
  words: "Meet your agent",
  ...overrides,
});

const neverPick = async () => {
  throw new Error("The model shouldn't be asked");
};

describe("textEffectFor", () => {
  it("keeps the node's own effect", async () => {
    expect(await textEffectFor(text({ effect: "typewriter" }), neverPick)).toBe("typewriter");
  });

  it("asks the model only when the node has direction", async () => {
    expect(await textEffectFor(text({ notes: "Make it feel calm" }), async () => "soft-blur-in")).toBe(
      "soft-blur-in"
    );
    expect(await textEffectFor(text(), neverPick)).toBe(defaultTextEffect("Meet your agent"));
  });

  it("defaults by length", () => {
    expect(defaultTextEffect("Cal.com")).toBe("spring-scale-in");
    expect(defaultTextEffect("Book your next meeting in one line")).toBe("per-word-crossfade");
    expect(defaultTextEffect("one two three four five six seven eight nine")).toBe("line-by-line-slide");
  });
});

describe("textClipForNode", () => {
  it("makes a text clip that remembers its node", () => {
    const clip = textClipForNode(text(), "typewriter", "clip-1");
    expect(clip).toMatchObject({ id: "clip-1", duration: 2.5, storyboardNodeId: "t", name: "Hook" });
    expect(clip.source).toMatchObject({ kind: "text", text: "Meet your agent", effectIn: "typewriter" });
  });

  it("refuses empty words", () => {
    expect(() => textClipForNode(text({ words: " " }), "typewriter")).toThrow("Add the words to show");
  });
});

describe("mediaClipForNode", () => {
  it("asks for a file when there is none", async () => {
    await expect(
      mediaClipForNode(
        { id: "m", kind: "media", title: "Logo", notes: "", duration: 2, position: { x: 0, y: 0 } },
        "/tmp"
      )
    ).rejects.toThrow("Pick a file");
  });
});

describe("recordingDuration", () => {
  it("keeps the planned length when the scene shows no reply", () => {
    expect(recordingDuration(5, null)).toBe(5);
  });

  it("lengthens the scene so the reply can be read, within the recording limit", () => {
    expect(recordingDuration(4, 2.2)).toBe(5);
    expect(recordingDuration(6, 2)).toBe(6);
    expect(recordingDuration(4, 7)).toBe(9.5);
    expect(recordingDuration(50, 59)).toBe(60);
  });
});

describe("recordingClipForNode", () => {
  const node: Extract<BoardNode, { kind: "recording" }> = {
    id: "r",
    kind: "recording",
    title: "Save",
    notes: "",
    duration: 8,
    position: { x: 0, y: 0 },
    route: "/settings",
    startFrom: "fresh",
  };
  const actions = [
    { kind: "click" as const, at: 2, target: "#name" },
    { kind: "click" as const, at: 5, target: "#save" },
  ];

  it("directs the camera automatically when the scene has no shots", () => {
    const clip = recordingClipForNode(node, { actions, duration: 9 });
    expect(clip.shots?.map((shot) => shot.kind)).toEqual(["establish", "push-in", "rack-focus", "pull-out"]);
  });

  it("lays the director's beats onto the recorded actions", () => {
    const clip = recordingClipForNode(
      { ...node, shots: [{ kind: "hero-orbit" }, { kind: "push-in", action: 2 }] },
      { actions }
    );
    expect(clip.shots).toEqual([
      { kind: "hero-orbit", start: 0, end: 4.9 },
      { kind: "push-in", start: 4.5, end: 8, target: { actionIndex: 1 } },
    ]);
  });
});
