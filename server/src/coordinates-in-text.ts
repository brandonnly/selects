import type { Point } from "./zones";

/** A number with an optional decimal part, written with a point or a comma. */
const DECIMAL = String.raw`\d{1,3}(?:[.,]\d+)?`;
/** Between the parts of a coordinate: spaces, marks for degrees, minutes and seconds, light punctuation. */
const GAP = String.raw`[\s°'":,;/|_-]{0,4}`;
/** Letters count in capitals only: "2.5s" is a shutter speed. */
const COMPASS = `(?:[NSEW]|[Nn]orth|[Ss]outh|[Ee]ast|[Ww]est)`;
const DEGREES = String.raw`(?:°|\b[Dd]eg(?:rees?)?\b)`;

/** Writing that is a coordinate whatever photo it is written for. */
const SHAPES: readonly RegExp[] = [
  // 10°30', 10° 30.5, 10 deg 30 min
  new RegExp(String.raw`\d\s*${DEGREES}\s*\d{1,2}(?!\d)`),
  // 10.5° N, 10.5 N, 10°N, N 10.5, N10°, S 20 30
  new RegExp(String.raw`\d[.,]\d+\s*${DEGREES}?\s*${COMPASS}\b`),
  new RegExp(String.raw`\d\s*${DEGREES}\s*${COMPASS}\b`),
  new RegExp(String.raw`\b${COMPASS}\s*\d{1,3}(?:[.,]\d+|\s*${DEGREES}|\s+\d{1,2}\b)`),
  // 10 N, 40 W and 10.5n 40.25w
  new RegExp(String.raw`\d\s*(?:n|s|north|south)\b${GAP}${DECIMAL}\s*(?:e|w|east|west)\b`, "i"),
  // lat 10.5, longitude: -40, mlon=-40.25
  /(?:\b|m)(?:lat|latitude|lon|lng|long|longitude)\b\s*[:=]?\s*[+-]?\d/i,
  // Plus codes: 7FG49QCJ+2VX, 9QCJ+2V
  /\b(?:[23456789CFGHJMPQRVWX]{8}|[23456789CFGHJMPQRVWX]{4,6})\+[23456789CFGHJMPQRVWX]{2,3}\b/,
];

/** Two numbers with two or more decimals each, side by side: 10.50, -40.25 or @10.5000,-40.2500. */
const PAIR = /(?<![\d.])[+-]?(\d{1,2}[.,]\d{2,})\s*[\s,;/|]\s*[+-]?(\d{1,3}[.,]\d{2,})(?![\d.]*\d)/g;

/** A comma before exactly three digits groups thousands: 1,000. */
const THOUSANDS = /^\d+,\d{3}$/;

/**
 * Whether text seems to give coordinates: written in a way only coordinates are, or as numbers
 * that match one of `places`, the photo's own. With "unknown" places, any two numbers that could
 * be a latitude and a longitude count. It leans towards yes, as its answer stops a post
 * with a reason and never changes the text. It cannot see a place given in words, such as its
 * name or "ten and a half north", or behind a shortened map link.
 */
export function givesCoordinates(text: string, places: readonly Point[] | "unknown" = []): boolean {
  const plain = tidy(text);
  if (!/\d/.test(plain)) return false;
  if (SHAPES.some((shape) => shape.test(plain))) return true;
  for (const [, first = "", second = ""] of plain.matchAll(PAIR)) {
    if (THOUSANDS.test(first) || THOUSANDS.test(second)) continue;
    if (toNumber(first) <= 90 && toNumber(second) <= 180) return true;
  }
  const values = valuesIn(plain);
  if (places === "unknown") return apart(values, values);
  return places.some((place) =>
    apart(
      values.filter((value) => matches(value, place.latitude)),
      values.filter((value) => matches(value, place.longitude)),
    ),
  );
}

/** Whether each list has a value written apart from one in the other: one number is never both. */
const apart = (some: readonly Value[], others: readonly Value[]) =>
  some.some((a) => others.some((b) => a.end <= b.start || b.end <= a.start));

/** One form of each mark a coordinate is written with, and no invisible characters. */
function tidy(text: string): string {
  return text
    .replace(/[º˚]/g, "°")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[‘’‛′ʹʼ`´]/g, "'")
    .replace(/[“”‟″ʺ]/g, '"')
    .replace(/[‐‑‒–\u2014−]/g, "-");
}

/** An angle that numbers in a text could mean, how exactly they give it, and where they are. */
type Value = { degrees: number; within: number; start: number; end: number };

/** Each decimal number, and each run of two or three whole ones read as degrees, minutes and seconds. */
function valuesIn(text: string): Value[] {
  const numbers = [...text.matchAll(new RegExp(String.raw`(?<![\d.])${DECIMAL}(?!\d)`, "g"))].map(
    ({ 0: written, index }) => ({ written, start: index, end: index + written.length }),
  );
  const joined = new RegExp(`^${GAP}$`);
  return numbers.flatMap((number, i) => {
    const degrees = toNumber(number.written);
    const places = /[.,](\d+)$/.exec(number.written)?.[1]?.length;
    // Rounded or cut short: within one of its last decimal place.
    if (places !== undefined) return [{ ...number, degrees, within: 10 ** -places }];
    const minutes = numbers[i + 1];
    if (minutes === undefined || !joined.test(text.slice(number.end, minutes.start))) return [];
    if (toNumber(minutes.written) >= 60) return [];
    return [
      {
        start: number.start,
        end: minutes.end,
        degrees: degrees + toNumber(minutes.written) / 60,
        // Seconds that follow, or that were left out, add less than a minute.
        within: 1 / 60,
      },
    ];
  });
}

/** The sign is left out of it: a hemisphere can be written in many ways, or not at all. */
const matches = (value: Value, angle: number) =>
  Math.abs(value.degrees - Math.abs(angle)) <= value.within + 1e-9;

const toNumber = (written: string) => Number(written.replace(",", "."));
