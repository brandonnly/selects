import { describe, expect, test } from "bun:test";
import {
  cornersOf,
  groupPlaces,
  longitudeInView,
  PIN_SIZE,
  type PinGroup,
  type Place,
  stillThere,
} from "./pin-groups";

const DEEPEST = 19;

let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const spread = (count: number, latitude: number, longitude: number, degrees: number): Place[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `s${count - index}`,
    latitude: latitude + (random() - 0.5) * degrees,
    longitude: longitude + (random() - 0.5) * degrees,
  }));
const ids = (groups: PinGroup<Place>[]) =>
  groups.map(({ lead, places }) => [lead.id, places.map(({ id }) => id)]);
const leads = (groups: PinGroup<Place>[]) => new Set(groups.map(({ lead }) => lead.id));

function pixels({ latitude, longitude }: Place, zoom: number) {
  const world = 256 * 2 ** zoom;
  const angle = (latitude * Math.PI) / 180;
  return {
    world,
    x: (longitude / 360 + 0.5) * world,
    y: (0.5 - Math.asinh(Math.tan(angle)) / (2 * Math.PI)) * world,
  };
}
function overlap(a: Place, b: Place, zoom: number) {
  const [p, q] = [pixels(a, zoom), pixels(b, zoom)];
  const across = Math.abs(p.x - q.x) % p.world;
  return Math.min(across, p.world - across) < PIN_SIZE - 1e-6 && Math.abs(p.y - q.y) < PIN_SIZE - 1e-6;
}

describe("groupPlaces", () => {
  const places = [...spread(150, 10, -40, 60), ...spread(150, 10.5, -40.2, 0.2)].map((place, index) => ({
    ...place,
    id: `p${index}`,
  }));

  test("puts every place under exactly one pin, near it, and no two pins overlap", () => {
    const grouped = groupPlaces(places);
    for (const zoom of [0, 1, 3, 6, 10, 14, DEEPEST]) {
      const groups = grouped.at(zoom);
      expect(
        groups
          .flatMap((group) => group.places)
          .map(({ id }) => id)
          .sort(),
      ).toEqual(places.map(({ id }) => id).sort());
      for (const [index, { lead, places: held }] of groups.entries()) {
        expect(held).toContain(lead);
        expect(held.every((place) => overlap(place, lead, zoom) || place === lead)).toBe(true);
        expect(groups.slice(index + 1).some((other) => overlap(lead, other.lead, zoom))).toBe(false);
      }
    }
  });

  test("leaves places alone when their pins do not overlap, in the order they came", () => {
    const apart = [
      { id: "a", latitude: 0, longitude: 0 },
      { id: "b", latitude: 0, longitude: (360 * PIN_SIZE) / 256 + 0.01 },
    ];
    expect(ids(groupPlaces(apart).at(0))).toEqual([
      ["a", ["a"]],
      ["b", ["b"]],
    ]);
  });

  test("keeps every pin that is there when zooming in", () => {
    const grouped = groupPlaces(places);
    for (let zoom = 0; zoom < DEEPEST; zoom++) {
      const deeper = leads(grouped.at(zoom + 1));
      expect([...leads(grouped.at(zoom))].filter((id) => !deeper.has(id))).toEqual([]);
    }
  });

  test("gives the same groups whichever zoom is asked for first", () => {
    const [down, up] = [groupPlaces(places), groupPlaces(places)];
    const zooms = [0, 4, 8, 12, DEEPEST];
    const first = zooms.map((zoom) => ids(down.at(zoom)));
    const second = zooms
      .toReversed()
      .map((zoom) => ids(up.at(zoom)))
      .toReversed();
    expect(second).toEqual(first);
  });

  test("an upload joins the group it lands on and changes no other", () => {
    const before = groupPlaces(places).at(5);
    const spot = before[0] as PinGroup<Place>;
    const after = groupPlaces([{ ...spot.lead, id: "new" }, ...places]).at(5);

    const [[lead, held], ...others] = ids(before) as [[string, string[]], ...[string, string[]][]];
    expect(others.some(([, places]) => places.length > 1)).toBe(true);
    expect(ids(after)).toEqual([[lead, ["new", ...held]], ...others]);
  });

  test("groups across the antimeridian", () => {
    const pair = [
      { id: "west", latitude: -17, longitude: 179.99 },
      { id: "east", latitude: -17, longitude: -179.99 },
    ];
    expect(groupPlaces(pair).at(8)).toHaveLength(1);
    expect(groupPlaces(pair).at(14)).toHaveLength(2);
  });

  test("knows which groups zooming can part", () => {
    const spot = { latitude: 10.5, longitude: -40.25 };
    const same = groupPlaces([
      { id: "a", ...spot },
      { id: "b", ...spot },
    ]);
    expect(same.splitsBy(DEEPEST, same.at(3)[0] as PinGroup<Place>)).toBe(false);

    const near = groupPlaces([
      { id: "a", ...spot },
      { id: "b", ...spot, longitude: -40.251 },
    ]);
    expect(near.splitsBy(DEEPEST, near.at(3)[0] as PinGroup<Place>)).toBe(true);
  });

  test("takes poles, the edges of the world and nothing at all", () => {
    expect(groupPlaces([]).at(4)).toEqual([]);
    const edges = [90, -90].flatMap((latitude) =>
      [180, -180].map((longitude) => ({ id: `${latitude} ${longitude}`, latitude, longitude })),
    );
    for (const zoom of [0, 7, DEEPEST]) expect(groupPlaces(edges).at(zoom)).toHaveLength(2);
  });

  test("keeps every place, and ends, when some coordinates make no sense", () => {
    const { NaN: none, POSITIVE_INFINITY: endless } = Number;
    const odd = [none, endless, -endless, 1e9, -1e9, 0].flatMap((one, row) =>
      [none, endless, -endless, 1e9, -1e9, 0].map((two, column) => ({
        id: `${row} ${column}`,
        latitude: one,
        longitude: two,
      })),
    );
    for (const zoom of [0, 7, DEEPEST])
      expect(
        groupPlaces(odd)
          .at(zoom)
          .flatMap(({ places }) => places)
          .map(({ id }) => id)
          .sort(),
      ).toEqual(odd.map(({ id }) => id).sort());
  });
});

describe("longitudeInView", () => {
  const place = (longitude: number) => ({ id: "a", latitude: 0, longitude });

  test("draws a place once, in the copy of the world nearest the middle", () => {
    const pastTheEdge = { left: 0.95, right: 1.05, top: 0.4, bottom: 0.6 };
    expect(longitudeInView(place(179), pastTheEdge)).toBe(179);
    expect(longitudeInView(place(-179), pastTheEdge)).toBe(181);
    const worlds = { left: -1, right: 2, top: 0, bottom: 1 };
    expect(longitudeInView(place(-179), worlds)).toBe(-179);
  });

  test("leaves out what is off screen", () => {
    expect(longitudeInView(place(0), { left: 0.6, right: 0.7, top: 0, bottom: 1 })).toBeUndefined();
    expect(longitudeInView(place(0), { left: 0.4, right: 0.6, top: 0.6, bottom: 1 })).toBeUndefined();
  });
});

test("cornersOf goes the short way over the antimeridian, near where the pin is drawn", () => {
  const [west, east] = [
    { id: "west", latitude: -17, longitude: 179 },
    { id: "east", latitude: -18, longitude: -179 },
  ];
  const group = { lead: west, places: [west, east] };
  expect(cornersOf(group, 179)).toEqual([
    [-18, 179],
    [-17, 181],
  ]);
  expect(cornersOf(group, -181)).toEqual([
    [-18, -181],
    [-17, -179],
  ]);
});

test("stillThere leaves out what was deleted, moved or added since, and takes the newest facts", () => {
  const place = (id: string, latitude: number, name = "") => ({ id, latitude, longitude: 5, name });
  const before = [place("a", 1), place("deleted", 1), place("moved", 1)];
  expect(stillThere(before, [place("added", 1), place("a", 1, "renamed"), place("moved", 2)])).toEqual([
    place("a", 1, "renamed"),
  ]);
  expect(stillThere([], [place("a", 1)])).toEqual([]);
});
