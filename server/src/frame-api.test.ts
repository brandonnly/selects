import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { type FixtureName, generateFixtures } from "./fixtures";
import * as frames from "./frame";
import { DEFAULT_FRAME_SETTINGS, type FrameSettings } from "./frame";
import { matchesEtag } from "./frame-etag";
import { migrations } from "./migrations";
import { FONTS_DIR } from "./typefaces";

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-frame-api-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
const appFor = () =>
  createApp({ config: loadConfig({ DATA_DIR: dataDir }), db, webDir: join(dataDir, "no-ui") });
let app: ReturnType<typeof createApp>;
let renders: number;
const { createFrameRenderer } = frames;
const rendererSpy = spyOn(frames, "createFrameRenderer").mockImplementation((options) => {
  const renderer = createFrameRenderer(options);
  return {
    ...renderer,
    render: (...asked) => {
      renders++;
      return renderer.render(...asked);
    },
  };
});
afterAll(() => rendererSpy.mockRestore());
beforeEach(() => {
  renders = 0;
  dataDir = mkdtempSync(join(tmpdir(), "selects-frame-api-"));
  db = openDatabase(dataDir, migrations);
  app = appFor();
});
afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// biome-ignore lint/suspicious/noExplicitAny: each test's assertions check the body's shape.
type Body = any;
const json = (response: Response): Promise<Body> => response.json();

const request = (path: string, init?: RequestInit) =>
  app.fetch(new Request(`http://selects.test${path}`, init));

const putSettings = (settings: unknown, headers: Record<string, string> = {}) =>
  request("/api/frame", {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(settings),
  });

async function addSelect(name: FixtureName): Promise<string> {
  const response = await request(`/api/uploads?name=${basename(fixtures[name])}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: readFileSync(fixtures[name]),
  });
  const body = (await response.json()) as { select: { id: string } };
  return body.select.id;
}

const custom: FrameSettings = {
  border: 120,
  color: "dark",
  typeface: "eb-garamond",
  fields: { ...DEFAULT_FRAME_SETTINGS.fields, lens: false, coordinates: false },
  coordinateFormat: "decimal",
};

describe("frame settings", () => {
  test("start at the defaults, with the six typefaces to choose from and no override", async () => {
    const response = await request("/api/frame");

    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.settings).toEqual(DEFAULT_FRAME_SETTINGS);
    expect(body.typefaces.map((t: { name: string }) => t.name)).toEqual([
      "IBM Plex Mono",
      "JetBrains Mono",
      "Space Mono",
      "Courier Prime",
      "Inter",
      "EB Garamond",
    ]);
    expect(body.fontOverride).toBeNull();
    expect(body.maxBorder).toBe(240);
  });

  test("are saved, and kept across a restart", async () => {
    const saved = await putSettings(custom);

    expect(saved.status).toBe(200);
    expect(await json(saved)).toEqual(custom);
    app = appFor();
    expect((await json(await request("/api/frame"))).settings).toEqual(custom);
  });

  test("refuse values out of range and keep what was saved", async () => {
    for (const bad of [
      { ...custom, border: 999 },
      { ...custom, border: -1 },
      { ...custom, typeface: "comic-sans" },
      { ...custom, color: "sepia" },
      { ...custom, coordinateFormat: "utm" },
      { ...custom, fields: { camera: true } },
    ]) {
      expect((await putSettings(bad)).status).toBe(422);
    }
    expect((await json(await request("/api/frame"))).settings).toEqual(DEFAULT_FRAME_SETTINGS);
  });

  test("cannot be changed from another site", async () => {
    const response = await putSettings(custom, { "sec-fetch-site": "cross-site" });

    expect(response.status).toBe(403);
    expect((await json(await request("/api/frame"))).settings).toEqual(DEFAULT_FRAME_SETTINGS);
  });

  test("report a font file in the data folder that overrides the typeface", async () => {
    mkdirSync(join(dataDir, "fonts"));
    copyFileSync(join(FONTS_DIR, "inter", "Inter-Regular.ttf"), join(dataDir, "fonts", "House.ttf"));

    const body = await json(await request("/api/frame"));

    expect(body.fontOverride).toEqual({ fileName: "House.ttf", usable: true });
  });
});

describe("a select's frame", () => {
  const decode = async (response: Response) => {
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    const { data, info } = await sharp(Buffer.from(await response.arrayBuffer()))
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  };

  test("renders at full size with the saved settings", async () => {
    const id = await addSelect("landscape");
    await putSettings(custom);

    const response = await request(`/api/selects/${id}/frame`);

    expect(response.status).toBe(200);
    const image = await decode(response);
    expect([image.width, image.height]).toEqual([1440, 1800]);
    // A dark frame.
    expect((image.data[0] ?? 0) + (image.data[1] ?? 0) + (image.data[2] ?? 0)).toBeLessThan(90);
  });

  test("previews unsaved settings at reduced size through the same renderer, without saving them", async () => {
    const id = await addSelect("portrait");
    const query = new URLSearchParams({
      width: "480",
      border: "120",
      color: "dark",
      typeface: "eb-garamond",
      fields: "camera,focalLength,shutter,aperture,iso,date",
      coordinateFormat: "decimal",
    });

    const preview = await decode(await request(`/api/selects/${id}/frame?${query}`));

    expect([preview.width, preview.height]).toEqual([480, 600]);
    expect((await json(await request("/api/frame"))).settings).toEqual(DEFAULT_FRAME_SETTINGS);

    // The same settings, saved and rendered at full size, then scaled down the same way.
    await putSettings(custom);
    const full = Buffer.from(await (await request(`/api/selects/${id}/frame`)).arrayBuffer());
    const scaled = await sharp(full).resize(480).raw().toBuffer();
    let diff = 0;
    for (let i = 0; i < scaled.length; i++) diff += Math.abs((scaled[i] ?? 0) - (preview.data[i] ?? 0));
    expect(diff / scaled.length).toBeLessThan(1.5);
  });

  test("a preview with no fields listed prints none", async () => {
    const id = await addSelect("portrait");
    const withText = await decode(await request(`/api/selects/${id}/frame?width=480`));
    const without = await decode(await request(`/api/selects/${id}/frame?width=480&fields=`));

    let diff = 0;
    for (let i = 0; i < without.data.length; i++)
      diff += Math.abs((withText.data[i] ?? 0) - (without.data[i] ?? 0));
    expect(diff).toBeGreaterThan(0);
  });

  test("refuses a preview setting out of range", async () => {
    const id = await addSelect("portrait");

    for (const query of ["width=10", "width=5000", "border=999", "typeface=comic-sans", "fields=lens,mood"]) {
      expect((await request(`/api/selects/${id}/frame?${query}`)).status).toBe(422);
    }
  });

  test("is 404 for a select that does not exist", async () => {
    expect((await request("/api/selects/nope/frame")).status).toBe(404);
  });
});

describe("a preview of unsaved settings", () => {
  const draft =
    "width=720&border=64&color=light&typeface=inter&fields=camera,coordinates&coordinateFormat=dms";
  const originalPath = () => {
    const [name = ""] = readdirSync(join(dataDir, "originals"));
    return join(dataDir, "originals", name);
  };
  const time = new Date("2026-01-01T00:00:00Z");
  const age = () => utimesSync(originalPath(), time, time);
  /** Ruins the pixels and leaves the header, size and modified time. */
  const ruinPixels = () => {
    const bytes = readFileSync(originalPath());
    writeFileSync(originalPath(), bytes.fill(0, Math.floor(bytes.length / 2)));
    age();
  };
  const frame = (id: string, query: string, signal?: AbortSignal) =>
    request(`/api/selects/${id}/frame?${query}`, { signal });
  const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());
  let log: ReturnType<typeof spyOn>;
  /** Originals decoded: whole images read from a file, not from memory. */
  let decodes: number;
  let decoding: ReturnType<typeof spyOn>;
  beforeEach(() => {
    log = spyOn(console, "error").mockImplementation(() => {});
    const { toBuffer } = sharp.prototype;
    decoding = spyOn(sharp.prototype, "toBuffer").mockImplementation(function (
      this: { options: { input: { file?: string } } },
      ...options: unknown[]
    ) {
      if (this.options.input.file !== undefined) decodes++;
      return toBuffer.apply(this, options);
    });
  });
  afterEach(() => {
    decoding.mockRestore();
    log.mockRestore();
  });

  test("decodes the original once for every setting tried on it", async () => {
    const id = await addSelect("square");
    decodes = 0;
    const first = await bytes(await frame(id, draft));

    for (const change of ["border=120", "color=dark", "typeface=space-mono", "fields=iso", "width=480"]) {
      const query = new URLSearchParams(draft);
      const [name = "", value = ""] = change.split("=");
      query.set(name, value);
      expect((await frame(id, String(query))).status).toBe(200);
    }
    expect((await bytes(await frame(id, draft))).equals(first)).toBe(true);
    expect(decodes).toBe(1);
  });

  test.each([
    "width=720",
    "width=720&v=3",
    "",
    draft.replace("720", "1440"),
    draft.replace("&border=64", ""),
    "width=720&fields=camera",
  ])("is alone in that: %p decodes the original", async (query) => {
    const id = await addSelect("square");
    expect((await frame(id, draft)).status).toBe(200);
    decodes = 0;

    expect((await frame(id, query)).status).toBe(200);
    expect(decodes).toBe(1);
  });

  test("decodes a changed original again", async () => {
    const id = await addSelect("square");
    age();
    const before = await bytes(await frame(id, draft));

    ruinPixels();
    utimesSync(originalPath(), time, new Date("2026-01-02T00:00:00Z"));
    expect((await frame(id, draft)).status).toBe(404);

    copyFileSync(fixtures.portraitReexport, originalPath());
    age();
    const replaced = await frame(id, draft);
    expect(replaced.status).toBe(200);
    expect((await bytes(replaced)).equals(before)).toBe(false);
  });

  test("shows a transparent photo on the color of its own frame, from one decode", async () => {
    const id = await addSelect("square");
    const background = { r: 200, g: 0, b: 0, alpha: 0.5 };
    const half = await sharp({ create: { width: 900, height: 900, channels: 4, background } })
      .png()
      .toBuffer();
    writeFileSync(originalPath(), half);
    const centre = async (color: string, width: number) => {
      const query = draft.replace("light", color).replace("720", String(width));
      const image = sharp(await bytes(await frame(id, query)));
      const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
      const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
      return [...data.subarray(at, at + 3)];
    };
    const exact = [await centre("light", 1440), await centre("dark", 1440)];
    decodes = 0;
    const light = await centre("light", 720);
    const dark = await centre("dark", 720);
    expect(decodes).toBe(1);

    for (const [i, draftColor] of [light, dark].entries())
      for (const [c, value] of draftColor.entries())
        expect(Math.abs(value - (exact[i]?.[c] ?? 0))).toBeLessThanOrEqual(3);
    expect(light[1]).toBeGreaterThan((dark[1] ?? 255) + 60);
  });

  test("leaves out a location hidden since the photo was kept", async () => {
    const id = await addSelect("portrait");
    const nowhere = draft.replace("camera,coordinates", "camera");
    const located = await bytes(await frame(id, draft));

    await request(`/api/selects/${id}/capture`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ edits: {}, locationHidden: true }),
    });
    const hidden = await bytes(await frame(id, draft));

    expect(hidden.equals(located)).toBe(false);
    expect(hidden.equals(await bytes(await frame(id, nowhere)))).toBe(true);
  });

  test("given up on during the decode is not drawn, and the next one uses that decode", async () => {
    const id = await addSelect("square");
    decodes = 0;
    const gone = new AbortController();
    const dropped = frame(id, draft, gone.signal);
    // The decode has started by the next turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve));
    gone.abort();
    expect((await dropped).status).toBe(404);
    expect(log).not.toHaveBeenCalled();
    expect(decodes).toBe(1);

    expect((await frame(id, draft)).status).toBe(200);
    expect(decodes).toBe(1);
  });

  test("that failed is tried again", async () => {
    const id = await addSelect("square");
    age();
    const whole = readFileSync(originalPath());
    ruinPixels();
    expect((await frame(id, draft)).status).toBe(404);
    writeFileSync(originalPath(), whole);
    age();

    expect((await frame(id, draft)).status).toBe(200);
  });

  test("is gone with its select", async () => {
    const id = await addSelect("square");
    expect((await frame(id, draft)).status).toBe(200);
    await request(`/api/selects/${id}`, { method: "DELETE" });

    expect((await frame(id, draft)).status).toBe(404);
  });
});

describe("a frame that cannot be rendered", () => {
  test("is not found when the original has gone from the data folder", async () => {
    const id = await addSelect("portrait");
    rmSync(join(dataDir, "originals"), { recursive: true, force: true });

    const response = await request(`/api/selects/${id}/frame`);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(dataDir);
  });

  test("has no tag, and is logged only when the client is still there", async () => {
    const id = await addSelect("portrait");
    const [name = ""] = readdirSync(join(dataDir, "originals"));
    writeFileSync(join(dataDir, "originals", name), "not a photo");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [signal, logged] of [
        [AbortSignal.abort(), 0],
        [undefined, 1],
      ] as const) {
        const response = await request(`/api/selects/${id}/frame`, { signal });

        expect(response.status).toBe(404);
        expect(response.headers.get("etag")).toBeNull();
        expect(log).toHaveBeenCalledTimes(logged);
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe("If-None-Match", () => {
  const etag = '"0123abcd"';

  test.each([
    '"0123abcd"',
    'W/"0123abcd"',
    '"0123abcd-gzip"',
    'W/"0123abcd-br"',
    '"0123abcd--gzip"',
    '"other", "0123abcd"',
    'W/"other",W/"0123abcd" , "third"',
    '"with, comma", "0123abcd"',
    "*",
    " * ",
  ])("%p names the tag", (header) => {
    expect(matchesEtag(header, etag)).toBe(true);
  });

  test.each([
    null,
    "",
    '""',
    '"other"',
    "0123abcd",
    '"0123abc"',
    '"0123abcdef"',
    '"x-0123abcd"',
    '"*"',
    '"other", "third"',
  ])("%p does not", (header) => {
    expect(matchesEtag(header, etag)).toBe(false);
  });
});

describe("a frame seen before", () => {
  const view = (id: string, etag?: string, query = "width=240") =>
    request(`/api/selects/${id}/frame?${query}`, {
      headers: etag === undefined ? {} : { "if-none-match": etag },
    });
  const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

  /** The tag of a frame that is rendered, not answered with a 304. */
  async function rendered(response: Response): Promise<string> {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    const etag = response.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    return etag ?? "";
  }

  const originalPath = () => {
    const [name = ""] = readdirSync(join(dataDir, "originals"));
    return join(dataDir, "originals", name);
  };
  const fontPath = () => join(dataDir, "fonts", "House.ttf");
  const addFont = (file: string) => {
    mkdirSync(join(dataDir, "fonts"), { recursive: true });
    copyFileSync(join(FONTS_DIR, file), fontPath());
  };
  const send = (method: string, path: string, body: unknown) =>
    request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("is a 304 with its tag and no body, without rendering again", async () => {
    const id = await addSelect("portrait");
    const etag = await rendered(await view(id));

    for (const sent of [etag, `W/${etag}`, `"other", ${etag.slice(0, -1)}-gzip"`, "*"]) {
      const response = await view(id, sent);

      expect(response.status).toBe(304);
      expect(response.headers.get("etag")).toBe(etag);
      expect(response.headers.get("cache-control")).toBe("private, no-cache");
      expect(response.body).toBeNull();
    }
    expect(renders).toBe(1);
  });

  test("is rendered again without a location hidden since", async () => {
    const id = await addSelect("portrait");
    const first = await view(id);
    const shown = await rendered(first);

    await send("PUT", `/api/selects/${id}/capture`, { edits: {}, locationHidden: true });
    const second = await view(id, shown);
    const hidden = await rendered(second);

    expect(hidden).not.toBe(shown);
    expect((await bytes(second)).equals(await bytes(first))).toBe(false);
    expect((await view(id, hidden)).status).toBe(304);
  });

  test("is rendered again without a location a new privacy zone withholds", async () => {
    const id = await addSelect("portrait");
    const first = await view(id);
    const shown = await rendered(first);

    const zone = await send("POST", "/api/zones", { selectId: id, radiusMetres: 500 });
    expect(zone.status).toBe(201);
    const second = await view(id, shown);

    expect(await rendered(second)).not.toBe(shown);
    expect((await bytes(second)).equals(await bytes(first))).toBe(false);
  });

  test("keeps its tag when only an unpublished location changes", async () => {
    const id = await addSelect("portrait");
    await send("PUT", `/api/selects/${id}/capture`, { edits: {}, locationHidden: true });
    const etag = await rendered(await view(id));

    const edits = { coordinates: { latitude: 11, longitude: -41 } };
    await send("PUT", `/api/selects/${id}/capture`, { edits, locationHidden: true });

    expect((await view(id, etag)).status).toBe(304);
  });

  test.each([
    "width=300",
    "width=240&border=10",
    "width=240&color=dark",
    "width=240&typeface=inter",
    "width=240&fields=camera",
    "width=240&coordinateFormat=decimal",
  ])("has another tag when previewed with %p", async (query) => {
    const id = await addSelect("portrait");
    const etag = await rendered(await view(id));

    expect(await rendered(await view(id, etag, query))).not.toBe(etag);
  });

  test.each<[string, (id: string) => unknown]>([
    [
      "an edit",
      (id) => send("PUT", `/api/selects/${id}/capture`, { edits: { iso: 800 }, locationHidden: false }),
    ],
    ["other saved settings", () => putSettings(custom)],
    ["another font under the same name", () => addFont("space-mono/SpaceMono-Regular.ttf")],
    ["the font's removal", () => rmSync(fontPath())],
    ["another original", () => copyFileSync(fixtures.portraitReexport, originalPath())],
  ])("is rendered again after %s", async (_, change) => {
    const id = await addSelect("portrait");
    addFont("inter/Inter-Regular.ttf");
    const etag = await rendered(await view(id));

    await change(id);

    expect(await rendered(await view(id, etag))).not.toBe(etag);
  });

  test("is still a 404 once its original or the select is gone", async () => {
    const id = await addSelect("portrait");
    const etag = await rendered(await view(id));
    rmSync(originalPath());

    for (const sent of [etag, "*"]) expect((await view(id, sent)).status).toBe(404);
    expect((await request(`/api/selects/${id}`, { method: "DELETE" })).status).toBe(204);
    for (const sent of [etag, "*"]) expect((await view(id, sent)).status).toBe(404);
  });

  test.each<[string, () => void]>([
    ["the original changed", () => utimesSync(originalPath(), new Date(0), new Date(0))],
    ["the font changed", () => addFont("space-mono/SpaceMono-Regular.ttf")],
    ["the font was removed", () => rmSync(fontPath())],
  ])("has no tag when %s while it rendered", async (_, change) => {
    const id = await addSelect("portrait");
    addFont("inter/Inter-Regular.ttf");

    const pending = view(id);
    // The render has started by the next turn of the event loop, and takes many more.
    await new Promise((resolve) => setImmediate(resolve));
    change();
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    expect(response.headers.get("etag")).toBeNull();
    await rendered(await view(id));
  });

  test("is not answered without the password", async () => {
    const id = await addSelect("portrait");
    const etag = await rendered(await view(id));
    app = createApp({
      config: loadConfig({ DATA_DIR: dataDir, SELECTS_PASSWORD: "correct horse" }),
      db,
      webDir: join(dataDir, "no-ui"),
    });

    for (const sent of [etag, "*"]) {
      const response = await view(id, sent);

      expect(response.status).toBe(401);
      expect(response.headers.get("etag")).toBeNull();
    }
  });
});

describe("a small frame asked for again without its tag", () => {
  const originalPath = () => {
    const [name = ""] = readdirSync(join(dataDir, "originals"));
    return join(dataDir, "originals", name);
  };
  const send = (method: string, path: string, body: unknown) =>
    request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const frame = (id: string, query = "width=720") => request(`/api/selects/${id}/frame?${query}`);
  const bytes = async (response: Response) => {
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  test("is the same frame and tag, without rendering again, at any address", async () => {
    const id = await addSelect("portrait");
    const first = await frame(id, "width=720&v=0");
    const picture = await bytes(first);

    for (const query of ["width=720&v=0", "width=720&v=7", "width=720"]) {
      const again = await frame(id, query);
      expect((await bytes(again)).equals(picture)).toBe(true);
      for (const header of ["etag", "cache-control", "content-type"])
        expect(again.headers.get(header)).toBe(first.headers.get(header));
    }
    expect(renders).toBe(1);
  });

  test.each<[string, (photo: Buffer) => void]>([
    ["written over it", (photo) => writeFileSync(originalPath(), photo)],
    [
      "moved into its place",
      (photo) => {
        writeFileSync(join(dataDir, "other"), photo);
        renameSync(join(dataDir, "other"), originalPath());
      },
    ],
  ])("is the new picture once a photo of the same size and time was %s", async (_, replace) => {
    const id = await addSelect("portrait");
    const time = new Date("2026-01-01T00:00:00Z");
    const photos = [fixtures.portrait, fixtures.landscape].map((file) => readFileSync(file));
    const size = Math.max(...photos.map((photo) => photo.length));
    const [was, now] = photos.map((photo) => Buffer.concat([photo, Buffer.alloc(size - photo.length)]));
    if (was === undefined || now === undefined) throw new Error("no photos");
    writeFileSync(originalPath(), was);
    utimesSync(originalPath(), time, time);
    const first = await frame(id);
    const before = await bytes(first);

    replace(now);
    utimesSync(originalPath(), time, time);
    const stats = statSync(originalPath());
    expect([stats.size, stats.mtimeMs]).toEqual([size, time.getTime()]);
    const etag = first.headers.get("etag") ?? "";
    const after = await bytes(
      await request(`/api/selects/${id}/frame?width=720`, { headers: { "if-none-match": etag } }),
    );

    expect(after.equals(before)).toBe(false);
    app = appFor();
    expect(after.equals(await bytes(await frame(id)))).toBe(true);
  });

  test.each<[string, (id: string) => unknown]>([
    [
      "its location was hidden",
      (id) => send("PUT", `/api/selects/${id}/capture`, { edits: {}, locationHidden: true }),
    ],
    ["a privacy zone was added", (id) => send("POST", "/api/zones", { selectId: id, radiusMetres: 500 })],
    [
      "its capture data was edited",
      (id) => send("PUT", `/api/selects/${id}/capture`, { edits: { iso: 800 }, locationHidden: false }),
    ],
    ["the frame settings changed", () => putSettings(custom)],
    [
      "a font was added",
      () => {
        mkdirSync(join(dataDir, "fonts"));
        copyFileSync(
          join(FONTS_DIR, "space-mono/SpaceMono-Regular.ttf"),
          join(dataDir, "fonts", "House.ttf"),
        );
      },
    ],
    ["the original changed", () => copyFileSync(fixtures.landscape, originalPath())],
  ])("is the new frame once %s", async (_, change) => {
    const id = await addSelect("portrait");
    const before = await bytes(await frame(id));

    await change(id);
    const after = await bytes(await frame(id));

    expect(after.equals(before)).toBe(false);
    app = appFor();
    expect(after.equals(await bytes(await frame(id)))).toBe(true);
  });

  test("is still kept after many previews of unsaved settings, which are not", async () => {
    const id = await addSelect("portrait");
    await bytes(await frame(id));
    const previews = Array.from({ length: 10 }, (_, i) => `width=720&border=${i}`);
    for (const query of [...previews, "width=720&fields="]) await bytes(await frame(id, query));
    expect(renders).toBe(12);

    await bytes(await frame(id));
    expect(renders).toBe(12);
    for (const query of ["width=720&border=9", "width=720&fields="]) await bytes(await frame(id, query));
    expect(renders).toBe(14);
  });

  test("is rendered again at a larger size", async () => {
    const id = await addSelect("portrait");
    for (const query of ["width=721", "", "width=721", ""]) await bytes(await frame(id, query));

    expect(renders).toBe(4);
  });

  test("is rendered again when the original changed during the first render", async () => {
    const id = await addSelect("portrait");
    const pending = frame(id);
    // The render has started by the next turn of the event loop, and takes many more.
    await new Promise((resolve) => setImmediate(resolve));
    utimesSync(originalPath(), new Date(0), new Date(0));
    expect((await pending).headers.get("etag")).toBeNull();

    await bytes(await frame(id));
    expect(renders).toBe(2);
  });

  test("is gone with its select", async () => {
    const id = await addSelect("portrait");
    await bytes(await frame(id));
    await request(`/api/selects/${id}`, { method: "DELETE" });

    expect((await frame(id)).status).toBe(404);
  });
});
