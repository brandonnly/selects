import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { PostPreview, Select } from "@selects/server";
import type { Root } from "react-dom/client";
import { savedFrameUrl } from "@/lib/frame";

type Props = { onClick?: () => void; onLoad?: () => void; onError?: () => void };

class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = { setProperty: () => {} };
  attributes = new Map<string, string>();
  parentNode: FakeNode | null = null;
  children: FakeNode[] = [];
  text = "";
  constructor(
    readonly nodeName: string,
    readonly ownerDocument: object,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }
  set nodeValue(value: string) {
    this.text = value;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, `${value}`);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  insertBefore(child: FakeNode, next: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
    child.parentNode = this;
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child, null);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  all(name: string): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(child.nodeName === name ? [child] : []),
      ...child.all(name),
    ]);
  }
  get props(): Props {
    const key = Object.keys(this).find((name) => name.startsWith("__reactProps$")) ?? "";
    return (this as unknown as Record<string, Props>)[key] ?? {};
  }
}

const names = ["document", "window"] as const;
const globals = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
let page: FakeNode;
let root: Root;
let PostNow: typeof import("./post-now").PostNow;
let flushSync: typeof import("react-dom").flushSync;

beforeAll(async () => {
  const document = {
    nodeType: 9,
    activeElement: null,
    addEventListener: () => {},
    createElement: (name: string) => new FakeNode(name.toUpperCase(), document),
    createElementNS: (_: string, name: string) => new FakeNode(name.toUpperCase(), document),
    createTextNode: (text: string) => Object.assign(new FakeNode("#text", document), { nodeType: 3, text }),
  };
  const window = Object.assign(new EventTarget(), {
    document,
    location: { origin: "http://selects.invalid" },
    HTMLIFrameElement: class {},
  });
  Object.assign(document, { defaultView: window });
  for (const [name, value] of Object.entries({ document, window }))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  ({ PostNow } = await import("./post-now"));
  ({ flushSync } = await import("react-dom"));
});

type Asked = { url: string; init: RequestInit; answer: (response: Response) => void; drop: () => void };
let frames: Asked[];
let fingerprint: string;
let made: Blob[];
let revoked: string[];
const spies: { mockRestore: () => void }[] = [];

afterAll(() => {
  for (const [name, was] of globals) {
    if (was) Object.defineProperty(globalThis, name, was);
    else Reflect.deleteProperty(globalThis, name);
  }
});

beforeEach(async () => {
  [frames, made, revoked, fingerprint] = [[], [], [], "first"];
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(((
      input: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("/frame?")) {
        const preview = {
          caption: "Fixture caption",
          altText: "",
          hashtagSet: null,
          problems: [],
          dryRun: false,
          instagram: "fake",
          account: null,
          frame: fingerprint,
        } as unknown as PostPreview;
        return Promise.resolve(Response.json(preview));
      }
      return new Promise<Response>((answer, reject) => {
        const drop = () => reject(new TypeError("Failed to fetch"));
        init.signal?.addEventListener("abort", drop);
        frames.push({ url, init, answer, drop });
      });
    }) as typeof fetch),
    spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      made.push(blob as Blob);
      return `blob:${made.length - 1}`;
    }),
    spyOn(URL, "revokeObjectURL").mockImplementation((url) => void revoked.push(url)),
  );
  page = new FakeNode("DIV", document);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(page as unknown as HTMLElement);
});

afterEach(async () => {
  root.unmount();
  await settled();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const settled = () => new Promise<void>((done) => setTimeout(done, 10));
const select = { id: "a", alreadyPosted: false, post: null } as Select;
const show = async (refresh: number) => {
  flushSync(() => root.render(<PostNow select={select} refresh={refresh} onPosted={() => {}} />));
  await settled();
};
const button = (name: string) => page.all("BUTTON").find((node) => node.textContent.startsWith(name));
const press = async (name: string) => {
  button(name)?.props.onClick?.();
  await settled();
};
const canPost = () => {
  const post = button("Post to the fake Instagram");
  return post !== undefined && !post.attributes.has("disabled");
};
const pictures = () =>
  Promise.all(
    page.all("IMG").map((image) => made[Number(image.attributes.get("src")?.replace("blob:", ""))]?.text()),
  );
const says = (role: string) =>
  [...page.all("P"), ...page.all("SPAN")]
    .filter((node) => node.attributes.get("role") === role)
    .map((node) => node.textContent);
const jpeg = (bytes = "frame") => new Response(new Blob([bytes]));
async function answerNewest(response: Response) {
  frames.at(-1)?.answer(response);
  await settled();
}
async function drawn(event: "onLoad" | "onError" = "onLoad") {
  page.all("IMG")[0]?.props[event]?.();
  await settled();
}

test("the confirmation asks the server about the sheet's own frame, and waits for the picture", async () => {
  await show(3);
  await press("Post now");

  expect(frames.map(({ url, init }) => [url, init.cache])).toEqual([[savedFrameUrl("a", 3), "no-cache"]]);
  expect([canPost(), await pictures()]).toEqual([false, []]);
  expect(says("status")).toEqual(["Loading the frame…"]);
  await answerNewest(jpeg("the answer"));
  expect([canPost(), await pictures()]).toEqual([false, ["the answer"]]);
  await drawn();
  expect([canPost(), says("status")]).toEqual([true, [""]]);
});

test.each<[string, () => Promise<void>]>([
  ["a refused frame", () => answerNewest(new Response(null, { status: 404 }))],
  [
    "a dropped connection",
    async () => {
      frames.at(-1)?.drop();
      await settled();
    },
  ],
  [
    "a picture that cannot be drawn",
    async () => {
      await answerNewest(jpeg());
      await drawn("onError");
    },
  ],
])("%s keeps the post back until another try shows it", async (_, fail) => {
  await show(0);
  await press("Post now");
  await fail();
  expect([canPost(), await pictures()]).toEqual([false, []]);
  expect([says("alert"), says("status")]).toEqual([["The frame couldn't be shown."], [""]]);

  await press("Try again");
  expect(frames).toHaveLength(2);
  expect(frames[1]?.init.cache).toBe("no-cache");
  expect([canPost(), await pictures()]).toEqual([false, []]);
  expect([says("alert"), says("status")]).toEqual([[], ["Loading the frame…"]]);
  await answerNewest(jpeg("another try"));
  expect(await pictures()).toEqual(["another try"]);
  await drawn();
  expect([canPost(), says("alert"), says("status")]).toEqual([true, [], [""]]);
});

test("a save while the confirmation is open takes the old picture away and asks again", async () => {
  await show(0);
  await press("Post now");
  await answerNewest(jpeg());
  await drawn();
  expect(canPost()).toBe(true);

  fingerprint = "second";
  await show(1);
  expect(frames.map(({ url }) => url)).toEqual([savedFrameUrl("a", 0), savedFrameUrl("a", 1)]);
  expect([canPost(), await pictures(), revoked]).toEqual([false, [], ["blob:0"]]);
  await answerNewest(jpeg("after the save"));
  await drawn();
  expect([canPost(), await pictures()]).toEqual([true, ["after the save"]]);
});

test("a confirmation cancelled early gives up on its frame", async () => {
  await show(0);
  await press("Post now");
  await press("Cancel");

  expect(frames[0]?.init.signal?.aborted).toBe(true);
  await answerNewest(jpeg());
  expect(made).toEqual([]);
});

test("a frame that finishes arriving after the confirmation was cancelled is not made into a picture", async () => {
  await show(0);
  await press("Post now");
  const body = Promise.withResolvers<Blob>();
  const response = jpeg();
  const reading = spyOn(response, "blob").mockReturnValue(body.promise);
  await answerNewest(response);
  expect(reading).toHaveBeenCalledTimes(1);

  await press("Cancel");
  body.resolve(new Blob(["late"]));
  await settled();
  expect(made).toEqual([]);
});
