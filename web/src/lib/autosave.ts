import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { debounce } from "./frame";

export type SaveState = { state: "idle" | "saving" | "saved" } | { state: "failed"; problems: string[] };

type Answer = { error: { status: unknown; value: unknown } | null };

/** `value`, once it has stopped changing for `ms`. The first one that is not undefined comes at once. */
export function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  const [started, setStarted] = useState(value !== undefined);
  if (!started && value !== undefined) {
    setStarted(true);
    setSettled(value);
  }
  const update = useMemo(() => debounce(setSettled, ms), [ms]);
  useEffect(() => update(value), [value, update]);
  useEffect(() => update.cancel, [update]);
  return settled;
}

/**
 * Saves `value` once it settles, as the Frame screen does: saves go one after another so an
 * earlier one never lands after a later one, a change not yet settled is still saved when the
 * screen is left, and one still unsaved when the tab closes is sent as the page goes. A save the
 * server refuses with a 422 reports its `problems`.
 */
export function useAutosave<T>({
  value,
  loaded,
  save,
  url,
  ms,
  onNewer,
}: {
  /** Undefined until loaded, and while what is typed cannot be saved: nothing is sent then. */
  value: T | undefined;
  /** What the server holds: as the screen loaded it, or newer. */
  loaded: T | undefined;
  save: (value: T) => Promise<Answer>;
  /** Where a PUT of the value goes, for the last save as the page closes. */
  url: string;
  ms: number;
  /**
   * Given a newer `loaded` (saved in another tab, say) while nothing here is unsaved or on its
   * way: the screen takes it up. Without it, a newer `loaded` is ignored.
   */
  onNewer?: (loaded: T) => void;
}): SaveState {
  const [state, setState] = useState<SaveState>({ state: "idle" });
  /** The value the server holds, as JSON: what was loaded or last sent. */
  const lastSaved = useRef<string | undefined>(undefined);
  const confirmed = useRef<string | undefined>(undefined);
  const unanswered = useRef(0);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef(value);
  latest.current = value;
  const saveRef = useRef(save);
  saveRef.current = save;

  const onNewerRef = useRef(onNewer);
  onNewerRef.current = onNewer;
  useEffect(() => {
    if (loaded === undefined) return;
    const json = JSON.stringify(loaded);
    if (lastSaved.current === undefined) {
      lastSaved.current = json;
      confirmed.current = json;
      return;
    }
    if (json === confirmed.current || onNewerRef.current === undefined) return;
    // Taken up only with no edit unsaved and no save on its way, so nothing typed here is lost.
    const showing = latest.current === undefined ? undefined : JSON.stringify(latest.current);
    if (showing !== lastSaved.current || lastSaved.current !== confirmed.current || unanswered.current > 0)
      return;
    lastSaved.current = json;
    confirmed.current = json;
    onNewerRef.current(loaded);
  }, [loaded]);

  const send = useCallback((next: T) => {
    unanswered.current++;
    const sent = saving.current
      .then(() => saveRef.current(next))
      .then((result) => {
        if (!result.error) confirmed.current = JSON.stringify(next);
        return result;
      })
      .finally(() => {
        unanswered.current--;
      });
    saving.current = sent.catch(() => {});
    return sent;
  }, []);

  const settled = useSettled(value, ms);

  // A change not yet sent is not "Saved.".
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    const json = value === undefined ? undefined : JSON.stringify(value);
    if (shown.current !== undefined && json !== shown.current) {
      setState((current) => (current.state === "saved" ? { state: "idle" } : current));
    }
    shown.current = json;
  }, [value]);

  useEffect(() => {
    if (settled === undefined || lastSaved.current === undefined) return;
    const json = JSON.stringify(settled);
    if (json === lastSaved.current) return;
    lastSaved.current = json;
    setState({ state: "saving" });
    send(settled)
      .then(({ error }) => {
        if (lastSaved.current !== json) return;
        setState(error ? { state: "failed", problems: problemsIn(error.value) } : { state: "saved" });
      })
      .catch(() => {
        if (lastSaved.current === json) setState({ state: "failed", problems: [] });
      });
  }, [settled, send]);

  // Leaving the screen before a change has settled still saves it.
  useEffect(
    () => () => {
      const pending = latest.current;
      if (pending === undefined || lastSaved.current === undefined) return;
      // Compared with what the server confirmed, so a save that failed is tried once more.
      if (JSON.stringify(pending) === confirmed.current && unanswered.current === 0) return;
      send(pending).catch(() => {});
    },
    [send],
  );

  // Closing or reloading the tab runs no cleanup, so an unsaved change is sent as the page goes.
  useEffect(() => {
    const flush = () => {
      const pending = latest.current;
      if (pending === undefined || confirmed.current === undefined) return;
      const json = JSON.stringify(pending);
      // Sent unless the server is known to hold exactly this: a save still on its way or waiting
      // its turn may leave it holding something else.
      if (json === confirmed.current && unanswered.current === 0) return;
      fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: json,
        keepalive: true,
      })
        .then((response) => {
          if (!response.ok) return;
          lastSaved.current = json;
          confirmed.current = json;
        })
        .catch(() => {});
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [url]);

  return state;
}

/** The reasons in a 422 answer, or none. */
export function problemsIn(value: unknown): string[] {
  if (typeof value !== "object" || value === null || !("problems" in value)) return [];
  const { problems } = value as { problems: unknown };
  return Array.isArray(problems) ? problems.filter((p): p is string => typeof p === "string") : [];
}
