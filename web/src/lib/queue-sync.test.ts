import { describe, expect, test } from "bun:test";
import type { Select } from "@selects/server";
import { createQueueSync, type QueueView } from "./queue-sync";

const select = (id: string) => ({ id }) as Select;
const view = (queue: string, pool: string, version?: string): QueueView => ({
  queue: [...queue].map(select),
  pool: [...pool].map(select),
  version,
});
const ok = <T>(data: T) => ({ data, error: null });
const refused = { data: null, error: { status: 500 } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type Outcome = Awaited<ReturnType<Parameters<typeof createQueueSync>[0]["save"]>>;

/** The screen, with every request answered by hand. */
function setup() {
  const reads: ReturnType<typeof Promise.withResolvers<{ data: QueueView | null; error: unknown }>>[] = [];
  const saves: ReturnType<typeof Promise.withResolvers<Outcome>>[] = [];
  const sent: string[] = [];
  const screen = { queue: "", pool: "", loadFailed: false, saveFailed: false, answers: 0 };
  const names = (selects: Select[]) => selects.map(({ id }) => id).join("");
  const sync = createQueueSync({
    read: () => {
      const read = Promise.withResolvers<{ data: QueueView | null; error: unknown }>();
      reads.push(read);
      return read.promise;
    },
    save: (selectIds) => {
      const save = Promise.withResolvers<Outcome>();
      saves.push(save);
      sent.push(selectIds.join(""));
      return save.promise;
    },
    show: ({ queue, pool }) => Object.assign(screen, { queue: names(queue), pool: names(pool) }),
    showLoadFailed: (loadFailed) => Object.assign(screen, { loadFailed }),
    showSaveFailed: (saveFailed) => Object.assign(screen, { saveFailed }),
    onAnswer: () => screen.answers++,
  });
  return {
    sync,
    screen,
    reads,
    sent,
    read: async (index: number, outcome: { data: QueueView | null; error: unknown }) => {
      reads[index]?.resolve(outcome);
      await settle();
    },
    answer: async (index: number, outcome: Outcome) => {
      saves[index]?.resolve(outcome);
      await settle();
    },
    lose: async (index: number) => {
      saves[index]?.reject(new Error("offline"));
      await settle();
    },
    change: async (next: QueueView) => {
      void sync.change(next);
      await settle();
    },
  };
}

/** A screen that shows `abc` queued and `xy` in the pool, as version 1. */
async function loaded(version: string | undefined = "1") {
  const context = setup();
  void context.sync.load();
  await context.read(0, ok(view("abc", "xy", version)));
  expect(context.screen).toMatchObject({ queue: "abc", pool: "xy" });
  return context;
}
const saved = (ids: string, version = "1") => ok({ selectIds: [...ids], version });

describe("a change to the queue", () => {
  test("shows at once, and stays with no read when the server saved it and has no news", async () => {
    const { screen, reads, sent, change, answer } = await loaded();
    await change(view("bac", "xy"));
    expect(screen).toMatchObject({ queue: "bac", answers: 0 });
    await answer(0, saved("bac"));
    await change(view("bacx", "y"));
    await answer(1, saved("bacx"));
    expect(sent).toEqual(["bac", "bacx"]);
    expect(screen).toEqual({ queue: "bacx", pool: "y", loadFailed: false, saveFailed: false, answers: 2 });
    expect(reads).toHaveLength(1);
  });

  test("is read again once when the server saved another queue, as while a slot posts its head", async () => {
    const { screen, reads, change, answer, read } = await loaded();
    await change(view("acb", "xy"));
    await answer(0, saved("cb", "2"));
    expect(reads).toHaveLength(2);
    await read(1, ok(view("cb", "xy", "2")));
    expect(screen).toMatchObject({ queue: "cb", pool: "xy", saveFailed: false });
    await change(view("bc", "xy"));
    await answer(1, saved("bc", "2"));
    expect(reads).toHaveLength(2);
  });

  test("is read again when only the saved queue differs", async () => {
    const { reads, change, answer } = await loaded();
    await change(view("bac", "xy"));
    await answer(0, saved("abc"));
    expect(reads).toHaveLength(2);
  });

  test("is read again once when anything else on the screen has news", async () => {
    const { screen, reads, change, answer, read } = await loaded();
    await change(view("bac", "xy"));
    await answer(0, saved("bac", "2"));
    expect(reads).toHaveLength(2);
    await read(1, ok(view("bac", "xyz", "2")));
    expect(screen).toMatchObject({ queue: "bac", pool: "xyz" });
    await change(view("abc", "xyz"));
    await answer(1, saved("abc", "2"));
    expect(reads).toHaveLength(2);
  });

  test("reads again after the next change when the read for its news failed or was overtaken", async () => {
    const { screen, reads, change, answer, read } = await loaded();
    await change(view("bac", "xy"));
    await answer(0, saved("bac", "2"));
    await read(1, refused);
    expect(screen.loadFailed).toBe(true);
    await change(view("abc", "xy"));
    await answer(1, saved("abc", "2"));
    expect(reads).toHaveLength(3);
    await change(view("cba", "xy"));
    await read(2, ok(view("abc", "xyz", "2")));
    expect(screen).toMatchObject({ queue: "cba", pool: "xy" });
    await answer(2, saved("cba", "2"));
    expect(reads).toHaveLength(4);
  });

  test("shows the whole view a server from before the update answers with, and reads nothing", async () => {
    const { screen, reads, change, answer } = setup();
    await change(view("ba", "xy"));
    await answer(0, ok(view("b", "xyz")));
    expect(screen).toMatchObject({ queue: "b", pool: "xyz", saveFailed: false, answers: 1 });
    expect(reads).toHaveLength(0);
  });

  test("is read again when the page was read from a server that gave no version", async () => {
    const { reads, change, answer } = setup();
    await change(view("ba", "xy"));
    await answer(0, saved("ba"));
    expect(reads).toHaveLength(1);
  });

  test("of several made during a save, only the last is sent and only its answer counts", async () => {
    const { screen, reads, sent, change, answer } = await loaded();
    await change(view("bac", "xy"));
    await change(view("bca", "xy"));
    await change(view("cba", "xy"));
    await answer(0, saved("ba", "2"));
    expect(screen).toMatchObject({ queue: "cba", answers: 0 });
    expect(reads).toHaveLength(1);
    await answer(1, saved("cba"));
    expect(sent).toEqual(["bac", "cba"]);
    expect(reads).toHaveLength(1);
  });
});

describe("a change that failed", () => {
  for (const [how, fail] of [
    ["an error", (context: Awaited<ReturnType<typeof loaded>>) => context.answer(0, refused)],
    ["no answer", (context: Awaited<ReturnType<typeof loaded>>) => context.lose(0)],
  ] as const) {
    test(`with ${how} says so and stays on screen when the server holds another queue`, async () => {
      const context = await loaded();
      const { screen, reads, change, read, answer } = context;
      await change(view("bac", "xy"));
      await fail(context);
      expect(screen).toMatchObject({ queue: "bac", saveFailed: true });
      expect(reads).toHaveLength(2);
      await read(1, ok(view("abc", "xyz", "2")));
      expect(screen).toMatchObject({ queue: "bac", pool: "xy", saveFailed: true });
      await change(view("bca", "xy"));
      expect(screen.saveFailed).toBe(true);
      await answer(1, saved("bca", "2"));
      expect(screen.saveFailed).toBe(false);
      expect(reads).toHaveLength(3);
    });

    test(`with ${how} is no longer said to have failed once the server is found to hold it`, async () => {
      const context = await loaded();
      const { screen, change, read } = context;
      await change(view("bac", "xy"));
      await fail(context);
      await read(1, ok(view("bac", "xyz", "2")));
      expect(screen).toMatchObject({ queue: "bac", pool: "xyz", saveFailed: false, loadFailed: false });
    });
  }

  test("is settled by a later read when the one right after it failed too", async () => {
    const { sync, screen, change, lose, read } = await loaded();
    await change(view("bac", "xy"));
    await lose(0);
    await read(1, refused);
    expect(screen).toMatchObject({ queue: "bac", saveFailed: true, loadFailed: false });
    void sync.load();
    await read(2, ok(view("abc", "xy", "1")));
    expect(screen).toMatchObject({ queue: "abc", saveFailed: true });
    void sync.load();
    await read(3, ok(view("bac", "xy", "1")));
    expect(screen).toMatchObject({ queue: "bac", saveFailed: false });
  });

  test("is not settled by a read that a newer change has overtaken", async () => {
    const { screen, change, lose, read } = await loaded();
    await change(view("bac", "xy"));
    await lose(0);
    await change(view("cab", "xy"));
    await read(1, ok(view("bac", "xy", "1")));
    expect(screen).toMatchObject({ queue: "cab", saveFailed: true });
  });
});

describe("a read of the queue", () => {
  test("that began before a change never shows, not even after its answer", async () => {
    const { sync, screen, change, answer, read } = await loaded();
    void sync.load();
    await change(view("bac", "xy"));
    await answer(0, saved("bac"));
    await read(1, ok(view("abc", "xy", "1")));
    expect(screen.queue).toBe("bac");
  });

  test("is not sent while a change is on its way", async () => {
    const { sync, reads, change, answer } = await loaded();
    await change(view("bac", "xy"));
    await sync.load();
    expect(reads).toHaveLength(1);
    await answer(0, saved("bac"));
    void sync.load();
    expect(reads).toHaveLength(2);
  });

  test("never replaces one that began after it, nor says how it went", async () => {
    const { sync, screen, read } = await loaded();
    void sync.load();
    void sync.load();
    await read(2, ok(view("ab", "xy", "3")));
    await read(1, refused);
    expect(screen).toMatchObject({ queue: "ab", loadFailed: false });
  });

  test("that fails keeps what shows and says so, until one works", async () => {
    const { sync, screen, read } = await loaded();
    void sync.load();
    await read(1, refused);
    expect(screen).toMatchObject({ queue: "abc", loadFailed: true });
    void sync.load();
    await read(2, ok(view("abc", "xy", "1")));
    expect(screen.loadFailed).toBe(false);
  });
});
