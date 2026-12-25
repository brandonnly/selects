import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FrameSettings } from "@selects/server";
import { debounce, loadImage, previewUrl } from "./frame";

const settings: FrameSettings = {
  border: 96,
  color: "dark",
  typeface: "space-mono",
  fields: {
    camera: true,
    lens: false,
    focalLength: true,
    shutter: true,
    aperture: false,
    iso: true,
    coordinates: true,
    date: false,
  },
  coordinateFormat: "decimal",
};

describe("previewUrl", () => {
  test("asks for the select's frame at the given width with every setting spelled out", () => {
    const url = new URL(previewUrl("abc-123", settings, 600), "http://selects.test");

    expect(url.pathname).toBe("/api/selects/abc-123/frame");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      width: "600",
      border: "96",
      color: "dark",
      typeface: "space-mono",
      fields: "camera,focalLength,shutter,iso,coordinates",
      coordinateFormat: "decimal",
    });
  });

  test("sends an empty field list when every field is off", () => {
    const none = Object.fromEntries(Object.keys(settings.fields).map((f) => [f, false]));
    const url = new URL(
      previewUrl("abc", { ...settings, fields: none as FrameSettings["fields"] }, 600),
      "http://selects.test",
    );

    expect(url.searchParams.get("fields")).toBe("");
  });
});

describe("loadImage", () => {
  class FakeImage {
    src = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      images.push(this);
    }
  }
  const images: FakeImage[] = [];
  const before = globalThis.Image;
  beforeEach(() => {
    images.length = 0;
    globalThis.Image = FakeImage as unknown as typeof Image;
  });
  afterEach(() => {
    globalThis.Image = before;
  });

  test("tells when the picture has loaded or failed", () => {
    const told: string[] = [];
    loadImage(
      "/a",
      () => told.push("loaded"),
      () => told.push("failed"),
    );

    expect(images[0]?.src).toBe("/a");
    images[0]?.onload?.();
    images[0]?.onerror?.();
    expect(told).toEqual(["loaded", "failed"]);
  });

  test("given up on, drops the request and tells nothing", () => {
    const cancel = loadImage(
      "/a",
      () => {},
      () => {},
    );
    cancel();

    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ src: "", onload: null, onerror: null });
  });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("debounce", () => {
  test("runs once, with the last arguments, after the calls stop", async () => {
    const calls: number[] = [];
    const debounced = debounce((value: number) => calls.push(value), 30);

    debounced(1);
    await wait(10);
    debounced(2);
    await wait(10);
    debounced(3);
    expect(calls).toEqual([]);

    await wait(60);
    expect(calls).toEqual([3]);
  });

  test("runs again for calls after a quiet period", async () => {
    const calls: number[] = [];
    const debounced = debounce((value: number) => calls.push(value), 20);

    debounced(1);
    await wait(50);
    debounced(2);
    await wait(50);

    expect(calls).toEqual([1, 2]);
  });

  test("a cancelled call never runs", async () => {
    const calls: number[] = [];
    const debounced = debounce((value: number) => calls.push(value), 20);

    debounced(1);
    debounced.cancel();
    await wait(50);

    expect(calls).toEqual([]);
  });
});
