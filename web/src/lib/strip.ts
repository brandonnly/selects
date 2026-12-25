export type Stretch = { from: number; to: number };

const STEP = 6;
const SNAP_STEP = 100;

export function stretchInView(strip: { scrolled: number; width: number; pitch: number }): Stretch {
  const { scrolled, width, pitch } = strip;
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

export function placeAfterKey(key: string, place: number, count: number): number | undefined {
  if (key === "ArrowRight" || key === "ArrowDown") return (place + 1) % count;
  if (key === "ArrowLeft" || key === "ArrowUp") return (place - 1 + count) % count;
  return undefined;
}
