import { expect, test } from "bun:test";
import { keepUnchanged } from "./unchanged";

const answer = (body: string, { status = 200, path = "/api/queue" } = {}) =>
  Object.defineProperty(new Response(body, { status }), "url", { value: `http://selects.invalid${path}` });

test("the same body gives the same object, and any other body a new one", async () => {
  const read = keepUnchanged("/api/queue");
  const first = await read(answer('{"queue":["a"]}'));
  expect(first).toEqual({ queue: ["a"] });
  expect(await read(answer('{"queue":["a"]}'))).toBe(first);
  const changed = await read(answer('{"queue":["b"]}'));
  expect(changed).toEqual({ queue: ["b"] });
  const back = await read(answer('{"queue":["a"]}'));
  expect(back).toEqual({ queue: ["a"] });
});

test("a refusal and any other path are left to the API client, and forget nothing", async () => {
  const read = keepUnchanged("/api/queue");
  const first = await read(answer('{"queue":[]}'));
  expect(await read(answer('{"queue":[]}', { status: 500 }))).toBeUndefined();
  expect(await read(answer('{"queue":[]}', { path: "/api/schedule" }))).toBeUndefined();
  expect(await read(answer('{"queue":[]}'))).toBe(first);
});

test("an answer cut short is an error, and the next whole one is shown", async () => {
  const read = keepUnchanged("/api/queue");
  const first = await read(answer('{"queue":["a"]}'));
  expect(read(answer('{"queue":["a"'))).rejects.toThrow();
  expect(await read(answer('{"queue":["a"]}'))).toBe(first);
});
