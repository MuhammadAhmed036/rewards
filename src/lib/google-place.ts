/**
 * Google review links, built from a Place ID.
 *
 * Owners only need to paste their Place ID (like ChIJZzKktu2n3zgRUkWn3sBNOg8); the long
 * https://search.google.com/local/writereview?placeid=... link is made here. Pure functions with no
 * server imports, so the dashboard form and the server use exactly the same rules.
 */

export const GOOGLE_REVIEW_URL_BASE = "https://search.google.com/local/writereview?placeid=";

// Place IDs are 20+ characters of letters, digits, "-" and "_" (usually starting ChIJ). No dots or slashes,
// so a web address can never be mistaken for one.
const PLACE_ID = /^[A-Za-z0-9_-]{20,255}$/;

/** Is this text a bare Place ID (rather than a web address)? */
export const isGooglePlaceId = (value: string) => PLACE_ID.test(value.trim());

export const googleReviewUrlFromPlaceId = (placeId: string) =>
  `${GOOGLE_REVIEW_URL_BASE}${encodeURIComponent(placeId.trim())}`;

/** The Place ID inside one of our own review links, or null for any other link (such as a g.page one). */
export function placeIdFromGoogleReviewUrl(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "search.google.com" || parsed.pathname !== "/local/writereview") return null;
    const id = parsed.searchParams.get("placeid");
    return id && isGooglePlaceId(id) ? id : null;
  } catch {
    return null;
  }
}

/** What the owner typed -> what gets saved: a bare Place ID becomes the full review link; anything else is kept as typed. */
export function normaliseGoogleReviewInput(input: string): string {
  const trimmed = (input ?? "").trim();
  return isGooglePlaceId(trimmed) ? googleReviewUrlFromPlaceId(trimmed) : trimmed;
}

/** What the owner sees in the box: just the Place ID when the saved link is one of ours, otherwise the link itself. */
export function googleReviewDisplayValue(savedUrl: string): string {
  return placeIdFromGoogleReviewUrl(savedUrl) ?? savedUrl;
}
