import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

const before = Object.getOwnPropertyDescriptor(globalThis, "window");
const network = spyOn(globalThis, "fetch");
let api: typeof import("./api").api;

beforeAll(async () => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), { location: { origin: "http://selects.invalid" } }),
  });
  // A copy of its own, so a test that watches the client being loaded still can.
  ({ api } = await import(`${import.meta.dir}/api.ts?dates`));
});
afterAll(() => {
  network.mockRestore();
  if (before) Object.defineProperty(globalThis, "window", before);
  else Reflect.deleteProperty(globalThis, "window");
});

const answerWith = (body: unknown, status = 200) =>
  network.mockImplementation((async () => Response.json(body, { status })) as unknown as typeof fetch);

const DATES = ["2024-05-01", "01/05/2024", "2024 5 1", "2024-05-01T12:00:00.000Z", "2024-05-01 9:30 AM"];

test.each(DATES)("text that reads as a date stays text: %s", async (text) => {
  const caption = {
    own: { caption: text, altText: text },
    fromTemplate: { caption: text, altText: text, hashtagSet: text },
  };
  answerWith(caption);
  expect((await api.selects({ id: "a" }).caption.get()).data).toEqual(caption as never);

  const selects = [{ id: "a", fileName: text, camera: text, lens: text, addedAt: text }];
  answerWith(selects);
  expect((await api.selects.get()).data).toEqual(selects as never);

  const refusal = { problems: [text] };
  answerWith(refusal, 422);
  expect((await api.captions.put({} as never)).error?.value).toEqual(refusal as never);
});
