import { describe, expect, test } from "bun:test";
import { buildCaption, type CaptionTemplates } from "./captions";
import type { PublishedCapture } from "./capture";
import { givesCoordinates } from "./coordinates-in-text";

const place = { latitude: 10.5, longitude: -40.25 };

describe("text that gives coordinates", () => {
  const templates: CaptionTemplates = { caption: "{coordinates}", altText: "", hashtagSets: [] };
  const corners = [0, 0.0001, 7.123456, 59.99999, 90].flatMap((latitude) =>
    [0, 0.5, 9.99999, 120.75, 180].flatMap((longitude) =>
      [1, -1].map((sign) => ({ latitude: latitude * sign, longitude: longitude * -sign })),
    ),
  );
  for (const coordinateFormat of ["dms", "decimal"] as const) {
    test(`is found as a template prints it, anywhere on Earth, as ${coordinateFormat}`, () => {
      for (const point of corners) {
        const capture = { ...point, camera: null, lens: null, focalLength: null, exposureTime: null };
        const { caption } = buildCaption({
          capture: { ...capture, fNumber: null, iso: null, capturedAt: null } as unknown as PublishedCapture,
          templates,
          coordinateFormat,
        });
        // Known by its shape alone: the photo's coordinates may have been edited since it was copied.
        expect([caption, givesCoordinates(`Low tide.\n${caption}\n#sea`)]).toEqual([caption, true]);
      }
    });
  }

  test.each([
    "10° 30′ 00″ N",
    "10º30'N",
    "10°30",
    "10.5°N 40.25°W",
    "10.5 N",
    "N10.5 W40.25",
    "10 N, 40 W",
    "10.5n 40.25w",
    "S 20 30 W 120 45",
    "10 degrees 30 minutes north",
    "lat -20.50, lon -120.750",
    "Latitude: 10",
    "10.50, -40.25",
    "10.50\n-40.25",
    "10,5074; -40,1278",
    "１０.５０, −４０.２５",
    "10.\u200b50, -40.\u200b25",
    "https://maps.example/@10.5000,-40.2500,15z",
    "https://map.example/#map=15/10.5000/-40.2500",
    "https://map.example/?mlat=10.5&mlon=-40.2",
    "7FG49QCJ+2VX",
  ])("is found in %j whatever the photo", (text) => {
    expect(givesCoordinates(text)).toBe(true);
  });

  test.each(["10.5 up and 40.2 across", "10 30 / 40 15", "10-30-00, 40-15-00", "40.25 and 10.5"])(
    "is found in %j when it is where the photo was taken",
    (text) => {
      expect(givesCoordinates(text, [place])).toBe(true);
      expect(givesCoordinates(text)).toBe(false);
      expect(givesCoordinates(text, [{ latitude: 51, longitude: 7 }])).toBe(false);
    },
  );
});

describe("text for a photo that is gone", () => {
  test.each(["Low tide, 10.5, -40.2", "10 30 / 40 15"])("is taken to give coordinates: %j", (text) => {
    expect(givesCoordinates(text)).toBe(false);
    expect(givesCoordinates(text, "unknown")).toBe(true);
  });

  test.each(["Low tide.", "35mm, 1/250s, f/2.8, ISO 400", "One of 3 prints"])(
    "is let through: %j",
    (text) => {
      expect(givesCoordinates(text, "unknown")).toBe(false);
    },
  );
});

describe("text without coordinates", () => {
  test.each([
    "",
    "Low tide.",
    "Fixture Optics FX-1 · Fixture 24-70mm F2.8 · 35mm · 1/250s · f/2.8 · ISO 400",
    "Fixture 50mm · 1/2.5s · f/8",
    "A 2.5 s exposure. It's 2.8 or nothing",
    "2024-10-30, 10:30 in the morning",
    "25°C and windy, 77° F by noon",
    "Route 66 West, 200 E Main St",
    "Prints from $12.50. 1,000 made, 2,000 sold",
    "A 1.85:1 crop",
    "One of 3, taken 10 minutes apart",
    "#35mm #film @someone",
  ])("is let through: %j", (text) => {
    expect(givesCoordinates(text, [place])).toBe(false);
  });
});
