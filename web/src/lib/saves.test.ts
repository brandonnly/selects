import { describe, expect, test } from "bun:test";
import { createFreshness, track } from "./freshness";
import { createSaves } from "./saves";

/** Saves whose requests are answered by hand, sent through a freshness as the queue screen does. */
function setup() {
  const saves = createSaves();
  const fresh = createFreshness();
  const sent: string[] = [];
  const shown: string[] = [];
  const requests: ReturnType<typeof Promise.withResolvers<string>>[] = [];
  return {
    saves,
    fresh,
    sent,
    shown,
    save: (name: string) =>
      saves.save(
        () =>
          track(fresh, () => {
            sent.push(name);
            const request = Promise.withResolvers<string>();
            requests.push(request);
            return request.promise;
          }),
        ({ answer }) => shown.push(answer),
        () => shown.push("failed"),
      ),
    answer: (index: number) => requests[index]?.resolve(`answer to ${sent[index]}`),
    fail: (index: number) => requests[index]?.reject(new Error("offline")),
  };
}

/** Lets every step that waits on no request run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("saves", () => {
  test("of the changes made during a save, only the last is sent", async () => {
    const { saves, sent, shown, save, answer } = setup();
    save("a");
    await settle();
    for (const name of ["b", "c", "d"]) save(name);
    const last = save("e");
    await settle();
    expect(sent).toEqual(["a"]);
    answer(0);
    await settle();
    expect(sent).toEqual(["a", "e"]);
    expect(shown).toEqual([]);
    answer(1);
    await last;
    expect(shown).toEqual(["answer to e"]);
    expect(saves.started()).toBe(5);
  });

  test("changes with time between them are all sent", async () => {
    const { sent, shown, save, answer } = setup();
    for (const [index, name] of ["a", "b", "c"].entries()) {
      const saved = save(name);
      await settle();
      answer(index);
      await saved;
    }
    expect(sent).toEqual(["a", "b", "c"]);
    expect(shown).toEqual(["answer to a", "answer to b", "answer to c"]);
  });

  test("a save that is not sent never counts as a change on its way", async () => {
    const { fresh, save, answer } = setup();
    save("a");
    await settle();
    save("b");
    const last = save("c");
    answer(0);
    await settle();
    answer(1);
    await last;
    expect(fresh.readIsFresh(fresh.startRead())).toBe(true);
    // Two changes went through it, so the next is the third.
    expect(fresh.startWrite()).toBe(3);
  });

  test("saves are waiting until the last is over, and never none in between", async () => {
    const { saves, save, answer, fail } = setup();
    const counts: number[] = [];
    const over = (saved: Promise<void>) => saved.then(() => counts.push(saves.waiting()));
    const all = [over(save("a"))];
    await settle();
    for (const name of ["b", "c", "d"]) all.push(over(save(name)));
    expect(saves.waiting()).toBe(4);
    fail(0);
    await settle();
    expect(saves.waiting()).toBe(1);
    answer(1);
    await Promise.all(all);
    expect(counts.slice(0, -1).every((count) => count > 0)).toBe(true);
    expect(saves.waiting()).toBe(0);
  });

  test("a save that fails in the middle does not stop the next, and is not shown", async () => {
    const { sent, shown, save, answer, fail } = setup();
    save("a");
    await settle();
    save("b");
    const last = save("c");
    fail(0);
    await settle();
    expect(sent).toEqual(["a", "c"]);
    answer(1);
    await last;
    expect(shown).toEqual(["answer to c"]);
  });

  test("the last save's failure is shown, and the next save still goes out", async () => {
    const { saves, sent, shown, save, answer, fail } = setup();
    save("a");
    await settle();
    save("b");
    const last = save("c");
    answer(0);
    await settle();
    fail(1);
    await last;
    expect(shown).toEqual(["failed"]);
    expect(saves.waiting()).toBe(0);
    const next = save("d");
    await settle();
    answer(2);
    await next;
    expect(sent).toEqual(["a", "c", "d"]);
    expect(shown).toEqual(["failed", "answer to d"]);
  });

  test("a read asked for with no save on its way runs at once", async () => {
    const { saves, save, answer } = setup();
    let reads = 0;
    saves.whenOver(() => reads++);
    expect(reads).toBe(1);
    const saved = save("a");
    await settle();
    answer(0);
    await saved;
    expect(reads).toBe(1);
  });

  test("reads asked for during saves run once, after the last of them", async () => {
    const { saves, save, answer } = setup();
    const waiting: number[] = [];
    const read = () => waiting.push(saves.waiting());
    save("a");
    await settle();
    saves.whenOver(read);
    const last = save("b");
    answer(0);
    await settle();
    saves.whenOver(read);
    expect(waiting).toEqual([]);
    answer(1);
    await last;
    expect(waiting).toEqual([0]);
  });

  test("a read asked for by a save's answer runs once that save is over", async () => {
    const { saves } = setup();
    const waiting: number[] = [];
    await saves.save(
      async () => "a",
      () => saves.whenOver(() => waiting.push(saves.waiting())),
      () => {},
    );
    expect(waiting).toEqual([0]);
  });

  test("a read asked for during a save that fails still runs", async () => {
    const { saves, shown, save, fail } = setup();
    const saved = save("a");
    await settle();
    saves.whenOver(() => shown.push("read"));
    fail(0);
    await saved;
    expect(shown).toEqual(["failed", "read"]);
  });
});
