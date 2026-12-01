import { describe, expect, it } from "vitest";
import type { BeatGrid } from "../audio/beat-analysis";
import { LOOK_CINEMATIC, LOOK_SUBTLE } from "../stage/film-look";
import type { Board } from "../storyboard/board-schema";
import { syncBoardEdits } from "../storyboard/board-sync";
import { createProject } from "../storyboard/storyboard-factories";
import { type Clip, type Project, projectSchema } from "../storyboard/storyboard-schema";
import { type AgentEvent, agentTools, bragToolInputSchema } from "./agent-chat";
import type { BoardDraft } from "./board-draft";
import {
  type BragDeps,
  type BragEvent,
  type BragRequest,
  bragRequestSchema,
  fillMissingShots,
  layDraftClips,
  runBrag,
  snapTakeToBeats,
  syncToMusic,
  videoEnd,
} from "./brag";
import { bragDirection, draftBragBoard } from "./brag-draft";
import { type GenerateBoardDeps, generateBoard } from "./generate-board";
import type { GenerationEvent } from "./generation-events";

/** 120 BPM from 0 s: a beat every half second, a bar every two. */
const GRID: BeatGrid = {
  version: 1,
  bpm: 120,
  offset: 0,
  beats: Array.from({ length: 241 }, (_, index) => index * 0.5),
  downbeats: Array.from({ length: 61 }, (_, index) => index * 2),
  sections: [{ start: 0, bpm: 120 }],
  confidence: 0.9,
  duration: 120,
};

const MUSIC = { file: "imports/track.mp3", name: "Track", fileDuration: 120 };

/** A brag board: hook, two recordings, end card; durations a little off the beat. */
const BOARD: Board = {
  brief: "Show off agent bookings",
  nodes: [
    {
      id: "hook",
      kind: "text",
      title: "Hook",
      notes: "",
      duration: 1.8,
      position: { x: 0, y: 0 },
      words: "Booking, done",
    },
    {
      id: "ask",
      kind: "recording",
      title: "Ask",
      notes: "Type a request",
      duration: 4.3,
      position: { x: 0, y: 1 },
      route: "/home",
      startFrom: "fresh",
      shots: [{ kind: "establish" }, { kind: "push-in", action: 1 }],
    },
    {
      id: "confirm",
      kind: "recording",
      title: "Confirm",
      notes: "Click Confirm",
      duration: 3.7,
      position: { x: 0, y: 2 },
      route: "/home",
      startFrom: "previous",
    },
    {
      id: "end",
      kind: "text",
      title: "End",
      notes: "",
      duration: 2.2,
      position: { x: 0, y: 3 },
      words: "Try it today",
    },
  ],
  edges: [
    { id: "e1", from: "hook", to: "ask", transition: "cut", transitionSeconds: 0 },
    { id: "e2", from: "ask", to: "confirm", transition: "cut", transitionSeconds: 0 },
    { id: "e3", from: "confirm", to: "end", transition: "crossfade", transitionSeconds: 0.4 },
  ],
};

const recordingsOf = (project: Project) =>
  project.videoTracks.flatMap((track) => track.clips).filter((clip) => clip.source.kind === "recording");

type Call = { name: string; project?: Project; detail?: unknown };

/**
 * The editor's side of a brag run, in memory: edits sync the board and timeline the way the editor's do and are
 * refused when the result isn't a valid project; `record` lands a take with a click per scene.
 */
function fakeEditor({
  record,
  abortDuring,
}: {
  record?: BragDeps["record"];
  abortDuring?: "draft" | "record";
} = {}) {
  let project = createProject({ name: "Brag", now: new Date("2026-12-01T08:00:00Z") });
  const calls: Call[] = [];
  const events: BragEvent[] = [];
  const controller = new AbortController();
  let ids = 0;
  const deps: BragDeps = {
    signal: controller.signal,
    newId: () => `id-${++ids}`,
    project: () => project,
    beatGrid: async (file) => {
      calls.push({ name: "beatGrid", detail: file });
      return GRID;
    },
    draft: async (request) => {
      calls.push({ name: "draft", detail: request });
      if (abortDuring === "draft") controller.abort();
      return { board: BOARD, rationale: "A hook, two moments, an end card." };
    },
    edit: (step, update, options) => {
      const next = syncBoardEdits(project, update(project), options).project;
      if (!projectSchema.safeParse(next).success) return false;
      project = next;
      calls.push({ name: `edit:${step}`, project });
      return true;
    },
    record:
      record ??
      (async (request, onProgress) => {
        calls.push({ name: "record", project, detail: request });
        const ids = request.board.nodes.map((node) => node.id);
        for (const [index] of ids.entries()) onProgress(index + 1, ids.length);
        if (abortDuring === "record") {
          controller.abort();
          return { done: ids.slice(0, 1), failed: ids.slice(1), stopped: true };
        }
        // Each recording lands a take: a click a second in.
        project = {
          ...project,
          videoTracks: project.videoTracks.map((track) => ({
            ...track,
            clips: track.clips.map(
              (clip): Clip =>
                clip.source.kind === "recording"
                  ? {
                      ...clip,
                      shots: undefined,
                      source: { ...clip.source, actions: [{ kind: "click", at: 1, target: "#go" }] },
                    }
                  : clip
            ),
          })),
        };
        return { done: ids, failed: [], stopped: false };
      }),
  };
  return {
    deps,
    calls,
    events,
    emit: (event: BragEvent) => events.push(event),
    project: () => project,
    controller,
  };
}

const request = (extra: Partial<BragRequest> = {}): BragRequest => ({
  brief: "Show off agent bookings",
  ...extra,
});

describe("runBrag", () => {
  it("drafts, syncs to the music, records, then finishes, in that order", async () => {
    const run = fakeEditor();
    const outcome = await runBrag(request({ music: MUSIC, theme: "dark" }), run.emit, run.deps);
    expect(outcome).toEqual({ status: "finished", failed: [] });
    expect(run.calls.map((call) => call.name)).toEqual([
      "beatGrid",
      "draft",
      "edit:draft",
      "edit:lay out",
      "edit:music",
      "record",
      "edit:finish",
    ]);
    // The planner hears the tempo, so it can plan in bars.
    expect(run.calls[1].detail).toMatchObject({ brief: "Show off agent bookings", bpm: 120 });

    // By the time anything records, the music is under the video and every cut is on a beat.
    const atRecord = run.calls.find((call) => call.name === "record");
    const before = atRecord?.project as Project;
    const music = before.audioTracks.flatMap((track) => track.clips).find((clip) => clip.kind === "music");
    expect(music).toMatchObject({ file: MUSIC.file, start: 0 });
    expect(atRecord?.detail).toMatchObject({ beatSync: { musicClipId: music?.id } });
    const scenes = before.videoTracks[0].clips;
    expect(scenes).toHaveLength(4);
    for (const clip of scenes.slice(0, 2)) expect((clip.start + clip.duration) % 0.5).toBeCloseTo(0, 6);
    expect(videoEnd(before) % 0.5).toBeCloseTo(0, 6);
    expect(music?.duration).toBeCloseTo(videoEnd(before), 6);
    expect(before.settings.theme).toBe("dark");
    // The board's durations follow the snapped clips, so generation keeps them.
    expect(before.storyboard?.nodes.find((node) => node.id === "hook")?.duration).toBe(scenes[0].duration);

    // The look and sound effects come after recording.
    const finished = run.project();
    expect(finished.settings.look).toEqual(LOOK_CINEMATIC);
    expect(before.settings.look).toBeUndefined();
    expect(finished.audioTracks.some((track) => track.clips.some((clip) => clip.auto))).toBe(true);
    expect(recordingsOf(finished).every((clip) => (clip.shots?.length ?? 0) > 0)).toBe(true);
    expect(projectSchema.safeParse(finished).success).toBe(true);

    expect(run.events.filter((event) => event.type === "step").map((event) => event.step)).toEqual([
      "drafting",
      "syncing",
      "recording",
      "finishing",
    ]);
    expect(run.events).toContainEqual({ type: "synced", bpm: 120, snappedCuts: expect.any(Number) });
    expect(run.events).toContainEqual({ type: "recording", done: 4, total: 4 });
    expect(run.events.at(-1)).toMatchObject({ type: "finished", look: "cinematic", failed: [] });
  });

  it("skips the music without any, and respects the author's look", async () => {
    const run = fakeEditor();
    await runBrag(request({ look: "subtle" }), run.emit, run.deps);
    expect(run.calls.map((call) => call.name)).toEqual([
      "draft",
      "edit:draft",
      "edit:lay out",
      "record",
      "edit:finish",
    ]);
    expect(run.calls[0].detail).not.toHaveProperty("bpm");
    expect(run.calls.find((call) => call.name === "record")?.detail).not.toHaveProperty("beatSync");
    expect(run.events).toContainEqual({ type: "synced", bpm: null, snappedCuts: 0 });
    expect(run.project().settings.look).toEqual(LOOK_SUBTLE);
    expect(
      run
        .project()
        .audioTracks.flatMap((track) => track.clips)
        .some((clip) => clip.kind === "music")
    ).toBe(false);
  });

  it("stops while recording without finishing; finished scenes keep their clips", async () => {
    const run = fakeEditor({ abortDuring: "record" });
    const outcome = await runBrag(request({ music: MUSIC }), run.emit, run.deps);
    expect(outcome).toEqual({ status: "stopped" });
    expect(run.calls.map((call) => call.name)).not.toContain("edit:finish");
    expect(run.events.at(-1)).toEqual({ type: "stopped" });
    expect(run.project().settings.look).toBeUndefined();
  });

  it("stops after drafting without touching the board", async () => {
    const run = fakeEditor({ abortDuring: "draft" });
    expect(await runBrag(request(), run.emit, run.deps)).toEqual({ status: "stopped" });
    expect(run.calls.map((call) => call.name)).toEqual(["draft"]);
    expect(run.events).toEqual([{ type: "step", step: "drafting" }, { type: "stopped" }]);
  });

  it("reports a failed draft and failed scenes", async () => {
    const failing = fakeEditor();
    failing.deps.draft = async () => {
      throw new Error("The app can't show that");
    };
    expect(await runBrag(request(), failing.emit, failing.deps)).toEqual({
      status: "failed",
      message: "The app can't show that",
    });
    expect(failing.events.at(-1)).toEqual({ type: "error", message: "The app can't show that" });

    const partial = fakeEditor({
      record: async () => ({ done: ["hook", "end"], failed: ["ask", "confirm"], stopped: false }),
    });
    const outcome = await runBrag(request(), partial.emit, partial.deps);
    expect(outcome).toEqual({ status: "finished", failed: ["ask", "confirm"] });
    // The finish still runs, so the parts that recorded get their look; Generate retries the rest.
    expect(partial.project().settings.look).toEqual(LOOK_CINEMATIC);
  });
});

describe("brag steps", () => {
  const drafted = (): Project => ({
    ...createProject({ name: "Brag", now: new Date("2026-12-01T08:00:00Z") }),
    storyboard: BOARD,
  });

  it("lays a stand-in clip for every scene, in story order, with a camera on each recording", () => {
    const laid = layDraftClips(drafted());
    const clips = laid.videoTracks[0].clips;
    expect(clips.map((clip) => clip.storyboardNodeId)).toEqual(["hook", "ask", "confirm", "end"]);
    expect(projectSchema.safeParse(laid).success).toBe(true);
    for (const clip of clips.filter((candidate) => candidate.source.kind === "recording"))
      expect(clip.shots?.length).toBeGreaterThan(0);
    // The continuing recording replays the one before it.
    const [, ask, confirm] = clips;
    expect(confirm.source.kind === "recording" && confirm.source.startFrom).toEqual({ clipId: ask.id });
    // Running again changes nothing.
    expect(layDraftClips(laid)).toBe(laid);
  });

  it("reuses the music clip on a second run instead of stacking another", () => {
    const laid = layDraftClips(drafted());
    const first = syncToMusic(laid, MUSIC, GRID, () => "music-1");
    const second = syncToMusic(first.project, MUSIC, GRID, () => "music-2");
    expect(second.musicClipId).toBe("music-1");
    expect(second.project.audioTracks.flatMap((track) => track.clips)).toHaveLength(1);
    expect(projectSchema.safeParse(second.project).success).toBe(true);
  });

  it("snaps a take's click onto the beat and re-directs its camera", () => {
    const synced = syncToMusic(layDraftClips(drafted()), MUSIC, GRID, () => "music");
    const ask = recordingsOf(synced.project)[0];
    const scripted: Project = {
      ...synced.project,
      videoTracks: synced.project.videoTracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          clip.id === ask.id && clip.source.kind === "recording"
            ? { ...clip, source: { ...clip.source, actions: [{ kind: "click", at: 1.13, target: "#go" }] } }
            : clip
        ),
      })),
    };
    const snapped = snapTakeToBeats(scripted, ask.id, "music", GRID);
    const clip = recordingsOf(snapped).find((candidate) => candidate.id === ask.id);
    if (clip?.source.kind !== "recording") throw new Error("no recording");
    const at = clip.start + clip.source.actions[0].at;
    expect((at * 4) % 1).toBeCloseTo(0, 6);
    expect(clip.shots?.[1]?.target).toEqual({ actionIndex: 0 });
  });

  it("gives every recording without shots a camera", () => {
    const laid = layDraftClips(drafted());
    const bare: Project = {
      ...laid,
      videoTracks: laid.videoTracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => ({ ...clip, shots: undefined })),
      })),
    };
    const { project, filled } = fillMissingShots(bare);
    expect(filled).toBe(2);
    expect(recordingsOf(project).every((clip) => (clip.shots?.length ?? 0) > 0)).toBe(true);
  });
});

describe("generateBoard's beforeRecord hook", () => {
  it("records the take as the hook leaves it", async () => {
    const recorded: Project[] = [];
    const events: GenerationEvent[] = [];
    const project = {
      ...createProject({ name: "Demo", now: new Date("2026-12-01T08:00:00Z") }),
      storyboard: BOARD,
    };
    const deps: GenerateBoardDeps = {
      explore: async () => ({ script: { actions: [{ kind: "click", at: 1.1, target: "#go" }] } }),
      rehearse: async () => ({ replyEndsAt: null }),
      record: async ({ project: withClip }) => {
        recorded.push(withClip);
        return { directory: "takes/x" };
      },
      beforeRecord: (placed, clipId) => ({
        ...placed,
        videoTracks: placed.videoTracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            clip.id === clipId && clip.source.kind === "recording"
              ? { ...clip, source: { ...clip.source, actions: [{ kind: "click", at: 1, target: "#go" }] } }
              : clip
          ),
        })),
      }),
    };
    await generateBoard({
      project,
      board: BOARD,
      nodeIds: ["ask"],
      emit: (event) => events.push(event),
      deps,
    });
    const take = recordingsOf(recorded[0])[0];
    expect(take.source.kind === "recording" && take.source.actions[0].at).toBe(1);
    const done = events.find((event) => "status" in event && event.status === "done");
    const clip = done && "clips" in done ? done.clips?.[0] : undefined;
    expect(clip?.source.kind === "recording" && clip.source.actions[0].at).toBe(1);
  });
});

describe("brag drafting", () => {
  it("asks for scene lengths in whole bars when there's a tempo", () => {
    expect(bragDirection()).not.toContain("BPM");
    const direction = bragDirection({ bpm: 120 });
    expect(direction).toContain("120 BPM");
    expect(direction).toContain("one bar is 2 s");
    expect(direction).toContain("at most 8 words");
  });

  it("drafts with the brag direction in the planner's system prompt", async () => {
    const draft: BoardDraft = {
      brief: "x",
      rationale: "Because.",
      nodes: [{ id: "hook", kind: "text", title: "Hook", notes: "", duration: 2, words: "Hi" }],
      edges: [],
    };
    let system = "";
    const result = await draftBragBoard(
      { brief: "Show off bookings", bpm: 100 },
      {
        pages: [],
        planner: async (request) => {
          system = request.system;
          return draft;
        },
      }
    );
    expect(system).toContain("This video\nA launch video");
    expect(system).toContain("100 BPM");
    expect(result.board.nodes).toHaveLength(1);
  });
});

describe("makeBragVideo", () => {
  it("hands the studio the request and says it's under way", async () => {
    const events: AgentEvent[] = [];
    const tools = agentTools(BOARD, (event) => events.push(event), { pages: [] });
    const tool = tools.makeBragVideo as { execute: (input: unknown, options: unknown) => Promise<unknown> };
    const input = { brief: "Bookings by agent", musicFile: "imports/track.mp3", theme: "dark" };
    expect(await tool.execute(input, {})).toMatchObject({ started: true });
    expect(events).toEqual([{ type: "brag", request: input }]);
  });

  it("needs a brief and takes only known looks and themes", () => {
    expect(bragToolInputSchema.safeParse({ brief: "" }).success).toBe(false);
    expect(bragToolInputSchema.safeParse({ brief: "x", look: "neon" }).success).toBe(false);
    expect(bragToolInputSchema.safeParse({ brief: "x", look: "subtle", length: 30 }).success).toBe(true);
    expect(bragRequestSchema.safeParse({ brief: "x", music: { file: "a.mp3" } }).success).toBe(false);
  });
});
