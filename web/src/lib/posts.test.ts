import { describe, expect, test } from "bun:test";
import { describePost, nextChangeAt } from "./posts";

const post = { error: null, nextAttemptAt: null, attempts: 1 } as const;

describe("describePost", () => {
  test("says a post made in fake mode went to the fake Instagram, not Instagram", () => {
    expect(describePost({ ...post, state: "published", mode: "fake" }).label).toBe("Fake post");
    expect(describePost({ ...post, state: "published", mode: "fake" }).detail).toContain(
      "nothing was posted",
    );
    expect(describePost({ ...post, state: "published", mode: "live" }).label).toBe("Posted");
  });
});

describe("when the posts under way can next change", () => {
  test("now while one is being published, whatever the others wait for", () => {
    expect(
      nextChangeAt([
        { state: "retrying", nextAttemptAt: 5000 },
        { state: "publishing", nextAttemptAt: null },
      ]),
    ).toBe(0);
  });

  test("at the soonest attempt while all wait to be retried", () => {
    expect(
      nextChangeAt([
        { state: "retrying", nextAttemptAt: 9000 },
        { state: "retrying", nextAttemptAt: 5000 },
        { state: "published", nextAttemptAt: null },
      ]),
    ).toBe(5000);
  });

  test("now for a retry with no time", () => {
    expect(
      nextChangeAt([
        { state: "retrying", nextAttemptAt: 9000 },
        { state: "retrying", nextAttemptAt: null },
      ]),
    ).toBe(0);
  });

  test("never with none under way: an unconfirmed post keeps its own rate", () => {
    expect(
      nextChangeAt([
        { state: "unconfirmed", nextAttemptAt: 5000 },
        { state: "published", nextAttemptAt: null },
        { state: "failed", nextAttemptAt: null },
      ]),
    ).toBeUndefined();
    expect(nextChangeAt([])).toBeUndefined();
  });
});
