"use client";

import {
  getSmoothStepPath,
  type InternalNode,
  Position,
  type ReactFlowState,
  useStoreApi,
} from "@xyflow/react";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { type Dot, dotAt, fieldFrame, gridAt, type Rect, RippleLevel } from "./ripple-field";

/** Past 2x the dots get no sharper, only more expensive. */
const MAX_DPR = 2;
/** Dot sprites: a circle of radius `SPRITE_R` in a `SPRITE`-px square, so antialiasing isn't clipped. */
const SPRITE = 64;
const SPRITE_R = 30;
/** An edge label not yet measured (pill with "Fade · 0.5s"). */
const LABEL_FALLBACK = { w: 76, h: 22 };

type Engine = { setActive: (active: boolean) => void; recolor: () => void; dispose: () => void };

/**
 * The storyboard's drafting field, drawn under the nodes in place of React Flow's `<Background>` while the agent
 * drafts (and while it eases in and out). At rest it doesn't exist: the loop is stopped, the canvas is clear and
 * the real `<Background>` shows. Mount it after `<Background>` inside `<ReactFlow>`.
 *
 * `settle` starts it fully up and eases it out, for a board that has just landed from a draft.
 */
export function RippleBackground({
  active,
  settle = false,
  theme,
}: {
  active: boolean;
  settle?: boolean;
  /** The resolved theme, so a theme switch mid-draft re-reads the dot colours. */
  theme: string | undefined;
}): React.ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const store = useStoreApi();
  // Read once: a canvas that mounts settling starts up, whatever `settle` does afterwards.
  const settleRef = useRef(settle);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = createEngine(canvas, store.getState, settleRef.current ? 1 : 0);
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [store]);

  useEffect(() => {
    engineRef.current?.setActive(active);
  }, [active]);

  useEffect(() => {
    if (theme) engineRef.current?.recolor();
  }, [theme]);

  return (
    <canvas
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full"
      data-slot="ripple-background"
      ref={canvasRef}
      // Same layer as React Flow's `<Background>` (under the pane and nodes); later in the DOM, so above it.
      style={{ zIndex: -1 }}
    />
  );
}

function resolveColor(scope: Element, css: string): string {
  const probe = document.createElement("span");
  probe.style.color = css;
  probe.style.display = "none";
  scope.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

function dotSprite(color: string): HTMLCanvasElement {
  const sprite = document.createElement("canvas");
  sprite.width = SPRITE;
  sprite.height = SPRITE;
  const ctx = sprite.getContext("2d");
  if (ctx) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(SPRITE / 2, SPRITE / 2, SPRITE_R, 0, Math.PI * 2);
    ctx.fill();
  }
  return sprite;
}

function nodeRect(node: InternalNode): Rect {
  return {
    x: node.internals.positionAbsolute.x,
    y: node.internals.positionAbsolute.y,
    w: node.measured.width ?? node.width ?? 0,
    h: node.measured.height ?? node.height ?? 0,
  };
}

/** Where a node's first handle of `type` meets its edge, flow px; the node's top or bottom centre without one. */
function handlePoint(node: InternalNode, type: "source" | "target"): { x: number; y: number } {
  const rect = nodeRect(node);
  const handle = node.internals.handleBounds?.[type]?.[0];
  if (!handle) return { x: rect.x + rect.w / 2, y: type === "source" ? rect.y + rect.h : rect.y };
  return {
    x: rect.x + handle.x + handle.width / 2,
    y: rect.y + handle.y + (type === "source" ? handle.height : 0),
  };
}

function createEngine(canvas: HTMLCanvasElement, getState: () => ReactFlowState, initial: 0 | 1): Engine {
  const ctx = canvas.getContext("2d");
  const wrapper = canvas.closest(".react-flow");
  const level = new RippleLevel(initial);
  const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const out: Dot = { x: 0, y: 0, r: 0, base: 0, peak: 0 };
  let raf = 0;
  let running = false;
  let taken = false;
  let sprites: { base: HTMLCanvasElement; peak: HTMLCanvasElement } | null = null;
  let size = { w: 0, h: 0, dpr: 0 };
  // Cards and edge labels in flow px, rebuilt only when React Flow's nodes or edges change.
  let flowRects: Rect[] = [];
  let rectsFor: { nodes: unknown; edges: unknown } = { nodes: null, edges: null };
  const screenRects: Rect[] = [];

  const rebuildRects = (state: ReactFlowState) => {
    if (rectsFor.nodes === state.nodes && rectsFor.edges === state.edges) return;
    rectsFor = { nodes: state.nodes, edges: state.edges };
    flowRects = [];
    for (const node of state.nodeLookup.values()) flowRects.push(nodeRect(node));
    for (const edge of state.edges) {
      const source = state.nodeLookup.get(edge.source);
      const target = state.nodeLookup.get(edge.target);
      if (!source || !target) continue;
      const from = handlePoint(source, "source");
      const to = handlePoint(target, "target");
      // The same centre TransitionEdge places its label at.
      const [, labelX, labelY] = getSmoothStepPath({
        sourceX: from.x,
        sourceY: from.y,
        sourcePosition: Position.Bottom,
        targetX: to.x,
        targetY: to.y,
        targetPosition: Position.Top,
        borderRadius: 12,
      });
      // Measured once per change of edges, not per frame: the label sits inside the viewport, so its layout
      // size is already in flow px.
      const label = wrapper?.querySelector<HTMLElement>(`[data-board-edge="${CSS.escape(edge.id)}"]`);
      const w = label?.offsetWidth || LABEL_FALLBACK.w;
      const h = label?.offsetHeight || LABEL_FALLBACK.h;
      flowRects.push({ x: labelX - w / 2, y: labelY - h / 2, w, h });
    }
  };

  const recolor = () => {
    const scope = canvas.parentElement ?? document.body;
    sprites = {
      base: dotSprite(resolveColor(scope, "var(--muted-foreground)")),
      peak: dotSprite(resolveColor(scope, "var(--foreground)")),
    };
  };

  /** Back to React Flow's own grid: clear, show `<Background>`, stop. */
  const release = () => {
    running = false;
    cancelAnimationFrame(raf);
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    wrapper?.removeAttribute("data-ripple");
    taken = false;
    // Next time, the colours are read again (the theme may have changed while at rest).
    sprites = null;
  };

  const draw = (now: number, g: number) => {
    if (!ctx) return;
    const state = getState();
    const w = state.width;
    const h = state.height;
    const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
    if (w !== size.w || h !== size.h || dpr !== size.dpr) {
      size = { w, h, dpr };
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
    }
    if (!sprites) recolor();
    if (!sprites) return;
    rebuildRects(state);
    const [tx, ty, zoom] = state.transform;
    screenRects.length = 0;
    for (const rect of flowRects)
      screenRects.push({ x: rect.x * zoom + tx, y: rect.y * zoom + ty, w: rect.w * zoom, h: rect.h * zoom });

    const frame = fieldFrame(w, h, zoom, g, now, screenRects, reducedQuery.matches);
    const grid = gridAt(tx, ty, zoom);
    const scale = SPRITE / 2 / SPRITE_R;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    for (let y = grid.oy - grid.gap; y < h + grid.gap; y += grid.gap) {
      for (let x = grid.ox - grid.gap; x < w + grid.gap; x += grid.gap) {
        dotAt(x, y, frame, out);
        const s = out.r * scale;
        ctx.globalAlpha = out.base;
        ctx.drawImage(sprites.base, out.x - s, out.y - s, s * 2, s * 2);
        if (out.peak > 0.01) {
          ctx.globalAlpha = out.peak;
          ctx.drawImage(sprites.peak, out.x - s, out.y - s, s * 2, s * 2);
        }
      }
    }
    ctx.globalAlpha = 1;
  };

  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    const g = level.tick(now);
    if (g === 0 && level.settled) return release();
    draw(now, g);
    // Hide `<Background>` only once this canvas has drawn the same grid, in the same frame: never no dots, never two.
    if (!taken) {
      wrapper?.setAttribute("data-ripple", "");
      taken = true;
    }
  };

  const start = () => {
    if (running) return;
    running = true;
    if (!document.hidden) raf = requestAnimationFrame(frame);
  };

  const onVisibility = () => {
    cancelAnimationFrame(raf);
    if (running && !document.hidden) raf = requestAnimationFrame(frame);
  };
  document.addEventListener("visibilitychange", onVisibility);
  if (initial === 1) start();

  return {
    setActive(active) {
      level.set(active ? 1 : 0, performance.now());
      if (!level.settled) start();
    },
    recolor() {
      if (sprites) recolor();
    },
    dispose() {
      release();
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
