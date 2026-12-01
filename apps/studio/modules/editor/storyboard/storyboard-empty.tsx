"use client";

import { Button } from "@coss/ui/components/button";
import { Kbd } from "@coss/ui/components/kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@coss/ui/components/menu";
import { RocketIcon, SparklesIcon } from "@coss/ui/icons";
import { cn } from "@coss/ui/lib/utils";
import { BOARD_NODE_KINDS, type BoardNodeKind } from "@coss/vaunt-engine/storyboard/board-schema";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { comboKeys, KEYMAP } from "../editor-keymap";
import { useIsMac } from "../use-is-mac";
import { GLYPH_RING_DELAY_MS, glyphKeyframes, RIPPLE_PERIOD_MS } from "./ripple-field";
import { SCENE_ICONS } from "./scene-node";
import { STUDIO_COPY } from "@/modules/studio-copy";

const copy = STUDIO_COPY.storyboard;

/** The glyph's 3×3 dots, by ring: 0 the centre, 1 the edges, √2 the corners. */
const GLYPH_RINGS = [Math.SQRT2, 1, Math.SQRT2, 1, 0, 1, Math.SQRT2, 1, Math.SQRT2];
const GLYPH_KEYFRAMES = glyphKeyframes();
/** The label's shimmer crosses in the first part of each period, then rests until the next crest leaves. */
const SHIMMER_SWEEP = 0.6;
const EXIT_MS = 150;

/**
 * Runs `keyframes` once per ripple period, on the document timeline's own clock (start time 0), so they're in phase
 * with the canvas field, which reads the same clock: `delay` ms after each crest leaves the pill.
 */
function onRippleClock(element: Element, keyframes: Keyframe[], delay = 0): Animation {
  const animation = element.animate(keyframes, {
    duration: RIPPLE_PERIOD_MS,
    delay,
    iterations: Number.POSITIVE_INFINITY,
  });
  animation.startTime = 0;
  return animation;
}

/**
 * The drafting status, sat where the ripples start: a glass pill with a dot-matrix glyph that lights from its centre
 * on each crest, and a label a soft highlight crosses as the crest leaves. Under reduced motion both hold still.
 * Announced to screen readers the way AgentStatusIndicator does it (a polite status, labelled).
 */
function DraftingPill({ drafting, label }: { drafting: boolean; label: string }): React.ReactElement {
  const glyph = useRef<HTMLSpanElement>(null);
  const shimmer = useRef<HTMLSpanElement>(null);
  const shimmerText = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!drafting || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animations = [...(glyph.current?.children ?? [])].map((dot, index) =>
      onRippleClock(dot, GLYPH_KEYFRAMES, (GLYPH_RINGS[index] ?? 0) * GLYPH_RING_DELAY_MS)
    );
    // The highlight window slides across while its copy of the label slides back by the same amount (both are
    // translates of the same progress), so the text stays put and only the light moves.
    const ease = "cubic-bezier(0.45, 0, 0.55, 1)";
    if (shimmer.current)
      animations.push(
        onRippleClock(shimmer.current, [
          { offset: 0, translate: "-100%", easing: ease },
          { offset: SHIMMER_SWEEP, translate: "250%" },
          { offset: 1, translate: "250%" },
        ])
      );
    if (shimmerText.current)
      animations.push(
        onRippleClock(shimmerText.current, [
          { offset: 0, translate: "40%", easing: ease },
          { offset: SHIMMER_SWEEP, translate: "-100%" },
          { offset: 1, translate: "-100%" },
        ])
      );
    // Kept running through the exit fade, so the glyph doesn't snap dark as it leaves.
    return () =>
      void window.setTimeout(() => {
        for (const animation of animations) animation.cancel();
      }, EXIT_MS);
  }, [drafting]);

  // At rest the wrapper's filter is `none`, not `blur(0)`: any filter would cut the pill's backdrop blur off from
  // the canvas behind it.
  return (
    <div
      aria-hidden={!drafting}
      className={cn(
        "pointer-events-none absolute inset-x-3 bottom-3 z-10 flex justify-center transition-[opacity,translate,filter] motion-reduce:transition-none",
        drafting
          ? "translate-y-0 opacity-100 delay-150 duration-250 ease-[cubic-bezier(0.23,1,0.32,1)] [filter:none]"
          : "translate-y-1.5 opacity-0 duration-150 ease-[cubic-bezier(0.55,0,1,0.45)] [filter:blur(3px)]"
      )}>
      <span
        {...(drafting ? { role: "status", "aria-live": "polite" as const, "aria-label": label } : {})}
        className="flex h-8 min-w-0 max-w-full items-center gap-2 rounded-full ps-1.5 pe-3"
        data-slot="drafting-pill">
        {/* 20px chip, 6px in from a 32px pill: radius 16 − 6 = 10, a full circle. */}
        <span
          aria-hidden="true"
          className="grid size-5 shrink-0 place-items-center rounded-full bg-foreground/6">
          <span className="grid grid-cols-3 gap-0.5" ref={glyph}>
            {GLYPH_RINGS.map((ring, index) => (
              <span
                className={cn(
                  "size-0.5 rounded-full bg-foreground",
                  ring === 0 ? "opacity-100" : "opacity-40"
                )}
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed 3×3 grid; position is identity.
                key={index}
              />
            ))}
          </span>
        </span>
        {/* Narrow sidebars truncate the label; its highlight copy truncates at the same width. */}
        <span className="relative min-w-0 text-muted-foreground text-xs leading-4">
          <span className="block truncate">{label}</span>
          <span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
            <span
              className="absolute inset-y-0 start-0 w-2/5 -translate-x-full [mask-image:linear-gradient(90deg,transparent,black_40%,black_60%,transparent)]"
              ref={shimmer}>
              <span
                className="absolute inset-y-0 start-0 w-[250%] translate-x-[40%] truncate text-foreground"
                ref={shimmerText}>
                {label}
              </span>
            </span>
          </span>
        </span>
      </span>
    </div>
  );
}

/**
 * The storyboard before it has scenes: the canvas draws an example board, faded and inert, and this card says how
 * to get one. The example prompt is split into numbered parts, each the scene with that number, so it teaches how a
 * description becomes scenes. Then the way in: the agent, or a scene added by hand. While the agent drafts, the card
 * steps aside for a status line; the board it drafts replaces this view.
 */
export function StoryboardEmpty({
  canvas,
  drafting = false,
  onPlanWithAgent,
  onMakeBrag,
  onAddScene,
}: {
  /** The real canvas, drawing the example board. */
  canvas: React.ReactNode;
  /** The agent is drafting the board, so there's nothing to choose here. */
  drafting?: boolean;
  onPlanWithAgent: () => void;
  /** Opens the brag director's form: one brief in, a finished launch video out. */
  onMakeBrag?: () => void;
  onAddScene: (kind: BoardNodeKind) => void;
}): React.ReactElement {
  const mac = useIsMac();
  const agentKeys = comboKeys(
    KEYMAP.find((binding) => binding.action === "toggle-agent")?.combos[0] ?? {},
    mac
  );
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-slot="storyboard-empty">
      <div className="flex min-h-0 flex-1 flex-col" data-slot="storyboard-example">
        {canvas}
      </div>
      <DraftingPill drafting={drafting} label={copy.empty.drafting} />
      <div
        className={cn(
          "pointer-events-none absolute inset-x-3 bottom-3 z-10 transition-[opacity,translate,scale] duration-200 motion-reduce:transition-none",
          drafting ? "translate-y-2 scale-[0.98] opacity-0 ease-in" : "ease-out"
        )}
        inert={drafting}>
        <div className="pointer-events-auto flex flex-col gap-2.5 rounded-2xl bg-popover/94 p-3 shadow-[0_0_0_1px_color-mix(in_oklab,var(--foreground)_8%,transparent),0_16px_40px_-16px_rgb(0_0_0/0.55)] backdrop-blur-md">
          <p className="text-[11px] text-muted-foreground">{copy.empty.lead}</p>
          <ol className="flex flex-col gap-1">
            {copy.empty.parts.map((part, index) => (
              <li className="flex items-baseline gap-2 text-[12.5px] leading-snug" key={part}>
                <span className="grid size-4 shrink-0 translate-y-0.5 place-items-center rounded-full bg-muted font-medium text-[10px] text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                <span
                  className={
                    index === copy.empty.parts.length - 1 ? "text-muted-foreground" : "text-foreground"
                  }>
                  {part}
                </span>
              </li>
            ))}
          </ol>
          <Button className="w-full" onClick={onPlanWithAgent}>
            <SparklesIcon aria-hidden="true" />
            {copy.empty.plan}
            <Kbd className="ms-1 bg-primary-foreground/12 text-primary-foreground/72">
              {agentKeys.join(mac ? "" : "+")}
            </Kbd>
          </Button>
          {onMakeBrag ? (
            <Button className="-mt-1 w-full" onClick={onMakeBrag} variant="outline">
              <RocketIcon aria-hidden="true" />
              {copy.empty.brag}
            </Button>
          ) : null}
          <div className="-mt-0.5 flex justify-center">
            <Menu>
              <MenuTrigger
                render={
                  <button
                    className="rounded-sm text-muted-foreground text-xs underline decoration-muted-foreground/40 underline-offset-4 transition-colors duration-150 hover:text-foreground hover:decoration-foreground/40 focus-visible:outline-2 focus-visible:outline-ring"
                    type="button"
                  />
                }>
                {copy.empty.byHand}
              </MenuTrigger>
              <MenuPopup align="center">
                {BOARD_NODE_KINDS.map((kind) => {
                  const Icon = SCENE_ICONS[kind];
                  return (
                    <MenuItem key={kind} onClick={() => onAddScene(kind)}>
                      <Icon aria-hidden="true" />
                      {copy.kinds[kind]}
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          </div>
        </div>
      </div>
    </div>
  );
}
