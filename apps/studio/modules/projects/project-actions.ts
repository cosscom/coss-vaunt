"use server";

import { newProjectInputSchema } from "@coss/vaunt-engine/project-store/new-project-input";
import { projectSchema } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { studioProjectStore } from "./studio-project-store";

const projectId = projectSchema.shape.id;
const projectName = projectSchema.shape.name;

export async function createProjectAction(input: unknown): Promise<{ id: string }> {
  const { name, setup } = newProjectInputSchema.parse(input);
  const project = await studioProjectStore.create(name, setup);
  return { id: project.id };
}

export async function renameProjectAction(id: unknown, name: unknown): Promise<void> {
  await studioProjectStore.rename(projectId.parse(id), projectName.parse(name));
}

export async function deleteProjectAction(id: unknown): Promise<void> {
  await studioProjectStore.delete(projectId.parse(id));
}

export async function deleteProjectsAction(ids: unknown): Promise<void> {
  const parsed = projectId.array().min(1).parse(ids);
  for (const id of parsed) await studioProjectStore.delete(id);
}

/**
 * Saves the editor's project: `{ project, base }`, where `base` is the saved version the editor's copy came from.
 * When the file has been saved since (another window, or an older copy put back by a hot reload), the save is
 * refused rather than writing over it. One argument on purpose: an action's id changes with its arity, and a page
 * loaded before a change keeps calling the old id. A bare project, as older pages send, saves without the check.
 */
export async function saveProjectAction(input: unknown): Promise<{ updatedAt: string } | { stale: true }> {
  const wrapped = typeof input === "object" && input !== null && "project" in input && "base" in input;
  const { project, base } = wrapped
    ? (input as { project: unknown; base: unknown })
    : { project: input, base: null };
  const parsed = projectSchema.parse(project);
  if (typeof base === "string") {
    const current = await studioProjectStore.get(parsed.id);
    if (current && current.updatedAt !== base) return { stale: true };
  }
  const saved = await studioProjectStore.save(parsed);
  return { updatedAt: saved.updatedAt };
}
