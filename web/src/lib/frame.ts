import type { FramePreviewQuery, FrameSettings } from "@selects/server";

const SAVED_FRAME_WIDTH = 720;

export function savedFrameUrl(selectId: string, version: number): string {
  return `/api/selects/${encodeURIComponent(selectId)}/frame?width=${SAVED_FRAME_WIDTH}&v=${version}`;
}

export async function checkedFrame(url: string, signal: AbortSignal): Promise<Blob> {
  const answer = await fetch(url, { cache: "no-cache", signal });
  if (!answer.ok) throw new Error("The frame could not be loaded");
  return answer.blob();
}

/**
 * The address of a select's frame rendered with `settings`, saved or not, at `width` pixels
 * wide. The server renders it with the same renderer that produces the post.
 */
export function previewUrl(selectId: string, settings: FrameSettings, width: number): string {
  const query = {
    width,
    border: settings.border,
    color: settings.color,
    typeface: settings.typeface,
    fields: Object.entries(settings.fields)
      .filter(([, shown]) => shown)
      .map(([field]) => field)
      .join(","),
    coordinateFormat: settings.coordinateFormat,
  } satisfies Required<FramePreviewQuery>;
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  return `/api/selects/${encodeURIComponent(selectId)}/frame?${params}`;
}

export function loadImage(url: string, onLoad: () => void, onError: () => void): () => void {
  const image = new Image();
  image.onload = onLoad;
  image.onerror = onError;
  image.src = url;
  return () => {
    image.onload = null;
    image.onerror = null;
    // Without this the browser finishes a request nobody wants, and the server renders it.
    image.src = "";
  };
}

/** Calls `run` once the calls have stopped for `ms`, with the last call's arguments. */
export function debounce<Args extends unknown[]>(run: (...args: Args) => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounced = (...args: Args) => {
    clearTimeout(timer);
    timer = setTimeout(() => run(...args), ms);
  };
  debounced.cancel = () => clearTimeout(timer);
  return debounced;
}
