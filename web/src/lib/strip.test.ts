import { describe, expect, test } from "bun:test";
import { placeAfterKey, placesToDraw, stretchInView } from "./strip";

describe("stretchInView", () => {
  const width = 354;
  const pitch = 62;

  test("covers the photos in view and a strip's width to either side", () => {
    for (const scrolled of [0, 61, 1000, 155_000, 309_652]) {
      const { from, to } = stretchInView({ scrolled, width, pitch });
      expect(from * pitch).toBeLessThanOrEqual(Math.max(0, scrolled - width));
      expect(to * pitch).toBeGreaterThanOrEqual(scrolled + 2 * width);
      expect(to - from).toBeLessThanOrEqual(30);
    }
  });

  test("stays the same while the strip moves less than a step", () => {
    const at = (scrolled: number) => stretchInView({ scrolled, width, pitch });
    expect(at(62 * 100 + 40)).toEqual(at(62 * 100 + 41));
  });
});

describe("placesToDraw", () => {
  test("keeps a far place and some beside it, in the order of the list", () => {
    expect(placesToDraw({ from: 0, to: 3 }, [40], 50)).toEqual([0, 1, 2, 36, 37, 38, 39, 40, 41, 42, 43, 44]);
  });

  test("draws a kept place in the stretch once, and none the list lacks", () => {
    expect(placesToDraw({ from: 0, to: 24 }, [1, -1, 9], 3)).toEqual([0, 1, 2]);
  });
});

describe("placeAfterKey", () => {
  test("moves one photo and carries on from the other end", () => {
    expect(placeAfterKey("ArrowRight", 23, 5000)).toBe(24);
    expect(placeAfterKey("ArrowDown", 4999, 5000)).toBe(0);
    expect(placeAfterKey("ArrowLeft", 24, 5000)).toBe(23);
    expect(placeAfterKey("ArrowUp", 0, 5000)).toBe(4999);
  });

  test("leaves every other key to the browser", () => {
    for (const key of ["Home", "End", "Tab", " ", "a"]) expect(placeAfterKey(key, 3, 9)).toBeUndefined();
  });
});
