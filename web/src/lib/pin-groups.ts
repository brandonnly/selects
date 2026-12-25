export const PIN_SIZE = 44;

const WORLD_SIZE = 256;

const MAX_LATITUDE = 85.0511287798;

export type Place = { id: string; latitude: number; longitude: number };

export type PinGroup<T extends Place> = { lead: T; places: T[] };

export type View = { left: number; right: number; top: number; bottom: number };

type Point = { x: number; y: number };

function worldPoint({ latitude, longitude }: Place): Point {
  const sine = Math.sin((Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, latitude)) * Math.PI) / 180);
  return { x: longitude / 360 + 0.5, y: 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI) };
}

const wrap = (x: number) => x - Math.floor(x);

function within(a: Point, b: Point, reach: number) {
  const across = wrap(a.x - b.x);
  return Math.min(across, 1 - across) < reach && Math.abs(a.y - b.y) < reach;
}

/** Groups depend on the places and the zoom, never on the view, so a pan cannot change them. */
export function groupPlaces<T extends Place>(places: readonly T[]) {
  const points = places.map(worldPoint);
  const leads: number[][] = [];
  const groups = new Map<number, PinGroup<T>[]>();

  const leadsAt = (zoom: number): number[] => {
    for (let next = leads.length; next <= zoom; next++) leads.push(split(next, leads[next - 1]));
    return leads[zoom] as number[];
  };

  const split = (zoom: number, before: number[] | undefined): number[] => {
    const reach = PIN_SIZE / (WORLD_SIZE * 2 ** zoom);
    const cells = Math.ceil(1 / reach);
    const column = (x: number) => Math.min(cells - 1, Math.floor(wrap(x) * cells));
    const row = (y: number) => Math.min(cells - 1, Math.floor(y * cells));
    const taken = new Map<number, number>();
    const lead = (index: number) => {
      const { x, y } = points[index] as Point;
      taken.set(row(y) * cells + column(x), index);
      return index;
    };
    const nearest = (point: Point) => {
      let found: number | undefined;
      let least = Number.POSITIVE_INFINITY;
      const x = wrap(point.x);
      for (let down = row(point.y - reach); down <= row(point.y + reach); down++) {
        for (let along = Math.floor((x - reach) * cells); along <= (x + reach) * cells; along++) {
          const cell = down * cells + ((along + cells) % cells);
          const index = taken.get(cell);
          if (index === undefined) continue;
          const other = points[index] as Point;
          if (!within(point, other, reach)) continue;
          const across = wrap(point.x - other.x);
          const distance = Math.hypot(Math.min(across, 1 - across), point.y - other.y);
          if (distance < least) {
            least = distance;
            found = index;
          }
        }
      }
      return found;
    };

    const result = new Array<number>(points.length);
    before?.forEach((leader, index) => {
      if (leader === index) result[index] = lead(index);
    });
    for (let index = points.length - 1; index >= 0; index--) {
      const leader = before?.[index];
      if (leader === index) continue;
      const point = points[index] as Point;
      result[index] =
        leader !== undefined && within(point, points[leader] as Point, reach)
          ? leader
          : (nearest(point) ?? lead(index));
    }
    return result;
  };

  return {
    at(zoom: number): PinGroup<T>[] {
      const known = groups.get(zoom);
      if (known !== undefined) return known;
      const led = new Map<number, PinGroup<T>>();
      const leaders = leadsAt(zoom);
      leaders.forEach((leader, index) => {
        if (leader === index) led.set(index, { lead: places[index] as T, places: [] });
      });
      leaders.forEach((leader, index) => {
        led.get(leader)?.places.push(places[index] as T);
      });
      const made = [...led.values()];
      groups.set(zoom, made);
      return made;
    },
    splitsBy(zoom: number, group: PinGroup<T>): boolean {
      const still = this.at(zoom).find(({ lead }) => lead === group.lead);
      const together = new Set(still?.places);
      return group.places.some((place) => !together.has(place));
    },
  };
}

export function longitudeInView(place: Place, view: View): number | undefined {
  const { x, y } = worldPoint(place);
  const copy = Math.round((view.left + view.right) / 2 - x);
  const shown = x + copy >= view.left && x + copy <= view.right && y >= view.top && y <= view.bottom;
  return shown ? place.longitude + copy * 360 : undefined;
}

export function cornersOf({ places }: PinGroup<Place>, near: number): [number, number][] {
  const latitudes = places.map((place) => place.latitude);
  const longitudes = places.map(({ longitude }) => longitude + Math.round((near - longitude) / 360) * 360);
  const least = (values: number[]) => values.reduce((a, b) => Math.min(a, b));
  const most = (values: number[]) => values.reduce((a, b) => Math.max(a, b));
  return [
    [least(latitudes), least(longitudes)],
    [most(latitudes), most(longitudes)],
  ];
}

export function stillThere<T extends Place>(before: readonly T[], now: readonly T[]): T[] {
  const places = new Map(before.map((place) => [place.id, place]));
  return now.filter(({ id, latitude, longitude }) => {
    const place = places.get(id);
    return place?.latitude === latitude && place.longitude === longitude;
  });
}
