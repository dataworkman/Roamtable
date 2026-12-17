// SQLite storage for destinations, curated restaurants, ranking history,
// API usage and analytics events.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  isLargeCity,
  largeMinPopulation,
  orderByNeighborhoodCap,
  publicListLength,
  scaledNeighborhoodCap,
  tierForPopulation,
} from "./coverage.mjs";

export const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
export const config = JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8"));

export const db = new DatabaseSync(process.env.DB_PATH ?? join(ROOT, "data", "roamtable.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS cities (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    centers_json TEXT NOT NULL,
    priority INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    last_refreshed_at TEXT
  );

  -- rank is 1..N among publishable candidates and NULL otherwise. The public
  -- site shows rank <= the city's list length: selection.top_public, or
  -- selection.top_public_large for a large city. Rows are kept when a place
  -- drops out (active = 0) so editorial text survives if it comes back.
  CREATE TABLE IF NOT EXISTS restaurants (
    id INTEGER PRIMARY KEY,
    city_id INTEGER NOT NULL REFERENCES cities(id),
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    place_id TEXT NOT NULL,
    rank INTEGER,
    internal_score REAL,
    cuisine TEXT,
    category TEXT,
    neighborhood TEXT,
    short_description TEXT,
    recommended_items_json TEXT,
    photo_reference TEXT, -- unused; kept so existing databases need no migration
    google_maps_url TEXT,
    official_website_url TEXT,
    last_verified_at TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    is_chain INTEGER NOT NULL DEFAULT 0,
    flags_json TEXT NOT NULL DEFAULT '[]',
    excluded INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    UNIQUE (city_id, place_id)
  );

  -- rating_input / review_volume_input stay NULL unless
  -- storage.store_raw_google_inputs is enabled in config.json.
  CREATE TABLE IF NOT EXISTS ranking_snapshots (
    id INTEGER PRIMARY KEY,
    restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
    rating_input REAL,
    review_volume_input INTEGER,
    derived_score REAL,
    rank INTEGER,
    captured_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_calls (
    id INTEGER PRIMARY KEY,
    endpoint TEXT NOT NULL,
    city_slug TEXT,
    estimated_cost_usd REAL NOT NULL,
    ok INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    city_slug TEXT,
    restaurant_id INTEGER,
    value TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_type_created ON events (type, created_at);

  -- Remembers that the one-time editorial seed has been copied into this
  -- database. Rows are only inserted, never updated or deleted, by startup.
  CREATE TABLE IF NOT EXISTS editorial_applied (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
`);

// Columns added after the first release; CREATE TABLE IF NOT EXISTS leaves
// existing databases without them.
function addColumn(table, name, ddl) {
  const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
}
addColumn("restaurants", "pinned", "INTEGER NOT NULL DEFAULT 0");
addColumn("restaurants", "center_index", "INTEGER");
addColumn("cities", "population", "INTEGER");
addColumn("cities", "tier", "TEXT");
addColumn("cities", "island", "INTEGER NOT NULL DEFAULT 0");
addColumn("cities", "no_expand", "INTEGER NOT NULL DEFAULT 0");
addColumn("cities", "centers_locked", "INTEGER NOT NULL DEFAULT 0");
addColumn("cities", "neighborhood_centers_json", "TEXT");
// effective_radius_m is the primary center's search radius after expansion.
// radius_base_m is the unexpanded radius that 2x and the tier cap are measured
// from. radius_mode is "hand" or "auto" so a scale saved for one geometry is
// not applied to the other.
addColumn("cities", "effective_radius_m", "INTEGER");
addColumn("cities", "radius_base_m", "INTEGER");
addColumn("cities", "radius_scale", "REAL NOT NULL DEFAULT 1");
addColumn("cities", "radius_mode", "TEXT");
// Filled once from data/introductions.json. After editorial_applied records
// that seed, this column is only changed by hand.
addColumn("cities", "introduction", "TEXT");

export function now() {
  return new Date().toISOString();
}

export function monthStart() {
  const date = new Date();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
}

export function slugify(text) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’‘`]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function seedCities() {
  const cities = JSON.parse(readFileSync(join(ROOT, "data", "cities.json"), "utf8"));
  const upsert = db.prepare(`
    INSERT INTO cities (
      name, state, slug, latitude, longitude, centers_json, priority,
      population, tier, island, no_expand, centers_locked, neighborhood_centers_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (slug) DO UPDATE SET
      name = excluded.name, state = excluded.state, latitude = excluded.latitude,
      longitude = excluded.longitude, centers_json = excluded.centers_json,
      priority = excluded.priority, population = excluded.population, tier = excluded.tier,
      island = excluded.island, no_expand = excluded.no_expand,
      centers_locked = excluded.centers_locked,
      neighborhood_centers_json = COALESCE(excluded.neighborhood_centers_json, cities.neighborhood_centers_json)
  `);
  cities.forEach((city, index) => {
    if (city.population == null) throw new Error(`Missing population for ${city.name}, ${city.state}`);
    const slug = slugify(`${city.name} ${city.state}`);
    const [first] = city.centers;
    const tier = tierForPopulation(city.population, config.tiers);
    upsert.run(
      city.name, city.state, slug, first.lat, first.lng, JSON.stringify(city.centers), index + 1,
      city.population, tier, city.island ? 1 : 0, city.no_expand ? 1 : 0, city.centers_locked ? 1 : 0,
      city.neighborhood_centers ? JSON.stringify(city.neighborhood_centers) : null,
    );
  });
}

// Blocking flags keep a candidate out of the ranked list. National chains
// (data/chains.json) are blocked when ranking.exclude_national_chains is on;
// otherwise they stay in and only carry ranking.chain_penalty.
const BLOCKING_FLAGS = new Set(["closed", "not_restaurant", "low_reviews", "duplicate"]);
if (config.ranking.exclude_national_chains) BLOCKING_FLAGS.add("chain");

export function isPublishable(restaurant) {
  if (!restaurant.active || restaurant.excluded) return false;
  return !hasBlockingFlag(restaurant);
}

// Eligible to be ranked from rows already stored. `active` is ignored so a
// short list can be filled by reactivating a stored row. Excluded and blocked
// places (closed, not a restaurant, low reviews, duplicate, chain) stay out.
function isEligibleStored(restaurant) {
  if (restaurant.excluded) return false;
  return !hasBlockingFlag(restaurant);
}

function hasBlockingFlag(restaurant) {
  return JSON.parse(restaurant.flags_json).some((flag) => BLOCKING_FLAGS.has(flag));
}

// Rank already stored in the database is the published order. Unranked rows
// follow that sequence, then stored score, then id.
function compareStoredOrder(a, b) {
  const aUnranked = a.rank == null;
  const bUnranked = b.rank == null;
  if (aUnranked !== bUnranked) return aUnranked ? 1 : -1;
  if (!aUnranked && a.rank !== b.rank) return a.rank - b.rank;
  const byScore = (b.internal_score ?? 0) - (a.internal_score ?? 0);
  if (byScore !== 0) return byScore;
  return a.id - b.id;
}

export function isUnblocked(flags) {
  return !flags.some((flag) => BLOCKING_FLAGS.has(flag));
}

function publicationOptions() {
  return {
    topPublic: config.selection.top_public,
    topPublicLarge: config.selection.top_public_large,
    minPopulation: largeMinPopulation(config.tiers),
    caps: config.neighborhoods.cap_per_neighborhood,
  };
}

// List length and per-neighborhood cap for one destination. Large cities
// (T5, population >= 300,000, neighborhood centers) publish 20 with the cap
// scaled from 3 to 6. Every other destination stays at 10.
export function cityPublication(city) {
  const options = publicationOptions();
  return {
    large: isLargeCity(city, options),
    top: publicListLength(city, options),
    cap: scaledNeighborhoodCap(city, options),
  };
}

// A pinned place (an editor's pick, such as a city's signature spot) always
// makes the public list: if it sits below the cut, it takes the last unpinned
// public slot. Pins are applied after ordering, so an editor's pick can
// exceed the neighborhood cap.
function applyPins(ordered, top) {
  for (const row of ordered.filter((restaurant) => restaurant.pinned)) {
    if (ordered.indexOf(row) < top) continue;
    const slot = ordered.slice(0, top).findLastIndex((restaurant) => !restaurant.pinned);
    if (slot < 0) continue;
    ordered.splice(ordered.indexOf(row), 1);
    ordered.splice(slot, 0, row);
  }
}

// Published order comes from restaurants already stored. A city that already
// has ranks keeps that sequence. Score and the neighborhood cap are used only
// before any rank is stored (the first ranking). When the active list is
// shorter than the public length, the next eligible stored rows fill it,
// including ones that were previously left inactive. This does not call Google.
function orderCityRestaurants(rows, { cap, top }) {
  const active = rows.filter(isPublishable);
  const hasStoredOrder = active.some((row) => row.rank != null);
  const ordered = hasStoredOrder
    ? [...active].sort(compareStoredOrder)
    : orderByNeighborhoodCap(
        active.map((row) => ({
          ...row,
          score: row.internal_score,
          neighborhoodId: row.center_index,
        })),
        { cap, top },
      );
  if (ordered.length >= top) return ordered;
  const seen = new Set(ordered.map((row) => row.id));
  const fillers = rows
    .filter((row) => !row.active && isEligibleStored(row) && !seen.has(row.id))
    .sort(compareStoredOrder);
  for (const row of fillers) {
    if (ordered.length >= top) break;
    ordered.push(row);
  }
  return ordered;
}

export function rerankCity(cityId) {
  const city = db.prepare("SELECT * FROM cities WHERE id = ?").get(cityId);
  const rows = db.prepare("SELECT * FROM restaurants WHERE city_id = ? ORDER BY id").all(cityId);
  const setRank = db.prepare("UPDATE restaurants SET rank = ? WHERE id = ?");
  const reactivate = db.prepare("UPDATE restaurants SET active = 1 WHERE id = ?");
  const { top, cap } = cityPublication(city);
  const ordered = orderCityRestaurants(rows, { cap, top });
  applyPins(ordered, top);
  // Smaller cities still store an internal bench through top_internal (20),
  // of which 10 are public. A large city's public list is already 20, so
  // ranks 11–20 stay assigned instead of being cleared.
  const rankThrough = Math.max(top, config.selection.top_internal);
  const ranks = new Map(ordered.slice(0, rankThrough).map((row, index) => [row.id, index + 1]));
  for (const row of rows) {
    const rank = ranks.get(row.id) ?? null;
    setRank.run(rank, row.id);
    // Filling a short list reactivates a stored row. It does not delete one,
    // and it does not clear a stored description.
    if (rank != null && !row.active) reactivate.run(row.id);
  }
}

// Google bills each SKU only past its free monthly calls, so the estimate
// counts this month's successful calls per endpoint against that allowance.
// api_calls.estimated_cost_usd keeps the list price of each call.
export function monthUsage() {
  const calls = new Map(
    db
      .prepare("SELECT endpoint, COUNT(*) AS calls FROM api_calls WHERE ok = 1 AND created_at >= ? GROUP BY endpoint")
      .all(monthStart())
      .map((row) => [row.endpoint, row.calls]),
  );
  return Object.entries(config.api.estimated_cost_usd).map(([endpoint, price]) => {
    const used = calls.get(endpoint) ?? 0;
    const free = config.api.free_calls_per_month?.[endpoint] ?? 0;
    return { endpoint, calls: used, free, billableUsd: Math.max(0, used - free) * price };
  });
}

export function monthSpendUsd() {
  return monthUsage().reduce((total, usage) => total + usage.billableUsd, 0);
}

export function logApiCall(endpoint, citySlug, costUsd, ok) {
  db.prepare(
    "INSERT INTO api_calls (endpoint, city_slug, estimated_cost_usd, ok, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(endpoint, citySlug ?? null, costUsd, ok ? 1 : 0, now());
}

export function logEvent(type, { citySlug = null, restaurantId = null, value = null } = {}) {
  db.prepare(
    "INSERT INTO events (type, city_slug, restaurant_id, value, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(type, citySlug, restaurantId, value, now());
}

// data/introductions.json and data/descriptions.json are a one-time seed.
// editorial_applied remembers each half. After a half is recorded, later
// starts do not read that file and do not write those columns, so an edit in
// the database stays. Descriptions wait until this database has at least one
// restaurant, so a fresh empty database still receives them on the first start
// after restaurants exist. Empty fields are filled; text already stored is
// left alone. No restaurant row is inserted or deleted.
const EDITORIAL_INTRODUCTIONS = "introductions";
const EDITORIAL_DESCRIPTIONS = "descriptions";

function editorialMarked(id) {
  return db.prepare("SELECT applied_at FROM editorial_applied WHERE id = ?").get(id) ?? null;
}

function markEditorial(id) {
  db.prepare("INSERT OR IGNORE INTO editorial_applied (id, applied_at) VALUES (?, ?)").run(id, now());
}

export function applyEditorial() {
  const introductionsDone = Boolean(editorialMarked(EDITORIAL_INTRODUCTIONS));
  const descriptionsDone = Boolean(editorialMarked(EDITORIAL_DESCRIPTIONS));
  const restaurantCount = db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n;
  const descriptionsPending = !descriptionsDone && restaurantCount === 0;
  if (introductionsDone && (descriptionsDone || descriptionsPending)) {
    return {
      alreadyApplied: true,
      introsApplied: 0,
      unknownIntroSlugs: [],
      filled: 0,
      skippedExisting: 0,
      unmatched: [],
      descriptionsPending,
    };
  }

  let introsApplied = 0;
  const unknownIntroSlugs = [];
  let filled = 0;
  let skippedExisting = 0;
  const unmatched = [];
  db.exec("BEGIN");
  try {
    if (!introductionsDone) {
      const intros = JSON.parse(readFileSync(join(ROOT, "data", "introductions.json"), "utf8"));
      const cityIntro = db.prepare("SELECT introduction FROM cities WHERE slug = ?");
      const setIntro = db.prepare(`
        UPDATE cities SET introduction = ?
        WHERE slug = ? AND (introduction IS NULL OR introduction = '')
      `);
      for (const [slug, text] of Object.entries(intros)) {
        if (typeof text !== "string" || !text.trim()) throw new Error(`Empty introduction for ${slug}`);
        const city = cityIntro.get(slug);
        if (!city) {
          unknownIntroSlugs.push(slug);
          continue;
        }
        if (city.introduction) continue;
        introsApplied += setIntro.run(text.trim(), slug).changes;
      }
      markEditorial(EDITORIAL_INTRODUCTIONS);
    }
    if (!descriptionsDone && restaurantCount > 0) {
      const descriptions = JSON.parse(readFileSync(join(ROOT, "data", "descriptions.json"), "utf8"));
      const find = db.prepare(`
        SELECT id, short_description FROM restaurants
        WHERE name = ? AND city_id = (SELECT id FROM cities WHERE slug = ?)
      `);
      const fill = db.prepare(`
        UPDATE restaurants SET short_description = ?
        WHERE id = ? AND (short_description IS NULL OR short_description = '')
      `);
      for (const entry of descriptions) {
        const slug = entry.slug;
        const name = entry.name;
        const text = entry.text;
        if (typeof text !== "string" || !text.trim()) throw new Error(`Empty description for ${slug} ${name}`);
        const rows = find.all(name, slug);
        if (rows.length === 0) {
          unmatched.push(`${slug}: ${name}`);
          continue;
        }
        for (const row of rows) {
          if (row.short_description) skippedExisting++;
          else filled += fill.run(text.trim(), row.id).changes;
        }
      }
      markEditorial(EDITORIAL_DESCRIPTIONS);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return {
    alreadyApplied: false,
    introsApplied,
    unknownIntroSlugs,
    filled,
    skippedExisting,
    unmatched,
    descriptionsPending: !descriptionsDone && restaurantCount === 0,
  };
}
