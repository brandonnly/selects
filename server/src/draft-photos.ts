export function createDraftPhotos({ maxBytes, idleMs }: { maxBytes: number; idleMs: number }) {
  type Kept = { photo: Promise<Buffer>; bytes: number; expiry: ReturnType<typeof setTimeout> };
  const kept = new Map<string, Kept>();
  let total = 0;

  function drop(key: string, entry: Kept) {
    if (kept.get(key) !== entry) return;
    kept.delete(key);
    clearTimeout(entry.expiry);
    total -= entry.bytes;
  }

  return {
    bytes: () => total,

    get(key: string, bytes: number, decode: () => Promise<Buffer>): Promise<Buffer> {
      const found = kept.get(key);
      if (found !== undefined) {
        kept.delete(key);
        kept.set(key, found);
        found.expiry.refresh();
        return found.photo;
      }
      const photo = decode();
      const entry: Kept = {
        photo,
        bytes,
        expiry: setTimeout(() => drop(key, entry), idleMs),
      };
      entry.expiry.unref();
      kept.set(key, entry);
      total += entry.bytes;
      photo.catch(() => drop(key, entry));
      for (const [oldest, old] of kept) {
        if (total <= maxBytes || old === entry) break;
        drop(oldest, old);
      }
      return photo;
    },
  };
}
