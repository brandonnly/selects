import { afterAll, beforeAll, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import type { Map as LeafletMap } from "leaflet";
import * as pinGroups from "@/lib/pin-groups";
import type { Located, Pins } from "./map-pins";

class FakeElement extends EventTarget {
  title = "";
  textContent = "";
  src = "";
  complete = false;
  naturalWidth = 0;
  parent: FakeElement | undefined;
  children: FakeElement[] = [];
  get isConnected(): boolean {
    return this === container || (this.parent?.isConnected ?? false);
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get nextSibling(): FakeElement | null {
    const siblings = this.parent?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  insertBefore(child: FakeElement, next: FakeElement | null) {
    child.remove();
    child.parent = this;
    this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
  }
  append(child: FakeElement) {
    this.insertBefore(child, null);
  }
  remove() {
    if (this.parent === undefined) return;
    if (active === this) active = undefined;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  focus() {
    active = this;
  }
}

let active: FakeElement | undefined;
let container: FakeElement;
let pane: FakeElement;
let pins: Pins;
let left: number;
let heard: Record<string, () => void>;
let opened: string[];
let listed: string[][];
let fits: { corners: [number, number][]; options: { animate?: boolean } }[];
let zoom: number;
let stillness: boolean;
let crowd: Located[];
let limit: number;
const WORLD = 256 * 2 ** 4;

function fakeMarker(at: [number, number], { icon }: { icon: { html: FakeElement } }) {
  const element = new FakeElement();
  element.append(icon.html);
  const marker = {
    on: (type: string, listener: (event: object) => void) => {
      element.addEventListener(type, (originalEvent) => listener({ type, originalEvent }));
      return marker;
    },
    addTo: () => {
      pane.append(element);
      return marker;
    },
    getElement: () => element,
    getLatLng: () => ({ lng: at[1], equals: (to: [number, number]) => at[0] === to[0] && at[1] === to[1] }),
    setLatLng: (to: [number, number]) => {
      at = to;
    },
    remove: () => element.remove(),
  };
  return marker;
}

function fakeMap() {
  const bounds = (from: number, to: number) => ({
    pad: (share: number) => bounds(from - (to - from) * share, to + (to - from) * share),
    getTopLeft: () => ({ x: from, y: 0 }),
    getBottomRight: () => ({ x: to, y: WORLD }),
    getSize: () => ({ x: to - from, y: WORLD }),
  });
  return {
    getZoom: () => zoom,
    fitBounds: (corners: [number, number][], options: { animate?: boolean }) => {
      fits.push({ corners, options });
    },
    getPane: () => pane,
    getContainer: () => container,
    getPixelWorldBounds: () => bounds(0, WORLD),
    getPixelBounds: () => bounds(left, left + 400),
    on: (type: string, listener: () => void) => {
      heard[type] = listener;
    },
    off: () => {},
  } as unknown as LeafletMap;
}

const at = (id: string, x: number) =>
  ({ id, fileName: `${id}.jpg`, latitude: 0, longitude: (x / WORLD - 0.5) * 360 }) as Located;
const drawn = () => pane.children.map(({ title }) => title);
const pin = (title: string) => pane.children.find((element) => element.title === title) as FakeElement;
const dragTo = (x: number) => {
  left = x;
  heard.move?.();
};
const panTo = (x: number) => {
  dragTo(x);
  heard.moveend?.();
};

const globals = { document: globalThis.document, window: globalThis.window };
beforeAll(() => {
  mock.module("leaflet", () => ({
    default: { marker: fakeMarker, divIcon: (options: object) => options },
  }));
  Object.assign(globalThis, {
    document: {
      createElement: () => new FakeElement(),
      get activeElement() {
        return active;
      },
    },
    window: Object.assign(new EventTarget(), { matchMedia: () => ({ matches: stillness }) }),
  });
});
afterAll(() => {
  Object.assign(globalThis, globals);
});

beforeEach(async () => {
  active = undefined;
  container = new FakeElement();
  pane = new FakeElement();
  container.append(pane);
  left = 1000;
  heard = {};
  opened = [];
  listed = [];
  fits = [];
  zoom = 4;
  stillness = false;
  const { createPins, UNGROUPED_LIMIT } = await import("./map-pins");
  limit = UNGROUPED_LIMIT;
  crowd = Array.from({ length: limit + 1 }, (_, index) => at(`crowd${index}`, 3900));
  pins = createPins(fakeMap(), {
    onOpen: ({ id }) => opened.push(id),
    onList: (selects) => listed.push(selects.map(({ id }) => id)),
  });
});

const updateLarge = (places: Located[]) => pins.update([...places, ...crowd]);
const click = (title: string) => pin(title).dispatchEvent(new Event("click"));

describe("in a small library", () => {
  test("every select has its own pin, in the Library's order, wherever it is and whatever it overlaps", () => {
    const places = [at("far", 3000), at("a", 1100), at("b", 1100), at("c", 1105)];
    pins.update(places);
    const all = ["far.jpg", "a.jpg", "b.jpg", "c.jpg"];
    expect(drawn()).toEqual(all);
    const before = [...pane.children];

    panTo(3000);
    zoom = 1;
    heard.move?.();
    heard.moveend?.();
    expect(drawn()).toEqual(all);
    expect(pane.children.every((element, index) => element === before[index])).toBe(true);
    click("c.jpg");
    expect(opened).toEqual(["c"]);
  });

  test("groups appear past the limit, not at it, and stay while the map is open", () => {
    const [first, ...rest] = crowd.map(({ id }) => at(id, 1100)) as [Located, ...Located[]];
    pins.update(rest);
    expect(drawn()).toHaveLength(limit);
    pins.update([first, ...rest]);
    expect(drawn()).toEqual([`${limit + 1} selects`]);
    pins.update(rest);
    expect(drawn()).toEqual([`${limit} selects`]);
  });
});

test("when grouping fails, every select has its own pin instead", () => {
  const complaint = spyOn(console, "error").mockImplementation(() => {});
  const broken = spyOn(pinGroups, "groupPlaces").mockImplementation(() => {
    throw new Error("broken");
  });
  try {
    updateLarge([at("a", 1100), at("b", 1100)]);
    expect(drawn()).toHaveLength(limit + 3);
    expect(complaint).toHaveBeenCalledTimes(1);
    panTo(1500);
    click("b.jpg");
    expect(opened).toEqual(["b"]);
  } finally {
    broken.mockRestore();
    complaint.mockRestore();
  }
});

test("a select without a finite place is not on the map", async () => {
  const { isLocated } = await import("./map-pins");
  const located = (latitude: number | null, longitude: number | null) =>
    isLocated({ ...at("a", 0), latitude, longitude });
  expect([located(0, 0), located(90, -180)]).toEqual([true, true]);
  expect([
    located(null, null),
    located(0, null),
    located(Number.NaN, 0),
    located(0, Number.POSITIVE_INFINITY),
  ]).toEqual([false, false, false, false]);
});

describe("opening a group", () => {
  test("zooms to its corners while a deeper zoom parts it, without moving for who asks for that", () => {
    updateLarge([at("a", 1100), at("b", 1120)]);
    click("2 selects");
    stillness = true;
    click("2 selects");
    const [a, b] = [at("a", 1100), at("b", 1120)];
    const corners = [
      [0, a.longitude],
      [0, b.longitude],
    ];
    expect(fits.map((fit) => fit.corners)).toEqual([corners, corners] as [number, number][][]);
    expect(fits.map(({ options }) => options.animate)).toEqual([undefined, false]);
    expect([opened, listed]).toEqual([[], []]);
  });

  test("lists its selects where no zoom parts them, at one spot or a step apart", () => {
    updateLarge([at("a", 1100), at("b", 1100), at("c", 1300), at("d", 1300.0001)]);
    for (const { title } of pane.children) expect(title).toBe("2 selects");
    for (const element of [...pane.children]) element.dispatchEvent(new Event("click"));
    expect(listed).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(fits).toEqual([]);
  });

  test("gives focus back to the pin that holds what was listed, or to the map without one", () => {
    const [a, b] = [at("a", 1100), at("b", 1100)];
    updateLarge([a, b, at("c", 1300)]);
    pins.focus([a, b]);
    expect(active).toBe(pin("2 selects"));
    updateLarge([b, at("c", 1300)]);
    pins.focus([a, b]);
    expect(active).toBe(pin("b.jpg"));
    updateLarge([at("c", 1300)]);
    pins.focus([a, b]);
    expect(active).toBe(container);
  });
});

test("draws only what is near the view, in the Library's order, and keeps a pin's element", () => {
  updateLarge([at("a", 1350), at("b", 1050), at("c", 1200), at("far", 3000)]);
  expect(drawn()).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
  const [a, c] = [pin("a.jpg"), pin("c.jpg")];

  panTo(1180);
  expect(drawn()).toEqual(["a.jpg", "c.jpg"]);
  panTo(1000);
  expect(drawn()).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
  expect([pin("a.jpg") === a, pin("c.jpg") === c]).toEqual([true, true]);
});

test("draws again during a drag once it leaves what was drawn, not before", () => {
  updateLarge([at("a", 1450), at("b", 1650)]);
  expect(drawn()).toEqual(["a.jpg"]);
  dragTo(1090);
  expect(drawn()).toEqual(["a.jpg"]);
  dragTo(1200);
  expect(drawn()).toEqual(["a.jpg", "b.jpg"]);
});

test("a pin that gains a neighbour keeps its element and says how many it stands for", () => {
  updateLarge([at("a", 1100)]);
  const a = pin("a.jpg");
  updateLarge([at("new", 1110), at("a", 1100)]);
  expect(drawn()).toEqual(["2 selects"]);
  expect(pin("2 selects")).toBe(a);
  expect(a.children.map(({ textContent }) => textContent)).toEqual(["", "2"]);
  updateLarge([at("a", 1100)]);
  expect(a.children).toHaveLength(1);
});

test("focus stays on its pin while others come and go around it, and when it leaves the view", () => {
  updateLarge([at("b", 1200), at("c", 1300)]);
  const b = pin("b.jpg");
  b.focus();
  updateLarge([at("a", 1100), at("b", 1200)]);
  expect(drawn()).toEqual(["a.jpg", "b.jpg"]);
  expect(active).toBe(b);
  panTo(3000);
  expect(drawn()).toEqual(["b.jpg"]);
  expect(active).toBe(b);
});

test("focus goes to the pin that takes its select in, or to the map when the select is gone", () => {
  updateLarge([at("a", 1100)]);
  pin("a.jpg").focus();
  updateLarge([at("a", 1100), at("older", 1110)]);
  expect(active).toBe(pin("2 selects"));
  updateLarge([]);
  expect(active).toBe(container);
});

test("a photo that failed is not asked for again by a move, and is when the connection returns", () => {
  pins.update([at("a", 1100)]);
  const image = pin("a.jpg").children[0] as FakeElement;
  image.complete = true;
  image.src = "failed";
  panTo(1010);
  expect(image.src).toBe("failed");
  window.dispatchEvent(new Event("online"));
  expect(image.src).toBe("/api/selects/a/thumbnail");
});

test("a photo that keeps failing is asked for three more times, then left alone", () => {
  jest.useFakeTimers();
  try {
    pins.update([at("a", 1100)]);
    const image = pin("a.jpg").children[0] as FakeElement;
    image.complete = true;
    const askedAgain = [1, 2, 3, 4].map(() => {
      image.src = "failed";
      image.dispatchEvent(new Event("error"));
      jest.advanceTimersByTime(60_000);
      return image.src !== "failed";
    });
    expect(askedAgain).toEqual([true, true, true, false]);
  } finally {
    jest.useRealTimers();
  }
});

test("a photo asked for when the connection returns is not asked for again by the retry before it", () => {
  jest.useFakeTimers();
  try {
    pins.update([at("a", 1100)]);
    const image = pin("a.jpg").children[0] as FakeElement;
    image.complete = true;
    const fail = () => {
      image.src = "failed";
      image.dispatchEvent(new Event("error"));
    };
    fail();
    jest.advanceTimersByTime(1_000);
    window.dispatchEvent(new Event("online"));
    expect(image.src).not.toBe("failed");
    fail();
    jest.advanceTimersByTime(9_000);
    expect(image.src).toBe("failed");
    jest.advanceTimersByTime(1_000);
    expect(image.src).not.toBe("failed");
  } finally {
    jest.useRealTimers();
  }
});

test("Enter opens a pin when pressed and Space when let go, once however long they are held", () => {
  pins.update([at("a", 1100)]);
  const press = (type: string, key: string, repeat = false) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { key, repeat });
    pin("a.jpg").dispatchEvent(event);
    return [opened.length, event.defaultPrevented];
  };
  expect(press("keydown", "Tab")).toEqual([0, false]);
  expect(press("keydown", "Enter")).toEqual([1, true]);
  expect(press("keydown", "Enter", true)).toEqual([1, true]);
  expect(press("keyup", "Enter")).toEqual([1, true]);
  expect(press("keydown", " ")).toEqual([1, true]);
  expect(press("keydown", " ", true)).toEqual([1, true]);
  expect(press("keyup", " ")).toEqual([2, true]);
});
