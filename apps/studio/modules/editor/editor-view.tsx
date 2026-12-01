"use client";

import { cn } from "@coss/ui/lib/utils";
import { PROPERTY_SPECS } from "@coss/vaunt-engine/storyboard/property-specs";
import type { Project } from "@coss/vaunt-engine/storyboard/storyboard-schema";
import { projectDuration } from "@coss/vaunt-engine/storyboard/track-resolution";
import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { InspectorPanel } from "./inspector/inspector-panel";
import { EDITOR_CARD_ATTRIBUTE, MirrorSplit } from "./layout/mirror-split";
import { PushPanel } from "./layout/push-panel";
import { PANEL_SPECS, usePanelLayout } from "./layout/use-panel-layout";
import { LeftSidebar } from "./left-sidebar";
import { createPlaybackClock } from "./player/playback-clock";
import { ProjectBar } from "./project-bar";
import { createProjectSaver, ProjectSaverContext, reloadStaleProject } from "./project-save-queue";
import { ShortcutsDialog } from "./shortcuts-dialog";
import { StagePanel } from "./stage/stage-panel";
import { StageContextMenu } from "./stage-context-menu";
import { generationLayout } from "./storyboard/generation-placeholders";
import { generatingScenes } from "./storyboard/generation-stream";
import { useBoardGeneration } from "./storyboard/use-board-generation";
import { useBragRun } from "./storyboard/use-brag-run";
import { useStoryboardActions } from "./storyboard/use-storyboard-actions";
import type { TimelineHandle } from "./timeline/timeline-panel";
import { TimelinePanel } from "./timeline/timeline-panel";
import { useEditorShortcuts } from "./use-editor-shortcuts";
import { useEditorState } from "./use-editor-state";
import { useProjectAutosave } from "./use-project-autosave";
import { AgentSidecar } from "@/modules/agent/agent-sidecar";
import { useAgent } from "@/modules/agent/use-agent";
import { focusAgentComposerInput } from "@/modules/agent-ui/composer-focus";
import { useSettings } from "@/modules/settings/settings-provider";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.layout;
/** Around the window and between cards: room for the sections to breathe, and the resize handles' width. */
const GAP = 10;
const CARD = "flex min-h-0 flex-col overflow-hidden rounded-xl border bg-background";
const card = { [EDITOR_CARD_ATTRIBUTE]: "" };

export function EditorView({ initialProject }: { initialProject: Project }): React.ReactElement {
  const [clock] = useState(createPlaybackClock);
  const editor = useEditorState(initialProject, clock);
  const { project } = editor;
  const layout = usePanelLayout();
  const timelineRef = useRef<TimelineHandle>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [blurEditing, setBlurEditing] = useState(false);
  const settings = useSettings();
  const openAiSettings = () => settings.open("ai");
  // Seeded with the version this editor loaded, so a hot reload's older copy can't save over a newer file.
  const [saveProject] = useState(() => createProjectSaver(initialProject.updatedAt, reloadStaleProject));
  const saveStatus = useProjectAutosave(project, saveProject);
  const storyboard = useStoryboardActions(editor);
  const generation = useBoardGeneration(project, editor.applyGeneratedClips, saveProject);
  useEffect(
    () => editor.setGeneratingScenes(generatingScenes(generation.statuses)),
    [editor.setGeneratingScenes, generation.statuses]
  );
  const brag = useBragRun(editor, generation);
  const agent = useAgent(editor, clock, {
    selectedScene: storyboard.selectedNode,
    generating: generation.running || brag.progress !== null,
    onGenerate: () => void generation.generate(editor.board),
    onStopGenerating: () => {
      if (brag.progress) brag.stop();
      else void generation.stop();
    },
    onBrag: brag.startFromAgent,
  });
  const agentFrame = useRef<HTMLElement>(null);
  const finishedScenes = new Set(
    Object.entries(generation.statuses).flatMap(([nodeId, status]) =>
      status.status === "done" ? [nodeId] : []
    )
  );
  const pendingLayout = generationLayout(project, editor.board, generation.pending, finishedScenes);

  useEffect(() => clock.setDuration(projectDuration(project)), [clock, project]);

  const toggleAgent = () => layout.toggle("agent");
  // Opens the agent if it's closed and puts the cursor in it, once it's no longer inert.
  const [focusAgent, setFocusAgent] = useState(false);
  const planWithAgent = () => {
    if (layout.sizes.agent.collapsed) toggleAgent();
    setFocusAgent(true);
  };
  useEffect(() => {
    if (!focusAgent || layout.sizes.agent.collapsed) return;
    focusAgentComposerInput(agentFrame.current);
    setFocusAgent(false);
  }, [focusAgent, layout.sizes.agent.collapsed]);

  useEditorShortcuts({
    editor,
    clock,
    timeline: timelineRef,
    onShowShortcuts: () => setShortcutsOpen(true),
    onToggleAgent: toggleAgent,
    onTogglePanel: (panel) => layout.toggle(panel),
  });

  const { prompt, inspector, timeline, agent: agentPanel } = layout.sizes;

  return (
    <ProjectSaverContext.Provider value={saveProject}>
      <div
        className="flex h-[calc(100dvh-var(--titlebar-inset,0px))] flex-col overflow-hidden bg-(--editor-shell) [[data-vaunt-window]_&]:h-dvh"
        data-slot="editor-shell"
        style={{ padding: `0 ${GAP}px ${GAP}px` }}>
        <ProjectBar
          agentOpen={!agentPanel.collapsed}
          canRedo={editor.canRedo}
          canUndo={editor.canUndo}
          inspectorOpen={!inspector.collapsed}
          onRedo={editor.redo}
          onRename={editor.rename}
          onToggleAgent={toggleAgent}
          onToggleInspector={() => layout.toggle("inspector")}
          onTogglePrompt={() => layout.toggle("prompt")}
          onUndo={editor.undo}
          project={project}
          promptOpen={!prompt.collapsed}
          saveStatus={saveStatus}
        />
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1">
              <PushPanel
                animating={layout.animating("prompt")}
                edge="start"
                gap={GAP}
                onAnimationEnd={() => layout.settle("prompt")}
                open={!prompt.collapsed}
                size={prompt.size}
                splitter={
                  <MirrorSplit
                    direction={1}
                    gap={GAP}
                    label={copy.promptSplit}
                    onChange={(size) => layout.set("prompt", size)}
                    onReset={() => layout.reset("prompt")}
                    orientation="vertical"
                    spec={PANEL_SPECS.prompt}
                    value={prompt}
                  />
                }>
                <div {...card} className={cn(CARD, "flex-1")}>
                  <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <LeftSidebar
                      clock={clock}
                      editor={editor}
                      generation={generation}
                      agentBusy={agent.busy}
                      brag={brag}
                      onPlanWithAgent={planWithAgent}
                      storyboard={storyboard}
                      visible={!prompt.collapsed}
                    />
                  </div>
                </div>
              </PushPanel>
              <StageContextMenu clipId={editor.primaryClip?.id ?? null} editor={editor}>
                <section
                  {...card}
                  aria-label={STUDIO_COPY.editor.stage}
                  className={cn(CARD, "relative min-w-0 flex-1")}>
                  <StagePanel
                    blurEditing={
                      blurEditing || editor.selectedLanes.some((key) => PROPERTY_SPECS[key].group === "blur")
                    }
                    clock={clock}
                    onAspectRatioChange={(aspectRatio) => editor.updateSettings({ aspectRatio })}
                    onSelectClip={(clipId, additive) =>
                      clipId ? editor.selectClip(clipId, { additive }) : editor.clearSelection()
                    }
                    onSetProperty={(clipId, key, value) =>
                      editor.setCompoundAtPlayhead(clipId, key, value, `canvas:${clipId}`)
                    }
                    project={project}
                    selectedClipId={editor.primaryClip?.id ?? null}
                    singleClipSelected={editor.selection.clipIds.length === 1}
                  />
                </section>
              </StageContextMenu>
              <PushPanel
                animating={layout.animating("inspector")}
                edge="end"
                gap={GAP}
                onAnimationEnd={() => layout.settle("inspector")}
                open={!inspector.collapsed}
                size={inspector.size}
                splitter={
                  <MirrorSplit
                    direction={-1}
                    gap={GAP}
                    label={copy.inspectorSplit}
                    onChange={(size) => layout.set("inspector", size)}
                    onReset={() => layout.reset("inspector")}
                    orientation="vertical"
                    spec={PANEL_SPECS.inspector}
                    value={inspector}
                  />
                }>
                <div {...card} className={cn(CARD, "flex-1")}>
                  <InspectorPanel clock={clock} editor={editor} onBlurEditingChange={setBlurEditing} />
                </div>
              </PushPanel>
            </div>
            <MirrorSplit
              direction={-1}
              gap={GAP}
              label={copy.timelineSplit}
              onChange={(size) => layout.set("timeline", size)}
              onReset={() => layout.reset("timeline")}
              orientation="horizontal"
              spec={PANEL_SPECS.timeline}
              value={timeline}
            />
            <div {...card} className={cn(CARD, "shrink-0")} style={{ height: timeline.size }}>
              <TimelinePanel
                placeholders={pendingLayout.placeholders}
                shifts={pendingLayout.shifts}
                clock={clock}
                editor={editor}
                // The card's top and bottom border on top of what the timeline itself needs.
                onContentHeight={(height) => layout.fitContent("timeline", height + 2)}
                ref={timelineRef}
              />
            </div>
          </div>
          <AgentSidecar
            agent={agent}
            animating={layout.animating("agent")}
            frameRef={agentFrame}
            gap={GAP}
            onAnimationEnd={() => layout.settle("agent")}
            onClose={toggleAgent}
            onOpenSettings={openAiSettings}
            onReset={() => layout.reset("agent")}
            onSizeChange={(size) => layout.set("agent", size)}
            size={agentPanel}
          />
        </div>
        <ShortcutsDialog onOpenChange={setShortcutsOpen} open={shortcutsOpen} />
      </div>
    </ProjectSaverContext.Provider>
  );
}
