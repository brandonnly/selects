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

type Pin = {
  marker: L.Marker;
  element: HTMLElement;
  count: HTMLElement;
  retry: () => void;
  group: PinGroup<Located>;
};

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
  let groups = groupPlaces<Located>([]);
  let drawn: { view: View; zoom: number } | undefined;

  const open = ({ group, marker }: Pin) => {
    if (group.places.length === 1) onOpen(group.lead);
    else if (groups.splitsBy(TILES.maxZoom, group))
      map.fitBounds(cornersOf(group, marker.getLatLng().lng), { padding: [40, 40] });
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

  const draw = () => {
    const zoom = Math.floor(map.getZoom());
    const view = viewOf(map, MARGIN);
    drawn = { view, zoom };
    const all = groups.at(zoom);
    const focused = [...pins].find(([, pin]) => pin.element === document.activeElement)?.[0];
    const holding =
      focused === undefined ? undefined : all.find(({ places }) => places.some(({ id }) => id === focused));

    const wanted: { group: PinGroup<Located>; at: L.LatLngTuple }[] = [];
    for (const group of all) {
      const longitude = longitudeInView(group.lead, view);
      if (longitude !== undefined || group === holding)
        wanted.push({ group, at: [group.lead.latitude, longitude ?? group.lead.longitude] });
    }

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
      const heir = holding === undefined ? undefined : pins.get(holding.lead.id)?.element;
      (heir ?? map.getContainer()).focus({ preventScroll: true });
      leaving.marker.remove();
      pins.delete(focused);
    }
  };

  const onMove = () => {
    if (drawn === undefined) return;
    const now = viewOf(map, 0);
    const { view, zoom } = drawn;
    const covered =
      now.left >= view.left && now.right <= view.right && now.top >= view.top && now.bottom <= view.bottom;
    if (!covered || Math.floor(map.getZoom()) !== zoom) draw();
  };

  const onOnline = () => {
    for (const pin of pins.values()) pin.retry();
  };

  map.on("move", onMove);
  map.on("moveend", draw);
  window.addEventListener("online", onOnline);

  return {
    update(places: Located[]) {
      groups = groupPlaces(places);
      draw();
    },
    focus(selects: Located[]) {
      const ids = new Set(selects.map(({ id }) => id));
      const pin = [...pins.values()].find(({ group }) => group.places.some(({ id }) => ids.has(id)));
      (pin?.element ?? map.getContainer()).focus({ preventScroll: true });
    },
    remove() {
      map.off("move", onMove);
      map.off("moveend", draw);
      window.removeEventListener("online", onOnline);
      for (const { marker } of pins.values()) marker.remove();
      pins.clear();
    },
  };
}

export type Pins = ReturnType<typeof createPins>;
