import type { Point } from "./zones";

/** One angle: degrees, with decimals or up to two more numbers for minutes and seconds. */
const ANGLE = String.raw`\d{1,3}(?:[.,]\d{1,12})?(?:[\s°'":-]{1,3}\d{1,2}(?:[.,]\d{1,12})?){0,2}[\s°'"]{0,3}`;
const DEGREES = String.raw`(?:°|\b[Dd]eg(?:rees?)?\b)`;
/** Letters count in capitals only: "2.5s" is a shutter speed. */
const COMPASS = String.raw`(?:[NSEW]|[Nn]orth|[Ss]outh|[Ee]ast|[Ww]est)\b`;
const NORTH = "(?:n|s|north|south)";
const EAST = "(?:e|w|east|west)";
/** Between the two halves of a pair: marks and spaces, or what a map link has there. */
const BETWEEN = String.raw`(?:[^\p{L}\d]{0,6}(?:and)?[^\p{L}\d]{0,2})`;

const after = (a: string, b: string) =>
  new RegExp(String.raw`(?<![\d.,])${ANGLE}${a}\b${BETWEEN}${ANGLE}${b}\b`, "iu");
const before = (a: string, b: string) => new RegExp(String.raw`\b${a}\s?${ANGLE}${BETWEEN}\b${b}\s?\d`, "iu");

/** Writing that is a coordinate whatever photo it is written for. */
const SHAPES: readonly RegExp[] = [
  // 10°30', 10° 30.5, 10°30; not 84° 24mm or 25° 10 minutes before sunset
  new RegExp(String.raw`\d\s*${DEGREES}\s*\d{1,2}(?:\s*'|[.,]\d|\s*${COMPASS}|(?!\s*[\p{L}\d%]))`, "u"),
  // 10 degrees 30 minutes north
  new RegExp(
    String.raw`\d\s*${DEGREES}\s*\d{1,2}\s*min(?:ute)?s?\b[\s\d.,]{0,8}(?:sec(?:ond)?s?\s*)?${COMPASS}`,
  ),
  // 10.5° N, 10°N, N10°, 00"N
  new RegExp(String.raw`\d\s*(?:${DEGREES}|['"]{1,2})\s*${COMPASS}`),
  /\b[NSEW]\s?\d{1,3}(?:[.,]\d{1,12})?\s*°/,
  // 10.5000 N, N 10.5000; not f/1.8 S
  new RegExp(String.raw`\d[.,]\d{3,12}\s*${COMPASS}`),
  /\b[NSEW]\s?\d{1,3}[.,]\d{3}/,
  // 10 N, 40 W and S 20 30 W 120 45, either half first
  after(NORTH, EAST),
  after(EAST, NORTH),
  before(NORTH, EAST),
  before(EAST, NORTH),
  // 103000N 0401501W
  /\d{4,7}(?:\.\d{1,12})?[NS][\s,/]{0,2}\d{5,8}(?:\.\d{1,12})?[EW]\b/,
  // lat 10.5, longitude: -40, mlon=-40.25; "long" is a word, so it needs decimals
  /(?:\b|m|_)(?:lat|latitude|lon|lng|longitude)\b[^\p{L}\d]{0,4}\d/iu,
  /\blong\b[^\p{L}\d]{0,4}\d{1,3}(?:[.,]\d{2}|\s*°)/iu,
  // Plus codes: 7FG49QCJ+2VX, 9QCJ+2V
  /\b(?:[23456789CFGHJMPQRVWX]{8}|[23456789CFGHJMPQRVWX]{4,6})\+[23456789CFGHJMPQRVWX]{2,3}\b/i,
];

/** Two decimal numbers side by side, or as a map link has them: 10.50, -40.25 or 3d10.5000!4d-40.2500. */
const PAIR =
  /(?<![\d.,])(\d{1,3}[.,]\d{1,20})(?!\d)(?:[^\p{L}\d]{1,8}?|!4d)((?<!\d)[+-])?(\d{1,3}[.,]\d{1,20})(?!\d)/gu;

/** A comma before exactly three digits groups thousands: 1,000. */
const THOUSANDS = /^\d+,\d{3}$/;

/**
 * Whether text seems to give coordinates: written in a way only coordinates are, or as numbers
 * that match one of `places`, the photo's own. With "unknown" places, any two numbers that could
 * be a latitude and a longitude count. It leans towards yes, as its answer stops a post with a
 * reason and never changes the text. ADR 0006 lists what it cannot see.
 */
export function givesCoordinates(text: string, places: readonly Point[] | "unknown" = []): boolean {
  const plain = tidy(text);
  if (!/\d/.test(plain)) return false;
  if (SHAPES.some((shape) => shape.test(plain)) || hasPair(plain)) return true;
  if (places.length === 0) return false;
  const values = valuesIn(plain);
  if (places === "unknown") {
    const exact = values.filter((value) => !value.whole);
    return apart(exact, exact);
  }
  return places.some((place) =>
    apart(
      values.filter((value) => matches(value, place.latitude)),
      values.filter((value) => matches(value, place.longitude)),
    ),
  );
}

/** A pair with three decimals each, or a sign and ten degrees or more: prices, times, sizes and exposure steps have neither. */
function hasPair(text: string): boolean {
  for (const match of text.matchAll(PAIR)) {
    const [, first = "", sign, second = ""] = match;
    if (THOUSANDS.test(first) || THOUSANDS.test(second)) continue;
    const [small = 0, large = 0] = [toNumber(first), toNumber(second)].sort((a, b) => a - b);
    if (small > 90 || large > 180) continue;
    // A sign touches its number and nothing before it, unlike the dash of a range.
    const lead = text.slice(Math.max(0, match.index - 2), match.index);
    const signed = sign !== undefined || /(?:^|\D)[+-]$/.test(lead);
    if ((signed && large >= 10) || (decimals(first) >= 3 && decimals(second) >= 3)) return true;
  }
  return false;
}

/** Whether each list has a value written apart from one in the other: one number is never both. */
const apart = (some: readonly Value[], others: readonly Value[]) =>
  some.some((a) => others.some((b) => a.end <= b.start || b.end <= a.start));

/** One form of each mark a coordinate is written with, links decoded, and no invisible characters. */
function tidy(text: string): string {
  return text
    .replace(/(?:%[0-9a-f]{2})+/gi, (escaped) => {
      try {
        return decodeURIComponent(escaped);
      } catch {
        return escaped;
      }
    })
    .replace(/[º˚⁰ᵒ∘]/g, "°")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[‘’‛′ʹʼ`´]/g, "'")
    .replace(/[“”‟″ʺ]/g, '"')
    .replace(/[‐‑‒–\u2014−]/g, "-")
    .replace(/(\d)\s?[oO*]\s?(?=\d{1,2}\s?')/g, "$1°");
}

/** An angle that numbers in a text could mean, how exactly they give it, and where they are. */
type Value = { degrees: number; within: number; start: number; end: number; whole?: true };

/** Each number but an aperture, and each two whole ones read as degrees and minutes too. */
function valuesIn(text: string): Value[] {
  const numbers = [...text.matchAll(/(?<![\d.]|\bf\/|\bF)\d{1,3}(?:[.,]\d{1,20})?(?!\d)/g)].map(
    ({ 0: written, index }) => ({ written, start: index, end: index + written.length }),
  );
  return numbers.flatMap((number, i) => {
    const degrees = toNumber(number.written);
    const places = decimals(number.written);
    // Rounded or cut short, or a pin dropped within about a kilometre.
    if (places > 0) return [{ ...number, degrees, within: places === 1 ? 0.1 : 0.01 }];
    const whole = { ...number, degrees, within: 0.01, whole: true } as const;
    const minutes = numbers[i + 1];
    if (minutes === undefined || !/^[\s°'":,;/|_-]{0,4}$/.test(text.slice(number.end, minutes.start))) {
      return [whole];
    }
    if (toNumber(minutes.written) >= 60) return [whole];
    return [
      whole,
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

const decimals = (written: string) => /[.,](\d+)$/.exec(written)?.[1]?.length ?? 0;
