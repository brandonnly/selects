import type { Database } from "bun:sqlite";
import type { Library, Select } from "./library";
import type { CaptureData } from "./photo";
import { insideZone, type Point, type Zone, type Zones } from "./zones";

/** The capture data fields that can be edited per select. Coordinates are one field. */
export const EDITABLE_FIELDS = [
  "camera",
  "lens",
  "focalLength",
  "exposureTime",
  "fNumber",
  "iso",
  "coordinates",
  "capturedAt",
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

/**
 * A select's edits. A field left out is the file's own; a field set to null is cleared, and left
 * off like one the file lacks.
 */
export type CaptureEdits = {
  camera?: string | null;
  lens?: string | null;
  focalLength?: number | null;
  exposureTime?: number | null;
  fNumber?: number | null;
  iso?: number | null;
  coordinates?: Point | null;
  capturedAt?: string | null;
};

/** Why a select's coordinates are not published. */
export type Withheld =
  /** Neither the file nor an edit gives it coordinates. */
  | "no-coordinates"
  /** Its location is hidden on its own. */
  | "hidden"
  /** It was taken inside a privacy zone. */
  | "privacy-zone";

declare const published: unique symbol;

/**
 * A select's capture data as it may be published: edits applied, and no coordinates when they
 * are withheld. Only `publishCapture` makes one, so everything that publishes (the frame, the
 * caption, the manifest) can take only this and never a select's raw data.
 */
export type PublishedCapture = CaptureData & { readonly [published]: true };

export type PrivacyRules = { locationHidden: boolean; zones: readonly Zone[] };

/** The capture data with the edits applied. */
export function applyEdits(file: CaptureData, edits: CaptureEdits): CaptureData {
  const edited: CaptureData = { ...file };
  for (const field of EDITABLE_FIELDS) {
    if (!(field in edits) || edits[field] === undefined) continue;
    if (field === "coordinates") {
      edited.latitude = edits.coordinates?.latitude ?? null;
      edited.longitude = edits.coordinates?.longitude ?? null;
    } else {
      // Each other edit has the same name and type as its field.
      (edited as Record<string, unknown>)[field] = edits[field];
    }
  }
  return edited;
}

/**
 * Why the coordinates of capture data (edits applied) may not be published, or null when they
 * may. A zone withholds a select whether the file's own location or its edited one is inside:
 * moving the coordinates by an edit never takes a photo taken in a zone out of it.
 */
export function locationWithheld(
  capture: CaptureData,
  rules: PrivacyRules,
  file: CaptureData = capture,
): Withheld | null {
  const { latitude, longitude } = capture;
  if (latitude === null || longitude === null) return "no-coordinates";
  if (rules.locationHidden) return "hidden";
  const places = [{ latitude, longitude }];
  if (file.latitude !== null && file.longitude !== null) {
    places.push({ latitude: file.latitude, longitude: file.longitude });
  }
  if (rules.zones.some((zone) => places.some((place) => insideZone(place, zone)))) return "privacy-zone";
  return null;
}

/** Capture data as it may be published: the edits applied and the privacy rules kept. */
export function publishCapture(
  file: CaptureData,
  edits: CaptureEdits,
  rules: PrivacyRules,
): PublishedCapture {
  const edited = applyEdits(file, edits);
  const withheld = locationWithheld(edited, rules, file);
  return (withheld === null ? edited : { ...edited, latitude: null, longitude: null }) as PublishedCapture;
}

/** True for a moment written `YYYY-MM-DDTHH:MM:SS` that exists on the calendar. */
export function isCaptureTime(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === value;
}

/** A select's capture data in every form the UI shows. */
export type CaptureView = {
  /** As read from the file at ingest. */
  file: CaptureData;
  edits: CaptureEdits;
  /** With the edits applied, as its owner sees it. */
  edited: CaptureData;
  locationHidden: boolean;
  /** As the frame, caption and manifest give it. */
  published: CaptureData;
  withheld: Withheld | null;
};

/**
 * Per-select edits to capture data and the per-select location switch, kept in the database. The
 * original file is never touched. `published` is the one way to a select's capture data for
 * anything that leaves the install.
 */
export function createCaptures({ db, library, zones }: { db: Database; library: Library; zones: Zones }) {
  const editsOf = (id: string): CaptureEdits =>
    toEdits(
      db.query<EditRow, [string]>("SELECT field, value FROM capture_edits WHERE select_id = ?").all(id),
    );
  /** The edits of every select that has any, by select ID, in one statement however many there are. */
  const allEdits = (): Map<string, CaptureEdits> => {
    const rows = db
      .query<EditRow & { select_id: string }, []>("SELECT select_id, field, value FROM capture_edits")
      .all();
    const bySelect = new Map<string, EditRow[]>();
    for (const row of rows) {
      const its = bySelect.get(row.select_id);
      if (its === undefined) bySelect.set(row.select_id, [row]);
      else its.push(row);
    }
    return new Map([...bySelect].map(([id, its]) => [id, toEdits(its)]));
  };
  const isHidden = (id: string) =>
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM hidden_locations WHERE select_id = ?")
      .get(id)?.n === 1;

  function view(select: Select): CaptureView {
    const file = captureData(select);
    const edits = editsOf(select.id);
    const rules = { locationHidden: isHidden(select.id), zones: zones.list() };
    const edited = applyEdits(file, edits);
    return {
      file,
      edits,
      edited,
      locationHidden: rules.locationHidden,
      published: publishCapture(file, edits, rules),
      withheld: locationWithheld(edited, rules, file),
    };
  }

  return {
    /**
     * A select's capture data as it may be published, or undefined when there is no such
     * select. The frame, captions, the manifest and the publisher all take capture data from here.
     */
    published(id: string): PublishedCapture | undefined {
      const select = library.get(id);
      if (select === undefined) return undefined;
      return publishCapture(captureData(select), editsOf(id), {
        locationHidden: isHidden(id),
        zones: zones.list(),
      });
    },

    /**
     * `published` for many selects, by ID, in as many statements however many there are. A select
     * that does not exist is left out. True only of the moment it is read: never kept.
     */
    publishedAll(ids: readonly string[]): Map<string, PublishedCapture> {
      const edits = allEdits();
      const hidden = new Set(
        db
          .query<{ select_id: string }, []>("SELECT select_id FROM hidden_locations")
          .all()
          .map((row) => row.select_id),
      );
      const currentZones = zones.list();
      return new Map(
        library.getAll(ids).map((select) => [
          select.id,
          publishCapture(captureData(select), edits.get(select.id) ?? {}, {
            locationHidden: hidden.has(select.id),
            zones: currentZones,
          }),
        ]),
      );
    },

    view(id: string): CaptureView | undefined {
      const select = library.get(id);
      return select === undefined ? undefined : view(select);
    },

    /**
     * Every place known for a select whose location is not published: the file's, the edited one, and
     * those typed for it before. Undefined when it is published, and empty when it never had
     * coordinates. Only to compare text with: never published, shown or logged.
     */
    privatePlaces(id: string): Point[] | undefined {
      const select = library.get(id);
      if (select === undefined) return undefined;
      const { file, edited, published } = view(select);
      if (published.latitude !== null && published.longitude !== null) return undefined;
      const past = db
        .query<Point, [string]>("SELECT latitude, longitude FROM past_coordinates WHERE select_id = ?")
        .all(id);
      return [file, edited, ...past].flatMap(({ latitude, longitude }) =>
        latitude === null || longitude === null ? [] : [{ latitude, longitude }],
      );
    },

    /** Replaces a select's edits and location switch. Undefined when there is no such select. */
    save(id: string, change: { edits: CaptureEdits; locationHidden: boolean }): CaptureView | undefined {
      const select = library.get(id);
      if (select === undefined) return undefined;
      db.transaction(() => {
        const before = editsOf(id).coordinates;
        const after = change.edits.coordinates;
        if (before && (before.latitude !== after?.latitude || before.longitude !== after?.longitude)) {
          db.query(
            "INSERT OR IGNORE INTO past_coordinates (select_id, latitude, longitude) VALUES (?, ?, ?)",
          ).run(id, before.latitude, before.longitude);
        }
        db.query("DELETE FROM capture_edits WHERE select_id = ?").run(id);
        for (const field of EDITABLE_FIELDS) {
          const value = change.edits[field];
          if (value === undefined) continue;
          db.query("INSERT INTO capture_edits (select_id, field, value) VALUES (?, ?, ?)").run(
            id,
            field,
            JSON.stringify(value),
          );
        }
        if (change.locationHidden) {
          db.query("INSERT OR IGNORE INTO hidden_locations (select_id) VALUES (?)").run(id);
        } else {
          db.query("DELETE FROM hidden_locations WHERE select_id = ?").run(id);
        }
      })();
      return view(select);
    },

    /**
     * Where a select was taken, for making a privacy zone around it: the file's own location,
     * or an edited one when the file has none. Null when it has no coordinates, undefined when
     * there is no such select. Never for publishing.
     */
    location(id: string): Point | null | undefined {
      const select = library.get(id);
      if (select === undefined) return undefined;
      const file = captureData(select);
      const { latitude, longitude } =
        file.latitude !== null && file.longitude !== null ? file : applyEdits(file, editsOf(id));
      return latitude === null || longitude === null ? null : { latitude, longitude };
    },

    /**
     * Gives a select added as a re-export the privacy of the select it was matched to: a
     * location hidden on the first stays hidden on the second.
     */
    inherit(fromId: string, toId: string): void {
      if (isHidden(fromId)) {
        db.query("INSERT OR IGNORE INTO hidden_locations (select_id) VALUES (?)").run(toId);
      }
    },

    /** The select as its owner sees it in the Library: edits applied, coordinates kept. */
    withEdits(select: Select): Select {
      return withEditsApplied(select, editsOf(select.id));
    },

    /** `withEdits` for many selects, in their order, reading the edits once for all of them. */
    withEditsAll(selects: readonly Select[]): Select[] {
      const edits = allEdits();
      return selects.map((select) => withEditsApplied(select, edits.get(select.id) ?? {}));
    },
  };
}

export type Captures = ReturnType<typeof createCaptures>;

type EditRow = { field: EditableField; value: string };

/** One select's edits from its rows. */
function toEdits(rows: readonly EditRow[]): CaptureEdits {
  const edits: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      edits[row.field] = JSON.parse(row.value);
    } catch {
      // A value that cannot be read clears its field, which never adds anything to publish.
      edits[row.field] = null;
    }
  }
  return edits as CaptureEdits;
}

const withEditsApplied = (select: Select, edits: CaptureEdits): Select => ({
  ...select,
  ...applyEdits(captureData(select), edits),
});

function captureData(select: Select): CaptureData {
  return {
    camera: select.camera,
    lens: select.lens,
    focalLength: select.focalLength,
    exposureTime: select.exposureTime,
    fNumber: select.fNumber,
    iso: select.iso,
    latitude: select.latitude,
    longitude: select.longitude,
    capturedAt: select.capturedAt,
  };
}
