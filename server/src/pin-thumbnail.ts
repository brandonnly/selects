import sharp from "sharp";
import { turns } from "./frame";

/** A map pin is 44 CSS px square, so this is enough for a phone with 3 pixels to each. */
const PIN_SIZE = 132;
/**
 * Resizes at once. Opening the map asks for one for every pin, and sharp's work shares one pool of
 * threads: with two at a time, an upload or a frame waits behind two short resizes, not hundreds.
 */
const MAX_RESIZES = 2;

/**
 * Makes the Library map's pin pictures from stored thumbnails, on request. Nothing is stored: the
 * browser keeps each one.
 */
export function createPinThumbnails() {
  const turn = turns(MAX_RESIZES);
  return {
    /** A square JPEG with no embedded metadata, cropped around the centre as `object-fit: cover` does. */
    async render(thumbnail: string, options: { signal?: AbortSignal } = {}): Promise<Buffer> {
      await turn.take();
      try {
        if (options.signal?.aborted) throw new Error("The pin was given up on before its turn");
        return await sharp(thumbnail)
          .resize(PIN_SIZE, PIN_SIZE, { fit: "cover" })
          .jpeg({ quality: 80 })
          .toBuffer();
      } finally {
        turn.give();
      }
    },
  };
}
