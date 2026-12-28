import { afterEach, beforeEach, expect, test } from "bun:test";
import { fakePage } from "@/fake-page";
import { useSettled } from "./autosave";

const NEVER_IN_THIS_TEST_MS = 60_000;

let page: Awaited<ReturnType<typeof fakePage>>;
beforeEach(async () => {
  page = await fakePage();
});
afterEach(() => page.close());

function Settled({ value, ms }: { value: string | undefined; ms: number }) {
  return <p>{`${useSettled(value, ms)}`}</p>;
}
const show = async (value: string | undefined, ms: number) => {
  page.render(<Settled value={value} ms={ms} />);
  await page.turns();
  return page.text();
};

test("what a screen loads settles at once, and an edit after it waits", async () => {
  expect(await show(undefined, NEVER_IN_THIS_TEST_MS)).toBe("undefined");
  expect(await show("loaded", NEVER_IN_THIS_TEST_MS)).toBe("loaded");
  expect(await show("edited", NEVER_IN_THIS_TEST_MS)).toBe("loaded");
});

test("only the first value settles at once: one that comes back after undefined waits", async () => {
  await show("loaded", 1);
  await show(undefined, 1);
  await new Promise((done) => setTimeout(done, 50));
  await page.turns();
  expect(page.text()).toBe("undefined");
  expect(await show("back", NEVER_IN_THIS_TEST_MS)).toBe("undefined");
});

test("an edit settles once it has stayed still", async () => {
  await show("loaded", 1);
  await show("edited", 1);
  await new Promise((done) => setTimeout(done, 50));
  await page.turns();
  expect(page.text()).toBe("edited");
});
