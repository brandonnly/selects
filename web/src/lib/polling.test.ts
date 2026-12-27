import { describe, expect, test } from "bun:test";
import { type Page, pollWhileVisible, type Timers, untilNextPoll } from "./polling";
import { nextChangeAt } from "./posts";

/** A page to hide and show, and a clock that moves only when told to. */
function setup(visibilityState: DocumentVisibilityState = "visible") {
  const target = new EventTarget();
  const page = Object.assign(target, { visibilityState }) as unknown as Page & {
    visibilityState: DocumentVisibilityState;
  };
  const running = new Map<number, { run: () => void; at: number }>();
  let now = 0;
  let ids = 0;
  const timers = {
    setTimeout(run: () => void, ms: number) {
      running.set(++ids, { run, at: now + ms });
      return ids;
    },
    clearTimeout(id: number | undefined) {
      if (id !== undefined) running.delete(id);
    },
  } as unknown as Timers;
  let loads = 0;
  return {
    page,
    timers,
    load: () => {
      loads++;
    },
    loads: () => loads,
    now: () => now,
    timersRunning: () => running.size,
    turn(state: DocumentVisibilityState) {
      page.visibilityState = state;
      target.dispatchEvent(new Event("visibilitychange"));
    },
    wait(ms: number) {
      const until = now + ms;
      for (;;) {
        const [next] = [...running].sort(([, a], [, b]) => a.at - b.at);
        if (next === undefined || next[1].at > until) break;
        running.delete(next[0]);
        now = next[1].at;
        next[1].run();
      }
      now = until;
    },
  };
}

describe("polling while the page is visible", () => {
  test("loads at the interval, and leaves the first load to the caller", () => {
    const { page, timers, load, loads, wait } = setup();
    pollWhileVisible(load, 100, page, timers);
    expect(loads()).toBe(0);
    wait(300);
    expect(loads()).toBe(3);
  });

  test("a hidden page has no timer and loads nothing", () => {
    const { page, timers, load, loads, timersRunning, turn, wait } = setup();
    pollWhileVisible(load, 100, page, timers);
    turn("hidden");
    expect(timersRunning()).toBe(0);
    wait(10_000);
    expect(loads()).toBe(0);
  });

  test("coming back loads once at once, then a whole interval later", () => {
    const { page, timers, load, loads, turn, wait } = setup();
    pollWhileVisible(load, 100, page, timers);
    wait(90);
    turn("hidden");
    wait(1000);
    turn("visible");
    expect(loads()).toBe(1);
    wait(99);
    expect(loads()).toBe(1);
    wait(1);
    expect(loads()).toBe(2);
  });

  test("repeated switches never leave a second timer", () => {
    const { page, timers, load, loads, timersRunning, turn, wait } = setup();
    pollWhileVisible(load, 100, page, timers);
    for (let i = 0; i < 5; i++) {
      turn("hidden");
      turn("visible");
    }
    // A change that says what is already known is not a return.
    turn("visible");
    expect(loads()).toBe(5);
    expect(timersRunning()).toBe(1);
    wait(100);
    expect(loads()).toBe(6);
  });

  test("a page opened in the background starts once it is visible", () => {
    const { page, timers, load, loads, timersRunning, turn, wait } = setup("hidden");
    pollWhileVisible(load, 100, page, timers);
    wait(1000);
    expect(timersRunning()).toBe(0);
    expect(loads()).toBe(0);
    turn("visible");
    expect(loads()).toBe(1);
    wait(100);
    expect(loads()).toBe(2);
  });

  test("the wait is asked again before each load, so the rate changes with no new answer", () => {
    const { page, timers, load, loads, now, wait } = setup();
    pollWhileVisible(load, () => (now() < 200 ? 100 : 10), page, timers);
    wait(200);
    expect(loads()).toBe(2);
    wait(100);
    expect(loads()).toBe(12);
  });

  test("a return takes the rate that holds then, not the one from before", () => {
    const { page, timers, load, loads, now, turn, wait } = setup();
    pollWhileVisible(load, () => (now() < 200 ? 100 : 10), page, timers);
    turn("hidden");
    wait(500);
    turn("visible");
    expect(loads()).toBe(1);
    wait(10);
    expect(loads()).toBe(2);
  });

  test("a load that never ends does not stop the next one", () => {
    const { page, timers, wait } = setup();
    let asked = 0;
    pollWhileVisible(
      () => {
        asked++;
        return new Promise(() => {});
      },
      100,
      page,
      timers,
    );
    wait(300);
    expect(asked).toBe(3);
  });

  test("with no interval it still loads on return, and sets no timer", () => {
    const { page, timers, load, loads, timersRunning, turn } = setup();
    pollWhileVisible(load, () => undefined, page, timers);
    turn("hidden");
    turn("visible");
    expect(loads()).toBe(1);
    expect(timersRunning()).toBe(0);
  });

  test("once stopped, neither the timer nor a return loads, whether stopped visible or hidden", () => {
    for (const state of ["visible", "hidden"] as const) {
      const { page, timers, load, loads, timersRunning, turn, wait } = setup();
      const stop = pollWhileVisible(load, 100, page, timers);
      if (state === "hidden") turn("hidden");
      stop();
      turn("hidden");
      turn("visible");
      wait(1000);
      expect(loads()).toBe(0);
      expect(timersRunning()).toBe(0);
    }
  });
});

describe("how long to wait before the next check", () => {
  const now = 1_000_000_000;

  test("the frequent rate once a change is due, nearly due, or overdue", () => {
    expect(untilNextPoll(0, 3000, now)).toBe(3000);
    expect(untilNextPoll(now - 30_000, 3000, now)).toBe(3000);
    expect(untilNextPoll(now, 3000, now)).toBe(3000);
    expect(untilNextPoll(now + 5000, 3000, now)).toBe(3000);
  });

  test("a minute while it is far off, and less to be back before it", () => {
    expect(untilNextPoll(now + 120_000, 3000, now)).toBe(60_000);
    expect(untilNextPoll(now + 40_000, 3000, now)).toBe(35_000);
    for (let left = 5000; left <= 120_000; left += 100) {
      expect(untilNextPoll(now + left, 3000, now)).toBeLessThan(left);
    }
  });

  test("a minute with something unsettled at no known time, and none with nothing", () => {
    expect(untilNextPoll(Number.POSITIVE_INFINITY, 3000, now)).toBe(60_000);
    expect(untilNextPoll(undefined, 3000, now)).toBeUndefined();
  });
});

describe("following a post from a failed attempt to its retry", () => {
  const WAIT = 120_000;

  /**
   * A post that failed at 0 and is published by the retry timer's first run once its wait is over,
   * `late` after that. Counts the checks until one finds it published, and how long that took.
   */
  function follow({ late = 0, skew = 0, sending = 0 }) {
    const { page, timers, now, wait } = setup();
    const startsAt = WAIT + late;
    const endsAt = startsAt + sending;
    const read = () =>
      now() < startsAt
        ? ({ state: "retrying", nextAttemptAt: WAIT } as const)
        : ({ state: now() < endsAt ? "publishing" : "published", nextAttemptAt: null } as const);
    let loads = 0;
    let foundAt: number | undefined;
    let stop = () => {};
    // As the screens do: polling starts again when an answer moves the next change.
    const show = (dueAt: number | undefined) => {
      stop = pollWhileVisible(
        () => {
          loads++;
          const post = read();
          if (post.state === "published") foundAt ??= now();
          const next = nextChangeAt([post]);
          if (next === dueAt) return;
          stop();
          show(next);
        },
        () => untilNextPoll(dueAt, 3000, now() + skew),
        page,
        timers,
      );
    };
    show(nextChangeAt([read()]));
    wait(30 * 60_000);
    return { loads, after: (foundAt ?? Number.POSITIVE_INFINITY) - endsAt };
  }

  test("asks little during the wait, and shows the outcome within one frequent check", () => {
    for (let late = 0; late <= 30_000; late += 500) {
      const { loads, after } = follow({ late, sending: 4000 });
      expect(after).toBeLessThanOrEqual(3000);
      // Every 3 seconds throughout would be 40 checks before the retry is even due.
      expect(loads).toBeLessThanOrEqual(2 + Math.ceil((5000 + late + 4000) / 3000) + 1);
    }
  });

  test("a clock ahead of the server's costs checks, not time", () => {
    for (const skew of [10_000, 60_000, 24 * 3_600_000]) {
      expect(follow({ late: 15_000, skew }).after).toBeLessThanOrEqual(3000);
    }
  });

  test("a clock behind the server's costs a minute at most, however far behind", () => {
    for (const skew of [-3000, -10_000, -60_000, -24 * 3_600_000]) {
      for (let late = 0; late <= 30_000; late += 5000) {
        expect(follow({ late, skew }).after).toBeLessThanOrEqual(60_000);
      }
    }
  });
});
