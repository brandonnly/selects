import { type GridView, viewFrom } from "./grid";

export function followGrid(list: HTMLElement, show: (view: GridView | "all") => void) {
  if (typeof ResizeObserver === "undefined") {
    queueMicrotask(() => show("all"));
    return () => {};
  }
  let shown: GridView | "all" | undefined;
  let printing = false;
  let following = true;

  const look = (known?: GridView) => {
    if (!following) return false;
    const next = printing ? "all" : measure(list, known);
    if (next === undefined || isSame(shown, next)) return false;
    shown = next;
    show(next);
    return true;
  };
  const settle = () => {
    if (look()) look();
  };
  const scroll = () => {
    look(typeof shown === "object" ? shown : undefined);
  };
  const print = ({ type }: Event) => {
    printing = type === "beforeprint";
    settle();
  };

  queueMicrotask(settle);
  const sizes = new ResizeObserver(settle);
  sizes.observe(list);
  sizes.observe(document.body);
  window.addEventListener("scroll", scroll, { passive: true });
  window.addEventListener("resize", settle);
  window.addEventListener("beforeprint", print);
  window.addEventListener("afterprint", print);
  return () => {
    following = false;
    sizes.disconnect();
    window.removeEventListener("scroll", scroll);
    window.removeEventListener("resize", settle);
    window.removeEventListener("beforeprint", print);
    window.removeEventListener("afterprint", print);
  };
}

function measure(list: HTMLElement, known?: GridView) {
  if (list.getClientRects().length === 0) return undefined;
  const { gridTemplateColumns, rowGap } = getComputedStyle(list);
  return viewFrom({
    gridTemplateColumns,
    rowGap,
    boxes: () => Array.from(list.children, (item) => item.getBoundingClientRect()),
    known,
    top: list.getBoundingClientRect().top,
    viewport: window.innerHeight,
  });
}

function isSame(a: GridView | "all" | undefined, b: GridView | "all") {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  return (
    a.columns === b.columns &&
    a.tileHeight === b.tileHeight &&
    a.firstRow === b.firstRow &&
    a.endRow === b.endRow
  );
}
