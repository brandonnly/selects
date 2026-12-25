import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { followGrid } from "./follow-grid";
import { drawnItems, type GridView } from "./grid";

const GAP = 4;
const PORTRAIT = { width: 390, viewport: 844 };
const LANDSCAPE = { width: 844, viewport: 390 };

let screen: { width: number; viewport: number };
let count: number;
let scrollY: number;
let above: number;
let tabHidden: boolean;
let shown: GridView | "all" | undefined;
let looks: number;
let tilesMeasured: number;
let resized: (() => void)[];
let stop: () => void;

const columnsThatFit = () => (screen.width < 640 ? 3 : 4);
const shortTile = () => (screen.width < 640 ? 144.15625 : 226.046875);
const rowHeight = () => shortTile() + 1 / 64;
const pageHeight = (tileHeight: number) => Math.ceil(count / columnsThatFit()) * (tileHeight + GAP);

function tiles() {
  const fit = columnsThatFit();
  const view = typeof shown === "object" ? shown : { columns: fit, tileHeight: rowHeight() };
  return drawnItems(count, shown, -1).map((index) => {
    const column = index % view.columns;
    const top = above - scrollY + Math.floor(index / view.columns) * (view.tileHeight + GAP);
    const height = column >= fit ? 0 : column === fit - 1 ? rowHeight() : shortTile();
    return { index, column, top: Math.fround(top), height: Math.fround(top + height) - Math.fround(top) };
  });
}

const list = {
  getClientRects: () => {
    looks++;
    return tabHidden ? [] : [{}];
  },
  getBoundingClientRect: () => ({ top: above - scrollY }),
  get children() {
    return tiles().map((tile) => ({
      getBoundingClientRect: () => {
        tilesMeasured++;
        return tabHidden ? { top: 0, height: 0 } : tile;
      },
    }));
  },
} as unknown as HTMLElement;

function gridTemplateColumns() {
  const fit = columnsThatFit();
  const extra = Math.max(0, ...tiles().map(({ column }) => column + 1 - fit));
  return [...Array(fit).fill("115.328px"), ...Array(extra).fill("0px")].join(" ");
}

function missingFromScreen() {
  const drawn = new Set(tiles().map(({ index }) => index));
  const row = (y: number) => Math.floor((y - above + scrollY) / (rowHeight() + GAP));
  const from = Math.max(0, row(0)) * columnsThatFit();
  const to = Math.min(count, (row(screen.viewport) + 1) * columnsThatFit());
  return Array.from({ length: Math.max(0, to - from) }, (_, n) => from + n).filter((n) => !drawn.has(n));
}

const send = (type: string) => window.dispatchEvent(new Event(type));
const scrollTo = (y: number) => {
  scrollY = y;
  send("scroll");
};
const rotate = (to: typeof PORTRAIT) => {
  screen = to;
  send("resize");
};
const start = async () => {
  stop = followGrid(list, (view) => {
    shown = view;
  });
  await Promise.resolve();
};

const names = ["document", "window", "ResizeObserver", "getComputedStyle"] as const;
const globals = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
beforeAll(() => {
  const fakeWindow = Object.defineProperty(new EventTarget(), "innerHeight", { get: () => screen.viewport });
  const fakes = {
    document: { body: {} },
    window: fakeWindow,
    getComputedStyle: () => ({ gridTemplateColumns: gridTemplateColumns(), rowGap: `${GAP}px` }),
    ResizeObserver: class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {
        resized = [];
      }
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
beforeEach(() => {
  stop?.();
  screen = PORTRAIT;
  count = 5000;
  scrollY = 0;
  above = 327;
  tabHidden = false;
  shown = undefined;
  looks = 0;
  tilesMeasured = 0;
  resized = [];
});

test("draws what is on the screen before the first paint, and after a scroll, in few tiles", async () => {
  await start();
  expect(missingFromScreen()).toEqual([]);
  scrollTo(120_000);
  expect(missingFromScreen()).toEqual([]);
  expect(tiles().length).toBeLessThan(100);
});

test("goes back to three columns when the phone is turned from landscape to portrait", async () => {
  await start();
  scrollTo(50_000);
  rotate(LANDSCAPE);
  expect(shown).toMatchObject({ columns: 4, tileHeight: rowHeight() });
  expect(missingFromScreen()).toEqual([]);
  rotate(PORTRAIT);
  expect(shown).toMatchObject({ columns: 3, tileHeight: rowHeight() });
  expect(missingFromScreen()).toEqual([]);
});

test("makes every row as tall as its tallest tile, so the page is as tall as with every tile drawn", async () => {
  await start();
  expect(shortTile()).toBeLessThan(rowHeight());
  expect(pageHeight((shown as GridView).tileHeight)).toBe(pageHeight(rowHeight()));
});

test("keeps the page's height while it scrolls past where browsers round a tile's height", async () => {
  count = 6000;
  let rounded = 0;
  for (let n = 0; n < 64; n++) {
    above = 327 + n / 64;
    await start();
    if ((tiles().at(-1)?.height ?? 0) > rowHeight()) rounded++;
    for (const y of [0, 3_000, 100_000, 290_000, 0]) {
      scrollTo(y);
      expect(shown).toMatchObject({ tileHeight: rowHeight() });
    }
    stop();
    shown = undefined;
    scrollY = 0;
  }
  expect(rounded).toBeGreaterThan(0);
});

test("fills the screen after a jump that leaves every drawn tile far away", async () => {
  count = 20_000;
  await start();
  scrollTo(480_000);
  expect(missingFromScreen()).toEqual([]);
  expect(shown).toMatchObject({ tileHeight: rowHeight() });
});

test("follows what is above it as that grows and goes", async () => {
  await start();
  for (const height of [40_000, 327]) {
    above = height;
    for (const callback of resized) callback();
    expect(missingFromScreen()).toEqual([]);
  }
});

test("a scroll looks once and measures no tile, as it cannot change their height", async () => {
  await start();
  [looks, tilesMeasured] = [0, 0];
  scrollTo(5_000);
  expect([looks, tilesMeasured]).toEqual([1, 0]);
  send("resize");
  expect(tilesMeasured).toBeGreaterThan(0);
  expect(missingFromScreen()).toEqual([]);
});

test("a change of size is looked at again only when it changed something", async () => {
  await start();
  looks = 0;
  send("resize");
  expect(looks).toBe(1);
  rotate(LANDSCAPE);
  expect(looks).toBe(3);
});

test("keeps what it drew while its tab is hidden, and looks again when it is shown", async () => {
  await start();
  scrollTo(50_000);
  const before = shown;
  tabHidden = true;
  scrollTo(0);
  expect(shown).toBe(before);
  tabHidden = false;
  for (const callback of resized) callback();
  expect(missingFromScreen()).toEqual([]);
});

test("draws everything to print, and goes back after", async () => {
  await start();
  send("beforeprint");
  expect(shown).toBe("all");
  scrollTo(9_000);
  expect(shown).toBe("all");
  send("afterprint");
  expect(shown).toMatchObject({ columns: 3 });
  expect(missingFromScreen()).toEqual([]);
});

test("draws everything in a browser without ResizeObserver", async () => {
  const observer = globalThis.ResizeObserver;
  Object.assign(globalThis, { ResizeObserver: undefined });
  await start();
  Object.assign(globalThis, { ResizeObserver: observer });
  expect(shown).toBe("all");
});

test("says nothing once stopped", async () => {
  const started = start();
  stop();
  await started;
  scrollTo(50_000);
  rotate(LANDSCAPE);
  expect(shown).toBeUndefined();
});
