/**
 * Says a failure that is retried on a timer when it starts, again when its reason changes, and
 * once when it is over, so one that lasts for days is not said on every run.
 *
 * Each thing that fails is remembered under a name (a bucket key, a file name) that is never
 * printed: only how many failed, and why. Memory only, so a restart says what still fails again.
 */
export function createFailureLog(lines: {
  /** What to say of `count` things newly failing for `reason`. */
  failed: (count: number, reason: string) => string;
  /** What to say once none is failing any more. */
  over: string;
}) {
  const failing = new Map<string, { reason: string; said: boolean }>();
  /** A failure was said, and its end has not been. */
  let open = false;

  return {
    failed(name: string, reason: string): void {
      if (failing.get(name)?.reason !== reason) failing.set(name, { reason, said: false });
    },

    /** Forgets one that no longer fails. */
    ended(name: string): void {
      failing.delete(name);
    },

    /** Forgets all but these, for the ones that went away without being tried again. */
    keepOnly(names: Iterable<string>): void {
      const kept = new Set(names);
      for (const name of failing.keys()) if (!kept.has(name)) failing.delete(name);
    },

    /** Prints what has changed since it was last called: one line for each new reason. */
    say(): void {
      const counts = new Map<string, number>();
      for (const failure of failing.values()) {
        if (failure.said) continue;
        failure.said = true;
        counts.set(failure.reason, (counts.get(failure.reason) ?? 0) + 1);
      }
      for (const [reason, count] of counts) console.error(lines.failed(count, reason));
      if (open && failing.size === 0) console.log(lines.over);
      open = failing.size > 0;
    },
  };
}
