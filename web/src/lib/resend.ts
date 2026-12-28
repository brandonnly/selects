import type { UploadResponse } from "./upload";

const DELAYS_MS = [1000, 2000, 4000, 8000];
const LONGEST_DELAY_MS = 10_000;
const GIVE_UP_MS = 5 * 60_000;
/** A failed send of this much shows that the connection worked, and is worth not repeating often. */
const COSTLY_BYTES = 1024 * 1024;
const MAX_COSTLY_RESENDS = 3;

export type Connection = {
  /** Milliseconds from any start. */
  now(): number;
  /** Ends after `ms`, or sooner when the browser says it is online again. */
  wait(ms: number): Promise<void>;
};

const browserConnection: Connection = {
  now: () => performance.now(),
  wait: (ms) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        window.removeEventListener("online", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      window.addEventListener("online", done);
    }),
};

const addedByThisPage = new Set<string>();

/**
 * Sends the files of one batch, each again while its connection fails. The batch shares one time
 * limit, so once it has passed the files after it fail at their first try.
 */
export function createResender(
  connection: Connection = browserConnection,
  added: Set<string> = addedByThisPage,
) {
  let batchFailingSince: number | undefined;

  /** A photo added since its first send was added by a send whose answer was lost. */
  const settle = (result: UploadResponse, sinceFirstSent: number): UploadResponse => {
    let settled = result;
    if (result.status === "duplicate" && result.earlier !== undefined) {
      const { select, addedMsAgo } = result.earlier;
      if (addedMsAgo <= sinceFirstSent && !added.has(select.id)) settled = { status: "added", select };
    }
    if (settled.status === "added") added.add(settled.select.id);
    return settled;
  };

  return async (
    file: Blob,
    send: () => Promise<UploadResponse>,
    onWait: () => void,
  ): Promise<UploadResponse> => {
    const firstSentAt = Date.now();
    let failingSince: number | undefined;
    let costly = 0;
    for (let resends = 0; ; resends++) {
      const result = await send();
      if (result.status !== "failed" || result.lostAfterBytes === undefined) {
        batchFailingSince = undefined;
        return settle(result, Date.now() - firstSentAt);
      }
      const now = connection.now();
      if (result.lostAfterBytes >= COSTLY_BYTES) {
        costly++;
        failingSince = batchFailingSince = now;
      }
      batchFailingSince ??= now;
      failingSince ??= batchFailingSince;
      if (costly > MAX_COSTLY_RESENDS || now - failingSince >= GIVE_UP_MS) return result;
      if (!(await isReadable(file))) return result;
      onWait();
      await connection.wait(DELAYS_MS[resends] ?? LONGEST_DELAY_MS);
    }
  };
}

/** Browsers report a file moved or changed since it was picked as a failed connection. */
const isReadable = (file: Blob) =>
  file
    .slice(0, 1)
    .arrayBuffer()
    .then(
      () => true,
      () => false,
    );
