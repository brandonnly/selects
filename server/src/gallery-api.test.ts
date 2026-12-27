import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createApp } from "./app";
import { createFakeClock, type FakeClock } from "./clock";
import { BucketSettings, loadConfig } from "./config";
import { openDatabase } from "./db";
import { createFakeBucket, FAKE_BUCKET_KEYS, type FakeBucket } from "./fake-bucket";
import { createFakeInstagram, type FakeInstagram } from "./fake-instagram";
import { type FixtureName, generateFixtures } from "./fixtures";
import { createInstagramApi } from "./instagram";
import { migrations } from "./migrations";

const TOKEN = "IGfake-gallery-api-token-0001";

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-gallery-api-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
let instagram: FakeInstagram;
let bucket: FakeBucket;
let app: ReturnType<typeof createApp>;
let bodies: string[];
let clock: FakeClock;

/** The app in fake mode, with the fake bucket given a public base URL or not. */
const appWith = ({ publicUrl }: { publicUrl: boolean }) =>
  createApp({
    config: loadConfig({ DATA_DIR: dataDir }),
    db,
    webDir: join(dataDir, "no-ui"),
    instagram: createInstagramApi({ baseUrl: instagram.url }),
    fakeBucket: new BucketSettings(
      bucket.endpoint,
      bucket.name,
      "auto",
      publicUrl ? bucket.publicBaseUrl : undefined,
      FAKE_BUCKET_KEYS,
    ),
    clock,
  });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-gallery-api-"));
  db = openDatabase(dataDir, migrations);
  instagram = createFakeInstagram();
  bucket = createFakeBucket();
  bodies = [];
  clock = createFakeClock();
  app = appWith({ publicUrl: true });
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

async function added(name: FixtureName): Promise<string> {
  const upload = await request(`/api/uploads?name=${basename(fixtures[name])}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: readFileSync(fixtures[name]),
  });
  return upload.body.select.id;
}

/** Adds a select and posts it, as Post now does, then waits for its gallery output. */
async function posted(
  name: FixtureName,
  before: (selectId: string) => Promise<unknown> = async () => {},
): Promise<{ selectId: string; postId: string }> {
  const selectId = await added(name);
  await before(selectId);
  const preview = (await request(`/api/selects/${selectId}/publish`)).body;
  const { caption, altText, hashtagSet, dryRun, instagram: mode, account, frame } = preview;
  const post = await send("POST", `/api/selects/${selectId}/publish`, {
    caption,
    altText,
    hashtagSet,
    dryRun,
    instagram: mode,
    account,
    frame,
  });
  await app.publisher.settled();
  await app.gallery.settled();
  return { selectId, postId: post.body.post.id };
}

async function connect() {
  instagram.addAccount(TOKEN, { userId: "1784140003", username: "selects_gallery_api" });
  await send("PUT", "/api/instagram/token", { token: TOKEN });
}

describe("the gallery in Settings", () => {
  test("is off by default, and available with a public base URL", async () => {
    const { status, body } = await request("/api/gallery");

    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.availability).toEqual({ available: true, manifestUrl: `${bucket.publicBaseUrl}/posts.json` });
  });

  test("is unavailable without a public base URL, says why, and refuses to be turned on", async () => {
    app = appWith({ publicUrl: false });

    const { body } = await request("/api/gallery");
    expect(body.availability.available).toBe(false);
    expect(body.availability.reason).toContain("public base URL");

    const turnOn = await send("PUT", "/api/gallery", { enabled: true });
    expect(turnOn.status).toBe(409);
    expect(turnOn.body.problems[0]).toContain("public base URL");
    expect((await request("/api/gallery")).body.enabled).toBe(false);
  });

  test("turned on lists each post with its gallery state", async () => {
    await connect();
    expect((await send("PUT", "/api/gallery", { enabled: true })).body.enabled).toBe(true);

    const { postId } = await posted("portrait");

    const { body } = await request("/api/gallery");
    expect(body.posts).toEqual([{ postId, state: "listed", error: null, mode: "fake" }]);
    expect(bodies.join("\n")).not.toContain("X-Amz");
    expect(bodies.join("\n")).not.toContain(TOKEN);
  });
});

describe("Remove from gallery", () => {
  test("takes the post out of the gallery and leaves it posted", async () => {
    await connect();
    await send("PUT", "/api/gallery", { enabled: true });
    const { selectId, postId } = await posted("portrait");

    const removed = await send("DELETE", `/api/gallery/posts/${postId}`);
    await app.gallery.settled();

    expect(removed.status).toBe(202);
    expect((await request("/api/gallery")).body.posts[0].state).toBe("removed");
    expect((await request(`/api/posts/${postId}`)).body.state).toBe("published");
    expect((await request("/api/pool")).body).not.toContain(selectId);
    expect([...bucket.objects.keys()]).toEqual(["posts.json"]);
  });

  test("answers with the post's real state when it was already removed", async () => {
    await connect();
    await send("PUT", "/api/gallery", { enabled: true });
    const { postId } = await posted("portrait");
    await send("DELETE", `/api/gallery/posts/${postId}`);
    await app.gallery.settled();

    const again = await send("DELETE", `/api/gallery/posts/${postId}`);

    expect(again.status).toBe(200);
    expect(again.body).toEqual({ state: "removed" });
  });

  test("answers 404 for a post not in the gallery", async () => {
    expect((await send("DELETE", "/api/gallery/posts/no-such-post")).status).toBe(404);
  });
});

describe("a change to what may be shown", () => {
  const HERE = { latitude: 10.5, longitude: -40.25 };
  const ELSEWHERE = { latitude: -12.5, longitude: -25.75 };
  const FAR = { latitude: 50, longitude: 50 };
  const save = (id: string, edits: object, locationHidden = false) =>
    send("PUT", `/api/selects/${id}/capture`, { edits, locationHidden });
  const listed = () => {
    const object = bucket.objects.get("posts.json");
    return object === undefined ? undefined : JSON.parse(new TextDecoder().decode(object.bytes)).posts;
  };
  const frames = () => [...bucket.objects.keys()].filter((key) => key.startsWith("frames/"));

  async function shown(edits?: object) {
    await connect();
    await send("PUT", "/api/gallery", { enabled: true });
    const { selectId } = await posted("portrait", async (id) => {
      if (edits !== undefined) await save(id, edits);
    });
    expect(listed()[0].location).not.toBeNull();
    expect(frames()).toHaveLength(1);
    bucket.requests.length = 0;
    return selectId;
  }

  const withholds: Record<string, (id: string) => Promise<{ status: number }>> = {
    "the location is hidden": (id) => save(id, {}, true),
    "the coordinates are moved": (id) => save(id, { coordinates: ELSEWHERE }),
    "the coordinates are cleared": (id) => save(id, { coordinates: null }),
    "a zone is added at typed coordinates": () => send("POST", "/api/zones", { ...HERE, radiusMetres: 500 }),
    "a zone is added around the select": (id) =>
      send("POST", "/api/zones", { selectId: id, radiusMetres: 500 }),
    "the select is deleted": (id) => send("DELETE", `/api/selects/${id}`),
  };
  for (const [change, make] of Object.entries(withholds)) {
    test(`leaves the manifest and the bucket without waiting for the timer once ${change}`, async () => {
      const id = await shown();

      expect((await make(id)).status).toBeLessThan(300);
      await app.gallery.settled();

      expect(listed()[0]).toMatchObject({ location: null, images: { framed: null } });
      expect(frames()).toEqual([]);
      expect(bucket.requests.map((r) => r.method)).toEqual(["PUT", "DELETE"]);
    });
  }

  for (const [change, make] of Object.entries(withholds)) {
    test(`takes hand-written text that gives the place with it once ${change}`, async () => {
      await connect();
      await send("PUT", "/api/gallery", { enabled: true });
      const { selectId } = await posted("portrait", (id) =>
        send("PUT", `/api/selects/${id}/caption`, {
          caption: "The pier at 10.5000, -40.2500",
          altText: "A pier, 10 and a half north",
          locationPublished: true,
        }),
      );
      expect(listed()[0]).toMatchObject({ caption: expect.stringContaining("10.5000"), location: HERE });

      await make(selectId);
      await app.gallery.settled();

      expect(listed()[0]).toMatchObject({
        caption: "",
        altText: "",
        location: null,
        images: { framed: null },
      });
      expect(JSON.stringify(listed())).not.toMatch(/10[.°]|40[.°]|half north/);
      expect(frames()).toEqual([]);
    });
  }

  test("waits for the timer when it shows a location again", async () => {
    const id = await shown();
    await save(id, {}, true);
    const zone = (await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 })).body;
    await app.gallery.settled();
    bucket.requests.length = 0;

    await save(id, {}, false);
    await send("DELETE", `/api/zones/${zone.id}`);
    await app.gallery.settled();
    expect(bucket.requests).toEqual([]);
    expect(listed()[0].location).toBeNull();

    await app.gallery.runDue();
    expect(listed()[0].location).toEqual(HERE);
  });

  test("waits for the timer when coordinates are moved back to those posted", async () => {
    const id = await shown({ coordinates: ELSEWHERE });
    await save(id, { coordinates: FAR });
    await app.gallery.settled();
    expect(listed()[0].location).toBeNull();
    bucket.requests.length = 0;

    await save(id, { coordinates: ELSEWHERE });
    await app.gallery.settled();

    expect(bucket.requests).toEqual([]);
  });

  test("starts no run when nothing shown is withheld, so another location shown again still waits", async () => {
    const id = await shown();
    await save(id, {}, true);
    await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 });
    await app.gallery.settled();
    await send("DELETE", `/api/zones/${(await request("/api/zones")).body[0].id}`);
    await save(id, { camera: "Edited Camera" }, true);
    await save(id, {}, false);
    bucket.requests.length = 0;

    await save(id, { camera: "Edited Camera" });
    await send("POST", "/api/zones", { ...FAR, radiusMetres: 500 });
    await send("DELETE", `/api/selects/${await added("square")}`);
    await app.gallery.settled();

    expect(bucket.requests).toEqual([]);
    expect(listed()[0].location).toBeNull();
  });

  test("withholds a post sent with a location edited out of a zone added where its photo was taken", async () => {
    await shown({ coordinates: ELSEWHERE });

    await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 });
    await app.gallery.settled();

    expect(listed()[0].location).toBeNull();
  });

  test("is answered before the run it starts reads the gallery", async () => {
    const id = await shown();
    const query = spyOn(db, "query");
    const runs = () => query.mock.calls.filter(([sql]) => sql.includes("COUNT(*) AS n FROM gallery_posts"));

    await save(id, {}, true);
    expect(runs()).toHaveLength(0);

    await app.gallery.settled();
    expect(runs()).toHaveLength(1);
  });

  test("is saved and answered while the bucket never answers", async () => {
    const id = await shown();
    bucket.hang(true);

    expect((await save(id, {}, true)).body.locationHidden).toBe(true);
    expect((await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 })).status).toBe(201);
    expect((await send("DELETE", `/api/selects/${id}`)).status).toBe(204);

    expect(listed()[0].location).not.toBeNull();
    await bucket.stop();
    await app.gallery.settled();
  });

  test("is saved even when what the gallery was sent cannot be read", async () => {
    const id = await shown();
    db.query("UPDATE posts SET capture = '{'").run();

    expect((await save(id, {}, true)).body.locationHidden).toBe(true);
    await app.gallery.settled();
  });

  test("is saved while the bucket refuses, and leaves the manifest on the timer's next run", async () => {
    const id = await shown();
    bucket.failNext(1);

    expect((await save(id, {}, true)).status).toBe(200);
    await app.gallery.settled();
    expect(listed()[0].location).not.toBeNull();
    expect(frames()).toHaveLength(1);

    clock.advance(30 * 1000);
    await app.gallery.runDue();
    expect(listed()[0].location).toBeNull();
    expect(frames()).toEqual([]);
  });

  test("still leaves the manifest with gallery output switched off", async () => {
    const id = await shown();
    await send("PUT", "/api/gallery", { enabled: false });

    await save(id, {}, true);
    await app.gallery.settled();

    expect(listed()[0].location).toBeNull();
  });

  test("asks nothing of a bucket whose gallery was never used, or of a missing one", async () => {
    for (const [name, publicUrl] of [
      ["portrait", true],
      ["square", false],
    ] as const) {
      app = appWith({ publicUrl });
      const selectId = await added(name);
      await save(selectId, {}, true);
      await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 });
      await send("DELETE", `/api/selects/${selectId}`);
      await app.gallery.settled();
    }
    app = createApp({ config: loadConfig({ DATA_DIR: dataDir }), db, webDir: join(dataDir, "no-ui") });
    expect((await send("POST", "/api/zones", { ...HERE, radiusMetres: 500 })).status).toBe(201);
    await app.gallery.settled();

    expect(bucket.requests).toEqual([]);
  });
});
