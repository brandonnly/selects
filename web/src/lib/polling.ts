export type Page = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
export type Timers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;

/** The longest wait between checks while something is unsettled. */
const LATER_MS = 60_000;
/** Checks turn frequent this long before a change is due, for a clock a little behind the server's. */
const LEAD_MS = 5000;

/**
 * How long to wait before the next check: `soonMs` once `dueAt` is near or past, before that up to
 * a minute, never past `dueAt`. Undefined with nothing due. `dueAt` is the server's time and `now`
 * the browser's: one ahead only checks often for longer, one behind sees a change a minute late at
 * most, as no wait is ever longer.
 */
export function untilNextPoll(
  dueAt: number | undefined,
  soonMs: number,
  now = Date.now(),
): number | undefined {
  if (dueAt === undefined) return undefined;
  return Math.min(LATER_MS, Math.max(soonMs, dueAt - LEAD_MS - now));
}

/**
 * Calls `load` while the page is looked at, and once each time it comes back into view. `wait`
 * gives the time to the next call and is asked again before each one, so the rate can change with
 * no new answer; a number is a fixed rate. A hidden page asks for nothing: browsers only slow its
 * timers down. While the wait is undefined it only loads on return. The first load is the
 * caller's, so a change of rate never adds one. Returns what stops it.
 */
export function pollWhileVisible(
  load: () => unknown,
  wait: number | (() => number | undefined),
  page: Page = document,
  timers: Timers = globalThis,
): () => void {
  let visible = page.visibilityState === "visible";
  let timer: ReturnType<Timers["setTimeout"]> | undefined;
  const start = () => {
    const ms = typeof wait === "function" ? wait() : wait;
    if (ms === undefined) return;
    // The next wait starts before the load: one that hangs or fails never ends the checks.
    timer = timers.setTimeout(() => {
      start();
      void load();
    }, ms);
  };
  const stop = () => {
    timers.clearTimeout(timer);
    timer = undefined;
  };
  const onChange = () => {
    const was = visible;
    visible = page.visibilityState === "visible";
    if (visible === was) return;
    if (!visible) return stop();
    void load();
    start();
  };

  if (visible) start();
  page.addEventListener("visibilitychange", onChange);
  return () => {
    page.removeEventListener("visibilitychange", onChange);
    stop();
  };
}
