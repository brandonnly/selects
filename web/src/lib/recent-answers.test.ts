import { describe, expect, test } from "bun:test";
import { createRecentAnswers } from "./recent-answers";

const MINUTE = 60_000;

function setup() {
  const clock = { now: Date.UTC(2024, 4, 1) };
  const answers = createRecentAnswers(() => clock.now);
  const library = answers.of<string>("library", () => 1);
  const posted = answers.of<string>("posted", () => 1);
  const keepBoth = () => {
    library.keep(library.startRead(), "library");
    posted.keep(posted.startRead(), "posted");
  };
  const held = () => [library.last(), posted.last()];
  const request = (method: string | undefined, path: string, status = 200) =>
    answers.watch(async () => new Response(null, { status }))(`http://selects.invalid${path}`, { method });
  return { clock, answers, library, posted, keepBoth, held, request };
}

describe("recent answers", () => {
  test("each screen gets its own last answer back", () => {
    const { keepBoth, held, library } = setup();
    expect(held()).toEqual([undefined, undefined]);
    keepBoth();
    expect(held()).toEqual(["library", "posted"]);
    library.keep(library.startRead(), "newer");
    expect(held()).toEqual(["newer", "posted"]);
  });

  test.each(["POST", "PUT", "PATCH", "DELETE", "put"])("a %s drops every answer", async (method) => {
    const { keepBoth, held, request } = setup();
    keepBoth();
    await request(method, "/api/selects/a");
    expect(held()).toEqual([undefined, undefined]);
  });

  test("a change that is refused or never answered drops them too: it may have been made", async () => {
    const { answers, keepBoth, held, request } = setup();
    keepBoth();
    await request("DELETE", "/api/selects/a", 409);
    expect(held()).toEqual([undefined, undefined]);
    keepBoth();
    const cut = answers.watch(() => Promise.reject(new Error("offline")));
    await expect(cut("/api/selects/a", { method: "DELETE" })).rejects.toThrow("offline");
    expect(held()).toEqual([undefined, undefined]);
    keepBoth();
    expect(held()).toEqual(["library", "posted"]);
  });

  test("reads and caption previews keep them", async () => {
    const { keepBoth, held, request } = setup();
    keepBoth();
    await request(undefined, "/api/selects");
    await request("GET", "/api/selects/a/publish");
    await request("POST", "/api/captions/check");
    await request("POST", "/api/captions/preview");
    expect(held()).toEqual(["library", "posted"]);
    await request("PUT", "/api/captions");
    expect(held()).toEqual([undefined, undefined]);
  });

  test("an answer asked for before a change ended is never kept", async () => {
    const { answers, library } = setup();
    const before = library.startRead();
    let finish = () => {};
    const change = answers.asChange(() => new Promise<void>((resolve) => (finish = resolve)));
    const during = library.startRead();
    library.keep(before, "before");
    library.keep(during, "during");
    expect(library.last()).toBeUndefined();
    finish();
    await change;
    library.keep(before, "before");
    library.keep(during, "during");
    expect(library.last()).toBeUndefined();
    library.keep(library.startRead(), "after");
    expect(library.last()).toBe("after");
  });

  test("an older answer that arrives late does not replace a newer one", () => {
    const { library } = setup();
    const older = library.startRead();
    library.keep(library.startRead(), "newer");
    library.keep(older, "older");
    expect(library.last()).toBe("newer");
  });

  test("a list of more than 500 is not kept, nor the shorter one before it", () => {
    const list = setup().answers.of<number[]>("list", (items) => items.length);
    const items = Array.from({ length: 501 }, (_, index) => index);
    list.keep(list.startRead(), items.slice(1));
    expect(list.last()).toHaveLength(500);
    list.keep(list.startRead(), items);
    expect(list.last()).toBeUndefined();
  });

  test("an answer that the session ended drops every answer, and those still on their way", async () => {
    const { keepBoth, held, library, request } = setup();
    keepBoth();
    const read = library.startRead();
    await request("GET", "/api/posts", 401);
    library.keep(read, "late");
    expect(held()).toEqual([undefined, undefined]);
  });

  test("an answer is shown for ten minutes, and not when the clock was set back", () => {
    const { clock, keepBoth, held } = setup();
    keepBoth();
    clock.now += 10 * MINUTE;
    expect(held()).toEqual(["library", "posted"]);
    clock.now += 1;
    expect(held()).toEqual([undefined, undefined]);
    keepBoth();
    clock.now -= MINUTE;
    expect(held()).toEqual([undefined, undefined]);
  });
});
