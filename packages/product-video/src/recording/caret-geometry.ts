import type { Rect } from "./recording-manifest";

/** What the page measures to place the caret of an `<input>` or `<textarea>`; viewport CSS px. */
export type FieldCaretInput = {
  /** The field's border box. */
  field: Rect;
  border: { left: number; top: number };
  /** The field's padding box: where text can show. */
  clientWidth: number;
  clientHeight: number;
  scrollLeft: number;
  scrollTop: number;
  /** Where the caret sits in an unscrolled copy of the field (the mirror), from the copy's border-box corner. */
  offset: { x: number; y: number };
  /** The caret's line height. */
  height: number;
  /** An `<input>`: one line, centred vertically, so the mirror's top-aligned y doesn't apply. */
  singleLine: boolean;
};

/**
 * The caret as a zero-width rect: the mirror's offset moved by the field's own scroll, then clamped into the
 * padding box, so a caret scrolled out of a long input stays at its visible edge. Serialised into the page with
 * `toString()`: no imports, no closures over module scope.
 */
export function fieldCaretRect(input: FieldCaretInput): Rect {
  const { field, border, clientWidth, clientHeight, scrollLeft, scrollTop, offset, singleLine } = input;
  const left = field.x + border.left;
  const top = field.y + border.top;
  const height = Math.max(0, Math.min(input.height, clientHeight));
  const rawX = field.x + offset.x - scrollLeft;
  const rawY = singleLine ? top + (clientHeight - height) / 2 : field.y + offset.y - scrollTop;
  return {
    x: Math.min(left + clientWidth, Math.max(left, rawX)),
    y: Math.min(top + clientHeight - height, Math.max(top, rawY)),
    width: 0,
    height,
  };
}
