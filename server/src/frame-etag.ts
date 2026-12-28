import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { FrameRenderer, FrameSettings, FrameSource } from "./frame";
import { OVERRIDE_DIR } from "./typefaces";

/**
 * New at each start, so a tag never outlives the code that rendered its frame: the renderer, the
 * bundled fonts and sharp change only with a restart.
 */
const STARTED = randomUUID();

export type FrameInputs = {
  source: FrameSource;
  settings: FrameSettings;
  width: number | undefined;
  draft: boolean;
  renderer: Pick<FrameRenderer, "fontOverride">;
  dataDir: string;
};

/**
 * The ETag of a frame, made without rendering it: a hash of everything the image depends on.
 * Undefined when the original is missing or a file cannot be looked at: rendering then finds
 * out what is wrong.
 */
export function frameEtag({
  source,
  settings,
  width,
  draft,
  renderer,
  dataDir,
}: FrameInputs): string | undefined {
  try {
    const original = fileVersion(source.path);
    if (original === null) return undefined;
    const font = renderer.fontOverride();
    const inputs = {
      started: STARTED,
      source,
      original,
      settings,
      width,
      draft,
      font: font && { ...font, file: fileVersion(join(dataDir, OVERRIDE_DIR, font.fileName)) },
    };
    return `"${createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 32)}"`;
  } catch {
    return undefined;
  }
}

/** The size and time of a file, so another file of the same name counts as a change. */
export function fileVersion(path: string) {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats === undefined ? null : { bytes: stats.size, modified: stats.mtimeMs, changed: stats.ctimeMs };
}

/**
 * Whether an `If-None-Match` header names `etag`, one made by `frameEtag`. A proxy that
 * compresses may have marked the tag weak or added a suffix such as `-gzip` inside the quotes.
 */
export function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  const tag = etag.slice(1, -1);
  return [...header.matchAll(/"([^"]*)"/g)].some(([, sent]) => sent === tag || sent?.startsWith(`${tag}-`));
}
