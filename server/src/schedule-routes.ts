import { Elysia, t } from "elysia";
import type { Captures } from "./capture";
import type { Library, Select } from "./library";
import { PICK_RULE_LIMITS, type PickRules } from "./pick";
import { runKey, SCHEDULE_LIMITS, type Scheduler, SLOT_ID } from "./scheduler";
import type { Settings } from "./settings";
import type { Weekday } from "./slots";

const notFound = { error: "Not found" } as const;
const NOTHING_ELSE = "Nothing else to choose: the queue and the pool hold no other select.";

const slotSchema = t.Object(
  {
    id: t.String({ pattern: SLOT_ID.source }),
    days: t.Array(t.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 }),
    time: t.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
    spreadMinutes: t.Integer({ minimum: 0, maximum: SCHEDULE_LIMITS.spreadMinutes }),
  },
  { additionalProperties: false },
);

const scheduleSchema = t.Object(
  {
    slots: t.Array(slotSchema, { maxItems: SCHEDULE_LIMITS.slots }),
    timeZone: t.String({ minLength: 1, maxLength: 64 }),
    graceMinutes: t.Integer({ minimum: 0, maximum: SCHEDULE_LIMITS.graceMinutes }),
  },
  { additionalProperties: false },
);

const posts = t.Integer({ minimum: 1, maximum: PICK_RULE_LIMITS.posts });
const pickRulesSchema = t.Object(
  {
    captureDay: t.Object({ on: t.Boolean(), posts }, { additionalProperties: false }),
    place: t.Object(
      { on: t.Boolean(), km: t.Integer({ minimum: 1, maximum: PICK_RULE_LIMITS.km }), posts },
      { additionalProperties: false },
    ),
    order: t.Union([t.Literal("random"), t.Literal("oldest"), t.Literal("newest")]),
  },
  { additionalProperties: false },
);

export type ScheduleRoutesOptions = {
  scheduler: Scheduler;
  library: Library;
  captures: Captures;
  settings: Settings;
};

/** The schedule editor, the pick rules, the pause switch, next up and the queue. */
export function scheduleRoutes({ scheduler, library, captures, settings }: ScheduleRoutesOptions) {
  // Next up is planned again first: whatever changed since (a post by hand, an edit), it shows what will happen.
  const view = () => {
    scheduler.refresh();
    return shown();
  };
  const shown = () => ({
    schedule: scheduler.schedule(),
    paused: scheduler.paused(),
    rules: scheduler.rules(),
    dryRun: settings.publishing().dryRun,
    /** Slots to come within a day, with next up. */
    upcoming: scheduler.upcoming(),
    /** Slots that came round, latest first. */
    history: scheduler.history(),
    nextSlotAt: scheduler.nextSlotAt(),
    /** What would stop a real post now: no account, no bucket. */
    problems: scheduler.problems(),
    /** Selects slots pass over until they are fixed, with why. */
    attention: scheduler.attention(),
    poolSize: library.poolSize(),
  });

  // The owner's view, as the Library shows it.
  const poolView = () => captures.withEditsAll(library.poolSelects());
  const versionOf = (pool: Select[]) => Bun.hash(JSON.stringify(pool)).toString(36);
  const queueView = () => {
    // Every queued select shown is in the pool, so reading the pool once gives both lists.
    const pool = poolView();
    const byId = new Map(pool.map((select) => [select.id, select]));
    const queued = scheduler.queue(byId);
    const inQueue = new Set(queued);
    return {
      queue: queued.flatMap((id) => byId.get(id) ?? []),
      pool: pool.filter((select) => !inQueue.has(select.id)),
      version: versionOf(pool),
    };
  };

  return (
    new Elysia()
      .get("/api/schedule", view)
      .put(
        "/api/schedule",
        ({ body, status }) => {
          const result = scheduler.setSchedule({
            ...body,
            slots: body.slots.map((slot) => ({ ...slot, days: slot.days as Weekday[] })),
          });
          if (!result.ok) return status(422, { problems: result.problems });
          return view();
        },
        { body: scheduleSchema },
      )
      .put(
        "/api/schedule/paused",
        ({ body }) => {
          scheduler.setPaused(body.paused);
          return view();
        },
        { body: t.Object({ paused: t.Boolean() }, { additionalProperties: false }) },
      )
      .put("/api/pick-rules", ({ body }) => scheduler.setRules(body as PickRules), { body: pickRulesSchema })
      .post("/api/schedule/runs/:id/swap", ({ params, status }) => {
        const key = runKey(params.id);
        const result = key === undefined ? "not-found" : scheduler.swap(key.slotId, key.date);
        if (result === "not-found") return status(404, notFound);
        if (result === "none") return status(409, { problems: [NOTHING_ELSE] });
        return view();
      })
      .post("/api/schedule/runs/:id/skip", ({ params, status }) => {
        const key = runKey(params.id);
        const result = key === undefined ? "not-found" : scheduler.skip(key.slotId, key.date);
        return result === "not-found" ? status(404, notFound) : view();
      })
      .post("/api/schedule/runs/:id/unskip", ({ params, status }) => {
        const key = runKey(params.id);
        const result = key === undefined ? "not-found" : scheduler.unskip(key.slotId, key.date);
        return result === "not-found" ? status(404, notFound) : view();
      })
      // Try again: a select held back after a failed post can be picked at once.
      .delete("/api/schedule/holds/:id", ({ params, status }) =>
        scheduler.clearHold(params.id) ? view() : status(404, notFound),
      )
      .get("/api/queue", queueView)
      .put(
        "/api/queue",
        ({ body, query }) => {
          const selectIds = scheduler.setQueue(body.selectIds);
          // A page loaded before an update does not ask for IDs, and breaks on anything but the whole view.
          return query.answer === "ids" ? { selectIds, version: versionOf(poolView()) } : queueView();
        },
        {
          query: t.Object({ answer: t.Optional(t.Literal("ids")) }),
          body: t.Object(
            { selectIds: t.Array(t.String({ maxLength: 64 }), { maxItems: 10_000 }) },
            { additionalProperties: false },
          ),
        },
      )
  );
}
