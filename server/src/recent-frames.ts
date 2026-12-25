export function createRecentFrames({ maxFrames, maxBytes }: { maxFrames: number; maxBytes: number }) {
  const frames = new Map<string, Buffer>();
  let bytes = 0;

  const drop = (etag: string) => {
    bytes -= frames.get(etag)?.byteLength ?? 0;
    frames.delete(etag);
  };

  const keep = (etag: string, frame: Buffer) => {
    drop(etag);
    frames.set(etag, frame);
    bytes += frame.byteLength;
    for (const oldest of frames.keys()) {
      if (frames.size <= maxFrames && bytes <= maxBytes) break;
      drop(oldest);
    }
  };

  return {
    keep,
    get(etag: string): Buffer | undefined {
      const frame = frames.get(etag);
      if (frame !== undefined) keep(etag, frame);
      return frame;
    },
  };
}
