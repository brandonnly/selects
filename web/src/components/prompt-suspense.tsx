import { lazy, type ReactNode, Suspense, useEffect, useReducer } from "react";

let newest: Promise<unknown> | undefined;

export const lazyCode: typeof lazy = (load) =>
  lazy(() => {
    const code = load();
    newest = code;
    return code;
  });

/** React holds what follows a fallback back for 300 ms, but not an update: this makes one on arrival. */
export function PromptSuspense({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const [, redraw] = useReducer((times: number) => times + 1, 0);
  return (
    <Suspense
      fallback={
        <>
          <OnArrival run={redraw} />
          {fallback}
        </>
      }
    >
      {children}
    </Suspense>
  );
}

function OnArrival({ run }: { run: () => void }) {
  useEffect(() => {
    newest?.then(run, () => {});
  }, [run]);
  return null;
}
