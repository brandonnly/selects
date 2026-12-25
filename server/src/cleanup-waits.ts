import type { BucketError } from "./bucket";
import { type Clock, MINUTE } from "./clock";

/** Shorter than the 30 seconds between two runs of the timer: over by the next run. */
const NEXT_RUN = MINUTE / 6;

/** The wait after each of the first refusals in a row. */
const DELAYS = [NEXT_RUN, NEXT_RUN, NEXT_RUN, MINUTE, 2 * MINUTE] as const;

/**
 * The wait after every later one: the longest a deletion is put off once the bucket would accept
 * it again, so the longest extra time a file stays public (ADR 0012).
 */
export const CLEANUP_CAP = 5 * MINUTE;

type Wait = { failures: number; nextAt: number; reason: string };

/**
 * When each key on the cleanup record is next tried. A key it knows nothing of is due at once,
 * so one is only ever passed over with a time set for its next try.
 *
 * A refusal that is about the bucket and not the key (`BucketError.bucketWide`) is one wait that
 * the keys share: when it is over one key is asked about, and its answer stands for the rest.
 * Memory only, so a restart tries every key afresh.
 */
export function createCleanupWaits(clock: Clock) {
  /** The keys refused since the bucket last deleted one, the one asked about longest ago first. */
  const waits = new Map<string, Wait>();
  /** The wait of every key whose last refusal was about the bucket: one object, held by each. */
  let shared: Wait | undefined;
  /** The bucket did not answer during this run, so nothing more is asked of it until the next. */
  let silent = false;
  /** The latest time seen. */
  let latest = 0;

  function reset(): void {
    waits.clear();
    shared = undefined;
    silent = false;
  }

  function now(): number {
    const time = clock.now();
    // A clock set back would stretch every wait by as much.
    if (time < latest) reset();
    latest = time;
    return time;
  }

  const grown = (failures: number, reason: string): Wait => ({
    failures: failures + 1,
    nextAt: now() + (DELAYS[failures] ?? CLEANUP_CAP),
    reason,
  });

  return {
    /**
     * Starts a run over the keys now on the record, and gives the order to take them in: new ones
     * first, as a deletion that works ends every wait.
     */
    startRun(keys: string[]): string[] {
      now();
      silent = false;
      const recorded = new Set(keys);
      // One that left the record another way was deleted, so the bucket works again.
      if ([...waits.keys()].some((key) => !recorded.has(key))) reset();
      const waiting = [...waits].sort(([, a], [, b]) => a.nextAt - b.nextAt).map(([key]) => key);
      return [...keys.filter((key) => !waits.has(key)), ...waiting];
    },

    /** Whether to try a key now. One that is not due always has a time set for its next try. */
    isDue(key: string): boolean {
      const time = now();
      const wait = waits.get(key);
      if (wait !== undefined && wait.nextAt > time) return false;
      if (!silent || shared === undefined) return true;
      waits.set(key, shared);
      return false;
    },

    /** The bucket deleted a key, so it works again: every other key is due at once. */
    deleted: reset,

    /** A key could not be deleted. */
    refused(key: string, reason: string, about: BucketError["bucketWide"]): void {
      const time = now();
      let wait: Wait;
      if (about === undefined) {
        wait = grown(waits.get(key)?.failures ?? 0, reason);
      } else {
        // A new key refused while the others wait joins them, and does not put off their next try.
        if (shared === undefined) shared = grown(0, reason);
        else if (shared.nextAt <= time) Object.assign(shared, grown(shared.failures, reason));
        else shared.reason = reason;
        wait = shared;
      }
      silent = about === "no-answer";
      // Taken out first, so it goes to the back: the next to be asked about is another key, and
      // one the bucket will never delete cannot keep the rest from being tried.
      waits.delete(key);
      waits.set(key, wait);
    },

    /** Each key that is waiting, and why: a shared refusal counts for every key that shares it. */
    reasons: (): [key: string, reason: string][] => [...waits].map(([key, { reason }]) => [key, reason]),
  };
}
