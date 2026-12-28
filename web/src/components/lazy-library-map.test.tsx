import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { renderToReadableStream, renderToString } from "react-dom/server";
import { fakePage } from "@/fake-page";
import { LazyLibraryMap } from "./lazy-library-map";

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
  const map = <LazyLibraryMap selects={[]} zones={[]} onOpen={() => {}} />;
  const settled = async () => {
    const stream = await renderToReadableStream(map);
    await stream.allReady;
    return new Response(stream).text();
  };

  test("shows what came of loading it without a hold", async () => {
    mock.module("./library-map", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const page = await fakePage();
    try {
      page.render(map);
      await page.turns(() => page.text() !== "");
      expect(page.text()).toBe("Loading…");
      await page.turns(() => page.text() !== "Loading…");
      expect(page.text()).toContain("load the map.");
    } finally {
      await page.close();
    }
  });

  test("says it is loading, then why there is no map, and loads it on the next attempt", async () => {
    mock.module("./library-map", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    expect(renderToString(map)).toContain("Loading…");
    const failed = await settled();
    expect(failed).toContain("load the map.");
    expect(failed).toContain("Try again");

    mock.module("./library-map", () => ({ LibraryMap: StandInMap }));
    expect(await settled()).toContain("The map");
  });
});
