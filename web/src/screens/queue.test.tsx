import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Select } from "@selects/server";
import { MemoryRouter } from "react-router";
import { fakePage } from "@/fake-page";

type Handlers = { "aria-label"?: string; onClick?: () => void; onKeyDown?: (event: object) => void };

/** What the closed sheet and the select in it ask of a browser. */
const browser = {
  getComputedStyle: () => ({}),
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  HTMLElement: class {},
  HTMLFormElement: class {},
  HTMLSelectElement: class {
    set value(_: string) {}
  },
  HTMLInputElement: class {
    set checked(_: boolean) {}
  },
};
const real = Object.keys(browser).map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);

let page: Awaited<ReturnType<typeof fakePage>>;
let drawn: object[];
let comeBack: () => void;
const server = { queue: "", pool: "", nextUp: "", refuses: false, sent: [] as string[] };
const network = spyOn(globalThis, "fetch");
afterAll(() => network.mockRestore());

const select = (id: string) => ({ id, fileName: `${id}.jpg`, capturedAt: null }) as Select;
const answers: Record<string, () => object> = {
  "/api/queue": () => ({ queue: [...server.queue].map(select), pool: [...server.pool].map(select) }),
  "/api/schedule": () => ({
    schedule: { slots: [], timeZone: "UTC", graceMinutes: 0 },
    rules: {
      captureDay: { on: false, posts: 1 },
      place: { on: false, km: 1, posts: 1 },
      order: "random",
    },
    upcoming: [...server.nextUp].map((id) => ({
      id: "slot",
      state: "planned",
      selectId: id,
      fileName: `${id}.jpg`,
      picked: "queue",
      dueAt: 0,
      slotAt: 0,
    })),
    history: [],
    problems: [],
    attention: [],
    nextSlotAt: null,
    paused: false,
    dryRun: false,
    poolSize: 1,
  }),
};

beforeEach(async () => {
  Object.assign(server, { queue: "abc", pool: "xyz", nextUp: "a", refuses: false, sent: [] });
  network.mockImplementation((async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    if (init?.method === "PUT") server.sent.push(JSON.parse(String(init.body)).selectIds.join(""));
    const refused = server.refuses && pathname === "/api/queue";
    if (init?.method === "PUT" && !refused) {
      const all = server.queue + server.pool;
      server.queue = server.sent.at(-1) ?? "";
      server.pool = [...all].filter((id) => !server.queue.includes(id)).join("");
    }
    const response = Response.json(refused ? {} : answers[pathname]?.(), { status: refused ? 500 : 200 });
    const copy = Object.defineProperty(response.clone(), "url", { value: url });
    return Object.defineProperties(response, { url: { value: url }, clone: { value: () => copy } });
  }) as unknown as typeof fetch);

  page = await fakePage();
  Object.assign(globalThis, browser);
  Object.assign(window, browser, { setTimeout, clearTimeout });
  drawn = [];
  const create = document.createElement.bind(document);
  Object.assign(document, {
    head: create("head"),
    querySelector: () => null,
    removeEventListener() {},
    createElement: (name: string) => {
      const node = Object.assign(create(name), { options: [], focus() {}, closest: () => null });
      drawn.push(node);
      return node;
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") comeBack = listener;
    },
  });
  const { QueueScreen } = await import("./queue");
  page.render(
    <MemoryRouter>
      <QueueScreen />
    </MemoryRouter>,
  );
  await page.turns();
  expect(page.errors).toEqual([]);
  expect(shown()).toEqual({ queue: "abc", pool: "xyz" });
});
afterEach(async () => {
  await page.close();
  for (const [name, was] of real) {
    if (was) Object.defineProperty(globalThis, name, was);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const handlersOf = (node: object) =>
  Object.entries(node).find(([key]) => key.startsWith("__reactProps$"))?.[1] as Handlers | undefined;
const isShown = (node: object | null): boolean => {
  const { parentNode, nodeName } = node as { parentNode: object | null; nodeName: string };
  return parentNode === null ? nodeName === "DIV" : isShown(parentNode);
};
const controls = (label: RegExp) =>
  drawn.flatMap((node) => {
    const handlers = handlersOf(node);
    const match = label.exec(handlers?.["aria-label"] ?? "");
    return handlers && match && isShown(node)
      ? [{ handlers, id: match[1] ?? "", place: Number(match[2]) }]
      : [];
  });
const handles = () => controls(/^Reorder (.)\.jpg, position (\d+)/).sort((a, b) => a.place - b.place);
const poolButtons = () => controls(/^Add (.)\.jpg to the queue/);
const shown = () => ({
  queue: handles()
    .map(({ id }) => id)
    .join(""),
  pool: poolButtons()
    .map(({ id }) => id)
    .sort()
    .join(""),
});
const everyHandler = () => [...handles(), ...poolButtons()].map(({ handlers }) => handlers);
const check = async () => {
  for (const visibilityState of ["hidden", "visible"]) {
    Object.assign(document, { visibilityState });
    comeBack();
  }
  await page.turns();
};
const press = async (id: string, key: string) => {
  handles()
    .find((handle) => handle.id === id)
    ?.handlers.onKeyDown?.({ key, preventDefault() {} });
  await page.turns();
};
const add = async (id: string) => {
  poolButtons()
    .find((button) => button.id === id)
    ?.handlers.onClick?.();
  await page.turns();
};

test("a check that brings nothing new draws no photo again, in the queue or in the pool", async () => {
  const before = everyHandler();
  expect(before.length).toBe(6);
  await check();
  await check();
  expect(everyHandler().map((handlers, index) => handlers === before[index])).toEqual(Array(6).fill(true));
});

test("a check brings what changed elsewhere: the order, the pool and which select is next up", async () => {
  server.queue = "cab";
  server.pool = "xy";
  await check();
  expect(shown()).toEqual({ queue: "cab", pool: "xy" });
  server.queue = "abc";
  server.pool = "xyz";
  await check();
  expect(shown()).toEqual({ queue: "abc", pool: "xyz" });
  expect(page.text()).toMatch(/01a\.jpgNext up02b\.jpgNo capture date/);
  server.nextUp = "b";
  await check();
  expect(page.text()).toMatch(/01a\.jpgNo capture date02b\.jpgNext up/);
});

test("a change the server refused gives way to the same answer as before it", async () => {
  server.refuses = true;
  await press("a", "ArrowDown");
  expect(shown().queue).toBe("bac");
  expect(page.text()).toContain("Couldn't save the queue.");
  server.refuses = false;
  await check();
  expect(shown()).toEqual({ queue: "abc", pool: "xyz" });
});

test("a check that failed says so, and the next one with the same answer takes it back", async () => {
  server.refuses = true;
  await check();
  expect(page.text()).toContain("what shows may be out of date");
  server.refuses = false;
  await check();
  expect(page.text()).not.toContain("what shows may be out of date");
  expect(shown()).toEqual({ queue: "abc", pool: "xyz" });
});

test("a change after a check that drew nothing starts from what shows", async () => {
  await press("a", "End");
  await check();
  await add("y");
  await check();
  await press("y", "Home");
  expect(server.sent).toEqual(["bca", "bcay", "ybca"]);
  expect(shown()).toEqual({ queue: "ybca", pool: "xz" });
});
