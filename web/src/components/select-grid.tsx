import type { Select } from "@selects/server";
import { type ReactNode, useCallback, useState } from "react";
import { flushSync } from "react-dom";
import { columnsIn, drawnItems, type GridView, rowsNear, tallest } from "@/lib/grid";
import { cn } from "@/lib/utils";

const MARGIN_PX = 1250;

export function SelectGrid({
  selects,
  className,
  children,
}: {
  selects: Select[];
  className: string;
  children: (select: Select) => ReactNode;
}) {
  const [view, setView] = useState<GridView>();
  const [focusedId, setFocusedId] = useState<string>();

  const follow = useCallback((tile: HTMLLIElement) => {
    const look = () => {
      const next = viewOf(tile);
      if (next) setView((shown) => (shown && isSame(shown, next) ? shown : next));
    };
    const lookNow = () => {
      flushSync(look);
      flushSync(look);
    };
    look();
    queueMicrotask(lookNow);
    const sizes = new ResizeObserver(lookNow);
    sizes.observe(tile);
    sizes.observe(document.body);
    window.addEventListener("scroll", lookNow, { passive: true });
    window.addEventListener("resize", lookNow);
    return () => {
      sizes.disconnect();
      window.removeEventListener("scroll", lookNow);
      window.removeEventListener("resize", lookNow);
    };
  }, []);

  const focused = focusedId === undefined ? -1 : selects.findIndex((select) => select.id === focusedId);
  const drawn = drawnItems(selects.length, view, focused);
  const hasGaps = drawn.length < selects.length;
  return (
    <ul
      // biome-ignore lint/a11y/noRedundantRoles: Safari drops the list role when a list has no bullets.
      role="list"
      className={cn("grid auto-cols-[0px] items-start", className)}
      style={view && hasGaps ? { gridAutoRows: view.tileHeight } : undefined}
    >
      {drawn.map((index) => {
        const select = selects[index] as Select;
        return (
          <li
            key={select.id}
            ref={index === 0 ? follow : undefined}
            aria-setsize={selects.length}
            aria-posinset={index + 1}
            style={
              view && {
                gridRowStart: Math.floor(index / view.columns) + 1,
                gridColumnStart: (index % view.columns) + 1,
              }
            }
            onFocus={() => setFocusedId(select.id)}
          >
            {children(select)}
          </li>
        );
      })}
    </ul>
  );
}

function viewOf(tile: HTMLLIElement): GridView | undefined {
  const list = tile.parentElement;
  if (list === null) return undefined;
  const tileHeight = tallest(Array.from(list.children, (item) => item.getBoundingClientRect()));
  if (tileHeight === 0) return undefined;
  const { gridTemplateColumns, rowGap } = getComputedStyle(list);
  return {
    columns: columnsIn(gridTemplateColumns),
    tileHeight,
    ...rowsNear({
      top: list.getBoundingClientRect().top,
      viewport: window.innerHeight,
      rowHeight: tileHeight + (Number.parseFloat(rowGap) || 0),
      margin: MARGIN_PX,
    }),
  };
}

function isSame(a: GridView, b: GridView) {
  return (
    a.columns === b.columns &&
    a.tileHeight === b.tileHeight &&
    a.firstRow === b.firstRow &&
    a.endRow === b.endRow
  );
}
