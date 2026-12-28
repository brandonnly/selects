import { promisify } from "node:util";
import { gzip } from "node:zlib";

/** Runs off the main thread, so a large body never holds up other requests. */
const gzipAsync = promisify(gzip);

/** A body up to this size fits in one network packet either way. */
const MIN_BYTES = 1400;

const MAX_INLINE_BYTES = 256 * 1024;

/** Images are left out: they are compressed already, and an original can be 200 MB. */
const COMPRESSIBLE = new Set([
  "application/json",
  "application/manifest+json",
  "font/ttf",
  "image/svg+xml",
  "text/css",
  "text/html",
  "text/javascript",
]);

/** A built file by its plain name. An encoded spelling of one would be kept again under each spelling. */
const ASSET_PATH = /^\/assets\/[\w.-]+$/;

export type Compress = (request: Request, response: Response) => Promise<Response>;

/**
 * Gzips a response when the request accepts it and the body is worth it. Gzip only: browsers
 * do not offer Brotli over plain HTTP. Built files with hashed names are compressed once and
 * kept in memory; everything else, `index.html` included, is compressed each time.
 */
export function createCompress(): Compress {
  const assets = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

  /** Called only with a response in hand, so what is kept never answers in place of a refusal. */
  const compressed = (request: Request, response: Response, body: Blob) => {
    const path = new URL(request.url).pathname;
    // The header tells a built file from a client route such as `/assets/x`, which is index.html.
    const immutable = response.headers.get("cache-control")?.includes("immutable") === true;
    if (!immutable || !ASSET_PATH.test(path)) return gzipBody(body);
    const kept = assets.get(path);
    if (kept !== undefined) return kept;
    const result = gzipBody(body);
    assets.set(path, result);
    result.catch(() => assets.delete(path));
    return result;
  };

  return async (request, response) => {
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (response.body === null || !COMPRESSIBLE.has(type) || response.headers.has("content-encoding")) {
      return response;
    }
    // For a file this is a reference with a size: nothing is read until it is sent or compressed.
    const body = await response.blob();
    const { status, statusText } = response;
    const headers = new Headers(response.headers);
    if (body.size <= MIN_BYTES) return new Response(body, { status, statusText, headers });

    addVary(headers);
    if (!acceptsGzip(request.headers.get("accept-encoding"))) {
      return new Response(body, { status, statusText, headers });
    }
    const bytes = await compressed(request, response, body);
    headers.set("content-encoding", "gzip");
    // The server sets it again from the bytes it sends.
    headers.delete("content-length");
    return new Response(bytes, { status, statusText, headers });
  };
}

/** Photos are decoded on the same worker pool, so a body sent there can wait behind them. */
async function gzipBody(body: Blob) {
  const bytes = new Uint8Array(await body.arrayBuffer());
  if (bytes.byteLength <= MAX_INLINE_BYTES) return Bun.gzipSync(bytes);
  return new Uint8Array(await gzipAsync(bytes));
}

/** `gzip;q=0` refuses gzip, and `*` stands for it only when it is not named. */
export function acceptsGzip(header: string | null): boolean {
  const weights = new Map<string, number>();
  for (const part of header?.toLowerCase().split(",") ?? []) {
    const [coding = "", ...parameters] = part.split(";").map((piece) => piece.trim());
    const weight = parameters.find((parameter) => /^q\s*=/.test(parameter));
    weights.set(coding, weight === undefined ? 1 : Number(weight.slice(weight.indexOf("=") + 1)));
  }
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

function addVary(headers: Headers) {
  const named = headers.get("vary")?.toLowerCase().split(",") ?? [];
  if (named.some((name) => ["*", "accept-encoding"].includes(name.trim()))) return;
  headers.append("vary", "Accept-Encoding");
}
