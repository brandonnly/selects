import { type Clock, systemClock } from "./clock";
import { errorKind } from "./library";
import { SCHEDULE_INTERVAL_MS, type Scheduler } from "./scheduler";

export function startScheduleTimer(
  scheduler: Pick<Scheduler, "tick" | "nextSlotAt">,
  clock: Pick<Clock, "now"> = systemClock,
): () => void {
  let atDue: ReturnType<typeof setTimeout> | undefined;
  let ticking = false;
  let stopped = false;

  const tick = async () => {
    if (ticking) return;
    ticking = true;
    clearTimeout(atDue);
    const began = clock.now();
    try {
      await scheduler.tick().finally(() => {
        if (!stopped) arm(began);
      });
    } catch (error) {
      console.error(`The schedule could not run (${errorKind(error)}).`);
    } finally {
      ticking = false;
    }
  };

  const arm = (began: number) => {
    const due = scheduler.nextSlotAt();
    // A slot this tick could have posted waits for the interval, so one that fails never loops.
    if (due === null || due <= began) return;
    const wait = Math.max(0, due - clock.now());
    if (wait < SCHEDULE_INTERVAL_MS) atDue = setTimeout(tick, wait);
  };

  void tick();
  const interval = setInterval(tick, SCHEDULE_INTERVAL_MS);
  return () => {
    stopped = true;
    clearInterval(interval);
    clearTimeout(atDue);
  };
}
