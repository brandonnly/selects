import type { Migration } from "./db";

/**
 * Every schema change, oldest first. Append only: a shipped migration is never edited,
 * removed or reordered, because its position is the schema version it produces.
 */
export const migrations: readonly Migration[] = [
  // 1: selects, the fingerprints that block duplicates, and files rejected at ingest.
  `
  CREATE TABLE selects (
    id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('upload', 'inbox')),
    format TEXT NOT NULL CHECK (format IN ('jpeg', 'png', 'tiff')),
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    camera TEXT,
    lens TEXT,
    focal_length REAL,
    exposure_time REAL,
    f_number REAL,
    iso INTEGER,
    latitude REAL,
    longitude REAL,
    captured_at TEXT,
    already_posted INTEGER NOT NULL DEFAULT 0 CHECK (already_posted IN (0, 1)),
    added_at TEXT NOT NULL
  );

  CREATE TABLE fingerprints (
    sha256 TEXT PRIMARY KEY,
    phash TEXT NOT NULL,
    captured_at TEXT,
    file_name TEXT NOT NULL,
    select_id TEXT UNIQUE REFERENCES selects (id) ON DELETE SET NULL,
    added_at TEXT NOT NULL
  );
  CREATE INDEX fingerprints_captured_at ON fingerprints (captured_at);

  CREATE TABLE rejections (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('upload', 'inbox')),
    file_name TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('unsupported', 'duplicate', 'reexport')),
    matched_file_name TEXT,
    matched_select_id TEXT REFERENCES selects (id) ON DELETE SET NULL,
    stored_path TEXT,
    already_posted INTEGER NOT NULL DEFAULT 0 CHECK (already_posted IN (0, 1)),
    rejected_at TEXT NOT NULL
  );
  `,
  // 2: settings set in the UI, one JSON value per key.
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 3: edits to a select's capture data, selects whose location is hidden, and privacy zones.
  `
  CREATE TABLE capture_edits (
    select_id TEXT NOT NULL REFERENCES selects (id) ON DELETE CASCADE,
    field TEXT NOT NULL CHECK (field IN ('camera', 'lens', 'focalLength', 'exposureTime', 'fNumber', 'iso',
      'coordinates', 'capturedAt')),
    -- The edited value as JSON. JSON null clears the field.
    value TEXT NOT NULL,
    PRIMARY KEY (select_id, field)
  );

  CREATE TABLE hidden_locations (
    select_id TEXT PRIMARY KEY REFERENCES selects (id) ON DELETE CASCADE
  );

  CREATE TABLE privacy_zones (
    id TEXT PRIMARY KEY,
    latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    radius_metres REAL NOT NULL CHECK (radius_metres > 0),
    created_at TEXT NOT NULL
  );
  `,
  // 4: a caption or alt text written for one select, in place of the template. Null takes it.
  `
  CREATE TABLE select_captions (
    select_id TEXT PRIMARY KEY REFERENCES selects (id) ON DELETE CASCADE,
    caption TEXT,
    alt_text TEXT
  );
  `,
  // 5: the connected Instagram account, and posts: what was sent, or is being sent, and of which selects.
  `
  CREATE TABLE instagram_account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    -- Secret: never returned by the API and never logged.
    token TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('connected', 'invalid')),
    connected_at INTEGER NOT NULL,
    -- When the token in use was issued or last refreshed, and when it expires. Milliseconds.
    refreshed_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE posts (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('publishing', 'retrying', 'published', 'failed', 'dry-run')),
    caption TEXT NOT NULL,
    alt_text TEXT NOT NULL,
    -- Chosen once for the post, so every attempt sends the same caption.
    hashtag_set TEXT,
    -- The published capture data the caption was built from, as JSON: a change means build again.
    capture TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    -- The bucket object holding the frame, while it is there.
    object_key TEXT,
    -- The Instagram media container, and when publishing it was asked for. Instagram publishes a
    -- container once, so a container that may have been published is checked, never replaced.
    container_id TEXT,
    publish_requested_at INTEGER,
    media_id TEXT,
    permalink TEXT,
    error TEXT,
    -- What a dry run did, as JSON.
    report TEXT,
    created_at INTEGER NOT NULL,
    published_at INTEGER
  );
  CREATE INDEX posts_state ON posts (state);

  -- The selects in a post, in order. One today; several when carousels come.
  CREATE TABLE post_selects (
    post_id TEXT NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    select_id TEXT REFERENCES selects (id) ON DELETE SET NULL,
    PRIMARY KEY (post_id, position)
  );
  CREATE INDEX post_selects_select ON post_selects (select_id);
  `,
  // 6: posts gain `unconfirmed` (Instagram was asked to publish and its answer is not known) and
  // the Instagram mode that made them; an account's expiry may be unknown until a refresh works;
  // frames whose deletion from the bucket failed are kept to be deleted again. SQLite changes a
  // CHECK only by building the table again; post_selects is built again with posts so that
  // dropping the old posts table never cascades to it.
  `
  CREATE TABLE posts_v6 (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL
      CHECK (state IN ('publishing', 'retrying', 'unconfirmed', 'published', 'failed', 'dry-run')),
    -- Which Instagram made the post: the fake server or the real one. Null before version 6.
    mode TEXT CHECK (mode IN ('fake', 'live')),
    caption TEXT NOT NULL,
    alt_text TEXT NOT NULL,
    hashtag_set TEXT,
    capture TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    -- The next attempt, or for an unconfirmed post the next check on its container.
    next_attempt_at INTEGER,
    object_key TEXT,
    container_id TEXT,
    publish_requested_at INTEGER,
    media_id TEXT,
    permalink TEXT,
    error TEXT,
    report TEXT,
    created_at INTEGER NOT NULL,
    published_at INTEGER
  );
  INSERT INTO posts_v6 (id, state, caption, alt_text, hashtag_set, capture, attempts, next_attempt_at,
    object_key, container_id, publish_requested_at, media_id, permalink, error, report, created_at, published_at)
  SELECT id, state, caption, alt_text, hashtag_set, capture, attempts, next_attempt_at,
    object_key, container_id, publish_requested_at, media_id, permalink, error, report, created_at, published_at
  FROM posts ORDER BY rowid;

  CREATE TABLE post_selects_v6 (
    post_id TEXT NOT NULL REFERENCES posts_v6 (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    select_id TEXT REFERENCES selects (id) ON DELETE SET NULL,
    PRIMARY KEY (post_id, position)
  );
  INSERT INTO post_selects_v6 (post_id, position, select_id)
  SELECT post_id, position, select_id FROM post_selects;

  DROP TABLE post_selects;
  DROP TABLE posts;
  ALTER TABLE posts_v6 RENAME TO posts;
  ALTER TABLE post_selects_v6 RENAME TO post_selects;
  CREATE INDEX posts_state ON posts (state);
  CREATE INDEX post_selects_select ON post_selects (select_id);

  CREATE TABLE instagram_account_v6 (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    -- Secret: never returned by the API and never logged.
    token TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('connected', 'invalid')),
    connected_at INTEGER NOT NULL,
    refreshed_at INTEGER NOT NULL,
    -- Null until a refresh has told the token's real expiry.
    expires_at INTEGER,
    -- How the last refresh went: 'too-new' when the token was too new to refresh when pasted,
    -- 'failed' when it could not be refreshed for another reason.
    refresh TEXT NOT NULL DEFAULT 'refreshed' CHECK (refresh IN ('refreshed', 'too-new', 'failed'))
  );
  INSERT INTO instagram_account_v6 (id, token, user_id, username, status, connected_at, refreshed_at, expires_at)
  SELECT id, token, user_id, username, status, connected_at, refreshed_at, expires_at FROM instagram_account;
  DROP TABLE instagram_account;
  ALTER TABLE instagram_account_v6 RENAME TO instagram_account;

  -- Bucket objects to delete: a frame whose deletion failed is kept here and tried again.
  CREATE TABLE bucket_cleanup (
    key TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL
  );
  `,
  // 7: what a post was confirmed with, so it is never sent to another account or with other
  // content: the account, and a fingerprint of everything it is built from but the location,
  // which may still be withheld later. Bucket objects to delete record which bucket holds them,
  // and the fake account has its own table.
  `
  ALTER TABLE posts ADD COLUMN account_id TEXT;
  ALTER TABLE posts ADD COLUMN confirmed TEXT;
  ALTER TABLE bucket_cleanup ADD COLUMN mode TEXT;

  -- The account connected in fake mode, kept apart so the fake never reads or rewrites the
  -- real account's token.
  CREATE TABLE instagram_account_fake (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('connected', 'invalid')),
    connected_at INTEGER NOT NULL,
    refreshed_at INTEGER NOT NULL,
    expires_at INTEGER,
    refresh TEXT NOT NULL DEFAULT 'refreshed' CHECK (refresh IN ('refreshed', 'too-new', 'failed'))
  );
  `,
  // 8: gallery output. One row per post written to the gallery, holding its public objects; and
  // with each post, its caption and alt text as they read with its location withheld.
  // Self-contained, so it can take any position.
  `
  -- Built with the caption when the post is sent: the caption and alt text with the coordinates
  -- left out, with the same templates and hashtag set. Empty for text written by hand.
  ALTER TABLE posts ADD COLUMN withheld_caption TEXT;
  ALTER TABLE posts ADD COLUMN withheld_alt_text TEXT;
  -- 1 when the post was recorded as published with gallery output on, in that same update: the
  -- gallery takes it in, frame and all, even after a stop, and the publisher leaves its frame.
  ALTER TABLE posts ADD COLUMN to_gallery INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE gallery_posts (
    post_id TEXT PRIMARY KEY REFERENCES posts (id),
    -- The mode of the post, and so the bucket its objects are in.
    mode TEXT NOT NULL CHECK (mode IN ('fake', 'live')),
    -- 'writing': its clean image is not yet stored. 'written': listed in the manifest.
    -- 'removing': taken out of the manifest, then its objects are deleted. 'removed': done.
    state TEXT NOT NULL CHECK (state IN ('writing', 'written', 'removing', 'removed')),
    -- Keys only: each URL is built from the public base URL when the manifest is written.
    image_key TEXT,
    image_width INTEGER,
    image_height INTEGER,
    -- The framed image Instagram was given, kept for the gallery. Null when it was not kept, or
    -- once it was deleted for printing coordinates withheld since.
    frame_key TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    error TEXT,
    added_at INTEGER NOT NULL
  );
  CREATE INDEX gallery_posts_state ON gallery_posts (mode, state);
  `,
  // 9: the queue, and each time a slot comes round: when it posts, with its random spread drawn
  // once so a restart never moves it, its next up, and what became of it. A slot comes round at
  // most once a day, so (slot, date) is the key that keeps it from posting twice.
  `
  CREATE TABLE queue (
    select_id TEXT PRIMARY KEY REFERENCES selects (id) ON DELETE CASCADE,
    position INTEGER NOT NULL
  );

  CREATE TABLE slot_runs (
    slot_id TEXT NOT NULL,
    -- The slot's day, in the install's timezone.
    date TEXT NOT NULL,
    -- The slot's time that day, and that time with the random spread added. Milliseconds.
    slot_at INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    -- Next up: the select to post, chosen a day ahead. Content is built only when it posts.
    select_id TEXT REFERENCES selects (id) ON DELETE SET NULL,
    picked TEXT CHECK (picked IN ('queue', 'pool', 'swap')),
    -- Selects swapped away for this slot, as a JSON list.
    passed TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN ('planned', 'skipped', 'posting', 'posted', 'dry-run', 'missed', 'late',
      'paused', 'empty', 'unavailable', 'failed')),
    -- Set before the publisher is called, so a restart finds a slot that was firing.
    claimed_at INTEGER,
    post_id TEXT REFERENCES posts (id) ON DELETE SET NULL,
    note TEXT,
    PRIMARY KEY (slot_id, date)
  );
  CREATE INDEX slot_runs_due ON slot_runs (state, due_at);

  -- Why a post failed for good: 'select' when Instagram refused the select's own image or
  -- caption, so trying it again as it is would fail again. Null for any other failure.
  ALTER TABLE posts ADD COLUMN failure_kind TEXT CHECK (failure_kind IN ('select'));
  -- When Selects saw each post fail for good. While a select's latest post is a failure seen
  -- less than 7 days ago and not cleared by its owner, slots pass the select over.
  CREATE TABLE post_failures (
    post_id TEXT PRIMARY KEY REFERENCES posts (id) ON DELETE CASCADE,
    failed_at INTEGER NOT NULL,
    cleared INTEGER NOT NULL DEFAULT 0 CHECK (cleared IN (0, 1))
  );
  -- Posts that failed before this was kept count from when they were made.
  INSERT INTO post_failures (post_id, failed_at) SELECT id, created_at FROM posts WHERE state = 'failed';
  `,
  // 10: whether text written for a select may still give a location that is not published now.
  // Self-contained, so it can take any position.
  `
  -- 1 when the text was last saved while the select's location was published, or its owner was not
  -- told that it wasn't. Text saved before this was kept counts as such: when it was is not known.
  ALTER TABLE select_captions ADD COLUMN saved_published INTEGER NOT NULL DEFAULT 1
    CHECK (saved_published IN (0, 1));
  -- 1 when the post was built with no published location and text saved with its owner knowing
  -- that. Null for a post built before this was kept.
  ALTER TABLE posts ADD COLUMN own_text_checked INTEGER CHECK (own_text_checked IN (0, 1));
  `,
  // 11: coordinates typed for a select that were since cleared or replaced, so text that still has
  // them is not posted while its location is not published. Self-contained, as 10 is.
  `
  -- Private: only compared with text written for the select, and deleted with it.
  CREATE TABLE past_coordinates (
    select_id TEXT NOT NULL REFERENCES selects (id) ON DELETE CASCADE,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    PRIMARY KEY (select_id, latitude, longitude)
  );
  `,
  // 12: whether a deleted select's location was hidden, so a re-export of it stays hidden. Null
  // when not known: the select is still here, or was deleted before this was kept.
  `
  ALTER TABLE fingerprints ADD COLUMN location_hidden INTEGER CHECK (location_hidden IN (0, 1));
  `,
];
