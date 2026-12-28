import type { PrivacyZone, Select } from "@selects/server";
import L from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { stillThere } from "@/lib/pin-groups";
import { ListedSelects } from "./listed-selects";
import { MapBox, useLeafletMap, zoneCircle } from "./map";
import { countSelects, createPins, isLocated, type Located, type Pins, UNGROUPED_LIMIT } from "./map-pins";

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

  const located = useMemo(() => selects.filter(isLocated), [selects]);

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
        animate: located.length > UNGROUPED_LIMIT ? false : undefined,
      });
    }
    pins.current?.update(located);
  }, [map, located, zones]);

  const together = useMemo(() => stillThere(listed, located), [listed, located]);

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
          <ListedSelects selects={together} onOpen={onOpen} />
        </SheetContent>
      </Sheet>
    </div>
  );
}
