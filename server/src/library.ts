import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
} from "node:fs";
import { copyFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { type Clock, MINUTE, systemClock } from "./clock";
import { createFailureLog } from "./failure-log";
import {
  type CaptureData,
  EXTENSIONS,
  endsLikeWholePhoto,
  type Format,
  hashDistance,
  hasLongZeroRun,
  identifyPhoto,
  inspectPhoto,
  MIME_TYPES,
  type Photo,
  sha256,
  writeThumbnail,
} from "./photo";

export type Source = "upload" | "inbox";

/** A select as the API shows it. */
export type Select = CaptureData & {
  id: string;
  fileName: string;
  source: Source;
  format: Format;
  bytes: number;
  width: number;
  height: number;
  alreadyPosted: boolean;
  /**
   * Its post: `publishing` while one is being sent or retried, `unconfirmed` while Instagram has
   * not said whether it published it, `published` once it is out. Null when it is in no such
   * post; a post that failed for good leaves it null again.
   */
  post: "publishing" | "unconfirmed" | "published" | null;
  /** Not posted, not being posted and not marked as already posted: eligible to be picked. */
  inPool: boolean;
  addedAt: string;
};

export type RejectionReason = "unsupported" | "duplicate" | "reexport";

/** A file refused at ingest, kept so its reason shows in the UI. */
export type Rejection = {
  id: string;
  source: Source;
  fileName: string;
  reason: RejectionReason;
  message: string;
  /** Only a likely re-export can be added anyway. */
  canAccept: boolean;
  rejectedAt: string;
};

export type IngestOptions = {
  /** The name the file arrived with. Shown in the UI; never used for storage. */
  fileName: string;
  source: Source;
  alreadyPosted?: boolean;
  /**
   * Adds a likely re-export instead of refusing it, with its location hidden unless every photo
   * it looks like is known to be shown. Byte-identical files are always refused.
   */
  allowReexport?: boolean;
  /** The select it was matched to when it was held. A location hidden on that one is hidden too. */
  matchedSelectId?: string | null;
};

type Match = { fileName: string; selectId: string | null };

/** Lets the sender tell a photo it has just added, whose answer was lost, from an older one. */
export type EarlierUpload = { select: Select; addedMsAgo: number };

export type IngestResult =
  | { status: "added"; select: Select }
  | { status: "unsupported" }
  | { status: "duplicate"; match: Match; markedPosted: boolean }
  | { status: "reexport"; match: Match };

type DuplicateUpload = { status: "duplicate"; message: string };

export type UploadResult =
  | { status: "added"; select: Select }
  | { status: "unsupported"; message: string }
  | (DuplicateUpload & { earlier?: EarlierUpload })
  | { status: "reexport"; rejection: Rejection };

export type AcceptResult = IngestResult | { status: "not-found" } | { status: "gone" };

/**
 * Perceptual hashes this many bits apart or closer, with the same capture time, are taken for
 * one picture exported twice.
 */
const REEXPORT_DISTANCE = 10;

const UNSUPPORTED = "Not a JPEG, PNG or TIFF.";

/** A file in the inbox modified more recently than this may still be copying in. */
const INBOX_SETTLE_MS = 10_000;

const INBOX_DOUBT_MS = MINUTE;
const INBOX_RETRY_MS = 2 * MINUTE;

export type ScanResult = { added: number; rejected: number };

type SelectRow = {
  id: string;
  file_name: string;
  source: Source;
  format: Format;
  bytes: number;
  width: number;
  height: number;
  camera: string | null;
  lens: string | null;
  focal_length: number | null;
  exposure_time: number | null;
  f_number: number | null;
  iso: number | null;
  latitude: number | null;
  longitude: number | null;
  captured_at: string | null;
  already_posted: 0 | 1;
  added_at: string;
  /** The state of a post that holds it and has not failed, if any. */
  post_state: "publishing" | "retrying" | "unconfirmed" | "published" | null;
};

type RejectionRow = {
  id: string;
  source: Source;
  file_name: string;
  reason: RejectionReason;
  matched_file_name: string | null;
  matched_select_id: string | null;
  stored_path: string | null;
  already_posted: 0 | 1;
  rejected_at: string;
};

/**
 * The Library: every select and its files, and the checks a file passes to join it.
 *
 * In the data directory, originals are kept byte for byte under random IDs in `originals/`,
 * each with a thumbnail in `thumbnails/`. A likely re-export from an upload waits in `held/`
 * until it is added anyway or dismissed.
 *
 * Files dropped in `inbox/` are ingested by `scanInbox`. A refused one moves to
 * `inbox/rejected/`, and its reason is recorded for the UI.
 */
export function createLibrary({
  db,
  dataDir,
  inboxSettleMs = INBOX_SETTLE_MS,
  clock = systemClock,
}: {
  db: Database;
  dataDir: string;
  /** How long an inbox file must have gone unchanged before it is taken. */
  inboxSettleMs?: number;
  clock?: Pick<Clock, "now">;
}) {
  const dirs = {
    originals: join(dataDir, "originals"),
    thumbnails: join(dataDir, "thumbnails"),
    held: join(dataDir, "held"),
    inbox: join(dataDir, "inbox"),
    rejected: join(dataDir, "inbox", "rejected"),
  };

  const originalPath = (row: Pick<SelectRow, "id" | "format">) =>
    join(dirs.originals, `${row.id}.${EXTENSIONS[row.format]}`);
  const thumbnailPath = (id: string) => join(dirs.thumbnails, `${id}.jpg`);

  const selectRow = (id: string) => db.query<SelectRow, [string]>(`${SELECT_WITH_POST} WHERE id = ?`).get(id);
  const rejectionRow = (id: string) =>
    db.query<RejectionRow, [string]>("SELECT * FROM rejections WHERE id = ?").get(id);

  // One ingest at a time, so two copies of a file arriving together cannot both pass the checks.
  let queue: Promise<unknown> = Promise.resolve();
  const serially = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  function findDuplicate(sha256: string): Match | undefined {
    const found = db
      .query<{ file_name: string; select_id: string | null }, [string]>(
        "SELECT file_name, select_id FROM fingerprints WHERE sha256 = ?",
      )
      .get(sha256);
    return found === null ? undefined : { fileName: found.file_name, selectId: found.select_id };
  }

  /**
   * The photos this looks like a re-export of, oldest first, each with whether its location is
   * hidden, or was when it was deleted. Hidden when not known.
   */
  function lookalikes(photo: Photo): (Match & { locationHidden: boolean })[] {
    if (photo.capturedAt === null) return [];
    return db
      .query<{ phash: string; file_name: string; select_id: string | null; hidden: 0 | 1 | null }, [string]>(
        `SELECT phash, file_name, select_id, CASE WHEN select_id IS NULL THEN location_hidden
           ELSE EXISTS (SELECT 1 FROM hidden_locations WHERE hidden_locations.select_id = fingerprints.select_id)
         END AS hidden FROM fingerprints WHERE captured_at = ? ORDER BY added_at`,
      )
      .all(photo.capturedAt)
      .filter((c) => hashDistance(c.phash, photo.phash) <= REEXPORT_DISTANCE)
      .map((c) => ({ fileName: c.file_name, selectId: c.select_id, locationHidden: c.hidden !== 0 }));
  }

  function hidesReexport(photo: Photo, matchedSelectId: string | null): boolean {
    const alike = lookalikes(photo);
    if (alike.length === 0 || alike.some((match) => match.locationHidden)) return true;
    return db.query("SELECT 1 FROM hidden_locations WHERE select_id = ?").get(matchedSelectId) !== null;
  }

  /**
   * Takes the file at `path` into the Library, or leaves it where it is when it is refused. The
   * file is copied, recorded, and only then removed, so a crash at any point loses nothing: at
   * worst a copy is left behind, and the file is seen again as a duplicate.
   */
  async function ingestNow(path: string, options: IngestOptions): Promise<IngestResult> {
    const inspected = statSync(path);
    const checkUnchanged = () => {
      if (!sameFile(inspected, statSync(path))) throw new Error("The file changed while it was being read");
    };
    const file = await identifyPhoto(path);
    checkUnchanged();
    if (file === undefined) return { status: "unsupported" };

    const duplicate = findDuplicate(file.sha256);
    if (duplicate !== undefined) {
      // The photo is already here, so "already posted" applies to the select that holds it.
      const markedPosted = options.alreadyPosted === true && duplicate.selectId !== null;
      if (markedPosted) {
        db.query("UPDATE selects SET already_posted = 1 WHERE id = ?").run(duplicate.selectId);
      }
      return { status: "duplicate", match: duplicate, markedPosted };
    }

    const photo = await inspectPhoto(path, file);
    checkUnchanged();
    if (photo === undefined) return { status: "unsupported" };
    if (!options.allowReexport) {
      const reexport = lookalikes(photo)[0];
      if (reexport !== undefined) return { status: "reexport", match: reexport };
    }

    const id = randomUUID();
    const addedAt = new Date().toISOString();
    mkdirSync(dirs.originals, { recursive: true });
    mkdirSync(dirs.thumbnails, { recursive: true });
    const original = originalPath({ id, format: photo.format });
    try {
      await writeThumbnail(path, thumbnailPath(id));
      await copyFile(path, original);
      // The copy must be the file that was inspected, not one that replaced it meanwhile.
      if (!sameFile(inspected, statSync(path)) || statSync(original).size !== photo.bytes) {
        throw new Error("The file changed while it was being read");
      }
      db.transaction(() => {
        const hidden =
          options.allowReexport === true && hidesReexport(photo, options.matchedSelectId ?? null);
        db.query(
          `INSERT INTO selects (id, file_name, source, format, bytes, width, height, camera, lens,
             focal_length, exposure_time, f_number, iso, latitude, longitude, captured_at,
             already_posted, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          options.fileName,
          options.source,
          photo.format,
          photo.bytes,
          photo.width,
          photo.height,
          photo.camera,
          photo.lens,
          photo.focalLength,
          photo.exposureTime,
          photo.fNumber,
          photo.iso,
          photo.latitude,
          photo.longitude,
          photo.capturedAt,
          options.alreadyPosted ? 1 : 0,
          addedAt,
        );
        db.query(
          `INSERT INTO fingerprints (sha256, phash, captured_at, file_name, select_id, added_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(photo.sha256, photo.phash, photo.capturedAt, options.fileName, id, addedAt);
        if (hidden) db.query("INSERT INTO hidden_locations (select_id) VALUES (?)").run(id);
      })();
    } catch (error) {
      rmSync(original, { force: true });
      rmSync(thumbnailPath(id), { force: true });
      throw error;
    }
    // A file put in its place since then is a new file, left for the next scan.
    if (sameFile(inspected, statSync(path, { throwIfNoEntry: false }))) rmSync(path, { force: true });
    const added = selectRow(id);
    if (added === null) throw new Error("The new select was not saved");
    return { status: "added", select: toSelect(added) };
  }

  const ingest = (path: string, options: IngestOptions) => serially(() => ingestNow(path, options));

  function recordRejection(
    file: { fileName: string; source: Source; storedPath: string | null; alreadyPosted: boolean },
    reason: RejectionReason,
    match?: Match,
  ): Rejection {
    const id = randomUUID();
    db.query(
      `INSERT INTO rejections (id, source, file_name, reason, matched_file_name, matched_select_id,
         stored_path, already_posted, rejected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      file.source,
      file.fileName,
      reason,
      match?.fileName ?? null,
      match?.selectId ?? null,
      file.storedPath,
      file.alreadyPosted ? 1 : 0,
      new Date().toISOString(),
    );
    const saved = rejectionRow(id);
    if (saved === null) throw new Error("The rejection was not saved");
    return toRejection(saved);
  }

  /** Inbox files that could not be added, or could not be moved out once they were. */
  const stuck = createFailureLog({
    failed: (count, reason) =>
      count === 1
        ? `An inbox file could not be added or moved out, and was left in place (${reason}).`
        : `${count} inbox files could not be added or moved out, and were left in place (${reason}).`,
    over: "The inbox files that could not be added or moved out have now been dealt with or removed.",
  });
  const failedFiles = new Map<string, { file: Stats | undefined; retryAt: number }>();
  const doubtedAtChange = new Map<string, number>();

  async function scanInboxNow({ everything }: { everything: boolean }): Promise<ScanResult> {
    mkdirSync(dirs.rejected, { recursive: true });
    const result: ScanResult = { added: 0, rejected: 0 };
    const now = clock.now();
    const settled = now - inboxSettleMs;
    const files = readdirSync(dirs.inbox, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && !entry.name.startsWith("."),
    );
    const names = new Set(files.map((entry) => entry.name));
    stuck.keepOnly(names);
    for (const remembered of [failedFiles, doubtedAtChange]) {
      for (const name of remembered.keys()) if (!names.has(name)) remembered.delete(name);
    }
    for (const entry of files) {
      const path = join(dirs.inbox, entry.name);
      let tried: Stats | undefined;
      // One file that fails stays for the next scan and never holds up the rest.
      try {
        // The change time, which every write moves and no copier can set: a file still being
        // written is left alone even when the copier kept the photo's old modified time.
        const file = await stat(path);
        tried = file;
        const failed = failedFiles.get(entry.name);
        if (!everything && failed?.file && sameFile(failed.file, file) && now < failed.retryAt) continue;
        if (inboxSettleMs > 0 && file.ctimeMs > settled) continue;
        const inDoubt = !everything && file.ctimeMs > now - INBOX_DOUBT_MS;
        if (inDoubt) {
          const hasHole = file.blocks * 512 < file.size;
          if (hasHole || doubtedAtChange.get(entry.name) === file.ctimeMs) continue;
          if (!endsLikeWholePhoto(path, file.size) || (await hasLongZeroRun(path))) {
            doubtedAtChange.set(entry.name, file.ctimeMs);
            continue;
          }
        }

        const ingested = await ingest(path, { fileName: entry.name, source: "inbox" });
        if (inDoubt && ingested.status === "unsupported") {
          doubtedAtChange.set(entry.name, file.ctimeMs);
          continue;
        }
        if (ingested.status === "added") {
          result.added++;
          stuck.ended(entry.name);
          continue;
        }
        const target = freePath(dirs.rejected, entry.name);
        moveFile(path, target);
        try {
          recordRejection(
            { fileName: entry.name, source: "inbox", storedPath: target, alreadyPosted: false },
            ingested.status,
            "match" in ingested ? ingested.match : undefined,
          );
        } catch (error) {
          // Unrecorded, the file goes back to be seen again by the next scan.
          moveFile(target, path);
          throw error;
        }
        result.rejected++;
        stuck.ended(entry.name);
      } catch (error) {
        stuck.failed(entry.name, errorKind(error));
        failedFiles.set(entry.name, { file: tried, retryAt: clock.now() + INBOX_RETRY_MS });
      }
    }
    stuck.say();
    return result;
  }

  let looking: Promise<ScanResult> | undefined;
  let scanning: Promise<ScanResult> | undefined;

  /** The upload that added the select a duplicate matches, when it had the same name. */
  function earlierUpload(match: Match, fileName: string): { earlier: EarlierUpload } | undefined {
    const found = match.selectId === null ? null : selectRow(match.selectId);
    if (found === null || found.source !== "upload" || found.file_name !== fileName) return undefined;
    return { earlier: { select: toSelect(found), addedMsAgo: Date.now() - Date.parse(found.added_at) } };
  }

  /** The rejection already holding this very upload: it arrives again when its answer was lost. */
  async function heldAlready(
    path: string,
    options: { fileName: string; alreadyPosted: boolean },
  ): Promise<Rejection | undefined> {
    const held = db
      .query<RejectionRow, [string, 0 | 1]>(
        `SELECT * FROM rejections WHERE source = 'upload' AND reason = 'reexport'
           AND file_name = ? AND already_posted = ?`,
      )
      .all(options.fileName, options.alreadyPosted ? 1 : 0);
    for (const row of held) {
      if (row.stored_path !== null && (await sameBytes(path, row.stored_path))) return toRejection(row);
    }
    return undefined;
  }

  return {
    ingest,

    /** Settles once the photo being added has been added or refused. */
    settled(): Promise<void> {
      return serially(async () => {});
    },

    /** The folder watched for new files. */
    inboxDir: dirs.inbox,

    /**
     * Ingests every file in the inbox, moving refused ones to `inbox/rejected/`. Hidden files,
     * folders and files modified in the last few seconds are left alone. A scan asked for while
     * one runs shares its result; one asked for during a look follows it and counts what it did.
     */
    scanInbox(): Promise<ScanResult> {
      const before = looking?.catch(() => undefined);
      scanning ??= (async () => {
        const seen = await before;
        const { added, rejected } = await scanInboxNow({ everything: true });
        return { added: added + (seen?.added ?? 0), rejected: rejected + (seen?.rejected ?? 0) };
      })().finally(() => {
        scanning = undefined;
      });
      return scanning;
    },

    async lookInInbox(): Promise<ScanResult | undefined> {
      if (scanning !== undefined || looking !== undefined) return undefined;
      looking = scanInboxNow({ everything: false }).finally(() => {
        looking = undefined;
      });
      return looking;
    },

    /**
     * Adds an uploaded file. A byte-identical or unsupported file is refused outright; a likely
     * re-export is held in `held/` for review. The file at `path` is moved either way, or left
     * in place when refused.
     */
    async addUpload(
      path: string,
      options: { fileName: string; alreadyPosted: boolean },
    ): Promise<UploadResult> {
      const result = await ingest(path, { ...options, source: "upload" });
      switch (result.status) {
        case "added":
          return result;
        case "unsupported":
          return { status: "unsupported", message: UNSUPPORTED };
        case "duplicate":
          return {
            ...duplicateUpload(result.match, result.markedPosted),
            ...earlierUpload(result.match, options.fileName),
          };
        case "reexport":
          return serially(async () => {
            const already = await heldAlready(path, options);
            if (already !== undefined) return { status: "reexport", rejection: already };
            mkdirSync(dirs.held, { recursive: true });
            const held = join(dirs.held, randomUUID());
            moveFile(path, held);
            try {
              const rejection = recordRejection(
                { ...options, source: "upload", storedPath: held },
                "reexport",
                result.match,
              );
              return { status: "reexport", rejection };
            } catch (error) {
              // Unrecorded, a held file could never be reviewed.
              rmSync(held, { force: true });
              throw error;
            }
          });
      }
    },

    /** Does and answers what uploading a duplicate with this SHA-256 would, or nothing when it is new. */
    knownUpload(
      sha256: string,
      alreadyPosted: boolean,
    ): (DuplicateUpload & { selectId: string | null }) | undefined {
      const found = db
        .query<{ file_name: string; select_id: string | null }, [string]>(
          "SELECT file_name, select_id FROM fingerprints WHERE sha256 = ?",
        )
        .get(sha256);
      if (found === null) return undefined;
      const markedPosted = alreadyPosted && found.select_id !== null;
      if (markedPosted) db.query("UPDATE selects SET already_posted = 1 WHERE id = ?").run(found.select_id);
      const match = { fileName: found.file_name, selectId: found.select_id };
      return { ...duplicateUpload(match, markedPosted), selectId: match.selectId };
    },

    /** Every select, newest first. */
    list(): Select[] {
      return db
        .query<SelectRow, []>(`${SELECT_WITH_POST} ORDER BY added_at DESC, rowid DESC`)
        .all()
        .map(toSelect);
    },

    /**
     * The IDs of selects that may be picked, oldest first: never those marked as already posted,
     * published, or in a post being published. The picker builds on this.
     */
    pool(): string[] {
      return db
        .query<{ id: string }, []>(`SELECT id ${FROM_POOL}`)
        .all()
        .map((row) => row.id);
    },

    /** The selects `pool` lists, in the same order, in one statement. */
    poolSelects(): Select[] {
      return db.query<SelectRow, []>(`SELECT * ${FROM_POOL}`).all().map(toSelect);
    },

    /** The first ID `pool` lists, or undefined when the pool is empty. */
    poolHead(): string | undefined {
      return db.query<{ id: string }, []>(`SELECT id ${FROM_POOL} LIMIT 1`).get()?.id;
    },

    /** How many selects are in the pool. */
    poolSize(): number {
      return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n ${FROM_POOL}`).get()?.n ?? 0;
    },

    get(id: string): Select | undefined {
      const found = selectRow(id);
      return found === null ? undefined : toSelect(found);
    },

    /** The selects with these IDs, in no set order, in one statement however many there are. */
    getAll(ids: readonly string[]): Select[] {
      return db
        .query<SelectRow, [string]>(`${SELECT_WITH_POST} WHERE id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(ids))
        .map(toSelect);
    },

    original(id: string): { path: string; type: string } | undefined {
      const found = selectRow(id);
      return found === null ? undefined : { path: originalPath(found), type: MIME_TYPES[found.format] };
    },

    thumbnail(id: string): string | undefined {
      return selectRow(id) === null ? undefined : thumbnailPath(id);
    },

    /**
     * Deletes a select and its files. Its fingerprint stays, so the file stays blocked, and keeps
     * whether its location was hidden, for a re-export of it.
     */
    remove(id: string): boolean {
      const found = selectRow(id);
      if (found === null) return false;
      db.transaction(() => {
        db.query(
          `UPDATE fingerprints SET location_hidden = EXISTS (SELECT 1 FROM hidden_locations WHERE select_id = ?1)
           WHERE select_id = ?1`,
        ).run(id);
        db.query("DELETE FROM selects WHERE id = ?").run(id);
      })();
      rmSync(originalPath(found), { force: true });
      rmSync(thumbnailPath(id), { force: true });
      return true;
    },

    newest(): { select: string | null; rejection: string | null } {
      const first = (sql: string) => db.query<{ id: string }, []>(sql).get()?.id ?? null;
      return {
        select: first("SELECT id FROM selects ORDER BY added_at DESC, rowid DESC LIMIT 1"),
        rejection: first("SELECT id FROM rejections ORDER BY rejected_at DESC, rowid DESC LIMIT 1"),
      };
    },

    /** Files refused at ingest, newest first. */
    rejections(): Rejection[] {
      return db
        .query<RejectionRow, []>("SELECT * FROM rejections ORDER BY rejected_at DESC, rowid DESC")
        .all()
        .map(toRejection);
    },

    /** Adds a held likely re-export anyway. */
    async acceptRejection(id: string): Promise<AcceptResult> {
      const found = rejectionRow(id);
      if (found === null || found.reason !== "reexport" || found.stored_path === null) {
        return { status: "not-found" };
      }
      const path = found.stored_path;
      if (!existsSync(path)) {
        db.query("DELETE FROM rejections WHERE id = ?").run(id);
        return { status: "gone" };
      }
      const result = await ingest(path, {
        fileName: found.file_name,
        source: found.source,
        alreadyPosted: found.already_posted === 1,
        allowReexport: true,
        matchedSelectId: found.matched_select_id,
      });
      if (result.status === "added") db.query("DELETE FROM rejections WHERE id = ?").run(id);
      if (result.status === "duplicate") {
        // The same file was added since by another route: it can no longer be added.
        db.query(
          "UPDATE rejections SET reason = 'duplicate', matched_file_name = ?, matched_select_id = ? WHERE id = ?",
        ).run(result.match.fileName, result.match.selectId, id);
      }
      return result;
    },

    /** Clears a rejection from the UI. A held upload is deleted with it. */
    dismissRejection(id: string): boolean {
      const found = rejectionRow(id);
      if (found === null) return false;
      db.query("DELETE FROM rejections WHERE id = ?").run(id);
      if (found.source === "upload" && found.stored_path !== null) rmSync(found.stored_path, { force: true });
      return true;
    },
  };
}

export type Library = ReturnType<typeof createLibrary>;

/**
 * Selects with the state of the post that holds each, when one is being published or is out. A
 * post that failed for good is left out, which returns its select to the pool.
 */
const SELECT_WITH_POST = `SELECT selects.*, rowid, (
    SELECT posts.state FROM post_selects JOIN posts ON posts.id = post_selects.post_id
    WHERE post_selects.select_id = selects.id
      AND posts.state IN ('publishing', 'retrying', 'unconfirmed', 'published')
    ORDER BY posts.state = 'published' DESC, posts.state = 'unconfirmed' DESC LIMIT 1
  ) AS post_state FROM selects`;

/** The selects that may be picked, oldest first. */
const FROM_POOL = `FROM (${SELECT_WITH_POST}) WHERE already_posted = 0 AND post_state IS NULL ORDER BY added_at, rowid`;

function toSelect(row: SelectRow): Select {
  const alreadyPosted = row.already_posted === 1;
  const post =
    row.post_state === null
      ? null
      : row.post_state === "published" || row.post_state === "unconfirmed"
        ? row.post_state
        : "publishing";
  return {
    id: row.id,
    fileName: row.file_name,
    source: row.source,
    format: row.format,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    camera: row.camera,
    lens: row.lens,
    focalLength: row.focal_length,
    exposureTime: row.exposure_time,
    fNumber: row.f_number,
    iso: row.iso,
    latitude: row.latitude,
    longitude: row.longitude,
    capturedAt: row.captured_at,
    alreadyPosted,
    post,
    inPool: !alreadyPosted && post === null,
    addedAt: row.added_at,
  };
}

function toRejection(row: RejectionRow): Rejection {
  const match = { fileName: row.matched_file_name ?? "another file", selectId: row.matched_select_id };
  const message =
    row.reason === "unsupported"
      ? UNSUPPORTED
      : row.reason === "duplicate"
        ? duplicateMessage(match)
        : reexportMessage(match);
  return {
    id: row.id,
    source: row.source,
    fileName: row.file_name,
    reason: row.reason,
    message,
    canAccept: row.reason === "reexport",
    rejectedAt: row.rejected_at,
  };
}

const matchName = (match: Match) =>
  match.selectId === null ? `${match.fileName}, since deleted` : match.fileName;

export function duplicateMessage(match: Match) {
  return `Already added as ${matchName(match)}.`;
}

function duplicateUpload(match: Match, markedPosted: boolean): DuplicateUpload {
  const message = duplicateMessage(match);
  return { status: "duplicate", message: markedPosted ? `${message} Marked as already posted.` : message };
}

function reexportMessage(match: Match) {
  return `Looks like a re-export of ${matchName(match)}: the same picture, taken at the same moment.`;
}

/** True when `now` is still the file `then` described: not replaced, rewritten or touched. */
function sameFile(then: Stats, now: Stats | undefined): boolean {
  return (
    now !== undefined &&
    now.ino === then.ino &&
    now.size === then.size &&
    now.mtimeMs === then.mtimeMs &&
    now.ctimeMs === then.ctimeMs
  );
}

async function sameBytes(a: string, b: string): Promise<boolean> {
  if (!existsSync(b) || statSync(a).size !== statSync(b).size) return false;
  return (await sha256(a)) === (await sha256(b));
}

/** What went wrong, without the message: a filesystem error's message carries the photo's path. */
export function errorKind(error: unknown): string {
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code ?? error.name;
  return "unknown error";
}

/** `dir/name`, or `dir/name (2)` and so on when that is taken. */
function freePath(dir: string, name: string): string {
  const extension = extname(name);
  const stem = basename(name, extension);
  let candidate = join(dir, name);
  for (let n = 2; existsSync(candidate); n++) {
    const numbered = `${stem} (${n})${extension}`;
    // A name already at the filesystem's limit has no room for the number.
    candidate = join(dir, Buffer.byteLength(numbered) <= 255 ? numbered : `${randomUUID()}${extension}`);
  }
  return candidate;
}

/** Renames, or copies and removes when the target is on another filesystem. */
function moveFile(from: string, to: string) {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileSync(from, to);
    rmSync(from);
  }
}
