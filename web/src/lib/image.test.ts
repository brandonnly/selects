import { expect, test } from "bun:test";
import { dropWhenGone } from "./image";

async function srcAfterCleanup({ removed, complete }: { removed: boolean; complete: boolean }) {
  const image = {
    src: "/thumbnail" as string | undefined,
    isConnected: true,
    complete,
    removeAttribute: () => {
      image.src = undefined;
    },
  };
  dropWhenGone(image as unknown as HTMLImageElement)();
  image.isConnected = !removed;
  await Promise.resolve();
  return image.src;
}

test("drops an unfinished picture that React removes after the cleanup", async () => {
  expect(await srcAfterCleanup({ removed: true, complete: false })).toBeUndefined();
});

test("keeps a finished picture", async () => {
  expect(await srcAfterCleanup({ removed: true, complete: true })).toBe("/thumbnail");
});

test("keeps a picture that is still on the page, as when StrictMode runs the cleanup", async () => {
  expect(await srcAfterCleanup({ removed: false, complete: false })).toBe("/thumbnail");
});
