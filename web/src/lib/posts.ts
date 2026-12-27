import type { Post } from "@selects/server";

/** A post's state in words: a short label and, when there is more to say, a sentence. */
export function describePost(
  post: Pick<Post, "state" | "error" | "nextAttemptAt" | "attempts"> & Partial<Pick<Post, "mode">>,
): {
  label: string;
  detail: string | null;
} {
  switch (post.state) {
    case "publishing":
      return { label: "Posting…", detail: null };
    case "retrying":
      return {
        label: "Retrying",
        detail: `${post.error ?? "The last attempt failed."} Next attempt ${post.nextAttemptAt === null ? "soon" : `at ${time(post.nextAttemptAt)}`} (${Math.min(post.attempts + 1, 4)} of 4).`,
      };
    case "unconfirmed":
      return {
        label: "Needs checking",
        detail:
          post.error ??
          "Instagram was asked to publish it and has not said whether it did. Check Instagram, then say whether it was posted.",
      };
    case "published":
      if (post.mode === "fake") {
        return {
          label: "Fake post",
          detail: "Sent to the fake Instagram inside Selects: nothing was posted for real.",
        };
      }
      return { label: "Posted", detail: post.error };
    case "failed":
      return {
        label: "Failed",
        detail: `${post.error ?? "It could not be posted."} The select is back in the pool.`,
      };
    case "dry-run":
      return { label: "Dry run", detail: "Rendered and recorded. Nothing was uploaded or posted." };
  }
}

/**
 * When the first of the posts under way can next change: 0, for now, while one is being published
 * or its next attempt has no time; the time of the soonest attempt while all wait to be retried.
 * Undefined with none under way.
 */
export function nextChangeAt(posts: Pick<Post, "state" | "nextAttemptAt">[]): number | undefined {
  let soonest: number | undefined;
  for (const { state, nextAttemptAt } of posts) {
    if (state !== "publishing" && state !== "retrying") continue;
    const at = state === "publishing" ? 0 : (nextAttemptAt ?? 0);
    soonest = Math.min(soonest ?? at, at);
  }
  return soonest;
}

export function time(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** For a post's date and time. Making one costs far more than using it: share it between rows. */
export function dateTimeFormat(locale?: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
}
