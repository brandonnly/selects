import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { GalleryView, Post, PrivacyZone, Rejection, Select } from "@selects/server";
import { renderToString } from "react-dom/server";
import type { Listed } from "@/lib/library";
import { recentAnswers } from "@/lib/recent-answers";

const onPage = new Map<string, () => void>();
const before = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    location: { origin: "http://selects.invalid" },
    addEventListener: (type: string, listener: () => void) => onPage.set(type, listener),
  },
});
const network = spyOn(globalThis, "fetch");
// A copy of its own: another test file may have loaded the shared one under its own window.
const { api }: typeof import("@/api") = await import(`${import.meta.dir}/../api.ts?recent-answers`);
const { LibraryScreen } = await import("./library");
const { PostedScreen } = await import("./posted");
const { uploadFile } = await import("@/lib/upload");

afterAll(() => {
  network.mockRestore();
  if (before) Object.defineProperty(globalThis, "window", before);
  else Reflect.deleteProperty(globalThis, "window");
});

const select = { id: "a", fileName: "fixture.jpg", alreadyPosted: false, post: null } as Select;
const post = {
  id: "p",
  state: "published",
  mode: "real",
  caption: "Fixture caption",
  altText: "",
  selectIds: ["a"],
  permalink: null,
  createdAt: 0,
  publishedAt: 0,
} as unknown as Post;

const library = recentAnswers.of<{ listed: Listed; zones: PrivacyZone[] }>("library", () => 1);
const posted = recentAnswers.of<{ posts: Post[]; dryRuns: Post[]; gallery: GalleryView | undefined }>(
  "posted",
  () => 1,
);
const shown = () => [
  renderToString(<LibraryScreen />).includes("fixture.jpg"),
  renderToString(<PostedScreen />).includes("Fixture caption"),
];

beforeEach(() => {
  network.mockImplementation((async () => Response.json({})) as unknown as typeof fetch);
  library.keep(library.startRead(), {
    listed: { selects: [select], rejections: [] as Rejection[] },
    zones: [],
  });
  posted.keep(posted.startRead(), { posts: [post], dryRuns: [], gallery: undefined });
  expect(shown()).toEqual([true, true]);
});

const changes: [string, () => Promise<unknown>][] = [
  ["deleting a select", () => api.selects({ id: "a" }).delete()],
  ["editing capture data", () => api.selects({ id: "a" }).capture.put({} as never)],
  ["saving a caption", () => api.selects({ id: "a" }).caption.put({} as never)],
  ["posting now", () => api.selects({ id: "a" }).publish.post({} as never)],
  ["adding a privacy zone", () => api.zones.post({} as never)],
  ["removing a privacy zone", () => api.zones({ id: "z" }).delete()],
  ["adding a rejected file anyway", () => api.rejections({ id: "r" }).accept.post()],
  ["dismissing a rejected file", () => api.rejections({ id: "r" }).delete()],
  ["scanning the inbox", () => api.inbox.scan.post()],
  ["settling a post", () => api.posts({ id: "p" }).resolve.post({ posted: false })],
  ["removing a post from the gallery", () => api.gallery.posts({ id: "p" }).delete()],
  ["turning the gallery on or off", () => api.gallery.put({ enabled: false })],
];

test.each(changes)("%s: neither screen opens with what it kept", async (_, change) => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  network.mockImplementation((() => {
    asked.resolve();
    return answer.promise;
  }) as unknown as typeof fetch);
  const sent = change();
  await asked.promise;
  expect(shown()).toEqual([false, false]);
  answer.resolve(Response.json({}));
  await sent;
  expect(shown()).toEqual([false, false]);
});

test("an upload: neither screen opens with what it kept, from its start", async () => {
  const listeners = new Map<string, () => void>();
  const real = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class {
    upload = { addEventListener() {} };
    response = { status: "duplicate", message: "Already added." };
    open() {}
    setRequestHeader() {}
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, listener);
    }
    send() {}
  } as unknown as typeof XMLHttpRequest;
  try {
    const sent = uploadFile(new File([], "fixture.jpg"), { alreadyPosted: true, onProgress() {} });
    expect(shown()).toEqual([false, false]);
    library.keep(library.startRead(), { listed: { selects: [select], rejections: [] }, zones: [] });
    expect(shown()).toEqual([false, false]);
    listeners.get("loadend")?.();
    listeners.get("load")?.();
    await sent;
    expect(shown()).toEqual([false, false]);
  } finally {
    globalThis.XMLHttpRequest = real;
  }
});

test("a read keeps both, and one answered with a 401 drops both", async () => {
  await api.selects.get();
  expect(shown()).toEqual([true, true]);
  network.mockImplementation((async () =>
    Response.json({ error: "Unauthorized" }, { status: 401 })) as unknown as typeof fetch);
  await api.schedule.get();
  expect(shown()).toEqual([false, false]);
});

test("the page going away drops both, so coming back to it asks first", () => {
  onPage.get("pagehide")?.();
  expect(shown()).toEqual([false, false]);
});
