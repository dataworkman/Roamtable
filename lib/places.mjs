// Google Places client. Every call is logged, and a call is refused once it
// would cost more than api.monthly_budget_usd beyond the free monthly calls
// (0 means: stop when the free calls are used up).
import { config, logApiCall, monthSpendUsd, monthUsage } from "./db.mjs";

const PLACES_API = "https://places.googleapis.com/v1";
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;
// Sent to Google for keys that are restricted by HTTP referrer.
const API_REFERER = process.env.GOOGLE_API_REFERER;

// Thrown when further calls are pointless for now: the free allowance or our
// own monthly ceiling is reached, or Google's quota for the project.
export class BudgetError extends Error {}

async function google(endpoint, path, { citySlug, method = "GET", fieldMask, body } = {}) {
  if (!API_KEY) throw new Error("GOOGLE_MAPS_API_KEY is not set");
  const price = config.api.estimated_cost_usd[endpoint];
  const usage = monthUsage().find((entry) => entry.endpoint === endpoint);
  const cost = usage.calls >= usage.free ? price : 0;
  const spent = monthSpendUsd();
  if (spent + cost > config.api.monthly_budget_usd) {
    throw new BudgetError(
      `Monthly limit reached: ${usage.calls} of ${usage.free} free ${endpoint} calls used, ` +
        `$${spent.toFixed(2)} of $${config.api.monthly_budget_usd} allowed beyond that`,
    );
  }
  const headers = { "X-Goog-Api-Key": API_KEY };
  if (fieldMask) headers["X-Goog-FieldMask"] = fieldMask;
  if (API_REFERER) headers.Referer = API_REFERER;
  if (body) headers["Content-Type"] = "application/json";
  let ok = false;
  try {
    const response = await fetch(`${PLACES_API}/${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 429) throw new BudgetError(data.error?.message ?? "Google API quota exceeded");
    if (!response.ok) throw new Error(data.error?.message ?? `Google API HTTP ${response.status}`);
    ok = true;
    return data;
  } finally {
    // Failed requests are not billed.
    logApiCall(endpoint, citySlug, ok ? price : 0, ok);
  }
}

const NEARBY_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.rating",
  "places.userRatingCount",
  "places.location",
  "places.businessStatus",
  "places.primaryType",
  "places.primaryTypeDisplayName",
  "places.addressComponents",
  "places.websiteUri",
  "places.photos",
].join(",");

export async function searchNearby({ lat, lng, radius }, citySlug) {
  const data = await google("nearby_search", "places:searchNearby", {
    citySlug,
    method: "POST",
    fieldMask: NEARBY_FIELD_MASK,
    body: {
      locationRestriction: {
        circle: { center: { latitude: lat, longitude: lng }, radius },
      },
      includedTypes: ["restaurant"],
      maxResultCount: 20,
    },
  });
  return data.places ?? [];
}

// Text Search returns up to 20 places per page and 3 pages per query, ranked
// by relevance, so large destinations use several queries over a rectangle
// instead of Nearby Search tiles (which stop at 20 places each).
// minRating works in steps of 0.5 (Google rounds 4.2 up to 4.5); filtering
// out lower-rated places leaves the 60 slots per query to stronger candidates.
export async function searchText({ query, rectangle, pageToken, minRating }, citySlug) {
  const data = await google("text_search", "places:searchText", {
    citySlug,
    method: "POST",
    fieldMask: `${NEARBY_FIELD_MASK},nextPageToken`,
    body: {
      textQuery: query,
      includedType: "restaurant",
      locationRestriction: { rectangle },
      pageSize: 20,
      ...(minRating && { minRating }),
      ...(pageToken && { pageToken }),
    },
  });
  return { places: data.places ?? [], nextPageToken: data.nextPageToken ?? null };
}

// Returns a short-lived image URL on Google's CDN that carries no API key.
export async function photoUri(photoName, width, citySlug) {
  const data = await google(
    "place_photo",
    `${photoName}/media?maxWidthPx=${width}&skipHttpRedirect=true`,
    { citySlug },
  );
  return data.photoUri ?? null;
}

// Reviews, Google's review summary and editorial summary for one place, used only to write our
// own short description. Google's terms do not allow storing review text, so
// callers must not save the result.
export async function placeReviews(placeId, citySlug) {
  return google("place_details", `places/${placeId}`, {
    citySlug,
    fieldMask: "displayName,editorialSummary,reviews,reviewSummary,generativeSummary",
  });
}
