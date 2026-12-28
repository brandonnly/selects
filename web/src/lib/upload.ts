import type { Select, UploadResult } from "@selects/server";
import { recentAnswers } from "./recent-answers";
import { sha256 } from "./sha256";

export type UploadResponse =
  | UploadResult
  | { status: "too-large" | "empty"; message: string }
  /** `lostAfterBytes` is set when the connection failed, and missing when the server answered. */
  | { status: "failed"; message: string; lostAfterBytes?: number };

/** The file types the picker offers. The server checks the contents, not the name. */
export const ACCEPTED_FILES = "image/jpeg,image/png,image/tiff,.jpg,.jpeg,.png,.tif,.tiff";

/** How long an upload may go without sending anything before it is given up. */
const STALL_MS = 60_000;
/** How long the server may take to read a file once it has all of it. */
const READING_MS = 240_000;

export type AskKnown = (
  sha256: string,
  signal: AbortSignal,
) => Promise<
  { status: "duplicate"; message: string; selectId: string | null } | { status: "unknown" } | null
>;

/**
 * Sends a file and, when a listed select has its size, asks meanwhile whether the server has it
 * already. A yes ends the upload; anything else leaves the answer to it.
 */
export async function uploadUnlessKnown(
  file: Blob,
  options: {
    listed: Pick<Select, "id" | "bytes">[];
    ask: AskKnown;
    send: (signal: AbortSignal) => Promise<UploadResponse>;
  },
): Promise<UploadResponse> {
  const { listed, ask, send } = options;
  const upload = new AbortController();
  const question = new AbortController();
  const sent = send(upload.signal);
  if (!listed.some((select) => select.bytes === file.size)) return sent;

  const asked = async () => {
    const answer = await ask(await sha256(file, question.signal), question.signal);
    if (answer?.status !== "duplicate") return undefined;
    // A match not listed before may be this very upload, just added.
    return listed.some((select) => select.id === answer.selectId) ? answer : undefined;
  };
  const known = await Promise.race([asked().catch(() => undefined), sent.then(() => undefined)]);
  question.abort();
  if (known === undefined) return sent;
  upload.abort();
  return { status: known.status, message: known.message };
}

/**
 * Sends one file to `POST /api/uploads`, reporting progress from 0 to 1. Uses XMLHttpRequest
 * because fetch cannot report upload progress.
 */
export const uploadFile: typeof sendFile = (file, options) =>
  recentAnswers.asChange(() => sendFile(file, options));

function sendFile(
  file: File,
  options: { alreadyPosted: boolean; onProgress: (fraction: number) => void; signal?: AbortSignal },
): Promise<UploadResponse> {
  const query = new URLSearchParams({ name: file.name });
  if (options.alreadyPosted) query.set("alreadyPosted", "true");

  return new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/uploads?${query}`);
    request.setRequestHeader("content-type", "application/octet-stream");
    request.responseType = "json";
    // A connection that stays open and moves nothing would otherwise hold its place for good.
    let stalled: ReturnType<typeof setTimeout>;
    let sentBytes = 0;
    const watch = (ms: number) => {
      clearTimeout(stalled);
      stalled = setTimeout(() => request.abort(), ms);
    };
    watch(STALL_MS);
    options.signal?.addEventListener("abort", () => request.abort());
    request.upload.addEventListener("progress", (event) => {
      watch(STALL_MS);
      sentBytes = event.loaded;
      if (event.lengthComputable) options.onProgress(event.loaded / event.total);
    });
    // Sent in full: the server is now reading the photo, which takes longer for a large file.
    request.upload.addEventListener("load", () => watch(READING_MS));
    request.addEventListener("loadend", () => clearTimeout(stalled));
    request.addEventListener("abort", () =>
      resolve({
        status: "failed",
        message: "Upload failed: the connection stalled.",
        lostAfterBytes: sentBytes,
      }),
    );
    request.addEventListener("load", () => {
      const body = request.response as UploadResponse | null;
      if (body !== null && typeof body === "object" && "status" in body) resolve(body);
      else if (request.status === 413)
        resolve({ status: "too-large", message: "Larger than the upload limit." });
      else resolve({ status: "failed", message: `Upload failed (${request.status}).` });
    });
    request.addEventListener("error", () =>
      resolve({ status: "failed", message: "Upload failed: no connection.", lostAfterBytes: sentBytes }),
    );
    request.send(file);
  });
}

/** Runs `task` over `items`, at most `limit` at a time. */
export async function eachLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Runs batches one after another, so picking more files while some upload never raises the number
 * in flight. Calls `onEnd` once after each batch, and starts the next without waiting for it.
 */
export function createBatches(limit: number) {
  let last: Promise<void> = Promise.resolve();
  return <T>(items: T[], task: (item: T) => Promise<void>, onEnd: () => void): Promise<void> => {
    last = last.then(() => eachLimited(items, limit, task)).then(onEnd);
    return last;
  };
}
