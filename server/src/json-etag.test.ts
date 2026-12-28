import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { revalidate } from "./json-etag";
import { migrations } from "./migrations";

const ask = (headers: Record<string, string> = {}, method = "GET") =>
  new Request("http://selects.test/api/things", { method, headers });

describe("what is left alone", () => {
  const json = { "content-type": "application/json" };
  test.each<[string, string, Response]>([
    ["a change's answer", "PUT", Response.json({})],
    ["an error", "GET", Response.json({}, { status: 404 })],
    [
      "an answer never to be kept",
      "GET",
      new Response("{}", { headers: { ...json, "cache-control": "no-store" } }),
    ],
    ["an answer with its own tag", "GET", new Response("{}", { headers: { ...json, etag: '"1"' } })],
    ["an image", "GET", new Response("x", { headers: { "content-type": "image/jpeg" } })],
    ["a page", "GET", new Response("x", { headers: { "content-type": "text/html" } })],
    ["no body", "GET", new Response(null, { status: 204 })],
  ])("%s", async (_, method, original) => {
    const response = await revalidate(ask({ "if-none-match": "*" }, method), original);

    expect(response).toBe(original);
    expect(response.bodyUsed).toBe(false);
  });
});

describe("in the app", () => {
  const PLACE = "10.123456";
  let dataDir: string;
  let db: Database;
  let ids: string[];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "selects-json-etag-"));
    db = openDatabase(dataDir, migrations);
    const insert = db.prepare(
      "INSERT INTO selects (id, file_name, source, format, bytes, width, height, latitude, longitude, already_posted, added_at) VALUES (?, ?, 'upload', 'jpeg', 1, 1, 1, ?, -40, 0, '2026-01-01T00:00:00.000Z')",
    );
    ids = Array.from({ length: 20 }, () => Bun.randomUUIDv7());
    for (const [i, id] of ids.entries()) insert.run(id, `photo-${i}.jpg`, Number(PLACE));
  });
  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const appWith = (env: Record<string, string> = {}) =>
    createApp({ config: loadConfig({ DATA_DIR: dataDir, ...env }), db, webDir: join(dataDir, "no-ui") });
  type App = ReturnType<typeof appWith>;
  const get = (app: App, path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.fetch(new Request(`http://selects.test${path}`, { method, headers }));
  const send = (app: App, method: string, path: string, body: unknown) =>
    app.fetch(
      new Request(`http://selects.test${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const tagOf = (response: Response) => response.headers.get("etag") ?? "";

  test.each(["/api/queue", "/api/selects", "/api/schedule", "/api/posts", "/api/zones"])(
    "%p is sent once while it stays the same",
    async (path) => {
      const app = appWith();
      const first = await get(app, path);
      const etag = tagOf(first);
      expect(first.status).toBe(200);
      expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
      expect(first.headers.get("cache-control")).toBe("private, no-cache");

      for (const sent of [etag, etag.slice(2), `"other", ${etag.slice(0, -1)}-gzip"`]) {
        for (const method of ["GET", "HEAD"]) {
          const again = await get(app, path, { "if-none-match": sent, "accept-encoding": "gzip" }, method);

          expect(again.status).toBe(304);
          expect(again.body).toBeNull();
          expect(Object.fromEntries(again.headers)).toEqual({
            "cache-control": "private, no-cache",
            etag,
            vary: "Accept-Encoding",
          });
        }
      }
      expect((await get(app, path, { "if-none-match": 'W/"other"' })).status).toBe(200);
    },
  );

  test("the gzipped and the plain answer share a tag and a body", async () => {
    const app = appWith();
    const plain = await get(app, "/api/queue");
    const gzipped = await get(app, "/api/queue", { "accept-encoding": "gzip" });

    expect(gzipped.headers.get("content-encoding")).toBe("gzip");
    expect(gzipped.headers.get("vary")).toBe("Accept-Encoding");
    expect(tagOf(gzipped)).toBe(tagOf(plain));
    expect(new TextDecoder().decode(Bun.gunzipSync(await gzipped.arrayBuffer()))).toBe(await plain.text());
  });

  test("a change is sent in full on the next poll", async () => {
    const app = appWith();
    const [id = "", other = ""] = ids;
    const changes: [string, () => unknown][] = [
      ["/api/queue", () => send(app, "PUT", "/api/queue", { selectIds: [id, other] })],
      ["/api/queue", () => send(app, "PUT", "/api/queue", { selectIds: [other, id] })],
      [
        "/api/selects",
        () => send(app, "PUT", `/api/selects/${id}/capture`, { edits: { iso: 800 }, locationHidden: false }),
      ],
      [
        `/api/selects/${id}/capture`,
        () => send(app, "PUT", `/api/selects/${id}/capture`, { edits: { iso: 800 }, locationHidden: true }),
      ],
      [
        "/api/selects",
        () => app.fetch(new Request(`http://selects.test/api/selects/${id}`, { method: "DELETE" })),
      ],
      ["/api/schedule", () => send(app, "PUT", "/api/schedule/paused", { paused: true })],
      [
        "/api/posts",
        () =>
          db.run(
            "INSERT INTO posts (id, state, mode, caption, alt_text, capture, attempts, created_at) VALUES ('p', 'published', 'fake', '', '', '{}', 1, 1)",
          ),
      ],
    ];
    for (const [path, change] of changes) {
      const before = await get(app, path);
      await change();
      const after = await get(app, path, { "if-none-match": tagOf(before) });

      expect(after.status).toBe(200);
      expect(tagOf(after)).not.toBe(tagOf(before));
      expect(await after.text()).not.toBe(await before.text());
    }
  });

  test("without a session a known tag gets the same refusal as none", async () => {
    const app = appWith({ SELECTS_PASSWORD: "correct horse" });
    const login = await app.fetch(
      new Request("http://selects.test/login", {
        method: "POST",
        body: new URLSearchParams({ password: "correct horse" }),
      }),
    );
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const opened = await get(app, "/api/selects", { cookie });
    expect(await opened.text()).toContain(PLACE);
    expect((await get(app, "/api/selects", { cookie, "if-none-match": tagOf(opened) })).status).toBe(304);

    for (const sent of [tagOf(opened), "*", 'W/"other"']) {
      for (const session of ["", "selects_session=forged"]) {
        const refused = await get(app, "/api/selects", { cookie: session, "if-none-match": sent });

        expect(refused.status).toBe(401);
        expect(refused.headers.get("etag")).toBeNull();
        expect(await refused.json()).toEqual({ error: "Unauthorized" });
      }
    }
  });
});
