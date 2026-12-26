import type { Point } from "./zones";

/** One angle: degrees, with decimals or up to two more numbers for minutes and seconds. */
const ANGLE = String.raw`\d{1,3}(?:[.,]\d{1,12})?(?:[\s°'":-]{1,3}\d{1,2}(?:[.,]\d{1,12})?){0,2}[\s°'"]{0,3}`;
const DEGREES = String.raw`(?:°|\b[Dd]eg(?:rees?)?\b)`;
/** Letters count in capitals only: "2.5s" is a shutter speed. */
const COMPASS = String.raw`(?:[NSEW]|[Nn]orth|[Ss]outh|[Ee]ast|[Ww]est)\b`;
/** Between the two halves of a pair. */
const BETWEEN = String.raw`(?:[^\p{L}\d]{0,6}(?:and)?[^\p{L}\d]{0,2})`;
/** Three decimals or more; a comma before exactly three digits groups thousands. */
const PRECISE = String.raw`\d{1,3}(?:\.\d{3,12}|,\d{4,12})`;

/** Both halves of a pair with their compass letters: 10 N, 40 W or S 20 30 W 120 45, either first. */
const compassPair = (northSouth: string, eastWest: string) =>
  [
    [northSouth, eastWest],
    [eastWest, northSouth],
  ].flatMap(([a, b]) => [
    // Not after an aperture: f/1.8 S and F1.4 E are lens names.
    new RegExp(String.raw`(?<![\d.,]|f\/|F)${ANGLE}${a}\b${BETWEEN}${ANGLE}${b}\b`, "u"),
    new RegExp(String.raw`\b${a}\s?${ANGLE}${BETWEEN}\b${b}\s?\d`, "u"),
  ]);

/** Writing that is a coordinate whatever photo it is written for. */
const SHAPES: readonly RegExp[] = [
  // 10°30', 10° 30.5, 10°30; not 84° 24mm, 84° 24-70mm or 25° 10 minutes before sunset
  new RegExp(String.raw`\d\s*${DEGREES}\s*\d{1,2}(?:\s*'|[.,]\d|\s*${COMPASS}|(?!\s*[\p{L}\d%]|-\d))`, "u"),
  // 10 degrees 30 minutes north, and 10 deg 30 min / 40 deg 15 min
  new RegExp(
    String.raw`\d\s*${DEGREES}\s*\d{1,2}\s*min(?:ute)?s?\b[\s\d.,]{0,8}(?:sec(?:ond)?s?\s*)?${COMPASS}`,
  ),
  new RegExp(String.raw`(?:\d\s*${DEGREES}\s*\d{1,2}(?:[.,]\d{1,12})?\s*min(?:ute)?s?\b[^]{0,30}?){2}`),
  // 10.5° N, 10°N, 00"N
  new RegExp(String.raw`\d\s*(?:${DEGREES}|['"]{1,2})\s*${COMPASS}`),
  // 10.5°, 40.25°; not 10.5°C, 12.5°C
  /\d[.,]\d{1,12}\s?°(?!\s?[CF]\b)[\s,;/|]{0,4}(?:and\s)?[+-]?\d{1,3}[.,]\d{1,12}\s?°(?!\s?[CF]\b)/,
  // 10.5000 N, N 10.5000
  new RegExp(String.raw`(?<!\d)${PRECISE}\s*${COMPASS}`),
  new RegExp(String.raw`\b[NSEW]\s?${PRECISE}`),
  // One case for both letters: 1/200s · 200W is a shutter speed and a strobe
  ...compassPair("(?:N|S|[Nn]orth|[Ss]outh)", "(?:E|W|[Ee]ast|[Ww]est)"),
  ...compassPair("(?:n|s)", "(?:e|w)"),
  // 103000N 0401501W
  /\d{4,7}(?:\.\d{1,12})?[NS][\s,/]{0,2}\d{5,8}(?:\.\d{1,12})?[EW]\b/,
  // lat 10.5, longitude: -40, mlon=-40.25, latitude 10, longitude 40; not exposure latitude, 3 stops
  /(?:\b|m|_|gps)(?:lat|latitude|lon|lng|longitude)\b\.?\s{0,3}(?:[:=]\s{0,3}[+-]?\d|[+-]?\d{1,3}(?:[.,]\d|\s?°))/i,
  /\blat(?:itude)?\b\D{0,4}\d{1,3}\b\D{0,8}\blon(?:g|gitude)?\b\D{0,4}\d/i,
  // "long" is a word too, so it needs decimals
  /\blong\b\.?\s{0,3}[:=]?\s{0,3}[+-]?\d{1,3}(?:\.\d{2}|,\d{2}(?!\d(?!\d))|\s?°)/i,
  // Plus codes, whole or short: 7FG49QCJ+2VX, 9QCJ+2V; not 35mm+6x7
  /\b[23456789CFGHJMPQRVWX]{8}\+[23456789CFGHJMPQRVWX]{2,3}\b/i,
  /\b[23456789CFGHJMPQRVWX]{4,6}\+[23456789CFGHJMPQRVWX]{2,3}\b/,
];

/**
 * Two decimal numbers side by side, or as a map link has them: 10.50, -40.25 or
 * 3d10.5000!4d-40.2500. The second is only looked at, so it can be the first of the next pair. A
 * sign touches its number and nothing before it, unlike the dash of a range (29.11.-23.12.).
 */
const PAIR =
  /(?<![\d.,])(\d{1,3}[.,]\d{1,20})(?!\d)(?=(?:[^\p{L}\d]{1,8}?|\s{1,3}and\s{1,3}|!\d[a-z]|&\w{1,6}=)((?<![\d.%€$£])[+-])?(\d{1,3}[.,]\d{1,20})(?!\d))/gu;
const SIGNED = /(?:^|[^\d.%€$£])[+-]$/;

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

/**
 * A pair with three decimals each or four in one, or a sign and ten degrees or more: prices, times,
 * sizes and exposure steps have neither.
 */
function hasPair(text: string): boolean {
  for (const match of text.matchAll(PAIR)) {
    const [, first = "", sign, second = ""] = match;
    const [small = 0, large = 0] = [toNumber(first), toNumber(second)].sort((a, b) => a - b);
    if (small > 90 || large > 180) continue;
    const signed = sign !== undefined || SIGNED.test(text.slice(Math.max(0, match.index - 2), match.index));
    if (!signed && (THOUSANDS.test(first) || THOUSANDS.test(second))) continue;
    const [fewer = 0, more = 0] = [decimals(first), decimals(second)].sort((a, b) => a - b);
    if ((signed && large >= 10) || fewer >= 3 || more >= 4) return true;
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

/** Between degrees and their minutes. */
const JOINED = /^[\s°'":,;/|_-]{0,4}(?:d(?:eg(?:rees?)?)?\.?\s{0,2})?$/i;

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
    if (minutes === undefined || !JOINED.test(text.slice(number.end, minutes.start))) {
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
