import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { fixtures, makePhoto } from "./fixtures";
import { migrations } from "./migrations";
import { createPinThumbnails } from "./pin-thumbnail";

let dataDir: string;
let db: Database;
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-pin-"));
  db = openDatabase(dataDir, migrations);
  app = createApp({ config: loadConfig({ DATA_DIR: dataDir }), db, webDir: join(dataDir, "no-ui") });
});
afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const request = (path: string, init?: RequestInit) =>
  app.fetch(new Request(`http://selects.test${path}`, init));

/** Adds a photo and returns its ID. */
async function addSelect(photo: Uint8Array): Promise<string> {
  const response = await request("/api/uploads?name=photo", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(photo),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { select: { id: string } }).select.id;
}

const portrait = () => makePhoto(fixtures.portrait.photo);
const thumbnailFile = (id: string) => join(dataDir, "thumbnails", `${id}.jpg`);
const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

const IMMUTABLE = "private, max-age=31536000, immutable";

/** A photo in three equal bands, red, green and blue, along its long side. */
async function bands(width: number, height: number): Promise<Buffer> {
  const across = width > height;
  const band = across ? { width: width / 3, height } : { width, height: height / 3 };
  return sharp({ create: { width, height, channels: 3, background: "#00ff00" } })
    .composite([
      { input: { create: { ...band, channels: 3, background: "#ff0000" } }, left: 0, top: 0 },
      {
        input: { create: { ...band, channels: 3, background: "#0000ff" } },
        left: across ? (width / 3) * 2 : 0,
        top: across ? 0 : (height / 3) * 2,
      },
    ])
    .png()
    .toBuffer();
}

describe("a pin's picture", () => {
  test("is a 132 px square the browser may keep, with no metadata", async () => {
    const id = await addSelect(await portrait());

    const response = await request(`/api/selects/${id}/thumbnail?size=pin`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
    const { format, width, height, exif, icc, iptc, xmp, orientation } = await sharp(
      await bytes(response),
    ).metadata();
    expect({ format, width, height }).toEqual({ format: "jpeg", width: 132, height: 132 });
    expect({ exif, icc, iptc, xmp, orientation }).toEqual({
      exif: undefined,
      icc: undefined,
      iptc: undefined,
      xmp: undefined,
      orientation: undefined,
    });
  });

  test.each([
    ["wide", 1200, 400],
    ["tall", 400, 1200],
  ])("shows the middle of a %s photo, as the pin's CSS crops it", async (_, width, height) => {
    const id = await addSelect(await bands(width, height));

    const pin = await bytes(await request(`/api/selects/${id}/thumbnail?size=pin`));

    // The middle third is a square, so the crop is all green: no red or blue at either end.
    const { data, info } = await sharp(pin).raw().toBuffer({ resolveWithObject: true });
    for (const [x, y] of [
      [66, 66],
      [4, 4],
      [127, 4],
      [4, 127],
      [127, 127],
    ] as const) {
      const at = (y * info.width + x) * info.channels;
      const [red = 255, green = 0, blue = 255] = data.subarray(at, at + 3);
      expect(green).toBeGreaterThan(200);
      expect(Math.max(red, blue)).toBeLessThan(60);
    }
  });

  test("is made from the stored thumbnail, not the original", async () => {
    const id = await addSelect(await portrait());
    rmSync(join(dataDir, "originals"), { recursive: true });

    expect((await request(`/api/selects/${id}/thumbnail?size=pin`)).status).toBe(200);
  });

  test.each(["", "PIN", "pin ", "132", "640", "grid"])("is the only size: %p is refused", async (size) => {
    const id = await addSelect(await portrait());

    const response = await request(`/api/selects/${id}/thumbnail?size=${encodeURIComponent(size)}`);

    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).not.toBe(IMMUTABLE);
  });

  test("leaves the plain thumbnail as it is stored", async () => {
    const id = await addSelect(await portrait());
    await request(`/api/selects/${id}/thumbnail?size=pin`);

    const response = await request(`/api/selects/${id}/thumbnail`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
    expect((await bytes(response)).equals(readFileSync(thumbnailFile(id)))).toBe(true);
  });
});

describe("a pin's picture that cannot be made", () => {
  test.each<[string, (id: string) => unknown]>([
    ["the select is deleted", (id) => request(`/api/selects/${id}`, { method: "DELETE" })],
    ["the thumbnail is missing", (id) => rmSync(thumbnailFile(id))],
    ["the thumbnail is unreadable", (id) => writeFileSync(thumbnailFile(id), "not a photo")],
  ])("is not found, and not kept, when %s", async (_, breakIt) => {
    const id = await addSelect(await portrait());
    // Made once already, so an answer remembered from before would show.
    expect((await request(`/api/selects/${id}/thumbnail?size=pin`)).status).toBe(200);
    await breakIt(id);

    const response = await request(`/api/selects/${id}/thumbnail?size=pin`);

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBeNull();
    expect(await response.text()).not.toContain(dataDir);
  });
});

describe("a map's worth of pins at once", () => {
  let path: string;
  beforeEach(async () => {
    path = join(dataDir, "thumbnail.jpg");
    writeFileSync(path, await portrait());
  });

  test("resizes two at a time", async () => {
    const pins = createPinThumbnails();
    const gone = new AbortController();
    const asked = Array.from({ length: 10 }, () => pins.render(path, { signal: gone.signal }));
    // The ones with a turn start now. Giving up on all ten then stops only those still waiting.
    await Promise.resolve();
    gone.abort();

    const made = (await Promise.allSettled(asked)).map(({ status }) => status === "fulfilled");
    expect(made).toEqual([true, true, ...Array(8).fill(false)]);
  });

  test("more than resize at once all finish", async () => {
    const pins = createPinThumbnails();

    const made = await Promise.all(Array.from({ length: 50 }, () => pins.render(path)));

    expect(made.every((pin) => pin.byteLength > 0)).toBe(true);
  });

  test("one given up on while waiting its turn is not made", async () => {
    const pins = createPinThumbnails();
    const gone = new AbortController();
    const first = [pins.render(path), pins.render(path)];
    const waiting = pins.render(path, { signal: gone.signal });
    gone.abort();

    await expect(waiting).rejects.toThrow("given up");
    await Promise.all(first);
    // Its turn went back: another still gets through.
    expect((await pins.render(path)).byteLength).toBeGreaterThan(0);
  });

  test("the request being dropped is what gives it up", async () => {
    const id = await addSelect(await portrait());
    const url = `/api/selects/${id}/thumbnail?size=pin`;

    expect((await request(url, { signal: AbortSignal.abort() })).status).toBe(404);
    expect((await request(url)).status).toBe(200);
  });
});
