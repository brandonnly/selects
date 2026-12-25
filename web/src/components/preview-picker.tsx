import type { Select } from "@selects/server";
import { type KeyboardEvent, memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { placeAfterKey, placesIn, placesToDraw, stretchInView, stretchToSnap } from "@/lib/strip";

const PHOTO_REM = 3.5;
const GAP_REM = 0.375;
const PITCH_REM = PHOTO_REM + GAP_REM;
const SNAP_BESIDE_CHOSEN = 4;

type Props = {
  selects: Select[];
  chosen: string | undefined;
  onChoose: (id: string) => void;
};

/** Pass props that stay the same, or every slider step and keystroke draws it again. */
export const PreviewPicker = memo(function PreviewPicker({ selects, chosen, onChoose }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ from: 0, to: 24, focused: "" });
  const count = selects.length;

  const look = useCallback(() => {
    const element = strip.current;
    if (element === null) return;
    const active = document.activeElement;
    const focused = active instanceof HTMLInputElement && element.contains(active) ? active.value : "";
    const { from, to } = stretchInView({
      scrolled: element.scrollLeft,
      width: element.clientWidth,
      pitch: element.scrollWidth / count,
    });
    flushSync(() =>
      setView((was) =>
        was.from === from && was.to === to && was.focused === focused ? was : { from, to, focused },
      ),
    );
  }, [count]);

  useLayoutEffect(() => {
    if (strip.current === null) return;
    const resized = new ResizeObserver(look);
    resized.observe(strip.current);
    return () => resized.disconnect();
  }, [look]);

  const moveFrom = (place: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const next = selects[placeAfterKey(event.key, place, count) ?? -1];
    if (next === undefined) return;
    event.preventDefault();
    flushSync(() => onChoose(next.id));
    strip.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  };

  const placeOf = (id: string | undefined) => selects.findIndex((select) => select.id === id);
  const chosenPlace = placeOf(chosen);
  const snap = stretchToSnap(view);

  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Preview with</legend>
      <div ref={strip} onScroll={look} className="-mx-1 flex snap-x overflow-x-auto py-1.5 pl-1.5">
        <div
          className="relative h-16 shrink-0 bg-[linear-gradient(to_right,var(--muted)_3.5rem,transparent_3.5rem)] bg-size-[3.875rem_100%]"
          style={{ width: `${count * PITCH_REM}rem` }}
        >
          <SnapPoints from={snap.from} to={snap.to} count={count} />
          <SnapPoints
            from={chosenPlace - SNAP_BESIDE_CHOSEN}
            to={chosenPlace + SNAP_BESIDE_CHOSEN + 1}
            count={count}
          />
          {placesToDraw(view, [chosenPlace, placeOf(view.focused)], count).map((place) => {
            const select = selects[place] as Select;
            return (
              <label
                key={select.id}
                style={{ left: `${place * PITCH_REM}rem` }}
                className="absolute top-0 h-16 w-14 cursor-pointer overflow-hidden bg-muted has-[:checked]:outline-2 has-[:checked]:outline-offset-2 has-[:checked]:outline-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
              >
                <input
                  type="radio"
                  name="preview-select"
                  value={select.id}
                  aria-posinset={place + 1}
                  aria-setsize={count}
                  className="sr-only"
                  checked={select.id === chosen}
                  onChange={() => onChoose(select.id)}
                  onKeyDown={(event) => moveFrom(place, event)}
                />
                <img
                  src={`/api/selects/${select.id}/thumbnail`}
                  alt={select.fileName}
                  loading="lazy"
                  className="size-full object-cover"
                />
              </label>
            );
          })}
        </div>
      </div>
    </fieldset>
  );
});

const SnapPoints = memo(function SnapPoints({
  from,
  to,
  count,
}: {
  from: number;
  to: number;
  count: number;
}) {
  return placesIn({ from, to }, count).map((place) => (
    <span
      key={place}
      style={{ left: `${place * PITCH_REM}rem` }}
      className="absolute top-0 size-px snap-start scroll-ml-1.5"
    />
  ));
});
