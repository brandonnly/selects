import { describe, expect, test } from "bun:test";
import { columnsIn, drawnItems, rowsNear, tallest } from "./grid";

const view = { columns: 3, tileHeight: 144, firstRow: 100, endRow: 102 };

test("columnsIn leaves out the empty column a tile makes when fewer columns fit than before", () => {
  expect(columnsIn("115.328px 115.328px 115.344px")).toBe(3);
  expect(columnsIn("114px 114px 114px 0px")).toBe(3);
});

describe("tallest", () => {
  const far = { top: 270_000, height: 265.703125 };

  test("leaves out boxes so far away that their height is rounded", () => {
    const near = [
      { top: 300, height: 265.671875 },
      { top: 300, height: 265.6875 },
    ];
    expect(tallest([...near, far])).toBe(265.6875);
  });

  test("still answers after a jump that leaves every box far away", () => {
    expect(tallest([{ top: -400_000, height: 265.6875 }, far])).toBe(265.703125);
    expect(tallest([])).toBe(0);
  });
});

describe("rowsNear", () => {
  const near = (top: number) => rowsNear({ top, viewport: 800, rowHeight: 100, margin: 200 });

  test("covers the screen and the margin on both sides", () => {
    expect(near(-5000)).toEqual({ firstRow: 48, endRow: 60 });
  });

  test("starts at the first row while the grid begins on the screen", () => {
    expect(near(300)).toEqual({ firstRow: 0, endRow: 7 });
  });

  test("has no rows while the grid is far below the screen", () => {
    expect(near(30_000)).toEqual({ firstRow: 0, endRow: 0 });
  });
});

describe("drawnItems", () => {
  test("draws the rows in view, and the ends of the list so Tab can enter it from either side", () => {
    expect(drawnItems(5000, view, -1)).toEqual([0, 300, 301, 302, 303, 304, 305, 4999]);
  });

  test("keeps the focused item and its neighbours, wherever the view is", () => {
    expect(drawnItems(5000, view, 40)).toEqual([0, 39, 40, 41, 300, 301, 302, 303, 304, 305, 4999]);
    expect(drawnItems(5000, view, 306)).toEqual([0, 300, 301, 302, 303, 304, 305, 306, 307, 4999]);
  });

  test("never goes past the list", () => {
    const start = { ...view, firstRow: 0, endRow: 9 };
    expect(drawnItems(5, start, 4)).toEqual([0, 1, 2, 3, 4]);
    expect(drawnItems(1, start, 0)).toEqual([0]);
    expect(drawnItems(0, start, -1)).toEqual([]);
  });

  test("draws one item to measure before there is a view", () => {
    expect(drawnItems(5000, undefined, -1)).toEqual([0]);
    expect(drawnItems(0, undefined, -1)).toEqual([]);
  });
});
