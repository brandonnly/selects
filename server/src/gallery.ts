import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { type Bucket, BucketError, type ObjectHeaders } from "./bucket";
import type { Captures, PublishedCapture } from "./capture";
import { type Clock, MINUTE } from "./clock";
import type { InstagramMode } from "./config";
import { FRAME_HEIGHT, FRAME_WIDTH } from "./frame";
import { errorKind, type Library } from "./library";
import type { Settings } from "./settings";
import { insideZone, type Zones } from "./zones";

/** The manifest's key in the bucket. A gallery reads it from the public base URL. */
export const MANIFEST_KEY = "posts.json";

/** The manifest format's version. See docs/manifest.md: a change that breaks a reader is a new version. */
export const MANIFEST_VERSION = 1;

/** The clean image's long side, in pixels. A smaller original is never enlarged. */
export const CLEAN_SIZE = 2048;
const CLEAN_QUALITY = 90;

/** Images live under random keys and never change: kept for a year. */
const IMAGE_HEADERS: ObjectHeaders = {
  type: "image/jpeg",
  cacheControl: "public, max-age=31536000, immutable",
};

/** The manifest changes with each post: checked with the bucket on every read. */
const MANIFEST_HEADERS: ObjectHeaders = {
  type: "application/json; charset=utf-8",
  cacheControl: "no-cache",
};

/** The wait before each retry of a failed write: then once an hour, for as long as it fails. */
const RETRY_DELAYS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE] as const;

/** A withdrawal that fails is tried once more on the timer's next run, then waits as any other. */
const WITHDRAWAL_DELAYS = [1, ...RETRY_DELAYS] as const;

/** Decimal places kept in a published coordinate: about 11 m, as the frame prints a decimal one. */
const COORDINATE_PLACES = 4;

/** One post in `posts.json`, as docs/manifest.md documents it. */
export type ManifestEntry = {
  id: string;
  postedAt: string;
  permalink: string | null;
  caption: string;
  altText: string;
  images: {
    clean: { url: string; width: number; height: number };
    framed: { url: string; width: number; height: number } | null;
  };
  capture: {
    camera: string | null;
    lens: string | null;
    focalLength: number | null;
    exposureTime: number | null;
    fNumber: number | null;
    iso: number | null;
    takenAt: string | null;
  };
  location: { latitude: number; longitude: number } | null;
};

export type Manifest = { version: typeof MANIFEST_VERSION; posts: ManifestEntry[] };

export type GalleryAvailability =
  | { available: true; manifestUrl: string }
  | { available: false; reason: string };

/**
 * A post's gallery output, as the owner sees it.
 * - `writing`: its clean image or the manifest entry is still to be written, or is being retried.
 * - `listed`: in the manifest.
 * - `removing`: being taken out of the manifest, then its images deleted.
 * - `removed`: gone from the gallery. The post stays published.
 */
export type GalleryState = "writing" | "listed" | "removing" | "removed";

export type GalleryPost = {
  postId: string;
  state: GalleryState;
  /** Why the last write failed; it is tried again. */
  error: string | null;
  /** Which bucket its objects are in. Only a run in that mode writes or deletes them. */
  mode: InstagramMode;
};

export type GalleryView = {
  /** The switch as saved. Gallery output is written only while it is on and available. */
  enabled: boolean;
  /** The mode Selects runs in: only posts made in it can be written or removed now. */
  mode: InstagramMode;
  availability: GalleryAvailability;
  /** Why the manifest could not be written; it is tried again. */
  manifestError: string | null;
  posts: GalleryPost[];
};

/** Where a removal leaves the post: being removed, or already gone. */
export type RemoveResult = "removing" | "removed" | "not-found" | "other-mode";

export type GalleryOptions = {
  db: Database;
  library: Library;
  captures: Captures;
  zones: Zones;
  settings: Settings;
  /** The bucket in use: the fake one in fake mode. */
  bucket: Bucket | { missing: string[] };
  /** Which Instagram, and so which bucket, this run uses. */
  mode: InstagramMode;
  clock: Clock;
};

type Row = {
  post_id: string;
  mode: InstagramMode;
  state: "writing" | "written" | "removing" | "removed";
  image_key: string | null;
  image_width: number | null;
  image_height: number | null;
  frame_key: string | null;
  attempts: number;
  next_attempt_at: number | null;
  error: string | null;
  added_at: number;
};

/** A row with what its post was sent with: the snapshot an entry is listed from. */
type Listed = Row & {
  caption: string;
  alt_text: string;
  withheld_caption: string | null;
  withheld_alt_text: string | null;
  own_text_checked: number | null;
  capture: string;
  permalink: string | null;
  published_at: number | null;
  created_at: number;
};

/**
 * Gallery output (docs/PRODUCT.md, ADR 0008): a clean image and a manifest entry in the bucket
 * for each post published while the switch is on, for a public gallery to read.
 *
 * The database is the source of truth: `posts.json` is rebuilt from it whole on every write,
 * never read back. An entry is listed only once its clean image is stored, and an image is
 * deleted only once a manifest without it is stored, so the manifest never points at a missing
 * image. Failed writes are retried by `runDue`, apart from the post, which they never touch.
 * An entry lists what its post was sent with, stored with the post when it was built: its
 * capture data, caption and alt text. A location withheld since is taken out on the next run,
 * with the caption and alt text built with it withheld, and the framed image that prints it.
 */
export function createGallery(options: GalleryOptions) {
  const { db, library, captures, zones, settings, mode, clock } = options;
  const bucket = "missing" in options.bucket ? undefined : options.bucket;

  /** The manifest last stored by this process, and how its writes are going. Rewritten once at start. */
  const manifest = {
    hash: undefined as string | undefined,
    error: null as string | null,
    failures: 0,
    nextAt: 0,
    /** The manifest whose write failed. Another one is tried at once: the wait is for this one. */
    failedHash: undefined as string | undefined,
    /** Something may have to leave the stored manifest: it is written before any waiting image. */
    withdraw: true,
  };

  const rowOf = (postId: string) =>
    db.query<Row, [string]>("SELECT * FROM gallery_posts WHERE post_id = ?").get(postId);
  const selectOf = (postId: string) =>
    db
      .query<{ select_id: string | null }, [string]>(
        "SELECT select_id FROM post_selects WHERE post_id = ? ORDER BY position LIMIT 1",
      )
      .get(postId)?.select_id ?? undefined;

  /**
   * The public base URL the gallery was last written under, kept so that a manifest already
   * public goes on following privacy changes and removals when the bucket is later run without
   * one. Undefined when gallery output never had a public base URL: nothing is public then.
   */
  const baseKey = `gallery.publicBase.${mode}`;
  function publicBase(current: Bucket): string | undefined {
    if (current.urlKind === "public") {
      // `urlFor` puts a key after the base and a slash.
      const base = current.urlFor("");
      db.query(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ).run(baseKey, JSON.stringify(base));
      return base;
    }
    const saved = db
      .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
      .get(baseKey);
    return saved === null ? undefined : (JSON.parse(saved.value) as string);
  }

  function availability(): GalleryAvailability {
    if (bucket === undefined) {
      const missing = "missing" in options.bucket ? options.bucket.missing : [];
      return {
        available: false,
        reason:
          missing.length === 0
            ? "No bucket is available."
            : `The bucket is not configured: set ${missing.join(", ")}.`,
      };
    }
    if (bucket.urlKind !== "public") {
      return {
        available: false,
        reason:
          mode === "fake"
            ? "Gallery output needs a public base URL. In fake mode the fake bucket has one when BUCKET_PUBLIC_URL is set; its value is not used."
            : "Gallery output needs a public base URL: set BUCKET_PUBLIC_URL and restart Selects.",
      };
    }
    return { available: true, manifestUrl: bucket.urlFor(MANIFEST_KEY) };
  }

  const enabled = () => settings.gallery().enabled && availability().available;

  // One run at a time, and at most one waiting: a run that starts after a change sees it.
  let tail: Promise<void> = Promise.resolve();
  let waiting = false;
  function runDue(): Promise<void> {
    if (waiting) return tail;
    waiting = true;
    const askedAt = clock.now();
    tail = tail
      // A run opens with reads that block: the save that asked for it answers first.
      .then(() => Bun.sleep(0))
      .then(() => {
        waiting = false;
        return runDueNow({ askedAt, failed: false });
      })
      .catch((error) => console.error(`Gallery output failed (${errorKind(error)}).`));
    return tail;
  }

  /**
   * Takes a post into the gallery, with its frame: one published in this mode while gallery
   * output was on, as the publisher records in the update that records it published.
   */
  function adopt(postId: string): boolean {
    if (bucket === undefined) return false;
    return db
      .transaction(() => {
        const post = db
          .query<
            { state: string; mode: InstagramMode | null; object_key: string | null; to_gallery: number },
            [string]
          >("SELECT state, mode, object_key, to_gallery FROM posts WHERE id = ?")
          .get(postId);
        // Only a post published in this mode, into this mode's bucket; and only once.
        if (post === null || post.state !== "published" || post.mode !== mode || post.to_gallery !== 1) {
          return false;
        }
        if (rowOf(postId) !== null) return false;
        const frameKey = post.object_key;
        db.query(
          `INSERT INTO gallery_posts (post_id, mode, state, frame_key, added_at)
           VALUES (?, ?, 'writing', ?, ?)`,
        ).run(postId, mode, frameKey, clock.now());
        // The frame is the gallery's now: the publisher no longer deletes it.
        db.query("UPDATE posts SET object_key = NULL WHERE id = ?").run(postId);
        return true;
      })
      .immediate();
  }

  /**
   * Takes in posts recorded for the gallery that it has not taken in: a stop came between, or
   * taking one in failed. Their frames wait for it meanwhile.
   */
  function adoptPending(): void {
    const pending = db
      .query<{ id: string }, [InstagramMode]>(
        `SELECT id FROM posts WHERE to_gallery = 1 AND state = 'published' AND mode = ?
           AND id NOT IN (SELECT post_id FROM gallery_posts) ORDER BY published_at, id`,
      )
      .all(mode);
    for (const { id } of pending) {
      try {
        adopt(id);
      } catch (error) {
        console.error(
          `Gallery: post ${id} could not be taken into the gallery; it is tried again (${errorKind(error)}).`,
        );
      }
    }
  }

  /** When a run was asked for, and whether a manifest failed in it: it is not tried again in that run. */
  type Run = { askedAt: number; failed: boolean };

  function withdraw(): void {
    Object.assign(manifest, { withdraw: true, failures: 0, nextAt: 0 });
    void runDue();
  }

  async function runDueNow(run: Run): Promise<void> {
    if (bucket === undefined) return;
    adoptPending();
    const due = db
      .query<Row, [InstagramMode, number]>(
        `SELECT * FROM gallery_posts WHERE mode = ? AND state = 'writing'
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY added_at, post_id`,
      )
      .all(mode, clock.now());
    for (const { post_id } of due) {
      while (manifest.withdraw && manifest.nextAt <= run.askedAt) await writeManifest(bucket, run);
      const row = rowOf(post_id);
      if (row?.state === "writing") await writeImage(bucket, row);
    }
    if (!run.failed) await writeManifest(bucket, run);
  }

  async function writeImage(bucket: Bucket, row: Row): Promise<void> {
    const selectId = selectOf(row.post_id);
    const original = selectId === undefined ? undefined : library.original(selectId);
    if (original === undefined) {
      db.query(
        "UPDATE gallery_posts SET state = 'removing', error = ? WHERE post_id = ? AND state = 'writing'",
      ).run("The select was deleted before its gallery image was written.", row.post_id);
      return;
    }
    // The key is recorded before the upload, so an image stored is never one nothing knows about.
    const key = row.image_key ?? `gallery/${randomUUID()}.jpg`;
    if (row.image_key === null) {
      db.query("UPDATE gallery_posts SET image_key = ? WHERE post_id = ?").run(key, row.post_id);
    }
    try {
      if (bucket.urlKind !== "public") {
        throw new BucketError("Gallery output needs a public base URL: set BUCKET_PUBLIC_URL.");
      }
      const image = await cleanImage(original.path);
      await bucket.putObject(key, image.jpeg, IMAGE_HEADERS, async () => {
        // An upload given up on that landed after its post left the gallery is deleted.
        const now = rowOf(row.post_id);
        if (now?.image_key === key && (now.state === "writing" || now.state === "written")) return;
        await discard(bucket, [key]);
      });
      db.query(
        `UPDATE gallery_posts SET state = 'written', image_width = ?, image_height = ?,
           error = NULL, next_attempt_at = NULL WHERE post_id = ? AND state = 'writing'`,
      ).run(image.width, image.height, row.post_id);
    } catch (error) {
      const message = describe(error);
      const delay = RETRY_DELAYS[Math.min(row.attempts, RETRY_DELAYS.length - 1)] ?? MINUTE;
      db.query(
        `UPDATE gallery_posts SET attempts = attempts + 1, next_attempt_at = ?, error = ?
           WHERE post_id = ? AND state = 'writing'`,
      ).run(clock.now() + delay, message, row.post_id);
      console.error(
        `Gallery: the image for post ${row.post_id} could not be written; trying again in ${delay / MINUTE} minutes (${message})`,
      );
    }
  }

  /**
   * The manifest as it should be now, from the database, and its hash. Each URL is built on the
   * bucket's public base URL as it is now, so a changed one moves every entry. A post not in
   * `asSent` is listed with its location withheld.
   */
  function build(base: string, asSent: ReadonlySet<string>): { body: string; hash: string } {
    const rows = db
      .query<Listed, [InstagramMode]>(
        `SELECT g.*, p.caption, p.alt_text, p.withheld_caption, p.withheld_alt_text,
                p.own_text_checked, p.capture, p.permalink, p.published_at, p.created_at
           FROM gallery_posts g JOIN posts p ON p.id = g.post_id
          WHERE g.mode = ? AND g.state = 'written'
          ORDER BY COALESCE(p.published_at, p.created_at) DESC, g.post_id`,
      )
      .all(mode);
    const body = JSON.stringify({
      version: MANIFEST_VERSION,
      posts: rows.map((row) => entry(base, row, !asSent.has(row.post_id))),
    } satisfies Manifest);
    return { body, hash: createHash("sha256").update(body).digest("hex") };
  }

  /** The capture data a post was sent with, stored with the post: its first select's. */
  function snapshotOf(capture: string): PublishedCapture | undefined {
    return (JSON.parse(capture) as PublishedCapture[])[0];
  }

  /**
   * The posts in the manifest that may be listed as they were sent. Any other was sent with
   * coordinates that may not be shown now. They are shown only while the select is still there,
   * `published(id)` still gives it the same coordinates, and no privacy zone holds them. Its entry
   * then lists no location, no framed image (which prints them), and the caption and alt text
   * built with them withheld.
   *
   * Read in as many statements however many posts there are. True only of the moment it is read:
   * taken again for each run and each view, and never kept across an await.
   */
  function shownAsSent(): ReadonlySet<string> {
    // The select is the one at the post's first position, null once deleted: never the next one.
    const posts = db
      .query<{ post_id: string; capture: string; select_id: string | null }, [InstagramMode]>(
        `SELECT g.post_id, p.capture,
                (SELECT s.select_id FROM post_selects s WHERE s.post_id = g.post_id
                  ORDER BY s.position LIMIT 1) AS select_id
           FROM gallery_posts g JOIN posts p ON p.id = g.post_id
          WHERE g.mode = ? AND g.state = 'written'`,
      )
      .all(mode)
      .map((row) => ({ postId: row.post_id, selectId: row.select_id, sent: snapshotOf(row.capture) }));
    const published = captures.publishedAll(
      posts.map((post) => post.selectId).filter((id): id is string => id !== null),
    );
    const currentZones = zones.list();
    const asSent = posts.filter(({ selectId, sent }) => {
      if (sent === undefined) return true;
      const { latitude, longitude } = sent;
      if (latitude === null || longitude === null) return true;
      const now = selectId === null ? undefined : published.get(selectId);
      return (
        now !== undefined &&
        now.latitude === latitude &&
        now.longitude === longitude &&
        !currentZones.some((zone) => insideZone({ latitude, longitude }, zone))
      );
    });
    return new Set(asSent.map((post) => post.postId));
  }

  function entry(base: string, row: Listed, hidden: boolean): ManifestEntry {
    const sent = snapshotOf(row.capture);
    const latitude = sent?.latitude ?? null;
    const longitude = sent?.longitude ?? null;
    const located = latitude !== null && longitude !== null;
    // Sent with no location, text written by hand is listed only when the post recorded that its
    // owner had checked it. An older version sent it unchecked, and what the select says now never
    // brings it back: nothing tells what it gives away.
    const listed = (text: string, withheldText: string | null) =>
      hidden || (!located && text !== withheldText && row.own_text_checked !== 1)
        ? (withheldText ?? "")
        : text;
    return {
      id: row.post_id,
      postedAt: new Date(row.published_at ?? row.created_at).toISOString(),
      permalink: row.permalink,
      caption: listed(row.caption, row.withheld_caption),
      altText: listed(row.alt_text, row.withheld_alt_text),
      images: {
        clean: {
          url: `${base}${row.image_key ?? ""}`,
          width: row.image_width ?? 0,
          height: row.image_height ?? 0,
        },
        framed:
          row.frame_key === null || hidden
            ? null
            : { url: `${base}${row.frame_key}`, width: FRAME_WIDTH, height: FRAME_HEIGHT },
      },
      capture: {
        camera: sent?.camera ?? null,
        lens: sent?.lens ?? null,
        focalLength: sent?.focalLength ?? null,
        exposureTime: sent?.exposureTime ?? null,
        fNumber: sent?.fNumber ?? null,
        iso: sent?.iso ?? null,
        takenAt: sent?.capturedAt ?? null,
      },
      location:
        !hidden && latitude !== null && longitude !== null
          ? { latitude: round(latitude), longitude: round(longitude) }
          : null,
    };
  }

  async function writeManifest(bucket: Bucket, run: Run): Promise<void> {
    // Taken down before the manifest is built, so a withdrawal asked for meanwhile is not lost.
    const withdrawing = manifest.withdraw;
    manifest.withdraw = false;
    const any = db
      .query<{ n: number }, [InstagramMode]>("SELECT COUNT(*) AS n FROM gallery_posts WHERE mode = ?")
      .get(mode);
    // A gallery never used writes nothing to the bucket.
    if ((any?.n ?? 0) === 0) return;
    // Its URLs are built on the public base URL: a presigned link is never listed. Run without
    // one, a manifest already public is still rewritten under the base it was last written
    // with, so a location hidden or a post removed since leaves it. New posts are not added
    // (their images are not written without a public base URL).
    const base = publicBase(bucket);
    if (base === undefined) {
      manifest.error = "Gallery output needs a public base URL: set BUCKET_PUBLIC_URL.";
      return;
    }
    // Taken before the manifest is built: these are out of it, so their images can go once it is stored.
    const removing = db
      .query<{ post_id: string }, [InstagramMode]>(
        "SELECT post_id FROM gallery_posts WHERE mode = ? AND state = 'removing'",
      )
      .all(mode)
      .map((row) => row.post_id);
    // And framed images that print coordinates withheld since: out of it, so they can go too.
    // Nothing is awaited from here until the manifest is built, so one answer serves both.
    const asSent = shownAsSent();
    const framesWithheld = db
      .query<Row, [InstagramMode]>(
        "SELECT * FROM gallery_posts WHERE mode = ? AND state = 'written' AND frame_key IS NOT NULL",
      )
      .all(mode)
      .filter((row) => !asSent.has(row.post_id))
      .map((row) => ({ postId: row.post_id, key: row.frame_key }));
    const { body, hash } = build(base, asSent);
    if (hash !== manifest.hash) {
      // A privacy change or a removal never waits behind the backoff of an earlier manifest.
      if (hash !== manifest.failedHash) Object.assign(manifest, { failures: 0, nextAt: 0 });
      // A withdrawal that failed is left to a run asked for since, not one already waiting.
      if (manifest.nextAt > (withdrawing ? run.askedAt : clock.now())) {
        manifest.withdraw = withdrawing;
        return;
      }
      try {
        await bucket.putObject(MANIFEST_KEY, new TextEncoder().encode(body), MANIFEST_HEADERS, async () => {
          // A write given up on that landed anyway, maybe over a newer one. The manifest is
          // shared, so it is never deleted: it is written again at once.
          manifest.hash = undefined;
          withdraw();
        });
        // A late write that landed while this one was on its way may have landed after it: then
        // what is stored is not known to be this body, and it is written again.
        Object.assign(manifest, {
          hash: manifest.withdraw ? undefined : hash,
          error: null,
          failures: 0,
          nextAt: 0,
          failedHash: undefined,
        });
      } catch (error) {
        run.failed = true;
        const now = clock.now();
        const delays = withdrawing ? WITHDRAWAL_DELAYS : RETRY_DELAYS;
        const delay = delays[Math.min(manifest.failures, delays.length - 1)] ?? MINUTE;
        Object.assign(manifest, { error: describe(error), failedHash: hash });
        // A withdrawal asked for meanwhile waits for nothing.
        if (!manifest.withdraw) {
          manifest.failures++;
          Object.assign(manifest, { withdraw: withdrawing, nextAt: now + delay });
        }
        const wait = manifest.nextAt - now;
        console.error(
          `Gallery: the manifest could not be written; trying again ${wait < MINUTE ? "on the next run" : `in ${wait / MINUTE} minutes`} (${manifest.error})`,
        );
        return;
      }
    }
    for (const postId of removing) await finishRemoving(bucket, postId);
    for (const { postId, key } of framesWithheld) await dropFrame(bucket, postId, key);
  }

  /** Deletes a framed image that left the manifest, through the cleanup record. Never re-rendered. */
  async function dropFrame(bucket: Bucket, postId: string, key: string | null): Promise<void> {
    if (key === null) return;
    const dropped = db
      .transaction(() => {
        const changed = db
          .query("UPDATE gallery_posts SET frame_key = NULL WHERE post_id = ? AND frame_key = ?")
          .run(postId, key).changes;
        if (changed === 0) return false;
        recordForCleanup([key]);
        return true;
      })
      .immediate();
    if (dropped) await deleteKeys(bucket, [key]);
  }

  /** Moves a removed post's images to the cleanup record, and deletes them. */
  async function finishRemoving(bucket: Bucket, postId: string): Promise<void> {
    const keys = db
      .transaction(() => {
        const row = rowOf(postId);
        if (row?.state !== "removing") return [];
        db.query(
          `UPDATE gallery_posts SET state = 'removed', image_key = NULL, frame_key = NULL,
             next_attempt_at = NULL WHERE post_id = ?`,
        ).run(postId);
        const keys = [row.image_key, row.frame_key].filter((key): key is string => key !== null);
        // In the same transaction: a key leaves the row only once the cleanup record holds it.
        recordForCleanup(keys);
        return keys;
      })
      .immediate();
    await deleteKeys(bucket, keys);
  }

  /** Puts keys on the cleanup record, whose deletions the publisher's timer retries. */
  function recordForCleanup(keys: string[]): void {
    for (const key of keys) {
      db.query("INSERT OR IGNORE INTO bucket_cleanup (key, added_at, mode) VALUES (?, ?, ?)").run(
        key,
        clock.now(),
        mode,
      );
    }
  }

  /** Deletes objects through the cleanup record. */
  async function discard(bucket: Bucket, keys: string[]): Promise<void> {
    recordForCleanup(keys);
    await deleteKeys(bucket, keys);
  }

  /** Deletes objects already in the cleanup record, and takes each off it once it is gone. */
  async function deleteKeys(bucket: Bucket, keys: string[]): Promise<void> {
    for (const key of keys) {
      try {
        await bucket.delete(key);
        db.query("DELETE FROM bucket_cleanup WHERE key = ?").run(key);
      } catch (error) {
        console.error(`Gallery: an image could not be deleted; it will be tried again (${describe(error)})`);
      }
    }
  }

  type Shown = { capture: string; select_id: string };

  function showsLocation({ capture, select_id }: Shown): boolean {
    const sent = snapshotOf(capture);
    if (sent === undefined || sent.latitude === null) return false;
    const now = captures.published(select_id);
    return now?.latitude === sent.latitude && now.longitude === sent.longitude;
  }

  /** The gallery's posts that show a location now: one select's, or every one. */
  const showingLocation = (selectId: string | undefined) =>
    db
      .query<Shown, [InstagramMode, string | null]>(
        `SELECT p.capture, s.select_id FROM gallery_posts g
           JOIN posts p ON p.id = g.post_id JOIN post_selects s ON s.post_id = g.post_id AND s.position = 0
          WHERE g.mode = ?1 AND g.state = 'written' AND s.select_id = COALESCE(?2, s.select_id)`,
      )
      .all(mode, selectId ?? null)
      .filter(showsLocation);

  return {
    availability,

    /** Turns the switch on or off. It cannot be turned on while gallery output is unavailable. */
    setEnabled(on: boolean): { ok: true } | { ok: false; reason: string } {
      const available = availability();
      if (on && !available.available) return { ok: false, reason: available.reason };
      settings.setGallery({ enabled: on });
      return { ok: true };
    },

    /** Whether a post published now goes to the gallery: the switch is on and it is available. */
    wanted: enabled,

    /**
     * Takes up what a stop left: posts recorded for the gallery and not yet taken in. Called once
     * at start, before frame cleanup runs; `runDue` does the same on each run.
     */
    recover({ bucketEmptied = false }: { bucketEmptied?: boolean } = {}): void {
      if (bucket === undefined) return;
      adoptPending();
      // The fake bucket keeps objects in memory: a fake-mode start finds it empty. What was
      // written is written again (the framed image is not rendered again), and what was being
      // removed is gone already, so the manifest never lists a missing file.
      if (bucketEmptied) {
        db.transaction(() => {
          db.query(
            `UPDATE gallery_posts SET state = 'writing', frame_key = NULL, attempts = 0, next_attempt_at = NULL,
               error = NULL WHERE mode = ? AND state IN ('writing', 'written')`,
          ).run(mode);
          db.query(
            `UPDATE gallery_posts SET state = 'removed', image_key = NULL, frame_key = NULL, next_attempt_at = NULL
              WHERE mode = ? AND state = 'removing'`,
          ).run(mode);
        }).immediate();
      }
    },

    /**
     * Called by the publisher once a post is recorded as published. With the switch on, the post
     * keeps its frame and its gallery output is written in the background. Never throws: taking
     * it in that fails is tried again on the next run.
     */
    published: (postId: string): void => {
      try {
        if (adopt(postId)) void runDue();
      } catch (error) {
        console.error(`Gallery: post ${postId} could not be taken into the gallery (${errorKind(error)}).`);
      }
    },

    /**
     * Takes a post out of the gallery: its entry leaves the manifest, then its images are
     * deleted, retried until the bucket allows. The post and its select are left as they are.
     */
    remove(postId: string): RemoveResult {
      const row = rowOf(postId);
      if (row === null) return "not-found";
      if (row.mode !== mode) return "other-mode";
      db.query(
        "UPDATE gallery_posts SET state = 'removing', error = NULL WHERE post_id = ? AND state IN ('writing', 'written')",
      ).run(postId);
      if (row.state === "removed") return "removed";
      withdraw();
      return "removing";
    },

    /** Makes a change to one select, or to any, and starts a run only if it withholds a location shown. */
    withholding<T>(selectId: string | undefined, change: () => T): T {
      let before: Shown[] | undefined;
      try {
        before = showingLocation(selectId);
      } catch {}
      try {
        return change();
      } finally {
        // Also when the change throws: a deletion can fail on its files after its row is gone.
        if (before === undefined || !before.every(showsLocation)) withdraw();
      }
    },

    view(): GalleryView {
      const base = bucket === undefined ? undefined : publicBase(bucket);
      const listed =
        base !== undefined &&
        manifest.hash !== undefined &&
        build(base, shownAsSent()).hash === manifest.hash;
      const posts = db
        .query<Row, []>("SELECT * FROM gallery_posts ORDER BY added_at DESC, post_id")
        .all()
        .map((row): GalleryPost => {
          const pending = row.state === "written" && row.mode === mode && !listed;
          return {
            postId: row.post_id,
            state: row.state === "written" ? (pending ? "writing" : "listed") : row.state,
            error: row.error ?? (pending ? manifest.error : null),
            mode: row.mode,
          };
        });
      return {
        enabled: settings.gallery().enabled,
        mode,
        availability: availability(),
        manifestError: manifest.error,
        posts,
      };
    },

    /** Writes what is due: clean images, the manifest, and deletions after a removal. Called on a timer. */
    runDue,

    /** Settles once every run asked for so far has finished. */
    settled: (): Promise<void> => tail,
  };
}

export type Gallery = ReturnType<typeof createGallery>;

/**
 * The select's photo with no frame: upright, at most 2048 px on its long side and never
 * enlarged, converted to sRGB, as a JPEG with no embedded metadata of any kind.
 */
export async function cleanImage(path: string): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
  const converted = await sharp(path)
    .rotate()
    .resize(CLEAN_SIZE, CLEAN_SIZE, { fit: "inside", withoutEnlargement: true })
    // As for the frame: converts from the original's own profile, 16-bit originals included.
    .toColourspace("srgb")
    .withIccProfile("srgb")
    .flatten({ background: "#ffffff" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  // Encoded from bare pixels, so nothing of the original's metadata or profile can follow.
  const { width, height, channels } = converted.info;
  const jpeg = await sharp(converted.data, { raw: { width, height, channels } })
    .jpeg({ quality: CLEAN_QUALITY })
    .toBuffer();
  return { jpeg: new Uint8Array(jpeg), width, height };
}

function round(value: number): number {
  return Number(value.toFixed(COORDINATE_PLACES));
}

/** A failure in words that carry no link, key or path. */
function describe(error: unknown): string {
  if (error instanceof BucketError) return error.message;
  return `Something went wrong (${errorKind(error)}).`;
}
