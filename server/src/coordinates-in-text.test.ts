import { describe, expect, test } from "bun:test";
import { buildCaption, type CaptionTemplates } from "./captions";
import type { PublishedCapture } from "./capture";
import { givesCoordinates } from "./coordinates-in-text";

const place = { latitude: 10.5, longitude: -40.25 };

describe("text that gives coordinates", () => {
  const templates: CaptionTemplates = { caption: "{coordinates}", altText: "", hashtagSets: [] };
  const corners = [0, 0.0001, 7.123456, 59.99999, 90].flatMap((latitude) =>
    [0, 0.5, 9.99999, 120.75, 180].flatMap((longitude) =>
      [1, -1].flatMap((ns) => [1, -1].map((ew) => ({ latitude: latitude * ns, longitude: longitude * ew }))),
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
    "N10.5 W40.25",
    "10.5000 N",
    "10 N, 40 W",
    "40 W and 10 N",
    "10.5n 40.25w",
    "S 20 30 W 120 45",
    "103000N 0401501W",
    "10 degrees 30 minutes north",
    "10o30'00\"N 40o15'01\"W",
    "10*30'00\"N",
    "10⁰30′00″N",
    "10∘30′00″",
    "lat -20.50, lon -120.750",
    "Lat. 10.500200, Long. -40.250500",
    "Latitude: 10",
    "10.50, -40.25",
    "-10.50 40.25",
    "10.5,-40.2",
    "+10.50,40.25",
    "10.5°, 40.25°",
    "10,500; -40,250",
    "1.5 / 10.5000, -40.2500",
    "10.50\n-40.25",
    "10,5074; -40,1278",
    "-120.500200, 30.250500",
    "10.500200°, -40.250500°",
    "10.500200 • 40.250500",
    "１０.５０, −４０.２５",
    "10.\u200b50, -40.\u200b25",
    "https://maps.example/@10.5000,-40.2500,15z",
    "https://maps.example/search/?api=1&query=10.500200%2C-40.250500",
    "https://maps.example/search/10.500200,+-40.250500",
    "https://maps.example/data=!3d10.500200!4d-40.250500",
    "https://maps.example/place/10%C2%B030'00.4%22N+40%C2%B015'01.6%22W",
    "https://map.example/#map=15/10.5000/-40.2500",
    "https://map.example/?mlat=10.5&mlon=-40.2",
    "7FG49QCJ+2VX",
    "9QCJ%2B2V",
    "7fg49qcj+2vx",
    "35mm · f/2.8 · 10.500200, -40.250500",
    "https://maps.example/#15.23/10.500200/-40.250500",
    "10 deg 30 min / 40 deg 15 min",
    "20 degrees 30 minutes, 120 degrees 45 minutes",
    "10.5002, 40.25",
    "10.5002 and -40.2505",
    "https://maps.example/?x=-40.2505&y=10.5002",
    "https://maps.example/data=!2d-40.250500!3d10.500200",
    "GPSLatitude: 10.5, GPSLongitude: -40.2",
    "latitude 10, longitude 40",
    "10°30 -40°15",
  ])("is found in %j whatever the photo", (text) => {
    expect(givesCoordinates(text)).toBe(true);
  });

  test.each([
    "10.5 up and 40.2 across",
    "10.5041 up and 40.2459 across",
    "10 30 / 40 15",
    "10-30-00, 40-15-00",
    "40.25 and 10.50",
  ])("is found in %j when it is where the photo was taken", (text) => {
    expect(givesCoordinates(text, [place])).toBe(true);
    expect(givesCoordinates(text)).toBe(false);
    expect(givesCoordinates(text, [{ latitude: 51, longitude: 7 }])).toBe(false);
  });

  test("is found in whole degrees when the photo was taken on them", () => {
    expect(givesCoordinates("20, 120", [{ latitude: 20, longitude: -120 }])).toBe(true);
    expect(givesCoordinates("20 frames of 120 film", [{ latitude: 20.5, longitude: -120.5 }])).toBe(false);
    expect(givesCoordinates("20 frames of 120 film", "unknown")).toBe(false);
  });

  test("is looked for in the longest text without holding the server up", () => {
    const started = performance.now();
    for (const piece of [" ", "1", "1.11 ", "1.11", "10 ", "10°", "%", "%25", "n 10 ", "-", "10.123456, "]) {
      givesCoordinates(`1.11${piece.repeat(10_000)}`.slice(0, 10_000), [place]);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("text for a photo that is gone", () => {
  test.each(["Low tide, 10.5, 40.2", "10 30 / 40 15"])("is taken to give coordinates: %j", (text) => {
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
    "NIKKOR Z 50mm f/1.8 S · NIKKOR Z 24-70mm f/2.8 S",
    "Viltrox AF 56mm F1.4 E and a Rolleiflex 2.8 E",
    "A long 30 second exposure. Long 30s exposure at f/8",
    "84° 24mm view, a 360° 4K video, 25° 10 minutes before sunset",
    "Prints 12.50, 18.00 or 25.00 euro. 12.50-18.00, 12.50 - 18.00",
    "1/200s · 200W strobe, Viltrox 56mm F1.4 E · 30s · f/8, 50mm f/1.8 S 200W strobe",
    "Portra has wide exposure latitude, 3 stops over",
    "35mm+6x7 film, 85mm+2x teleconverter",
    "Open 29.11.–23.12., 12.50€–18.00€",
    "84° 24-70mm view, 24-70mm f/2.8 S 84° view",
    "ISO 12,800 North Sea at night. A long 10,000 step day",
    "Open 24.12, 26.12. Tides 06.40, 12.55. 20.30 / 25.40 cm",
    "2024-10-30, 10:30 in the morning",
    "Between 10.5°C, 12.5°C and 14.5 °C",
    "25°C and windy, 77° F by noon",
    "Route 66 West, 200 E Main St",
    "Prints from $12.50. 1,000 made, 2,000 sold",
    "A 1.85:1 crop, bracketed at -1.5, +1.5 EV",
    "One of 3, taken 10 minutes apart",
    "#35mm #film @someone",
  ])("is let through: %j", (text) => {
    expect(givesCoordinates(text, [place])).toBe(false);
  });
});
