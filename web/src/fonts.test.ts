import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFontSource, type TypefaceId } from "../../server/src/typefaces";

const css = await Bun.file(join(import.meta.dir, "fonts.css")).text();
const indexCss = await Bun.file(join(import.meta.dir, "index.css")).text();

type Face = { family: string; url: string; covers: (codePoint: number) => boolean };

const faces: Face[] = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map(([, body = ""]) => {
  const ranges = [...body.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/g)].map(([, from = "", to = from]) => ({
    from: Number.parseInt(from, 16),
    to: Number.parseInt(to, 16),
  }));
  return {
    family: /font-family: "([^"]+)"/.exec(body)?.[1] ?? "",
    url: /url\("([^"]+)"\)/.exec(body)?.[1] ?? "",
    covers: (codePoint) => ranges.some(({ from, to }) => from <= codePoint && codePoint <= to),
  };
});

const bundled = createFontSource(join(tmpdir(), "selects-no-font-override"));

describe("the UI's fonts", () => {
  const families: [string, TypefaceId][] = [
    ["EB Garamond", "eb-garamond"],
    ["Inter", "inter"],
    ["IBM Plex Mono", "ibm-plex-mono"],
  ];
  test.each(families)("%s falls back to its full file for every character it has", (family, id) => {
    const full = faces.find((face) => face.family === family);
    const font = bundled.font(id);
    const missing: string[] = [];
    for (let codePoint = 0x20; codePoint <= 0x1ffff; codePoint++) {
      if (full?.covers(codePoint) || (codePoint >= 0xd800 && codePoint <= 0xdfff)) continue;
      if (font.hasGlyph(String.fromCodePoint(codePoint))) missing.push(codePoint.toString(16));
    }

    expect(missing).toEqual([]);
  });

  test("the split files come after the full ones, so they win where both have a character", () => {
    const imports = [...indexCss.matchAll(/@import "([^"]+)"/g)].map(([, path]) => path);

    const full = faces.filter(({ url }) => !url.includes("split") && !url.includes("subset"));

    expect(faces.slice(0, 3)).toEqual(full);
    expect(imports.slice(-2)).toEqual(["./fonts.css", "@fontsource/eb-garamond/400.css"]);
  });

  // A path the build can't resolve is left in the CSS with only a note, so the build passes.
  test("every file named is there", () => {
    const missing = faces.filter(
      ({ url }) => !url.startsWith("../") || !existsSync(join(import.meta.dir, url)),
    );

    expect(missing).toEqual([]);
  });
});
