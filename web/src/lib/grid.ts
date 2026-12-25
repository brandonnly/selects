export type GridView = { columns: number; tileHeight: number; firstRow: number; endRow: number };
export type Box = { top: number; height: number };

export const DRAW_ALL_UP_TO = 500;
const MARGIN_PX = 1250;

// Browsers keep positions as 32-bit floats, so the height of a box further away than this comes out rounded.
const EXACT_PX = 250_000;

function tallest(boxes: Box[]) {
  const near = boxes.filter(({ top }) => Math.abs(top) < EXACT_PX);
  return Math.max(0, ...(near.length > 0 ? near : boxes).map(({ height }) => height));
}

export function viewFrom({
  gridTemplateColumns,
  rowGap,
  boxes,
  known,
  top,
  viewport,
}: {
  gridTemplateColumns: string;
  rowGap: string;
  boxes: () => Box[];
  known?: GridView;
  top: number;
  viewport: number;
}): GridView | "all" {
  // A tile placed past the last column makes an empty one, 0px wide.
  const columns = gridTemplateColumns.split(" ").filter((width) => Number.parseFloat(width) > 0).length;
  const tileHeight = known?.columns === columns ? known.tileHeight : tallest(boxes());
  if (columns === 0 || !(tileHeight > 0)) return "all";
  const rowHeight = tileHeight + (Number.parseFloat(rowGap) || 0);
  const view = {
    columns,
    tileHeight,
    firstRow: Math.max(0, Math.floor((-top - MARGIN_PX) / rowHeight)),
    endRow: Math.max(0, Math.ceil((viewport - top + MARGIN_PX) / rowHeight)),
  };
  return Object.values(view).every(Number.isFinite) ? view : "all";
}

export function drawnItems(count: number, view: GridView | "all" | undefined, focused: number): number[] {
  if (view === "all" || count <= DRAW_ALL_UP_TO) return Array.from({ length: count }, (_, index) => index);
  if (view === undefined) return [0];
  const drawn = new Set([0, count - 1]);
  if (focused !== -1) for (const near of [focused - 1, focused, focused + 1]) drawn.add(near);
  const end = Math.min(count, view.endRow * view.columns);
  for (let index = view.firstRow * view.columns; index < end; index++) drawn.add(index);
  return [...drawn].filter((index) => index >= 0 && index < count).sort((a, b) => a - b);
}
