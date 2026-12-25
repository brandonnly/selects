import { describe, expect, test } from "bun:test";
import { createDraftPhotos } from "./draft-photos";

const PHOTO_BYTES = 300;

function setup({ photos = 2, idleMs = 60_000 } = {}) {
  const kept = createDraftPhotos({ maxBytes: photos * PHOTO_BYTES, idleMs });
  const decoded: string[] = [];
  const decodes: ReturnType<typeof Promise.withResolvers<Buffer>>[] = [];
  return {
    kept,
    decoded,
    decodes,
    get: (key: string) =>
      kept.get(key, PHOTO_BYTES, () => {
        decoded.push(key);
        const decode = Promise.withResolvers<Buffer>();
        decodes.push(decode);
        return decode.promise;
      }),
  };
}

const photo = () => Buffer.alloc(PHOTO_BYTES);

describe("photos kept for drafts", () => {
  test("are decoded once, also for requests at the same time", async () => {
    const { decoded, decodes, get } = setup();
    const both = [get("a"), get("a")];
    decodes[0]?.resolve(photo());

    const [first, second] = await Promise.all(both);

    expect(first === second).toBe(true);
    expect((await get("a")) === first).toBe(true);
    expect(decoded).toEqual(["a"]);
  });

  test("stay within the byte limit, the one unused for longest going first", () => {
    const { kept, decoded, get } = setup({ photos: 2 });
    for (const key of ["a", "b", "a", "c"]) get(key);
    expect(kept.bytes()).toBe(2 * PHOTO_BYTES);

    for (const key of ["a", "c", "b"]) get(key);

    expect(decoded).toEqual(["a", "b", "c", "b"]);
    expect(kept.bytes()).toBe(2 * PHOTO_BYTES);
  });

  test("are not kept when the decode fails", async () => {
    const { kept, decoded, decodes, get } = setup();
    const failing = get("a");
    decodes[0]?.reject(new Error("not a photo"));
    await expect(failing).rejects.toThrow("not a photo");

    expect(kept.bytes()).toBe(0);
    get("a");
    expect(decoded).toEqual(["a", "a"]);
  });

  test("a decode that fails after it was pushed out leaves a newer one alone", async () => {
    const { kept, decoded, decodes, get } = setup({ photos: 1 });
    const failing = get("a");
    get("b");
    get("a");
    decodes[0]?.reject(new Error("not a photo"));
    await expect(failing).rejects.toThrow("not a photo");

    get("a");

    expect(decoded).toEqual(["a", "b", "a"]);
    expect(kept.bytes()).toBe(PHOTO_BYTES);
  });

  test("are dropped once unused for a while", async () => {
    const { kept, decoded, get } = setup({ idleMs: 20 });
    get("a");
    await Bun.sleep(80);

    expect(kept.bytes()).toBe(0);
    get("a");
    expect(decoded).toEqual(["a", "a"]);
  });
});
