import { expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { renderToString } from "react-dom/server";
import { PreviewPicker } from "./preview-picker";

const library = (count: number) =>
  Array.from({ length: count }, (_, n) => ({ id: `id-${n}`, fileName: `fixture-${n}.jpg` }) as Select);

const picker = (count: number, chosen: number) =>
  renderToString(<PreviewPicker selects={library(count)} chosen={`id-${chosen}`} onChoose={() => {}} />);

const inputs = (count: number, chosen: number) => picker(count, chosen).match(/<input[^>]*>/g) ?? [];

test("draws few photos of a large library, and the chosen one wherever it is", () => {
  const drawn = inputs(5000, 4000);
  expect(drawn.length).toBeLessThanOrEqual(30);
  expect(drawn.filter((input) => input.includes("checked"))).toEqual([
    expect.stringContaining('value="id-4000"'),
  ]);
});

test("says each photo's place in the whole library", () => {
  const chosen = inputs(5000, 4000).find((input) => input.includes("checked"));
  expect(chosen).toContain('aria-posinset="4001"');
  expect(chosen).toContain('aria-setsize="5000"');
});

test("draws every photo of a small library once", () => {
  expect(inputs(5, 2)).toHaveLength(5);
});

test("has a snap point well past the photos drawn, where a fling may stop", () => {
  const points = picker(5000, 0).match(/<span[^>]*snap-start/g) ?? [];
  expect(points.length).toBeGreaterThan(100);
  expect(points.length).toBeLessThan(400);
});
