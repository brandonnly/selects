import { createHash } from "node:crypto";
import { matchesEtag } from "./frame-etag";

export async function revalidate(request: Request, response: Response): Promise<Response> {
  const isRead = request.method === "GET" || request.method === "HEAD";
  const isJson = response.headers.get("content-type")?.startsWith("application/json") === true;
  if (!isRead || !isJson || response.status !== 200) return response;
  if (response.headers.has("cache-control") || response.headers.has("etag")) return response;

  const body = await response.arrayBuffer();
  const tag = `"${createHash("sha256").update(new Uint8Array(body)).digest("hex").slice(0, 32)}"`;
  // Weak, as the gzipped and the plain answer share it.
  const caching = { "cache-control": "private, no-cache", etag: `W/${tag}`, vary: "Accept-Encoding" };
  if (matchesEtag(request.headers.get("if-none-match"), tag)) {
    return new Response(null, { status: 304, headers: caching });
  }
  return new Response(body, { headers: [...response.headers, ...Object.entries(caching)] });
}
