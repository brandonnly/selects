import { describe, expect, test } from "bun:test";
import { locationProblems, mayDateFromPublished, type OwnText } from "./own-text";

const AGAIN = "Check it again.";
const none: OwnText = { caption: null, altText: null };
const pier: OwnText = { caption: "The pier.", altText: null };
const answer = (own: OwnText, published: boolean, problems: string[] = []) => ({
  own,
  location: { published, problems, checkAgain: AGAIN },
});

/** What the editor shows for `text` after these answers arrived, oldest first. */
function shown(text: OwnText, ...answers: ReturnType<typeof answer>[]) {
  const mayDate = answers.reduce((before, saved) => mayDateFromPublished(before, text, saved), false);
  // biome-ignore lint/style/noNonNullAssertion: each test gives an answer.
  return locationProblems(text, answers.at(-1)!, mayDate);
}

describe("text in the caption editor", () => {
  test("shows nothing while the location is published", () => {
    expect(shown(pier, answer(pier, true))).toEqual([]);
  });

  test("shows what the server says of saved text once the location is hidden, until it is saved again", () => {
    expect(shown(pier, answer(pier, true), answer(pier, false, [AGAIN]))).toEqual([AGAIN]);
    expect(shown(pier, answer(pier, true), answer(pier, false, [AGAIN]), answer(pier, false))).toEqual([]);
  });

  test("opened while the location was published is still to check when another editor cleared it", () => {
    expect(shown(pier, answer(pier, true), answer(none, false))).toEqual([AGAIN]);
  });

  test("opened while the location was published is still to check when another editor had other text checked", () => {
    const other = { caption: "Low tide.", altText: null };
    expect(shown(pier, answer(pier, true), answer(other, false))).toEqual([AGAIN]);
  });

  test("changed from text that is still to check is to check too", () => {
    const changed = { caption: "The pier, at low tide.", altText: null };
    const saved = answer(pier, false, [AGAIN]);
    expect(locationProblems(changed, saved, mayDateFromPublished(false, pier, saved))).toEqual([AGAIN]);
  });

  test("written with the location hidden has nothing to check", () => {
    expect(shown(pier, answer(none, false))).toEqual([]);
  });

  test("left blank takes the template, which has nothing to check", () => {
    expect(shown({ caption: " ", altText: null }, answer(pier, true), answer(pier, false, [AGAIN]))).toEqual(
      [],
    );
  });
});
