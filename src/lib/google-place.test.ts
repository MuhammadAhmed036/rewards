import { describe, it, expect } from "vitest";
import {
  googleReviewDisplayValue,
  googleReviewUrlFromPlaceId,
  isGooglePlaceId,
  normaliseGoogleReviewInput,
  placeIdFromGoogleReviewUrl,
} from "./google-place";

const ID = "ChIJZzKktu2n3zgRUkWn3sBNOg8";
const URL_FOR_ID = `https://search.google.com/local/writereview?placeid=${ID}`;

describe("Google review link from a Place ID", () => {
  it("turns a bare Place ID into the full review link", () => {
    expect(normaliseGoogleReviewInput(ID)).toBe(URL_FOR_ID);
    expect(normaliseGoogleReviewInput(`  ${ID}\n`)).toBe(URL_FOR_ID); // pasted with spaces or a newline
    expect(googleReviewUrlFromPlaceId(ID)).toBe(URL_FOR_ID);
  });

  it("accepts the other Place ID shapes Google hands out", () => {
    for (const id of ["ChIJYxEhSwWn3zgRHILuP2JafqA", "EhdXYWggQ2FudHQsIFdhaCwgUGFraXN0YW4", "GhIJQWDl0CIeQUARxks3icF8U8A"]) {
      expect(isGooglePlaceId(id)).toBe(true);
    }
  });

  it("leaves web addresses and short or odd text alone", () => {
    expect(normaliseGoogleReviewInput("https://g.page/r/abc123/review")).toBe("https://g.page/r/abc123/review");
    expect(normaliseGoogleReviewInput("g.page/r/abc123/review")).toBe("g.page/r/abc123/review");
    expect(normaliseGoogleReviewInput(URL_FOR_ID)).toBe(URL_FOR_ID);
    expect(normaliseGoogleReviewInput("")).toBe("");
    expect(normaliseGoogleReviewInput("my cafe")).toBe("my cafe");
    expect(isGooglePlaceId("ChIJshort")).toBe(false);
    expect(isGooglePlaceId("ChIJ with spaces inside the text here")).toBe(false);
    expect(isGooglePlaceId("https://evil.example/ChIJZzKktu2n3zgRUkWn3sBNOg8")).toBe(false);
  });

  it("cannot be used to build a link to any other site", () => {
    // "&", "/", "?" and "#" can't be in a Place ID, so nothing can smuggle in another parameter or host
    for (const nasty of [`${ID}&q=x`, `${ID}/../x`, `${ID}#frag`, `${ID}?a=b`]) {
      expect(normaliseGoogleReviewInput(nasty)).toBe(nasty); // not rewritten; the server then refuses it as a non-Google link
    }
    expect(new URL(googleReviewUrlFromPlaceId(ID)).hostname).toBe("search.google.com");
  });

  it("shows just the Place ID for our own links, and the whole link for others", () => {
    expect(placeIdFromGoogleReviewUrl(URL_FOR_ID)).toBe(ID);
    expect(googleReviewDisplayValue(URL_FOR_ID)).toBe(ID);
    expect(googleReviewDisplayValue("https://g.page/r/abc123/review")).toBe("https://g.page/r/abc123/review");
    expect(googleReviewDisplayValue("")).toBe("");
    expect(placeIdFromGoogleReviewUrl("http://search.google.com/local/writereview?placeid=" + ID)).toBeNull();
    expect(placeIdFromGoogleReviewUrl("https://search.google.com.evil.com/local/writereview?placeid=" + ID)).toBeNull();
  });
});
