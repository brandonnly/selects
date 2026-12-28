import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sha256 } from "./sha256";

const native = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function randomBytes(size: number) {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536));
  return bytes;
}

describe("sha256", () => {
  test("matches the native hash at every size up to three blocks", async () => {
    const bytes = randomBytes(192);
    for (let size = 0; size <= bytes.length; size++) {
      expect(await sha256(new Blob([bytes.slice(0, size)]))).toBe(native(bytes.subarray(0, size)));
    }
  });

  test("matches the native hash around the edges of the parts a file is read in", async () => {
    const part = 256 * 1024;
    for (const edge of [part, 2 * part, 5 * part]) {
      for (const offset of [-65, -64, -63, -9, -8, -1, 0, 1, 55, 56, 63, 64, 65]) {
        const bytes = randomBytes(edge + offset);
        expect(await sha256(new Blob([bytes]))).toBe(native(bytes));
      }
    }
  });

  test("matches the native hash of bytes that are all zeros or all ones", async () => {
    for (const value of [0, 0xff]) {
      const bytes = new Uint8Array(1000).fill(value);
      expect(await sha256(new Blob([bytes]))).toBe(native(bytes));
    }
  });

  test("counts the length of a file over 512 MB, which takes more than 32 bits", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const size = 513 * chunk.length;
    const hash = createHash("sha256");
    for (let at = 0; at < size; at += chunk.length) hash.update(chunk);
    const file = {
      size,
      slice: (from: number, to = size) => new Blob([chunk.subarray(0, to - from)]),
    } as Blob;

    expect(await sha256(file)).toBe(hash.digest("hex"));
  }, 60_000);

  test("stops reading once it is given up", async () => {
    let reads = 0;
    const late = new AbortController();
    const file = {
      size: 100 * 1024 * 1024,
      slice: (from: number, to: number) => {
        if (++reads === 3) late.abort();
        return new Blob([new Uint8Array(to - from)]);
      },
    } as Blob;

    await expect(sha256(file, late.signal)).rejects.toThrow();
    expect(reads).toBe(3);
  });
});
