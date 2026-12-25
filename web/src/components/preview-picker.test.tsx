import { expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { renderToString } from "react-dom/server";
import { PreviewPicker } from "./preview-picker";

const library = (count: number) =>
  Array.from({ length: count }, (_, n) => ({ id: `id-${n}`, fileName: `fixture-${n}.jpg` }) as Select);

const picker = (count: number, chosen: number) =>
  renderToString(<PreviewPicker selects={library(count)} chosen={`id-${chosen}`} onChoose={() => {}} />);

const inputs = (count: number, chosen: number) => picker(count, chosen).match(/<input[^>]*>/g) ?? [];

const attribute = (input: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(input)?.[1];

test("draws the first photos of a large library, and the chosen one wherever it is", () => {
  const drawn = inputs(5000, 4000);
  const first = Array.from({ length: 24 }, (_, n) => `id-${n}`);
  expect(drawn.map((input) => attribute(input, "value"))).toEqual([...first, "id-4000"]);
  expect(drawn.filter((input) => input.includes("checked"))).toEqual([
    expect.stringContaining('value="id-4000"'),
  ]);
});

test("says each photo's place in the whole library", () => {
  for (const input of inputs(5000, 4000)) {
    const place = Number(attribute(input, "value")?.slice("id-".length));
    expect(attribute(input, "aria-posinset")).toBe(String(place + 1));
    expect(attribute(input, "aria-setsize")).toBe("5000");
  }
});

test("draws every photo of a small library once", () => {
  expect(inputs(5, 2)).toHaveLength(5);
});

test("has a snap point well past the photos drawn, where a fling may stop", () => {
  const points = picker(5000, 0).match(/<span[^>]*snap-start/g) ?? [];
  expect(points.length).toBeGreaterThan(100);
  expect(points.length).toBeLessThan(400);
});
