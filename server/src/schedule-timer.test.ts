import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCaptures } from "./capture";
import { DAY, HOUR, MINUTE } from "./clock";
import { openDatabase } from "./db";
import { createLibrary } from "./library";
import { migrations } from "./migrations";
import type { Publisher } from "./publisher";
import { startScheduleTimer } from "./schedule-timer";
import { createScheduler, SCHEDULE_INTERVAL_MS, type Scheduler } from "./scheduler";
import type { Slot } from "./slots";
import { createZones } from "./zones";

const at = (iso: string) => Date.parse(iso);
const NOON = at("2026-11-13T12:00:00Z");
const daily = (time: string, id = "daily"): Slot => ({
  id,
  days: [1, 2, 3, 4, 5, 6, 7],
  time,
  spreadMinutes: 0,
});

let dataDir: string;
let db: Database;
let clockMoved: number;
let posted: { selectId: string; at: number }[];
let hold: Promise<void> | undefined;
let stops: (() => void)[];
const clock = { now: () => Date.now() + clockMoved, sleep: async () => {} };

beforeEach(() => {
  jest.useFakeTimers({ now: NOON - HOUR });
  dataDir = mkdtempSync(join(tmpdir(), "selects-schedule-timer-"));
  db = openDatabase(dataDir, migrations);
  db.run("PRAGMA synchronous = OFF");
  clockMoved = 0;
  posted = [];
  hold = undefined;
  stops = [];
});
afterEach(() => {
  for (const stop of stops) stop();
  jest.useRealTimers();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// `setSystemTime` alone lasts only until the next timer runs.
function setNow(now: number) {
  jest.useRealTimers();
  jest.useFakeTimers({ now });
}
const flush = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};
async function pass(ms: number, step = 250) {
  for (let left = ms; left > 0; left -= step) {
    jest.advanceTimersByTime(Math.min(step, left));
    await flush();
  }
}

const publisher: Pick<Publisher, "publish" | "preview"> = {
  preview: () => ({
    caption: "",
    altText: "",
    hashtagSet: null,
    check: {
      captionCharacters: 0,
      hashtags: 0,
      mentions: 0,
      altTextCharacters: 0,
      warnings: [],
      problems: [],
    },
    problems: [],
    dryRun: false,
    instagram: "fake",
    account: null,
    url: null,
    frame: "",
  }),
  publish: async ({ selectIds: [selectId = ""] }) => {
    posted.push({ selectId, at: clock.now() });
    await hold;
    return { status: "not-in-pool" };
  },
};

function setup(slots: Slot[], options: { timeZone?: string; graceMinutes?: number } = {}) {
  const library = createLibrary({ db, dataDir });
  const captures = createCaptures({ db, library, zones: createZones(db) });
  const insert = db.query(
    `INSERT INTO selects (id, file_name, source, format, bytes, width, height, added_at)
     VALUES (?, 'fixture.jpg', 'upload', 'jpeg', 1000, 800, 1000, '2026-11-01T00:00:00Z')`,
  );
  for (const id of ["a", "b", "c"]) insert.run(id);
  const scheduler = createScheduler({ db, library, captures, publisher, clock, random: () => 0 });
  scheduler.setQueue(["a", "b", "c"]);
  scheduler.setSchedule({
    slots,
    timeZone: options.timeZone ?? "UTC",
    graceMinutes: options.graceMinutes ?? 120,
  });
  return scheduler;
}

function start(scheduler: Pick<Scheduler, "tick" | "nextSlotAt">) {
  const stop = startScheduleTimer(scheduler, clock);
  stops.push(stop);
  return stop;
}

const times = () => posted.map((post) => new Date(post.at).toISOString());

describe("a slot that comes due between two intervals", () => {
  for (const offset of [100, 3_850, 7_600, 11_350, 15_100, 18_850, 22_600, 29_900]) {
    test(`posts at its time, once, ${offset} ms after an interval`, async () => {
      const scheduler = setup([daily("12:00")]);
      setNow(NOON - 2 * MINUTE - offset);
      start(scheduler);
      await pass(5 * MINUTE);
      expect(times()).toEqual(["2026-11-13T12:00:00.000Z"]);
    });
  }

  test("posts once when the interval comes at the same moment", async () => {
    const scheduler = setup([daily("12:00")]);
    setNow(NOON - 2 * MINUTE);
    start(scheduler);
    await pass(5 * MINUTE);
    expect(times()).toEqual(["2026-11-13T12:00:00.000Z"]);
  });

  test("posts once a day, day after day", async () => {
    const scheduler = setup([daily("12:00")]);
    for (let day = 0; day < 3; day++) {
      setNow(NOON + day * DAY - 5 * MINUTE - 17_000);
      const stop = start(scheduler);
      await pass(10 * MINUTE, 1000);
      stop();
    }
    expect(times()).toEqual([
      "2026-11-13T12:00:00.000Z",
      "2026-11-14T12:00:00.000Z",
      "2026-11-15T12:00:00.000Z",
    ]);
  });

  test("posts as soon as a check under way ends, when it came due during it", async () => {
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const scheduler = setup([daily("12:00", "first"), daily("12:01", "second")]);
    setNow(NOON - 10_000);
    start(scheduler);
    await pass(75_000);
    expect(posted).toHaveLength(1);
    hold = undefined;
    release();
    await flush();
    await pass(250);
    expect(posted).toHaveLength(2);
    expect((posted[1]?.at ?? 0) - (NOON + 65_000)).toBeLessThan(300);
    await pass(5 * MINUTE);
    expect(posted).toHaveLength(2);
  });
});

describe("a slot changed after the timer was set for it", () => {
  const [ID, DATE] = ["daily", "2026-11-13"];
  async function changed(change: (scheduler: Scheduler) => void) {
    const scheduler = setup([daily("12:00")]);
    setNow(NOON - 20_000);
    start(scheduler);
    await pass(10_000);
    change(scheduler);
    await pass(5 * MINUTE);
    return scheduler;
  }

  test("does not post when paused", async () => {
    const scheduler = await changed((s) => s.setPaused(true));
    expect(posted).toEqual([]);
    expect(scheduler.history()[0]?.state).toBe("paused");
  });

  test("does not post when skipped", async () => {
    await changed((s) => s.skip(ID, DATE));
    expect(posted).toEqual([]);
  });

  test("does not post when removed", async () => {
    await changed((s) => s.setSchedule({ slots: [], timeZone: "UTC", graceMinutes: 120 }));
    expect(posted).toEqual([]);
  });

  test("posts the select swapped in", async () => {
    await changed((s) => s.swap(ID, DATE));
    expect(posted).toEqual([{ selectId: "b", at: NOON }]);
  });

  test("posts at its new time when moved later", async () => {
    await changed((s) => s.setSchedule({ slots: [daily("12:02")], timeZone: "UTC", graceMinutes: 120 }));
    expect(times()).toEqual(["2026-11-13T12:02:00.000Z"]);
  });

  test("posts within an interval when resumed or taken back from a skip just before its time", async () => {
    await changed((s) => {
      s.setPaused(true);
      s.setPaused(false);
      s.skip(ID, DATE);
      s.unskip(ID, DATE);
    });
    expect(posted).toHaveLength(1);
    const late = (posted[0]?.at ?? 0) - NOON;
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThanOrEqual(SCHEDULE_INTERVAL_MS);
  });
});

describe("a clock that disagrees with the timers", () => {
  test("a timer that fires early posts nothing until the slot is due", async () => {
    const scheduler = setup([daily("12:00")]);
    setNow(NOON - 20_000);
    start(scheduler);
    await flush();
    clockMoved = -3;
    await pass(19_999, 1);
    await pass(1, 1);
    expect(posted).toEqual([]);
    await pass(10, 1);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.at).toBeGreaterThanOrEqual(NOON);
    await pass(5 * MINUTE);
    expect(posted).toHaveLength(1);
  });

  for (const [name, moved] of [
    ["back an hour before", -HOUR],
    ["back ten seconds before", -10_000],
  ] as const) {
    test(`set ${name} the slot, it posts at its time on the new clock, once`, async () => {
      const scheduler = setup([daily("12:00")]);
      setNow(NOON - 20_000);
      start(scheduler);
      await pass(10_000);
      clockMoved = moved;
      await pass(HOUR + 5 * MINUTE);
      expect(times()).toEqual(["2026-11-13T12:00:00.000Z"]);
    });
  }

  test("set back after the slot posted, it does not post again", async () => {
    const scheduler = setup([daily("12:00")]);
    setNow(NOON - 20_000);
    start(scheduler);
    await pass(MINUTE);
    clockMoved = -HOUR;
    await pass(2 * HOUR);
    expect(posted).toHaveLength(1);
  });

  test("set forward past the slot, or a machine that slept through it, it posts once within grace", async () => {
    const scheduler = setup([daily("12:00")]);
    setNow(NOON - 20_000);
    start(scheduler);
    await pass(10_000);
    clockMoved = 40 * MINUTE;
    await pass(5 * MINUTE);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.at).toBeLessThanOrEqual(NOON + 40 * MINUTE + SCHEDULE_INTERVAL_MS);
  });

  test("slept past the grace period, it is missed", async () => {
    const scheduler = setup([daily("12:00")], { graceMinutes: 0 });
    setNow(NOON - 20_000);
    start(scheduler);
    await pass(10_000);
    clockMoved = 40 * MINUTE;
    await pass(5 * MINUTE);
    expect(posted).toEqual([]);
    expect(scheduler.history()[0]?.state).toBe("missed");
  });

  for (const [change, date, time, due] of [
    ["a time the clocks skip", "2027-03-14T07:00:00Z", "02:30", "2027-03-14T07:30:00.000Z"],
    ["a time that happens twice", "2026-11-01T05:00:00Z", "01:30", "2026-11-01T05:30:00.000Z"],
  ] as const) {
    test(`${change} posts once, at the moment ADR 0007 gives it`, async () => {
      setNow(at(date) - 7_000);
      const scheduler = setup([daily(time)], { timeZone: "America/New_York" });
      start(scheduler);
      await pass(3 * HOUR, 1000);
      expect(times()).toEqual([due]);
    });
  }
});

describe("the timer", () => {
  const fake = (nextSlotAt: () => number | null, tick = async () => {}) => {
    let ticks = 0;
    return {
      ticks: () => ticks,
      nextSlotAt,
      tick: () => {
        ticks++;
        return tick();
      },
    };
  };

  test("is only the interval while no slot is planned, or the next is far off", async () => {
    for (const next of [null, Date.now() + 60 * DAY]) {
      const scheduler = fake(() => next);
      const stop = start(scheduler);
      await flush();
      expect(jest.getTimerCount()).toBe(1);
      await pass(10 * MINUTE);
      expect(scheduler.ticks()).toBe(21);
      stop();
    }
  });

  test("never loops over a slot that a check leaves planned", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const due = Date.now() + 10_000;
      const scheduler = fake(
        () => due,
        async () => {
          throw new Error("no disk");
        },
      );
      start(scheduler);
      await pass(10 * MINUTE);
      expect(scheduler.ticks()).toBe(22);
      expect(error).toHaveBeenCalledTimes(22);
    } finally {
      error.mockRestore();
    }
  });

  test("keeps the interval when the next slot cannot be read", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const scheduler = fake(() => {
        throw new Error("no disk");
      });
      start(scheduler);
      await pass(MINUTE);
      expect(scheduler.ticks()).toBe(3);
    } finally {
      error.mockRestore();
    }
  });

  test("is cleared by a stop, also one during a check", async () => {
    const idle = start(fake(() => Date.now() + 10_000));
    await flush();
    expect(jest.getTimerCount()).toBe(2);
    idle();
    expect(jest.getTimerCount()).toBe(0);

    let release = () => {};
    const busy = start(
      fake(
        () => Date.now() + 10_000,
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      ),
    );
    busy();
    release();
    await flush();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("stores the time of a check no more often than every five minutes, with a slot each minute", async () => {
    const minutes = Array.from({ length: 50 }, (_, n) => daily(`12:${String(n).padStart(2, "0")}`, `s${n}`));
    const scheduler = setup(minutes);
    setNow(NOON - 7_000);
    start(scheduler);
    const stored = new Set<number>();
    for (let second = 0; second < 50 * 60; second++) {
      await pass(1000);
      const row = db
        .query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'scheduleTickedAt'")
        .get();
      stored.add(Number(row?.value));
    }
    expect(posted).toHaveLength(50);
    const writes = [...stored];
    for (const [index, write] of writes.slice(1).entries()) {
      expect(write - (writes[index] ?? 0)).toBeGreaterThanOrEqual(5 * MINUTE);
    }
  });
});
