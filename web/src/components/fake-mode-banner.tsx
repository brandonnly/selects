import { FlaskConical } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/api";

/**
 * Shown on every screen while Selects runs in fake mode: Instagram and the bucket are fakes
 * inside Selects, so nothing is posted for real.
 */
export function FakeModeBanner() {
  const [fake, setFake] = useState(false);

  useEffect(() => {
    let live = true;
    api.publishing
      .get()
      .then(({ data }) => {
        if (live && data) setFake(data.instagram.mode === "fake");
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (!fake) return null;
  return (
    <div
      role="status"
      aria-label="Fake mode: nothing is posted for real"
      className="flex items-center gap-1.5 text-xs text-muted-foreground"
    >
      <FlaskConical aria-hidden className="size-4" />
      <span>
        Fake mode<span className="max-[360px]:hidden"> · Nothing is posted for real</span>
      </span>
    </div>
  );
}
