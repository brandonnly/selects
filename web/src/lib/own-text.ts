/** What is written for one select in place of the templates. Null takes the template. */
export type OwnText = { caption: string | null; altText: string | null };

/** What the server says about a select's own text and its location. */
type Saved = {
  own: OwnText;
  location: { published: boolean; problems: string[]; checkAgain: string };
};

/** Text written for the select, with spaces trimmed; blank text takes the template. */
export function normal(text: OwnText): OwnText {
  const tidy = (value: string | null) => (value === null || value.trim() === "" ? null : value.trim());
  return { caption: tidy(text.caption), altText: tidy(text.altText) };
}

export const isSaved = (text: OwnText, saved: Saved) =>
  JSON.stringify(normal(text)) === JSON.stringify(saved.own);

/**
 * Whether the text in the editor may date from when the location was published, once `saved`
 * arrives. The server knows for the text it has. For any other, what was known of it stays: it may
 * have been opened or typed here before someone hid the location or saved something else.
 */
export function mayDateFromPublished(before: boolean, text: OwnText, saved: Saved): boolean {
  if (!isSaved(text, saved)) return before;
  return saved.location.published || saved.location.problems.length > 0;
}

/**
 * What to say about the text in the editor while the location is not published. Saving with this
 * on screen is what tells the server that the owner checked it.
 */
export function locationProblems(text: OwnText, saved: Saved, mayDate: boolean): string[] {
  if (saved.location.published) return [];
  if (isSaved(text, saved)) return saved.location.problems;
  const { caption, altText } = normal(text);
  return mayDate && (caption !== null || altText !== null) ? [saved.location.checkAgain] : [];
}
