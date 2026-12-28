import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createApp } from "./app";
import { createCaptionStore } from "./caption-store";
import { createFakeClock, DAY, type FakeClock } from "./clock";
import { BucketSettings, loadConfig } from "./config";
import { openDatabase } from "./db";
import { createFakeBucket, FAKE_BUCKET_KEYS, type FakeBucket } from "./fake-bucket";
import { createFakeInstagram, type FakeInstagram } from "./fake-instagram";
import { type FixtureName, generateFixtures } from "./fixtures";
import { createInstagramApi } from "./instagram";
import { migrations } from "./migrations";

const TOKEN = "IGfake-schedule-api-token-0001";

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-schedule-api-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
let clock: FakeClock;
let instagram: FakeInstagram;
let bucket: FakeBucket;
let app: ReturnType<typeof createApp>;
let bodies: string[];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-schedule-api-"));
  db = openDatabase(dataDir, migrations);
  // Friday 2026-11-13, 09:00 UTC.
  clock = createFakeClock();
  instagram = createFakeInstagram({ clock });
  bucket = createFakeBucket();
  bodies = [];
  app = createApp({
    config: loadConfig({ DATA_DIR: dataDir }),
    db,
    webDir: join(dataDir, "no-ui"),
    instagram: createInstagramApi({ baseUrl: instagram.url }),
    fakeBucket: new BucketSettings(bucket.endpoint, bucket.name, "auto", undefined, FAKE_BUCKET_KEYS),
    clock,
  });
});
afterEach(async () => {
  await instagram.stop();
  await bucket.stop();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noExplicitAny: each test's assertions check the body's shape.
type Body = any;

async function request(path: string, init?: RequestInit): Promise<{ status: number; body: Body }> {
  const response = await app.fetch(new Request(`http://selects.test${path}`, init));
  const text = await response.text();
  bodies.push(text);
  let body: Body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body };
}

const send = (method: string, path: string, body?: unknown) =>
  request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function addSelect(name: FixtureName): Promise<string> {
  const { body } = await request(`/api/uploads?name=${basename(fixtures[name])}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: readFileSync(fixtures[name]),
  });
  return body.select.id;
}

const NOON = { id: "noon", days: [1, 2, 3, 4, 5, 6, 7], time: "12:00", spreadMinutes: 0 };

describe("the schedule", () => {
  test("starts with no slots, in UTC, with two hours' grace, unpaused", async () => {
    const { status, body } = await request("/api/schedule");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      schedule: { slots: [], timeZone: "UTC", graceMinutes: 120 },
      paused: false,
      rules: { captureDay: { on: true, posts: 5 }, place: { on: false }, order: "random" },
      upcoming: [],
      history: [],
      nextSlotAt: null,
      problems: [],
    });
  });

  test("saves slots with days, a time and a spread, in a timezone, and shows next up", async () => {
    const id = await addSelect("portrait");
    const slot = { ...NOON, days: [5, 1], spreadMinutes: 30 };
    const { status, body } = await send("PUT", "/api/schedule", {
      slots: [slot],
      timeZone: "Europe/Berlin",
      graceMinutes: 90,
    });
    expect(status).toBe(200);
    expect(body.schedule).toEqual({
      slots: [{ ...slot, days: [1, 5] }],
      timeZone: "Europe/Berlin",
      graceMinutes: 90,
    });
    // Noon in Berlin on Friday is 11:00 UTC; the next post is due within the spread after it.
    expect(body.upcoming[0].slotAt).toBe(Date.parse("2026-11-13T11:00:00Z"));
    expect(body.nextSlotAt).toBe(body.upcoming[0].dueAt);
    expect(body.upcoming).toEqual([
      expect.objectContaining({
        slotId: "noon",
        date: "2026-11-13",
        state: "planned",
        selectId: id,
        picked: "pool",
      }),
    ]);
    expect(body.problems).toEqual(["No Instagram account is connected."]);
    expect(body.attention).toEqual([]);
  });

  test("shows a select that cannot be posted as needing attention, with why", async () => {
    const id = await addSelect("portrait");
    // The caption route refuses text over the limit, so it is written as the store holds it.
    createCaptionStore(db).setOverride(id, { caption: "x".repeat(2300), altText: null });
    await send("PUT", "/api/queue", { selectIds: [id] });
    const { body } = await request("/api/schedule");
    expect(body.attention).toEqual([
      {
        selectId: id,
        fileName: "portrait.jpg",
        problems: [expect.stringContaining("2,200")],
        heldUntil: null,
      },
    ]);
  });

  test("refuses a timezone that is not one, and a time that is not one", async () => {
    const zone = await send("PUT", "/api/schedule", {
      slots: [],
      timeZone: "Atlantis/Lost",
      graceMinutes: 120,
    });
    expect(zone.status).toBe(422);
    expect(zone.body.problems).toEqual(["Atlantis/Lost is not a timezone."]);
    const time = await send("PUT", "/api/schedule", {
      slots: [{ ...NOON, time: "25:00" }],
      timeZone: "UTC",
      graceMinutes: 120,
    });
    expect(time.status).toBe(422);
    // A slot's ID names its runs in a URL: only letters, digits, - and _.
    const id = await send("PUT", "/api/schedule", {
      slots: [{ ...NOON, id: "a/b" }],
      timeZone: "UTC",
      graceMinutes: 120,
    });
    expect(id.status).toBe(422);
    expect((await request("/api/schedule")).body.schedule.slots).toEqual([]);
  });

  test("the pause switch and the pick rules are saved", async () => {
    expect((await send("PUT", "/api/schedule/paused", { paused: true })).status).toBe(200);
    const rules = {
      captureDay: { on: false, posts: 3 },
      place: { on: true, km: 25, posts: 4 },
      order: "newest",
    };
    expect((await send("PUT", "/api/pick-rules", rules)).body).toEqual(rules);
    const { body } = await request("/api/schedule");
    expect(body.paused).toBe(true);
    expect(body.rules).toEqual(rules);
    for (const km of [-1, 0, 2.5, 20_001]) {
      const bad = await send("PUT", "/api/pick-rules", { ...rules, place: { on: true, km, posts: 4 } });
      expect(bad.status).toBe(422);
    }
  });

  test("next up can be swapped and skipped", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    const saved = await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
    const chosen = saved.body.upcoming[0].selectId;
    const swapped = await send("POST", "/api/schedule/runs/noon_2026-11-13/swap");
    expect(swapped.status).toBe(200);
    expect(swapped.body.upcoming[0].selectId).toBe(chosen === a ? b : a);
    const skipped = await send("POST", "/api/schedule/runs/noon_2026-11-13/skip");
    expect(skipped.body.upcoming[0]).toMatchObject({ state: "skipped", selectId: null });
    const back = await send("POST", "/api/schedule/runs/noon_2026-11-13/unskip");
    expect(back.body.upcoming[0]).toMatchObject({ state: "planned" });
    expect([a, b]).toContain(back.body.upcoming[0].selectId);
    expect((await send("POST", "/api/schedule/runs/noon_2030-01-01/swap")).status).toBe(404);
    expect((await send("POST", "/api/schedule/runs/nonsense/skip")).status).toBe(404);
  });

  test("swapping with nothing else to choose says so", async () => {
    await addSelect("portrait");
    await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
    const { status, body } = await send("POST", "/api/schedule/runs/noon_2026-11-13/swap");
    expect(status).toBe(409);
    expect(body.problems).toEqual(["Nothing else to choose: the queue and the pool hold no other select."]);
  });

  test("the scheduler posts through the app's publisher", async () => {
    instagram.addAccount(TOKEN, { userId: "1784140001", username: "selects_test" });
    await send("PUT", "/api/instagram/token", { token: TOKEN });
    const id = await addSelect("portrait");
    await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
    clock.advance(Date.parse("2026-11-13T12:00:00Z") - clock.now());
    await app.scheduler.tick();
    await app.publisher.settled();
    const { body } = await request("/api/schedule");
    expect(body.history[0]).toMatchObject({ state: "posted", selectId: id });
    expect((await request("/api/posts")).body.posts[0].state).toBe("published");
    expect(bodies.join("\n")).not.toContain(TOKEN);
  });

  test("a select held back after a failed post is listed, and Try again clears the hold", async () => {
    instagram.addAccount(TOKEN, { userId: "1784140001", username: "selects_test" });
    await send("PUT", "/api/instagram/token", { token: TOKEN });
    const id = await addSelect("portrait");
    await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
    instagram.fail("container", "invalid");
    clock.advance(Date.parse("2026-11-13T12:00:00Z") - clock.now());
    await app.scheduler.tick();
    await app.publisher.settled();
    // A minute on, tomorrow's slot is planned.
    clock.advance(60_000);
    await app.scheduler.tick();
    const held = await request("/api/schedule");
    expect(held.body.attention).toEqual([
      expect.objectContaining({ selectId: id, heldUntil: Date.parse("2026-11-20T12:00:00Z") }),
    ]);
    expect(held.body.upcoming[0].selectId).toBeNull();
    const cleared = await send("DELETE", `/api/schedule/holds/${id}`);
    expect(cleared.status).toBe(200);
    expect(cleared.body.attention).toEqual([]);
    expect(cleared.body.upcoming[0].selectId).toBe(id);
    expect((await send("DELETE", `/api/schedule/holds/${id}`)).status).toBe(404);
  });
});

test("the first tick after a long stop reads the pool once for notices and once to plan, and tells it is low once", async () => {
  await addSelect("portrait");
  await send("PUT", "/api/notifications/webhook", { url: "https://example.invalid/hook" });
  await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 0 });
  await app.scheduler.tick();
  const pools: string[] = [];
  const query = db.query.bind(db);
  spyOn(db, "query").mockImplementation(((sql: string) => {
    const read = /^SELECT (id|\*) FROM \(/.exec(sql);
    if (read !== null) pools.push(read[1] as string);
    return query(sql);
  }) as typeof db.query);
  clock.advance(29 * DAY);
  await app.scheduler.tick();
  expect(pools).toEqual(["id", "*"]);
  const { recent } = (await request("/api/notifications")).body;
  expect(recent).toEqual([
    expect.objectContaining({
      event: "pool",
      message: expect.stringMatching(/^1 select is left in the pool, /),
      outcome: "would-send",
    }),
  ]);
});

for (const on of ["posted", "failed", "token", "pool"] as const) {
  test(`a stop between settling missed slots and telling of them loses no notice, with only ${on} on`, async () => {
    instagram.addAccount(TOKEN, { userId: "1784140001", username: "selects_test" });
    await send("PUT", "/api/instagram/token", { token: TOKEN });
    await addSelect("portrait");
    await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 0 });
    await app.scheduler.tick();
    const events = { posted: false, failed: false, token: false, pool: false, [on]: true };
    await send("PUT", "/api/notifications/events", { events, poolThreshold: 10 });
    clock.advance(4 * DAY);
    db.query("UPDATE instagram_account_fake SET expires_at = ?").run(clock.now() + DAY);
    await send("PUT", "/api/notifications/webhook", { url: "https://example.invalid/hook" });
    const check = spyOn(app.notifier, "check").mockImplementation(() => {
      throw new Error("stopped");
    });
    await expect(app.scheduler.tick()).rejects.toThrow("stopped");
    check.mockRestore();
    expect(app.scheduler.history().map((run) => run.state)).toEqual(Array(4).fill("missed"));
    expect(app.notifier.recent()).toEqual([]);

    const restarted = createApp({ config: loadConfig({ DATA_DIR: dataDir }), db, webDir: dataDir, clock });
    restarted.scheduler.recover();
    const tick = restarted.scheduler.tick();
    restarted.notifier.check();
    await tick;
    expect(restarted.notifier.recent().map((notice) => notice.event)).toEqual(
      on === "token" || on === "pool" ? [on] : [],
    );
  });
}

test("the schedule is read in as many statements however many selects the pool holds", async () => {
  const query = spyOn(db, "query");
  const read = async () => {
    query.mockClear();
    const { body } = await request("/api/schedule");
    return { statements: query.mock.calls.length, poolSize: body.poolSize };
  };
  await addSelect("portrait");
  await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
  const small = await read();
  await addSelect("landscape");
  await addSelect("square");
  const marked = await addSelect("noExif");
  db.query("UPDATE selects SET already_posted = 1 WHERE id = ?").run(marked);

  expect(await read()).toEqual({ statements: small.statements, poolSize: 3 });
});

describe("the queue", () => {
  test("is set in order, holds only selects in the pool, and lists the rest of the pool", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    const c = await addSelect("square");
    const { status, body } = await send("PUT", "/api/queue", { selectIds: [c, "no-such-select", a] });
    expect(status).toBe(200);
    expect(body.queue.map((select: Body) => select.id)).toEqual([c, a]);
    expect(body.pool.map((select: Body) => select.id)).toEqual([b]);
    const reordered = await send("PUT", "/api/queue", { selectIds: [a, c] });
    expect(reordered.body.queue.map((select: Body) => select.id)).toEqual([a, c]);
    expect((await request("/api/queue")).body.queue.map((select: Body) => select.id)).toEqual([a, c]);
  });

  test("a change that asks for IDs is answered with those saved and the version a read gives", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");

    const ids = await send("PUT", "/api/queue?answer=ids", { selectIds: [b, "no-such-select", a, b] });
    const read = await request("/api/queue");
    const view = await send("PUT", "/api/queue", { selectIds: [b, a] });

    expect(ids.status).toBe(200);
    expect(ids.body).toEqual({ selectIds: [b, a], version: expect.stringMatching(/^[0-9a-z]+$/) });
    expect(read.body.version).toBe(ids.body.version);
    expect(view.body).toEqual(read.body);
    expect(view.body.queue.map((select: Body) => select.id)).toEqual([b, a]);
    expect((await send("PUT", "/api/queue?answer=ids", { selectIds: [] })).body.selectIds).toEqual([]);
    expect((await send("PUT", "/api/queue?answer=all", { selectIds: [a] })).status).toBe(422);
    expect((await request("/api/queue")).body.queue).toEqual([]);
  });

  test("its version stays through every change to the queue, and changes with any other news", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    const version = async () => (await request("/api/queue")).body.version;
    const first = await version();
    for (const selectIds of [[a], [a, b], [b, a], [b], []]) {
      expect((await send("PUT", "/api/queue?answer=ids", { selectIds })).body.version).toBe(first);
      expect(await version()).toBe(first);
    }
    const seen = new Set([first]);
    const news = async (happens: () => unknown) => {
      await happens();
      const next = await version();
      expect(seen).not.toContain(next);
      seen.add(next);
      expect((await send("PUT", "/api/queue?answer=ids", { selectIds: [b] })).body.version).toBe(next);
    };
    const edit = (edits: Body) => send("PUT", `/api/selects/${a}/capture`, { edits, locationHidden: false });

    await news(() => addSelect("square"));
    await news(() => edit({ capturedAt: "2020-02-02T02:02:02" }));
    await news(() => edit({ capturedAt: "2020-02-02T02:02:03" }));
    await news(() => edit({ camera: null }));
    await news(() => db.query("UPDATE selects SET already_posted = 1 WHERE id = ?").run(b));
    await news(() => send("DELETE", `/api/selects/${a}`));
  });

  describe("changed while a slot posts its head", () => {
    async function duringPost() {
      instagram.addAccount(TOKEN, { userId: "1784140001", username: "selects_test" });
      await send("PUT", "/api/instagram/token", { token: TOKEN });
      const a = await addSelect("portrait");
      const b = await addSelect("landscape");
      const c = await addSelect("square");
      await send("PUT", "/api/schedule", { slots: [NOON], timeZone: "UTC", graceMinutes: 120 });
      await send("PUT", "/api/queue", { selectIds: [a, b, c] });
      return { a, b, c, before: (await request("/api/queue")).body.version };
    }
    const post = async () => {
      clock.advance(Date.parse("2026-11-13T12:00:00Z") - clock.now());
      await app.scheduler.tick();
    };
    const postState = async () => (await request("/api/posts")).body.posts[0].state;
    const queued = async () => (await request("/api/queue")).body.queue.map((select: Body) => select.id);

    test("the answer leaves it out with another version, and it posts once", async () => {
      const { a, b, c, before } = await duringPost();
      await post();

      const { body } = await send("PUT", "/api/queue?answer=ids", { selectIds: [a, c, b] });

      expect(await postState()).toBe("publishing");
      expect(body.selectIds).toEqual([c, b]);
      expect(body.version).not.toBe(before);
      await app.publisher.settled();
      expect(await postState()).toBe("published");
      expect(await queued()).toEqual([c, b]);
      expect(instagram.media).toHaveLength(1);
      const after = await send("PUT", "/api/queue?answer=ids", { selectIds: [b, c] });
      expect(after.body).toEqual({ selectIds: [b, c], version: body.version });
    });

    test("it is back at the head with the first version when its post fails", async () => {
      const { a, b, c, before } = await duringPost();
      instagram.fail("container", "invalid");
      await post();

      const { body } = await send("PUT", "/api/queue?answer=ids", { selectIds: [a, c, b] });

      expect(await postState()).toBe("publishing");
      expect(body.selectIds).toEqual([c, b]);
      await app.publisher.settled();
      expect(await queued()).toEqual([a, c, b]);
      expect((await request("/api/queue")).body.version).toBe(before);
    });
  });

  test("shows selects as the Library does, the rest of the pool oldest first", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    const c = await addSelect("square");
    const d = await addSelect("noExif");
    // Added at one moment: the pool then keeps the order they were added in.
    db.query("UPDATE selects SET added_at = '2026-11-01T00:00:00.000Z' WHERE id != ?").run(d);
    for (const id of [a, d]) {
      const edits = { camera: `Camera of ${id}`, lens: null };
      await send("PUT", `/api/selects/${id}/capture`, { edits, locationHidden: true });
    }
    await send("PUT", "/api/queue", { selectIds: [d] });

    const { body } = await request("/api/queue");

    const library = (await request("/api/selects")).body;
    const shown = (id: string) => library.find((select: Body) => select.id === id);
    expect(shown(d)).toMatchObject({ camera: `Camera of ${d}`, lens: null });
    expect(body).toEqual({
      queue: [shown(d)],
      pool: [shown(a), shown(b), shown(c)],
      version: expect.any(String),
    });
  });

  test("leaves out selects that are posted, or in a post that is not settled", async () => {
    const free = await addSelect("portrait");
    const unconfirmed = await addSelect("landscape");
    const published = await addSelect("square");
    const marked = await addSelect("noExif");
    await send("PUT", "/api/queue", { selectIds: [unconfirmed, free, published, marked] });
    for (const [id, state] of [
      [unconfirmed, "unconfirmed"],
      [published, "published"],
    ] as const) {
      db.query(
        "INSERT INTO posts (id, state, caption, alt_text, capture, created_at) VALUES (?, ?, '', '', '[]', 0)",
      ).run(`post-${state}`, state);
      db.query("INSERT INTO post_selects (post_id, position, select_id) VALUES (?, 0, ?)").run(
        `post-${state}`,
        id,
      );
    }
    db.query("UPDATE selects SET already_posted = 1 WHERE id = ?").run(marked);

    const { body } = await request("/api/queue");

    expect(body.queue.map((select: Body) => select.id)).toEqual([free]);
    expect(body.pool).toEqual([]);
  });

  test("is read in as many statements however many selects it and the pool hold", async () => {
    const query = spyOn(db, "query");
    const statements = async () => {
      query.mockClear();
      await request("/api/queue");
      return query.mock.calls.length;
    };
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    await send("PUT", "/api/queue", { selectIds: [a] });
    const small = await statements();
    const c = await addSelect("square");
    await addSelect("noExif");
    await send("PUT", "/api/queue", { selectIds: [a, b, c] });

    expect(await statements()).toBe(small);
  });

  test("a deleted select leaves it", async () => {
    const a = await addSelect("portrait");
    const b = await addSelect("landscape");
    await send("PUT", "/api/queue", { selectIds: [a, b] });
    await send("DELETE", `/api/selects/${a}`);
    expect((await request("/api/queue")).body.queue.map((select: Body) => select.id)).toEqual([b]);
  });
});
