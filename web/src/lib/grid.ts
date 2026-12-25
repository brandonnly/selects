export type GridView = { columns: number; tileHeight: number; firstRow: number; endRow: number };

// Browsers keep positions as 32-bit floats, so the height of a box further away than this comes out rounded.
const EXACT_PX = 250_000;

export function tallest(boxes: { top: number; height: number }[]) {
  const near = boxes.filter(({ top }) => Math.abs(top) < EXACT_PX);
  return Math.max(0, ...(near.length > 0 ? near : boxes).map(({ height }) => height));
}

export function columnsIn(gridTemplateColumns: string) {
  return gridTemplateColumns.split(" ").filter((width) => width !== "0px").length;
}

export function rowsNear({
  top,
  viewport,
  rowHeight,
  margin,
}: {
  top: number;
  viewport: number;
  rowHeight: number;
  margin: number;
}) {
  return {
    firstRow: Math.max(0, Math.floor((-top - margin) / rowHeight)),
    endRow: Math.max(0, Math.ceil((viewport - top + margin) / rowHeight)),
  };
}

export function drawnItems(count: number, view: GridView | undefined, focused: number): number[] {
  if (view === undefined) return count > 0 ? [0] : [];
  const drawn = new Set([0, count - 1]);
  if (focused !== -1) for (const near of [focused - 1, focused, focused + 1]) drawn.add(near);
  const end = Math.min(count, view.endRow * view.columns);
  for (let index = view.firstRow * view.columns; index < end; index++) drawn.add(index);
  return [...drawn].filter((index) => index >= 0 && index < count).sort((a, b) => a - b);
}
