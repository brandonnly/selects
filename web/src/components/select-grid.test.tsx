import { expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { renderToStaticMarkup } from "react-dom/server";
import { DRAW_ALL_UP_TO } from "@/lib/grid";
import { SelectGrid } from "./select-grid";

function markup(count: number) {
  const selects = Array.from({ length: count }, (_, index) => ({ id: `${index}` }) as Select);
  return renderToStaticMarkup(
    <SelectGrid selects={selects} className="grid-cols-3 gap-1">
      {({ id }) => <button type="button">{id}</button>}
    </SelectGrid>,
  );
}

test("an ordinary library is a plain grid of every tile, with nothing measured or placed", () => {
  for (const count of [0, 5, DRAW_ALL_UP_TO]) {
    const items = Array.from({ length: count }, (_, id) => `<li><button type="button">${id}</button></li>`);
    expect(markup(count)).toBe(`<ul class="grid grid-cols-3 gap-1">${items.join("")}</ul>`);
  }
});

test("a longer one is not drawn in full, and says how long it is and where each tile stands", () => {
  const html = markup(DRAW_ALL_UP_TO + 1);
  expect(html.match(/<li/g)).toHaveLength(1);
  expect(html).toContain(`aria-setsize="${DRAW_ALL_UP_TO + 1}"`);
  expect(html).toContain('aria-posinset="1"');
});
