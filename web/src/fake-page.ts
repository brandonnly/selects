import type { ReactNode } from "react";

class FakeNode {
  nodeType = 1;
  style = { setProperty() {} };
  parentNode: FakeNode | null = null;
  children: FakeNode[] = [];
  own = "";
  constructor(
    readonly nodeName: string,
    readonly ownerDocument: object,
    readonly namespaceURI = "http://www.w3.org/1999/xhtml",
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get textContent(): string {
    return this.own + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.children = [];
    this.own = text;
  }
  get nodeValue() {
    return this.own;
  }
  set nodeValue(text: string) {
    this.own = text;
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
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
}

/** Just enough of a page for React to draw text into, and to take turns without any time passing. */
export async function fakePage() {
  const names = ["document", "window"] as const;
  const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const document = {
    nodeType: 9,
    activeElement: null,
    addEventListener() {},
    createElement: (name: string) => new FakeNode(name.toUpperCase(), document),
    createElementNS: (namespace: string, name: string) => new FakeNode(name, document, namespace),
    createTextNode: (text: string) =>
      Object.assign(new FakeNode("#text", document), { nodeType: 3, own: text }),
  };
  const window = Object.assign(new EventTarget(), {
    document,
    location: { origin: "http://selects.invalid" },
    scrollTo() {},
    HTMLIFrameElement: class {},
  });
  Object.assign(document, { defaultView: window });
  for (const [name, value] of Object.entries({ document, window }))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

  const { createRoot } = await import("react-dom/client");
  const page = new FakeNode("DIV", document);
  const errors: unknown[] = [];
  const root = createRoot(page as unknown as HTMLElement, {
    onUncaughtError: (error) => errors.push(error),
  });
  const turns = async (until: () => boolean = () => false) => {
    for (let turn = 0; turn < 100 && !until(); turn++) await new Promise((next) => setImmediate(next));
  };
  return {
    errors,
    text: () => page.textContent,
    render: (node: ReactNode) => root.render(node),
    turns,
    async close() {
      root.unmount();
      await turns();
      for (const [name, was] of before) {
        if (was) Object.defineProperty(globalThis, name, was);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}
