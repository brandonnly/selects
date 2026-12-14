import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

const PREVIEW_WIDTH = 720;

export function FramePreview({ selectId, version, alt }: { selectId: string; version: number; alt: string }) {
  const url = `/api/selects/${encodeURIComponent(selectId)}/frame?width=${PREVIEW_WIDTH}&v=${version}`;
  const [shown, setShown] = useState<string | undefined>();
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    let live = true;
    setState("loading");
    const image = new Image();
    image.onload = () => {
      if (!live) return;
      setShown(url);
      setState("ready");
    };
    image.onerror = () => {
      if (live) setState("failed");
    };
    image.src = url;
    return () => {
      live = false;
      image.onload = null;
      image.onerror = null;
    };
  }, [url]);

  return (
    <div aria-busy={state === "loading"} className="relative mx-auto aspect-[4/5] w-full max-w-md">
      {shown === undefined ? (
        <img
          src={`/api/selects/${encodeURIComponent(selectId)}/thumbnail`}
          alt=""
          className="size-full object-contain p-6 opacity-60"
        />
      ) : (
        <img
          src={shown}
          alt={alt}
          className={cn("size-full object-contain transition-opacity", state === "loading" && "opacity-70")}
        />
      )}
      {state === "failed" && (
        <p className="absolute inset-x-0 bottom-2 bg-background p-2 text-center text-sm text-destructive">
          Couldn't render the frame.
        </p>
      )}
    </div>
  );
}
