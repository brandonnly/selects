import { describe, expect, test } from "bun:test";
import { createRecentFrames } from "./recent-frames";

const names = ["a", "b", "c", "d"];
const kept = (frames: ReturnType<typeof createRecentFrames>) =>
  names.filter((name) => frames.get(name) !== undefined);

describe("recent frames", () => {
  test("are the last few, and one asked for again stays longer", () => {
    const frames = createRecentFrames({ maxFrames: 2, maxBytes: 1000 });
    frames.keep("a", Buffer.alloc(10));
    frames.keep("b", Buffer.alloc(10));
    frames.get("a");
    frames.keep("c", Buffer.alloc(10));

    expect(kept(frames)).toEqual(["a", "c"]);
  });

  test("never hold more bytes than allowed", () => {
    const frames = createRecentFrames({ maxFrames: 10, maxBytes: 100 });
    for (const name of ["a", "b", "c"]) frames.keep(name, Buffer.alloc(40));
    expect(kept(frames)).toEqual(["b", "c"]);

    frames.keep("d", Buffer.alloc(100));
    expect(kept(frames)).toEqual(["d"]);

    frames.keep("a", Buffer.alloc(101));
    expect(kept(frames)).toEqual([]);

    frames.keep("b", Buffer.alloc(100));
    expect(kept(frames)).toEqual(["b"]);
  });

  test("count a frame kept again once", () => {
    const frames = createRecentFrames({ maxFrames: 10, maxBytes: 100 });
    frames.keep("a", Buffer.alloc(30));
    for (let i = 0; i < 5; i++) frames.keep("b", Buffer.alloc(60));

    expect(kept(frames)).toEqual(["a", "b"]);
  });
});
