import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { type Bucket, BucketError, createBucket } from "./bucket";
import { createCaptionStore } from "./caption-store";
import { createCaptures } from "./capture";
import { createFakeClock, type FakeClock } from "./clock";
import { BucketSettings, type InstagramMode } from "./config";
import { openDatabase } from "./db";
import { createFakeBucket, FAKE_BUCKET_KEYS, type FakeBucket } from "./fake-bucket";
import { createFakeInstagram, type FakeInstagram } from "./fake-instagram";
import { type FixtureName, generateFixtures, makePhoto } from "./fixtures";
import { createFrameOnceRenderer } from "./frame-once";
import { createGallery } from "./gallery";
import { createInstagramApi } from "./instagram";
import { createInstagramAccount } from "./instagram-account";
import { createLibrary, type Library } from "./library";
import { migrations } from "./migrations";
import { createPublisher } from "./publisher";
import { createSettings } from "./settings";
import { createZones } from "./zones";

const TOKEN = "IGfake-gallery-token-0001";

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
/** A photo larger than the gallery image, 3000 × 2000, with full EXIF and GPS. */
let large: string;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-gallery-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
  large = join(fixtureDir, "large.jpg");
  writeFileSync(
    large,
    await makePhoto({
      scene: 2,
      width: 3000,
      height: 2000,
      format: "jpeg",
      exif: {
        make: "Fixture Optics",
        model: "FX-3",
        lens: "Fixture 85mm F1.8",
        capturedAt: "2025:03:04 05:06:07",
        latitude: -20.5,
        longitude: -120.75,
      },
    }),
  );
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
let clock: FakeClock;
let instagram: FakeInstagram;
let fakeBucket: FakeBucket;
let library: Library;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-gallery-"));
  db = openDatabase(dataDir, migrations);
  db.run("PRAGMA synchronous = OFF");
  clock = createFakeClock();
  instagram = createFakeInstagram({ clock });
  fakeBucket = createFakeBucket();
  library = createLibrary({ db, dataDir });
});
afterEach(async () => {
  await instagram.stop();
  await fakeBucket.stop();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const TEMPLATES = {
  caption: "{coordinates}\n{camera} · {lens}\n\n{hashtags}",
  altText: "Photograph[ with {camera}]",
  hashtagSets: [{ name: "Film", tags: ["#film"] }],
};

/** A publisher and its gallery against the fakes, with the gallery switch on unless told otherwise. */
function setup(
  options: {
    publicBaseUrl?: string | null;
    gallery?: boolean;
    mode?: InstagramMode;
    wrapBucket?: (bucket: Bucket) => Bucket;
    /** How long one bucket request may take. */
    timeoutMs?: number;
    /** Whether the gallery hears of posts as they are published: not when Selects stops first. */
    told?: boolean;
  } = {},
) {
  const mode = options.mode ?? "fake";
  const zones = createZones(db);
  const captures = createCaptures({ db, library, zones });
  const settings = createSettings(db);
  const captionStore = createCaptionStore(db);
  captionStore.setTemplates(TEMPLATES);
  const api = createInstagramApi({ baseUrl: instagram.url });
  const account = createInstagramAccount({ db, api, clock, mode });
  const publicBaseUrl =
    options.publicBaseUrl === null ? undefined : (options.publicBaseUrl ?? fakeBucket.publicBaseUrl);
  const plain = createBucket(
    new BucketSettings(fakeBucket.endpoint, fakeBucket.name, "auto", publicBaseUrl, FAKE_BUCKET_KEYS),
    { timeoutMs: options.timeoutMs },
  );
  const bucket = options.wrapBucket?.(plain) ?? plain;
  const gallery = createGallery({ db, library, captures, zones, settings, bucket, mode, clock });
  const publisher = createPublisher({
    db,
    dataDir,
    library,
    captures,
    renderer: createFrameOnceRenderer({ dataDir }),
    settings,
    captionStore,
    account,
    api,
    bucket,
    clock,
    mode,
    random: () => 0,
    galleryWanted: gallery.wanted,
    onPublished: options.told === false ? () => {} : gallery.published,
  });
  if (options.gallery !== false && gallery.availability().available) gallery.setEnabled(true);
  return { publisher, gallery, captures, zones, settings, account, captionStore };
}

async function connect(account: ReturnType<typeof setup>["account"]) {
  instagram.addAccount(TOKEN, { userId: "1784140002", username: "selects_gallery" });
  await account.connect(TOKEN);
}

async function addFile(path: string): Promise<string> {
  const copy = join(dataDir, `incoming-${basename(path)}`);
  copyFileSync(path, copy);
  const result = await library.addUpload(copy, { fileName: basename(path), alreadyPosted: false });
  if (result.status !== "added") throw new Error(`could not add ${path}`);
  return result.select.id;
}

const addSelect = (name: FixtureName) => addFile(fixtures[name]);

/** Posts a select now and waits for its gallery output. */
async function postNow(parts: ReturnType<typeof setup>, selectId: string) {
  const result = await parts.publisher.publish({ selectIds: [selectId], dryRun: false });
  if (result.status !== "started") throw new Error(`publish was ${result.status}`);
  const post = await result.done;
  await parts.gallery.settled();
  return post;
}

type Manifest = {
  version: number;
  posts: {
    id: string;
    postedAt: string;
    permalink: string | null;
    caption: string;
    altText: string;
    images: {
      clean: { url: string; width: number; height: number };
      framed: { url: string; width: number; height: number } | null;
    };
    capture: Record<string, string | number | null>;
    location: { latitude: number; longitude: number } | null;
  }[];
};

function manifest(): Manifest | undefined {
  const object = fakeBucket.objects.get("posts.json");
  return object === undefined ? undefined : JSON.parse(new TextDecoder().decode(object.bytes));
}

/** The bucket key of a public URL. */
const keyOf = (url: string) => url.slice(`${fakeBucket.publicBaseUrl}/`.length);

describe("gallery output", () => {
  test("with the switch on and a public base URL, a post writes a clean 2048 px image and a manifest entry", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);

    const post = await postNow(parts, id);

    const written = manifest();
    expect(written?.version).toBe(1);
    expect(written?.posts).toHaveLength(1);
    const [entry] = written?.posts ?? [];
    expect(entry?.id).toBe(post.id);
    expect(entry?.permalink).toBe(post.permalink);
    expect(entry?.caption).toBe(post.caption);
    const clean = fakeBucket.objects.get(keyOf(entry?.images.clean.url ?? ""));
    const meta = await sharp(clean?.bytes).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 2048, 1365]);
    expect([entry?.images.clean.width, entry?.images.clean.height]).toEqual([2048, 1365]);
    // The framed image Instagram was given stays, and is listed too.
    expect(fakeBucket.objects.has(keyOf(entry?.images.framed?.url ?? ""))).toBe(true);
  });
});

/** The markers of a JPEG's segments before its image data, such as 0xe0 for APP0. */
function jpegMarkers(jpeg: Uint8Array): number[] {
  const markers: number[] = [];
  let at = 2;
  while (at + 4 <= jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1] ?? 0;
    markers.push(marker);
    if (marker === 0xda) break; // start of scan: image data follows
    at += 2 + (((jpeg[at + 2] ?? 0) << 8) | (jpeg[at + 3] ?? 0));
  }
  return markers;
}

/** The clean image a post wrote, from the bucket. */
function cleanOf(written: Manifest | undefined, index = 0) {
  const url = written?.posts[index]?.images.clean.url ?? "";
  return { key: keyOf(url), object: fakeBucket.objects.get(keyOf(url)) };
}

describe("the clean image", () => {
  test("carries no embedded metadata and no original file name", async () => {
    const parts = setup();
    await connect(parts.account);
    // The portrait carries a full EXIF block with GPS.
    const id = await addSelect("portrait");

    await postNow(parts, id);

    const { key, object } = cleanOf(manifest());
    const jpeg = object?.bytes ?? new Uint8Array();
    const meta = await sharp(jpeg).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.space).toBe("srgb");
    for (const field of ["exif", "xmp", "icc", "iptc", "orientation", "comments"] as const) {
      expect(meta[field]).toBeUndefined();
    }
    // Nothing but the JFIF header and the image: no APP1 to APP15 (EXIF, XMP, ICC, IPTC) and no comment.
    expect(jpegMarkers(jpeg).filter((m) => (m >= 0xe1 && m <= 0xef) || m === 0xfe)).toEqual([]);
    expect(Buffer.from(jpeg).includes("Fixture Optics")).toBe(false);
    expect(key).toMatch(/^gallery\/[0-9a-f-]{36}\.jpg$/);
    expect(JSON.stringify(manifest())).not.toContain("portrait");
    expect(object?.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(object?.contentType).toBe("image/jpeg");
  });

  test("is never enlarged from a smaller original", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addSelect("portrait");

    await postNow(parts, id);

    const meta = await sharp(cleanOf(manifest()).object?.bytes).metadata();
    expect([meta.width, meta.height]).toEqual([800, 1000]);
  });

  test("is upright for an original with an orientation tag", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addSelect("rotated");

    await postNow(parts, id);

    const meta = await sharp(cleanOf(manifest()).object?.bytes).metadata();
    expect([meta.width, meta.height]).toEqual([800, 1000]);
  });

  test("keeps the colors of wide-gamut and 16-bit originals", async () => {
    const sixteenBit = join(fixtureDir, "sixteen-bit-p3.png");
    await sharp(fixtures.landscape).toColourspace("rgb16").withIccProfile("p3").png().toFile(sixteenBit);
    const parts = setup();
    await connect(parts.account);
    const ids = [await addSelect("landscape"), await addSelect("wideGamut"), await addFile(sixteenBit)];

    for (const id of ids) await postNow(parts, id);

    // Newest first: the 16-bit one, the wide-gamut one, then the sRGB one.
    const [sixteen, wide, srgb] = await Promise.all(
      [0, 1, 2].map(async (index) =>
        sharp(cleanOf(manifest(), index).object?.bytes).raw().toBuffer({ resolveWithObject: true }),
      ),
    );
    const difference = (a: Buffer, b: Buffer) => {
      let sum = 0;
      for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
      return sum / a.length;
    };
    expect(wide?.info.width).toBe(srgb?.info.width);
    // Read as if they were sRGB, these differ by about 5 on average; converted, by rounding and JPEG noise.
    expect(difference(srgb?.data ?? Buffer.alloc(0), wide?.data ?? Buffer.alloc(0))).toBeLessThan(2);
    expect(difference(srgb?.data ?? Buffer.alloc(0), sixteen?.data ?? Buffer.alloc(0))).toBeLessThan(2);
  });
});

/** Every field path in a value, with its JSON type: `posts[].images.clean.url` is a string. */
function shapeOf(value: unknown, path = "", into = new Map<string, Set<string>>()) {
  const add = (type: string) => {
    if (path !== "") into.set(path, (into.get(path) ?? new Set()).add(type));
  };
  if (Array.isArray(value)) {
    add("array");
    for (const item of value) shapeOf(item, `${path}[]`, into);
  } else if (value !== null && typeof value === "object") {
    add("object");
    for (const [key, item] of Object.entries(value))
      shapeOf(item, path === "" ? key : `${path}.${key}`, into);
  } else {
    add(value === null ? "null" : typeof value);
  }
  return into;
}

/** The fields docs/manifest.md lists, with the types it allows each: rows like "| `version` | number | … |". */
function documentedShape() {
  const doc = readFileSync(join(import.meta.dir, "../../docs/manifest.md"), "utf8");
  const fields = new Map<string, Set<string>>();
  for (const [, path, types] of doc.matchAll(/^\| `([^`]+)` \| ([a-z ,]+?) \|/gm)) {
    fields.set(path ?? "", new Set((types ?? "").split(/\s*(?:,|or)\s*/).filter(Boolean)));
  }
  return fields;
}

/** A zone around the large fixture's location, as a privacy zone added in Settings would be. */
const zoneAroundLarge = { latitude: -20.5, longitude: -120.75, radiusMetres: 1000 };

describe("the manifest", () => {
  test("has the shape docs/manifest.md documents, every field listed and no other", async () => {
    const parts = setup();
    await connect(parts.account);
    // One entry with every field, one with nulls where a select lacks a field or its location.
    await postNow(parts, await addFile(large));
    await postNow(parts, await addSelect("noExif"));

    const documented = documentedShape();
    const written = shapeOf(manifest());
    expect([...written.keys()].sort()).toEqual([...documented.keys()].sort());
    for (const [path, types] of written) {
      for (const type of types)
        expect(`${path}: ${[...(documented.get(path) ?? [])].join(", ")}`).toContain(type);
    }
  });

  test("holds no coordinates, in any field, for a select whose location is hidden", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    parts.captures.save(id, { edits: {}, locationHidden: true });

    await postNow(parts, id);

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.location).toBeNull();
    const text = new TextDecoder().decode(fakeBucket.objects.get("posts.json")?.bytes);
    for (const printed of ["20.5", "120.75", "20°30'00\"S", "120°45'00\"W"])
      expect(text).not.toContain(printed);
  });

  test("lists a select's coordinates, in its caption too, while they may be published", async () => {
    const parts = setup();
    await connect(parts.account);

    await postNow(parts, await addFile(large));

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.location).toEqual({ latitude: -20.5, longitude: -120.75 });
    expect(entry?.caption).toBe(`20°30'00"S 120°45'00"W\nFixture Optics FX-3 · Fixture 85mm F1.8\n\n#film`);
  });

  test("is rewritten without a location hidden after the post, caption included, on the next run", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    await postNow(parts, id);

    const frame = keyOf(manifest()?.posts[0]?.images.framed?.url ?? "");
    expect(fakeBucket.objects.has(frame)).toBe(true);

    parts.captures.save(id, { edits: {}, locationHidden: true });
    await parts.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.location).toBeNull();
    expect(entry?.caption).toBe("Fixture Optics FX-3 · Fixture 85mm F1.8\n\n#film");
    const text = new TextDecoder().decode(fakeBucket.objects.get("posts.json")?.bytes);
    for (const printed of ["20.5", "120.75", "20°30'"]) expect(text).not.toContain(printed);
    // The framed image prints the coordinates: it leaves the manifest, then the bucket.
    expect(entry?.images.framed).toBeNull();
    expect(fakeBucket.objects.has(frame)).toBe(false);
    expect(fakeBucket.objects.has(keyOf(entry?.images.clean.url ?? ""))).toBe(true);
  });

  test("is rewritten without a location inside a privacy zone added after the post", async () => {
    const parts = setup();
    await connect(parts.account);
    await postNow(parts, await addFile(large));
    const frame = keyOf(manifest()?.posts[0]?.images.framed?.url ?? "");

    parts.zones.add(zoneAroundLarge);
    await parts.gallery.runDue();

    expect(manifest()?.posts[0]?.location).toBeNull();
    expect(manifest()?.posts[0]?.caption).not.toContain("20°30'");
    expect(manifest()?.posts[0]?.images.framed).toBeNull();
    expect(fakeBucket.objects.has(frame)).toBe(false);
  });

  test("is rewritten without a location, or the framed image, once the select is deleted", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    await postNow(parts, id);
    const frame = keyOf(manifest()?.posts[0]?.images.framed?.url ?? "");

    library.remove(id);
    await parts.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.location).toBeNull();
    expect(entry?.caption).not.toContain("20°30'");
    expect(entry?.images.framed).toBeNull();
    expect(fakeBucket.objects.has(frame)).toBe(false);
  });

  test("keeps the framed image of a post that had no coordinates to withhold", async () => {
    const parts = setup();
    await connect(parts.account);
    await postNow(parts, await addSelect("noExif"));

    await parts.gallery.runDue();

    const framed = manifest()?.posts[0]?.images.framed;
    expect(framed).not.toBeNull();
    expect(fakeBucket.objects.has(keyOf(framed?.url ?? ""))).toBe(true);
  });

  test("lists a location to four decimal places, as the frame prints it", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    parts.captures.save(id, {
      edits: { coordinates: { latitude: -20.123456789, longitude: -120.987654321 } },
      locationHidden: false,
    });

    await postNow(parts, id);

    expect(manifest()?.posts[0]?.location).toEqual({ latitude: -20.1235, longitude: -120.9877 });
  });

  test("keeps the capture data a post was published with, whatever is edited later", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    await postNow(parts, id);

    parts.captures.save(id, { edits: { camera: "Edited Camera" }, locationHidden: false });
    await parts.gallery.runDue();

    expect(manifest()?.posts[0]?.capture.camera).toBe("Fixture Optics FX-3");
  });
});

const objectKeys = () => [...fakeBucket.objects.keys()].sort();
const manifestWrites = () =>
  fakeBucket.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/posts.json")).length;

describe("the gallery switch", () => {
  test("off, as it is by default, deletes the framed image once published and writes nothing else", async () => {
    const parts = setup({ gallery: false });
    await connect(parts.account);
    expect(parts.gallery.view().enabled).toBe(false);

    const post = await postNow(parts, await addSelect("portrait"));

    expect(post.state).toBe("published");
    expect(objectKeys()).toEqual([]);
    expect(fakeBucket.requests.some((r) => r.path.endsWith("/posts.json"))).toBe(false);
  });

  test("turned off later stops new posts writing to the gallery, and leaves earlier ones listed", async () => {
    const parts = setup();
    await connect(parts.account);
    const first = await postNow(parts, await addSelect("portrait"));

    parts.gallery.setEnabled(false);
    await postNow(parts, await addSelect("square"));
    await parts.gallery.runDue();

    expect(manifest()?.posts.map((p) => p.id)).toEqual([first.id]);
    // The first post's two images, and the manifest: the second post's frame is gone.
    expect(objectKeys()).toHaveLength(3);
  });

  test("is unavailable without a public base URL, saying why, and cannot be turned on", async () => {
    const parts = setup({ publicBaseUrl: null });
    await connect(parts.account);

    const availability = parts.gallery.availability();
    expect(availability.available).toBe(false);
    expect(availability.available ? "" : availability.reason).toContain("public base URL");
    expect(parts.gallery.setEnabled(true).ok).toBe(false);
    expect(parts.gallery.view().enabled).toBe(false);

    await postNow(parts, await addSelect("portrait"));
    expect(objectKeys()).toEqual([]);
  });
});

describe("remove from gallery", () => {
  test("deletes the post's public images and its manifest entry, and leaves the select posted", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addSelect("portrait");
    const post = await postNow(parts, id);
    const other = await postNow(parts, await addSelect("square"));
    const instagramRequests = instagram.requests.length;

    expect(parts.gallery.remove(post.id)).toBe("removing");
    await parts.gallery.settled();

    expect(manifest()?.posts.map((p) => p.id)).toEqual([other.id]);
    const left = manifest()?.posts[0];
    expect(objectKeys()).toEqual(
      ["posts.json", keyOf(left?.images.clean.url ?? ""), keyOf(left?.images.framed?.url ?? "")].sort(),
    );
    expect(parts.publisher.post(post.id)?.state).toBe("published");
    expect(library.get(id)?.inPool).toBe(false);
    expect(instagram.requests.length).toBe(instagramRequests);
    expect(parts.gallery.view().posts.find((p) => p.postId === post.id)?.state).toBe("removed");
  });

  test("works while the bucket is failing, finishing once it answers again", async () => {
    const parts = setup();
    await connect(parts.account);
    const post = await postNow(parts, await addSelect("portrait"));
    const listed = manifest()?.posts[0];

    fakeBucket.failNext(1000);
    parts.gallery.remove(post.id);
    await parts.gallery.settled();
    expect(parts.gallery.view().posts[0]?.state).toBe("removing");
    // The manifest could not be rewritten, so the images it lists are still there.
    expect(manifest()?.posts).toHaveLength(1);
    expect(fakeBucket.objects.has(keyOf(listed?.images.clean.url ?? ""))).toBe(true);

    fakeBucket.failNext(0);
    clock.advance(60 * 60 * 1000);
    await parts.gallery.runDue();
    await parts.publisher.runDue();

    expect(manifest()?.posts).toEqual([]);
    expect(objectKeys()).toEqual(["posts.json"]);
    expect(parts.gallery.view().posts[0]?.state).toBe("removed");
  });

  test("deletes images that fail to delete later, through the cleanup record", async () => {
    let deletesFail = true;
    const parts = setup({
      wrapBucket: (bucket) => ({
        ...bucket,
        delete: async (key) => {
          if (deletesFail) throw new BucketError("The bucket refused to delete the object.");
          return bucket.delete(key);
        },
      }),
    });
    await connect(parts.account);
    const post = await postNow(parts, await addSelect("portrait"));

    parts.gallery.remove(post.id);
    await parts.gallery.settled();
    expect(manifest()?.posts).toEqual([]);
    expect(objectKeys()).toHaveLength(3);

    deletesFail = false;
    await parts.publisher.runDue();
    expect(objectKeys()).toEqual(["posts.json"]);
  });

  test("never forgets an image when recording it for deletion fails", async () => {
    const parts = setup();
    await connect(parts.account);
    const post = await postNow(parts, await addSelect("portrait"));

    // The cleanup record cannot be written, as a full disk would refuse it.
    db.run(
      "CREATE TEMP TRIGGER refuse_cleanup BEFORE INSERT ON bucket_cleanup BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    parts.gallery.remove(post.id);
    await parts.gallery.settled();
    expect(parts.gallery.view().posts[0]?.state).toBe("removing");

    db.run("DROP TRIGGER refuse_cleanup");
    await parts.gallery.runDue();
    await parts.publisher.runDue();

    expect(objectKeys()).toEqual(["posts.json"]);
    expect(parts.gallery.view().posts[0]?.state).toBe("removed");
  });

  test("twice, or of a post not in the gallery, changes nothing more", async () => {
    const parts = setup();
    await connect(parts.account);
    const post = await postNow(parts, await addSelect("portrait"));

    parts.gallery.remove(post.id);
    parts.gallery.remove(post.id);
    await parts.gallery.settled();

    expect(manifest()?.posts).toEqual([]);
    expect(parts.gallery.remove("no-such-post")).toBe("not-found");
  });
});

/** A bucket whose object uploads fail while `failing.on` is set, for keys that `failing.match`. */
function failingObjects(failing: { on: boolean; match: (key: string) => boolean }) {
  return (bucket: Bucket): Bucket => ({
    ...bucket,
    putObject: async (key, ...rest) => {
      if (failing.on && failing.match(key)) throw new BucketError("The bucket refused to store the object.");
      return bucket.putObject(key, ...rest);
    },
  });
}

describe("gallery output that fails", () => {
  test("never fails, undoes or repeats the post, and is retried on its own", async () => {
    const failing = { on: true, match: (key: string) => key.startsWith("gallery/") };
    const parts = setup({ wrapBucket: failingObjects(failing) });
    await connect(parts.account);
    const id = await addSelect("portrait");

    const post = await postNow(parts, id);

    expect(post.state).toBe("published");
    expect(post.error).toBeNull();
    expect(library.get(id)?.inPool).toBe(false);
    const [state] = parts.gallery.view().posts;
    expect(state?.state).toBe("writing");
    expect(state?.error).toBe("The bucket refused to store the object.");
    expect(manifest()?.posts ?? []).toEqual([]);

    failing.on = false;
    // Not before its wait is over.
    await parts.gallery.runDue();
    expect(manifest()?.posts ?? []).toEqual([]);
    clock.advance(60 * 1000);
    await parts.gallery.runDue();
    await parts.publisher.runDue();

    expect(manifest()?.posts.map((p) => p.id)).toEqual([post.id]);
    expect(parts.gallery.view().posts[0]).toMatchObject({ state: "listed", error: null });
    expect(instagram.media).toHaveLength(1);
    expect(parts.publisher.post(post.id)?.state).toBe("published");
  });

  test("never records or shows a link to the bucket in its error", async () => {
    const parts = setup({ wrapBucket: failingObjects({ on: true, match: () => true }) });
    await connect(parts.account);

    await postNow(parts, await addSelect("portrait"));

    expect(JSON.stringify(parts.gallery.view())).not.toContain("X-Amz");
    const stored = db.query<{ error: string | null }, []>("SELECT error FROM gallery_posts").all();
    expect(stored.map((row) => row.error)).toEqual(["The bucket refused to store the object."]);
  });
});

describe("a stop part way", () => {
  test("between storing the images and the manifest lists the post on the next run after the restart", async () => {
    const failing = { on: true, match: (key: string) => key === "posts.json" };
    const before = setup({ wrapBucket: failingObjects(failing) });
    await connect(before.account);
    const post = await postNow(before, await addSelect("portrait"));
    expect(manifest()).toBeUndefined();

    // Restarted: a new gallery over the same database.
    failing.on = false;
    const after = setup();
    await after.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.id).toBe(post.id);
    expect(fakeBucket.objects.has(keyOf(entry?.images.clean.url ?? ""))).toBe(true);
  });

  test("after a post is recorded as published and before the gallery takes it in, takes it in after the restart", async () => {
    const before = setup({ told: false });
    await connect(before.account);
    const post = await postNow(before, await addSelect("portrait"));
    await before.publisher.runDue();

    // Restarted: frame cleanup runs, then the gallery.
    const after = setup();
    await after.publisher.runDue();
    after.gallery.recover();
    await after.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.id).toBe(post.id);
    expect(fakeBucket.objects.has(keyOf(entry?.images.framed?.url ?? ""))).toBe(true);
    expect(fakeBucket.objects.has(keyOf(entry?.images.clean.url ?? ""))).toBe(true);
  });

  test("a post the gallery failed to take in is taken in on a later run, its frame kept meanwhile", async () => {
    const parts = setup();
    await connect(parts.account);
    db.run(
      "CREATE TEMP TRIGGER refuse_gallery BEFORE INSERT ON gallery_posts BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const post = await postNow(parts, await addSelect("portrait"));
    await parts.publisher.runDue();
    expect(objectKeys().filter((key) => key.startsWith("frames/"))).toHaveLength(1);

    db.run("DROP TRIGGER refuse_gallery");
    await parts.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.id).toBe(post.id);
    expect(fakeBucket.objects.has(keyOf(entry?.images.framed?.url ?? ""))).toBe(true);
  });

  test("after storing the clean image but before recording it stores it again under the same key", async () => {
    // The image lands, and the answer is lost.
    let lose = true;
    const parts = setup({
      wrapBucket: (bucket) => ({
        ...bucket,
        putObject: async (key, ...rest) => {
          await bucket.putObject(key, ...rest);
          if (lose && key.startsWith("gallery/")) throw new BucketError("The bucket did not answer in time.");
        },
      }),
    });
    await connect(parts.account);
    await postNow(parts, await addSelect("portrait"));

    lose = false;
    clock.advance(60 * 1000);
    await parts.gallery.runDue();

    const gallery = objectKeys().filter((key) => key.startsWith("gallery/"));
    expect(gallery).toHaveLength(1);
    expect(keyOf(manifest()?.posts[0]?.images.clean.url ?? "")).toBe(gallery[0] ?? "missing");
  });
});

describe("the public base URL", () => {
  test("changed moves every entry's URLs on the next run after the restart", async () => {
    const before = setup();
    await connect(before.account);
    await postNow(before, await addFile(large));
    const listed = manifest()?.posts[0];

    // Restarted with another public base URL for the same bucket.
    const after = setup({ publicBaseUrl: "https://cdn.invalid/moved" });
    await after.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.images.clean.url).toBe(
      `https://cdn.invalid/moved/${keyOf(listed?.images.clean.url ?? "")}`,
    );
    expect(entry?.images.framed?.url).toBe(
      `https://cdn.invalid/moved/${keyOf(listed?.images.framed?.url ?? "")}`,
    );
  });
});

describe("run without a public base URL after having had one", () => {
  test("the public manifest still loses a location hidden since, its framed image, and a post removed", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addFile(large);
    const hidden = await postNow(before, id);
    const removed = await postNow(before, await addSelect("square"));
    expect(manifest()?.posts).toHaveLength(2);
    const frame = keyOf(manifest()?.posts.find((p) => p.id === hidden.id)?.images.framed?.url ?? "");
    expect(fakeBucket.objects.has(frame)).toBe(true);

    // The same bucket and database, started again with no public base URL.
    const after = setup({ publicBaseUrl: null });
    after.captures.save(id, { edits: {}, locationHidden: true });
    after.gallery.remove(removed.id);
    await after.gallery.runDue();
    await after.gallery.settled();

    const posts = manifest()?.posts ?? [];
    expect(posts.map((p) => p.id)).toEqual([hidden.id]);
    expect(posts[0]?.location).toBeNull();
    expect(posts[0]?.images.framed).toBeNull();
    expect(JSON.stringify(posts)).not.toContain("20°");
    expect(fakeBucket.objects.has(frame)).toBe(false);
    // Still at the address it was public under.
    expect(posts[0]?.images.clean.url).toStartWith(`${fakeBucket.publicBaseUrl}/`);
  });
});

describe("a fake-mode restart", () => {
  test("writes again what the in-memory bucket lost, so the manifest never lists a missing file", async () => {
    const before = setup();
    await connect(before.account);
    const kept = await postNow(before, await addSelect("portrait"));
    const removed = await postNow(before, await addSelect("square"));
    fakeBucket.failNext(1000);
    before.gallery.remove(removed.id);
    await before.gallery.settled();
    fakeBucket.failNext(0);

    // Restarted in fake mode: the fake bucket starts empty.
    fakeBucket.objects.clear();
    const after = setup();
    after.gallery.recover({ bucketEmptied: true });
    await after.gallery.runDue();

    const written = manifest();
    expect(written?.posts.map((p) => p.id)).toEqual([kept.id]);
    for (const post of written?.posts ?? []) {
      expect(fakeBucket.objects.has(keyOf(post.images.clean.url))).toBe(true);
      // The framed image was lost with the bucket, and is never rendered again.
      expect(post.images.framed).toBeNull();
    }
    expect(after.gallery.view().posts.map((p) => [p.postId, p.state])).toEqual([
      [removed.id, "removed"],
      [kept.id, "listed"],
    ]);
  });
});

describe("modes", () => {
  test("a post made in fake mode never has gallery files written to or deleted from another mode's bucket", async () => {
    const fake = setup();
    await connect(fake.account);
    const post = await postNow(fake, await addSelect("portrait"));
    const requests = fakeBucket.requests.length;

    // Restarted in live mode, against a bucket that stands in for the live one.
    const live = setup({ mode: "live" });
    await live.gallery.runDue();
    expect(live.gallery.remove(post.id)).toBe("other-mode");
    await live.gallery.settled();

    expect(fakeBucket.requests.length).toBe(requests);
  });
});

describe("manifest writes", () => {
  test("keep entries newest first in a stable order, and are not repeated when nothing changed", async () => {
    const parts = setup();
    await connect(parts.account);
    const first = await postNow(parts, await addSelect("portrait"));
    clock.advance(60 * 1000);
    const second = await postNow(parts, await addSelect("square"));
    const writes = manifestWrites();

    await parts.gallery.runDue();
    await parts.gallery.runDue();

    expect(manifest()?.posts.map((p) => p.id)).toEqual([second.id, first.id]);
    expect(manifestWrites()).toBe(writes);
  });

  test("list a post once however often it is reported published", async () => {
    const parts = setup();
    await connect(parts.account);
    const post = await postNow(parts, await addSelect("portrait"));

    parts.gallery.published(post.id);
    parts.gallery.published(post.id);
    await parts.gallery.settled();

    expect(manifest()?.posts.map((p) => p.id)).toEqual([post.id]);
    expect(objectKeys().filter((key) => key.startsWith("gallery/"))).toHaveLength(1);
  });

  test("that time out and land late never delete the manifest, and a stale one is replaced", async () => {
    const parts = setup({ timeoutMs: 150 });
    await connect(parts.account);
    const id = await addFile(large);
    await postNow(parts, id);

    // A write of the manifest without the location is given up on, and is still on its way.
    parts.captures.save(id, { edits: {}, locationHidden: true });
    fakeBucket.slow(500);
    await parts.gallery.runDue();
    expect(parts.gallery.view().manifestError).toContain("did not answer in time");
    fakeBucket.slow(0);
    // Meanwhile the location is shown again, and that manifest is stored at once.
    parts.captures.save(id, { edits: {}, locationHidden: false });
    await parts.gallery.runDue();
    expect(manifest()?.posts[0]?.location).not.toBeNull();

    // The stale one lands over it, then is replaced. Waited for, not timed: the late write has
    // landed once the slowed request is answered, and its replacement once the gallery settles.
    const lateWrites = () =>
      fakeBucket.requests.filter((r) => r.method === "PUT" && r.path.endsWith("posts.json")).length;
    const before = lateWrites();
    for (let waited = 0; waited < 10_000 && lateWrites() <= before; waited += 25) await Bun.sleep(25);
    await Bun.sleep(100);
    await parts.gallery.settled();

    expect(fakeBucket.objects.has("posts.json")).toBe(true);
    expect(manifest()?.posts[0]?.location).toEqual({ latitude: -20.5, longitude: -120.75 });
  });

  test("wait behind no failure backoff once what the manifest should hold changes", async () => {
    const failing = { on: true, match: (key: string) => key === "posts.json" };
    const parts = setup({ wrapBucket: failingObjects(failing) });
    await connect(parts.account);
    const id = await addFile(large);
    await parts.gallery.runDue();
    // Three failures put the manifest's next write fifteen minutes away.
    await postNow(parts, id);
    for (const wait of [1, 5]) {
      clock.advance(wait * 60 * 1000);
      await parts.gallery.runDue();
    }
    expect(manifest()).toBeUndefined();
    // The bucket answers again, and the location is hidden.
    failing.on = false;
    parts.captures.save(id, { edits: {}, locationHidden: true });

    await parts.gallery.runDue();

    expect(manifest()?.posts[0]?.id).toBeDefined();
    expect(manifest()?.posts[0]?.location).toBeNull();
  });

  test("write nothing to a bucket whose gallery was never used", async () => {
    const parts = setup();
    await parts.gallery.runDue();
    expect(fakeBucket.requests).toEqual([]);
  });
});

describe("a withdrawal from the manifest", () => {
  type Put = (write: "manifest" | "image", store: () => Promise<void>, landed: () => void) => Promise<void>;
  let writes: string[];
  let put: Put | undefined;

  const start = () =>
    setup({
      wrapBucket: (bucket) => ({
        ...bucket,
        putObject: (key, body, headers, landedLate) => {
          const write = key === "posts.json" ? "manifest" : "image";
          writes.push(write);
          const store = () => bucket.putObject(key, body, headers);
          return put?.(write, store, () => void landedLate?.()) ?? store();
        },
      }),
    });
  const refuse = (refused: string): Put => {
    return async (write, store) => {
      if (write === refused) throw new BucketError("The bucket refused to store the object.");
      await store();
    };
  };
  const once = (at: string, act: () => unknown): Put => {
    let done = false;
    return async (write, store) => {
      if (write === at && !done) {
        done = true;
        await act();
      }
      await store();
    };
  };
  const hide = (parts: ReturnType<typeof setup>, id: string, locationHidden = true) =>
    parts.gallery.withholding(id, () => parts.captures.save(id, { edits: {}, locationHidden }));

  /** A post listed with its location, and others whose images wait to be written. */
  async function waiting({ images, framed = true }: { images: FixtureName[]; framed?: boolean }) {
    writes = [];
    put = undefined;
    const parts = start();
    await connect(parts.account);
    const id = await addFile(large);
    const shown = await postNow(parts, id);
    if (!framed) db.query("UPDATE gallery_posts SET frame_key = NULL").run();
    await parts.gallery.runDue();
    put = refuse("image");
    const posts = [];
    for (const name of images) {
      clock.advance(1);
      posts.push(await postNow(parts, await addSelect(name)));
    }
    put = undefined;
    clock.advance(60 * 60 * 1000);
    writes = [];
    const location = () => manifest()?.posts.find((post) => post.id === shown.id)?.location;
    expect(location()).not.toBeNull();
    return { parts, id, posts, location };
  }
  const run = async (parts: ReturnType<typeof setup>) => {
    writes = [];
    await parts.gallery.runDue();
    await parts.gallery.settled();
    return writes;
  };

  for (const framed of [true, false]) {
    test(`is stored before any waiting image, for a post ${framed ? "with" : "without"} a framed image`, async () => {
      const { parts, id, location } = await waiting({ images: ["portrait", "square"], framed });

      hide(parts, id);

      expect(await run(parts)).toEqual(["manifest", "image", "image", "manifest"]);
      expect(location()).toBeNull();
    });
  }

  test("that fails just before the timer's next run is tried again by it", async () => {
    const { parts, id, location } = await waiting({ images: [] });
    put = refuse("manifest");
    hide(parts, id);
    await run(parts);
    expect(location()).not.toBeNull();

    put = undefined;
    clock.advance(5);
    expect(await run(parts)).toEqual(["manifest"]);
    expect(location()).toBeNull();
  });

  test("is asked for when a deletion fails after the photo is gone from the database", async () => {
    const { parts, id, location } = await waiting({ images: [] });

    expect(() =>
      parts.gallery.withholding(id, () => {
        library.remove(id);
        throw new Error("The file could not be deleted.");
      }),
    ).toThrow("The file could not be deleted.");
    await parts.gallery.settled();

    expect(location()).toBeNull();
  });

  test("of text an older version sent unchecked is stored after a restart, before any waiting image", async () => {
    await waiting({ images: ["portrait", "square"] });
    const older = db.query<{ id: string }, []>("SELECT id FROM posts ORDER BY created_at LIMIT 1").get()?.id;
    db.query(
      `UPDATE posts SET caption = 'Low tide, 20, 120', withheld_caption = '', own_text_checked = NULL,
         capture = json_set(capture, '$[0].latitude', NULL, '$[0].longitude', NULL) WHERE id = ?`,
    ).run(older ?? "");
    const parts = start();
    const seen: unknown[] = [];
    put = async (write, store) => {
      if (write === "image") seen.push(manifest()?.posts.find((post) => post.id === older)?.caption);
      await store();
    };

    await run(parts);

    expect(seen).toEqual(["", ""]);
  });

  test("asked for during a run is stored before the next image, and a post removed then is not written", async () => {
    const { parts, id, posts, location } = await waiting({ images: ["portrait", "square", "landscape"] });
    const removed = posts[1]?.id ?? "";
    put = once("image", () => {
      hide(parts, id);
      parts.gallery.remove(removed);
    });

    expect(await run(parts)).toEqual(["image", "manifest", "image", "manifest"]);

    expect(location()).toBeNull();
    expect(parts.gallery.view().posts.find((post) => post.postId === removed)?.state).toBe("removed");
    const images = manifest()?.posts.map((post) => keyOf(post.images.clean.url)) ?? [];
    expect(images).toHaveLength(3);
    expect(objectKeys().filter((key) => key.startsWith("gallery/"))).toEqual(images.sort());
  });

  for (const during of ["manifest", "image"]) {
    test(`asked for after a restart, during the first ${during} upload, is stored before the next image`, async () => {
      const { id, location } = await waiting({ images: ["portrait", "square"], framed: false });
      const parts = start();
      const seen: unknown[] = [];
      const hiding = once(during, () => hide(parts, id));
      put = async (write, store, landed) => {
        if (write === "image") seen.push(location());
        await hiding(write, store, landed);
      };

      const order = await run(parts);

      expect(order).toEqual(
        during === "manifest"
          ? ["manifest", "manifest", "image", "image", "manifest"]
          : ["manifest", "image", "manifest", "image", "manifest"],
      );
      expect(seen.at(-1)).toBeNull();
    });
  }

  for (const during of ["manifest", "image"]) {
    test(`replaces an older manifest that lands late during the next ${during} upload before any other image`, async () => {
      const { id, location } = await waiting({ images: ["portrait", "square"], framed: false });
      const parts = start();
      let land = async () => {};
      put = async (_write, store, landed) => {
        land = async () => {
          await store();
          landed();
        };
        throw new BucketError("The bucket did not answer in time to store the object.");
      };
      db.query("UPDATE gallery_posts SET next_attempt_at = ? WHERE state = 'writing'").run(clock.now() + 1);
      await parts.gallery.runDue();
      clock.advance(60 * 1000);

      const seen: unknown[] = [];
      const landing = once(during, () => {});
      let landed = false;
      put = async (write, store, late) => {
        if (write === "image" && landed) seen.push(location());
        await landing(write, store, late);
        if (write === during && !landed) {
          landed = true;
          await land();
          expect(location()).not.toBeNull();
        }
      };
      hide(parts, id);

      expect((await run(parts)).slice(0, 4)).toEqual(
        during === "manifest"
          ? ["manifest", "manifest", "image", "image"]
          : ["manifest", "image", "manifest", "image"],
      );
      expect(seen[0]).toBeNull();
      expect(location()).toBeNull();
    });
  }

  for (const restarted of [false, true]) {
    test(`that fails${restarted ? " after a restart, with nothing hidden," : ""} is tried once a run, and holds up no post stored since`, async () => {
      const before = await waiting({ images: ["portrait", "square", "landscape"] });
      const parts = restarted ? start() : before.parts;
      const late = before.posts[2]?.id ?? "";
      const due = clock.now() + 3 * 60 * 1000;
      db.query("UPDATE gallery_posts SET next_attempt_at = ? WHERE post_id = ?").run(due, late);
      put = refuse("manifest");
      if (!restarted) hide(parts, before.id);

      expect(await run(parts)).toEqual(["manifest", "image", "image"]);
      clock.advance(30 * 1000);
      expect(await run(parts)).toEqual(["manifest"]);
      clock.advance(30 * 1000);
      expect(await run(parts)).toEqual(["manifest"]);
      clock.advance(30 * 1000);
      expect(await run(parts)).toEqual([]);
      clock.advance(30 * 1000);
      expect(await run(parts)).toEqual(["manifest"]);

      // Five minutes to wait for that manifest, but not for one with another post in it.
      put = undefined;
      clock.advance(60 * 1000);
      expect(await run(parts)).toEqual(["image", "manifest"]);
      expect(manifest()?.posts.map((post) => post.id)).toContain(late);
      expect(before.location() === null).toBe(!restarted);
    });
  }

  for (const during of ["manifest", "image"]) {
    test(`asked for during the ${during} upload is tried before the next image, though every write is refused`, async () => {
      const { parts, id } = await waiting({ images: ["portrait", "square"] });
      hide(parts, id);
      const asking = once(during, () => {
        hide(parts, id, false);
        hide(parts, id);
      });
      put = async (...write) => {
        await asking(write[0], async () => {}, write[2]);
        clock.advance(5000);
        throw new BucketError("The bucket refused to store the object.");
      };

      expect(await run(parts)).toEqual(
        during === "manifest"
          ? ["manifest", "manifest", "image", "image"]
          : ["manifest", "image", "manifest", "image"],
      );
      // The run the request queued leaves the early retry to the timer.
      clock.advance(30 * 1000);
      expect((await run(parts))[0]).toBe("manifest");
    });
  }

  test("not asked for costs the waiting images nothing: the manifest is built and stored once", async () => {
    const { parts } = await waiting({ images: ["portrait", "square", "landscape"] });
    const query = spyOn(db, "query");

    expect(await run(parts)).toEqual(["image", "image", "image", "manifest"]);

    expect(query.mock.calls.filter(([sql]) => sql.includes("p.withheld_caption"))).toHaveLength(1);
    expect(manifest()?.posts).toHaveLength(4);
  });
});

/** Posts a select that Instagram then never confirms: it is left unconfirmed, its frame deleted. */
async function postUnconfirmed(parts: ReturnType<typeof setup>, selectId: string) {
  instagram.fail("publish", "lost");
  let post = await postNow(parts, selectId);
  instagram.fail("status", "transient", "transient", "transient");
  while (post.state === "retrying") {
    clock.advance((post.nextAttemptAt ?? 0) - clock.now());
    await parts.publisher.runDue();
    post = parts.publisher.post(post.id) ?? post;
  }
  expect(post.state).toBe("unconfirmed");
  return post;
}

/** Every way a caption or the manifest could print the large fixture's coordinates. */
const LARGE_PRINTED = ["20.5", "120.75", "20°30'", "120°45'", "-20.5000", "20,5"];

describe("a post Instagram had not confirmed", () => {
  test("marked as posted by the owner is listed, with no framed image since its frame was deleted", async () => {
    const parts = setup();
    await connect(parts.account);
    const post = await postUnconfirmed(parts, await addSelect("portrait"));

    await parts.publisher.resolve(post.id, { posted: true, permalink: "https://www.instagram.com/p/abc/" });
    await parts.gallery.settled();

    const [entry] = manifest()?.posts ?? [];
    expect(entry).toMatchObject({ id: post.id, permalink: "https://www.instagram.com/p/abc/" });
    expect(entry?.images.framed).toBeNull();
    expect(fakeBucket.objects.has(keyOf(entry?.images.clean.url ?? ""))).toBe(true);
  });
});

describe("what an entry says", () => {
  test("for a post marked as posted after its location was hidden, lists no coordinates anywhere", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    const post = await postUnconfirmed(parts, id);

    // Days later the owner hides its location, then says it was posted.
    clock.advance(3 * 24 * 60 * 60 * 1000);
    parts.captures.save(id, { edits: {}, locationHidden: true });
    await parts.publisher.resolve(post.id, { posted: true });
    await parts.gallery.settled();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.id).toBe(post.id);
    expect(entry?.location).toBeNull();
    expect(entry?.images.framed).toBeNull();
    expect(entry?.caption).toBe("Fixture Optics FX-3 · Fixture 85mm F1.8\n\n#film");
    const text = new TextDecoder().decode(fakeBucket.objects.get("posts.json")?.bytes);
    for (const printed of LARGE_PRINTED) expect(text).not.toContain(printed);
  });

  test("for a post marked as posted after its capture data was edited, lists what was posted", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    const post = await postUnconfirmed(parts, id);

    parts.captures.save(id, {
      edits: { camera: "Edited Camera", coordinates: { latitude: 10.25, longitude: 30.75 } },
      locationHidden: false,
    });
    await parts.publisher.resolve(post.id, { posted: true });
    await parts.gallery.settled();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.capture.camera).toBe("Fixture Optics FX-3");
    // What was posted is no longer what the select says: its place is not listed.
    expect(entry?.location).toBeNull();
    const text = new TextDecoder().decode(fakeBucket.objects.get("posts.json")?.bytes);
    for (const printed of ["Edited Camera", "10.25", "30.75", "10°15'", ...LARGE_PRINTED])
      expect(text).not.toContain(printed);
  });

  test("lists a hand-written caption as empty once its post's location is withheld", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    // Coordinates written by hand, in forms no template prints.
    parts.captionStore.setOverride(id, {
      caption: "Twenty and a half south (lat -20.50, lon -120.750), S 20 30 W 120 45",
      altText: null,
    });
    await postNow(parts, id);
    expect(manifest()?.posts[0]?.caption).toContain("-20.50");

    parts.captures.save(id, { edits: {}, locationHidden: true });
    await parts.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.caption).toBe("");
    // Alt text from the template is listed as it reads with the location withheld.
    expect(entry?.altText).toBe("Photograph with Fixture Optics FX-3");
  });

  describe("for a post sent with no published location", () => {
    type Parts = ReturnType<typeof setup>;
    const HIDDEN = { edits: {}, locationHidden: true };
    /** A post of a hidden photo as an older version left it: nothing says its text was checked. */
    async function sentByOlderVersion(parts: Parts, caption: string) {
      await connect(parts.account);
      const id = await addFile(large);
      parts.captures.save(id, HIDDEN);
      parts.captionStore.setOverride(id, { caption, altText: null }, false);
      const post = await postNow(parts, id);
      expect(manifest()?.posts[0]?.caption).toBe(caption);
      db.query("UPDATE posts SET own_text_checked = NULL WHERE id = ?").run(post.id);
      return id;
    }
    const listed = async (parts: Parts) => {
      await parts.gallery.runDue();
      return manifest()?.posts[0];
    };

    test("by an older version, lists hand-written text as empty whatever becomes of the photo", async () => {
      const parts = setup();
      const id = await sentByOlderVersion(parts, "Low tide, 20, 120");
      const entry = await listed(parts);
      expect(entry?.caption).toBe("");
      // The template's text and the frame never gave the location: they stay.
      expect(entry?.altText).toBe("Photograph with Fixture Optics FX-3");
      expect(entry?.images.framed).not.toBeNull();

      const changes: (() => unknown)[] = [
        () => parts.captures.save(id, { edits: {}, locationHidden: false }),
        () => parts.zones.add(zoneAroundLarge),
        () =>
          parts.captures.save(id, {
            edits: { coordinates: { latitude: 1, longitude: 2 } },
            locationHidden: false,
          }),
        () => parts.zones.list().map((zone) => parts.zones.remove(zone.id)),
        () => parts.captionStore.setOverride(id, { caption: "Low tide, 20, 120", altText: null }, false),
        () => library.remove(id),
      ];
      for (const change of changes) {
        change();
        // Written again from nothing, so what is listed is what is decided now.
        fakeBucket.objects.delete("posts.json");
        db.query("UPDATE posts SET permalink = permalink || '/' WHERE permalink IS NOT NULL").run();
        expect((await listed(parts))?.caption).toBe("");
      }
    });

    test("lists hand-written text its owner had checked, also once the photo is shown or deleted", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addFile(large);
      parts.captures.save(id, HIDDEN);
      parts.captionStore.setOverride(id, { caption: "Low tide.", altText: "A pier." }, false);
      await postNow(parts, id);
      expect(manifest()?.posts[0]).toMatchObject({ caption: "Low tide.", altText: "A pier." });

      parts.captures.save(id, { edits: {}, locationHidden: false });
      library.remove(id);
      expect(await listed(parts)).toMatchObject({ caption: "Low tide.", altText: "A pier." });
    });
  });

  test("lists hand-written alt text as empty once its post's location is withheld", async () => {
    const parts = setup();
    await connect(parts.account);
    const id = await addFile(large);
    parts.captionStore.setOverride(id, { caption: null, altText: "Taken at 20.5 S, 120.75 W" });
    await postNow(parts, id);

    parts.zones.add(zoneAroundLarge);
    await parts.gallery.runDue();

    const [entry] = manifest()?.posts ?? [];
    expect(entry?.altText).toBe("");
    expect(entry?.caption).toBe("Fixture Optics FX-3 · Fixture 85mm F1.8\n\n#film");
  });
});

describe("what may be shown, read for every post at once", () => {
  const HERE = { latitude: 10.5, longitude: -40.25 };
  const ELSEWHERE = { latitude: -12.5, longitude: -25.75 };

  /** A select as the database holds it, with no file: nothing here renders one. */
  function insertSelect(id: string, at: typeof HERE | null = HERE) {
    db.query(
      `INSERT INTO selects (id, file_name, source, format, bytes, width, height, latitude, longitude, added_at)
       VALUES (?, ?, 'upload', 'jpeg', 1000, 800, 1000, ?, ?, '2026-01-01T00:00:00Z')`,
    ).run(id, `${id}.jpg`, at?.latitude ?? null, at?.longitude ?? null);
  }

  /** A post of these selects already in the gallery, with its images in the bucket. */
  function insertListed(parts: ReturnType<typeof setup>, id: string, selectIds: string[]) {
    db.query(
      `INSERT INTO posts (id, state, mode, caption, alt_text, withheld_caption, withheld_alt_text, capture,
         created_at, published_at, to_gallery)
       VALUES (?, 'published', 'fake', 'With the location', '', 'Without it', '', ?, ?, ?, 1)`,
    ).run(id, JSON.stringify(selectIds.map((s) => parts.captures.published(s))), clock.now(), clock.now());
    // Stored last first, so only `position` gives the order.
    for (const [position, selectId] of [...selectIds.entries()].reverse()) {
      db.query("INSERT INTO post_selects (post_id, position, select_id) VALUES (?, ?, ?)").run(
        id,
        position,
        selectId,
      );
    }
    db.query(
      `INSERT INTO gallery_posts (post_id, mode, state, image_key, image_width, image_height, frame_key, added_at)
       VALUES (?, 'fake', 'written', ?, 800, 1000, ?, ?)`,
    ).run(id, `gallery/${id}.jpg`, `frames/${id}.jpg`, clock.now());
    const image = { bytes: new Uint8Array([1]), contentType: "image/jpeg", headers: {} };
    fakeBucket.objects.set(`gallery/${id}.jpg`, image);
    fakeBucket.objects.set(`frames/${id}.jpg`, image);
  }

  const entryOf = (postId: string) => manifest()?.posts.find((post) => post.id === postId);
  const hasFrame = (postId: string) => fakeBucket.objects.has(`frames/${postId}.jpg`);
  const expectShown = (postId: string) => {
    expect(entryOf(postId)).toMatchObject({ location: HERE, caption: "With the location" });
    expect(entryOf(postId)?.images.framed).not.toBeNull();
    expect(hasFrame(postId)).toBe(true);
  };
  const expectWithheld = (postId: string) => {
    expect(entryOf(postId)).toMatchObject({
      location: null,
      caption: "Without it",
      images: { framed: null },
    });
    expect(hasFrame(postId)).toBe(false);
  };

  test("a post is judged by its first select, withheld once that is deleted whatever the next one gives", async () => {
    const parts = setup();
    for (const id of ["first", "second", "kept", "other"]) insertSelect(id);
    insertListed(parts, "first-deleted", ["first", "second"]);
    insertListed(parts, "second-deleted", ["kept", "other"]);
    await parts.gallery.runDue();
    expectShown("first-deleted");
    expectShown("second-deleted");

    library.remove("first");
    library.remove("other");
    await parts.gallery.runDue();

    // The second select still gives the very coordinates the post was sent with.
    expect(parts.captures.published("second")).toMatchObject(HERE);
    expectWithheld("first-deleted");
    expectShown("second-deleted");
  });

  const changes: Record<string, (parts: ReturnType<typeof setup>) => void> = {
    "its location is hidden": ({ captures }) => {
      captures.save("changed", { edits: {}, locationHidden: true });
    },
    "its coordinates are moved": ({ captures }) => {
      captures.save("changed", { edits: { coordinates: ELSEWHERE }, locationHidden: false });
    },
    "its coordinates are cleared": ({ captures }) => {
      captures.save("changed", { edits: { coordinates: null }, locationHidden: false });
    },
    "the edit of its coordinates cannot be read": () => {
      db.query(
        "INSERT INTO capture_edits (select_id, field, value) VALUES ('changed', 'coordinates', '{')",
      ).run();
    },
    "it is deleted": () => {
      library.remove("changed");
    },
  };
  for (const [change, make] of Object.entries(changes)) {
    test(`only the post of the select changed is withheld on the next run once ${change}`, async () => {
      const parts = setup();
      insertSelect("changed");
      insertSelect("same");
      insertListed(parts, "changed-post", ["changed"]);
      insertListed(parts, "same-post", ["same"]);
      await parts.gallery.runDue();
      expectShown("changed-post");
      expect(parts.gallery.view().posts.map((post) => post.state)).toEqual(["listed", "listed"]);

      make(parts);

      // A view reads it afresh: what the bucket holds is already known to be out of date.
      expect(parts.gallery.view().posts.map((post) => post.state)).toEqual(["writing", "writing"]);
      await parts.gallery.runDue();
      expectWithheld("changed-post");
      expectShown("same-post");
    });
  }

  test("a zone added withholds a post sent from inside it, or whose select was taken inside it, and no other", async () => {
    const parts = setup();
    const FAR = { latitude: 50, longitude: 50 };
    insertSelect("inside");
    insertSelect("outside", ELSEWHERE);
    insertSelect("edited-in", ELSEWHERE);
    parts.captures.save("edited-in", { edits: { coordinates: HERE }, locationHidden: false });
    // Taken inside, and posted with coordinates edited to a place outside.
    insertSelect("edited-out");
    parts.captures.save("edited-out", { edits: { coordinates: FAR }, locationHidden: false });
    for (const id of ["inside", "outside", "edited-in", "edited-out"]) insertListed(parts, id, [id]);
    await parts.gallery.runDue();
    expect(entryOf("edited-out")?.location).toEqual(FAR);

    parts.zones.add({ ...HERE, radiusMetres: 1000 });
    await parts.gallery.runDue();

    for (const id of ["inside", "edited-in", "edited-out"]) expectWithheld(id);
    expect(entryOf("outside")?.location).toEqual(ELSEWHERE);
    expect(hasFrame("outside")).toBe(true);
  });

  test("a location hidden while the manifest is being stored is withheld by the next run, not lost", async () => {
    let during = () => {};
    const parts = setup({
      wrapBucket: (bucket) => ({
        ...bucket,
        putObject: async (...args) => {
          during();
          await bucket.putObject(...args);
        },
      }),
    });
    insertSelect("a");
    insertListed(parts, "a-post", ["a"]);
    during = () => {
      during = () => {};
      parts.captures.save("a", { edits: {}, locationHidden: true });
    };

    await parts.gallery.runDue();
    // The manifest stored lists the framed image, so it stays until one without it is stored.
    expectShown("a-post");

    await parts.gallery.runDue();
    expectWithheld("a-post");
  });

  test("a framed image withheld since stays while the manifest that lists it cannot be replaced", async () => {
    const failing = { on: false, match: (key: string) => key === "posts.json" };
    const parts = setup({ wrapBucket: failingObjects(failing) });
    insertSelect("a");
    insertListed(parts, "a-post", ["a"]);
    await parts.gallery.runDue();

    parts.captures.save("a", { edits: {}, locationHidden: true });
    failing.on = true;
    await parts.gallery.runDue();
    expectShown("a-post");

    failing.on = false;
    clock.advance(60 * 1000);
    await parts.gallery.runDue();
    expectWithheld("a-post");
  });

  test("gives each select what `published` gives it, and leaves out one that does not exist", () => {
    const { captures, zones } = setup();
    const ids = ["plain", "hidden", "zoned", "edited", "cleared", "unreadable", "no-location"];
    for (const id of ids) insertSelect(id, id === "no-location" ? null : id === "zoned" ? ELSEWHERE : HERE);
    captures.save("hidden", { edits: { camera: "Edited Camera" }, locationHidden: true });
    captures.save("edited", {
      edits: { coordinates: { latitude: 1, longitude: 2 }, iso: 800 },
      locationHidden: false,
    });
    captures.save("cleared", { edits: { coordinates: null }, locationHidden: false });
    db.query(
      "INSERT INTO capture_edits (select_id, field, value) VALUES ('unreadable', 'coordinates', '{')",
    ).run();
    zones.add({ ...ELSEWHERE, radiusMetres: 1000 });

    const all = captures.publishedAll([...ids, "missing"]);

    expect([...all.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) expect({ id, ...all.get(id) }).toEqual({ id, ...captures.published(id) } as never);
    expect(all.get("plain")).toMatchObject(HERE);
    expect(all.get("unreadable")).toMatchObject({ latitude: null, longitude: null });
  });

  test("takes as many statements, with nothing bound per post, however many posts there are", async () => {
    const parts = setup();
    const add = (from: number, to: number) => {
      for (let n = from; n < to; n++) {
        insertSelect(`s${n}`);
        insertSelect(`t${n}`);
        parts.captures.save(`s${n}`, { edits: { iso: 200 }, locationHidden: false });
        insertListed(parts, `p${n}`, [`s${n}`, `t${n}`]);
      }
    };
    const query = spyOn(db, "query");
    // Run twice, as the first run after a change writes: this is the run that finds nothing to do.
    const statements = async () => {
      await parts.gallery.runDue();
      query.mockClear();
      await parts.gallery.runDue();
      const run = query.mock.calls.map(([sql]) => sql);
      query.mockClear();
      expect(new Set(parts.gallery.view().posts.map((post) => post.state))).toEqual(new Set(["listed"]));
      return { run, view: query.mock.calls.map(([sql]) => sql) };
    };
    add(0, 1);
    const one = await statements();
    add(1, 30);

    // The same text too: a list of placeholders would grow with the posts.
    expect(await statements()).toEqual(one);
  });
});
