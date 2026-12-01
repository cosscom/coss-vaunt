import { execFile } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  type BrowserContext,
  type CDPSession,
  chromium,
  type Page,
  type Request,
  type Route,
} from "playwright";
import { readAppLogin } from "../project-store/file-project-store";
import type { AppLogin } from "../project-store/project-store";
import { vauntTool } from "../setup/vaunt-bin";
import { isolatedSelectors } from "../stage/isolate";
import { MAX_RECORDING_SECONDS, type Project } from "../storyboard/storyboard-schema";
import { type FrameInput, scheduleActions } from "./action-schedule";
import {
  AppReplyError,
  createReplyRecorder,
  type PageReply,
  pageReply,
  type ReplyEvent,
  type ReplyRecorder,
  readAppReplies,
} from "./app-replies";
import { signIn } from "./app-sign-in";
import { type AttentionFrame, attentionTrack, typingFrames } from "./attention-track";
import { type CaptureSpec, captureHash, captureHashesForClip, captureSpecFor } from "./capture-hash";
import { cursorPointAtFrame, type Point, restPoint } from "./cursor-path";
import { ffmpegHasEncoder } from "./ffmpeg";
import { assertAllowedRecordingHost } from "./host-allowlist";
import type { RecordingPhase, RecordingProgress } from "./recording-events";
import {
  type CursorSample,
  frameFileName,
  RECORDING_MANIFEST_FILE,
  type RecordedElement,
  type RecordingManifest,
  type Rect,
  recordingDirectory,
} from "./recording-manifest";
import {
  LIVE_REPLY_HEADER,
  type PageAttention,
  type PageRect,
  recordingRuntimeScript,
} from "./recording-page-runtime";
import { findClip, readRecordingManifest } from "./recording-status";
import { writeRecordingVideo } from "./recording-video";
import type { ReplayStep } from "./replay-chain";

const runFile = promisify(execFile);

/** How long a missing target may take to appear before the recording fails. */
export const TARGET_TIMEOUT_MS = 10_000;
const SETTLE_TIMEOUT_MS = 10_000;
/** How long the app gets to answer a chat message the first time, in real time. */
const REPLY_TIMEOUT_MS = 180_000;
const REPLY_POLL_MS = 200;
const PREROLL_STEPS = 30;
const PREROLL_STEP_MS = 100;
const PAGE_SEED = 20_261_118;

/**
 * The page's randomness for one take: the same every time that take is recorded, so its pixels match, but
 * different for every script. Apps name new server-side things with `crypto.randomUUID()` (a chat session, a
 * draft); one seed for every recording gave them all the same "new" chat session, and the app refused the second
 * conversation in it.
 */
function takeSeed(spec: CaptureSpec): number {
  return (Number.parseInt(captureHash(spec).slice(0, 8), 16) ^ PAGE_SEED) >>> 0;
}
const REPLAY_FPS = 10;
const PROXY_DPR = 1;

const BASE_CSS = [
  "*, *::before, *::after { cursor: none !important; caret-color: transparent !important; }",
  "nextjs-portal { display: none !important; }",
].join("\n");

export type RecordClipResult = {
  manifest: RecordingManifest;
  /** Absolute folder holding `manifest.json`, `frames/` and `proxy/`. */
  directory: string;
  /** True when a recording for this capture hash already existed and nothing was recorded. */
  reused: boolean;
  secondsPerFrame: number | null;
};

/** Records one clip into `<projectDir>/recordings/<clipId>/<captureHash>/`, or reuses the existing recording. */
export async function recordClip({
  project,
  clipId,
  theme = project.settings.theme,
  projectDir,
  force = false,
  onProgress = () => undefined,
}: {
  project: Project;
  clipId: string;
  theme?: "light" | "dark";
  projectDir: string;
  force?: boolean;
  onProgress?: (progress: RecordingProgress) => void;
}): Promise<RecordClipResult> {
  const clip = findClip(project, clipId);
  if (!clip) throw new Error(`Clip ${clipId} is not in project ${project.id}`);
  if (clip.source.kind !== "recording") throw new Error(`Clip "${clip.name}" is not a recording`);
  if (clip.duration > MAX_RECORDING_SECONDS) {
    throw new Error(
      `Clip "${clip.name}" is ${clip.duration} s; recorded clips are at most ${MAX_RECORDING_SECONDS} s`
    );
  }
  assertAllowedRecordingHost(project.settings.baseUrl);
  const spec = captureSpecFor({ project, clip, theme });
  const hash = captureHash(spec);
  const directory = path.join(projectDir, recordingDirectory(clip.id, hash));

  const existing = await readRecordingManifest(directory);
  if (existing && !force) return { manifest: existing, directory, reused: true, secondsPerFrame: null };

  const login = await readAppLogin(projectDir);
  const partial = `${directory}.partial-${process.pid}`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(path.join(partial, "frames"), { recursive: true });
  try {
    const { manifest, secondsPerFrame } = await capture({
      spec,
      hash,
      clipId: clip.id,
      baseUrl: project.settings.baseUrl,
      framesDir: path.join(partial, "frames"),
      elements: isolatedSelectors(clip),
      login,
      projectDir,
      onProgress,
    });
    onProgress({ type: "phase", phase: "proxy" });
    const proxy = await writeProxies({ dir: partial, dpr: spec.dpr });
    const video = await writeRecordingVideo({ dir: partial, fps: spec.fps, viewport: spec.viewport });
    const final: RecordingManifest = { ...manifest, proxy, video };
    await writeFile(path.join(partial, RECORDING_MANIFEST_FILE), `${JSON.stringify(final, null, 2)}\n`);
    await rm(directory, { recursive: true, force: true });
    await rename(partial, directory);
    return { manifest: final, directory, reused: false, secondsPerFrame };
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

export type RehearsalResult = {
  /** When the last chat reply the clip shows finishes streaming, in seconds into the clip; null when it shows none. */
  replyEndsAt: number | null;
};

/**
 * Plays a clip exactly as `recordClip` would, on the same fake clock and page runtime, without taking
 * screenshots; throws what the recording would. A missing target's error says when, if ever, it shows up.
 * The app's replies to chat messages are captured here the first time and saved in `projectDir`.
 */
export async function rehearseClip({
  project,
  clipId,
  login,
  projectDir,
}: {
  project: Project;
  clipId: string;
  login: AppLogin | null;
  projectDir: string | null;
}): Promise<RehearsalResult> {
  const clip = findClip(project, clipId);
  if (!clip || clip.source.kind !== "recording")
    throw new Error(`Clip ${clipId} is not a recording in this project`);
  assertAllowedRecordingHost(project.settings.baseUrl);
  const spec = captureSpecFor({ project, clip });
  const { replyEndsAt } = await capture({
    spec,
    hash: captureHash(spec),
    clipId,
    baseUrl: project.settings.baseUrl,
    framesDir: null,
    elements: [],
    login,
    projectDir,
    onProgress: () => undefined,
  });
  return { replyEndsAt };
}

export type MeasureElementsResult = {
  /** Absolute folders of the takes whose manifests now hold the elements. */
  directories: string[];
  frameCount: number;
};

/**
 * Logs the clip's isolated elements into the takes it already has, without recording them again: replays the
 * clip exactly as `rehearseClip` does (same clock, seed and saved replies, so the page lays out the same) and
 * measures the selectors on every frame. Every take of the clip's current script is updated, whatever its DPR,
 * since rects are in CSS px. Throws when the clip has no such take (a pinned older take can't be replayed).
 */
export async function measureClipElements({
  project,
  clipId,
  projectDir,
  selectors,
  onProgress = () => undefined,
}: {
  project: Project;
  clipId: string;
  projectDir: string;
  /** Defaults to what the clip isolates. */
  selectors?: string[];
  onProgress?: (progress: RecordingProgress) => void;
}): Promise<MeasureElementsResult> {
  const clip = findClip(project, clipId);
  if (!clip || clip.source.kind !== "recording")
    throw new Error(`Clip ${clipId} is not a recording in this project`);
  const elements = selectors ?? isolatedSelectors(clip);
  if (elements.length === 0) throw new Error(`Clip "${clip.name}" doesn't isolate anything`);
  assertAllowedRecordingHost(project.settings.baseUrl);
  const spec = captureSpecFor({ project, clip });
  const takes = (
    await Promise.all(
      captureHashesForClip({ project, clip }).map(async (hash) => {
        const directory = path.join(projectDir, recordingDirectory(clip.id, hash));
        const manifest = await readRecordingManifest(directory);
        return manifest ? { directory, manifest } : null;
      })
    )
  ).filter((take) => take !== null);
  const pinned = clip.source.take;
  if (pinned && !takes.some((take) => take.manifest.captureHash === pinned))
    throw new Error(`Clip "${clip.name}" shows an older take; record it again to isolate an element in it`);
  if (takes.length === 0) throw new Error(`Clip "${clip.name}" isn't recorded yet`);

  const { manifest } = await capture({
    spec,
    hash: captureHash(spec),
    clipId,
    baseUrl: project.settings.baseUrl,
    framesDir: null,
    elements,
    login: await readAppLogin(projectDir),
    projectDir,
    onProgress,
  });
  const measured = manifest.elements ?? {};
  for (const take of takes) {
    const next: RecordingManifest = {
      ...take.manifest,
      elements: { ...take.manifest.elements, ...measured },
    };
    const file = path.join(take.directory, RECORDING_MANIFEST_FILE);
    await writeFile(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    await rename(`${file}.tmp`, file);
  }
  return { directories: takes.map((take) => take.directory), frameCount: manifest.frameCount };
}

async function capture({
  spec,
  hash,
  clipId,
  baseUrl,
  framesDir,
  elements,
  login,
  projectDir,
  onProgress: report,
}: {
  spec: CaptureSpec;
  hash: string;
  clipId: string;
  baseUrl: string;
  /** Null rehearses: the same run with no screenshots. */
  framesDir: string | null;
  /** Selectors to measure on every frame into `manifest.elements`, rehearsing or not. */
  elements: readonly string[];
  login: AppLogin | null;
  /** Where the app's replies to chat messages are saved; null captures them for this run only. */
  projectDir: string | null;
  onProgress: (progress: RecordingProgress) => void;
}): Promise<{
  manifest: Omit<RecordingManifest, "proxy">;
  secondsPerFrame: number;
  replyEndsAt: number | null;
}> {
  let phase: RecordingPhase | null = null;
  const onProgress = (progress: RecordingProgress) => {
    if (progress.type === "phase") phase = progress.phase;
    report(progress);
  };
  const saved = projectDir ? (await readAppReplies(projectDir)).map(pageReply) : [];
  const browser = await chromium.launch({ args: ["--force-color-profile=srgb", "--hide-scrollbars"] });
  try {
    const startRoute = spec.replay?.[0]?.route ?? spec.route;
    if (login) onProgress({ type: "phase", phase: "login" });
    const storageState = await signIn({ browser, baseUrl, startPath: startRoute, login });

    onProgress({ type: "phase", phase: "load" });
    const context = await browser.newContext({
      storageState,
      viewport: spec.viewport,
      deviceScaleFactor: spec.dpr,
      timezoneId: spec.timezone,
      locale: "en-US",
      colorScheme: spec.theme,
      reducedMotion: "no-preference",
    });
    const startTime = Date.parse(spec.clockTime);
    await context.clock.install({ time: startTime });
    await context.clock.pauseAt(startTime + 1000);
    await context.addInitScript({ content: pageRuntimeScript(BASE_CSS, saved, takeSeed(spec)) });
    let page: Page | null = null;
    const replies = createReplyRecorder({
      projectDir,
      deliver: async (reply) => {
        await page?.evaluate((delivered) => {
          (window as unknown as { __studio: { deliverReply(reply: PageReply): void } }).__studio.deliverReply(
            delivered
          );
        }, reply);
      },
    });
    await context.exposeBinding("__vauntReply", (_source, event: ReplyEvent) => replies.onEvent(event));
    page = await context.newPage();
    // The page runtime reports writes it couldn't classify; they belong in the job's log, not lost in the page.
    page.on("console", (message) => {
      if (message.text().startsWith("[studio]")) process.stderr.write(`${message.text()}\n`);
    });
    const network = trackNetwork(page);
    await holdNetworkWhileClockRuns(page, network);
    await holdClockForReplies(page, network, replies, () => {
      const resume = phase;
      onProgress({ type: "phase", phase: "reply" });
      return () => {
        if (resume) onProgress({ type: "phase", phase: resume });
      };
    });
    await page.goto(new URL(startRoute, baseUrl).toString(), { waitUntil: "load", timeout: 120_000 });

    onProgress({ type: "phase", phase: "preroll" });
    for (let step = 0; step < PREROLL_STEPS; step++) {
      await network.runClock(PREROLL_STEP_MS);
      await settle(page, network);
    }
    if (spec.replay) {
      onProgress({ type: "phase", phase: "replay" });
      for (const step of spec.replay) await replayRecording(page, network, step);
      const rest = restPoint(spec.viewport);
      await page.mouse.move(rest.x, rest.y);
      await settle(page, network);
    }

    onProgress({ type: "phase", phase: "capture" });
    const result = await captureFrames({
      page,
      context,
      spec,
      hash,
      clipId,
      framesDir,
      elements,
      network,
      onProgress,
    });
    await context.close();
    return result;
  } finally {
    await browser.close();
  }
}

/**
 * The page runtime: seeded randomness, faked writes and observers that report on page time. With `replies`, chat
 * messages get the app's real reply (saved ones replay); without, they're faked like any other write.
 */
export function pageRuntimeScript(css = "", replies: PageReply[] | null = null, seed = PAGE_SEED): string {
  return recordingRuntimeScript({ seed, css, replies });
}

type NetworkTracker = {
  inFlight: () => number;
  idle: (timeoutMs: number) => Promise<void>;
  /** Advances page time; requests made meanwhile wait until it stops, so responses land between frames. */
  runClock: (ms: number) => Promise<void>;
};

/** Requests the page is waiting on; streams that never end (websockets, event sources) don't count. */
function trackNetwork(page: Page): NetworkTracker {
  const pending = new Set<Request>();
  let waiters: Array<() => void> = [];
  const done = (request: Request) => {
    pending.delete(request);
    if (pending.size > 0) return;
    for (const resolve of waiters) resolve();
    waiters = [];
  };
  page.on("request", (request) => {
    const type = request.resourceType();
    if (type === "websocket" || type === "eventsource") return;
    // A chat message the app answers in real time; the clock waits for it in `holdClockForReplies` instead.
    if (request.headers()[LIVE_REPLY_HEADER]) return;
    pending.add(request);
  });
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return {
    runClock: (ms) => page.clock.runFor(ms),
    inFlight: () => pending.size,
    idle: (timeoutMs) =>
      pending.size === 0
        ? Promise.resolve()
        : withTimeout(new Promise<void>((resolve) => waiters.push(resolve)), timeoutMs, "network").catch(
            () => undefined
          ),
  };
}

/**
 * The fake clock yields to the real event loop after every timer, so a response arriving mid-advance would land
 * at a different page time on every run. Holding requests until the advance ends pins them to frame boundaries.
 */
async function holdNetworkWhileClockRuns(page: Page, network: NetworkTracker): Promise<void> {
  let running = false;
  const held: Route[] = [];
  const release = (route: Route) => route.continue().catch(() => undefined);
  await page.route("**/*", (route) => {
    if (running) held.push(route);
    else void release(route);
  });
  const runFor = network.runClock;
  network.runClock = async (ms) => {
    running = true;
    try {
      await runFor(ms);
    } finally {
      running = false;
      for (const route of held.splice(0)) void release(route);
    }
  };
}

/**
 * A chat message the app hasn't answered before goes to it in real time; page time stands still until the reply
 * is saved and handed back, so it replays from the moment the message was sent, as it will in every later take.
 */
async function holdClockForReplies(
  page: Page,
  network: NetworkTracker,
  replies: ReplyRecorder,
  onWait: () => () => void
): Promise<void> {
  const runFor = network.runClock;
  network.runClock = async (ms) => {
    const deadline = Date.now() + REPLY_TIMEOUT_MS;
    let resume: (() => void) | null = null;
    try {
      for (;;) {
        const failure = replies.failure();
        if (failure) throw new AppReplyError(failure);
        if (((await page.evaluate("window.__studio.liveReplies()")) as number) === 0) break;
        if (Date.now() > deadline) {
          throw new AppReplyError(
            `The app didn't finish replying to a chat message within ${REPLY_TIMEOUT_MS / 1000} s`
          );
        }
        resume ??= onWait();
        await new Promise((resolve) => setTimeout(resolve, REPLY_POLL_MS));
      }
    } finally {
      resume?.();
    }
    await runFor(ms);
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Lets data, images and fonts land, then pins every animation to its age in page time. */
async function settle(page: Page, network: NetworkTracker): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await network.idle(SETTLE_TIMEOUT_MS);
    await withTimeout(page.evaluate("window.__studio.settle()"), SETTLE_TIMEOUT_MS, "images and fonts").catch(
      () => undefined
    );
    if (network.inFlight() === 0) break;
  }
  await page.evaluate("window.__studio.stepAnimations()");
}

class TargetMissingError extends Error {
  constructor(
    readonly selector: string,
    message: string
  ) {
    super(message);
  }
}

const PROBE_STEP_MS = 100;
const PROBE_LIMIT_MS = 5_000;

/** Runs page time on until the missing target shows, so the error can say how late the action was. */
async function explainMissingTarget(
  page: Page,
  network: NetworkTracker,
  error: TargetMissingError,
  atSeconds: number
): Promise<Error> {
  for (let waited = PROBE_STEP_MS; waited <= PROBE_LIMIT_MS; waited += PROBE_STEP_MS) {
    await network.runClock(PROBE_STEP_MS);
    await settle(page, network);
    if (await rectOf(page, error.selector)) {
      return new Error(
        `${error.message}: page time doesn't move while the recorder waits, and at ${atSeconds.toFixed(2)} s into the clip it wasn't on screen yet; it shows ${(waited / 1000).toFixed(1)} s later`
      );
    }
  }
  return new Error(
    `${error.message}: at ${atSeconds.toFixed(2)} s into the clip it wasn't on screen, and it doesn't show within ${PROBE_LIMIT_MS / 1000} s after`
  );
}

async function rectOf(page: Page, selector: string): Promise<PageRect | null> {
  return (await page.evaluate(`window.__studio.rectOf(${JSON.stringify(selector)})`)) as PageRect | null;
}

async function waitForTarget(
  page: Page,
  network: NetworkTracker,
  { selector, actionIndex, kind }: { selector: string; actionIndex: number; kind: string }
): Promise<PageRect> {
  const deadline = Date.now() + TARGET_TIMEOUT_MS;
  for (;;) {
    const rect = await rectOf(page, selector);
    if (rect) return rect;
    // Like a viewer scrolling to it: a target below the fold comes into view instead of failing.
    if (await page.evaluate(`window.__studio.reveal(${JSON.stringify(selector)})`)) {
      await settle(page, network);
      continue;
    }
    if (Date.now() > deadline) {
      throw new TargetMissingError(
        selector,
        `Action ${actionIndex} (${kind}) couldn't find ${selector} on screen within ${TARGET_TIMEOUT_MS / 1000} s`
      );
    }
    await network.idle(500);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const centre = (rect: PageRect): Point => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const round2 = (value: number) => Math.round(value * 100) / 100;
const roundRect = (rect: PageRect | null): Rect | null =>
  rect && { x: round2(rect.x), y: round2(rect.y), width: round2(rect.width), height: round2(rect.height) };

async function sendInput(
  page: Page,
  network: NetworkTracker,
  input: FrameInput,
  typeKind: string
): Promise<void> {
  switch (input.kind) {
    case "down":
      await page.mouse.down();
      break;
    case "up":
      await page.mouse.up();
      break;
    case "focus": {
      await waitForTarget(page, network, {
        selector: input.target,
        actionIndex: input.actionIndex,
        kind: typeKind,
      });
      const focused = await page.evaluate(
        (selector) => document.querySelector(selector)?.contains(document.activeElement) ?? false,
        input.target
      );
      if (!focused) await page.locator(input.target).first().focus();
      break;
    }
    case "text":
      await page.keyboard.type(input.text);
      break;
    case "key":
      await page.keyboard.press(input.key);
      break;
  }
}

/**
 * Plays a recording this clip continues from at a coarse frame rate on the same fake clock, with no screenshots,
 * so the page reaches the same state on every run; the pointer jumps straight to each target.
 */
async function replayRecording(page: Page, network: NetworkTracker, step: ReplayStep): Promise<void> {
  const schedule = scheduleActions({ actions: step.actions, duration: step.duration, fps: REPLAY_FPS });
  const stepMs = 1000 / REPLAY_FPS;
  for (let frame = 0; frame < schedule.frameCount; frame++) {
    for (const travel of schedule.travels) {
      if (travel.endFrame !== frame) continue;
      const kind = `replayed ${step.actions[travel.actionIndex]?.kind ?? "action"}`;
      const rect = await waitForTarget(page, network, {
        selector: travel.target,
        actionIndex: travel.actionIndex,
        kind,
      });
      const point = centre(rect);
      await page.mouse.move(point.x, point.y);
    }
    for (const input of schedule.inputs[frame]) await sendInput(page, network, input, "replayed type");
    await page.evaluate("window.__studioObservers.renderingUpdate()");
    if (schedule.inputs[frame].length > 0) await settle(page, network);
    await network.runClock(stepMs);
    await settle(page, network);
  }
}

async function captureFrames({
  page,
  context,
  spec,
  hash,
  clipId,
  framesDir,
  elements,
  network,
  onProgress,
}: {
  page: Page;
  context: BrowserContext;
  spec: CaptureSpec;
  hash: string;
  clipId: string;
  framesDir: string | null;
  elements: readonly string[];
  network: NetworkTracker;
  onProgress: (progress: RecordingProgress) => void;
}): Promise<{
  manifest: Omit<RecordingManifest, "proxy">;
  secondsPerFrame: number;
  replyEndsAt: number | null;
}> {
  const schedule = scheduleActions({ actions: spec.actions, duration: spec.duration, fps: spec.fps });
  const { frameCount, travels } = schedule;
  const cdp: CDPSession = await context.newCDPSession(page);
  // Emulation is per CDP session: without this, this session's screenshots come back at 1× whatever the context's DPR.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    ...spec.viewport,
    deviceScaleFactor: spec.dpr,
    mobile: false,
  });
  const rest = restPoint(spec.viewport);
  const destinations: Array<Point | undefined> = [];
  const cursor: CursorSample[] = [];
  const focus: Array<Rect | null> = [];
  const attention: AttentionFrame[] = [];
  const measured = new Map<string, RecordedElement>(
    elements.map((selector) => [selector, { rects: [], radius: 0 }])
  );
  const radiusFound = new Set<string>();
  const measureElements = async () => {
    for (const [selector, element] of measured) {
      const rect = roundRect(await rectOf(page, selector));
      element.rects.push(rect);
      if (!rect || radiusFound.has(selector)) continue;
      radiusFound.add(selector);
      const radius = (await page.evaluate(`window.__studio.radiusOf(${JSON.stringify(selector)})`)) as
        | number
        | null;
      element.radius = round2(radius ?? 0);
    }
  };
  const reportFrame = (frame: number) => {
    const elapsedSeconds = (Date.now() - started) / 1000;
    onProgress({
      type: "frame",
      frame: frame + 1,
      frameCount,
      elapsedSeconds,
      etaSeconds: (elapsedSeconds / (frame + 1)) * (frameCount - frame - 1),
    });
  };
  const typing = typingFrames(schedule.inputs, spec.fps);
  const visible = travels.length > 0;
  const kindOf = (actionIndex: number) => spec.actions[actionIndex]?.kind ?? "action";
  const started = Date.now();
  const clipStartMs = (await page.evaluate("performance.now()")) as number;
  let clockMs = 0;
  let point: Point = rest;

  for (let frame = 0; frame < frameCount; frame++) {
    try {
      await stepFrame(frame);
    } catch (error) {
      if (framesDir !== null || !(error instanceof TargetMissingError)) throw error;
      throw await explainMissingTarget(page, network, error, frame / spec.fps);
    }
    if (framesDir === null) {
      // Measuring elements into takes that already exist: same run, no screenshots.
      if (measured.size === 0) continue;
      await measureElements();
      reportFrame(frame);
      continue;
    }

    const shot = (await cdp.send("Page.captureScreenshot", {
      format: "png",
      optimizeForSpeed: true,
      fromSurface: true,
    })) as { data: string };
    await writeFile(path.join(framesDir, frameFileName(frame)), Buffer.from(shot.data, "base64"));

    const sample = { x: round2(point.x), y: round2(point.y), pressed: schedule.pressed[frame], visible };
    cursor.push(sample);
    focus.push(spec.focus ? roundRect(await rectOf(page, spec.focus)) : null);
    await measureElements();
    // The caret is measured only while typing: it lays text out in a scratch element, so skip it when unused.
    const seen = (await page.evaluate(
      `window.__studio.attention(${typing[frame] ? "true" : "false"})`
    )) as PageAttention;
    attention.push({
      cursor: sample,
      inputs: schedule.inputs[frame],
      caret: seen.caret,
      active: seen.active,
    });
    reportFrame(frame);
  }

  async function stepFrame(frame: number): Promise<void> {
    for (const [index, travel] of travels.entries()) {
      if (frame < travel.startFrame || frame > travel.endFrame) continue;
      const target = {
        selector: travel.target,
        actionIndex: travel.actionIndex,
        kind: kindOf(travel.actionIndex),
      };
      // Re-read every frame of the travel, so the cursor lands on a target that moved while it travelled.
      destinations[index] = centre(await waitForTarget(page, network, target));
    }
    point = cursorPointAtFrame({ frame, travels, destinations, rest });
    await page.mouse.move(point.x, point.y);

    for (const input of schedule.inputs[frame]) await sendInput(page, network, input, "type");

    // Chrome dispatches mouse moves at the next rendering update; wait for it so hover starts on this frame,
    // and let what an input started (a send, a render) finish before page time moves on.
    await page.evaluate("window.__studioObservers.renderingUpdate()");
    if (schedule.inputs[frame].length > 0) await settle(page, network);
    const nextClockMs = Math.round(((frame + 1) * 1000) / spec.fps);
    await network.runClock(nextClockMs - clockMs);
    clockMs = nextClockMs;
    await settle(page, network);
  }

  const replyEnds = (await page.evaluate("window.__studio.replyEnds()")) as number[];
  const lastReplyEnd = Math.max(...replyEnds.map((end) => (end - clipStartMs) / 1000));
  return {
    replyEndsAt:
      Number.isFinite(lastReplyEnd) && lastReplyEnd > 0 ? Math.round(lastReplyEnd * 100) / 100 : null,
    manifest: {
      version: 1,
      clipId,
      captureHash: hash,
      theme: spec.theme,
      fps: spec.fps,
      frameCount,
      viewport: spec.viewport,
      dpr: spec.dpr,
      cursor,
      focus,
      attention: attentionTrack(attention, spec.fps),
      ...(measured.size > 0 ? { elements: Object.fromEntries(measured) } : {}),
    },
    secondsPerFrame: (Date.now() - started) / 1000 / frameCount,
  };
}

/** Viewport-sized WebP copies for smooth editor playback; skipped without a WebP-capable ffmpeg. */
async function writeProxies({ dir, dpr }: { dir: string; dpr: number }): Promise<RecordingManifest["proxy"]> {
  if (!(await ffmpegHasEncoder("libwebp"))) return null;
  await mkdir(path.join(dir, "proxy"), { recursive: true });
  const scale = PROXY_DPR / dpr;
  await runFile(vauntTool("ffmpeg"), [
    "-hide_banner",
    "-loglevel",
    "error",
    "-start_number",
    "0",
    "-i",
    path.join(dir, "frames", "%06d.png"),
    "-vf",
    `scale=trunc(iw*${scale}):trunc(ih*${scale}):flags=lanczos`,
    "-c:v",
    "libwebp",
    "-quality",
    "82",
    "-start_number",
    "0",
    path.join(dir, "proxy", "%06d.webp"),
  ]);
  return { dpr: PROXY_DPR };
}
