import type { Select } from "@selects/server";
import L from "leaflet";
import { TILES } from "@/lib/map";
import {
  cornersOf,
  groupPlaces,
  longitudeInView,
  PIN_SIZE,
  type PinGroup,
  type View,
} from "@/lib/pin-groups";

export type Located = Select & { latitude: number; longitude: number };

export function isLocated(select: Select): select is Located {
  return Number.isFinite(select.latitude) && Number.isFinite(select.longitude);
}

export const UNGROUPED_LIMIT = 500;

type Pin = {
  marker: L.Marker;
  element: HTMLElement;
  count: HTMLElement;
  retry: () => void;
  group: PinGroup<Located>;
};

type Placed = { group: PinGroup<Located>; at: L.LatLngTuple };

const MARGIN = 0.25;

const RETRY_DELAYS_MS = [2_000, 10_000, 60_000];

function pinImageUrl(id: string): string {
  return `/api/selects/${encodeURIComponent(id)}/thumbnail`;
}

function loadImage(image: HTMLImageElement, url: string): () => void {
  let failures = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const retry = () => {
    clearTimeout(waiting);
    if (image.isConnected && image.complete && image.naturalWidth === 0) image.src = url;
  };
  image.addEventListener("error", () => {
    const delay = RETRY_DELAYS_MS[failures++];
    if (delay !== undefined) waiting = setTimeout(retry, delay);
  });
  image.src = url;
  return retry;
}

export function countSelects(count: number): string {
  return `${count} ${count === 1 ? "select" : "selects"}`;
}

function viewOf(map: L.Map, margin: number): View {
  const world = map.getPixelWorldBounds().getSize();
  const bounds = map.getPixelBounds().pad(margin);
  const [least, most] = [bounds.getTopLeft(), bounds.getBottomRight()];
  return {
    left: least.x / world.x,
    right: most.x / world.x,
    top: least.y / world.y,
    bottom: most.y / world.y,
  };
}

export function createPins(
  map: L.Map,
  { onOpen, onList }: { onOpen: (select: Located) => void; onList: (selects: Located[]) => void },
) {
  const pins = new Map<string, Pin>();
  const pane = map.getPane("markerPane") as HTMLElement;
  let places: Located[] = [];
  let groups: ReturnType<typeof groupPlaces<Located>> | undefined;
  let grouping = false;
  let drawn: { view: View; zoom: number } | undefined;

  const open = ({ group, marker }: Pin) => {
    if (group.places.length === 1) onOpen(group.lead);
    else if (groups?.splitsBy(TILES.maxZoom, group))
      map.fitBounds(cornersOf(group, marker.getLatLng().lng), {
        padding: [40, 40],
        animate: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? false : undefined,
      });
    else onList(group.places);
  };

  const create = (group: PinGroup<Located>, at: L.LatLngTuple): Pin => {
    const image = document.createElement("img");
    image.alt = "";
    const retry = loadImage(image, pinImageUrl(group.lead.id));
    const count = document.createElement("span");
    count.ariaHidden = "true";
    count.className =
      "absolute bottom-1.5 left-1.5 bg-background/95 px-1 py-0.5 text-[11px] leading-none font-medium text-foreground tabular-nums";
    const icon = L.divIcon({ className: "selects-pin", html: image, iconSize: [PIN_SIZE, PIN_SIZE] });
    const marker = L.marker(at, { icon, keyboard: true }).addTo(map);
    const pin: Pin = { marker, element: marker.getElement() as HTMLElement, count, retry, group };
    marker.on("click", () => open(pin));
    // As on a button: Space acts when let go, or the rest of the press would land in what opened.
    const onKey = ({ type, originalEvent }: L.LeafletKeyboardEvent) => {
      const { key, repeat } = originalEvent;
      if (key !== "Enter" && key !== " ") return;
      originalEvent.preventDefault();
      if (!repeat && type === (key === "Enter" ? "keydown" : "keyup")) open(pin);
    };
    marker.on("keydown", onKey);
    marker.on("keyup", onKey);
    return pin;
  };

  const show = (pin: Pin, group: PinGroup<Located>) => {
    pin.group = group;
    const { length } = group.places;
    const name = length === 1 ? group.lead.fileName : countSelects(length);
    if (pin.element.title !== name) pin.element.title = name;
    if (length === 1) pin.count.remove();
    else {
      if (pin.count.textContent !== String(length)) pin.count.textContent = String(length);
      if (!pin.count.isConnected) pin.element.append(pin.count);
    }
  };

  const holds = (group: PinGroup<Located>, id: string | undefined) =>
    id !== undefined && group.places.some((place) => place.id === id);

  const groupsInView = (focused: string | undefined): Placed[] => {
    const zoom = Math.floor(map.getZoom());
    const view = viewOf(map, MARGIN);
    drawn = { view, zoom };
    groups ??= groupPlaces(places);
    const placed: Placed[] = [];
    for (const group of groups.at(zoom)) {
      const longitude = longitudeInView(group.lead, view);
      if (longitude !== undefined || holds(group, focused))
        placed.push({ group, at: [group.lead.latitude, longitude ?? group.lead.longitude] });
    }
    return placed;
  };

  const everyPlace = (): Placed[] =>
    places.map((place) => ({
      group: { lead: place, places: [place] },
      at: [place.latitude, place.longitude],
    }));

  const place = (focused: string | undefined): Placed[] => {
    if (!grouping) return everyPlace();
    try {
      return groupsInView(focused);
    } catch (error) {
      console.error("The map's selects could not be grouped, so each has its own pin.", error);
      grouping = false;
      return everyPlace();
    }
  };

  const draw = () => {
    const focused = [...pins].find(([, pin]) => pin.element === document.activeElement)?.[0];
    const wanted = place(focused);

    const leads = new Set(wanted.map(({ group }) => group.lead.id));
    for (const [id, pin] of pins) {
      if (leads.has(id) || id === focused) continue;
      pin.marker.remove();
      pins.delete(id);
    }

    const leaving = focused === undefined || leads.has(focused) ? undefined : pins.get(focused);
    let next = pane.firstChild;
    for (const { group, at } of wanted) {
      if (next !== null && next === leaving?.element) next = next.nextSibling;
      let pin = pins.get(group.lead.id);
      if (pin === undefined) {
        pin = create(group, at);
        pins.set(group.lead.id, pin);
      } else if (!pin.marker.getLatLng().equals(at, 0)) pin.marker.setLatLng(at);
      show(pin, group);
      if (pin.element === next) next = next.nextSibling;
      else pane.insertBefore(pin.element, next);
    }

    if (focused !== undefined && leaving !== undefined) {
      const holding = wanted.find(({ group }) => holds(group, focused))?.group;
      const heir = holding === undefined ? undefined : pins.get(holding.lead.id)?.element;
      (heir ?? map.getContainer()).focus({ preventScroll: true });
      leaving.marker.remove();
      pins.delete(focused);
    }
  };

  const onMove = () => {
    if (!grouping || drawn === undefined) return;
    const now = viewOf(map, 0);
    const { view, zoom } = drawn;
    const covered =
      now.left >= view.left && now.right <= view.right && now.top >= view.top && now.bottom <= view.bottom;
    if (!covered || Math.floor(map.getZoom()) !== zoom) draw();
  };

  const onMoveEnd = () => {
    if (grouping) draw();
  };

  const onOnline = () => {
    for (const pin of pins.values()) pin.retry();
  };

  map.on("move", onMove);
  map.on("moveend", onMoveEnd);
  window.addEventListener("online", onOnline);

  return {
    update(next: Located[]) {
      places = next;
      groups = undefined;
      // Never back while the map is open, or a select added and deleted would switch it to and fro.
      grouping ||= places.length > UNGROUPED_LIMIT;
      draw();
    },
    focus(selects: Located[]) {
      const ids = new Set(selects.map(({ id }) => id));
      const pin = [...pins.values()].find(({ group }) => group.places.some(({ id }) => ids.has(id)));
      (pin?.element ?? map.getContainer()).focus({ preventScroll: true });
    },
    remove() {
      map.off("move", onMove);
      map.off("moveend", onMoveEnd);
      window.removeEventListener("online", onOnline);
      for (const { marker } of pins.values()) marker.remove();
      pins.clear();
    },
  };
}

export type Pins = ReturnType<typeof createPins>;
