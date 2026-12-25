import { expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { renderToString } from "react-dom/server";
import { SelectGrid } from "./select-grid";

test("a long list is not drawn in full, and still says how long it is", () => {
  const selects = Array.from({ length: 5000 }, (_, index) => ({ id: `${index}` }) as Select);
  let drawn = 0;
  const html = renderToString(
    <SelectGrid selects={selects} className="grid-cols-3">
      {(select) => {
        drawn++;
        return <button type="button">{select.id}</button>;
      }}
    </SelectGrid>,
  );
  expect(drawn).toBe(1);
  expect(html).toContain('aria-setsize="5000"');
  expect(html).toContain('aria-posinset="1"');
});
