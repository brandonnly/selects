import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { fakePage } from "@/fake-page";
import { lazyCode, PromptSuspense } from "./prompt-suspense";

let page: Awaited<ReturnType<typeof fakePage>>;
beforeEach(async () => {
  page = await fakePage();
});
afterEach(() => page.close());

const Arrived = () => <p>Arrived</p>;
const shows = (text: string) => page.turns(() => page.text().includes(text));

function open(load: () => Promise<{ default: typeof Arrived }>) {
  const Code = lazyCode(load);
  page.render(
    <PromptSuspense fallback="Loading…">
      <Code />
    </PromptSuspense>,
  );
}

test("says it is loading for as long as the code is on its way, then shows it without a hold", async () => {
  const code = Promise.withResolvers<{ default: typeof Arrived }>();
  open(() => code.promise);
  await page.turns();
  expect(page.text()).toBe("Loading…");
  code.resolve({ default: Arrived });
  await shows("Arrived");
  expect(page.text()).toBe("Arrived");
});

test("code that fails to load is still an error of the page", async () => {
  const failure = new Error("Failed to fetch dynamically imported module");
  open(() => Promise.reject(failure));
  for (let wait = 0; wait < 100 && page.errors.length === 0; wait++)
    await new Promise((next) => setTimeout(next, 20));
  expect(page.errors).toEqual([failure]);
});

test("nothing in the app uses React's own fallback, which it holds for 300 ms", async () => {
  const src = join(import.meta.dir, "..");
  const direct: string[] = [];
  for await (const file of new Bun.Glob("**/*.tsx").scan(src)) {
    if (file.endsWith(".test.tsx") || file.endsWith("prompt-suspense.tsx")) continue;
    const text = await Bun.file(join(src, file)).text();
    if (/\b(lazy|Suspense)\b[^;]*from "react"/.test(text)) direct.push(file);
  }
  expect(direct).toEqual([]);
});
