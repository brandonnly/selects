import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as files from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AWAITED_BYTES, receiveUpload } from "./upload";

const MB = 1024 * 1024;
const realAppend = files.appendFile;
let dir: string;
let appending: { mockRestore(): void };
let onAwaitedWrite: () => unknown;
let awaitedWrites: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "selects-upload-"));
  awaitedWrites = 0;
  onAwaitedWrite = () => {};
  appending = spyOn(files, "appendFile").mockImplementation(async (...args) => {
    awaitedWrites++;
    await onAwaitedWrite();
    return realAppend(...args);
  });
});
afterEach(() => {
  appending.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const bytesOf = (length: number) => Buffer.alloc(length, "selects");
const chunksOf = (bytes: Uint8Array) =>
  new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += MB) controller.enqueue(bytes.subarray(at, at + MB));
      controller.close();
    },
  });
const send = (bytes: Uint8Array, { declared = true, max = 200 * MB } = {}) => {
  const headers: Record<string, string> = declared ? { "content-length": String(bytes.length) } : {};
  const request = new Request("http://selects.test", { method: "POST", headers, body: chunksOf(bytes) });
  return receiveUpload(request, dir, max);
};
const saved = async (receiving: ReturnType<typeof receiveUpload>) => {
  const received = await receiving;
  if (received.status !== "received") throw new Error(received.status);
  return readFileSync(received.path);
};

test("other work runs while a photo is being written", async () => {
  const writing = Promise.withResolvers<"writing">();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onAwaitedWrite = () => {
    writing.resolve("writing");
    return held;
  };
  const bytes = bytesOf(2.5 * MB);
  const receiving = send(bytes);

  expect(await Promise.race([writing.promise, receiving.then(() => "never waited")])).toBe("writing");
  release();

  expect((await saved(receiving)).equals(bytes)).toBe(true);
});

test("a large file, or one of unknown size, never waits in memory for the disk", async () => {
  for (const [bytes, declared] of [
    [bytesOf(MAX_AWAITED_BYTES + 1), true],
    [bytesOf(2.5 * MB), false],
  ] as const) {
    expect((await saved(send(bytes, { declared }))).equals(bytes)).toBe(true);
  }
  expect(awaitedWrites).toBe(0);
});

test("a body past the limit, an empty one and a failed write leave no file", async () => {
  expect(await send(bytesOf(3 * MB), { declared: false, max: 2 * MB })).toEqual({ status: "too-large" });
  expect(await send(bytesOf(0))).toEqual({ status: "empty" });
  onAwaitedWrite = () => {
    throw new Error("No space");
  };
  await expect(send(bytesOf(MB))).rejects.toThrow("No space");
  expect(readdirSync(dir)).toEqual([]);
});

test("photos sent over the network at full speed arrive whole", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => new Response((await receiveUpload(request, dir, 200 * MB)).status),
  });
  try {
    for (const length of [1, 300_000, 5 * MB, 11 * MB]) {
      const sending = Array.from({ length: 10 }, () =>
        fetch(server.url, { method: "POST", body: bytesOf(length) }).then((response) => response.text()),
      );
      expect(new Set(await Promise.all(sending))).toEqual(new Set(["received"]));
      for (const name of readdirSync(dir)) {
        expect(readFileSync(join(dir, name)).equals(bytesOf(length))).toBe(true);
        rmSync(join(dir, name));
      }
    }
  } finally {
    await server.stop(true);
  }
});

test("a photo whose sender drops out partway is not received, even while a write waits", async () => {
  const outcome = Promise.withResolvers<string>();
  const writing = Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  onAwaitedWrite = () => {
    writing.resolve();
    return held;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const gone = new Promise((resolve) => request.signal.addEventListener("abort", resolve));
      const receiving = receiveUpload(request, dir, 200 * MB);
      receiving.then(
        ({ status }) => outcome.resolve(status),
        () => outcome.resolve("dropped"),
      );
      await gone;
      release();
      return new Response();
    },
  });
  try {
    const sender = connect(Number(server.port), "127.0.0.1");
    sender.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${5 * MB}\r\n\r\n`);
    sender.write(bytesOf(2 * MB));
    await writing.promise;
    sender.destroy();

    expect(await outcome.promise).toBe("dropped");
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    await server.stop(true);
  }
});
