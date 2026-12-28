import { describe, expect, test } from "bun:test";
import { DRAW_ALL_UP_TO, drawnItems, viewFrom } from "./grid";

const near = [
  { top: 300, height: 144.15625 },
  { top: 300, height: 144.171875 },
];
const page = {
  gridTemplateColumns: "115.328px 115.328px 115.344px",
  rowGap: "4px",
  boxes: () => near,
  top: 300,
  viewport: 844,
};

describe("viewFrom", () => {
  test("counts the columns and takes the tallest tile, as a row of the page does", () => {
    expect(viewFrom(page)).toMatchObject({ columns: 3, tileHeight: 144.171875, firstRow: 0 });
  });

  test("leaves out the empty column a tile makes when fewer columns fit than before", () => {
    const rotated = { ...page, gridTemplateColumns: "114px 114px 114px 0px" };
    expect(viewFrom(rotated)).toMatchObject({ columns: 3 });
  });

  test("leaves out a tile so far away that its height is rounded, unless there is no other", () => {
    const far = { top: 270_000, height: 144.1875 };
    expect(viewFrom({ ...page, boxes: () => [...near, far] })).toMatchObject({ tileHeight: 144.171875 });
    expect(viewFrom({ ...page, boxes: () => [far] })).toMatchObject({ tileHeight: 144.1875 });
  });

  test("keeps a height it knows while the columns are the same, and measures again when they are not", () => {
    const known = { columns: 3, tileHeight: 150, firstRow: 0, endRow: 1 };
    expect(viewFrom({ ...page, known })).toMatchObject({ tileHeight: 150 });
    expect(viewFrom({ ...page, known: { ...known, columns: 4 } })).toMatchObject({ tileHeight: 144.171875 });
  });

  test("reaches past the screen on both sides, and has no rows while the grid is far below it", () => {
    const boxes = () => [{ top: 0, height: 100 }];
    const view = { ...page, rowGap: "normal", boxes, viewport: 800 };
    expect(viewFrom({ ...view, top: -50_000 })).toMatchObject({ firstRow: 487, endRow: 521 });
    expect(viewFrom({ ...view, top: 50_000 })).toMatchObject({ firstRow: 0, endRow: 0 });
  });

  test.each([
    ["no columns", { gridTemplateColumns: "none" }],
    ["columns without a width", { gridTemplateColumns: "0px 0px 0px" }],
    ["no tiles", { boxes: () => [] }],
    ["tiles without a height", { boxes: () => [{ top: 0, height: 0 }] }],
    ["a height that is not a number", { boxes: () => [{ top: 0, height: Number.NaN }] }],
    ["a place that is not a number", { top: Number.NaN }],
    ["a screen that is not a number", { viewport: Number.NaN }],
  ])("draws everything when it measures %s", (_, wrong) => {
    expect(viewFrom({ ...page, ...wrong })).toBe("all");
  });
});

describe("drawnItems", () => {
  const view = { columns: 3, tileHeight: 144, firstRow: 100, endRow: 102 };

  test("draws every item of an ordinary library, whatever was measured", () => {
    for (const count of [0, 1, 5, DRAW_ALL_UP_TO]) {
      const every = Array.from({ length: count }, (_, index) => index);
      for (const measured of [undefined, "all", view] as const)
        expect(drawnItems(count, measured, -1)).toEqual(every);
    }
  });

  test("draws the rows in view, and the ends of the list so Tab can enter it from either side", () => {
    expect(drawnItems(5000, view, -1)).toEqual([0, 300, 301, 302, 303, 304, 305, 4999]);
  });

  test("keeps the focused item and its neighbours, wherever the view is", () => {
    expect(drawnItems(5000, view, 40)).toEqual([0, 39, 40, 41, 300, 301, 302, 303, 304, 305, 4999]);
    expect(drawnItems(5000, view, 306)).toEqual([0, 300, 301, 302, 303, 304, 305, 306, 307, 4999]);
    expect(drawnItems(5000, view, 4999)).toEqual([0, 300, 301, 302, 303, 304, 305, 4998, 4999]);
  });

  test("draws one item to measure at first, and everything when measuring failed", () => {
    expect(drawnItems(5000, undefined, -1)).toEqual([0]);
    expect(drawnItems(5000, "all", -1)).toHaveLength(5000);
  });
});
