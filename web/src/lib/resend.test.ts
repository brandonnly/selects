import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Connection, createResender } from "./resend";
import { createBatches, type UploadResponse, uploadFile } from "./upload";

type Added = Extract<UploadResponse, { status: "added" }>;

const MB = 1024 * 1024;
const MINUTE = 60_000;
const photo = new Blob(["a photo"]);
const answer = { status: "duplicate" as const, message: "Already added as photo.jpg." };
const lost = (lostAfterBytes = 0): UploadResponse => ({
  status: "failed",
  message: "Upload failed: no connection.",
  lostAfterBytes,
});

function setup() {
  let now = 0;
  const waits: number[] = [];
  const connection: Connection = {
    now: () => now,
    wait: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  };
  const added = new Set<string>();
  const newBatch = () => createResender(connection, added);
  return { waits, now: () => now, pass: (ms: number) => (now += ms), newBatch, resend: newBatch() };
}

/** Sends that end as `results` say, the last one for every send after it. */
function sends(...results: UploadResponse[]) {
  let count = 0;
  const send = async () => {
    count++;
    return (results.length > 1 ? results.shift() : results[0]) as UploadResponse;
  };
  return { send, count: () => count };
}

describe("sending a file again", () => {
  test("sends once and never waits when the server answers, whatever it says", async () => {
    const { resend, waits } = setup();
    const answers: UploadResponse[] = [
      answer,
      { status: "too-large", message: "Larger than the 200 MB limit." },
      { status: "failed", message: "Upload failed (500)." },
    ];
    for (const given of answers) {
      const { send, count } = sends(given);
      expect(await resend(photo, send, () => waits.push(-1))).toBe(given);
      expect(count()).toBe(1);
    }
    expect(waits).toEqual([]);
  });

  test("waits longer each time until the server answers", async () => {
    const { resend, waits } = setup();
    const { send, count } = sends(lost(), lost(), lost(), lost(), lost(), lost(), answer);
    let shown = 0;

    expect(await resend(photo, send, () => shown++)).toBe(answer);
    expect(waits).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
    expect(shown).toBe(6);
    expect(count()).toBe(7);
  });

  test("outlasts three minutes without a connection, and gives up after five", async () => {
    const back = setup();
    const send = async () => (back.now() >= 3 * MINUTE ? answer : lost());
    expect(await back.resend(photo, send, () => {})).toBe(answer);

    const gone = setup();
    const never = sends(lost());
    expect(await gone.resend(photo, never.send, () => {})).toEqual(lost());
    expect(gone.now()).toBeGreaterThanOrEqual(5 * MINUTE);
    expect(gone.now()).toBeLessThan(5.5 * MINUTE);
  });

  test("tries the rest of the batch once each after giving up, and the next batch in full", async () => {
    const { resend, now } = setup();
    await resend(photo, sends(lost()).send, () => {});
    const gaveUpAt = now();

    const next = sends(lost());
    await resend(photo, next.send, () => {});
    expect(next.count()).toBe(1);
    expect(now()).toBe(gaveUpAt);

    await resend(photo, sends(answer).send, () => {});
    const later = sends(lost(), answer);
    expect(await resend(photo, later.send, () => {})).toBe(answer);
  });

  test("sends a large file that keeps being cut off three more times at most", async () => {
    const { resend, pass } = setup();
    let count = 0;
    const send = async () => {
      count++;
      pass(20 * MINUTE);
      return lost(150 * MB);
    };

    expect(await resend(photo, send, () => {})).toEqual(lost(150 * MB));
    expect(count).toBe(4);
  });

  test("gives up on a file that never gets through while the others do", async () => {
    const { resend, now } = setup();
    const send = async () => {
      await resend(photo, sends(answer).send, () => {});
      return lost();
    };

    expect(await resend(photo, send, () => {})).toEqual(lost());
    expect(now()).toBeLessThan(5.5 * MINUTE);
  });

  test("gives up at once on a file that can no longer be read", async () => {
    const { resend, waits } = setup();
    const moved = {
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("NotReadableError")) }),
    } as unknown as Blob;
    const { send, count } = sends(lost());

    expect(await resend(moved, send, () => {})).toEqual(lost());
    expect(count()).toBe(1);
    expect(waits).toEqual([]);
  });
});

describe("a photo stored by a send whose answer was lost", () => {
  const select = { id: "one", fileName: "photo.jpg" } as Added["select"];
  const again = (addedMsAgo: number): UploadResponse => ({ ...answer, earlier: { select, addedMsAgo } });

  test("counts as added when the file is sent again, by the page or by the browser", async () => {
    for (const results of [[lost(), again(0)], [again(0)]]) {
      const { resend } = setup();
      expect(await resend(photo, sends(...results).send, () => {})).toEqual({ status: "added", select });
    }
  });

  test("is a duplicate when it was there before the first send, or no upload of it is known", async () => {
    for (const given of [again(MINUTE), answer]) {
      const { resend } = setup();
      expect(await resend(photo, sends(lost(), given).send, () => {})).toBe(given);
    }
  });

  test("is a duplicate when another file of this or an earlier batch added it", async () => {
    const { resend, newBatch } = setup();
    await resend(photo, sends({ status: "added", select }).send, () => {});

    const second = again(0);
    expect(await resend(photo, sends(second).send, () => {})).toBe(second);
    expect(await newBatch()(photo, sends(second).send, () => {})).toBe(second);
  });
});

describe("uploading through a connection", () => {
  type Sent = { method: string; url: string; headers: Record<string, string>; body: unknown };
  const { XMLHttpRequest: request, setTimeout: set, clearTimeout: clear } = globalThis;
  const timers = new Map<object, () => void>();
  let sent: Sent[];
  let outcomes: ("answer" | "cut" | "refused" | "stalled")[];

  beforeEach(() => {
    sent = [];
    outcomes = [];
    timers.clear();
    globalThis.setTimeout = ((run: () => void) => {
      const timer = {};
      timers.set(timer, run);
      return timer;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer: object) => timers.delete(timer)) as unknown as typeof clearTimeout;
    globalThis.XMLHttpRequest = class extends EventTarget {
      upload = new EventTarget();
      status = 0;
      response: unknown = null;
      responseType = "";
      #request: Sent = { method: "", url: "", headers: {}, body: undefined };
      open(method: string, url: string) {
        Object.assign(this.#request, { method, url });
      }
      setRequestHeader(name: string, value: string) {
        this.#request.headers[name] = value;
      }
      send(body: File) {
        sent.push({ ...this.#request, body });
        const outcome = outcomes.shift() ?? "answer";
        const progress = (loaded: number) =>
          this.upload.dispatchEvent(
            Object.assign(new Event("progress"), { lengthComputable: true, loaded, total: body.size }),
          );
        queueMicrotask(() => {
          if (outcome !== "refused") progress(outcome === "answer" ? body.size : body.size / 2);
          if (outcome === "stalled") return [...timers.values()].at(-1)?.();
          if (outcome === "answer") {
            this.upload.dispatchEvent(new Event("load"));
            this.status = 409;
            this.response = answer;
          }
          this.dispatchEvent(new Event(outcome === "answer" ? "load" : "error"));
          this.dispatchEvent(new Event("loadend"));
        });
      }
      abort() {
        this.dispatchEvent(new Event("abort"));
        this.dispatchEvent(new Event("loadend"));
      }
    } as unknown as typeof XMLHttpRequest;
  });
  afterEach(() => {
    Object.assign(globalThis, { XMLHttpRequest: request, setTimeout: set, clearTimeout: clear });
  });

  const files = ["a", "b", "c", "d"].map((name) => new File([name.repeat(100)], `${name}.jpg`));

  async function run(resend: ReturnType<typeof createResender> | undefined) {
    const log: string[] = [];
    await createBatches(2)(
      files,
      async (file) => {
        const send = () =>
          uploadFile(file, {
            alreadyPosted: true,
            onProgress: (fraction) => log.push(`${file.name} ${fraction}`),
          });
        const result = await (resend?.(file, send, () => log.push(`${file.name} waits`)) ?? send());
        log.push(`${file.name} ${result.status}`);
      },
      () => log.push("end"),
    );
    return log;
  }

  test("with no failure, sends the same requests in the same order and reports the same steps", async () => {
    const { resend, waits } = setup();
    const plain = { log: await run(undefined), sent };
    sent = [];

    expect({ log: await run(resend), sent }).toEqual(plain);
    expect(sent.map(({ url }) => url)).toEqual(
      ["a", "b", "c", "d"].map((name) => `/api/uploads?name=${name}.jpg&alreadyPosted=true`),
    );
    expect(waits).toEqual([]);
  });

  test("sends a stalled upload again", async () => {
    const { resend, waits } = setup();
    outcomes = ["stalled"];

    const log = await run(resend);

    expect(log.filter((line) => line.endsWith("duplicate"))).toHaveLength(4);
    expect(sent.filter(({ body }) => (body as File).name === "a.jpg")).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  test("two files at once share the time limit, and the files after them fail at their first try", async () => {
    const { resend, now } = setup();
    outcomes = Array.from({ length: 500 }, () => "refused");

    const log = await run(resend);

    expect(log.filter((line) => line.endsWith("failed"))).toHaveLength(4);
    expect(now()).toBeLessThan(5.5 * MINUTE);
    expect(sent.slice(-2).map(({ body }) => (body as File).name)).toEqual(["c.jpg", "d.jpg"]);
    for (const name of ["c.jpg", "d.jpg"]) {
      expect(sent.filter(({ body }) => (body as File).name === name)).toHaveLength(1);
    }
  });

  test("a dropped connection holds the batch instead of failing the files after it", async () => {
    const { resend } = setup();
    outcomes = ["cut", "cut", "refused", "refused"];

    const log = await run(resend);

    expect(log.filter((line) => line.endsWith("duplicate"))).toHaveLength(4);
    expect(log.filter((line) => line.endsWith("failed"))).toEqual([]);
    expect(sent.slice(0, 4).map(({ body }) => (body as File).name)).toEqual([
      "a.jpg",
      "b.jpg",
      "a.jpg",
      "b.jpg",
    ]);
  });
});
