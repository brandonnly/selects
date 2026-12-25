import { describe, expect, test } from "bun:test";
import { placesBeside, placesIn, placesToDraw, SNAP_STEP, stretchInView, stretchToSnap } from "./strip";

const pitch = 62;

const stretchAt = (scrolled: number, width = 354) => {
  const stretch = stretchInView({ scrolled, width, pitch });
  if (stretch === undefined) throw new Error("not measured");
  return stretch;
};

describe("stretchInView", () => {
  test("covers the photos in view and a strip's width to either side", () => {
    for (const width of [280, 354, 466, 900]) {
      for (const scrolled of [0, 61, 1000, 155_000, 309_652]) {
        const { from, to } = stretchAt(scrolled, width);
        expect(from * pitch).toBeLessThanOrEqual(Math.max(0, scrolled - width));
        expect(to * pitch).toBeGreaterThanOrEqual(scrolled + 2 * width);
        expect(to - from).toBeLessThanOrEqual((3 * width) / pitch + 13);
      }
    }
  });

  test("stays the same while the strip moves less than a step", () => {
    expect(stretchAt(62 * 100 + 40)).toEqual(stretchAt(62 * 100 + 41));
  });

  test("is the same in right to left text, where the strip scrolls to negative", () => {
    expect(stretchAt(-6200)).toEqual(stretchAt(6200));
  });

  test("is undefined when a measurement makes no sense", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(stretchInView({ scrolled: 0, width: bad, pitch })).toBeUndefined();
      expect(stretchInView({ scrolled: 0, width: 354, pitch: bad })).toBeUndefined();
    }
    expect(stretchInView({ scrolled: Number.NaN, width: 354, pitch })).toBeUndefined();
    expect(stretchInView({ scrolled: 0, width: 0, pitch: 0 / 0 })).toBeUndefined();
  });
});

describe("stretchToSnap", () => {
  test("has a point under every place a fling can reach, from any scroll position in any library", () => {
    for (const count of [751, 1000, 5000]) {
      for (let scrolled = 0; scrolled <= count * pitch; scrolled += 31) {
        const points = placesIn(stretchToSnap(stretchAt(scrolled)), count);
        const at = Math.floor(scrolled / pitch);
        expect(points[0]).toBeLessThanOrEqual(Math.max(0, at - SNAP_STEP));
        expect(points.at(-1)).toBeGreaterThanOrEqual(Math.min(count - 1, at + SNAP_STEP));
        expect(points).toHaveLength((points.at(-1) ?? 0) - (points[0] ?? 0) + 1);
      }
    }
  });

  test("changes the points at most twice in a hundred photos, however often a fling redraws", () => {
    let changes = 0;
    let was = "";
    for (let scrolled = 0; scrolled <= 5000 * pitch; scrolled += 31) {
      const now = JSON.stringify(stretchToSnap(stretchAt(scrolled)));
      if (now !== was) changes++;
      was = now;
    }
    expect(changes).toBeLessThanOrEqual((2 * 5000) / SNAP_STEP + 1);
  });
});

describe("placesToDraw", () => {
  test("keeps far places, in the order of the list", () => {
    expect(placesToDraw({ from: 6, to: 9 }, [40, 2], 50)).toEqual([2, 6, 7, 8, 40]);
  });

  test("draws a kept place in the stretch once, and none the list lacks", () => {
    expect(placesToDraw({ from: 0, to: 24 }, [1, -1, 9], 3)).toEqual([0, 1, 2]);
  });
});

describe("placesBeside", () => {
  test("puts the next photo each way beside the chosen one, round the ends, wherever the strip is", () => {
    for (const count of [751, 5000]) {
      for (const chosen of [0, 1, 300, count - 2, count - 1]) {
        for (const scrolled of [0, 100 * pitch, (count - 6) * pitch]) {
          const drawn = placesToDraw(stretchAt(scrolled), placesBeside(chosen, count), count);
          const at = drawn.indexOf(chosen);
          expect(drawn[(at + 1) % drawn.length]).toBe((chosen + 1) % count);
          expect(drawn.at(at - 1)).toBe((chosen - 1 + count) % count);
        }
      }
    }
  });

  test("is nothing without a chosen photo", () => {
    expect(placesBeside(-1, 5000)).toEqual([]);
  });
});
