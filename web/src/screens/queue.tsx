import type { Run, Select } from "@selects/server";
import { CalendarDays, Plus, RotateCcw, Shuffle, SkipForward, Undo2 } from "lucide-react";
import { type ComponentProps, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { api } from "@/api";
import { FramePreview } from "@/components/frame-preview";
import { PickRulesEditor } from "@/components/pick-rules";
import { QueueList } from "@/components/queue-list";
import { ScheduleEditor } from "@/components/schedule-editor";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { problemsIn } from "@/lib/autosave";
import { createFreshness, type Freshness, track } from "@/lib/freshness";
import { pollWhileVisible } from "@/lib/polling";
import { createSaves } from "@/lib/saves";
import { describeRun, move, slotTime } from "@/lib/schedule";
import { Screen } from "./screen";

/** How often next up and recent slots are checked again: the schedule runs every half minute. */
const POLL_MS = 30_000;

type ScheduleView = NonNullable<Awaited<ReturnType<typeof api.schedule.get>>["data"]>;
type QueueView = { queue: Select[]; pool: Select[] };

export function QueueScreen() {
  const [view, setView] = useState<ScheduleView | undefined>();
  const [queue, setQueue] = useState<QueueView | undefined>();
  const [loadError, setLoadError] = useState({ schedule: false, queue: false });
  const [queueError, setQueueError] = useState(false);
  // Every change to what the schedule read shows goes through this: a read that began before a
  // change, or while one was on its way, never puts an older schedule back on screen.
  const [fresh] = useState(createFreshness);

  const loadSchedule = useCallback(async () => {
    const read = fresh.startRead();
    let failed = true;
    try {
      const { data, error } = await api.schedule.get();
      if (data && read !== undefined && fresh.readIsFresh(read)) {
        fresh.showRead(read);
        setView(data);
      }
      failed = error !== null;
    } catch {}
    // A failure of a read that a change has since overtaken says nothing about now.
    if (!failed || fresh.readIsFresh(read)) setLoadError((current) => ({ ...current, schedule: failed }));
  }, [fresh]);
  /** Shows a change's answer when it is the latest; otherwise the latest one's answer shows. */
  const showAnswer = useCallback(
    (latest: boolean, data: ScheduleView | null | undefined) => {
      // An answer that is not the latest may still be the last to arrive: what the server
      // holds is read again (and shown only once no change is on its way).
      if (!latest || !data) void loadSchedule();
      else setView(data);
    },
    [loadSchedule],
  );

  // Queue changes go one after another, and one that a newer change has replaced is not sent: each
  // save holds the whole queue. Only the answer to the latest is shown. A read is shown only if no
  // change was started or waiting while it ran, and no read that began after it has been shown: an
  // older read never replaces a newer queue.
  const [saves] = useState(createSaves);
  const reads = useRef(0);
  const shownRead = useRef(0);
  const loadQueue = useCallback(async () => {
    const mine = saves.started();
    const quiet = () => mine === saves.started() && saves.waiting() === 0;
    if (!quiet()) return;
    const read = ++reads.current;
    let failed = true;
    try {
      const { data, error } = await api.queue.get();
      if (data && quiet() && read > shownRead.current) {
        shownRead.current = read;
        setQueue(data);
      }
      failed = error !== null;
    } catch {}
    // How a read went says nothing about now once a later one has been shown.
    if (read >= shownRead.current) setLoadError((current) => ({ ...current, queue: failed }));
  }, [saves]);
  const retry = () => {
    void loadSchedule();
    void loadQueue();
  };

  useEffect(() => {
    void loadSchedule();
    void loadQueue();
    return pollWhileVisible(() => {
      void loadSchedule();
      void loadQueue();
    }, POLL_MS);
  }, [loadSchedule, loadQueue]);

  const changeQueue = (next: QueueView) => {
    setQueue(next);
    const selectIds = next.queue.map((select) => select.id);
    void saves.save(
      // Next up changes with the queue: a schedule read overlapping it is not shown.
      () => track(fresh, () => api.queue.put({ selectIds })),
      ({ answer: { data, error } }) => {
        setQueueError(error !== null);
        if (data) setQueue(data);
        void loadSchedule();
      },
      () => setQueueError(true),
    );
  };

  const planned = (view?.upcoming ?? [])
    .filter((run) => run.state === "planned" && run.selectId !== null)
    .map((run) => run.selectId)
    .join(" ");
  const nextUp = useMemo(() => new Set(planned.split(" ")), [planned]);

  return (
    <Screen title="Queue" hideTitle={view !== undefined}>
      {(loadError.schedule || loadError.queue) && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-4 border-l-2 border-destructive bg-muted p-5 text-sm text-destructive"
        >
          {view === undefined || queue === undefined
            ? "Couldn't load the queue and the schedule."
            : "Couldn't reach the server: what shows may be out of date."}
          <Button variant="outline" size="sm" onClick={retry}>
            Try again
          </Button>
        </div>
      )}

      <div className="grid items-start gap-9 md:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] md:gap-[7%]">
        {view !== undefined && (
          <section
            aria-labelledby="next-up"
            className="flex min-w-0 flex-col gap-4 md:sticky md:top-6 md:has-[li+li]:static"
          >
            <Status
              view={view}
              queued={queue?.queue.length ?? 0}
              fresh={fresh}
              onAnswer={showAnswer}
              loadSchedule={loadSchedule}
            />
            <NextUp view={view} fresh={fresh} onAnswer={showAnswer} />
          </section>
        )}
        <div className="flex min-w-0 flex-col gap-9">
          {view !== undefined && view.attention.length > 0 && (
            <Attention view={view} fresh={fresh} onAnswer={showAnswer} />
          )}
          {queue !== undefined && (
            <section aria-labelledby="queued" className="flex flex-col gap-4">
              <div className="flex min-h-11 items-center justify-between">
                <h2 id="queued" className="section-title">
                  Queue{" "}
                  <span className="ml-1 font-mono text-sm tracking-normal text-muted-foreground">
                    {queue.queue.length}
                  </span>
                </h2>
                {queue.pool.length > 0 ? (
                  <a
                    className="inline-flex min-h-11 items-center gap-1 rounded-full bg-primary px-4 text-sm text-primary-foreground hover:bg-primary/90"
                    href="#pool"
                  >
                    <Plus aria-hidden className="size-4" />
                    Add from pool
                  </a>
                ) : (
                  <AddPhotos />
                )}
              </div>
              <p className="sr-only">
                The queue posts first. Drag a handle or focus it and use the arrow keys, Home or End.
              </p>
              {queueError && <p className="text-sm text-destructive">Couldn't save the queue. Try again.</p>}
              {queue.queue.length === 0 && (
                <p className="border-t py-4 text-sm text-muted-foreground">
                  {queue.pool.length === 0
                    ? "Upload photos in Library to fill the pool."
                    : "Nothing queued. Slots pick from the pool."}
                </p>
              )}
              {queue.queue.length > 0 && (
                <StillQueueList
                  view={queue}
                  selects={queue.queue}
                  nextUp={nextUp}
                  onMove={(from, to) => changeQueue({ ...queue, queue: move(queue.queue, from, to) })}
                  onRemove={(id) => {
                    const removed = queue.queue.find((select) => select.id === id);
                    changeQueue({
                      queue: queue.queue.filter((select) => select.id !== id),
                      pool: removed === undefined ? queue.pool : [removed, ...queue.pool],
                    });
                  }}
                />
              )}
              <StillPool
                view={queue}
                pool={queue.pool}
                onAdd={(select) =>
                  changeQueue({
                    queue: [...queue.queue, select],
                    pool: queue.pool.filter((other) => other.id !== select.id),
                  })
                }
              />
            </section>
          )}

          {view !== undefined && view.history.length > 0 && (
            <section aria-labelledby="recent-slots" className="flex flex-col gap-3">
              <h2 id="recent-slots" className="section-title">
                Recent slots
              </h2>
              <ul className="flex flex-col gap-2 text-sm">
                {view.history.slice(0, 8).map((run) => {
                  const { label, detail } = describeRun(run);
                  return (
                    <li key={run.id} className="flex flex-col gap-0.5 border-t py-3">
                      <span className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-medium">{slotTime(run.dueAt, view.schedule.timeZone)}</span>
                        <span
                          className={
                            label === "Failed" || label === "Needs checking"
                              ? "text-destructive"
                              : run.state === "posted" || run.state === "dry-run"
                                ? ""
                                : "text-muted-foreground"
                          }
                        >
                          {label}
                        </span>
                      </span>
                      {run.fileName !== null && (
                        <span className="truncate text-muted-foreground">{run.fileName}</span>
                      )}
                      {detail !== null && <span className="text-muted-foreground">{detail}</span>}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
    </Screen>
  );
}

/** The pause switch, and what the schedule will do next, in words. */
type OnAnswer = (latest: boolean, data: ScheduleView | null | undefined) => void;

function Status({
  view,
  queued,
  loadSchedule,
  fresh,
  onAnswer,
}: {
  view: ScheduleView;
  queued: number;
  loadSchedule: () => Promise<void>;
  fresh: Freshness;
  onAnswer: OnAnswer;
}) {
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const setPaused = async (paused: boolean) => {
    setState("saving");
    try {
      const {
        answer: { data, error },
        latest,
      } = await track(fresh, () => api.schedule.paused.put({ paused }));
      if (error || !data) throw error;
      onAnswer(latest, data);
      setState("idle");
    } catch {
      setState("failed");
    }
  };

  const notes: { text: string; alert?: boolean; link?: boolean }[] = [];
  if (view.paused) notes.push({ text: "Posting paused. Slots missed during a pause stay skipped." });
  else if (
    view.nextSlotAt === null &&
    view.upcoming.length > 0 &&
    !view.upcoming.some((run) => run.state === "posting")
  )
    notes.push({ text: "No slot in the next day has anything to post." });
  if (view.dryRun) {
    notes.push({ text: "Dry run is on: each slot records a dry run, and the select stays where it was." });
    if (view.problems.length > 0)
      notes.push({
        text: `With dry run off, slots couldn't post yet: ${view.problems.join(" ")}`,
        link: true,
      });
  } else if (!view.paused && view.problems.length > 0) {
    notes.push({
      text: `Slots can't post: ${view.problems.join(" ")} Until then each slot takes nothing from the queue or the pool.`,
      alert: true,
      link: true,
    });
  }

  const [editors] = useState(() => document.createElement("div"));

  return (
    <>
      <div className="flex items-center justify-between">
        <h2 id="next-up" className="section-title">
          Next up
        </h2>
        <Sheet>
          <SheetTrigger asChild>
            <Button variant={view.schedule.slots.length === 0 ? "default" : "outline"} size="sm">
              <CalendarDays className="size-4" aria-hidden />
              {view.paused
                ? "Posting paused"
                : view.schedule.slots.length === 0
                  ? "Set schedule"
                  : "Schedule"}
            </Button>
          </SheetTrigger>
          <SheetContent className="editor-sheet" aria-describedby={undefined}>
            <SheetTitle className="section-title">Posting</SheetTitle>
            <div>
              <label htmlFor="pause" className="flex items-center gap-2 text-sm font-medium">
                <Switch
                  id="pause"
                  checked={view.paused}
                  disabled={state === "saving"}
                  onCheckedChange={setPaused}
                />
                Pause posting
              </label>
              <p className="text-sm text-muted-foreground">
                Pausing skips scheduled slots. Post now and retries for posts already started still work.
              </p>
              {state === "failed" && (
                <p role="alert" className="text-sm text-destructive">
                  Couldn't save. Try again.
                </p>
              )}
            </div>
            <Mount node={editors} />
          </SheetContent>
        </Sheet>
        {createPortal(
          <Tabs defaultValue="schedule">
            <TabsList aria-label="Posting settings">
              <TabsTrigger value="schedule">Schedule</TabsTrigger>
              <TabsTrigger value="rules">Pick rules</TabsTrigger>
            </TabsList>
            <TabsContent value="schedule" forceMount className="mt-4 data-[state=inactive]:hidden">
              <ScheduleEditor schedule={view.schedule} fresh={fresh} onSaved={onAnswer} />
            </TabsContent>
            <TabsContent value="rules" forceMount className="mt-4 data-[state=inactive]:hidden">
              <PickRulesEditor rules={view.rules} fresh={fresh} onSaved={() => void loadSchedule()} />
            </TabsContent>
          </Tabs>,
          editors,
        )}
      </div>
      {view.poolSize === 0 &&
        queued === 0 &&
        view.upcoming.length === 0 &&
        view.schedule.slots.length > 0 && (
          <p className="text-sm">
            Nothing to post.{" "}
            <Link className="underline underline-offset-4" to="/library">
              Add photos in Library
            </Link>
          </p>
        )}
      {notes.map((note) => (
        <p
          key={note.text}
          role={note.alert ? "alert" : undefined}
          className={
            note.alert
              ? "border-l-2 border-destructive pl-3 text-sm text-destructive"
              : "text-sm text-muted-foreground"
          }
        >
          {note.text}
          {note.link && (
            <>
              {" "}
              <Link to="/settings" className="underline underline-offset-4">
                Settings
              </Link>
            </>
          )}
        </p>
      ))}
    </>
  );
}

/** The slots to come within a day, each with its next up, to swap or skip. */
function NextUp({ view, fresh, onAnswer }: { view: ScheduleView; fresh: Freshness; onAnswer: OnAnswer }) {
  const [problem, setProblem] = useState<{ key: string; text: string } | undefined>();
  // Each run's own pending action: one starting on another run never frees this one's controls.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());

  if (view.upcoming.length === 0) {
    return (
      <div className="flex min-h-60 flex-col justify-center gap-3 bg-muted p-7 md:min-h-96">
        <img src="/favicon.svg" className="mb-2 size-14" alt="" />
        <h3 className="section-title">
          {view.schedule.slots.length === 0 ? "No slots yet" : "No slots in the next day"}
        </h3>
        <p className="max-w-72 text-sm text-muted-foreground">
          {view.schedule.slots.length === 0
            ? "Set a schedule to start posting. Selects makes a pick a day before each slot."
            : "Next up is chosen a day before each slot."}
        </p>
      </div>
    );
  }

  const act = async (run: Run, action: "swap" | "skip" | "unskip") => {
    const key = run.id;
    setBusy((current) => new Set(current).add(key));
    setProblem((current) => (current?.key === key ? undefined : current));
    try {
      const {
        answer: { data, error },
        latest,
      } = await track(fresh, () => api.schedule.runs({ id: run.id })[action].post());
      if (data) onAnswer(latest, data);
      if (error) {
        const problems = problemsIn(error.value);
        setProblem({
          key,
          text: problems.length > 0 ? problems.join(" ") : "Couldn't change it. Try again.",
        });
      }
    } catch {
      setProblem({ key, text: "Couldn't change it. Try again." });
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const firstPrint = view.upcoming.findIndex((run) => run.state !== "skipped" && run.selectId !== null);
  return (
    <ul className="flex flex-col gap-8">
      {view.upcoming.map((run, index) => {
        const key = run.id;
        const skipped = run.state === "skipped";
        const time = slotTime(run.dueAt, view.schedule.timeZone);
        // Names the slot for a screen reader: its time, and its next up for two slots at one time.
        const slot = `the slot at ${time}${run.fileName === null ? "" : `, ${run.fileName}`}`;
        return (
          <li key={key} className="flex flex-col gap-4 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 border-t pt-3">
              <time className="font-mono text-lg tracking-tight" dateTime={new Date(run.dueAt).toISOString()}>
                {time}
              </time>
              <span className="text-xs text-muted-foreground">
                {view.schedule.timeZone.replaceAll("_", " ")}
              </span>
            </div>
            {run.selectId !== null && !skipped && (
              <div
                className={
                  index === firstPrint
                    ? "print flagged mx-auto w-[90%] max-w-[min(24rem,42svh)]"
                    : "print mx-auto w-48"
                }
              >
                {index === firstPrint ? (
                  <FramePreview
                    key={run.selectId}
                    selectId={run.selectId}
                    alt={run.fileName ?? "Next up"}
                    version={0}
                  />
                ) : (
                  <img
                    src={`/api/selects/${encodeURIComponent(run.selectId)}/thumbnail`}
                    alt={run.fileName ?? "Next up"}
                    loading="lazy"
                    className="aspect-[4/5] w-full object-cover"
                  />
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate font-medium">
                  {skipped
                    ? "Skipped"
                    : run.state === "posting"
                      ? "Posting…"
                      : (run.fileName ?? "Nothing to post")}
                </span>
                {view.paused && !skipped && run.state === "planned" && (
                  <span className="text-xs text-destructive">Resume before this slot to post.</span>
                )}
                {!skipped && run.picked !== null && (
                  <span className="text-xs text-muted-foreground">
                    {run.picked === "queue"
                      ? "From the queue"
                      : run.picked === "pool"
                        ? "From the pool"
                        : "Swapped in"}
                  </span>
                )}
                {run.dueAt !== run.slotAt && (
                  <span className="text-xs text-muted-foreground">
                    Spread from {slotTime(run.slotAt, view.schedule.timeZone).split(", ")[1]}
                  </span>
                )}
              </div>
              {run.state !== "posting" && (
                <div className="flex flex-wrap gap-2">
                  {skipped ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy.has(key)}
                      aria-label={`Don't skip the slot at ${time}`}
                      onClick={() => act(run, "unskip")}
                    >
                      <Undo2 aria-hidden className="size-4" />
                      Don't skip
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy.has(key) || run.selectId === null}
                        aria-label={`Swap next up for ${slot}`}
                        onClick={() => act(run, "swap")}
                      >
                        <Shuffle aria-hidden className="size-4" />
                        Swap
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy.has(key)}
                        aria-label={`Skip ${slot}`}
                        onClick={() => act(run, "skip")}
                      >
                        <SkipForward aria-hidden className="size-4" />
                        Skip
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>
            {problem?.key === key && (
              <p role="alert" className="text-destructive">
                {problem.text}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Selects slots pass over: those that can't be posted as they stand, until fixed, and those held
 * back after a failed post, until they are tried again.
 */
function Attention({ view, fresh, onAnswer }: { view: ScheduleView; fresh: Freshness; onAnswer: OnAnswer }) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [problem, setProblem] = useState<string | undefined>();

  const tryAgain = async (selectId: string) => {
    setBusy((current) => new Set(current).add(selectId));
    setProblem((current) => (current === selectId ? undefined : current));
    try {
      const {
        answer: { data },
        latest,
      } = await track(fresh, () => api.schedule.holds({ id: selectId }).delete());
      if (!data) setProblem(selectId);
      onAnswer(latest, data);
    } catch {
      setProblem(selectId);
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(selectId);
        return next;
      });
    }
  };

  const held = view.attention.some((item) => item.heldUntil !== null);
  return (
    <section aria-labelledby="attention" className="flex flex-col gap-3">
      <h2 id="attention" className="section-title text-destructive">
        Needs attention
      </h2>
      <p className="text-sm text-muted-foreground">
        Slots pass over these selects until you fix them in the{" "}
        <Link to="/library" className="underline underline-offset-4">
          Library
        </Link>
        {held && " or a hold ends"}. They keep their place.
        {held && " Post now still works for one that is only on hold."}
      </p>
      <ul className="flex flex-col gap-2 text-sm">
        {view.attention.map((item) => (
          <li key={item.selectId} className="flex flex-col gap-2 border-l-2 border-destructive pl-3">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-medium">{item.fileName}</span>
              <span className="text-muted-foreground">{item.problems.join(" ")}</span>
              {item.heldUntil !== null && (
                <span className="text-muted-foreground">
                  Slots try it again from {slotTime(item.heldUntil, view.schedule.timeZone)}.
                </span>
              )}
            </span>
            {item.heldUntil !== null && (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                disabled={busy.has(item.selectId)}
                aria-label={`Try ${item.fileName} again`}
                onClick={() => tryAgain(item.selectId)}
              >
                <RotateCcw aria-hidden className="size-4" />
                Try again
              </Button>
            )}
            {problem === item.selectId && <p className="text-destructive">Couldn't change it. Try again.</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function AddPhotos() {
  return (
    <Link
      to="/library"
      className="inline-flex min-h-11 items-center gap-1 rounded-full bg-secondary px-4 text-sm hover:bg-foreground/10"
    >
      <Plus aria-hidden className="size-4" />
      Add photos
    </Link>
  );
}

function Pool({ pool, onAdd }: { pool: Select[]; onAdd: (select: Select) => void }) {
  if (pool.length === 0) return null;
  return (
    <section className="mt-5 flex flex-col gap-4" aria-labelledby="pool">
      <div className="flex items-center justify-between">
        <h2 className="section-title" id="pool" tabIndex={-1}>
          Pool{" "}
          <span className="ml-1 font-mono text-sm tracking-normal text-muted-foreground">{pool.length}</span>
        </h2>
        <AddPhotos />
      </div>
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {pool.map((select) => (
          <li key={select.id}>
            <button
              type="button"
              className="group relative block aspect-[4/5] w-full bg-muted"
              aria-label={`Add ${select.fileName} to the queue`}
              title={select.fileName}
              onClick={() => onAdd(select)}
            >
              <img
                className="size-full object-cover"
                alt=""
                loading="lazy"
                src={`/api/selects/${select.id}/thumbnail`}
              />
              <span className="absolute right-1.5 bottom-1.5 grid size-7 place-items-center rounded-full bg-background/95 transition-transform motion-safe:group-hover:scale-110">
                <Plus aria-hidden className="size-4" />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Mount({ node }: { node: HTMLElement }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    host.current?.append(node);
    return () => node.remove();
  }, [node]);
  return <div ref={host} />;
}

type OfQueue = { view: QueueView; nextUp?: ReadonlySet<string> };
const sameQueue = (before: OfQueue, now: OfQueue) => before.view === now.view && before.nextUp === now.nextUp;
// A new handler alone draws nothing: the handlers read `view` and nothing else that changes.
const StillQueueList = memo(
  (props: ComponentProps<typeof QueueList> & OfQueue) => <QueueList {...props} />,
  sameQueue,
);
const StillPool = memo((props: ComponentProps<typeof Pool> & OfQueue) => <Pool {...props} />, sameQueue);
