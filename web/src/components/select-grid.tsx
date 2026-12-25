import type { Select } from "@selects/server";
import { type ReactNode, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { followGrid } from "@/lib/follow-grid";
import { DRAW_ALL_UP_TO, drawnItems, type GridView } from "@/lib/grid";
import { cn } from "@/lib/utils";

type GridProps = {
  selects: Select[];
  className: string;
  children: (select: Select) => ReactNode;
};

export function SelectGrid({ selects, className, children }: GridProps) {
  const list = useRef<HTMLUListElement>(null);
  const [view, setView] = useState<GridView | "all">();
  const [focusedId, setFocusedId] = useState<string>();

  const isLong = selects.length > DRAW_ALL_UP_TO;
  // Every tile is still drawn when a list grows long, so its first look keeps the scroll position and focus.
  if (!isLong && selects.length > 0 && view !== "all") setView("all");

  const focused = focusedId === undefined ? -1 : selects.findIndex((select) => select.id === focusedId);
  const drawn = drawnItems(selects.length, view, focused);
  const place = isLong && view !== "all" ? view : undefined;

  const follow = useEffectEvent((grid: HTMLUListElement) => {
    const at = Array.from(grid.children).findIndex((item) => item.contains(document.activeElement));
    setFocusedId(selects[drawn[at] ?? -1]?.id);
    return followGrid(grid, (next) => flushSync(() => setView(next)));
  });
  useLayoutEffect(() => {
    if (isLong && list.current) return follow(list.current);
  }, [isLong]);

  return (
    <ul
      ref={list}
      role={isLong ? "list" : undefined}
      className={cn("grid", isLong && "auto-cols-[0px] items-start", className)}
      style={place && { gridAutoRows: place.tileHeight }}
    >
      {drawn.map((index) => {
        const select = selects[index] as Select;
        return (
          <li
            key={select.id}
            aria-setsize={isLong ? selects.length : undefined}
            aria-posinset={isLong ? index + 1 : undefined}
            style={
              place && {
                gridRowStart: Math.floor(index / place.columns) + 1,
                gridColumnStart: (index % place.columns) + 1,
              }
            }
            onFocus={isLong ? () => setFocusedId(select.id) : undefined}
          >
            {children(select)}
          </li>
        );
      })}
    </ul>
  );
}
