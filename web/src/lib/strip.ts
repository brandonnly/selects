export type Stretch = { from: number; to: number };

const STEP = 6;
const BESIDE_KEPT = 4;

export function stretchInView(strip: { scrolled: number; width: number; pitch: number }): Stretch {
  const { scrolled, width, pitch } = strip;
  return {
    from: Math.max(0, Math.floor((scrolled - width) / pitch / STEP) * STEP),
    to: Math.ceil((scrolled + 2 * width) / pitch / STEP) * STEP,
  };
}

export function placesToDraw({ from, to }: Stretch, kept: number[], count: number): number[] {
  const places = new Set<number>();
  const draw = (first: number, end: number) => {
    for (let place = Math.max(0, first); place < Math.min(end, count); place++) places.add(place);
  };
  draw(from, to);
  // The strip snaps only to drawn photos, so a kept one needs some beside it to settle where it should.
  for (const place of kept) if (place >= 0) draw(place - BESIDE_KEPT, place + BESIDE_KEPT + 1);
  return [...places].sort((a, b) => a - b);
}

export function placeAfterKey(key: string, place: number, count: number): number | undefined {
  if (key === "ArrowRight" || key === "ArrowDown") return (place + 1) % count;
  if (key === "ArrowLeft" || key === "ArrowUp") return (place - 1 + count) % count;
  return undefined;
}
