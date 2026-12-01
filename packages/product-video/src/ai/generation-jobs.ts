import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { engineCliCommand } from "../engine-cli";
import {
  type GenerateBoardRequest,
  type GenerationEvent,
  isGenerationEnd,
  parseGenerationEvent,
  STOPPED_MESSAGE,
} from "./generation-events";

type Job = {
  projectId: string;
  events: GenerationEvent[];
  listeners: Set<(event: GenerationEvent) => void>;
  finished: boolean;
  child: ChildProcess;
  emit: (event: GenerationEvent) => void;
};

export { STOPPED_MESSAGE };

/** Lives on globalThis so a dev-server module reload doesn't lose track of a running generation. */
const registry = globalThis as { __studioGenerationJobs?: Map<string, Job> };
registry.__studioGenerationJobs ??= new Map();
const jobs: Map<string, Job> = registry.__studioGenerationJobs;

/** Starts the generate CLI as a child process, one per project at a time; null while one is running. */
export function startGenerationJob({
  repoRoot,
  studioRoot,
  projectId,
  request,
}: {
  repoRoot: string;
  studioRoot: string;
  projectId: string;
  request: GenerateBoardRequest;
}): { jobId: string } | null {
  for (const job of jobs.values()) if (job.projectId === projectId && !job.finished) return null;

  const jobId = crypto.randomUUID();
  const cli = engineCliCommand(repoRoot, "generate");
  // Its own process group, so stopping it also stops the browsers and recorders it started.
  const child = spawn(cli.command, [...cli.args, projectId, "--root", studioRoot], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  const emit = (event: GenerationEvent) => {
    if (job.finished) return;
    job.events.push(event);
    if (isGenerationEnd(event)) job.finished = true;
    for (const listener of job.listeners) listener(event);
  };
  const job: Job = { projectId, events: [], listeners: new Set(), finished: false, child, emit };
  jobs.set(jobId, job);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const event = parseGenerationEvent(line);
    if (event) emit(event);
  });
  child.on("error", (error) => emit({ done: true, error: error.message }));
  child.on("close", (code) => {
    emit({
      done: true,
      error: `The generator exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
    });
  });
  child.stdin.end(JSON.stringify(request));
  return { jobId };
}

/** The project's most recent generation since the studio started, running or finished. */
export function latestGenerationJob(projectId: string): { jobId: string; finished: boolean } | null {
  const latest = [...jobs.entries()].findLast(([, job]) => job.projectId === projectId);
  return latest ? { jobId: latest[0], finished: latest[1].finished } : null;
}

/** Replays a job's events so far, then follows it; null when the project has no such job. */
export function followGenerationJob(
  { projectId, jobId }: { projectId: string; jobId: string },
  listener: (event: GenerationEvent) => void
): (() => void) | null {
  const job = jobs.get(jobId);
  if (!job || job.projectId !== projectId) return null;
  for (const event of job.events) listener(event);
  if (job.finished) return () => undefined;
  job.listeners.add(listener);
  return () => job.listeners.delete(listener);
}

/** The nodes a job queued that haven't finished or failed yet. */
function unfinishedNodes(events: readonly GenerationEvent[]): string[] {
  const open = new Set<string>();
  for (const event of events) {
    if (isGenerationEnd(event)) continue;
    if (event.status === "done" || event.status === "failed") open.delete(event.nodeId);
    else open.add(event.nodeId);
  }
  return [...open];
}

/**
 * Stops the project's running generation: its unfinished scenes fail as stopped and the job ends, then the
 * generator and everything it started are stopped. Clips that already finished stay. False when none is running.
 */
export function stopGenerationJob(projectId: string): boolean {
  const job = [...jobs.values()].find(
    (candidate) => candidate.projectId === projectId && !candidate.finished
  );
  if (!job) return false;
  for (const nodeId of unfinishedNodes(job.events)) {
    job.emit({ nodeId, status: "failed", message: STOPPED_MESSAGE });
  }
  job.emit({ done: true });
  const { pid } = job.child;
  try {
    if (pid !== undefined) process.kill(-pid, "SIGTERM");
  } catch {
    job.child.kill("SIGTERM");
  }
  return true;
}
