// Batch refresh: fetch restaurant candidates for a destination, score them,
// run the sanity checks and store the ranked list. Public pages read only
// from the database, so this is the only place that searches Google Places.
//
//   node --env-file=.env scripts/refresh.mjs charleston-sc savannah-ga
//   node --env-file=.env scripts/refresh.mjs --all
//   node --env-file=.env scripts/refresh.mjs --oldest 3   (least recently refreshed)
//   node --env-file=.env scripts/refresh.mjs --new 98     (never-refreshed ones, up to 98 calls)
import { config, db, now, rerankCity, seedCities, slugify, monthSpendUsd, monthUsage } from "../lib/db.mjs";
import { BudgetError, searchNearby, searchText } from "../lib/places.mjs";
import {
  distanceMeters,
  isChain,
  poolStats,
  sanityFlags,
  scoreCandidate,
  searchTiles,
} from "../lib/ranking.mjs";

// Two-letter state from the address, e.g. "VA"; null when Google omits it.
function stateOf(place) {
  const match = (place.addressComponents ?? []).find((component) =>
    component.types?.includes("administrative_area_level_1"),
  );
  return match?.shortText ?? null;
}

// Host and path without tracking parameters, e.g. "los-agaves.com/".
function websiteKey(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return `site:${hostname.replace(/^www\./, "")}${pathname}`;
  } catch {
    return null;
  }
}

function neighborhoodOf(place) {
  const components = place.addressComponents ?? [];
  for (const type of ["neighborhood", "sublocality_level_1", "sublocality", "locality"]) {
    const match = components.find((component) => component.types?.includes(type));
    if (match) return match.longText;
  }
  return null;
}

const LARGE = config.large_destinations ?? { slugs: [], queries: [], pages_per_query: 0 };
const isLarge = (city) => LARGE.slugs.includes(city.slug);

// Smallest latitude/longitude box that holds every search circle.
function boundingRectangle(centers) {
  const box = centers.map(({ lat, lng, radius }) => {
    const dLat = radius / 111320;
    const dLng = radius / (111320 * Math.cos((lat * Math.PI) / 180));
    return [lat - dLat, lng - dLng, lat + dLat, lng + dLng];
  });
  return {
    low: { latitude: Math.min(...box.map((b) => b[0])), longitude: Math.min(...box.map((b) => b[1])) },
    high: { latitude: Math.max(...box.map((b) => b[2])), longitude: Math.max(...box.map((b) => b[3])) },
  };
}

// Nearby Search tiles everywhere. Large destinations add several paged Text
// Search queries, because 20 places per tile miss well-known spots there.
// The queries leave out the city name so places with another postal town
// (Lake Buena Vista inside Orlando's area) are not ranked down.
async function* searchResults(city, centers) {
  for (const center of centers) {
    for (const tile of searchTiles(center)) yield* await searchNearby(tile, city.slug);
  }
  if (!isLarge(city)) return;
  const rectangle = boundingRectangle(centers);
  for (const query of LARGE.queries) {
    let pageToken = null;
    for (let page = 0; page < LARGE.pages_per_query; page++) {
      const result = await searchText({ query, rectangle, pageToken, minRating: LARGE.min_rating }, city.slug);
      yield* result.places;
      pageToken = result.nextPageToken;
      if (!pageToken) break;
    }
  }
}

// Upper bound on the API calls one refresh of the destination makes.
function searchCost(city) {
  return {
    nearby: JSON.parse(city.centers_json).reduce((sum, center) => sum + searchTiles(center).length, 0),
    text: isLarge(city) ? LARGE.queries.length * LARGE.pages_per_query : 0,
  };
}

async function fetchCandidates(city) {
  const centers = JSON.parse(city.centers_json);
  const byId = new Map();
  for await (const place of searchResults(city, centers)) {
    if (!place.id || !place.location) continue;
    const location = { lat: place.location.latitude, lng: place.location.longitude };
    if (!centers.some((c) => distanceMeters(c, location) <= c.radius)) continue;
    // A search circle can cross a state line (Alexandria, VA reaches
    // National Harbor, MD); those places belong to another destination.
    const state = stateOf(place);
    if (state && state !== city.state) continue;
    byId.set(place.id, place);
  }
  const candidates = [...byId.values()].map((place) => {
    // Some listings pad the name with keywords: "Name | Restaurant In Town".
    const name = (place.displayName?.text ?? "").split(" | ")[0].trim();
    const chain = isChain(name);
    const input = { rating: place.rating, reviews: place.userRatingCount, chain };
    return {
      place,
      name,
      chain,
      input,
      flags: sanityFlags({ ...input, businessStatus: place.businessStatus, primaryType: place.primaryType }),
    };
  });
  const pool = poolStats(candidates.map((candidate) => candidate.input));
  for (const candidate of candidates) candidate.score = scoreCandidate(candidate.input, pool);
  return candidates;
}

function storeCity(city, candidates) {
  const verifiedAt = now();
  const keep = candidates.sort((a, b) => b.score - a.score).slice(0, config.selection.candidates_stored);
  // A second location of the same restaurant should not take another slot.
  // Branches can differ in name ("Los Agaves" / "Los Agaves Restaurant") but
  // share a website.
  const seen = new Set();
  for (const candidate of keep) {
    const keys = [slugify(candidate.name), websiteKey(candidate.place.websiteUri)].filter(Boolean);
    if (keys.some((key) => seen.has(key))) candidate.flags.push("duplicate");
    for (const key of keys) seen.add(key);
  }
  const upsert = db.prepare(`
    INSERT INTO restaurants (
      city_id, name, slug, place_id, internal_score, cuisine, category, neighborhood,
      photo_reference, google_maps_url, official_website_url, last_verified_at,
      active, is_chain, flags_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT (city_id, place_id) DO UPDATE SET
      name = excluded.name, slug = excluded.slug, internal_score = excluded.internal_score,
      cuisine = excluded.cuisine, category = excluded.category,
      neighborhood = COALESCE(restaurants.neighborhood, excluded.neighborhood),
      photo_reference = excluded.photo_reference, google_maps_url = excluded.google_maps_url,
      official_website_url = COALESCE(restaurants.official_website_url, excluded.official_website_url),
      last_verified_at = excluded.last_verified_at, active = 1,
      is_chain = excluded.is_chain, flags_json = excluded.flags_json
    RETURNING id
  `);
  const snapshot = db.prepare(`
    INSERT INTO ranking_snapshots
      (restaurant_id, rating_input, review_volume_input, derived_score, rank, captured_at)
    VALUES (?, ?, ?, ?, (SELECT rank FROM restaurants WHERE id = ?), ?)
  `);
  const storeRaw = config.storage.store_raw_google_inputs;

  db.exec("BEGIN");
  try {
    db.prepare("UPDATE restaurants SET active = 0, rank = NULL WHERE city_id = ?").run(city.id);
    const stored = keep.map((candidate) => {
      const { place, name } = candidate;
      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}&query_place_id=${encodeURIComponent(place.id)}`;
      const { id } = upsert.get(
        city.id, name, slugify(name), place.id, candidate.score,
        place.primaryTypeDisplayName?.text ?? null, place.primaryType ?? null,
        neighborhoodOf(place), place.photos?.[0]?.name ?? null, mapsUrl,
        place.websiteUri ?? null, verifiedAt, candidate.chain ? 1 : 0,
        JSON.stringify(candidate.flags),
      );
      return { id, candidate };
    });
    rerankCity(city.id);
    for (const { id, candidate } of stored) {
      snapshot.run(
        id,
        storeRaw ? (candidate.input.rating ?? null) : null,
        storeRaw ? (candidate.input.reviews ?? null) : null,
        candidate.score, id, verifiedAt,
      );
    }
    db.prepare("UPDATE cities SET last_refreshed_at = ? WHERE id = ?").run(verifiedAt, city.id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return keep;
}

// Ratings and review counts are printed for the sanity review only; they are
// not written to the database unless storage.store_raw_google_inputs is on.
function printReview(city, candidates) {
  const ranks = new Map(
    db.prepare("SELECT place_id, rank FROM restaurants WHERE city_id = ?").all(city.id)
      .map((row) => [row.place_id, row.rank]),
  );
  console.log(`\n${city.name}, ${city.state} — ${candidates.length} stored candidates`);
  for (const candidate of candidates.slice(0, config.selection.top_internal + 5)) {
    const rank = ranks.get(candidate.place.id);
    console.log(
      [
        (rank ? `#${rank}` : "—").padEnd(4),
        candidate.score.toFixed(1).padStart(5),
        `${candidate.input.rating ?? "?"}★`.padEnd(5),
        String(candidate.input.reviews ?? 0).padStart(6),
        candidate.name.slice(0, 38).padEnd(38),
        (candidate.place.primaryTypeDisplayName?.text ?? "").slice(0, 24).padEnd(24),
        candidate.flags.join(","),
      ].join("  "),
    );
  }
}

seedCities();
// Destinations that have never been refreshed, in list order, then large
// destinations refreshed before their search changed, as many as fit in
// `calls` Nearby Search requests (and the daily Text Search allowance). Used
// by the daily timer so destinations fill in without running past Google's
// daily quotas.
function newDestinations(calls) {
  const stale = db
    .prepare("SELECT * FROM cities WHERE active = 1 AND last_refreshed_at < ? ORDER BY priority")
    .all(LARGE.refill_refreshed_before ?? "")
    .filter(isLarge);
  const never = db.prepare("SELECT * FROM cities WHERE active = 1 AND last_refreshed_at IS NULL ORDER BY priority").all();
  const picked = [];
  const used = { nearby: 0, text: 0 };
  for (const city of [...never, ...stale]) {
    const cost = searchCost(city);
    if (used.nearby + cost.nearby > calls || used.text + cost.text > (LARGE.text_calls_per_day ?? 0)) break;
    picked.push(city);
    used.nearby += cost.nearby;
    used.text += cost.text;
  }
  return picked;
}

const args = process.argv.slice(2);
const oldest = args.indexOf("--oldest");
const fresh = args.indexOf("--new");
const cities = args.includes("--all")
  ? db.prepare("SELECT * FROM cities WHERE active = 1 ORDER BY priority").all()
  : fresh !== -1
    ? newDestinations(Number(args[fresh + 1]) || 98)
    : oldest !== -1
      ? db
          .prepare("SELECT * FROM cities WHERE active = 1 ORDER BY last_refreshed_at IS NOT NULL, last_refreshed_at, priority LIMIT ?")
          .all(Number(args[oldest + 1]) || 1)
      : args.map((slug) => {
        const city = db.prepare("SELECT * FROM cities WHERE slug = ?").get(slug);
        if (!city) throw new Error(`Unknown destination: ${slug}`);
        return city;
      });
if (cities.length === 0) {
  if (fresh !== -1) {
    console.log("No new destinations to fill.");
    process.exit(0);
  }
  console.log("Usage: node --env-file=.env scripts/refresh.mjs <city-slug>… | --all | --oldest <n> | --new [calls]");
  process.exit(1);
}

for (const city of cities) {
  try {
    const candidates = await fetchCandidates(city);
    printReview(city, storeCity(city, candidates));
  } catch (error) {
    // A city is only written once all of its searches succeeded.
    console.error(`\n${city.name}: ${error.message}`);
    if (error instanceof BudgetError) break;
  }
}
const calls = monthUsage().map((usage) => `${usage.endpoint} ${usage.calls}/${usage.free} free`).join(", ");
console.log(
  `\nAPI this month: ${calls}; est. billable $${monthSpendUsd().toFixed(2)} of $${config.api.monthly_budget_usd} allowed`,
);
