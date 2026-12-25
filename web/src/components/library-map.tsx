import type { PrivacyZone, Select } from "@selects/server";
import L from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { MapBox, useLeafletMap, zoneCircle } from "./map";
import { countSelects, createPins, type Located, type Pins } from "./map-pins";

/** Where the Library's selects were taken, each pinned by its thumbnail, with the privacy zones. */
export function LibraryMap({
  selects,
  zones,
  onOpen,
}: {
  selects: Select[];
  zones: PrivacyZone[];
  onOpen: (select: Select) => void;
}) {
  const box = useRef<HTMLElement>(null);
  const map = useLeafletMap(box);
  const fitted = useRef(false);
  const pins = useRef<Pins>(undefined);
  const open = useRef(onOpen);
  open.current = onOpen;
  const [listed, setListed] = useState<Located[]>([]);
  const [listing, setListing] = useState(false);

  const located = useMemo(
    () =>
      selects.filter((select): select is Located => select.latitude !== null && select.longitude !== null),
    [selects],
  );

  useEffect(() => {
    if (map === undefined) return;
    const created = createPins(map, {
      onOpen: (select) => open.current(select),
      onList: (group) => {
        setListed(group);
        setListing(true);
      },
    });
    pins.current = created;
    return () => {
      created.remove();
      pins.current = undefined;
    };
  }, [map]);

  useEffect(() => {
    if (map === undefined) return;
    const layer = L.layerGroup().addTo(map);
    for (const zone of zones) zoneCircle(zone).addTo(layer);
    return () => {
      layer.remove();
    };
  }, [map, zones]);

  useEffect(() => {
    if (map === undefined) return;
    // The first time there is something to show, the map frames it; after that it stays put.
    if (!fitted.current && located.length > 0) {
      fitted.current = true;
      const bounds = L.latLngBounds(located.map((s) => [s.latitude, s.longitude]));
      // Zones are framed too, by their centres, so one away from every select is not off screen.
      for (const zone of zones) bounds.extend([zone.latitude, zone.longitude]);
      map.fitBounds(bounds, {
        padding: [40, 40],
        maxZoom: 12,
        animate: false,
      });
    }
    pins.current?.update(located);
  }, [map, located, zones]);

  const together = useMemo(() => {
    const places = new Map(listed.map((select) => [select.id, select]));
    return located.filter(({ id, latitude, longitude }) => {
      const place = places.get(id);
      return place?.latitude === latitude && place.longitude === longitude;
    });
  }, [listed, located]);

  return (
    <div className="flex flex-col gap-2">
      <MapBox ref={box} label="Map of where selects were taken" className="h-[60dvh] min-h-80" />
      <p className="text-xs text-muted-foreground">
        {located.length === selects.length
          ? "Every select is on the map."
          : `${located.length} of ${selects.length} selects have a location.`}{" "}
        Shaded circles are privacy zones. Only you see this map.
      </p>
      <Sheet open={listing && together.length > 0} onOpenChange={setListing}>
        <SheetContent
          className="editor-sheet"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            pins.current?.focus(listed);
          }}
        >
          <SheetTitle className="section-title">{countSelects(together.length)}</SheetTitle>
          <SelectGrid selects={together} onOpen={onOpen} />
        </SheetContent>
      </Sheet>
    </div>
  );
}

const STEP = 60;

function SelectGrid({ selects, onOpen }: { selects: Located[]; onOpen: (select: Select) => void }) {
  const [shown, setShown] = useState(STEP);

  const watchEnd = (end: HTMLDivElement) => {
    const watcher = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setShown((count) => count + STEP);
      },
      { root: end.closest('[data-slot="sheet-content"]'), rootMargin: "600px" },
    );
    watcher.observe(end);
    return () => watcher.disconnect();
  };

  return (
    <>
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {selects.slice(0, shown).map((select) => (
          <li key={select.id}>
            <button
              type="button"
              className="block aspect-[4/5] w-full overflow-hidden bg-muted"
              title={select.fileName}
              onClick={() => onOpen(select)}
            >
              <img
                className="size-full object-cover"
                alt={select.fileName}
                loading="lazy"
                src={`/api/selects/${select.id}/thumbnail`}
              />
            </button>
          </li>
        ))}
      </ul>
      {shown < selects.length && <div ref={watchEnd} aria-hidden className="h-px shrink-0" />}
    </>
  );
}
