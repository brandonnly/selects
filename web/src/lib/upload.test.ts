import { describe, expect, test } from "bun:test";
import { createBatches } from "./upload";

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
