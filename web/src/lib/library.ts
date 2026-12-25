import type { Rejection, Select } from "@selects/server";
import type { UploadResponse } from "./upload";

/** What the Library screen lists, newest first. `selects` is undefined until the first answer. */
export type Listed = { selects: Select[] | undefined; rejections: Rejection[] };

/**
 * Adds what an upload answered with, where the server would list it. Something already listed is
 * left as it is: a refresh that has it read it no earlier than the upload did.
 */
export function withUpload(listed: Listed, result: UploadResponse): Listed {
  switch (result.status) {
    case "added":
      // Before the first answer there is no list to add to: one photo would pass for all of them.
      if (listed.selects === undefined) return listed;
      return { ...listed, selects: insert(listed.selects, result.select, (select) => select.addedAt) };
    case "reexport":
      return {
        ...listed,
        rejections: insert(listed.rejections, result.rejection, (rejection) => rejection.rejectedAt),
      };
    default:
      return listed;
  }
}

export function isBehind(
  { selects, rejections }: Listed,
  newest: { select: string | null; rejection: string | null },
): boolean {
  return (
    selects === undefined ||
    (selects[0]?.id ?? null) !== newest.select ||
    (rejections[0]?.id ?? null) !== newest.rejection
  );
}

function insert<T extends { id: string }>(items: T[], added: T, at: (item: T) => string): T[] {
  if (items.some((item) => item.id === added.id)) return items;
  // The API client turns times into Dates and an upload's answer keeps them as text.
  const time = (item: T) => new Date(at(item)).getTime();
  const older = items.findIndex((item) => time(item) <= time(added));
  const place = older === -1 ? items.length : older;
  return [...items.slice(0, place), added, ...items.slice(place)];
}
