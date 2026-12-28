import type { Select } from "@selects/server";
import { memo, type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  placesBeside,
  placesIn,
  placesToDraw,
  type Stretch,
  stretchInView,
  stretchToSnap,
} from "@/lib/strip";
import { cn } from "@/lib/utils";

/** Up to about here a slowed phone draws a choice within 50 ms with every photo drawn. */
export const DRAW_ALL_UP_TO = 750;

const PHOTO_REM = 3.5;
const GAP_REM = 0.375;
const PITCH_REM = PHOTO_REM + GAP_REM;
const SNAP_BESIDE_CHOSEN = 4;

const startOf = (place: number) => `${GAP_REM + place * PITCH_REM}rem`;

type Props = {
  selects: Select[];
  chosen: string | undefined;
  onChoose: (id: string) => void;
};

type View = Stretch & { focused: string };

/** Pass props that stay the same, or every slider step and keystroke draws it again. */
export const PreviewPicker = memo(function PreviewPicker({ selects, chosen, onChoose }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View | undefined>({ from: 0, to: 24, focused: "" });
  const count = selects.length;
  const large = count > DRAW_ALL_UP_TO;

  const look = useCallback(() => {
    if (strip.current === null) return;
    const next = viewOf(strip.current, count);
    setView((was) =>
      was?.from === next?.from && was?.to === next?.to && was?.focused === next?.focused ? was : next,
    );
  }, [count]);

  useLayoutEffect(() => {
    if (!large || strip.current === null) return;
    look();
    const resized = new ResizeObserver(() => flushSync(look));
    resized.observe(strip.current);
    return () => resized.disconnect();
  }, [large, look]);

  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Preview with</legend>
      <Strip
        selects={selects}
        chosen={chosen}
        onChoose={onChoose}
        view={large ? view : undefined}
        strip={strip}
        onScroll={() => flushSync(look)}
      />
    </fieldset>
  );
});

function viewOf(strip: HTMLElement, count: number): View | undefined {
  const active = document.activeElement;
  const focused = active instanceof HTMLInputElement && strip.contains(active) ? active.value : "";
  const stretch = stretchInView({
    scrolled: strip.scrollLeft,
    width: strip.clientWidth,
    pitch: strip.scrollWidth / count,
  });
  return stretch && { ...stretch, focused };
}

export function Strip({
  selects,
  chosen,
  onChoose,
  view,
  strip,
  onScroll,
}: Props & {
  view: View | undefined;
  strip?: RefObject<HTMLDivElement | null>;
  onScroll?: () => void;
}) {
  const count = selects.length;
  const placeOf = (id: string | undefined) => selects.findIndex((select) => select.id === id);
  const chosenPlace = placeOf(chosen);
  const snap = view && stretchToSnap(view);
  const places = view
    ? placesToDraw(
        view,
        [chosenPlace, placeOf(view.focused)].flatMap((place) => placesBeside(place, count)),
        count,
      )
    : placesIn({ from: 0, to: count }, count);

  const photo = cn(
    view ? "absolute top-1.5" : "relative",
    "h-16 w-14 shrink-0 cursor-pointer",
    !view && "snap-start scroll-ml-1.5",
    "overflow-hidden bg-muted has-[:checked]:outline-2 has-[:checked]:outline-offset-2 has-[:checked]:outline-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring",
  );

  return (
    <div
      ref={strip}
      onScroll={view && onScroll}
      className={cn("-mx-1 flex snap-x gap-1.5 overflow-x-auto p-1.5", view && "relative")}
    >
      {snap && <SnapPoints from={snap.from} to={snap.to} count={count} />}
      {snap && (
        <SnapPoints
          from={chosenPlace - SNAP_BESIDE_CHOSEN}
          to={chosenPlace + SNAP_BESIDE_CHOSEN + 1}
          count={count}
        />
      )}
      {places.map((place) => {
        const select = selects[place] as Select;
        return (
          <label key={select.id} className={photo} style={view && { insetInlineStart: startOf(place) }}>
            <input
              type="radio"
              name="preview-select"
              className="sr-only"
              checked={select.id === chosen}
              onChange={() => onChoose(select.id)}
              {...(view && {
                value: select.id,
                "aria-posinset": place + 1,
                "aria-setsize": count,
              })}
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
      {view && (
        <div
          aria-hidden
          style={{ width: `${count * PITCH_REM - GAP_REM}rem` }}
          className="h-16 shrink-0 bg-[linear-gradient(to_right,var(--muted)_3.5rem,transparent_3.5rem)] bg-size-[3.875rem_100%]"
        />
      )}
    </div>
  );
}

const SnapPoints = memo(function SnapPoints({ from, to, count }: Stretch & { count: number }) {
  return placesIn({ from, to }, count).map((place) => (
    <span
      key={place}
      aria-hidden
      style={{ insetInlineStart: startOf(place) }}
      className="absolute top-0 size-px snap-start scroll-ml-1.5"
    />
  ));
});
