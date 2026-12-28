import { expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { renderToStaticMarkup } from "react-dom/server";
import { ListedSelects } from "./listed-selects";

const selects = Array.from(
  { length: 300 },
  (_, index) => ({ id: `s${index}`, fileName: `photo-${index}.jpg` }) as Select,
);

test("lists every select as a button named by its file, however many there are", () => {
  const html = renderToStaticMarkup(<ListedSelects selects={selects} onOpen={() => {}} />);
  const names = [
    ...html.matchAll(/<button type="button"[^>]*>\s*<img[^>]* alt="([^"]+)"[^>]*\/>\s*<\/button>/g),
  ];
  expect(names.map(([, name]) => name)).toEqual(selects.map(({ fileName }) => fileName));
});

test("each button opens its own select", () => {
  const opened: string[] = [];
  const list = ListedSelects({ selects, onOpen: ({ id }) => opened.push(id) });
  for (const item of list.props.children) item.props.children.props.onClick();
  expect(opened).toEqual(selects.map(({ id }) => id));
});
