import { type ComponentProps, type ComponentType, lazy, Suspense, useState } from "react";
import type { LibraryMap } from "./library-map";

type MapProps = ComponentProps<typeof LibraryMap>;

/** The height of the Library's map, held while it loads so nothing moves when it arrives. */
const SPACE =
  "flex h-[60dvh] min-h-80 w-full flex-col items-center justify-center gap-1 rounded-lg border bg-muted p-6 text-center text-sm";

/** Shared by every visit to the Map tab, so a map that has loaded opens at once. */
let latest = attempt();

function attempt() {
  return lazy<ComponentType<MapProps & { onRetry: () => void }>>(() =>
    import("./library-map").then(
      (module) => ({ default: module.LibraryMap }),
      () => {
        dropFailedStyles();
        // A lazy component keeps its first answer, so trying again takes a new one.
        latest = attempt();
        return { default: MapFailed };
      },
    ),
  );
}

/**
 * Vite takes a stylesheet's link on the page to mean it loaded, even when it failed. Left there,
 * the next attempt would draw the map without Leaflet's styles.
 */
function dropFailedStyles() {
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (link.sheet === null) link.remove();
  }
}

function MapFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className={SPACE}>
      <p className="text-destructive">Couldn't load the map.</p>
      <button type="button" className="min-h-11 underline underline-offset-2" onClick={onRetry}>
        Try again
      </button>
      {/* An update removes the files an open page would ask for, and only a reload finds the new ones. */}
      <p className="text-muted-foreground">If it still doesn't load, reload the page.</p>
    </div>
  );
}

/** The Library's map. Leaflet is most of its code, so it loads the first time the map is opened. */
export function LazyLibraryMap(props: MapProps) {
  const [Current, setCurrent] = useState(() => latest);
  return (
    <Suspense
      fallback={
        <p role="status" className={`${SPACE} text-muted-foreground`}>
          Loading…
        </p>
      }
    >
      <Current {...props} onRetry={() => setCurrent(latest)} />
    </Suspense>
  );
}
