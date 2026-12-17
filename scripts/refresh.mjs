// First list for a destination that has no stored ranks yet. Public pages
// read rank from the database. This file is the only place that searches
// Google Places, and only for that first list.
//
//   node --env-file=.env scripts/refresh.mjs charleston-sc savannah-ga
//   node --env-file=.env scripts/refresh.mjs --all
//   node --env-file=.env scripts/refresh.mjs --oldest 3   (least recently refreshed)
//   node --env-file=.env scripts/refresh.mjs --new 98     (never-refreshed ones, up to 98 calls)
//   node --env-file=.env scripts/refresh.mjs --recluster austin-tx
//
// A city that already has any restaurant rank is left untouched: no Google
// call and no database write. The log line is "skipped: already ranked".
// scripts/big-queue.sh runs this once per queued slug so new regions spread
// across days. There is no flag that turns Google back on for a ranked city.
// To re-rank rows already stored, with no Google calls:
//   node scripts/rerank.mjs
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config, db, isUnblocked, now, rerankCity, seedCities, slugify, monthSpendUsd, monthUsage, ROOT } from "../lib/db.mjs";
import { BudgetError, searchNearby, searchText } from "../lib/places.mjs";
import {
  distanceMeters,
  isChain,
  poolStats,
  sanityFlags,
  scoreCandidate,
  searchTiles,
} from "../lib/ranking.mjs";
import {
  coverageParams,
  isClearlyDifferentLocality,
  kmeans,
  nearestCenterIndex,
  neighborhoodCount,
  nextExpansion,
  scaledRadius,
} from "../lib/coverage.mjs";
import { loadCities, saveCities } from "../lib/cities.mjs";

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

function localityOf(place) {
  const match = (place.addressComponents ?? []).find((component) => component.types?.includes("locality"));
  return match?.longText ?? null;
}

const COVERAGE = coverageParams(config);

function tierCapM(tier) {
  if (!Object.hasOwn(config.expansion.tier_cap_m, tier)) return null;
  return config.expansion.tier_cap_m[tier];
}

function neighborhoodCentersOf(city) {
  if (!city.neighborhood_centers_json) return null;
  const parsed = JSON.parse(city.neighborhood_centers_json);
  const centers = Array.isArray(parsed) ? parsed : parsed.centers;
  return centers?.length ? centers : null;
}

// "auto" once generated neighborhood centers exist and the city is not locked.
// --recluster forces the hand-set centers so the broad search can be reclustered.
function centerMode(city, recluster) {
  if (recluster || city.centers_locked) return "hand";
  if (neighborhoodCentersOf(city)) return "auto";
  return "hand";
}

function baseCenters(city, mode) {
  if (mode === "auto") return neighborhoodCentersOf(city).map((center) => ({ ...center }));
  return JSON.parse(city.centers_json).map((center) => ({ ...center }));
}

function withScale(centers, city, mode) {
  const cap = tierCapM(city.tier);
  const scale = cap != null && city.radius_mode === mode ? Number(city.radius_scale || 1) : 1;
  return centers.map((center) => ({
    lat: center.lat,
    lng: center.lng,
    baseRadius: center.radius,
    radius: scaledRadius(center.radius, scale, cap, config.expansion.max_radius_factor),
  }));
}

function centersForPrimary(centers, primaryRadius, tier) {
  const scale = primaryRadius / centers[0].baseRadius;
  const cap = tierCapM(tier);
  return centers.map((center) => ({
    ...center,
    radius: scaledRadius(center.baseRadius, scale, cap, config.expansion.max_radius_factor),
  }));
}

function planningCenters(city) {
  if (!city.centers_locked && neighborhoodCentersOf(city)) return neighborhoodCentersOf(city);
  return JSON.parse(city.centers_json);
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

// Upper bound used by --new. Expansion can repeat Nearby Search; Text Search
// is counted once (a large destination that is still short of 10 publishable
// places would also repeat it, and the monthly budget check still stops that).
function searchCost(city) {
  const tiles = planningCenters(city).reduce((sum, center) => sum + searchTiles(center).length, 0);
  const extraPasses = !city.no_expand && tierCapM(city.tier) != null ? config.expansion.max_steps : 0;
  return {
    nearby: tiles * (1 + extraPasses),
    text: isLarge(city) ? LARGE.queries.length * LARGE.pages_per_query : 0,
  };
}

function acceptPlace(place, city, centers) {
  if (!place.id || !place.location) return false;
  const location = { lat: place.location.latitude, lng: place.location.longitude };
  if (!centers.some((center) => distanceMeters(center, location) <= center.radius)) return false;
  // A search circle can cross a state line (Alexandria, VA reaches
  // National Harbor, MD); those places belong to another destination.
  const state = stateOf(place);
  if (state && state !== city.state) return false;
  // Island towns: a locality that names a different town (Mackinaw City,
  // Brunswick) is not this destination. A missing locality is kept.
  if (city.island && isClearlyDifferentLocality(city.name, localityOf(place))) return false;
  return true;
}

function placeLocation(place) {
  return { lat: place.location.latitude, lng: place.location.longitude };
}

// Collects one full pass. A budget stop mid-pass returns the places already
// received; the caller decides whether a partial pass is usable.
async function collectPlaces(city, centers) {
  const byId = new Map();
  try {
    for await (const place of searchResults(city, centers)) {
      if (!acceptPlace(place, city, centers)) continue;
      byId.set(place.id, place);
    }
    return { byId, budgetExhausted: false };
  } catch (error) {
    if (error instanceof BudgetError) return { byId, budgetExhausted: true };
    throw error;
  }
}

function unblockedIds(byId) {
  const ids = new Set();
  for (const place of byId.values()) {
    const name = (place.displayName?.text ?? "").split(" | ")[0].trim();
    const flags = sanityFlags({
      rating: place.rating,
      reviews: place.userRatingCount,
      chain: isChain(name),
      businessStatus: place.businessStatus,
      primaryType: place.primaryType,
    });
    if (isUnblocked(flags)) ids.add(place.id);
  }
  return ids;
}

function roundCoord(value) {
  return Math.round(value * 1e6) / 1e6;
}

function persistNeighborhoods(city, centers) {
  const path = join(ROOT, "data", "cities.json");
  const cities = loadCities(path);
  const match = cities.find((entry) => slugify(`${entry.name} ${entry.state}`) === city.slug);
  if (!match) throw new Error(`Cannot persist neighborhoods; ${city.slug} is not in cities.json`);
  const block = {
    source: "auto",
    generated_at: now(),
    centers: centers.map((center) => ({
      lat: roundCoord(center.lat),
      lng: roundCoord(center.lng),
      radius: config.neighborhoods.radius_m,
    })),
  };
  match.neighborhood_centers = block;
  saveCities(path, cities);
  const radius = config.neighborhoods.radius_m;
  db.prepare(`
    UPDATE cities
    SET neighborhood_centers_json = ?, radius_scale = 1, radius_mode = 'auto',
        radius_base_m = ?, effective_radius_m = ?
    WHERE id = ?
  `).run(JSON.stringify(block), radius, radius, city.id);
  return block.centers;
}

function persistRadius(city, centers, mode) {
  const primary = centers[0];
  const scale = primary.radius / primary.baseRadius;
  db.prepare(`
    UPDATE cities
    SET effective_radius_m = ?, radius_scale = ?, radius_base_m = ?, radius_mode = ?
    WHERE id = ?
  `).run(Math.round(primary.radius), scale, Math.round(primary.baseRadius), mode, city.id);
}

async function fetchCandidates(city, { recluster }) {
  const wantsNeighborhoods = neighborhoodCount(city.population, COVERAGE) > 1 && !city.centers_locked;
  const clusterNow = wantsNeighborhoods && (recluster || !neighborhoodCentersOf(city));
  // A recluster searches the original hand-set circles, ignoring a scale that
  // belonged to the previous neighborhood centers.
  const mode = clusterNow ? "hand" : centerMode(city, recluster);
  let centers = clusterNow
    ? baseCenters(city, "hand").map((center) => ({ ...center, baseRadius: center.radius }))
    : withScale(baseCenters(city, mode), city, mode);

  const first = await collectPlaces(city, centers);
  if (first.budgetExhausted) {
    throw new BudgetError("Monthly limit reached before this destination finished its first search");
  }
  const byId = first.byId;
  let groupedCenters = centers;

  if (clusterNow) {
    const points = [...byId.values()].map(placeLocation);
    const k = Math.min(neighborhoodCount(city.population, COVERAGE), points.length);
    if (k >= 2) {
      const { centroids } = kmeans(points, k, {
        seed: config.neighborhoods.kmeans_seed,
        maxIterations: config.neighborhoods.kmeans_iterations,
      });
      groupedCenters = persistNeighborhoods(city, centroids);
      console.log(`  clustered ${points.length} places into ${groupedCenters.length} neighborhoods`);
    } else {
      console.log(`  not enough places to cluster (${points.length})`);
    }
  }

  // Expansion uses the circles just searched. The clustering pass is already
  // the broad search; the new 3.5 km centers are what the next refresh searches.
  const canExpand = !clusterNow && !city.no_expand && tierCapM(city.tier) != null && centers.length > 0;
  if (canExpand) {
    let stepsTaken = 0;
    let addedPublishable;
    let publishable = unblockedIds(byId);
    while (true) {
      const decision = nextExpansion({
        publishable: publishable.size,
        addedPublishable,
        stepsTaken,
        radiusM: centers[0].radius,
        baseRadiusM: centers[0].baseRadius,
        tierCapM: tierCapM(city.tier),
        budgetExhausted: false,
        expansion: config.expansion,
      });
      if (decision.stop) break;
      const expanded = centersForPrimary(centers, decision.nextRadiusM, city.tier);
      const extra = await collectPlaces(city, expanded);
      if (extra.budgetExhausted) {
        for (const [id, place] of extra.byId) byId.set(id, place);
        console.log(`  budget stopped expansion at ${Math.round(centers[0].radius)}m`);
        break;
      }
      const before = publishable;
      for (const [id, place] of extra.byId) byId.set(id, place);
      publishable = unblockedIds(byId);
      addedPublishable = [...publishable].filter((id) => !before.has(id)).length;
      stepsTaken += 1;
      centers = expanded;
      console.log(
        `  radius ${Math.round(centers[0].radius)}m, ${publishable.size} publishable (+${addedPublishable})`,
      );
      if (addedPublishable === 0) break;
    }
  }
  if (!clusterNow) persistRadius(city, centers, mode);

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
  for (const candidate of candidates) {
    candidate.score = scoreCandidate(candidate.input, pool);
    candidate.centerIndex = nearestCenterIndex(placeLocation(candidate.place), groupedCenters);
  }
  return candidates;
}

export function storeCity(city, candidates) {
  const verifiedAt = now();
  // At most candidates_stored Google rows are written. That slice is not the
  // published list: blocked or excluded places in it must not push out a
  // restaurant already stored, and a large city stays at 20 from those rows.
  let keep = candidates.sort((a, b) => b.score - a.score).slice(0, config.selection.candidates_stored);
  const storedRows = db.prepare("SELECT place_id, rank FROM restaurants WHERE city_id = ?").all(city.id);
  const hasStoredOrder = storedRows.some((row) => row.rank != null);
  if (hasStoredOrder) {
    // The published list is already in the database. A Google result may
    // refresh those rows, but it does not add places or replace that order.
    const known = new Set(storedRows.map((row) => row.place_id));
    keep = keep.filter((candidate) => known.has(candidate.place.id));
  }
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
      active, is_chain, flags_json, center_index
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT (city_id, place_id) DO UPDATE SET
      name = excluded.name, slug = excluded.slug, internal_score = excluded.internal_score,
      cuisine = excluded.cuisine, category = excluded.category,
      neighborhood = COALESCE(restaurants.neighborhood, excluded.neighborhood),
      photo_reference = excluded.photo_reference, google_maps_url = excluded.google_maps_url,
      official_website_url = COALESCE(restaurants.official_website_url, excluded.official_website_url),
      last_verified_at = excluded.last_verified_at,
      active = CASE WHEN ? = 1 THEN restaurants.active ELSE 1 END,
      is_chain = excluded.is_chain, flags_json = excluded.flags_json,
      center_index = excluded.center_index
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
    // Leave stored ranks and active flags in place. Clearing both and then
    // reactivating only this Google batch is what dropped large cities under
    // 20 and replaced the database order. rerankCity keeps the stored order
    // and reactivates other stored rows when the public list is short.
    const stored = keep.map((candidate) => {
      const { place, name } = candidate;
      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}&query_place_id=${encodeURIComponent(place.id)}`;
      const { id } = upsert.get(
        city.id, name, slugify(name), place.id, candidate.score,
        place.primaryTypeDisplayName?.text ?? null, place.primaryType ?? null,
        neighborhoodOf(place), place.photos?.[0]?.name ?? null, mapsUrl,
        place.websiteUri ?? null, verifiedAt, candidate.chain ? 1 : 0,
        JSON.stringify(candidate.flags), candidate.centerIndex,
        hasStoredOrder ? 1 : 0,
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
        `n${(candidate.centerIndex ?? 0) + 1}`,
      ].join("  "),
    );
  }
}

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

// True when this destination already has a published order. Any stored rank
// counts, including a rank past the public list.
export function cityHasStoredRanks(cityId) {
  return Boolean(
    db.prepare("SELECT 1 FROM restaurants WHERE city_id = ? AND rank IS NOT NULL LIMIT 1").get(cityId),
  );
}

const USAGE = "Usage: node --env-file=.env scripts/refresh.mjs [--recluster] <city-slug>… | --all | --oldest <n> | --new [calls]";

function parseArgs(argv) {
  const oldest = argv.indexOf("--oldest");
  const fresh = argv.indexOf("--new");
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--oldest" || arg === "--new") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    positional.push(arg);
  }
  return { recluster: argv.includes("--recluster"), oldest, fresh, positional, all: argv.includes("--all"), argv };
}

function lookupSlug(slug) {
  const city = db.prepare("SELECT * FROM cities WHERE slug = ?").get(slug);
  if (!city) throw new Error(`Unknown destination: ${slug}`);
  return city;
}

// Selects destinations without writing. Returns null when the catalog is not
// in the database yet and seedCities() has to run first.
function selectCities(parsed) {
  if (db.prepare("SELECT COUNT(*) AS n FROM cities").get().n === 0) return null;
  if (parsed.all) return db.prepare("SELECT * FROM cities WHERE active = 1 ORDER BY priority").all();
  if (parsed.fresh !== -1) return newDestinations(Number(parsed.argv[parsed.fresh + 1]) || 98);
  if (parsed.oldest !== -1) {
    return db
      .prepare("SELECT * FROM cities WHERE active = 1 ORDER BY last_refreshed_at IS NOT NULL, last_refreshed_at, priority LIMIT ?")
      .all(Number(parsed.argv[parsed.oldest + 1]) || 1);
  }
  if (parsed.positional.some((slug) => !db.prepare("SELECT 1 FROM cities WHERE slug = ?").get(slug))) return null;
  return parsed.positional.map(lookupSlug);
}

// Builds a first list only for destinations that have no stored rank.
// A ranked destination is logged and skipped: no Google call, no database write.
// Returns the process exit code. Does not itself exit, so tests can call it.
export async function runRefresh(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  let cities = selectCities(parsed);
  if (cities === null) {
    seedCities();
    cities = selectCities(parsed);
  }
  if (!parsed.all && parsed.fresh === -1 && parsed.oldest === -1 && parsed.positional.length === 0) {
    console.log(USAGE);
    return 1;
  }
  if (cities.length === 0) {
    if (parsed.fresh !== -1) {
      console.log("No new destinations to fill.");
      return 0;
    }
    console.log(USAGE);
    return 1;
  }

  const unranked = [];
  for (const city of cities) {
    if (cityHasStoredRanks(city.id)) {
      console.log("skipped: already ranked");
      continue;
    }
    unranked.push(city);
  }
  // Ranked cities stop here. seedCities() above runs only when the catalog
  // was missing, which is not this path for a city already in the database.
  if (unranked.length === 0) return 0;

  for (const city of unranked) {
    try {
      const candidates = await fetchCandidates(city, { recluster: parsed.recluster });
      printReview(city, storeCity(city, candidates));
    } catch (error) {
      // The first search has to finish before a city is written. An expansion
      // that hits the budget keeps the places already collected.
      console.error(`\n${city.name}: ${error.message}`);
      if (error instanceof BudgetError) break;
    }
  }
  const calls = monthUsage().map((usage) => `${usage.endpoint} ${usage.calls}/${usage.free} free`).join(", ");
  console.log(
    `\nAPI this month: ${calls}; est. billable $${monthSpendUsd().toFixed(2)} of $${config.api.monthly_budget_usd} allowed`,
  );
  return 0;
}

async function main() {
  process.exit(await runRefresh());
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) await main();
