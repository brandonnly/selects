import { useState } from "react";
import { cn } from "@/lib/utils";

const PREVIEW_WIDTH = 720;

export function FramePreview({ selectId, version, alt }: { selectId: string; version: number; alt: string }) {
  const url = `/api/selects/${encodeURIComponent(selectId)}/frame?width=${PREVIEW_WIDTH}&v=${version}`;
  const [loaded, setLoaded] = useState<string | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const current = loaded === url;
  const loading = !current && failed !== url;

  return (
    <div aria-busy={loading} className="relative mx-auto aspect-[4/5] w-full max-w-md">
      {loaded === undefined && (
        <img
          src={`/api/selects/${encodeURIComponent(selectId)}/thumbnail`}
          alt={failed === url ? alt : ""}
          className="absolute inset-0 size-full object-contain p-6 opacity-60"
        />
      )}
      {loaded !== undefined && !current && (
        <img
          key={loaded}
          src={loaded}
          alt={alt}
          className={cn("absolute inset-0 size-full object-contain", loading && "opacity-70")}
        />
      )}
      {failed !== url && (
        <img
          key={url}
          src={url}
          alt={current ? alt : ""}
          onLoad={() => setLoaded(url)}
          onError={() => setFailed(url)}
          className={cn("relative size-full object-contain", !current && "opacity-0")}
        />
      )}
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
