import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type AskKnown, createBatches, type UploadResponse, uploadUnlessKnown } from "./upload";

/** Lets every step that is ready run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const runBatch = createBatches(2);
  const log: string[] = [];
  const finish = new Map<string, () => void>();
  const task = (name: string) => {
    log.push(name);
    return new Promise<void>((resolve) => finish.set(name, resolve));
  };
  const end = async (name: string) => {
    finish.get(name)?.();
    await settle();
  };
  return { runBatch, log, task, end };
}

describe("createBatches", () => {
  test("ends a batch once, when its last file is done", async () => {
    const { runBatch, log, task, end } = setup();
    void runBatch(["a", "b", "c"], task, () => log.push("end"));
    await settle();
    expect(log).toEqual(["a", "b"]);
    await end("b");
    await end("a");
    expect(log).toEqual(["a", "b", "c"]);
    await end("c");
    expect(log).toEqual(["a", "b", "c", "end"]);
  });

  test("a batch picked while one runs waits for it, and each ends once", async () => {
    const { runBatch, log, task, end } = setup();
    void runBatch(["a", "b"], task, () => log.push("end 1"));
    void runBatch(["c"], task, () => log.push("end 2"));
    await settle();
    await end("a");
    expect(log).toEqual(["a", "b"]);
    await end("b");
    expect(log).toEqual(["a", "b", "end 1", "c"]);
    await end("c");
    expect(log).toEqual(["a", "b", "end 1", "c", "end 2"]);
  });
});

describe("uploadUnlessKnown", () => {
  const bytes = new TextEncoder().encode("a photo");
  const listed = [{ id: "known", bytes: bytes.length }];
  const duplicate = { status: "duplicate" as const, message: "Already added as photo.jpg." };
  const uploaded = { status: "failed" as const, message: "what the upload answered" };

  function run(ask: AskKnown, file = new Blob([bytes])) {
    const upload = Promise.withResolvers<UploadResponse>();
    const log: string[] = [];
    let question: AbortSignal | undefined;
    const result = uploadUnlessKnown(file, {
      listed,
      ask: (sha256, signal) => {
        log.push(`ask ${sha256}`);
        question = signal;
        return ask(sha256, signal);
      },
      send: (signal) => {
        log.push("send");
        signal.addEventListener("abort", () => log.push("stop"));
        return upload.promise;
      },
    });
    return { log, result, finish: () => upload.resolve(uploaded), dropped: () => question?.aborted };
  }

  test("starts every upload at once, and asks nothing about a size no listed select has", async () => {
    const { log, result, finish } = run(async () => ({ ...duplicate, selectId: "known" }), new Blob(["new"]));

    expect(log).toEqual(["send"]);
    await settle();
    finish();
    expect(await result).toEqual(uploaded);
    expect(log).toEqual(["send"]);
  });

  test("stops the upload of a file the server has, and answers as the upload would", async () => {
    const { log, result } = run(async () => ({ ...duplicate, selectId: "known" }));

    expect(log).toEqual(["send"]);
    expect(await result).toEqual(duplicate);
    expect(log).toEqual(["send", `ask ${createHash("sha256").update(bytes).digest("hex")}`, "stop"]);
  });

  test("leaves the answer to the upload whenever the question's is anything else", async () => {
    const answers: unknown[] = [
      { status: "unknown" },
      { ...duplicate, selectId: "added since, maybe by this very upload" },
      { ...duplicate, selectId: null },
      duplicate,
      { error: "Not found" },
      null,
      undefined,
      "<!doctype html>",
    ];
    const asks = answers.map((answer) => (async () => answer) as AskKnown);
    for (const ask of [...asks, () => Promise.reject(new TypeError("Failed to fetch"))]) {
      const { log, result, finish } = run(ask);
      await settle();
      finish();
      expect(await result).toEqual(uploaded);
      expect(log).not.toContain("stop");
    }
  });

  test("leaves a file it cannot read to the upload", async () => {
    const unreadable = {
      size: bytes.length,
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("NotReadableError")) }),
    } as unknown as Blob;
    const { log, result, finish } = run(async () => ({ ...duplicate, selectId: "known" }), unreadable);

    await settle();
    finish();
    expect(await result).toEqual(uploaded);
    expect(log).toEqual(["send"]);
  });

  test("never waits for the question once the upload has its answer, and drops it", async () => {
    const { result, finish, dropped } = run(() => new Promise(() => {}));

    await settle();
    finish();
    expect(await result).toEqual(uploaded);
    expect(dropped()).toBe(true);
  });
});
