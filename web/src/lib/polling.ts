export type Page = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
export type Timers = Pick<typeof globalThis, "setInterval" | "clearInterval">;

/**
 * Calls `load` every `everyMs` while the page is looked at, and once each time it comes back into
 * view. A hidden page asks for nothing: browsers only slow its timers down. Without `everyMs` it
 * only loads on return. The first load is the caller's, so a change of rate never adds one.
 * Returns what stops it.
 */
export function pollWhileVisible(
  load: () => unknown,
  everyMs: number | undefined,
  page: Page = document,
  timers: Timers = globalThis,
): () => void {
  let visible = page.visibilityState === "visible";
  let timer: ReturnType<Timers["setInterval"]> | undefined;
  const start = () => {
    if (everyMs !== undefined) timer = timers.setInterval(() => void load(), everyMs);
  };
  const stop = () => {
    timers.clearInterval(timer);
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
