import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { StrictMode } from "react";
import type { Root } from "react-dom/client";
import { DRAW_ALL_UP_TO } from "@/lib/grid";
import { dropWhenGone } from "@/lib/image";
import { SelectGrid } from "./select-grid";

const ROW = 104;
const VIEWPORT = 800;

class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, unknown> = { setProperty: () => {} };
  attributes = new Map<string, string>();
  parentNode: FakeNode | null = null;
  children: FakeNode[] = [];
  textContent = "";
  complete = false;
  listeners: [string, boolean, (event: object) => void][] = [];
  constructor(
    readonly nodeName: string,
    readonly ownerDocument: object,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get isConnected(): boolean {
    return this === page || (this.parentNode?.isConnected ?? false);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, `${value}`);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  insertBefore(child: FakeNode, next: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
    child.parentNode = this;
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child, null);
  }
  removeChild(child: FakeNode) {
    if (child.contains(active)) active = page;
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }
  contains(node: FakeNode | null): boolean {
    return node !== null && (node === this || this.contains(node.parentNode));
  }
  addEventListener(type: string, listener: (event: object) => void, options?: boolean | object) {
    this.listeners.push([type, options === true, listener]);
  }
  removeEventListener() {}
  getClientRects() {
    return [{}];
  }
  getBoundingClientRect() {
    if (this.nodeName !== "LI") return { top: -scrollY, height: 0 };
    const placed = Number(this.style.gridRowStart) || Math.floor(this.at() / 3) + 1;
    return { top: (placed - 1) * ROW - scrollY, height: ROW - 4 };
  }
  at() {
    return this.parentNode?.children.indexOf(this) ?? -1;
  }
}

let page: FakeNode;
let active: FakeNode;
let scrollY: number;
let root: Root;

const names = ["document", "window", "ResizeObserver", "getComputedStyle"] as const;
const globals = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
beforeAll(() => {
  const document = {
    nodeType: 9,
    addEventListener: () => {},
    createElement: (name: string) => new FakeNode(name.toUpperCase(), document),
    get activeElement() {
      return active;
    },
    get body() {
      return page;
    },
  };
  const window = Object.assign(new EventTarget(), {
    document,
    innerHeight: VIEWPORT,
    HTMLIFrameElement: class {},
  });
  Object.assign(document, { defaultView: window });
  const fakes = {
    document,
    window,
    getComputedStyle: () => ({ gridTemplateColumns: "80px 80px 80px", rowGap: "4px" }),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  for (const [name, value] of Object.entries(fakes))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
});
afterAll(() => {
  for (const [name, was] of globals) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});
beforeEach(async () => {
  page = new FakeNode("DIV", document);
  active = page;
  scrollY = 0;
  const { createRoot } = await import("react-dom/client");
  root = createRoot(page as unknown as HTMLElement);
});

afterEach(async () => {
  root.unmount();
  await new Promise((done) => setTimeout(done, 10));
});

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `${from + index}`);
const list = () => page.children[0] as FakeNode;
const drawnNames = () => list().children.map((item) => item.children[0]?.children[1]?.textContent);
const tile = (id: string) => list().children[drawnNames().indexOf(id)]?.children[0] as FakeNode;
const picture = (button: FakeNode) => button.children[0] as FakeNode;

async function show(ids: string[]) {
  const { flushSync } = await import("react-dom");
  const selects = ids.map((id) => ({ id }) as Select);
  flushSync(() =>
    root.render(
      <StrictMode>
        <SelectGrid selects={selects} className="grid-cols-3">
          {({ id }) => (
            <button type="button">
              <img ref={dropWhenGone} src={`/${id}`} alt="" />
              <span>{id}</span>
            </button>
          )}
        </SelectGrid>
      </StrictMode>,
    ),
  );
  await Promise.resolve();
}

async function scrollTo(y: number) {
  scrollY = y;
  window.dispatchEvent(new Event("scroll"));
  await Promise.resolve();
}

function focus(button: FakeNode) {
  active = button;
  for (const [type, capture, listener] of page.listeners)
    if (type === "focusin" && !capture) listener({ type, target: button, bubbles: true });
}

const onScreen = () => {
  const first = Math.floor(scrollY / ROW) * 3;
  return range(first, first + (VIEWPORT / ROW) * 3);
};

test("a long library draws what is on the screen, with its ends, and follows the scroll", async () => {
  await show(range(0, 5000));
  for (const y of [0, 90_000, 300]) {
    await scrollTo(y);
    const drawn = drawnNames();
    expect(drawn.length).toBeLessThan(120);
    for (const id of ["0", ...onScreen(), "4999"]) expect(drawn).toContain(id);
  }
});

test("a library that grows long keeps the tiles on the screen and the focused one, wherever it is", async () => {
  await show(range(0, DRAW_ALL_UP_TO));
  await scrollTo(3_120);
  const [focused, seen] = [tile("450"), tile("95")];
  active = focused;
  await show(["new", ...range(0, DRAW_ALL_UP_TO)]);
  expect(list().children.length).toBeLessThan(120);
  expect([active === focused, tile("450") === focused, tile("95") === seen]).toEqual([true, true, true]);

  await show(range(0, DRAW_ALL_UP_TO));
  expect(drawnNames()).toEqual(range(0, DRAW_ALL_UP_TO));
  expect([active === focused, tile("450") === focused, tile("95") === seen]).toEqual([true, true, true]);
  expect([...list().attributes.keys()]).toEqual(["class"]);
});

test("focus stays on its tile while the list scrolls away, with its neighbours ready for Tab", async () => {
  await show(range(0, 5000));
  const focused = tile("7");
  focus(focused);
  await scrollTo(90_000);
  expect(active).toBe(focused);
  for (const id of ["6", "7", "8"]) expect(drawnNames()).toContain(id);
});

test("a tile that goes drops its unfinished picture, and no tile that stays loses its own", async () => {
  await show(range(0, 5000));
  const [finished, unfinished] = [picture(tile("4")), picture(tile("5"))];
  finished.complete = true;
  const sources = () =>
    list().children.map((item) => picture(item.children[0] as FakeNode).attributes.has("src"));
  expect(sources()).not.toContain(false);
  await scrollTo(90_000);
  expect([finished.attributes.has("src"), unfinished.attributes.has("src")]).toEqual([true, false]);
  expect(sources()).not.toContain(false);
  await scrollTo(0);
  expect(picture(tile("5")).attributes.get("src")).toBe("/5");
});
