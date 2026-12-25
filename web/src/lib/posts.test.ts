import { afterEach, describe, expect, test } from "bun:test";
import { dateTimeFormat, describePost, nextChangeAt } from "./posts";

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

describe("a post's date and time", () => {
  const zone = process.env.TZ;
  const travelTo = (timeZone: string) => {
    process.env.TZ = timeZone;
    // The zone really changed, or the tests below would compare nothing.
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(timeZone);
  };
  afterEach(() => {
    process.env.TZ = zone ?? "UTC";
  });

  const dates = [
    Date.UTC(2026, 0, 1, 0, 5),
    Date.UTC(2026, 6, 14, 12, 30, 59, 999),
    // Either side of the hour Berlin and New York repeat in autumn.
    Date.UTC(2026, 9, 25, 0, 30),
    Date.UTC(2026, 9, 25, 1, 30),
    Date.UTC(2026, 10, 1, 5, 30),
    Date.UTC(2026, 10, 1, 6, 30),
  ];

  for (const timeZone of [
    "UTC",
    "Europe/Berlin",
    "America/New_York",
    "Australia/Adelaide",
    "Pacific/Auckland",
  ]) {
    test(`reads as toLocaleString writes it, in ${timeZone}`, () => {
      travelTo(timeZone);
      for (const locale of [undefined, "en-US", "en-GB", "de-DE", "ja-JP", "ar-EG"]) {
        const format = dateTimeFormat(locale);
        for (const ms of dates) {
          expect(format.format(ms)).toBe(
            new Date(ms).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }),
          );
        }
      }
    });
  }

  test("is in the new timezone once a new formatter is made", () => {
    const noon = Date.UTC(2026, 6, 14, 12);
    travelTo("Europe/Berlin");
    const before = dateTimeFormat("en-GB");
    expect(before.format(noon)).toContain("14:00");
    travelTo("Asia/Tokyo");
    expect(dateTimeFormat("en-GB").format(noon)).toContain("21:00");
    // Why none is kept from one render to the next.
    expect(before.format(noon)).toContain("14:00");
  });
});
