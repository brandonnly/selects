import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Root } from "react-dom/client";
import { normal, type OwnText } from "@/lib/own-text";

/** Enough of a page for React to draw the editor on and for a test to read it. */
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
  all(name: string): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(child.nodeName === name ? [child] : []),
      ...child.all(name),
    ]);
  }
  /** What React was given for it, handlers included. */
  get props(): Record<string, unknown> {
    const key = Object.keys(this).find((name) => name.startsWith("__reactProps$")) ?? "";
    return (this as unknown as Record<string, Record<string, unknown>>)[key] ?? {};
  }
}

const names = ["document", "window"] as const;
const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
let SelectCaption: typeof import("./select-caption").SelectCaption;
let createRoot: typeof import("react-dom/client").createRoot;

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
  ({ SelectCaption } = await import("./select-caption"));
  ({ createRoot } = await import("react-dom/client"));
});
afterAll(() => {
  for (const [name, was] of before) {
    if (was) Object.defineProperty(globalThis, name, was);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const AGAIN = "Check it, then save it again.";
const PIER: OwnText = { caption: "The pier.", altText: "A pier." };

type Asked = {
  method: string;
  body: unknown;
  /** The text the server has once it has done this: a save's own, tidied, or for a load what it had. */
  own: OwnText;
  answer: (response: Response) => void;
  drop: () => void;
};
/** Loads and saves of the caption, in the order they were asked for, answered by hand. */
let asked: Asked[];
let page: FakeNode;
let root: Root;
let fetching: { mockRestore: () => void };

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0));
};
/** Draws the editor; another `refresh` is another save of the select's capture data. */
const draw = async (refresh: number) => {
  root.render(<SelectCaption selectId="s1" refresh={refresh} onSaved={() => {}} />);
  await settle();
};
/** Answers a request with its text, and whether the location is published. */
const reply = async (index: number, published: boolean, problems = published ? [] : [AGAIN]) => {
  const built = { caption: "From the template", altText: "From the template", hashtagSet: null };
  const answer = {
    own: asked[index]?.own,
    caption: built,
    fromTemplate: built,
    limits: { characters: 2200, hashtags: 30, mentions: 20, altTextCharacters: 1000 },
    location: { published, problems, checkAgain: AGAIN },
  };
  asked[index]?.answer(Response.json(answer));
  await settle();
};
const call = (node: FakeNode | undefined, handler: string, event?: object) => {
  const handle = node?.props[handler];
  if (typeof handle !== "function") throw new Error(`Nothing on the page has ${handler}`);
  handle(event);
};
const type = async (box: "caption" | "altText", value: string) => {
  call(page.all("TEXTAREA")[box === "caption" ? 0 : 1], "onChange", { currentTarget: { value } });
  await settle();
};
const texts = () => page.all("TEXTAREA").map((box) => box.props.value);
const button = () => page.all("BUTTON").find((node) => /Save caption|Saving/.test(node.textContent));
const pressSave = async () => {
  call(button(), "onClick");
  await settle();
};
const shown = () => ({
  warned: page.textContent.includes(AGAIN),
  canSave: button()?.props.disabled === false,
  asked: asked.map(({ method }) => method),
});

beforeEach(() => {
  asked = [];
  let stored = PIER;
  fetching = spyOn(globalThis, "fetch").mockImplementation(((
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/captions/check")) return Promise.resolve(Response.json(null));
    const method = init.method ?? "GET";
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    if (method === "PUT") stored = normal(body);
    return new Promise<Response>((resolve, reject) => {
      asked.push({
        method,
        body,
        own: stored,
        answer: resolve,
        drop: () => reject(new TypeError("Failed to fetch")),
      });
    });
  }) as typeof fetch);
  page = new FakeNode("DIV", document);
  root = createRoot(page as unknown as HTMLElement);
});
afterEach(async () => {
  root.unmount();
  await settle();
  fetching.mockRestore();
});

test("the warning stays when a save from before the location was hidden is answered after the reload", async () => {
  await draw(0);
  await reply(0, true);
  expect(shown()).toEqual({ warned: false, canSave: false, asked: ["GET"] });
  await type("caption", " The pier, at noon. ");
  await type("altText", "A pier at noon.");
  await pressSave();
  const edited = { caption: "The pier, at noon.", altText: "A pier at noon." };
  expect(asked[1]?.body).toEqual({ ...edited, locationPublished: true });

  // Hidden while the save is on its way: the reload is answered first.
  await draw(1);
  await reply(2, false);
  expect(shown().warned).toBe(true);
  await reply(1, true);
  // The older answer is not taken for how things are: the editor asks again, warning meanwhile.
  expect(shown()).toMatchObject({ warned: true, asked: ["GET", "PUT", "GET", "GET"] });
  await reply(3, false);
  expect(shown()).toMatchObject({ warned: true, canSave: true });
  expect(texts()).toEqual([edited.caption, edited.altText]);

  // Saving with the warning on screen is what confirms it, and takes it away.
  await pressSave();
  expect(asked[4]?.body).toEqual({ ...edited, locationPublished: false });
  await reply(4, false, []);
  expect(shown()).toMatchObject({ warned: false, canSave: false });
  expect(texts()).toEqual([edited.caption, edited.altText]);
});

test("the warning stays when an older load, from while the location was published, is answered last", async () => {
  await draw(0);
  await reply(0, true);
  // Shown and then hidden, each reloading the caption.
  await draw(1);
  await draw(2);
  await reply(2, false);
  expect(shown()).toMatchObject({ warned: true, canSave: true });
  await reply(1, true);
  expect(shown()).toEqual({ warned: true, canSave: true, asked: ["GET", "GET", "GET"] });
});

test("a load that a save overtook is asked for again, whether it is answered, fails or is cut off", async () => {
  await draw(0);
  await reply(0, false);
  for (const overtaken of ["answered", "failed", "cut off"] as const) {
    const load = asked.length;
    await draw(load);
    await type("caption", `The pier, ${overtaken}.`);
    await type("altText", `A pier, ${overtaken}.`);
    await pressSave();
    // Typed while the save is on its way: kept, and not saved yet.
    await type("altText", `A pier, ${overtaken}, at noon.`);
    const save = load + 1;
    if (overtaken === "answered") await reply(load, true);
    else if (overtaken === "cut off")
      asked[load]?.answer(new Response("{", { headers: { "content-type": "application/json" } }));
    else asked[load]?.drop();
    await settle();
    expect(asked.map(({ method }) => method).slice(load)).toEqual(["GET", "PUT", "GET"]);
    expect(page.textContent).not.toContain("Couldn't load the caption.");
    expect(shown().warned).toBe(true);
    // The save says it is confirmed, and the newest load that the location was hidden again since.
    await reply(save, false, []);
    const newest = asked.length - 1;
    await reply(newest, false);
    expect(shown()).toMatchObject({ warned: true, canSave: true });
    expect(asked[newest]?.own).toEqual({
      caption: `The pier, ${overtaken}.`,
      altText: `A pier, ${overtaken}.`,
    });
    expect(texts()).toEqual([`The pier, ${overtaken}.`, `A pier, ${overtaken}, at noon.`]);
  }
});
