import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app";
import { acceptsGzip, createCompress } from "./compress";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { migrations } from "./migrations";

const GZIP = { "accept-encoding": "gzip, deflate" };
const IMMUTABLE = { "cache-control": "public, max-age=31536000, immutable" };
const long = (text: string) => text.repeat(Math.ceil(5000 / text.length));

const request = (path = "/api/things", headers: Record<string, string> = GZIP) =>
  new Request(`http://selects.test${path}`, { headers });
const json = (body = long("a select "), init: ResponseInit = {}) =>
  new Response(body, { ...init, headers: { "content-type": "application/json", ...init.headers } });
const gunzip = async (response: Response) =>
  new TextDecoder().decode(Bun.gunzipSync(await response.arrayBuffer()));

describe("Accept-Encoding", () => {
  test.each(["gzip", "GZIP", "deflate, gzip;q=0.5", "br;q=1.0, gzip ; q=0.8", "*", "*;q=0, gzip"])(
    "%p accepts gzip",
    (header) => {
      expect(acceptsGzip(header)).toBe(true);
    },
  );

  test.each([
    null,
    "",
    "identity",
    "br, deflate",
    "gzip;q=0",
    "gzip; q=0.000",
    "gzip;q=0, *",
    "*;q=0",
    "gzip;q=nonsense",
    "notgzip",
  ])("%p does not", (header) => {
    expect(acceptsGzip(header)).toBe(false);
  });
});

describe("compressing a response", () => {
  test.each([
    "application/json;charset=utf-8",
    "text/javascript;charset=utf-8",
    "text/css",
    "text/html; charset=utf-8",
    "image/svg+xml",
    "application/manifest+json",
    "font/ttf",
  ])("gzips %p and keeps its type", async (type) => {
    const response = await createCompress()(
      request(),
      json(undefined, { headers: { "content-type": type } }),
    );

    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-type")).toBe(type);
    expect(await gunzip(response)).toBe(long("a select "));
  });

  test("keeps the status and every other header, and drops the old length", async () => {
    const headers = new Headers({ "content-type": "application/json", "content-length": "5000", "x-a": "1" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");

    const response = await createCompress()(
      request(),
      new Response(long("a select "), { status: 409, headers }),
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("x-a")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  test("leaves the body alone for a request that refuses gzip, and still says that it varies", async () => {
    const response = await createCompress()(request("/", { "accept-encoding": "gzip;q=0" }), json());

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.text()).toBe(long("a select "));
  });

  test.each([
    ["Origin", "Origin, Accept-Encoding"],
    ["Origin, accept-encoding", "Origin, accept-encoding"],
    ["*", "*"],
  ])("adds to a Vary of %p", async (vary, expected) => {
    const response = await createCompress()(request(), json(undefined, { headers: { vary } }));

    expect(response.headers.get("vary")).toBe(expected);
  });

  test("leaves a small body as it was", async () => {
    const response = await createCompress()(request(), json("{}"));

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("vary")).toBeNull();
    expect(await response.text()).toBe("{}");
  });

  test("hands back untouched, unread, what it must not compress", async () => {
    const bodies = [
      json(undefined, { headers: { "content-type": "image/jpeg" } }),
      json(undefined, { headers: { "content-type": "image/tiff" } }),
      json(undefined, { headers: { "content-encoding": "br" } }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 304, headers: { "content-type": "application/json" } }),
    ];

    for (const original of bodies) {
      const response = await createCompress()(request(), original);

      expect(response).toBe(original);
      expect(response.bodyUsed).toBe(false);
    }
  });
});

describe("while photos fill the worker pool", () => {
  function holdPool() {
    const dir = mkdtempSync(join(tmpdir(), "selects-pool-"));
    const pipe = join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    const workers = Number(process.env.UV_THREADPOOL_SIZE ?? 0) + availableParallelism() + 2;
    const reads = Array.from({ length: workers }, () => readFile(pipe));
    return async () => {
      const writer = openSync(pipe, "r+");
      // Reads that had no worker yet find an ordinary empty file.
      writeFileSync(join(dir, "empty"), "");
      renameSync(join(dir, "empty"), pipe);
      closeSync(writer);
      await Promise.all(reads);
      rmSync(dir, { recursive: true, force: true });
    };
  }

  test("a list is answered at once, and only a very large one waits for a worker", async () => {
    const compress = createCompress();
    const list = "a select ".repeat(25_000);
    const hugeList = "a select ".repeat(50_000);
    const answered: string[] = [];
    const ask = async (name: string, body: string) => {
      const response = await compress(request(), json(body));
      answered.push(name);
      return gunzip(response);
    };
    const release = holdPool();
    let huge: Promise<string>;
    let small: Promise<string>;
    try {
      huge = ask("huge", hugeList);
      small = ask("list", list);
      await Promise.race([small, Bun.sleep(2000)]);

      expect(answered).toEqual(["list"]);
    } finally {
      await release();
    }
    expect(await small).toBe(list);
    expect(await huge).toBe(hugeList);
  });
});

describe("keeping built files", () => {
  /** What a second response for `path` is answered with, after a first of "one". */
  const second = async (path: string, headers: Record<string, string> = IMMUTABLE) => {
    const compress = createCompress();
    const init = { headers: { "content-type": "text/javascript", ...headers } };
    await compress(request(path), json(long("one "), init));
    return (await gunzip(await compress(request(path), json(long("two "), init)))).slice(0, 3);
  };

  test("compresses a hashed file once", async () => {
    expect(await second("/assets/index-abc_1-23.js")).toBe("one");
    expect(await second("/assets/index-abc123.js?v=1")).toBe("one");
  });

  test("keeps nothing else", async () => {
    expect(await second("/api/queue")).toBe("two");
    expect(await second("/assets/index-abc123.js", { "cache-control": "no-cache" })).toBe("two");
    // Each spelling of a name would be kept apart, without end.
    expect(await second("/assets/%69ndex-abc123.js")).toBe("two");
  });
});

describe("in the app", () => {
  let dataDir: string;
  let webDir: string;
  let db: Database;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "selects-compress-"));
    db = openDatabase(dataDir, migrations);
    webDir = join(dataDir, "web");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(join(webDir, "index.html"), long("<p>old build</p>"));
    writeFileSync(join(webDir, "assets", "index-abc123.js"), long("console.log('ui');"));
  });
  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const appWith = (env: Record<string, string> = {}) =>
    createApp({ config: loadConfig({ DATA_DIR: dataDir, ...env }), db, webDir });

  test("a new build's page shows at once", async () => {
    const app = appWith();
    // The last is a client route too, although it sits under /assets/.
    for (const path of ["/", "/queue", "/assets/queue"]) {
      writeFileSync(join(webDir, "index.html"), long("<p>old build</p>"));
      expect(await gunzip(await app.fetch(request(path)))).toContain("old build");
      writeFileSync(join(webDir, "index.html"), long("<p>new build</p>"));
      expect(await gunzip(await app.fetch(request(path)))).toContain("new build");
    }
  });

  test("a kept file that is gone from the build is a 404", async () => {
    const app = appWith();
    expect((await app.fetch(request("/assets/index-abc123.js"))).status).toBe(200);
    rmSync(join(webDir, "assets", "index-abc123.js"));

    expect((await app.fetch(request("/assets/index-abc123.js"))).status).toBe(404);
  });

  test("a refusal is the same as ever, also for a file kept in memory", async () => {
    const app = appWith({ SELECTS_PASSWORD: "correct horse" });
    const login = await app.fetch(
      new Request("http://selects.test/login", {
        method: "POST",
        headers: GZIP,
        body: new URLSearchParams({ password: "correct horse" }),
      }),
    );
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const opened = await app.fetch(request("/assets/index-abc123.js", { ...GZIP, cookie }));
    expect(opened.headers.get("content-encoding")).toBe("gzip");

    const refused = await app.fetch(request("/assets/index-abc123.js"));

    expect(refused.status).toBe(401);
    expect([...refused.headers]).toEqual([
      ["cache-control", "no-store"],
      ["content-type", "text/html; charset=utf-8"],
    ]);
    expect(await refused.text()).toContain('name="password"');
  });

  test("HEAD answers with the headers of GET", async () => {
    const insert = db.prepare(
      "INSERT INTO selects (id, file_name, source, format, bytes, width, height, already_posted, added_at) VALUES (?, ?, 'upload', 'jpeg', 1, 1, 1, 0, '2026-01-01T00:00:00.000Z')",
    );
    for (let i = 0; i < 20; i++) insert.run(Bun.randomUUIDv7(), `photo-${i}.jpg`);
    const server = Bun.serve({ port: 0, fetch: appWith().fetch });
    try {
      for (const path of ["/", "/assets/index-abc123.js", "/api/selects", "/api/health"]) {
        for (const encoding of ["gzip", "identity"]) {
          const ask = async (method: string) => {
            const response = await fetch(new URL(path, server.url), {
              method,
              headers: { "accept-encoding": encoding },
              decompress: false,
            });
            await response.arrayBuffer();
            response.headers.delete("date");
            return Object.fromEntries(response.headers);
          };
          const got = await ask("GET");

          expect(got["content-encoding"]).toBe(
            encoding === "gzip" && path !== "/api/health" ? "gzip" : undefined,
          );
          expect(await ask("HEAD")).toEqual(got);
        }
      }
    } finally {
      await server.stop(true);
    }
  });
});
