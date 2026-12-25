import { describe, expect, test } from "bun:test";
import type { Rejection, Select } from "@selects/server";
import { isBehind, type Listed, withUpload } from "./library";

const at = (second: number) => new Date(Date.UTC(2024, 4, 1, 12, 0, second)).toISOString();
const select = (id: string, second: number, change: Partial<Select> = {}) =>
  ({ id, addedAt: at(second), alreadyPosted: false, ...change }) as Select;
const rejection = (id: string, second: number) => ({ id, rejectedAt: at(second) }) as Rejection;
const added = (item: Select) => ({ status: "added", select: item }) as const;
const held = (item: Rejection) => ({ status: "reexport", rejection: item }) as const;
const ids = (items: { id: string }[] | undefined) => items?.map((item) => item.id);

const listed: Listed = {
  selects: [select("b", 2), select("a", 1)],
  rejections: [rejection("r", 1)],
};

describe("withUpload", () => {
  test("lists an added photo first, and leaves the rejections", () => {
    const next = withUpload(listed, added(select("c", 3)));
    expect(ids(next.selects)).toEqual(["c", "b", "a"]);
    expect(next.rejections).toBe(listed.rejections);
  });

  test("lists a held re-export first, and leaves the selects", () => {
    const next = withUpload(listed, held(rejection("s", 2)));
    expect(ids(next.rejections)).toEqual(["s", "r"]);
    expect(next.selects).toBe(listed.selects);
  });

  test("a refresh that began before the uploads answered keeps what they added", () => {
    const answers = [added(select("c", 3)), held(rejection("s", 4)), added(select("d", 5))];
    const next = answers.reduce(withUpload, listed);
    expect(ids(next.selects)).toEqual(["d", "c", "b", "a"]);
    expect(ids(next.rejections)).toEqual(["s", "r"]);
  });

  test("never lists twice what a refresh already brought in, and keeps the refreshed one", () => {
    const refreshed = { ...listed, selects: [select("c", 3, { alreadyPosted: true }), select("a", 1)] };
    const next = withUpload(refreshed, added(select("c", 3)));
    expect(ids(next.selects)).toEqual(["c", "a"]);
    expect(next.selects?.[0]?.alreadyPosted).toBe(true);
    expect(ids(withUpload(listed, held(rejection("r", 1))).rejections)).toEqual(["r"]);
  });

  test("keeps the newest first when answers arrive out of order", () => {
    const next = [added(select("d", 4)), added(select("c", 3))].reduce(withUpload, listed);
    expect(ids(next.selects)).toEqual(["d", "c", "b", "a"]);
    expect(ids(withUpload(listed, added(select("z", 0))).selects)).toEqual(["b", "a", "z"]);
  });

  test("orders by time when the API client has turned the listed times into Dates", () => {
    const asDate = (item: Select) => ({ ...item, addedAt: new Date(item.addedAt) }) as unknown as Select;
    const fromClient = { ...listed, selects: [asDate(select("d", 4)), asDate(select("a", 1))] };
    expect(ids(withUpload(fromClient, added(select("c", 3))).selects)).toEqual(["d", "c", "a"]);
  });

  test("an added photo waits for the first answer, so it never passes for the whole Library", () => {
    const next = withUpload({ selects: undefined, rejections: [] }, added(select("c", 3)));
    expect(next.selects).toBeUndefined();
  });

  test("changes nothing for a duplicate, a refused file or a failed upload", () => {
    for (const status of ["duplicate", "unsupported", "too-large", "empty", "failed"] as const) {
      expect(withUpload(listed, { status, message: "Not added" })).toBe(listed);
    }
  });
});

describe("isBehind", () => {
  test("only when the newest select or rejection is not the one listed first", () => {
    expect(isBehind(listed, { select: "b", rejection: "r" })).toBe(false);
    expect(isBehind(listed, { select: "c", rejection: "r" })).toBe(true);
    expect(isBehind(listed, { select: "b", rejection: "s" })).toBe(true);
    expect(isBehind(listed, { select: "b", rejection: null })).toBe(true);
  });

  test("an empty library is up to date, and one never read is not", () => {
    const none = { select: null, rejection: null };
    expect(isBehind({ selects: [], rejections: [] }, none)).toBe(false);
    expect(isBehind({ selects: undefined, rejections: [] }, none)).toBe(true);
  });
});
