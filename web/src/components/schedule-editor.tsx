import type { Schedule } from "@selects/server";
import { Plus, X } from "lucide-react";
import { useMemo, useReducer, useState } from "react";
import { api } from "@/api";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { type SaveState, useAutosave } from "@/lib/autosave";
import { type Freshness, track } from "@/lib/freshness";
import {
  deviceTimeZone,
  LIMITS,
  minutes,
  parseSchedule,
  type ScheduleDraft,
  type SlotDraft,
  timeZones,
  toDraft,
  WEEKDAYS,
  zoneRows,
} from "@/lib/schedule";
import { cn } from "@/lib/utils";

const SETTLE_MS = 600;

/** A random ID for a new slot. `crypto.randomUUID` needs HTTPS, which a home server may not have. */
function newSlotId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type ScheduleAnswer = NonNullable<Awaited<ReturnType<typeof api.schedule.put>>["data"]>;

/**
 * The schedule: slots with days of the week, a time and an optional spread, the install's
 * timezone and the grace period. Saved as it changes. A field that is not whole (a slot left
 * without a day or a time, a number out of bounds) keeps what was saved for it while the rest
 * saves, so leaving the screen loses no whole edit; a slot is never saved as removed, and a new
 * one is saved once it is whole. `onSaved` takes what the server answered, and whether it is the
 * latest change's answer. A newer schedule from the server is taken up while nothing is unsaved.
 */
export function ScheduleEditor({
  schedule,
  fresh,
  onSaved,
}: {
  schedule: Schedule;
  fresh: Freshness;
  onSaved: (latest: boolean, answer: ScheduleAnswer) => void;
}) {
  const [draft, setDraft] = useState<ScheduleDraft>(() => toDraft(schedule));
  const parsed = useMemo(() => parseSchedule(draft, schedule), [draft, schedule]);
  const zones = useMemo(timeZones, []);
  const device = useMemo(deviceTimeZone, []);
  const [picking, setPicking] = useState(false);
  // Typing on the closed picker picks a timezone too, so it is in use while it has the focus. That
  // is read from the page at each render: a sheet closed around the focus sends no blur.
  const [, focusMoved] = useReducer((moves: number) => moves + 1, 0);
  const pickerInUse = picking || document.activeElement?.id === "timezone";

  const save = useAutosave({
    value: parsed.schedule,
    loaded: schedule,
    save: async (next) => {
      const { answer, latest } = await track(fresh, () => api.schedule.put(next));
      if (answer.data) onSaved(latest, answer.data);
      return answer;
    },
    url: "/api/schedule",
    ms: SETTLE_MS,
    // Not while a field is incomplete: taking it up would drop what is being typed, or a new slot.
    onNewer: parsed.complete ? (newer) => setDraft(toDraft(newer)) : undefined,
  });

  const changeSlot = (id: string, change: Partial<SlotDraft>) =>
    setDraft((current) => ({
      ...current,
      slots: current.slots.map((slot) => (slot.id === id ? { ...slot, ...change } : slot)),
    }));

  return (
    <form className="flex flex-col gap-4" aria-label="Schedule" onSubmit={(event) => event.preventDefault()}>
      {draft.slots.length === 0 && (
        <p className="bg-muted p-4 text-sm text-muted-foreground">
          Add a slot to start posting on a schedule.
        </p>
      )}
      <ul className="flex flex-col gap-3">
        {draft.slots.map((slot, index) => {
          const errors = parsed.errors.slots[slot.id] ?? {};
          const spread = /^\d+$/.test(slot.spreadText.trim()) ? Number(slot.spreadText.trim()) : 0;
          return (
            <li key={slot.id} className="flex flex-col gap-3 border-b pb-5 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">Slot {index + 1}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove slot ${index + 1}`}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      slots: current.slots.filter((s) => s.id !== slot.id),
                    }))
                  }
                  className="size-11 px-0"
                >
                  <X aria-hidden className="size-4" />
                </Button>
              </div>
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 text-muted-foreground">Days</legend>
                <div className="grid grid-cols-7 gap-0.5">
                  {WEEKDAYS.map(({ day, short, long }) => {
                    const on = slot.days.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        aria-pressed={on}
                        aria-label={`Slot ${index + 1}, ${long}`}
                        onClick={() =>
                          changeSlot(slot.id, {
                            days: on ? slot.days.filter((d) => d !== day) : [...slot.days, day],
                          })
                        }
                        className={cn(
                          "h-11 rounded-full border text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          on
                            ? "border-primary bg-primary text-primary-foreground"
                            : "bg-background text-muted-foreground",
                        )}
                      >
                        {short}
                      </button>
                    );
                  })}
                </div>
                {errors.days !== undefined && (
                  <p id={`days-${slot.id}`} className="text-destructive">
                    {errors.days}
                  </p>
                )}
              </fieldset>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">Time</span>
                  <input
                    type="time"
                    required
                    value={slot.time}
                    aria-invalid={errors.time !== undefined}
                    aria-describedby={errors.time === undefined ? undefined : `time-${slot.id}`}
                    onChange={(event) => changeSlot(slot.id, { time: event.currentTarget.value })}
                    className="h-10 rounded-md border bg-background px-3 text-base aria-invalid:border-destructive md:text-sm"
                  />
                  {errors.time !== undefined && (
                    <span id={`time-${slot.id}`} className="text-destructive">
                      {errors.time}
                    </span>
                  )}
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">Random spread</span>
                  <span className="flex items-center gap-2">
                    <input
                      inputMode="numeric"
                      pattern="[0-9]*"
                      placeholder="0"
                      value={slot.spreadText}
                      onChange={(event) => changeSlot(slot.id, { spreadText: event.currentTarget.value })}
                      className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-base aria-invalid:border-destructive md:text-sm"
                      aria-invalid={errors.spread !== undefined}
                      aria-describedby={`spread-${slot.id}`}
                    />
                    <span className="text-muted-foreground">min</span>
                  </span>
                </label>
              </div>
              <p
                id={`spread-${slot.id}`}
                className={
                  errors.spread === undefined ? "text-xs text-muted-foreground" : "text-xs text-destructive"
                }
              >
                {errors.spread !== undefined
                  ? `Random spread: ${errors.spread}`
                  : spread > 0
                    ? `Posts at a random time up to ${minutes(spread)} after ${slot.time || "its time"}.`
                    : `Posts at its time. With a spread (at most ${LIMITS.spreadMinutes} minutes), it posts up to that many minutes later, at random.`}
              </p>
            </li>
          );
        })}
      </ul>
      <Button
        variant="outline"
        className="self-start"
        onClick={() =>
          setDraft((current) => ({
            ...current,
            slots: [
              ...current.slots,
              // No days yet: incomplete, so nothing is saved until its days are picked.
              { id: newSlotId(), days: [], time: "18:00", spreadText: "" },
            ],
          }))
        }
      >
        <Plus aria-hidden className="size-4" />
        Add slot
      </Button>

      <div className="grid gap-4">
        <div className="flex min-w-0 flex-col gap-1 text-sm">
          <label htmlFor="timezone" className="font-medium">
            Timezone
          </label>
          <Select
            open={picking}
            onOpenChange={setPicking}
            value={draft.timeZone}
            onValueChange={(timeZone) => setDraft((current) => ({ ...current, timeZone }))}
          >
            <SelectTrigger id="timezone" onFocus={focusMoved} onBlur={focusMoved}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/* A closed Select still renders its rows, and this editor stays mounted while its sheet is
                  closed: over 400 rows on every render. The chosen one always stays, since the
                  trigger's label is copied from it. */}
              {zoneRows(zones, draft.timeZone, pickerInUse).map((zone) => (
                <SelectItem key={zone} value={zone}>
                  {zone.replaceAll("_", " ")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {device !== draft.timeZone && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start px-0 underline underline-offset-4 hover:bg-transparent"
              onClick={() => setDraft((current) => ({ ...current, timeZone: device }))}
            >
              Use this device's: {device.replaceAll("_", " ")}
            </Button>
          )}
        </div>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Grace period</span>
          <span className="flex items-center gap-2">
            <input
              inputMode="numeric"
              pattern="[0-9]*"
              value={draft.graceText}
              aria-invalid={parsed.errors.grace !== undefined}
              aria-describedby="grace-help"
              onChange={(event) => {
                const graceText = event.currentTarget.value;
                setDraft((current) => ({ ...current, graceText }));
              }}
              className="h-10 w-full min-w-0 rounded-md border bg-background px-3 text-base aria-invalid:border-destructive md:text-sm"
            />
            <span className="text-muted-foreground">min</span>
          </span>
          {parsed.errors.grace !== undefined && (
            <span className="text-destructive">Grace period: {parsed.errors.grace}</span>
          )}
          <span id="grace-help" className="text-xs text-muted-foreground">
            A slot found over a minute late (Selects was down, or checked late) posts only within this period,
            and only the latest one. Use 0 to never post late. Maximum {LIMITS.graceMinutes} minutes.
          </span>
        </label>
      </div>
      {!parsed.complete && (
        <p role="status" className="text-sm text-destructive">
          The fields marked above aren't saved until they're fixed: until then each keeps what was saved, and
          a new slot is saved once it has its days. Everything else saves as usual. To drop a slot, use its
          remove button.
        </p>
      )}
      <SaveStatus save={save} />
    </form>
  );
}

export function SaveStatus({ save }: { save: SaveState }) {
  return (
    <div role="status" className="min-h-5 text-sm text-muted-foreground">
      {save.state === "saving" && "Saving…"}
      {save.state === "saved" && "Saved."}
      {save.state === "failed" && (
        <span className="text-destructive">
          {save.problems.length > 0
            ? `Not saved. ${save.problems.join(" ")}`
            : "Couldn't save. Change something to try again."}
        </span>
      )}
    </div>
  );
}
