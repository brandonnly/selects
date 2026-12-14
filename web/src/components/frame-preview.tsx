import { useState } from "react";
import { cn } from "@/lib/utils";

const PREVIEW_WIDTH = 720;

export function FramePreview({ selectId, version, alt }: { selectId: string; version: number; alt: string }) {
  const url = `/api/selects/${encodeURIComponent(selectId)}/frame?width=${PREVIEW_WIDTH}&v=${version}`;
  const [loaded, setLoaded] = useState<string | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const shownOnce = loaded !== undefined;
  const loading = loaded !== url && failed !== url;

  return (
    <div aria-busy={loading} className="relative mx-auto aspect-[4/5] w-full max-w-md">
      {!shownOnce && (
        <img
          src={`/api/selects/${encodeURIComponent(selectId)}/thumbnail`}
          alt={failed === url ? alt : ""}
          className="absolute inset-0 size-full object-contain p-6 opacity-60"
        />
      )}
      <img
        src={url}
        alt={alt}
        onLoad={() => setLoaded(url)}
        onError={() => setFailed(url)}
        className={cn(
          "relative size-full object-contain transition-opacity",
          !shownOnce ? "opacity-0" : loading && "opacity-70",
        )}
      />
      {failed === url && (
        <p
          role="alert"
          className="absolute inset-x-0 bottom-2 bg-background p-2 text-center text-sm text-destructive"
        >
          Couldn't render the frame.
        </p>
      )}
    </div>
  );
}
