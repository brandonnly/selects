export type Stretch = { from: number; to: number };

const STEP = 6;
export const SNAP_STEP = 100;

export function stretchInView(strip: {
  scrolled: number;
  width: number;
  pitch: number;
}): Stretch | undefined {
  const { width, pitch } = strip;
  const scrolled = Math.abs(strip.scrolled);
  if (!(pitch > 0 && width >= pitch && Number.isFinite(scrolled + width))) return undefined;
  return {
    from: Math.max(0, Math.floor((scrolled - width) / pitch / STEP) * STEP),
    to: Math.ceil((scrolled + 2 * width) / pitch / STEP) * STEP,
  };
}

/** Well past the photos drawn: a fling heads for a snap point that exists when the finger lifts. */
export function stretchToSnap({ from, to }: Stretch): Stretch {
  return {
    from: Math.floor(from / SNAP_STEP) * SNAP_STEP - SNAP_STEP,
    to: Math.ceil(to / SNAP_STEP) * SNAP_STEP + SNAP_STEP,
  };
}

export function placesIn({ from, to }: Stretch, count: number): number[] {
  const places: number[] = [];
  for (let place = Math.max(0, from); place < Math.min(to, count); place++) places.push(place);
  return places;
}

export function placesToDraw(stretch: Stretch, kept: number[], count: number): number[] {
  const places = new Set(kept.filter((place) => place >= 0 && place < count));
  for (const place of placesIn(stretch, count)) places.add(place);
  return [...places].sort((a, b) => a - b);
}

type Key = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean };

export function placeAfterKey(event: Key, place: number, count: number): number | undefined {
  if (event.ctrlKey || event.metaKey || event.altKey) return undefined;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") return (place + 1) % count;
  if (event.key === "ArrowLeft" || event.key === "ArrowUp") return (place - 1 + count) % count;
  return undefined;
}
