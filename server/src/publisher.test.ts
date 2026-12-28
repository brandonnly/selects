import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { type Bucket, BucketError, createBucket } from "./bucket";
import { createCaptionStore } from "./caption-store";
import { createCaptures } from "./capture";
import { createFakeClock, type FakeClock, MINUTE } from "./clock";
import { BucketSettings } from "./config";
import { openDatabase } from "./db";
import { createFakeBucket, FAKE_BUCKET_KEYS, type FakeBucket } from "./fake-bucket";
import { createFakeInstagram, type FakeInstagram } from "./fake-instagram";
import { type FixtureName, generateFixtures } from "./fixtures";
import { createFrameOnceRenderer } from "./frame-once";
import { createInstagramApi, type InstagramApi } from "./instagram";
import { createInstagramAccount } from "./instagram-account";
import { createLibrary, type Library } from "./library";
import { migrations } from "./migrations";
import {
  createPublisher,
  type Publisher,
  type PublisherOptions,
  RETRY_DELAYS,
  UNCONFIRMED_CHECK_MS,
} from "./publisher";
import { createSettings } from "./settings";
import { createZones } from "./zones";

const TOKEN = "IGfake-publisher-token-0001";
const SECOND = 1000;

let fixtureDir: string;
let fixtures: Record<FixtureName, string>;
beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "selects-publisher-fixtures-"));
  fixtures = await generateFixtures(fixtureDir);
});
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

let dataDir: string;
let db: Database;
let clock: FakeClock;
let instagram: FakeInstagram;
let fakeBucket: FakeBucket;
let library: Library;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "selects-publisher-"));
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

/** Caption templates whose output is easy to read: ISO, coordinates, then the hashtag set. */
const TEMPLATES = {
  caption: "{iso}\n{coordinates}\n\n{hashtags}",
  altText: "Photograph[ with {camera}]",
  hashtagSets: [
    { name: "Film", tags: ["#film", "#35mm"] },
    { name: "Night", tags: ["#night"] },
  ],
};

/** Everything a publisher needs, against the fakes. Each piece can be swapped by a test. */
function setup(
  options: {
    publicBaseUrl?: string;
    noBucket?: boolean;
    connect?: boolean;
    wrapBucket?: (bucket: Bucket) => Bucket;
    wrapApi?: (api: InstagramApi) => InstagramApi;
    renderer?: PublisherOptions["renderer"];
    mode?: PublisherOptions["mode"];
    onSettled?: PublisherOptions["onSettled"];
    random?: PublisherOptions["random"];
  } = {},
) {
  const zones = createZones(db);
  const captures = createCaptures({ db, library, zones });
  const settings = createSettings(db);
  const captionStore = createCaptionStore(db);
  captionStore.setTemplates(TEMPLATES);
  const realApi = createInstagramApi({ baseUrl: instagram.url });
  const api = options.wrapApi?.(realApi) ?? realApi;
  const account = createInstagramAccount({ db, api, clock, mode: options.mode ?? "fake" });
  const bucket = createBucket(
    new BucketSettings(fakeBucket.endpoint, fakeBucket.name, "auto", options.publicBaseUrl, FAKE_BUCKET_KEYS),
  );
  const renderer = createFrameOnceRenderer({ dataDir });
  const publisher = createPublisher({
    db,
    dataDir,
    library,
    captures,
    renderer: options.renderer ?? renderer,
    settings,
    captionStore,
    account,
    api,
    bucket: options.noBucket
      ? { missing: ["BUCKET_ENDPOINT", "BUCKET_NAME"] }
      : (options.wrapBucket?.(bucket) ?? bucket),
    clock,
    mode: options.mode ?? "fake",
    random: options.random ?? (() => 0),
    onSettled: options.onSettled,
  });
  return { publisher, zones, captures, settings, captionStore, account, renderer };
}

async function connect(account: ReturnType<typeof setup>["account"]) {
  instagram.addAccount(TOKEN, { userId: "1784140001", username: "selects_test" });
  await account.connect(TOKEN);
}

async function addSelect(name: FixtureName): Promise<string> {
  const copy = join(dataDir, `incoming-${basename(fixtures[name])}`);
  copyFileSync(fixtures[name], copy);
  const result = await library.addUpload(copy, { fileName: basename(fixtures[name]), alreadyPosted: false });
  if (result.status !== "added") throw new Error(`could not add ${name}`);
  return result.select.id;
}

async function postNow(publisher: Publisher, selectId: string, options: { dryRun?: boolean } = {}) {
  const result = await publisher.publish({ selectIds: [selectId], dryRun: options.dryRun ?? false });
  if (result.status !== "started") throw new Error(`publish was ${result.status}`);
  return result.done;
}

/** Runs the retries that are due after the clock moves on by `ms`. */
async function after(publisher: Publisher, ms: number) {
  clock.advance(ms);
  await publisher.runDue();
}

/** Lets an attempt left hanging by a simulated stop finish, before the database closes. */
async function stopStale(done: Promise<unknown>) {
  await instagram.stop();
  await done.catch(() => {});
}

const PORTRAIT_CAPTION = `ISO 400\n10°30'00"N 40°15'00"W\n\n#film #35mm`;

describe("post now", () => {
  test("renders the frame, uploads it, publishes it with its caption and alt text, and records the permalink", async () => {
    const { publisher, account, renderer, captures, settings } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    const post = await postNow(publisher, id);

    expect(instagram.media).toHaveLength(1);
    const [media] = instagram.media;
    expect(media?.caption).toBe(PORTRAIT_CAPTION);
    expect(media?.altText).toBe("Photograph with Fixture Optics FX-1");
    // What Instagram fetched is the frame, as the renderer makes it for this select.
    const expected = await renderer.render(
      // biome-ignore lint/style/noNonNullAssertion: the select was just added.
      { path: library.original(id)!.path, capture: captures.published(id)! },
      settings.frame(),
    );
    expect(new Uint8Array(media?.image ?? [])).toEqual(new Uint8Array(expected));
    const meta = await sharp(media?.image).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 1440, 1800]);

    expect(post.state).toBe("published");
    expect(post.permalink).toBe(media?.permalink ?? "missing");
    expect(post.selectIds).toEqual([id]);
    expect(post.caption).toBe(PORTRAIT_CAPTION);
    expect(publisher.posts().map((p) => p.id)).toEqual([post.id]);
  });

  test("uploads the frame under a random key that is not the file name", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    const fetched = new URL(instagram.fetches[0]?.url ?? "http://missing");
    expect(fetched.pathname).toMatch(/^\/selects\/frames\/[0-9a-f-]{36}\.jpg$/);
    expect(fetched.href).not.toContain("portrait");
    const put = fakeBucket.requests.find((request) => request.method === "PUT");
    expect(put?.path).toBe(fetched.pathname);
  });

  test("moves the select out of the pool", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const other = await addSelect("square");

    await postNow(publisher, id);

    expect(library.pool()).toEqual([other]);
    expect(library.get(id)?.inPool).toBe(false);
  });

  test("never posts a select twice", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    await postNow(publisher, id);

    const again = await publisher.publish({ selectIds: [id], dryRun: false });

    expect(again.status).toBe("not-in-pool");
    expect(instagram.media).toHaveLength(1);
  });

  test("refuses a second post of a select while the first is still being published", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    const [first, second] = await Promise.all([
      publisher.publish({ selectIds: [id], dryRun: false }),
      publisher.publish({ selectIds: [id], dryRun: false }),
    ]);
    if (first.status === "started") await first.done;

    expect([first.status, second.status].sort()).toEqual(["not-in-pool", "started"]);
    expect(instagram.media).toHaveLength(1);
  });

  test("deletes the framed image from the bucket once it is published", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    expect(fakeBucket.objects.size).toBe(0);
  });

  test("waits for Instagram to finish processing the image before publishing it", async () => {
    const { publisher, account } = setup();
    await connect(account);
    instagram.setProcessingPolls(4);
    const id = await addSelect("portrait");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("published");
    expect(instagram.requests.filter((r) => r.operation === "status").length).toBeGreaterThanOrEqual(5);
  });

  test("is published at the first check after Instagram finishes the image", async () => {
    const { publisher, account } = setup();
    await connect(account);
    instagram.setProcessingPolls(2);
    const id = await addSelect("portrait");
    const started = clock.now();

    const post = await postNow(publisher, id);

    expect(post.state).toBe("published");
    expect((post.publishedAt ?? 0) - started).toBe(3 * SECOND);
    expect(instagram.requests.filter((r) => r.operation === "status")).toHaveLength(3);
  });

  test.each([
    { answersIn: 0, checks: [0, 1, 3, 7, 15, 30, 60, 120, 180, 240, 300] },
    { answersIn: 10, checks: [0, 11, 23, 37, 55, 80, 120, 190, 260, 300] },
  ])(
    "checks a container often at first, then once a minute, for five minutes, when each answer takes $answersIn s",
    async ({ answersIn, checks }) => {
      const checked: number[] = [];
      const { publisher, account } = setup({
        wrapApi: (api) => ({
          ...api,
          async containerStatus(...args) {
            checked.push(clock.now());
            clock.advance(answersIn * SECOND);
            return api.containerStatus(...args);
          },
        }),
      });
      await connect(account);
      instagram.setProcessingPolls(1000);
      const id = await addSelect("portrait");

      const post = await postNow(publisher, id);

      expect(post.state).toBe("retrying");
      expect(post.error).toContain("took too long");
      expect(checked.map((at) => (at - (checked[0] ?? at)) / SECOND)).toEqual([...checks]);
      expect(instagram.media).toHaveLength(0);
    },
  );

  test("is unavailable without a bucket, naming what is missing", async () => {
    const { publisher, account } = setup({ noBucket: true });
    await connect(account);
    const id = await addSelect("portrait");

    const result = await publisher.publish({ selectIds: [id], dryRun: false });

    expect(result).toEqual({
      status: "unavailable",
      problems: ["The bucket is not configured: set BUCKET_ENDPOINT and BUCKET_NAME."],
    });
    expect(library.pool()).toEqual([id]);
  });

  test("is unavailable without a connected Instagram account", async () => {
    const { publisher } = setup();
    const id = await addSelect("portrait");

    const result = await publisher.publish({ selectIds: [id], dryRun: false });

    expect(result).toEqual({ status: "unavailable", problems: ["No Instagram account is connected."] });
    expect(fakeBucket.objects.size).toBe(0);
  });
});

describe("the URL Instagram is given", () => {
  test("is the public URL when the bucket has a public base URL", async () => {
    const { publisher, account } = setup({ publicBaseUrl: fakeBucket.publicBaseUrl });
    await connect(account);
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    expect(instagram.fetches[0]?.url).toMatch(
      new RegExp(`^${fakeBucket.publicBaseUrl}/frames/[0-9a-f-]{36}\\.jpg$`),
    );
    expect(instagram.fetches[0]?.status).toBe(200);
  });

  test("is a one-hour presigned link when there is no public base URL", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    const url = new URL(instagram.fetches[0]?.url ?? "http://missing");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).not.toBeNull();
    expect(instagram.fetches[0]?.status).toBe(200);
  });
});

describe("a failed publish", () => {
  test("retries three times over about fifteen minutes, then returns the select to the pool", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient", "transient", "transient", "transient");
    const started = clock.now();

    let post = await postNow(publisher, id);
    expect(post.state).toBe("retrying");
    expect(library.pool()).toEqual([]);

    const waits: number[] = [];
    while (post.state === "retrying") {
      const wait = (post.nextAttemptAt ?? 0) - clock.now();
      waits.push(wait);
      // Not yet due: nothing happens.
      await after(publisher, wait - 1000);
      expect(publisher.post(post.id)?.attempts).toBe(post.attempts);
      await after(publisher, 1000);
      post = publisher.post(post.id) ?? post;
    }

    expect(waits).toHaveLength(3);
    expect(post.attempts).toBe(4);
    expect(post.state).toBe("failed");
    expect(post.error).toContain("Service temporarily unavailable");
    const elapsed = clock.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(12 * MINUTE);
    expect(elapsed).toBeLessThanOrEqual(18 * MINUTE);
    expect(library.pool()).toEqual([id]);
    expect(instagram.media).toHaveLength(0);
  });

  test("is attempted once when due, and keeps its waits however often the timer fires", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient", "transient", "transient", "transient");

    let post = await postNow(publisher, id);
    const waits: number[] = [];
    while (post.state === "retrying") {
      const wait = (post.nextAttemptAt ?? 0) - clock.now();
      waits.push(wait);
      clock.advance(wait);
      // The timer fires several times while the due attempt is still running.
      await Promise.all([publisher.runDue(), publisher.runDue(), publisher.runDue()]);
      const next = publisher.post(post.id) ?? post;
      expect(next.attempts).toBe(post.attempts + 1);
      post = next;
    }

    expect(waits).toEqual(RETRY_DELAYS.slice());
    expect(post.attempts).toBe(4);
  });

  test("that succeeds on a retry is published once, with the same hashtag set", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    // The first container is made with its caption, then checking on it fails.
    instagram.fail("status", "transient");

    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    expect(first.hashtagSet).toBe("Film");
    await after(publisher, 2 * MINUTE);

    const post = publisher.post(first.id);
    expect(post?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
    expect(instagram.containers().map((c) => c.caption)).toEqual([PORTRAIT_CAPTION, PORTRAIT_CAPTION]);
  });

  test("retries a rate limit", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "rate-limit");

    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    await after(publisher, 2 * MINUTE);

    expect(publisher.post(first.id)?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
  });

  test("stops checking a container at Instagram's own rate limit, and never blames the photo", async () => {
    const { publisher, account } = setup();
    await connect(account);
    instagram.setProcessingPolls(1000);
    const id = await addSelect("portrait");
    const statusChecks = () => instagram.requests.filter((r) => r.operation === "status").length;
    const limitAfterTwoSleeps = () => {
      let sleeps = 0;
      clock.sleep = async (ms) => {
        clock.advance(ms);
        if (++sleeps === 2) instagram.fail("status", "account-rate-limit");
      };
    };
    limitAfterTwoSleeps();

    let post = await postNow(publisher, id);
    expect(statusChecks()).toBe(3);
    expect(post).toMatchObject({ state: "retrying", nextAttemptAt: clock.now() + RETRY_DELAYS[0] });
    while (post.state === "retrying") {
      limitAfterTwoSleeps();
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }

    expect(post).toMatchObject({ state: "failed", attempts: 4 });
    expect(post.error).toContain("too many calls");
    expect(db.query("SELECT failure_kind FROM posts WHERE id = ?").get(post.id)).toEqual({
      failure_kind: null,
    });
    expect(library.pool()).toEqual([id]);
    expect(instagram.media).toHaveLength(0);
  });

  test("refused by Instagram for its image fails at once with Instagram's reason, and frees the select", async () => {
    // A frame of an aspect ratio Instagram refuses.
    const wide = await sharp({ create: { width: 1440, height: 400, channels: 3, background: "#808080" } })
      .jpeg()
      .toBuffer();
    const { publisher, account } = setup({ renderer: { render: async () => wide } });
    await connect(account);
    const id = await addSelect("portrait");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
    expect(post.error).toContain("aspect ratio");
    expect(library.pool()).toEqual([id]);
  });

  test("refused for a missing permission fails at once and asks for a token with the right permissions", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "permission");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
    expect(post.error).toContain("instagram_business_content_publish");
    expect(library.pool()).toEqual([id]);
  });

  test("restricted by Instagram as spam fails at once, and is not retried as a rate limit", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "spam");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
    expect(post.error).toContain("restrict certain activity");
    expect(library.pool()).toEqual([id]);
  });

  test("refused for a reason Selects does not know fails at once", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "invalid");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
  });

  test("retries a bucket that fails for a while", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    fakeBucket.failNext(1);

    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    await after(publisher, 2 * MINUTE);

    expect(publisher.post(first.id)?.state).toBe("published");
  });

  test("with a caption over Instagram's limit fails at once, sends nothing and frees the select", async () => {
    const { publisher, account, captionStore } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    captionStore.setOverride(id, { caption: `${"#tag ".repeat(31)}`.trim(), altText: null });

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
    expect(post.error).toContain("31 hashtags, over Instagram's limit of 30");
    expect(fakeBucket.requests).toHaveLength(0);
    expect(instagram.requests.filter((r) => r.operation === "container")).toHaveLength(0);
    expect(library.pool()).toEqual([id]);
  });

  test("with a token Instagram no longer accepts fails at once and asks for a new token", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    // biome-ignore lint/style/noNonNullAssertion: connected above.
    instagram.expireToken(account.credentials()!.token);

    const post = await postNow(publisher, id);

    expect(post.state).toBe("failed");
    expect(post.attempts).toBe(1);
    expect(post.error).toContain("Paste a new token in Settings");
    expect(account.view()?.status).toBe("invalid");
    expect(library.pool()).toEqual([id]);
  });

  test("never goes to an account other than the one it was confirmed for", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    // The first attempt fails; before the retry the owner connects a different account.
    instagram.fail("container", "transient");
    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    instagram.addAccount("IGfake-other-account-token-0003", { userId: "1784149999", username: "other" });
    await account.connect("IGfake-other-account-token-0003");
    const before = instagram.media.length;

    clock.advance(2 * 60 * 1000);
    await publisher.runDue();

    const post = publisher.post(first.id);
    expect(post?.state).toBe("failed");
    expect(post?.error).toContain("account changed");
    expect(instagram.media).toHaveLength(before);
    expect(library.pool()).toEqual([id]);
  });

  test("is not sent with a caption or frame edited after it was confirmed", async () => {
    const { publisher, account, captionStore, settings } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const other = await addSelect("landscape");
    instagram.fail("container", "transient", "transient");
    const first = await postNow(publisher, id);
    const second = await postNow(publisher, other);
    expect(first.state).toBe("retrying");
    expect(second.state).toBe("retrying");

    // Before the retries, the caption template changes for one and the frame for both.
    captionStore.setTemplates({ ...TEMPLATES, caption: "EDITED {camera}" });
    await after(publisher, 2 * MINUTE);

    for (const post of [first, second]) {
      const now = publisher.post(post.id);
      expect(now?.state).toBe("failed");
      expect(now?.error).toContain("changed since this post was confirmed");
    }
    expect(instagram.media).toHaveLength(0);
    expect(library.pool().sort()).toEqual([id, other].sort());
    // A frame setting alone is caught the same way.
    captionStore.setTemplates(TEMPLATES);
    instagram.fail("container", "transient");
    const third = await postNow(publisher, id);
    settings.setFrame({ ...settings.frame(), border: 120 });
    await after(publisher, 2 * MINUTE);
    expect(publisher.post(third.id)?.error).toContain("changed since this post was confirmed");
    expect(instagram.media).toHaveLength(0);
  });

  test("is not sent with a location shown since it was confirmed, and is sent with one withheld", async () => {
    const { publisher, account, captures } = setup();
    await connect(account);
    const hidden = await addSelect("portrait");
    const shown = await addSelect("landscape");
    captures.save(hidden, { edits: {}, locationHidden: true });
    instagram.fail("container", "transient", "transient");
    const first = await postNow(publisher, hidden);
    const second = await postNow(publisher, shown);

    // Before the retries, one location is shown again and the other is hidden.
    captures.save(hidden, { edits: {}, locationHidden: false });
    captures.save(shown, { edits: {}, locationHidden: true });
    await after(publisher, 2 * MINUTE);

    expect(publisher.post(first.id)?.state).toBe("failed");
    expect(publisher.post(first.id)?.error).toContain("changed since this post was confirmed");
    expect(publisher.post(second.id)?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
    expect(instagram.media[0]?.caption).not.toContain("°");
  });

  test("refused at the publish call for the account's daily limit goes back to the pool once Instagram shows it unpublished", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "publish-limit");

    const first = await postNow(publisher, id);

    // Publishing was asked for, so it is checked before the select is freed.
    expect(first.state).toBe("unconfirmed");
    expect(library.pool()).toEqual([]);
    await after(publisher, 11 * MINUTE);
    expect(publisher.post(first.id)?.state).toBe("failed");
    expect(library.pool()).toEqual([id]);
    expect(instagram.media).toHaveLength(0);
  });

  test("that Instagram may have published stays out of the pool when Selects starts in the other mode", async () => {
    const live = setup({ mode: "live" });
    await connect(live.account);
    const id = await addSelect("portrait");
    // Instagram publishes, and the app stops before the answer comes.
    instagram.fail("publish", "hang");
    const started = await live.publisher.publish({ selectIds: [id], dryRun: false });
    if (started.status !== "started") throw new Error(started.status);
    // The stopped app's attempt ends when the test's servers do.
    started.done.catch(() => {});
    while (instagram.media.length === 0) await Bun.sleep(5);

    // It starts again without the live setting: fake mode.
    const fake = setup();
    fake.publisher.recover();
    await fake.publisher.runDue();

    expect(fake.publisher.post(started.post.id)?.state).toBe("unconfirmed");
    expect(library.pool()).toEqual([]);
    expect(instagram.media).toHaveLength(1);
  });

  test("made in fake mode is never sent once Selects is in live mode", async () => {
    const fake = setup();
    await connect(fake.account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient");
    const first = await postNow(fake.publisher, id);
    expect(first.state).toBe("retrying");
    const requests = instagram.requests.length;

    // The same database, started again in live mode.
    const live = setup({ mode: "live" });
    clock.advance(2 * 60 * 1000);
    await live.publisher.runDue();

    const post = live.publisher.post(first.id);
    expect(post?.state).toBe("failed");
    expect(post?.error).toContain("fake mode");
    expect(instagram.requests).toHaveLength(requests);
    expect(instagram.media).toHaveLength(0);
    expect(library.pool()).toEqual([id]);
  });

  test("refused with a token replaced while it ran keeps the new token and retries with it", async () => {
    let replace: (() => Promise<void>) | undefined;
    const { publisher, account } = setup({
      wrapApi: (api) => ({
        ...api,
        async createContainer(...args) {
          const run = replace;
          replace = undefined;
          await run?.();
          return api.createContainer(...args);
        },
      }),
    });
    await connect(account);
    const id = await addSelect("portrait");
    // The owner pastes a new token while the attempt runs, and the old one stops working.
    replace = async () => {
      instagram.expireToken(TOKEN);
      instagram.addAccount("IGfake-replacement-token-0002", {
        userId: "1784140001",
        username: "selects_test",
      });
      await account.connect("IGfake-replacement-token-0002");
    };

    const first = await postNow(publisher, id);

    expect(first.state).toBe("retrying");
    expect(account.view()?.status).toBe("connected");
    expect(library.pool()).toEqual([]);
    await publisher.runDue();
    expect(publisher.post(first.id)?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
  });

  test("never records the token or a presigned link", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient");

    const post = await postNow(publisher, id);
    await after(publisher, 2 * MINUTE);

    // biome-ignore lint/style/noNonNullAssertion: connected above.
    const token = account.credentials()!.token;
    const everything = JSON.stringify(db.query("SELECT * FROM posts").all());
    expect(everything).not.toContain(token);
    expect(everything).not.toContain("X-Amz-");
    expect(everything).not.toContain(FAKE_BUCKET_KEYS.accessKeyId);
    expect(JSON.stringify(publisher.post(post.id))).not.toContain("X-Amz-");
  });
});

describe("location privacy while publishing", () => {
  const zoneAroundPortrait = { latitude: 10.5, longitude: -40.25, radiusMetres: 500 };
  const withheldCaption = "ISO 400\n\n#film #35mm";

  test("a privacy zone added after the frame is rendered is caught before the upload", async () => {
    const parts = setup();
    let zoned = false;
    const renderer = {
      ...parts.renderer,
      render: async (...args: Parameters<typeof parts.renderer.render>) => {
        const jpeg = await parts.renderer.render(...args);
        if (!zoned) {
          zoned = true;
          parts.zones.add(zoneAroundPortrait);
        }
        return jpeg;
      },
    };
    const { publisher, account, captures, settings } = setup({ renderer });
    await connect(account);
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    const [media] = instagram.media;
    expect(media?.caption).toBe(withheldCaption);
    const withheld = await parts.renderer.render(
      // biome-ignore lint/style/noNonNullAssertion: the select was just added.
      { path: library.original(id)!.path, capture: captures.published(id)! },
      settings.frame(),
    );
    expect(new Uint8Array(media?.image ?? [])).toEqual(new Uint8Array(withheld));
  });

  test("a privacy zone added after the upload is caught before the publish call", async () => {
    let zones: ReturnType<typeof setup>["zones"] | undefined;
    let zoned = false;
    const {
      publisher,
      account,
      captures,
      renderer,
      settings,
      zones: z,
    } = setup({
      wrapApi: (api) => ({
        ...api,
        async containerStatus(...args) {
          const status = await api.containerStatus(...args);
          if (status === "FINISHED" && !zoned) {
            zoned = true;
            zones?.add(zoneAroundPortrait);
          }
          return status;
        },
      }),
    });
    zones = z;
    await connect(account);
    const id = await addSelect("portrait");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
    const [media] = instagram.media;
    expect(media?.caption).toBe(withheldCaption);
    const withheld = await renderer.render(
      // biome-ignore lint/style/noNonNullAssertion: the select was just added.
      { path: library.original(id)!.path, capture: captures.published(id)! },
      settings.frame(),
    );
    expect(new Uint8Array(media?.image ?? [])).toEqual(new Uint8Array(withheld));
    // The container made under the old rules was never published, and its frame is gone.
    expect(instagram.containers().filter((c) => c.status === "PUBLISHED")).toHaveLength(1);
    expect(fakeBucket.objects.size).toBe(0);
  });

  test("a location hidden while Instagram processes the image is never published", async () => {
    const { publisher, account, captures } = setup();
    await connect(account);
    instagram.setProcessingPolls(3);
    const id = await addSelect("portrait");
    let sleeps = 0;
    clock.sleep = async (ms) => {
      clock.advance(ms);
      if (++sleeps === 2) captures.save(id, { edits: {}, locationHidden: true });
    };

    const post = await postNow(publisher, id);

    expect(post.state).toBe("published");
    expect(instagram.media.map((media) => media.caption)).toEqual([withheldCaption]);
    expect(instagram.containers().map((c) => c.status)).toEqual(["FINISHED", "PUBLISHED"]);
    expect(fakeBucket.objects.size).toBe(0);
  });

  test("a frame discarded after a privacy change is deleted later when deleting it fails", async () => {
    let zones: ReturnType<typeof setup>["zones"] | undefined;
    let zoned = false;
    // Deleting fails from when the frame made under the old rules is discarded until it is posted.
    let deletesFail = false;
    const parts = setup({
      wrapApi: (api) => ({
        ...api,
        async containerStatus(...args) {
          const status = await api.containerStatus(...args);
          if (status === "FINISHED" && !zoned) {
            zoned = true;
            zones?.add(zoneAroundPortrait);
            deletesFail = true;
          }
          return status;
        },
      }),
      wrapBucket: (bucket) => ({
        ...bucket,
        delete: async (key) => {
          if (deletesFail) throw new BucketError("The bucket refused to delete the frame.");
          return bucket.delete(key);
        },
      }),
    });
    zones = parts.zones;
    await connect(parts.account);
    const id = await addSelect("portrait");

    const post = await postNow(parts.publisher, id);
    expect(post.state).toBe("published");
    expect(fakeBucket.objects.size).toBe(2);

    deletesFail = false;
    await parts.publisher.runDue();
    expect(fakeBucket.objects.size).toBe(0);
  });

  test("a location hidden between retries is withheld from the retry", async () => {
    const { publisher, account, captures } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient");

    await postNow(publisher, id);
    captures.save(id, { edits: {}, locationHidden: true });
    await after(publisher, 2 * MINUTE);

    expect(instagram.media[0]?.caption).toBe(withheldCaption);
  });

  describe("with text written for the photo", () => {
    type Parts = ReturnType<typeof setup>;
    const AGAIN = "was last saved while its location was showing";
    const hide = ({ captures }: Parts, id: string) => captures.save(id, { edits: {}, locationHidden: true });
    /** What saving it again does, with the editor showing that the location is not published. */
    const confirm = ({ captionStore }: Parts, id: string) =>
      captionStore.setOverride(id, captionStore.override(id), false);
    const write = ({ captionStore }: Parts, id: string, caption: string) =>
      captionStore.setOverride(id, { caption, altText: null });
    const uploads = () => fakeBucket.requests.filter(({ method }) => method === "PUT");
    const expectNothingSent = () => {
      expect(instagram.media).toHaveLength(0);
      expect(instagram.containers()).toHaveLength(0);
      expect(uploads()).toHaveLength(0);
    };

    const HIDINGS: [string, (parts: Parts, id: string) => unknown][] = [
      ["its own switch", hide],
      ["a privacy zone", ({ zones }) => zones.add(zoneAroundPortrait)],
      [
        "clearing its coordinates",
        ({ captures }, id) => captures.save(id, { edits: { coordinates: null }, locationHidden: false }),
      ],
    ];
    for (const [how, change] of HIDINGS) {
      test(`saved before its location was hidden by ${how}, is not sent until it is saved again`, async () => {
        const parts = setup();
        await connect(parts.account);
        const id = await addSelect("portrait");
        write(parts, id, "Low tide.");
        change(parts, id);

        const preview = parts.publisher.preview([id]);
        expect(preview?.problems.join(" ")).toContain(AGAIN);
        // Shown as it was written: refused, never changed.
        expect(preview?.caption).toBe("Low tide.");
        const refused = await postNow(parts.publisher, id);
        expect(refused.state).toBe("failed");
        expect(refused.error).toContain(AGAIN);
        expectNothingSent();
        expect(library.pool()).toEqual([id]);

        confirm(parts, id);
        expect((await postNow(parts.publisher, id)).state).toBe("published");
        expect(instagram.media[0]?.caption).toBe("Low tide.");
      });
    }

    test.each([
      "20,120",
      "２０°３０′ １２０°４５′",
      "٢٠٫٥، ١٢٠٫٧٥",
      "9qcj+2v",
      "https://maps.example/place/Pier/@10.5000,-40.2500,15z/data=!3d10.5!4d-40.25",
      "Ten and a half north, by the old pier",
    ])("whatever it says, is not sent when it dates from before hiding: %s", async (text) => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, text);
      hide(parts, id);

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expectNothingSent();
    });

    test("is not sent once coordinates typed for the photo are cleared", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("noExif");
      const coordinates = { latitude: 20, longitude: -120 };
      parts.captures.save(id, { edits: { coordinates }, locationHidden: false });
      write(parts, id, "Low tide, 20, 120");
      expect(parts.publisher.preview([id])?.problems).toEqual([]);
      parts.captures.save(id, { edits: {}, locationHidden: false });

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expectNothingSent();
    });

    test("is not sent in its alt text either", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      parts.captionStore.setOverride(id, { caption: null, altText: "The pier." });
      hide(parts, id);

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expectNothingSent();
    });

    test("is sent when it was saved with the location not published, and still once it is shown and hidden again", async () => {
      const parts = setup();
      await connect(parts.account);
      const never = await addSelect("noExif");
      parts.captionStore.setOverride(never, { caption: "A scan. 20, 120", altText: null }, false);
      expect((await postNow(parts.publisher, never)).state).toBe("published");

      const id = await addSelect("portrait");
      hide(parts, id);
      parts.captionStore.setOverride(id, { caption: "Low tide.", altText: null }, false);
      parts.captures.save(id, { edits: {}, locationHidden: false });
      hide(parts, id);
      expect((await postNow(parts.publisher, id)).state).toBe("published");
    });

    test("is refused even once confirmed when it has the photo's coordinates as Selects prints them", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      const edited = { latitude: -33.25, longitude: 18.5 };
      parts.captures.save(id, { edits: { coordinates: edited }, locationHidden: true });
      for (const printed of [
        "10°30'00\"N 40°15'00\"W",
        "10.5000, -40.2500",
        "33°15'00\"S 18°30'00\"E",
        "-33.2500, 18.5000",
      ]) {
        parts.captionStore.setOverride(id, { caption: `Low tide. ${printed}`, altText: null }, false);
        const post = await postNow(parts.publisher, id);
        expect([printed, post.state]).toEqual([printed, "failed"]);
        expect(post.error).toContain("has its coordinates");
      }
      expectNothingSent();
    });

    test("tells why in what a dry run records", async () => {
      const { publisher, captures, captionStore } = setup();
      const id = await addSelect("portrait");
      captionStore.setOverride(id, { caption: "Low tide.", altText: null });
      captures.save(id, { edits: {}, locationHidden: true });

      const post = await postNow(publisher, id, { dryRun: true });

      expect(publisher.dryRuns()[0]?.id).toBe(post.id);
      expect(publisher.dryRuns()[0]?.report?.problems.join(" ")).toContain(AGAIN);
    });

    test("is not sent by a retry after its location is hidden", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, "Low tide.");
      instagram.fail("container", "transient");
      const post = await postNow(parts.publisher, id);
      expect(post.state).toBe("retrying");
      hide(parts, id);
      await after(parts.publisher, 2 * MINUTE);

      expect(parts.publisher.post(post.id)?.error).toContain(AGAIN);
      expect(instagram.media).toHaveLength(0);
    });

    test("is not published by a container an older version made for a hidden photo", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, "Low tide, 20, 120");
      // Asked to publish and refused, so the container is finished and may be asked again.
      instagram.fail("publish", "transient");
      const post = await postNow(parts.publisher, id);
      expect(post.state).toBe("retrying");
      // As the older version leaves it: made and confirmed with the location already hidden.
      hide(parts, id);
      db.query(
        "UPDATE posts SET confirmed = substr(confirmed, 34) || ':' || substr(confirmed, 34), capture = ? WHERE id = ?",
      ).run(JSON.stringify([parts.captures.published(id)]), post.id);
      await after(parts.publisher, 2 * MINUTE);
      await after(parts.publisher, 11 * MINUTE);

      expect(parts.publisher.post(post.id)?.error).toContain(AGAIN);
      expect(instagram.media).toHaveLength(0);
    });

    const checkedOf = (postId: string) =>
      db
        .query<{ n: number | null }, [string]>("SELECT own_text_checked AS n FROM posts WHERE id = ?")
        .get(postId)?.n;

    test("is recorded as checked when its owner saves it again before a retry", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, "Low tide.");
      instagram.fail("container", "transient");
      const post = await postNow(parts.publisher, id);
      expect(checkedOf(post.id)).toBe(0);
      hide(parts, id);
      confirm(parts, id);
      await after(parts.publisher, 2 * MINUTE);

      expect(parts.publisher.post(post.id)?.state).toBe("published");
      expect(checkedOf(post.id)).toBe(1);
    });

    /** A post whose container is finished and asked for once, as an older version left it. */
    async function leftFinished(parts: Parts, id: string) {
      instagram.fail("publish", "transient");
      const post = await postNow(parts.publisher, id);
      expect(post.state).toBe("retrying");
      db.query("UPDATE posts SET own_text_checked = NULL, confirmed = NULL WHERE id = ?").run(post.id);
      return post.id;
    }

    test("is recorded as checked when a finished container with it is published", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      hide(parts, id);
      write(parts, id, "Low tide.");
      confirm(parts, id);
      const post = await leftFinished(parts, id);
      await after(parts.publisher, 2 * MINUTE);

      expect(parts.publisher.post(post)?.state).toBe("published");
      expect(instagram.containers()).toHaveLength(1);
      expect(checkedOf(post)).toBe(1);
    });

    test("is never published by a finished container that has other text", async () => {
      const parts = setup();
      await connect(parts.account);
      const id = await addSelect("portrait");
      hide(parts, id);
      write(parts, id, "Low tide, 20, 120");
      confirm(parts, id);
      const post = await leftFinished(parts, id);
      write(parts, id, "Low tide.");
      confirm(parts, id);
      await after(parts.publisher, 2 * MINUTE);
      await after(parts.publisher, 11 * MINUTE);

      expect(parts.publisher.post(post)?.state).toBe("published");
      expect(instagram.media.map(({ caption }) => caption)).toEqual(["Low tide."]);
    });

    /** Parts, and a way to hide the location (or do `what`) at one moment of the next attempt. */
    const withHidingDuring = async (moment: "render" | "upload" | "processing" | "deletion") => {
      let act = () => {};
      const once = () => {
        act();
        act = () => {};
      };
      const renderer = createFrameOnceRenderer({ dataDir });
      const parts = setup({
        renderer: {
          ...renderer,
          render: async (...args) => {
            const jpeg = await renderer.render(...args);
            if (moment === "render") once();
            return jpeg;
          },
        },
        wrapBucket: (bucket) => ({
          ...bucket,
          put: async (...args) => {
            await bucket.put(...args);
            if (moment === "upload") once();
          },
          delete: async (key) => {
            await bucket.delete(key);
            if (moment === "deletion") once();
          },
        }),
        wrapApi: (api) => ({
          ...api,
          async containerStatus(...args) {
            const status = await api.containerStatus(...args);
            if (moment === "processing") once();
            return status;
          },
        }),
      });
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, "Low tide.");
      return {
        parts,
        id,
        arm: (what: () => unknown = () => hide(parts, id)) => {
          act = () => void what();
        },
      };
    };

    test("never reaches Instagram when its location is hidden during the upload", async () => {
      const { parts, id, arm } = await withHidingDuring("upload");
      arm();

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expect(instagram.containers()).toHaveLength(0);
      expect(fakeBucket.objects.size).toBe(0);
    });

    test("never reaches Instagram when an editor that was not told saves it again during the upload", async () => {
      const { parts, id, arm } = await withHidingDuring("upload");
      hide(parts, id);
      confirm(parts, id);
      arm(() => write(parts, id, "Low tide."));

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expect(instagram.containers()).toHaveLength(0);
    });

    test("is not published when its location is hidden after the upload", async () => {
      const { parts, id, arm } = await withHidingDuring("processing");
      arm();

      expect((await postNow(parts.publisher, id)).error).toContain(AGAIN);
      expect(instagram.media).toHaveLength(0);
      expect(fakeBucket.objects.size).toBe(0);
    });

    test.each(["render", "upload", "processing"] as const)(
      "is sent as it reads now when it is replaced, and the hidden coordinates change, during the %s",
      async (moment) => {
        const { parts, id, arm } = await withHidingDuring(moment);
        hide(parts, id);
        // Allowed while the photo has other coordinates, and refused once it has these.
        const old = { caption: "Low tide. 33°15'00\"S 18°30'00\"E", altText: "At -33.2500, 18.5000" };
        parts.captionStore.setOverride(id, old, false);
        // An older version's post, which has nothing it was confirmed with to compare.
        instagram.fail("container", "transient");
        const post = await postNow(parts.publisher, id);
        expect(post.state).toBe("retrying");
        db.query("UPDATE posts SET confirmed = NULL WHERE id = ?").run(post.id);
        arm(() => {
          parts.captionStore.setOverride(id, { caption: "Low tide.", altText: "The pier." }, false);
          parts.captures.save(id, {
            edits: { coordinates: { latitude: -33.25, longitude: 18.5 } },
            locationHidden: true,
          });
        });
        await after(parts.publisher, 2 * MINUTE);

        expect(parts.publisher.post(post.id)).toMatchObject({
          state: "published",
          caption: "Low tide.",
          altText: "The pier.",
        });
        expect(instagram.media.map(({ caption, altText }) => ({ caption, altText }))).toEqual([
          { caption: "Low tide.", altText: "The pier." },
        ]);
        // Before the container is made, Instagram is never given the old text at all.
        const given = instagram.containers().filter(({ caption }) => caption === old.caption);
        expect(given).toHaveLength(moment === "processing" ? 1 : 0);
      },
    );

    test.each([
      ["caption", { caption: "Low tide.", altText: "The pier." }],
      ["alt text", { caption: "The pier at noon.", altText: "Low tide." }],
    ])("is sent as it reads now when only its %s is replaced during the render", async (_, own) => {
      const { parts, id, arm } = await withHidingDuring("render");
      hide(parts, id);
      parts.captionStore.setOverride(id, { caption: "The pier at noon.", altText: "The pier." }, false);
      instagram.fail("container", "transient");
      const post = await postNow(parts.publisher, id);
      db.query("UPDATE posts SET confirmed = NULL WHERE id = ?").run(post.id);
      arm(() => parts.captionStore.setOverride(id, own, false));
      await after(parts.publisher, 2 * MINUTE);

      expect(instagram.media.map(({ caption, altText }) => ({ caption, altText }))).toEqual([own]);
    });

    test("taken back to the template before a retry keeps one hashtag set for the whole attempt", async () => {
      let draws = 0;
      const parts = setup({ random: () => (draws++ % 2 === 0 ? 0 : 0.9) });
      await connect(parts.account);
      const id = await addSelect("portrait");
      write(parts, id, "Low tide.");
      instagram.fail("container", "transient");
      const post = await postNow(parts.publisher, id);
      expect(post.hashtagSet).toBeNull();
      db.query("UPDATE posts SET confirmed = NULL WHERE id = ?").run(post.id);
      parts.captionStore.setOverride(id, { caption: null, altText: null });
      await after(parts.publisher, 2 * MINUTE);

      const sent = parts.publisher.post(post.id);
      expect(sent?.state).toBe("published");
      expect(instagram.containers()).toHaveLength(1);
      expect(instagram.media[0]?.caption).toBe(sent?.caption ?? "");
      expect(sent?.caption).toContain(sent?.hashtagSet === "Film" ? "#film" : "#night");
    });

    describe("holding coordinates typed for the photo before", () => {
      const typed = { latitude: 20.5, longitude: -120.75 };
      const other = { latitude: 1, longitude: 2 };
      const PRINTED = ["20°30'00\"N 120°45'00\"W", "20.5000, -120.7500"];
      const GONE = [
        ["cleared", {}],
        ["replaced", { coordinates: other }],
        ["replaced and then cleared", { coordinates: other }, {}],
      ] as const;
      for (const [how, ...edits] of GONE) {
        for (const field of ["caption", "altText"] as const) {
          test(`is refused in its ${field} once they are ${how}, even saved again`, async () => {
            const parts = setup();
            await connect(parts.account);
            const id = await addSelect("noExif");
            parts.captures.save(id, { edits: { coordinates: typed }, locationHidden: false });
            for (const next of edits) parts.captures.save(id, { edits: next, locationHidden: true });
            for (const printed of PRINTED) {
              const own = { caption: null, altText: null, [field]: `The pier, ${printed}` };
              parts.captionStore.setOverride(id, own, false);
              const post = await postNow(parts.publisher, id);
              expect([printed, post.state]).toEqual([printed, "failed"]);
              expect(post.error).toContain("has its coordinates");
              for (const secret of [...PRINTED, "20.5", "120.75"]) expect(post.error).not.toContain(secret);
            }
            expectNothingSent();
          });
        }
      }

      test("is let through on another photo, and they go with the photo when it is deleted", async () => {
        const parts = setup();
        await connect(parts.account);
        const id = await addSelect("noExif");
        const another = await addSelect("portrait");
        parts.captures.save(id, { edits: { coordinates: typed }, locationHidden: false });
        parts.captures.save(id, { edits: {}, locationHidden: false });
        expect(parts.captures.privatePlaces(id)).toEqual([typed]);

        hide(parts, another);
        write(parts, another, PRINTED[0] ?? "");
        confirm(parts, another);
        expect((await postNow(parts.publisher, another)).state).toBe("published");

        library.remove(id);
        expect(db.query("SELECT * FROM past_coordinates").all()).toEqual([]);
      });
    });

    test("is not uploaded when its location is hidden while an earlier frame is deleted", async () => {
      const { parts, id, arm } = await withHidingDuring("deletion");
      // The first attempt leaves its frame in the bucket for the retry to replace.
      instagram.fail("container", "transient");
      const post = await postNow(parts.publisher, id);
      expect(post.state).toBe("retrying");
      expect(uploads()).toHaveLength(1);
      arm();
      await after(parts.publisher, 2 * MINUTE);

      expect(parts.publisher.post(post.id)?.error).toContain(AGAIN);
      expect(uploads()).toHaveLength(1);
      expect(instagram.media).toHaveLength(0);
    });
  });
});

describe("a publish interrupted part way", () => {
  test("whose answer was lost is recorded from Instagram, not published again", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");

    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    await after(publisher, 2 * MINUTE);

    const post = publisher.post(first.id);
    expect(instagram.media).toHaveLength(1);
    expect(post?.state).toBe("published");
    expect(post?.permalink).toBe(instagram.media[0]?.permalink ?? "missing");
  });

  test("on a start that holds, as on a restored copy, is not sent again and waits to be checked", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient");
    const first = await postNow(before.publisher, id);
    expect(first.state).toBe("retrying");
    const requests = instagram.requests.length;

    const { publisher } = setup();
    publisher.recover({ hold: true });
    // Well past the time an unconfirmed post is checked on its own: this one never is.
    for (let i = 0; i < 6; i++) {
      clock.advance(5 * MINUTE);
      await publisher.runDue();
    }

    expect(publisher.post(first.id)?.state).toBe("unconfirmed");
    expect(instagram.media).toHaveLength(0);
    expect(instagram.requests.filter((r) => r.operation === "container")).toHaveLength(
      instagram.requests.slice(0, requests).filter((r) => r.operation === "container").length,
    );
    expect(library.pool()).toEqual([]);
  });

  test("on a start that holds, a post with a container is never checked on its own", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addSelect("portrait");
    // The container is made, then checking on it fails: the copy knows a container.
    instagram.fail("status", "transient");
    const first = await postNow(before.publisher, id);
    expect(first.state).toBe("retrying");

    const { publisher } = setup();
    publisher.recover({ hold: true });
    const statusChecks = () => instagram.requests.filter((r) => r.operation === "status").length;
    const checked = statusChecks();
    for (let i = 0; i < 6; i++) {
      clock.advance(5 * MINUTE);
      await publisher.runDue();
    }

    expect(statusChecks()).toBe(checked);
    expect(publisher.post(first.id)?.state).toBe("unconfirmed");
    expect(instagram.media).toHaveLength(0);
    expect(library.pool()).toEqual([]);
  });

  test("by a restart is finished after it, and published once", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addSelect("portrait");
    // Instagram publishes, and the app stops before the answer comes.
    instagram.fail("publish", "hang");
    const started = await before.publisher.publish({ selectIds: [id], dryRun: false });
    if (started.status !== "started") throw new Error(started.status);
    while (instagram.media.length === 0) await Bun.sleep(5);

    // The app starts again on the same database.
    const { publisher } = setup();
    publisher.recover();
    await publisher.runDue();

    expect(instagram.media).toHaveLength(1);
    expect(publisher.post(started.post.id)?.state).toBe("published");
    expect(publisher.post(started.post.id)?.permalink).toBe(instagram.media[0]?.permalink ?? "missing");
    expect(library.pool()).toEqual([]);

    // The attempt from before the restart hears back at last, and can no longer touch the post.
    await stopStale(started.done);
    expect(publisher.post(started.post.id)?.state).toBe("published");
  });

  test("by a stop while Instagram processes the image is published once after it", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addSelect("portrait");
    const { sleep } = clock;
    const waiting = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    clock.sleep = () => {
      waiting.resolve();
      return stopped.promise;
    };
    const started = await before.publisher.publish({ selectIds: [id], dryRun: false });
    if (started.status !== "started") throw new Error(started.status);
    await waiting.promise;
    clock.sleep = sleep;

    const { publisher } = setup();
    publisher.recover();
    await publisher.runDue();

    expect(publisher.post(started.post.id)?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
    expect(instagram.containers().map((c) => c.status)).toEqual(["FINISHED", "PUBLISHED"]);

    await instagram.stop();
    stopped.resolve();
    await started.done;
    expect(publisher.post(started.post.id)?.state).toBe("published");
  });

  test("by a restart before Instagram was asked to publish is published once after it", async () => {
    const before = setup();
    await connect(before.account);
    const id = await addSelect("portrait");
    instagram.fail("container", "hang");
    const started = await before.publisher.publish({ selectIds: [id], dryRun: false });
    if (started.status !== "started") throw new Error(started.status);
    while (instagram.containers().length === 0) await Bun.sleep(5);
    expect(library.pool()).toEqual([]);

    const { publisher } = setup();
    publisher.recover();
    await publisher.runDue();

    expect(instagram.media).toHaveLength(1);
    expect(publisher.post(started.post.id)?.state).toBe("published");

    await stopStale(started.done);
    expect(publisher.post(started.post.id)?.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
  });
});

describe("a retry that finds its container still being published", () => {
  /** Answers IN_PROGRESS for a container asked to publish, until told to say what the fake knows. */
  function slowStatus() {
    const slow = { on: true };
    const parts = setup({
      wrapApi: (api) => ({
        ...api,
        async containerStatus(...args) {
          const status = await api.containerStatus(...args);
          return slow.on && status === "PUBLISHED" ? "IN_PROGRESS" : status;
        },
      }),
    });
    return { ...parts, slow };
  }

  test("waits, and records the post once Instagram says it is out", async () => {
    const { publisher, account, slow } = slowStatus();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");

    const first = await postNow(publisher, id);
    await after(publisher, RETRY_DELAYS[0]);
    expect(publisher.post(first.id)).toMatchObject({ state: "retrying", attempts: 2 });
    expect(instagram.containers()).toHaveLength(1);

    slow.on = false;
    await after(publisher, RETRY_DELAYS[1]);

    expect(publisher.post(first.id)).toMatchObject({
      state: "published",
      permalink: instagram.media[0]?.permalink,
    });
    expect(instagram.media).toHaveLength(1);
    expect(instagram.containers()).toHaveLength(1);
  });

  test("waits after a restart too", async () => {
    const before = slowStatus();
    await connect(before.account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "hang");
    const started = await before.publisher.publish({ selectIds: [id], dryRun: false });
    if (started.status !== "started") throw new Error(started.status);
    while (instagram.media.length === 0) await Bun.sleep(5);

    const { publisher } = slowStatus();
    publisher.recover();
    await publisher.runDue();

    expect(publisher.post(started.post.id)?.state).toBe("retrying");
    expect(instagram.media).toHaveLength(1);
    expect(instagram.containers()).toHaveLength(1);
    await stopStale(started.done);
  });

  test("ends as unconfirmed, out of the pool, for its owner to settle", async () => {
    const { publisher, account } = slowStatus();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");

    const first = await postNow(publisher, id);
    for (const delay of RETRY_DELAYS) await after(publisher, delay);
    expect(publisher.post(first.id)).toMatchObject({ state: "unconfirmed", attempts: 4 });
    for (let i = 0; i < 6; i++) await after(publisher, UNCONFIRMED_CHECK_MS);

    expect(publisher.post(first.id)?.state).toBe("unconfirmed");
    expect(library.pool()).toEqual([]);
    expect(instagram.media).toHaveLength(1);
    expect(instagram.containers()).toHaveLength(1);
    expect(await publisher.resolve(first.id, { posted: true })).toMatchObject({ state: "published" });
  });

  test("makes a new container when Instagram was never asked to publish the first", async () => {
    const { publisher, account } = setup();
    await connect(account);
    instagram.setProcessingPolls(1000);
    const id = await addSelect("portrait");

    const first = await postNow(publisher, id);
    expect(first.error).toContain("took too long");
    instagram.setProcessingPolls(1);
    await after(publisher, RETRY_DELAYS[0]);

    expect(publisher.post(first.id)).toMatchObject({ state: "published", attempts: 2 });
    expect(instagram.containers().map((c) => c.status)).toEqual(["IN_PROGRESS", "PUBLISHED"]);
    expect(instagram.media).toHaveLength(1);
  });
});

describe("a publish whose outcome Instagram has not confirmed", () => {
  /** Publishes with the answer lost, then lets every retry fail to check the container. */
  async function unconfirmed(publisher: Publisher, id: string, statusFailures = 3) {
    instagram.fail("publish", "lost");
    let post = await postNow(publisher, id);
    instagram.fail("status", ...Array<"transient">(statusFailures).fill("transient"));
    while (post.state === "retrying") {
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }
    return post;
  }

  test("is kept out of the pool and needs checking, never posted twice", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");

    const post = await unconfirmed(publisher, id);

    expect(post.state).toBe("unconfirmed");
    expect(post.error).toContain("Check Instagram");
    expect(library.pool()).toEqual([]);
    expect(library.get(id)?.post).toBe("unconfirmed");
    expect((await publisher.publish({ selectIds: [id], dryRun: false })).status).toBe("not-in-pool");
    expect(instagram.media).toHaveLength(1);
  });

  test("is recorded as published once Instagram answers a later check", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const post = await unconfirmed(publisher, id);
    expect(post.state).toBe("unconfirmed");

    await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());

    const checked = publisher.post(post.id);
    expect(checked?.state).toBe("published");
    expect(checked?.permalink).toBe(instagram.media[0]?.permalink ?? "missing");
    expect(instagram.media).toHaveLength(1);
    expect(fakeBucket.objects.size).toBe(0);
  });

  test("is returned to the pool once Instagram shows it was never published", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    // The publish request fails before Instagram does anything, then every check fails too.
    instagram.fail("publish", "transient");
    let post = await postNow(publisher, id);
    instagram.fail("status", "transient", "transient", "transient");
    while (post.state === "retrying") {
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }
    expect(post.state).toBe("unconfirmed");

    await after(publisher, 30 * MINUTE);

    expect(publisher.post(post.id)?.state).toBe("failed");
    expect(publisher.post(post.id)?.error).toContain("not published");
    expect(library.pool()).toEqual([id]);
    expect(instagram.media).toHaveLength(0);
  });

  test("with a token that stops working stays out of the pool until the owner says what happened", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");
    const first = await postNow(publisher, id);
    expect(first.state).toBe("retrying");
    instagram.expireToken(TOKEN);

    await after(publisher, 2 * MINUTE);

    const post = publisher.post(first.id);
    expect(post?.state).toBe("unconfirmed");
    expect(library.pool()).toEqual([]);
    expect(account.view()?.status).toBe("invalid");
  });

  test("is marked as posted by the owner, with the link they give", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const post = await unconfirmed(publisher, id);

    const resolved = await publisher.resolve(post.id, {
      posted: true,
      permalink: "https://www.instagram.com/p/abc/",
    });

    expect(resolved).toMatchObject({ state: "published", permalink: "https://www.instagram.com/p/abc/" });
    expect(library.pool()).toEqual([]);
    // A later check no longer touches it.
    await after(publisher, 30 * MINUTE);
    expect(publisher.post(post.id)?.permalink).toBe("https://www.instagram.com/p/abc/");
  });

  test("is marked as not posted by the owner, which returns the select to the pool", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const post = await unconfirmed(publisher, id);

    const resolved = await publisher.resolve(post.id, { posted: false });

    expect(resolved).toMatchObject({ state: "failed" });
    expect(library.pool()).toEqual([id]);
    expect(fakeBucket.objects.size).toBe(0);
  });

  test("can be resolved by hand only while it needs checking", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const post = await postNow(publisher, id);

    expect(await publisher.resolve(post.id, { posted: false })).toBe("not-unconfirmed");
    expect(await publisher.resolve("missing", { posted: false })).toBe("not-found");
    expect(publisher.post(post.id)?.state).toBe("published");
  });

  test("found published is recorded so even when its link cannot be looked up", async () => {
    const { publisher, account } = setup({
      wrapApi: (api) => ({
        ...api,
        recentMedia: async () => {
          throw new Error("down");
        },
        permalink: async () => {
          throw new Error("down");
        },
      }),
    });
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");

    const first = await postNow(publisher, id);
    await after(publisher, 2 * MINUTE);

    const post = publisher.post(first.id);
    expect(post?.state).toBe("published");
    expect(post?.permalink).toBeNull();
    expect(instagram.media).toHaveLength(1);
  });
});

describe("dry run", () => {
  test("goes through every step and publishes and uploads nothing", async () => {
    const { publisher, account } = setup();
    await connect(account);
    const id = await addSelect("portrait");
    const requestsBefore = instagram.requests.length;

    const post = await postNow(publisher, id, { dryRun: true });

    expect(post.state).toBe("dry-run");
    expect(instagram.requests.length).toBe(requestsBefore);
    expect(instagram.media).toHaveLength(0);
    expect(fakeBucket.requests).toHaveLength(0);
    expect(library.pool()).toEqual([id]);

    expect(post.caption).toBe(PORTRAIT_CAPTION);
    expect(post.altText).toBe("Photograph with Fixture Optics FX-1");
    expect(post.report).toMatchObject({
      frame: { width: 1440, height: 1800 },
      check: { hashtags: 2, problems: [] },
      upload: { url: "presigned" },
      account: "selects_test",
      problems: [],
    });
    expect(post.report?.upload?.key).toMatch(/^frames\/[0-9a-f-]{36}\.jpg$/);
    // The frame that would have gone out is kept for the owner to look at.
    const frame = publisher.dryRunFrame(post.id);
    expect(frame !== undefined && existsSync(frame)).toBe(true);
  });

  test("reports what would stop a real publish instead of stopping", async () => {
    const { publisher, captionStore } = setup({ noBucket: true });
    const id = await addSelect("portrait");
    captionStore.setOverride(id, { caption: "x".repeat(2300), altText: null });

    const post = await postNow(publisher, id, { dryRun: true });

    expect(post.state).toBe("dry-run");
    expect(post.report?.upload).toBeNull();
    expect(post.report?.account).toBeNull();
    expect(post.report?.problems).toEqual([
      "The caption is 2,300 characters, over Instagram's limit of 2,200.",
      "The bucket is not configured: set BUCKET_ENDPOINT and BUCKET_NAME.",
      "No Instagram account is connected.",
    ]);
  });

  test("is used for every publish while the dry run switch is on", async () => {
    const { publisher, account, settings } = setup();
    await connect(account);
    settings.setPublishing({ dryRun: true });
    const id = await addSelect("portrait");

    const result = await publisher.publish({ selectIds: [id] });
    if (result.status !== "started") throw new Error(result.status);
    const post = await result.done;

    expect(post.state).toBe("dry-run");
    expect(instagram.media).toHaveLength(0);
  });
});

describe("a post settling", () => {
  /** Every outcome the publisher tells, in order. */
  function told() {
    const outcomes: string[] = [];
    return { outcomes, onSettled: (outcome: string) => void outcomes.push(outcome) };
  }

  test("is told once published, and a dry run is not told", async () => {
    const settled = told();
    const { publisher, account } = setup({ onSettled: settled.onSettled });
    await connect(account);
    const dry = await addSelect("landscape");
    await postNow(publisher, dry, { dryRun: true });
    const id = await addSelect("portrait");

    await postNow(publisher, id);

    expect(settled.outcomes).toEqual(["published"]);
  });

  test("is told once it fails for good, and not for an attempt that will be retried", async () => {
    const settled = told();
    const { publisher, account } = setup({ onSettled: settled.onSettled });
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("container", "transient", "transient", "transient", "transient");

    let post = await postNow(publisher, id);
    expect(settled.outcomes).toEqual([]);
    while (post.state === "retrying") {
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }

    expect(post.state).toBe("failed");
    expect(settled.outcomes).toEqual(["failed"]);
  });

  test("is told when left needing a check, and again once Instagram says it was published", async () => {
    const settled = told();
    const { publisher, account } = setup({ onSettled: settled.onSettled });
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");
    let post = await postNow(publisher, id);
    instagram.fail("status", "transient", "transient", "transient");
    while (post.state === "retrying") {
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }
    expect(settled.outcomes).toEqual(["unconfirmed"]);

    await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());

    expect(settled.outcomes).toEqual(["unconfirmed", "published"]);
  });

  test("is not told when the owner says what happened", async () => {
    const settled = told();
    const { publisher, account } = setup({ onSettled: settled.onSettled });
    await connect(account);
    const id = await addSelect("portrait");
    instagram.fail("publish", "lost");
    let post = await postNow(publisher, id);
    instagram.fail("status", "transient", "transient", "transient");
    while (post.state === "retrying") {
      await after(publisher, (post.nextAttemptAt ?? 0) - clock.now());
      post = publisher.post(post.id) ?? post;
    }

    await publisher.resolve(post.id, { posted: false });

    expect(settled.outcomes).toEqual(["unconfirmed"]);
  });

  test("a hook that throws touches nothing", async () => {
    const { publisher, account } = setup({
      onSettled: () => {
        throw new Error("boom");
      },
    });
    await connect(account);
    const id = await addSelect("portrait");

    const post = await postNow(publisher, id);

    expect(post.state).toBe("published");
    expect(instagram.media).toHaveLength(1);
  });
});

describe("the log while frames cannot be deleted from the bucket", () => {
  let lines: string[];
  let spies: { mockRestore(): void }[];
  beforeEach(() => {
    lines = [];
    spies = (["log", "error"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args) => void lines.push(args.join(" "))),
    );
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  /** What was printed since the last call. */
  const printed = () => lines.splice(0);

  const DENIED = "The bucket refused to delete the object (AccessDenied).";
  const BUSY = "The bucket refused to delete the object (SlowDown).";
  const OVER = "The frames that could not be deleted from the bucket are now gone.";

  /** A publisher whose bucket refuses to delete each key in `refused`, for the reason given. */
  function refusing() {
    const refused = new Map<string, string>();
    const tried: string[] = [];
    const wrapBucket = (bucket: Bucket): Bucket => ({
      ...bucket,
      delete: async (key) => {
        tried.push(key);
        const reason = refused.get(key) ?? refused.get("every key");
        if (reason !== undefined) throw new BucketError(reason);
        return bucket.delete(key);
      },
    });
    return { ...setup({ wrapBucket }), refused, tried, wrapBucket };
  }

  const waiting = () =>
    db
      .query<{ key: string }, []>("SELECT key FROM bucket_cleanup ORDER BY added_at, key")
      .all()
      .map(({ key }) => key);

  /** Puts a frame on the cleanup record, as a discarded one is. */
  function discard(...keys: string[]) {
    for (const key of keys) {
      db.query("INSERT INTO bucket_cleanup (key, added_at, mode) VALUES (?, ?, 'fake')").run(
        key,
        clock.now(),
      );
    }
  }

  const FIVE = [1, 2, 3, 4, 5].map((n) => `frames/secret-${n}.jpg`);

  test("says it once however long it lasts, and once when it is over, while every key is tried on every run", async () => {
    const { publisher, refused, tried } = refusing();
    refused.set("every key", DENIED);
    discard(...FIVE);

    for (let run = 0; run < 4; run++) await after(publisher, MINUTE / 2);

    expect(printed()).toEqual([
      `5 frames could not be deleted from the bucket; they will be tried again: ${DENIED}`,
    ]);
    expect(tried).toEqual([...FIVE, ...FIVE, ...FIVE, ...FIVE]);
    expect(waiting()).toEqual(FIVE);

    refused.clear();
    for (let run = 0; run < 2; run++) await after(publisher, MINUTE / 2);

    expect(printed()).toEqual([OVER]);
    expect(waiting()).toEqual([]);
  });

  test("says a new reason, for one key or for all, and is over only once the last is gone", async () => {
    const { publisher, refused } = refusing();
    const [first = "", second = ""] = FIVE;
    refused.set(first, DENIED).set(second, DENIED);
    discard(first, second);
    await after(publisher, MINUTE / 2);
    printed();

    refused.set(second, BUSY);
    for (let run = 0; run < 2; run++) await after(publisher, MINUTE / 2);
    expect(printed()).toEqual([
      `A frame could not be deleted from the bucket; it will be tried again: ${BUSY}`,
    ]);

    refused.delete(second);
    await after(publisher, MINUTE / 2);
    expect(printed()).toEqual([]);

    refused.clear();
    await after(publisher, MINUTE / 2);
    expect(printed()).toEqual([OVER]);
  });

  test("says a key that starts failing after the first, for the same reason", async () => {
    const { publisher, refused } = refusing();
    const [first = "", second = ""] = FIVE;
    refused.set("every key", DENIED);
    discard(first);
    await after(publisher, MINUTE / 2);
    printed();

    discard(second);
    for (let run = 0; run < 2; run++) await after(publisher, MINUTE / 2);

    expect(printed()).toEqual([
      `A frame could not be deleted from the bucket; it will be tried again: ${DENIED}`,
    ]);
  });

  test("says a posted frame's failure at once, and not again on the timer", async () => {
    const { publisher, account, refused } = refusing();
    await connect(account);
    refused.set("every key", DENIED);
    const post = await postNow(publisher, await addSelect("portrait"));

    const failure = `A frame could not be deleted from the bucket; it will be tried again: ${DENIED}`;
    expect(printed()).toEqual([`Post ${post.id} published.`, failure]);

    await after(publisher, MINUTE / 2);
    expect(printed()).toEqual([]);
  });

  test("forgets a key that left the cleanup record another way", async () => {
    const { publisher, refused } = refusing();
    const [first = ""] = FIVE;
    refused.set("every key", DENIED);
    discard(first);
    await after(publisher, MINUTE / 2);
    printed();

    db.query("DELETE FROM bucket_cleanup").run();
    await after(publisher, MINUTE / 2);
    expect(printed()).toEqual([OVER]);

    // Nothing of it is left: the same key failing again is said again.
    discard(first);
    await after(publisher, MINUTE / 2);
    expect(printed()).toHaveLength(1);
  });

  test("says what still fails once more after a restart", async () => {
    const { publisher, refused, wrapBucket } = refusing();
    refused.set("every key", DENIED);
    discard(...FIVE);
    await after(publisher, MINUTE / 2);
    const before = printed();

    const restarted = setup({ wrapBucket });
    for (let run = 0; run < 2; run++) await after(restarted.publisher, MINUTE / 2);

    expect(before).toHaveLength(1);
    expect(printed()).toEqual(before);
  });

  test("never prints a key or a path from an error that carries one", async () => {
    const [first = ""] = FIVE;
    const { publisher } = setup({
      wrapBucket: (bucket) => ({
        ...bucket,
        delete: async (key) => {
          throw Object.assign(new Error(`no such file /bucket/${key}`), { code: "ENOENT" });
        },
      }),
    });
    discard(first);

    await after(publisher, MINUTE / 2);

    expect(printed()).toEqual([
      "A frame could not be deleted from the bucket; it will be tried again: Something went wrong (ENOENT).",
    ]);
  });
});
