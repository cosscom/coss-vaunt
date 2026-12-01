import type { Board, BoardNode } from "@coss/vaunt-engine/storyboard/board-schema";
import { createProject, createTextClip } from "@coss/vaunt-engine/storyboard/storyboard-factories";
import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { describe, expect, it } from "vitest";
import { type GenerationPlaceholder, generationLayout, pendingOverlaps } from "./generation-placeholders";
import { scenesToLand } from "./generation-stream";

const text = (id: string, duration: number): BoardNode => ({
  id,
  kind: "text",
  title: id.toUpperCase(),
  notes: "",
  duration,
  position: { x: 0, y: 0 },
  words: id,
});
const board: Board = {
  brief: "",
  nodes: [text("a", 2), text("b", 4), text("c", 3)],
  edges: [
    { id: "ab", from: "a", to: "b", transition: "crossfade", transitionSeconds: 0.5 },
    { id: "bc", from: "b", to: "c", transition: "cut", transitionSeconds: 0 },
  ],
};
const empty: Project = createProject({ name: "Demo", now: new Date("2026-11-18T08:00:00Z") });
const withClip = (nodeId: string, start: number, duration: number): Project => ({
  ...empty,
  videoTracks: [
    {
      ...empty.videoTracks[0],
      clips: [{ ...createTextClip({ text: nodeId }), start, duration, storyboardNodeId: nodeId }],
    },
  ],
});

describe("generationPlaceholders", () => {
  it("lays every pending scene out from the board, with its transition's overlap", () => {
    expect(
      generationLayout(empty, board, new Set(["a", "b", "c"])).placeholders.map(
        ({ nodeId, start, duration }) => [nodeId, start, duration]
      )
    ).toEqual([
      ["a", 0, 2],
      ["b", 1.5, 4],
      ["c", 5.5, 3],
    ]);
  });

  it("follows the clips that already landed and skips scenes that aren't pending", () => {
    const { placeholders } = generationLayout(withClip("a", 0, 3), board, new Set(["a", "c"]));
    expect(placeholders.map(({ nodeId, start }) => [nodeId, start])).toEqual([["c", 3]]);
  });

  it("marks a finished scene that's waiting its turn as ready", () => {
    const [a, b] = generationLayout(empty, board, new Set(["a", "b"]), new Set(["b"])).placeholders;
    expect([a?.ready, b?.ready]).toEqual([false, true]);
  });

  it("draws later clips along so a placeholder doesn't cover them", () => {
    // "c" already has a clip right after "a": "b" is generating between them.
    const project: Project = {
      ...empty,
      videoTracks: [
        {
          ...empty.videoTracks[0],
          clips: [
            { ...createTextClip({ text: "a" }), id: "clip-a", start: 0, duration: 2, storyboardNodeId: "a" },
            { ...createTextClip({ text: "c" }), id: "clip-c", start: 2, duration: 3, storyboardNodeId: "c" },
          ],
        },
      ],
    };
    const { placeholders, shifts } = generationLayout(project, board, new Set(["b"]));
    expect(placeholders.map(({ nodeId, start, duration }) => [nodeId, start, duration])).toEqual([
      ["b", 1.5, 4],
    ]);
    // "b" ends at 5.5 and the join into "c" is a cut, so "c" is drawn from 5.5: 3.5 s later than it is.
    expect(shifts.get("clip-c")).toBe(3.5);
    expect(shifts.has("clip-a")).toBe(false);
  });

  it("draws nothing when nothing is pending", () => {
    expect(generationLayout(empty, board, new Set()).placeholders).toEqual([]);
  });
});

describe("scenesToLand", () => {
  const clip = [createTextClip({ text: "x" })];
  it("holds a finished scene until every scene before it has landed or failed", () => {
    const order = ["a", "b", "c"];
    expect(scenesToLand(order, new Map([["b", clip]]), new Set())).toEqual([]);
    expect(
      scenesToLand(
        order,
        new Map([
          ["a", null],
          ["b", clip],
        ]),
        new Set()
      )
    ).toEqual(["b"]);
    expect(
      scenesToLand(
        order,
        new Map([
          ["a", clip],
          ["b", clip],
          ["c", clip],
        ]),
        new Set(["a"])
      )
    ).toEqual(["b", "c"]);
  });
});

describe("pendingOverlaps", () => {
  const placeholder = (nodeId: string, start: number, duration: number): GenerationPlaceholder => ({
    nodeId,
    title: nodeId,
    kind: "text",
    trackIndex: 0,
    start,
    duration,
    ready: false,
  });

  it("finds the transitions that touch a placeholder, and leaves clip-to-clip ones to the track", () => {
    const clips = [
      { id: "a", start: 0, duration: 3 },
      { id: "b", start: 2.4, duration: 3 },
    ];
    const overlaps = pendingOverlaps(clips, [placeholder("p", 4.4, 3), placeholder("q", 6.6, 2)]);
    expect(overlaps).toEqual([
      { start: 4.4, end: 5.4, outgoingId: "b", incomingId: "p" },
      { start: 6.6, end: 7.4, outgoingId: "p", incomingId: "q" },
    ]);
  });

  it("ignores neighbours that only touch", () => {
    expect(pendingOverlaps([{ id: "a", start: 0, duration: 3 }], [placeholder("p", 3, 2)])).toEqual([]);
  });
});
