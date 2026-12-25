import { afterAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import type { ReactElement } from "react";
import { renderToReadableStream, renderToString } from "react-dom/server";

const src = join(import.meta.dir, "..");

/** Everything that arrives with `entry`: what it imports, and what those import, but not `import()`. */
async function arrivesWith(entry: string) {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const visit = async (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) return;
    const loader = file.endsWith("x") ? "tsx" : "ts";
    for (const { kind, path } of new Bun.Transpiler({ loader }).scanImports(await Bun.file(file).text())) {
      if (kind !== "import-statement") continue;
      if (path.startsWith(".") || path.startsWith("@/")) await visit(Bun.resolveSync(path, join(file, "..")));
      else packages.add(path);
    }
  };
  await visit(join(src, entry));
  return packages;
}

function StandInMap() {
  return <p>The map</p>;
}

test("Leaflet arrives with the map and not with the Library", async () => {
  expect(await arrivesWith("components/library-map.tsx")).toContain("leaflet");
  const library = await arrivesWith("screens/library.tsx");
  expect(library).toContain("react");
  expect([...library].filter((name) => name.startsWith("leaflet"))).toEqual([]);
});

describe("LazyLibraryMap", () => {
  const page = globalThis.document;
  afterAll(() => {
    globalThis.document = page;
    mock.restore();
  });

  const props = { selects: [], zones: [], onOpen: () => {} };
  const settled = async (element: ReactElement) => {
    const stream = await renderToReadableStream(element);
    await stream.allReady;
    return new Response(stream).text();
  };

  test("says it is loading, then why there is no map, and loads it on the next attempt", async () => {
    const removed: string[] = [];
    const link = (name: string, sheet: object | null) => ({ sheet, remove: () => removed.push(name) });
    globalThis.document = {
      querySelectorAll: () => [link("app", {}), link("map", null)],
    } as unknown as Document;
    mock.module("./library-map", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const { LazyLibraryMap } = await import("./lazy-library-map");

    expect(renderToString(<LazyLibraryMap {...props} />)).toContain("Loading…");
    const failed = await settled(<LazyLibraryMap {...props} />);
    expect(failed).toContain("load the map.");
    expect(failed).toContain("Try again");
    // Only the stylesheet that failed goes, so the next attempt asks for it again.
    expect(removed).toEqual(["map"]);

    mock.module("./library-map", () => ({ LibraryMap: StandInMap }));
    expect(await settled(<LazyLibraryMap {...props} />)).toContain("The map");
  });
});
