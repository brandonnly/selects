import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { type FixtureName, fixtures as fixtureSpecs, generateFixtures, makePhoto } from "./fixtures";
import { createLibrary } from "./library";
import { migrations } from "./migrations";

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-library-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-library-"));
  db = openDatabase(dataDir, migrations);
  app = createApp({
    config: loadConfig({ DATA_DIR: dataDir }),
    db,
    webDir: join(dataDir, "no-ui"),
    inboxSettleMs: 0,
  });
});
afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const request = (path: string, init?: RequestInit) =>
  app.fetch(new Request(`http://selects.test${path}`, init));

const upload = (name: FixtureName, options: { alreadyPosted?: boolean; as?: string } = {}) => {
  const query = new URLSearchParams({ name: options.as ?? basename(fixtures[name]) });
  if (options.alreadyPosted) query.set("alreadyPosted", "true");
  return request(`/api/uploads?${query}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: readFileSync(fixtures[name]),
  });
};

// biome-ignore lint/suspicious/noExplicitAny: each test's assertions check the body's shape.
type Body = any;
const json = (response: Response): Promise<Body> => response.json();

const library = async () => (await (await request("/api/selects")).json()) as Record<string, unknown>[];

describe("uploading a photo", () => {
  test("adds it to the Library with its EXIF", async () => {
    const response = await upload("portrait");

    expect(response.status).toBe(201);
    const body = await json(response);
    expect(body.status).toBe("added");
    expect(await library()).toEqual([
      {
        id: body.select.id,
        fileName: "portrait.jpg",
        source: "upload",
        format: "jpeg",
        bytes: readFileSync(fixtures.portrait).length,
        width: 800,
        height: 1000,
        camera: "Fixture Optics FX-1",
        lens: "Fixture 35mm F1.4",
        focalLength: 35,
        exposureTime: 0.004,
        fNumber: 2.8,
        iso: 400,
        latitude: expect.closeTo(10.5, 6),
        longitude: expect.closeTo(-40.25, 6),
        capturedAt: "2024-05-01T10:20:30",
        alreadyPosted: false,
        post: null,
        inPool: true,
        addedAt: expect.any(String),
      },
    ]);
  });

  test("keeps the original byte for byte", async () => {
    const { select } = await json(await upload("portrait"));

    const original = await request(`/api/selects/${select.id}/original`);

    expect(original.status).toBe(200);
    expect(original.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await original.arrayBuffer()).equals(readFileSync(fixtures.portrait))).toBe(true);
  });

  test("makes a thumbnail", async () => {
    const { select } = await json(await upload("portrait"));

    const thumbnail = await request(`/api/selects/${select.id}/thumbnail`);

    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get("content-type")).toBe("image/jpeg");
    const { width, height } = await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata();
    expect({ width, height }).toEqual({ width: 512, height: 640 });
  });
});

describe("reading capture data", () => {
  const added = async (name: FixtureName) => (await json(await upload(name))).select;

  test("reads a TIFF, with coordinates south and east", async () => {
    expect(await added("landscape")).toMatchObject({
      format: "tiff",
      width: 1200,
      height: 800,
      camera: "Fixture FX-2",
      lens: "Fixture 24-70mm F2.8",
      focalLength: 24,
      exposureTime: 0.001,
      fNumber: 8,
      iso: 100,
      latitude: expect.closeTo(-35.125, 6),
      longitude: expect.closeTo(165.75, 6),
      capturedAt: "2023-11-18T07:45:12",
    });
  });

  test("reads a PNG and leaves off the coordinates it lacks", async () => {
    expect(await added("square")).toMatchObject({
      format: "png",
      width: 900,
      height: 900,
      camera: "Fixture Optics FX-1",
      iso: 3200,
      latitude: null,
      longitude: null,
      capturedAt: "2022-08-09T18:02:44",
    });
  });

  test("measures a photo upright when its orientation tag turns it", async () => {
    const select = await added("rotated");
    expect(select).toMatchObject({ width: 800, height: 1000, exposureTime: 0.5 });

    const thumbnail = await request(`/api/selects/${select.id}/thumbnail`);
    const { width, height } = await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata();
    expect({ width, height }).toEqual({ width: 512, height: 640 });
  });

  test("adds a photo with no metadata, every field left empty", async () => {
    expect(await added("noExif")).toMatchObject({
      camera: null,
      lens: null,
      focalLength: null,
      exposureTime: null,
      fNumber: null,
      iso: null,
      latitude: null,
      longitude: null,
      capturedAt: null,
    });
  });
});

describe("unsupported files", () => {
  test("are refused with a reason, and nothing is kept", async () => {
    for (const name of ["webp", "text"] as const) {
      const response = await upload(name);

      expect(response.status).toBe(415);
      expect(await json(response)).toEqual({ status: "unsupported", message: "Not a JPEG, PNG or TIFF." });
    }
    expect(await library()).toEqual([]);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
  });
});

describe("duplicates", () => {
  const remove = (id: string) => request(`/api/selects/${id}`, { method: "DELETE" });
  const rejections = async () =>
    (await (await request("/api/rejections")).json()) as Record<string, unknown>[];

  test("refuses a byte-identical file, whatever its name", async () => {
    await upload("portrait");

    const response = await upload("portrait", { as: "renamed.jpg" });

    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ status: "duplicate", message: "Already added as portrait.jpg." });
    expect(await library()).toHaveLength(1);
  });

  test("decodes no pixels of a duplicate, and hashes a new photo once", async () => {
    let decodes = 0;
    const count = () => void decodes++;
    const hash = spyOn(Bun.CryptoHasher.prototype, "digest");
    const cost = async (name: FixtureName, options = {}) => {
      decodes = 0;
      hash.mockClear();
      const { status } = await upload(name, options);
      return { status, decoded: decodes > 0, hashes: hash.mock.calls.length };
    };
    sharp.queue.on("change", count);
    try {
      for (const name of ["portrait", "square", "landscape"] as const) {
        expect(await cost(name)).toEqual({ status: 201, decoded: true, hashes: 1 });
        expect(await cost(name)).toEqual({ status: 409, decoded: false, hashes: 1 });
        expect(await cost(name, { alreadyPosted: true })).toEqual({ status: 409, decoded: false, hashes: 1 });
      }
    } finally {
      sharp.queue.off("change", count);
      hash.mockRestore();
    }
  });

  test("holds a likely re-export for review instead of adding it", async () => {
    await upload("portrait");

    const response = await upload("portraitReexport");

    expect(response.status).toBe(202);
    const body = await json(response);
    expect(body).toEqual({
      status: "reexport",
      rejection: {
        id: expect.any(String),
        source: "upload",
        fileName: "portrait-reexport.jpg",
        reason: "reexport",
        message: "Looks like a re-export of portrait.jpg: the same picture, taken at the same moment.",
        canAccept: true,
        rejectedAt: expect.any(String),
      },
    });
    expect(await library()).toHaveLength(1);
    expect(await rejections()).toEqual([body.rejection]);
  });

  test("adds a held re-export when overridden, byte for byte", async () => {
    await upload("portrait");
    const { rejection } = await json(await upload("portraitReexport"));

    const accepted = await request(`/api/rejections/${rejection.id}/accept`, { method: "POST" });

    expect(accepted.status).toBe(201);
    const { select } = await json(accepted);
    expect(select).toMatchObject({ fileName: "portrait-reexport.jpg", source: "upload", width: 640 });
    const original = await request(`/api/selects/${select.id}/original`);
    expect(Buffer.from(await original.arrayBuffer()).equals(readFileSync(fixtures.portraitReexport))).toBe(
      true,
    );
    expect(await library()).toHaveLength(2);
    expect(await rejections()).toEqual([]);
  });

  test("drops a held re-export when dismissed", async () => {
    await upload("portrait");
    const { rejection } = await json(await upload("portraitReexport"));

    const dismissed = await request(`/api/rejections/${rejection.id}`, { method: "DELETE" });

    expect(dismissed.status).toBe(204);
    expect(await rejections()).toEqual([]);
    expect(readdirSync(join(dataDir, "held"))).toEqual([]);
    expect(await library()).toHaveLength(1);
  });

  test("does not mistake a different picture taken in the same second for a re-export", async () => {
    await upload("portrait");
    const burst = join(fixtureDir, "burst.jpg");
    await Bun.write(burst, await makePhoto({ ...fixtureSpecs.portrait.photo, scene: 7, format: "jpeg" }));

    const response = await request("/api/uploads?name=burst.jpg", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: readFileSync(burst),
    });

    expect(response.status).toBe(201);
  });

  test("still refuses both after the first file is deleted", async () => {
    const { select } = await json(await upload("portrait"));

    const deleted = await remove(select.id);
    expect(deleted.status).toBe(204);
    expect(await library()).toEqual([]);
    expect((await request(`/api/selects/${select.id}/original`)).status).toBe(404);
    expect((await request(`/api/selects/${select.id}/thumbnail`)).status).toBe(404);

    const identical = await upload("portrait");
    expect(identical.status).toBe(409);
    expect((await json(identical)).message).toBe("Already added as portrait.jpg, since deleted.");

    const reexport = await upload("portraitReexport");
    expect(reexport.status).toBe(202);
    expect((await json(reexport)).rejection.message).toBe(
      "Looks like a re-export of portrait.jpg, since deleted: the same picture, taken at the same moment.",
    );
  });

  test("deleting an unknown select is a 404", async () => {
    expect((await remove("nope")).status).toBe(404);
  });
});

describe("asking whether a file is known before sending it", () => {
  const sha256 = (name: FixtureName) =>
    new Bun.CryptoHasher("sha256").update(readFileSync(fixtures[name])).digest("hex");
  const ask = (body: unknown, headers: Record<string, string> = {}) =>
    request("/api/uploads/known", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const contents = () =>
    ["selects", "fingerprints", "rejections"].map((table) => db.query(`SELECT * FROM ${table}`).all());

  test("answers a known file as an upload of it does, and changes the same", async () => {
    const { select } = await json(await upload("portrait"));
    await upload("square");

    for (const alreadyPosted of [false, true]) {
      const answer = await json(await ask({ sha256: sha256("portrait"), alreadyPosted }));
      const afterAsking = contents();
      const { earlier: _, ...uploaded } = await json(await upload("portrait", { alreadyPosted }));
      expect(answer).toEqual({ ...uploaded, selectId: select.id });
      expect(contents()).toEqual(afterAsking);
      expect((await library()).map((one) => [one.fileName, one.alreadyPosted])).toEqual([
        ["square.png", false],
        ["portrait.jpg", alreadyPosted],
      ]);
    }

    await request(`/api/selects/${select.id}`, { method: "DELETE" });
    for (const alreadyPosted of [false, true]) {
      const answer = await json(await ask({ sha256: sha256("portrait"), alreadyPosted }));
      expect(answer).toEqual({
        status: "duplicate",
        message: "Already added as portrait.jpg, since deleted.",
        selectId: null,
      });
      expect(answer).toMatchObject(await json(await upload("portrait", { alreadyPosted })));
    }
  });

  test("keeps nothing of an upload that is stopped partway", async () => {
    const stopped = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(readFileSync(fixtures.portrait).subarray(0, 5000)));
      },
      pull: () => Promise.reject(new Error("aborted")),
    });

    const response = await request("/api/uploads?name=portrait.jpg", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: stopped,
    });

    expect(response.ok).toBe(false);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
    expect(contents()).toEqual([[], [], []]);
    expect((await upload("portrait")).status).toBe(201);
  });

  test("knows no new file, nor a likely re-export, and changes nothing", async () => {
    await upload("portrait");
    const before = contents();

    for (const name of ["square", "portraitReexport"] as const) {
      const response = await ask({ sha256: sha256(name), alreadyPosted: true });
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ status: "unknown" });
    }
    expect(contents()).toEqual(before);
  });

  test("takes only a whole SHA-256 in lowercase hex", async () => {
    await upload("portrait");
    const known = sha256("portrait");
    const before = contents();

    const refused = [
      known.slice(0, 63),
      `${known}0`,
      `${known}\n`,
      known.toUpperCase(),
      `${known.slice(0, 63)}%`,
      "",
      null,
      [known],
    ];
    for (const value of refused) {
      expect((await ask({ sha256: value, alreadyPosted: true })).status).toBe(422);
    }
    expect((await ask({ sha256: known })).status).toBe(422);
    expect(contents()).toEqual(before);
  });

  test("is refused from another origin", async () => {
    await upload("portrait");
    const before = contents();

    const response = await ask(
      { sha256: sha256("portrait"), alreadyPosted: true },
      { "sec-fetch-site": "cross-site" },
    );

    expect(response.status).toBe(403);
    expect(contents()).toEqual(before);
  });

  test("says and changes nothing without the password", async () => {
    await upload("portrait");
    const before = contents();
    app = createApp({
      config: loadConfig({ DATA_DIR: dataDir, SELECTS_PASSWORD: "correct horse" }),
      db,
      webDir: join(dataDir, "no-ui"),
    });

    const answers = await Promise.all(
      (["portrait", "square"] as const).map((name) => ask({ sha256: sha256(name), alreadyPosted: true })),
    );

    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(await json(answer)).toEqual({ error: "Unauthorized" });
    }
    expect(contents()).toEqual(before);
  });
});

describe("requests from other sites", () => {
  test("refuses an upload a page on another site could send without asking", async () => {
    const response = await request("/api/uploads?name=x.jpg", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: readFileSync(fixtures.portrait),
    });

    expect(response.status).toBe(415);
    expect(await library()).toEqual([]);
  });

  test("refuses any change sent from another origin", async () => {
    const { select } = await json(await upload("portrait"));
    const crossSite: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "http://elsewhere.test" },
      { origin: "https://selects.test" },
      { origin: "http://selects.test", "x-forwarded-proto": "https" },
    ];
    for (const headers of crossSite) {
      const scan = await request("/api/inbox/scan", { method: "POST", headers });
      const remove = await request(`/api/selects/${select.id}`, { method: "DELETE", headers });

      expect([scan.status, remove.status]).toEqual([403, 403]);
    }
    expect(await library()).toHaveLength(1);
  });

  test("allows changes from the app's own pages and from tools that send no origin", async () => {
    const own: Record<string, string>[] = [
      { "sec-fetch-site": "same-origin" },
      { origin: "http://selects.test" },
      { origin: "https://photos.test", "x-forwarded-proto": "https", "x-forwarded-host": "photos.test" },
      {},
    ];
    for (const headers of own) {
      expect((await request("/api/inbox/scan", { method: "POST", headers })).status).toBe(200);
    }
  });

  test("still serves pages and reads to a visitor arriving from another site", async () => {
    const response = await request("/api/selects", { headers: { "sec-fetch-site": "cross-site" } });

    expect(response.status).toBe(200);
  });
});

describe("marking uploads as already posted", () => {
  test("marks the select already in the Library when the same file is uploaded as posted", async () => {
    await upload("portrait");

    const response = await upload("portrait", { alreadyPosted: true });

    expect(response.status).toBe(409);
    expect((await json(response)).message).toBe("Already added as portrait.jpg. Marked as already posted.");
    expect(await library()).toMatchObject([{ fileName: "portrait.jpg", alreadyPosted: true, inPool: false }]);
  });

  test("takes the upload type in any letter case and drops control characters from the name", async () => {
    const response = await request(`/api/uploads?name=${encodeURIComponent("por\u0000trait.jpg")}`, {
      method: "POST",
      headers: { "content-type": "Application/Octet-Stream" },
      body: readFileSync(fixtures.portrait),
    });

    expect(response.status).toBe(201);
    expect(await library()).toMatchObject([{ fileName: "portrait.jpg" }]);
  });

  test("leaves out a capture time that names no real moment", async () => {
    const impossible = join(fixtureDir, "impossible.jpg");
    const photo = { ...fixtureSpecs.portrait.photo, scene: 11, format: "jpeg" as const };
    await Bun.write(
      impossible,
      await makePhoto({ ...photo, exif: { ...photo.exif, capturedAt: "2024:13:45 25:61:61" } }),
    );

    const response = await request("/api/uploads?name=impossible.jpg", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: readFileSync(impossible),
    });

    expect((await json(response)).select).toMatchObject({ capturedAt: null, camera: "Fixture Optics FX-1" });
  });

  test("keeps only the last part of an uploaded file's path as its name", async () => {
    await upload("portrait", { as: "../../some\\folder/portrait.jpg" });

    expect(await library()).toMatchObject([{ fileName: "portrait.jpg" }]);
  });

  test("keeps them in the Library but out of the pool", async () => {
    await upload("portrait", { alreadyPosted: true });
    await upload("square");

    expect(
      (await library()).map(({ fileName, alreadyPosted, inPool }) => ({ fileName, alreadyPosted, inPool })),
    ).toEqual([
      { fileName: "square.png", alreadyPosted: false, inPool: true },
      { fileName: "portrait.jpg", alreadyPosted: true, inPool: false },
    ]);
    expect(await json(await request("/api/pool"))).toEqual([(await library())[0]?.id]);
  });

  test("still blocks their duplicates, as for any select", async () => {
    await upload("portrait", { alreadyPosted: true });

    expect((await upload("portrait")).status).toBe(409);
  });

  test("carries the mark through a re-export that is added anyway", async () => {
    await upload("portrait");
    const { rejection } = await json(await upload("portraitReexport", { alreadyPosted: true }));

    const { select } = await json(
      await request(`/api/rejections/${rejection.id}/accept`, { method: "POST" }),
    );

    expect(select).toMatchObject({ alreadyPosted: true, inPool: false });
  });
});

describe("an upload sent again because its answer was lost", () => {
  const rejections = async () => json(await request("/api/rejections"));
  const heldFiles = () => readdirSync(join(dataDir, "held"));

  test("is told which select it added and how long ago, and stores the photo once", async () => {
    const { select } = await json(await upload("portrait", { alreadyPosted: true }));
    db.query("UPDATE selects SET added_at = ?").run(new Date(Date.now() - 90_000).toISOString());

    const again = await upload("portrait", { alreadyPosted: true });

    expect(again.status).toBe(409);
    const { earlier, ...answer } = await json(again);
    expect(answer).toEqual({
      status: "duplicate",
      message: "Already added as portrait.jpg. Marked as already posted.",
    });
    expect(earlier.select).toEqual({ ...select, addedAt: expect.any(String) });
    expect(earlier.addedMsAgo).toBeGreaterThanOrEqual(90_000);
    expect(earlier.addedMsAgo).toBeLessThan(100_000);
    expect(await library()).toHaveLength(1);
    expect(readdirSync(join(dataDir, "originals"))).toHaveLength(1);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
  });

  test("is told of no select added under another name, by the inbox, or deleted since", async () => {
    const { select } = await json(await upload("portrait"));
    expect(await json(await upload("portrait", { as: "copy.jpg" }))).not.toHaveProperty("earlier");

    db.query("UPDATE selects SET source = 'inbox'").run();
    expect(await json(await upload("portrait"))).not.toHaveProperty("earlier");

    db.query("UPDATE selects SET source = 'upload'").run();
    await request(`/api/selects/${select.id}`, { method: "DELETE" });
    expect(await json(await upload("portrait"))).not.toHaveProperty("earlier");
  });

  test("holds a likely re-export once", async () => {
    await upload("portrait");
    const first = await json(await upload("portraitReexport"));

    const again = await upload("portraitReexport");

    expect(again.status).toBe(202);
    expect(await json(again)).toEqual(first);
    expect(await rejections()).toEqual([first.rejection]);
    expect(heldFiles()).toHaveLength(1);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
  });

  test("holds a likely re-export once when two sends of it overlap", async () => {
    await upload("portrait");
    const sameSize = readFileSync(fixtures.portraitReexport);
    sameSize[sameSize.length - 3] = (sameSize.at(-3) as number) ^ 1;
    const name = basename(fixtures.portraitReexport);
    const library = createLibrary({ db, dataDir });
    const send = (file: string, bytes: Uint8Array) => {
      const path = join(dataDir, file);
      writeFileSync(path, bytes);
      return library.addUpload(path, { fileName: name, alreadyPosted: false });
    };
    expect((await send("first", sameSize)).status).toBe("reexport");

    const bytes = readFileSync(fixtures.portraitReexport);
    const open = Bun.file;
    const slowHeldFiles = spyOn(Bun, "file").mockImplementation(((path: string) => {
      const file = open(path);
      if (!path.startsWith(join(dataDir, "held"))) return file;
      const stream = async function* () {
        await Bun.sleep(500);
        yield* file.stream();
      };
      return { stream };
    }) as unknown as typeof Bun.file);
    const answers = await Promise.all(["a", "b", "c"].map((file) => send(file, bytes))).finally(() =>
      slowHeldFiles.mockRestore(),
    );

    expect(new Set(answers.map((answer) => answer.status === "reexport" && answer.rejection.id)).size).toBe(
      1,
    );
    expect(await rejections()).toHaveLength(2);
    expect(heldFiles()).toHaveLength(2);
  });

  test("holds a re-export again when its bytes, name or mark differ", async () => {
    await upload("portrait");
    const other = join(fixtureDir, "other-export.jpg");
    await sharp(fixtures.portraitReexport).keepMetadata().jpeg({ quality: 60 }).toFile(other);
    const send = (path: string, query: string) =>
      request(`/api/uploads?${query}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: readFileSync(path),
      });

    await send(fixtures.portraitReexport, "name=export.jpg");
    await send(other, "name=export.jpg");
    await send(fixtures.portraitReexport, "name=second.jpg");
    await send(fixtures.portraitReexport, "name=export.jpg&alreadyPosted=true");

    expect(await rejections()).toHaveLength(4);
    expect(heldFiles()).toHaveLength(4);
  });
});

describe("upload size", () => {
  test("refuses a file over the limit and keeps nothing of it", async () => {
    app = createApp({
      config: loadConfig({ DATA_DIR: dataDir }),
      db,
      webDir: join(dataDir, "no-ui"),
      maxUploadBytes: 10 * 1024,
    });

    const response = await upload("portrait");

    expect(response.status).toBe(413);
    expect(await json(response)).toEqual({ status: "too-large", message: "Larger than the 10 KB limit." });
    expect(await library()).toEqual([]);
  });
});

describe("the inbox", () => {
  const inbox = () => join(dataDir, "inbox");
  const rejectedDir = () => join(inbox(), "rejected");
  const scan = async () => json(await request("/api/inbox/scan", { method: "POST" }));
  const rejections = async () => (await json(await request("/api/rejections"))) as Record<string, unknown>[];

  /** Copies a fixture into the inbox as a file that finished copying a minute ago. */
  const drop = (name: FixtureName, as?: string) => {
    mkdirSync(inbox(), { recursive: true });
    const target = join(inbox(), as ?? basename(fixtures[name]));
    copyFileSync(fixtures[name], target);
    const aMinuteAgo = new Date(Date.now() - 60_000);
    utimesSync(target, aMinuteAgo, aMinuteAgo);
    return target;
  };

  test("ingests a dropped file on the next scan and moves it out", async () => {
    drop("landscape");

    expect(await scan()).toEqual({ added: 1, rejected: 0 });

    const [select] = await library();
    expect(select).toMatchObject({
      fileName: "landscape.tif",
      source: "inbox",
      format: "tiff",
      inPool: true,
    });
    expect(readdirSync(inbox()).filter((name) => name !== "rejected")).toEqual([]);
    const original = await request(`/api/selects/${select?.id}/original`);
    expect(Buffer.from(await original.arrayBuffer()).equals(readFileSync(fixtures.landscape))).toBe(true);
  });

  describe("a photo replaced after it is hashed", () => {
    const scanWhileReplaced = async () => {
      const path = drop("portrait");
      const replacement = join(dataDir, "replacement");
      copyFileSync(fixtures.square, replacement);
      const digest = Bun.CryptoHasher.prototype.digest;
      const hash = spyOn(Bun.CryptoHasher.prototype, "digest").mockImplementationOnce(function (
        this: Bun.CryptoHasher,
      ) {
        renameSync(replacement, path);
        return Reflect.apply(digest, this, ["hex"]);
      } as typeof digest);
      try {
        return await scan();
      } finally {
        hash.mockRestore();
      }
    };

    test("is left for the next scan, which takes the new one", async () => {
      expect(await scanWhileReplaced()).toEqual({ added: 0, rejected: 0 });
      expect(await library()).toEqual([]);
      const files = readdirSync(dataDir, { recursive: true, encoding: "utf8" });
      expect(files.filter((name) => /^(originals|thumbnails)\//.test(name))).toEqual([]);

      expect(await scan()).toEqual({ added: 1, rejected: 0 });
      expect(await library()).toMatchObject([{ format: "png", width: 900, height: 900 }]);
    });

    test("is not refused as a duplicate of the photo it replaced", async () => {
      await upload("portrait");

      expect(await scanWhileReplaced()).toEqual({ added: 0, rejected: 0 });
      expect(await rejections()).toEqual([]);

      expect(await scan()).toEqual({ added: 1, rejected: 0 });
    });

    test("is not refused for what a mix of the two files looks like", async () => {
      await upload("square");

      expect(await scanWhileReplaced()).toEqual({ added: 0, rejected: 0 });
      expect(await rejections()).toEqual([]);

      expect(await scan()).toEqual({ added: 0, rejected: 1 });
      expect(await rejections()).toMatchObject([{ reason: "duplicate" }]);
    });
  });

  test("moves unsupported and duplicate files to rejected, with their reasons", async () => {
    await upload("portrait");
    drop("text");
    drop("portrait", "copy.jpg");

    expect(await scan()).toEqual({ added: 0, rejected: 2 });

    expect(readdirSync(rejectedDir()).sort()).toEqual(["copy.jpg", "notes.txt"]);
    expect(readdirSync(inbox())).toEqual(["rejected"]);
    const reasons = (await rejections()).map(({ source, fileName, reason, message, canAccept }) => ({
      source,
      fileName,
      reason,
      message,
      canAccept,
    }));
    expect(reasons).toContainEqual({
      source: "inbox",
      fileName: "notes.txt",
      reason: "unsupported",
      message: "Not a JPEG, PNG or TIFF.",
      canAccept: false,
    });
    expect(reasons).toContainEqual({
      source: "inbox",
      fileName: "copy.jpg",
      reason: "duplicate",
      message: "Already added as portrait.jpg.",
      canAccept: false,
    });
  });

  test("moves a likely re-export to rejected, from where it can be added anyway", async () => {
    await upload("portrait");
    drop("portraitReexport");

    expect(await scan()).toEqual({ added: 0, rejected: 1 });
    const [rejection] = await rejections();
    expect(rejection).toMatchObject({ reason: "reexport", canAccept: true });

    const accepted = await request(`/api/rejections/${rejection?.id}/accept`, { method: "POST" });

    expect(accepted.status).toBe(201);
    expect((await json(accepted)).select).toMatchObject({
      fileName: "portrait-reexport.jpg",
      source: "inbox",
    });
    expect(readdirSync(rejectedDir())).toEqual([]);
    expect(await rejections()).toEqual([]);
  });

  test("a held re-export added since by another route turns into a duplicate", async () => {
    await upload("portrait");
    const { rejection: held } = await json(await upload("portraitReexport"));
    drop("portraitReexport");
    await scan();
    await request(`/api/rejections/${held.id}/accept`, { method: "POST" });
    const [fromInbox] = await rejections();

    const accepted = await request(`/api/rejections/${fromInbox?.id}/accept`, { method: "POST" });

    expect(accepted.status).toBe(409);
    expect(await json(accepted)).toEqual({
      status: "duplicate",
      message: "Already added as portrait-reexport.jpg.",
    });
    expect(await rejections()).toMatchObject([
      {
        fileName: "portrait-reexport.jpg",
        reason: "duplicate",
        message: "Already added as portrait-reexport.jpg.",
        canAccept: false,
      },
    ]);
  });

  test("dismissing an inbox rejection leaves the file in the rejected folder", async () => {
    drop("text");
    await scan();
    const [rejection] = await rejections();

    expect((await request(`/api/rejections/${rejection?.id}`, { method: "DELETE" })).status).toBe(204);

    expect(await rejections()).toEqual([]);
    expect(readdirSync(rejectedDir())).toEqual(["notes.txt"]);
  });

  test("never overwrites a file already in the rejected folder", async () => {
    drop("text");
    await scan();
    drop("text");
    await scan();

    expect(readdirSync(rejectedDir()).sort()).toEqual(["notes (2).txt", "notes.txt"]);
  });

  test("leaves a file that is still being written for a later scan", async () => {
    const waiting = createApp({
      config: loadConfig({ DATA_DIR: dataDir }),
      db,
      webDir: join(dataDir, "no-ui"),
    });
    // The copier kept the photo's old modified time; the file itself changed a moment ago.
    const path = drop("square");

    const response = await waiting.fetch(
      new Request("http://selects.test/api/inbox/scan", { method: "POST" }),
    );

    expect(await json(response)).toEqual({ added: 0, rejected: 0 });
    expect(existsSync(path)).toBe(true);
  });

  test("a file that fails to ingest stays in the inbox and is taken by a later scan", async () => {
    drop("square");
    drop("portrait");
    mkdirSync(join(dataDir, "thumbnails"), { recursive: true });
    chmodSync(join(dataDir, "thumbnails"), 0o500);
    try {
      expect(await scan()).toEqual({ added: 0, rejected: 0 });
      expect(readdirSync(inbox()).sort()).toEqual(["portrait.jpg", "rejected", "square.png"]);
    } finally {
      chmodSync(join(dataDir, "thumbnails"), 0o700);
    }

    expect(await scan()).toEqual({ added: 2, rejected: 0 });
    expect(readdirSync(inbox())).toEqual(["rejected"]);
  });

  describe("the log while files cannot be processed", () => {
    let lines: string[];
    let spies: { mockRestore(): void }[];
    const thumbnails = () => join(dataDir, "thumbnails");
    const originals = () => join(dataDir, "originals");
    beforeEach(() => {
      lines = [];
      spies = (["log", "error"] as const).map((method) =>
        spyOn(console, method).mockImplementation((...args) => void lines.push(args.join(" "))),
      );
      // No thumbnail can be written, so no photo can be taken in.
      mkdirSync(thumbnails(), { recursive: true });
      chmodSync(thumbnails(), 0o500);
    });
    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
      chmodSync(thumbnails(), 0o700);
      if (existsSync(originals())) chmodSync(originals(), 0o700);
    });

    /** What was printed since the last call. */
    const printed = () => lines.splice(0);
    const ONE = /^An inbox file could not be added or moved out, and was left in place \(\w+\)\.$/;
    const OVER = "The inbox files that could not be added or moved out have now been dealt with or removed.";

    test("says it once however many scans it lasts, naming no file, and once when it is over", async () => {
      drop("square");
      drop("portrait");

      for (let run = 0; run < 3; run++) expect(await scan()).toEqual({ added: 0, rejected: 0 });
      const said = printed();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(
        /^2 inbox files could not be added or moved out, and were left in place \(\w+\)\.$/,
      );

      chmodSync(thumbnails(), 0o700);
      expect(await scan()).toEqual({ added: 2, rejected: 0 });
      await scan();
      expect(printed()).toEqual([OVER]);
    });

    test("says a file that starts failing after the first", async () => {
      drop("square");
      await scan();
      printed();

      drop("portrait");
      for (let run = 0; run < 2; run++) await scan();

      const said = printed();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(ONE);
    });

    test("says a new reason", async () => {
      drop("square");
      await scan();
      const [first] = printed();

      // Thumbnails can be written again, and originals no longer can.
      chmodSync(thumbnails(), 0o700);
      mkdirSync(originals(), { recursive: true });
      chmodSync(originals(), 0o500);
      for (let run = 0; run < 2; run++) await scan();

      const said = printed();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(ONE);
      expect(said[0]).not.toBe(first);
    });

    test("forgets a file taken out of the inbox", async () => {
      const path = drop("square");
      await scan();
      printed();

      rmSync(path);
      for (let run = 0; run < 2; run++) await scan();
      expect(printed()).toEqual([OVER]);

      drop("square");
      await scan();
      expect(printed()).toHaveLength(1);
    });
  });

  describe("looked at by the timer", () => {
    const NOTHING = { added: 0, rejected: 0 };
    const ADDED = { added: 1, rejected: 0 };
    const names = { jpeg: "portrait", png: "square", tiff: "landscape" } as const;

    let now: number;
    let looked: ReturnType<typeof createLibrary>;
    beforeEach(() => {
      mkdirSync(inbox(), { recursive: true });
      looked = createLibrary({ db, dataDir, clock: { now: () => now } });
    });

    const write = (name: string, bytes: Uint8Array) => writeFileSync(join(inbox(), name), bytes);
    /** Sets the time to this long after the last change to a file in the inbox. */
    const stillFor = (seconds: number) => {
      now = Math.max(...waiting().map((name) => statSync(join(inbox(), name)).ctimeMs)) + seconds * 1000;
    };
    const waiting = () => readdirSync(inbox()).filter((name) => name !== "rejected");
    const partialFile = (bytes: Uint8Array) => {
      const path = join(dataDir, "partial");
      writeFileSync(path, bytes);
      return path;
    };

    test.each(["jpeg", "png"] as const)("takes a %s once it has been still for ten seconds", async (kind) => {
      drop(names[kind]);
      stillFor(9);
      expect(await looked.lookInInbox()).toEqual(NOTHING);

      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(ADDED);
      expect(waiting()).toEqual([]);
    });

    test("gives a TIFF, which nothing shows to be whole, a minute, and takes it at once when asked", async () => {
      drop("landscape");
      stillFor(59);
      expect(await looked.lookInInbox()).toEqual(NOTHING);
      stillFor(61);
      expect(await looked.lookInInbox()).toEqual(ADDED);

      write("other.tif", await makePhoto({ scene: 5, width: 300, height: 200, format: "tiff" }));
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(NOTHING);
      expect(await looked.scanInbox()).toEqual(ADDED);
    });

    describe.each(["jpeg", "png", "tiff"] as const)("a %s whose copy pauses", (kind) => {
      const whole = () => readFileSync(fixtures[names[kind]]);

      test.each([10, 50, 90, 99, 99.9])("at %d percent is left, then taken whole", async (percent) => {
        const bytes = whole();
        const cut = Math.floor((bytes.length * percent) / 100);
        const copies = {
          "short.bin": bytes.subarray(0, cut),
          "zeros.bin": Buffer.concat([bytes.subarray(0, cut), Buffer.alloc(bytes.length - cut)]),
          "sparse.bin": bytes.subarray(0, cut),
        };
        for (const [name, part] of Object.entries(copies)) {
          write(name, part);
          if (name === "sparse.bin") truncateSync(join(inbox(), name), bytes.length);
          for (const seconds of [11, 35, 59]) {
            stillFor(seconds);
            expect(await looked.lookInInbox()).toEqual(NOTHING);
          }
          expect(waiting()).toEqual([name]);

          write(name, bytes);
          stillFor(kind === "tiff" ? 61 : 11);
          expect(await looked.lookInInbox()).toEqual(ADDED);
          const [select] = looked.list();
          expect(select?.bytes).toBe(bytes.length);
          db.run("DELETE FROM selects");
          db.run("DELETE FROM fingerprints");
        }
      });

      test("and never goes on is rejected after a minute", async () => {
        write("cut.bin", whole().subarray(0, 5000));
        stillFor(59);
        expect(await looked.lookInInbox()).toEqual(NOTHING);
        stillFor(61);
        expect(await looked.lookInInbox()).toEqual({ added: 0, rejected: 1 });
        expect(looked.rejections()).toMatchObject([{ fileName: "cut.bin", reason: "unsupported" }]);
      });
    });

    test("leaves a photo whose end was written before its middle", async () => {
      const bytes = readFileSync(fixtures.portrait);
      write("holed.jpg", bytes.subarray(0, 8192));
      const file = openSync(join(inbox(), "holed.jpg"), "r+");
      writeSync(file, bytes, 16384, bytes.length - 16384, 16384);
      closeSync(file);
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(NOTHING);

      write("holed.jpg", bytes);
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(ADDED);
      expect(looked.list()[0]?.bytes).toBe(bytes.length);
    });

    test("leaves a photo that decodes with zeros where its middle is not written yet", async () => {
      const bytes = await makePhoto({ scene: 1, width: 3000, height: 2000, format: "jpeg" });
      const partial = Buffer.from(bytes);
      partial.fill(0, 20_000, 20_000 + 64 * 1024);
      expect(
        await looked.ingest(partialFile(partial), { fileName: "p.jpg", source: "upload" }),
      ).toMatchObject({
        status: "added",
      });

      write("partial.jpg", partial);
      stillFor(59);
      expect(await looked.lookInInbox()).toEqual(NOTHING);
      expect(waiting()).toEqual(["partial.jpg"]);

      write("partial.jpg", bytes);
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(ADDED);
      expect(looked.list()[0]?.bytes).toBe(bytes.length);
    });

    describe("a whole photo with the most zero padding a metadata segment can hold", () => {
      const head = Buffer.from([0xff, 0xd8, 0xff, 0xef, 0xff, 0xff]);
      const rest = () => readFileSync(fixtures.portrait).subarray(2);

      test("is taken after ten seconds", async () => {
        write("padded.jpg", Buffer.concat([head, Buffer.alloc(65_533), rest()]));
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(ADDED);
      });

      test("is taken after a minute where the filesystem stores fewer blocks than its size", async () => {
        write("padded.jpg", head);
        const file = openSync(join(inbox(), "padded.jpg"), "r+");
        writeSync(file, rest(), 0, rest().length, head.length + 65_533);
        closeSync(file);
        stillFor(59);
        expect(await looked.lookInInbox()).toEqual(NOTHING);
        stillFor(61);
        expect(await looked.lookInInbox()).toEqual(ADDED);
      });
    });

    test("leaves a photo whose second picture is still being copied", async () => {
      const both = Buffer.concat([readFileSync(fixtures.portrait), readFileSync(fixtures.rotated)]);
      write("both.jpg", both.subarray(0, both.length - 1000));
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(NOTHING);

      write("both.jpg", both);
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(ADDED);
      expect(looked.list()[0]?.bytes).toBe(both.length);
    });

    test("decodes a damaged photo once, not on every look, until it is rejected", async () => {
      const bytes = readFileSync(fixtures.portrait);
      write("damaged.jpg", Buffer.concat([bytes.subarray(0, bytes.length / 2), bytes.subarray(-2)]));
      let decodes = 0;
      const count = () => void decodes++;
      sharp.queue.on("change", count);
      try {
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(NOTHING);
        expect(decodes).toBeGreaterThan(0);
        decodes = 0;
        for (let look = 0; look < 9; look++) {
          now += 5000;
          expect(await looked.lookInInbox()).toEqual(NOTHING);
        }
        expect(decodes).toBe(0);
      } finally {
        sharp.queue.off("change", count);
      }
      stillFor(61);
      expect(await looked.lookInInbox()).toEqual({ added: 0, rejected: 1 });
    });

    test("tries a file that failed again after two minutes, or at once when asked", async () => {
      const said = spyOn(console, "error").mockImplementation(() => {});
      const thumbnails = join(dataDir, "thumbnails");
      mkdirSync(thumbnails, { recursive: true });
      try {
        for (const again of ["look", "scan"] as const) {
          drop(again === "look" ? "square" : "portrait");
          chmodSync(thumbnails, 0o500);
          stillFor(11);
          expect(await looked.lookInInbox()).toEqual(NOTHING);
          chmodSync(thumbnails, 0o700);
          now += 110_000;
          expect(await looked.lookInInbox()).toEqual(NOTHING);
          if (again === "look") now += 11_000;
          expect(await (again === "look" ? looked.lookInInbox() : looked.scanInbox())).toEqual(ADDED);
        }
      } finally {
        chmodSync(thumbnails, 0o700);
        said.mockRestore();
      }
    });

    test("does not hold a new file back for one of the same name that failed", async () => {
      const said = spyOn(console, "error").mockImplementation(() => {});
      const thumbnails = join(dataDir, "thumbnails");
      mkdirSync(thumbnails, { recursive: true });
      try {
        drop("square", "photo");
        chmodSync(thumbnails, 0o500);
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(NOTHING);
        chmodSync(thumbnails, 0o700);

        const path = join(dataDir, "inbox", "photo");
        const failed = statSync(path).ctimeMs;
        do {
          rmSync(path);
          await Bun.sleep(1);
          drop("portrait", "photo");
        } while (statSync(path).ctimeMs === failed);
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(ADDED);
      } finally {
        chmodSync(thumbnails, 0o700);
        said.mockRestore();
      }
    });

    test("does not hold a file back for the one it replaced while that was read", async () => {
      const said = spyOn(console, "error").mockImplementation(() => {});
      const replacement = join(dataDir, "replacement");
      copyFileSync(fixtures.square, replacement);
      const digest = Bun.CryptoHasher.prototype.digest;
      const hash = spyOn(Bun.CryptoHasher.prototype, "digest").mockImplementationOnce(function (
        this: Bun.CryptoHasher,
      ) {
        renameSync(replacement, join(inbox(), "photo"));
        return Reflect.apply(digest, this, ["hex"]);
      } as typeof digest);
      const { stat } = files;
      let changedAt: number | undefined;
      const sameMoment = spyOn(files, "stat").mockImplementation((async (path: string) => {
        const file = await stat(path);
        changedAt ??= file.ctimeMs;
        return Object.assign(file, { ctimeMs: changedAt });
      }) as unknown as typeof stat);
      try {
        drop("portrait", "photo");
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(NOTHING);
        stillFor(11);
        expect(await looked.lookInInbox()).toEqual(ADDED);
      } finally {
        sameMoment.mockRestore();
        hash.mockRestore();
        said.mockRestore();
      }
    });

    test("gives a TIFF its minute though it ends as a JPEG does", async () => {
      write("photo.tif", Buffer.concat([readFileSync(fixtures.landscape), Buffer.from("ffd9", "hex")]));
      stillFor(11);
      expect(await looked.lookInInbox()).toEqual(NOTHING);
      stillFor(61);
      expect(await looked.lookInInbox()).toEqual(ADDED);
    });

    test("never runs beside another look or a scan, and a scan counts the look it waited for", async () => {
      drop("square");
      drop("portrait", "second.jpg");
      stillFor(11);

      const look = looked.lookInInbox();
      const second = looked.lookInInbox();
      const scan = looked.scanInbox();
      const shared = looked.scanInbox();
      const third = looked.lookInInbox();

      expect(await second).toBeUndefined();
      expect(await third).toBeUndefined();
      expect(await look).toEqual({ added: 2, rejected: 0 });
      expect(await scan).toEqual({ added: 2, rejected: 0 });
      expect(await shared).toEqual({ added: 2, rejected: 0 });
      expect(await looked.lookInInbox()).toEqual(NOTHING);
    });
  });

  test("names the newest select and rejection, as the lists have them", async () => {
    const newest = async () => json(await request("/api/library/newest"));
    expect(await newest()).toEqual({ select: null, rejection: null });

    drop("square");
    drop("portrait");
    drop("text");
    await scan();

    const [select] = await library();
    const [rejection] = await rejections();
    expect(await newest()).toEqual({ select: select?.id, rejection: rejection?.id });
  });

  test("ignores hidden files and folders", async () => {
    drop("text", ".notes.txt");
    mkdirSync(join(inbox(), "later"));

    expect(await scan()).toEqual({ added: 0, rejected: 0 });
    expect(readdirSync(inbox()).sort()).toEqual([".notes.txt", "later", "rejected"]);
  });
});

describe("while an original is being copied", () => {
  const realCopy = files.copyFile;
  let copying: { mockRestore(): void } | undefined;
  afterEach(() => copying?.mockRestore());

  const aroundCopy = (before: () => unknown, after: () => unknown = () => {}) => {
    copying?.mockRestore();
    copying = spyOn(files, "copyFile").mockImplementation(async (from, to) => {
      await before();
      await realCopy(from, to);
      await after();
    });
  };

  const holdCopy = () => {
    const reached = Promise.withResolvers<"copying">();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    aroundCopy(() => {
      reached.resolve("copying");
      return held;
    });
    return {
      release,
      reached: (work: Promise<unknown>) => Promise.race([reached.promise, work.then(() => "never waited")]),
    };
  };

  const kept = (folder: string) =>
    existsSync(join(dataDir, folder)) ? readdirSync(join(dataDir, folder)) : [];
  const inbox = () => join(dataDir, "inbox");
  const scan = async () => json(await request("/api/inbox/scan", { method: "POST" }));

  test("other requests are answered, and the photo shows only once it is whole", async () => {
    const { select: older } = await json(await upload("square"));
    const copy = holdCopy();
    const adding = upload("portrait");

    expect(await copy.reached(adding)).toBe("copying");
    expect((await request("/api/health")).status).toBe(200);
    expect((await library()).map(({ id }) => id)).toEqual([older.id]);
    expect((await request(`/api/selects/${older.id}`, { method: "DELETE" })).status).toBe(204);
    copy.release();

    const { select } = await json(await adding);
    expect((await library()).map(({ id }) => id)).toEqual([select.id]);
    expect(kept("originals")).toEqual([`${select.id}.jpg`]);
    expect(readFileSync(join(dataDir, "originals", `${select.id}.jpg`))).toEqual(
      readFileSync(fixtures.portrait),
    );
  });

  test("a stop waits until the photo is recorded", async () => {
    const lib = createLibrary({ db, dataDir, inboxSettleMs: 0 });
    mkdirSync(inbox(), { recursive: true });
    copyFileSync(fixtures.portrait, join(inbox(), "portrait.jpg"));
    const copy = holdCopy();
    const scanning = lib.scanInbox();
    expect(await copy.reached(scanning)).toBe("copying");

    const seen = lib.settled().then(() => lib.list().length);
    copy.release();

    expect(await seen).toBe(1);
    expect(await scanning).toEqual({ added: 1, rejected: 0 });
  });

  for (const when of ["before", "after"] as const) {
    test(`a file replaced just ${when} the copy is not added, and stays for the next scan`, async () => {
      mkdirSync(inbox(), { recursive: true });
      const path = join(inbox(), "photo.jpg");
      copyFileSync(fixtures.portrait, path);
      const replace = () => {
        rmSync(path);
        copyFileSync(fixtures.square, path);
      };
      if (when === "before") aroundCopy(replace);
      else aroundCopy(() => {}, replace);

      expect(await scan()).toEqual({ added: 0, rejected: 0 });

      expect(await library()).toEqual([]);
      expect(kept("originals")).toEqual([]);
      expect(kept("thumbnails")).toEqual([]);
      expect(readFileSync(path)).toEqual(readFileSync(fixtures.square));
      copying?.mockRestore();
      expect(await scan()).toEqual({ added: 1, rejected: 0 });
    });
  }

  test("the same file sent twice at once is added once", async () => {
    const lib = createLibrary({ db, dataDir });
    const copy = holdCopy();
    const both = Promise.all(
      ["one", "two"].map((name) => {
        const path = join(dataDir, name);
        copyFileSync(fixtures.portrait, path);
        // Joins the ingest queue before it returns, so both wait there while the copy is held.
        return lib.addUpload(path, { fileName: "portrait.jpg", alreadyPosted: false });
      }),
    );
    expect(await copy.reached(both)).toBe("copying");
    expect(kept("thumbnails")).toHaveLength(1);
    copy.release();

    expect((await both).map(({ status }) => status)).toEqual(["added", "duplicate"]);
    expect(kept("originals")).toHaveLength(1);
    expect(kept("thumbnails")).toHaveLength(1);
  });

  test("a copy that fails leaves nothing behind, and the file is taken later", async () => {
    mkdirSync(inbox(), { recursive: true });
    copyFileSync(fixtures.portrait, join(inbox(), "photo.jpg"));
    aroundCopy(
      () => {},
      () => {
        throw new Error("No space");
      },
    );

    expect(await scan()).toEqual({ added: 0, rejected: 0 });
    expect(kept("originals")).toEqual([]);
    expect(kept("thumbnails")).toEqual([]);

    copying?.mockRestore();
    expect(await scan()).toEqual({ added: 1, rejected: 0 });
  });
});
