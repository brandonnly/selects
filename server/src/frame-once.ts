import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createFrameRenderer, type FrameRenderer } from "./frame";

const frames = new Map<string, Promise<Buffer>>();

export function createFrameOnceRenderer(options: { dataDir: string }): FrameRenderer {
  const renderer = createFrameRenderer(options);
  return {
    ...renderer,
    async render(source, settings, options = {}) {
      if (options.signal !== undefined || renderer.fontOverride() !== null) {
        return renderer.render(source, settings, options);
      }
      const original = createHash("sha256").update(readFileSync(source.path)).digest("hex");
      const key = JSON.stringify([original, source.capture, settings, options.width]);
      let frame = frames.get(key);
      if (frame === undefined) {
        frame = renderer.render(source, settings, options);
        frames.set(key, frame);
        frame.catch(() => frames.delete(key));
      }
      return Buffer.from(await frame);
    },
  };
}
