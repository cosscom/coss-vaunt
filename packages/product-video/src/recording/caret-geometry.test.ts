import { describe, expect, it } from "vitest";
import { type FieldCaretInput, fieldCaretRect } from "./caret-geometry";

const input: FieldCaretInput = {
  field: { x: 100, y: 50, width: 300, height: 40 },
  border: { left: 1, top: 1 },
  clientWidth: 298,
  clientHeight: 38,
  scrollLeft: 0,
  scrollTop: 0,
  offset: { x: 61, y: 9 },
  height: 18,
  singleLine: true,
};

describe("fieldCaretRect", () => {
  it("places the caret at the mirror's offset, centred in a single-line field", () => {
    expect(fieldCaretRect(input)).toEqual({ x: 161, y: 61, width: 0, height: 18 });
  });

  it("follows an input's horizontal scroll", () => {
    expect(fieldCaretRect({ ...input, offset: { x: 361, y: 9 }, scrollLeft: 120 }).x).toBe(341);
  });

  it("keeps a caret past the visible text at the field's edge", () => {
    expect(fieldCaretRect({ ...input, offset: { x: 900, y: 9 } }).x).toBe(399);
    expect(fieldCaretRect({ ...input, scrollLeft: 400 }).x).toBe(101);
  });

  it("uses the mirror's line in a textarea, less its scroll, inside the visible box", () => {
    const textarea = {
      ...input,
      singleLine: false,
      field: { ...input.field, height: 100 },
      clientHeight: 98,
    };
    expect(fieldCaretRect({ ...textarea, offset: { x: 21, y: 45 } })).toEqual({
      x: 121,
      y: 95,
      width: 0,
      height: 18,
    });
    expect(fieldCaretRect({ ...textarea, offset: { x: 21, y: 245 }, scrollTop: 40 }).y).toBe(131);
    expect(fieldCaretRect({ ...textarea, offset: { x: 21, y: 45 }, scrollTop: 200 }).y).toBe(51);
  });

  it("is serialisable into the page on its own", () => {
    const revived = new Function(`return (${fieldCaretRect.toString()})`)() as typeof fieldCaretRect;
    expect(revived(input)).toEqual(fieldCaretRect(input));
  });
});
