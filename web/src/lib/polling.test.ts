import { describe, expect, test } from "bun:test";
import { type Page, pollWhileVisible, type Timers } from "./polling";

/** A page to hide and show, and a clock that moves only when told to. */
function setup(visibilityState: DocumentVisibilityState = "visible") {
  const target = new EventTarget();
  const page = Object.assign(target, { visibilityState }) as unknown as Page & {
    visibilityState: DocumentVisibilityState;
  };
  const running = new Map<number, { run: () => void; every: number; next: number }>();
  let now = 0;
  let ids = 0;
  const timers = {
    setInterval(run: () => void, every: number) {
      running.set(++ids, { run, every, next: now + every });
      return ids;
    },
    clearInterval(id: number | undefined) {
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
    timersRunning: () => running.size,
    turn(state: DocumentVisibilityState) {
      page.visibilityState = state;
      target.dispatchEvent(new Event("visibilitychange"));
    },
    wait(ms: number) {
      const until = now + ms;
      while (now < until) {
        now++;
        for (const timer of [...running.values()]) {
          if (timer.next > now) continue;
          timer.next += timer.every;
          timer.run();
        }
      }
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

  test("with no interval it still loads on return, and sets no timer", () => {
    const { page, timers, load, loads, timersRunning, turn } = setup();
    pollWhileVisible(load, undefined, page, timers);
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
