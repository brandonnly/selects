import { describe, expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { SNAP_STEP } from "@/lib/strip";
import { DRAW_ALL_UP_TO, PreviewPicker, Strip } from "./preview-picker";

const library = (count: number) =>
  Array.from({ length: count }, (_, n) => ({ id: `id-${n}`, fileName: `fixture-${n}.jpg` }) as Select);

const picker = (count: number, chosen: number) =>
  renderToString(<PreviewPicker selects={library(count)} chosen={`id-${chosen}`} onChoose={() => {}} />);

const strip = (count: number, chosen: number, view?: { from: number; to: number; focused: string }) => ({
  selects: library(count),
  chosen: `id-${chosen}`,
  onChoose: () => {},
  view,
});

const inputs = (html: string) => html.match(/<input[^>]*>/g) ?? [];
const attribute = (input: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(input)?.[1];

function EveryPhoto({ count, chosen }: { count: number; chosen: number }) {
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Preview with</legend>
      <div className="-mx-1 flex snap-x gap-1.5 overflow-x-auto p-1.5">
        {library(count).map((select, n) => (
          <label
            key={select.id}
            className="relative h-16 w-14 shrink-0 cursor-pointer snap-start scroll-ml-1.5 overflow-hidden bg-muted has-[:checked]:outline-2 has-[:checked]:outline-offset-2 has-[:checked]:outline-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
          >
            <input
              type="radio"
              name="preview-select"
              className="sr-only"
              checked={n === chosen}
              onChange={() => {}}
            />
            <img
              src={`/api/selects/${select.id}/thumbnail`}
              alt={select.fileName}
              loading="lazy"
              className="size-full object-cover"
            />
          </label>
        ))}
      </div>
    </fieldset>
  );
}

describe("up to the limit", () => {
  test("is the plain strip of every photo, with nothing added", () => {
    for (const count of [2, 5, 100, DRAW_ALL_UP_TO]) {
      expect(picker(count, 1)).toBe(renderToString(<EveryPhoto count={count} chosen={1} />));
    }
  });

  test("leaves scrolling to the browser", () => {
    expect(handlersOf(Strip({ ...strip(DRAW_ALL_UP_TO, 0), onScroll: () => {} }))).toEqual(["onChange"]);
  });
});

describe("over the limit", () => {
  test("leaves the arrow keys to the browser", () => {
    const view = { from: 0, to: 24, focused: "" };
    expect(handlersOf(Strip({ ...strip(5000, 0, view), onScroll: () => {} }))).toEqual([
      "onScroll",
      "onChange",
    ]);
  });

  test("draws the first photos, and the chosen one wherever it is with one either side", () => {
    const first = Array.from({ length: 24 }, (_, n) => `id-${n}`);
    for (const count of [DRAW_ALL_UP_TO + 1, 5000]) {
      const drawn = inputs(picker(count, 400));
      const beside = ["id-399", "id-400", "id-401"];
      expect(drawn.map((input) => attribute(input, "value"))).toEqual([...first, ...beside]);
      expect(drawn.filter((input) => input.includes("checked"))).toEqual([
        expect.stringContaining('value="id-400"'),
      ]);
    }
  });

  test("says each photo's place in the whole library", () => {
    for (const input of inputs(picker(5000, 4000))) {
      const place = Number(attribute(input, "value")?.slice("id-".length));
      expect(attribute(input, "aria-posinset")).toBe(String(place + 1));
      expect(attribute(input, "aria-setsize")).toBe("5000");
    }
  });

  test("adds nothing but photos for a screen reader to read", () => {
    const extra = picker(5000, 0).match(/<(span|div)(?![^>]*(aria-hidden="true"|snap-x))[^>]*>/g);
    expect(extra).toBeNull();
  });

  const views = [0, 6, 96, 300, 2400, 4968, 4992].map((from) => ({ from, to: from + 18, focused: "id-77" }));

  test("puts each photo where it is when all are drawn, on a strip as long", () => {
    for (const view of views) {
      const html = renderToString(<Strip {...strip(5000, 1234, view)} />);
      const photos = [
        ...html.matchAll(/<label[^>]*inset-inline-start:([\d.]+)rem[^>]*><input[^>]*value="id-(\d+)"/g),
      ];
      expect(photos).toHaveLength(inputs(html).length);
      const drawn = photos.map(([, , place]) => place);
      for (const kept of ["76", "77", "78", "1233", "1234", "1235"]) expect(drawn).toContain(kept);
      for (const [, start, place] of photos) expect(Number(start)).toBe(0.375 + Number(place) * 3.875);
      expect(html).toContain(`<div aria-hidden="true" style="width:${5000 * 3.875 - 0.375}rem"`);
    }
  });

  test("snaps to every photo drawn and those far past them, at the place of each", () => {
    for (const view of views) {
      const html = renderToString(<Strip {...strip(5000, 1234, view)} />);
      const points = new Set(
        [
          ...html.matchAll(/<span aria-hidden="true" style="inset-inline-start:([\d.]+)rem"[^>]*snap-start/g),
        ].map(([, start]) => (Number(start) - 0.375) / 3.875),
      );
      for (let place = view.from - SNAP_STEP; place < view.to + SNAP_STEP; place++) {
        if (place >= 0 && place < 5000) expect(points).toContain(place);
      }
      for (let place = 1230; place <= 1238; place++) expect(points).toContain(place);
      expect(html.match(/<label[^>]*snap-start/)).toBeNull();
    }
  });

  test("draws every photo, as up to the limit, when the strip can't be measured", () => {
    const html = renderToString(<Strip {...strip(5000, 0)} />);
    expect(inputs(html)).toHaveLength(5000);
    expect(html.match(/<label[^>]*snap-start/g)).toHaveLength(5000);
    expect(html).not.toContain("<span");
  });
});

test("crossing the limit keeps each photo's own radio button, and so its focus", () => {
  const button = (drawn: ReactNode) =>
    elementsIn(drawn).find(
      ({ element, path }) => element.type === "input" && path.some((step) => step.includes("id-40")),
    )?.path;
  const below = button(Strip(strip(DRAW_ALL_UP_TO, 40)));
  const above = button(Strip(strip(DRAW_ALL_UP_TO + 1, 40, { from: 300, to: 318, focused: "" })));
  expect(below).toBeDefined();
  expect(above).toEqual(below);
});

function handlersOf(drawn: ReactNode) {
  const names = elementsIn(drawn).flatMap(({ element }) =>
    Object.entries(element.props as object).flatMap(([name, value]) =>
      name.startsWith("on") && value !== undefined ? [name] : [],
    ),
  );
  return [...new Set(names)];
}

/** Every element with its path. React keeps a DOM node for as long as its path stays the same. */
function elementsIn(node: ReactNode, path: string[] = []): { element: ReactElement; path: string[] }[] {
  if (Array.isArray(node)) {
    return node.flatMap((child, n) =>
      elementsIn(child, [...path, isValidElement(child) && child.key !== null ? "" : `[${n}]`]),
    );
  }
  if (!isValidElement(node)) return [];
  const type = typeof node.type === "string" ? node.type : "component";
  const here = [...path, `${type}:${node.key ?? ""}`];
  return [
    { element: node, path: here },
    ...elementsIn((node.props as { children?: ReactNode }).children, here),
  ];
}
