// Pure coverage rules. No network and no Google calls.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  coverageParams,
  distanceMeters,
  isClearlyDifferentLocality,
  kmeans,
  isLargeCity,
  largeMinPopulation,
  neighborhoodCount,
  nextExpansion,
  orderByNeighborhoodCap,
  publicListLength,
  scaledNeighborhoodCap,
  scaledRadius,
  tierForPopulation,
} from "../lib/coverage.mjs";
import { formatCities as formatCitiesFile } from "../lib/cities.mjs";

const tiers = [
  { id: "T1", max_population: 4999 },
  { id: "T2", max_population: 19999 },
  { id: "T3", max_population: 99999 },
  { id: "T4", max_population: 299999 },
  { id: "T5", max_population: null },
];
const countParams = {
  tiers,
  t5_population_divisor: 250000,
  t5_min: 3,
  t5_max: 6,
  t4_count: 2,
};
const expansion = {
  min_publishable: 10,
  radius_multiplier: 1.5,
  max_steps: 2,
  max_radius_factor: 2,
};

test("tier boundaries and neighborhood counts", () => {
  assert.equal(tierForPopulation(4999, tiers), "T1");
  assert.equal(tierForPopulation(5000, tiers), "T2");
  assert.equal(tierForPopulation(19999, tiers), "T2");
  assert.equal(tierForPopulation(20000, tiers), "T3");
  assert.equal(tierForPopulation(99999, tiers), "T3");
  assert.equal(tierForPopulation(100000, tiers), "T4");
  assert.equal(tierForPopulation(299999, tiers), "T4");
  assert.equal(tierForPopulation(300000, tiers), "T5");

  assert.equal(neighborhoodCount(452, countParams), 1);
  assert.equal(neighborhoodCount(19929, countParams), 1);
  assert.equal(neighborhoodCount(250000, countParams), 2);
  assert.equal(neighborhoodCount(299999, countParams), 2);
  // ceil(300000/250000) = 2, then the T5 floor raises it to 3.
  assert.equal(neighborhoodCount(300000, countParams), 3);
  assert.equal(neighborhoodCount(333888, countParams), 3);
  assert.equal(neighborhoodCount(500000, countParams), 3);
  assert.equal(neighborhoodCount(750000, countParams), 3);
  assert.equal(neighborhoodCount(750001, countParams), 4);
  assert.equal(neighborhoodCount(1002632, countParams), 5);
  assert.equal(neighborhoodCount(1548422, countParams), 6);
  assert.equal(neighborhoodCount(2397315, countParams), 6);
});

test("config.json holds the tier, neighborhood, and expansion parameters", () => {
  const config = JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8"));
  assert.deepEqual(config.tiers, tiers);
  assert.deepEqual(coverageParams(config), countParams);
  assert.equal(config.neighborhoods.radius_m, 3500);
  assert.equal(config.neighborhoods.kmeans_seed, 1);
  assert.equal(config.neighborhoods.kmeans_iterations, 50);
  assert.deepEqual(config.neighborhoods.cap_per_neighborhood, { T4: 4, T5: 3 });
  assert.equal(config.selection.top_public, 10);
  assert.equal(config.selection.top_public_large, 20);
  assert.equal(config.selection.top_internal, 20);
  assert.equal(config.selection.candidates_stored, 30);
  assert.equal(largeMinPopulation(config.tiers), 300000);
  assert.deepEqual(config.expansion, {
    ...expansion,
    tier_cap_m: { T1: 6000, T2: 8000, T3: 10000, T4: 8000 },
  });
  assert.equal(config.api.monthly_budget_usd, 0);
});

function blob(lat, lng, count, group) {
  const points = [];
  for (let i = 0; i < count; i++) {
    points.push({
      lat: lat + (i - count / 2) * 0.0002,
      lng: lng + ((i % 5) - 2) * 0.0002,
      group,
    });
  }
  return points;
}

test("k-means is deterministic and separates distant groups", () => {
  const points = [
    ...blob(30, -90, 12, "a"),
    ...blob(30.08, -90, 12, "b"),
    ...blob(30, -89.92, 12, "c"),
  ];
  const first = kmeans(points, 3, { seed: 1, maxIterations: 50 });
  const second = kmeans(points, 3, { seed: 1, maxIterations: 50 });
  assert.deepEqual(second, first);
  assert.equal(first.centroids.length, 3);
  assert.equal(new Set(first.assignments).size, 3);

  for (const group of ["a", "b", "c"]) {
    const ids = first.assignments.filter((_, index) => points[index].group === group);
    assert.equal(new Set(ids).size, 1, group);
    const cluster = ids[0];
    const members = points.filter((point) => point.group === group);
    const mean = {
      lat: members.reduce((sum, point) => sum + point.lat, 0) / members.length,
      lng: members.reduce((sum, point) => sum + point.lng, 0) / members.length,
    };
    assert.ok(distanceMeters(first.centroids[cluster], mean) < 50);
  }

  assert.deepEqual(kmeans([], 4), { centroids: [], assignments: [] });
  assert.equal(kmeans(points.slice(0, 2), 6, { seed: 1 }).centroids.length, 2);
});

test("publication keeps at most the neighborhood cap, then fills by score", () => {
  const candidates = [
    ...[100, 99, 98, 97, 96, 95].map((score) => ({ id: score, score, neighborhoodId: 0 })),
    ...[94, 93, 92, 91].map((score) => ({ id: score, score, neighborhoodId: 1 })),
    ...[90, 89, 88, 87].map((score) => ({ id: score, score, neighborhoodId: 2 })),
  ];
  const ordered = orderByNeighborhoodCap(candidates, { cap: 3, top: 10 });
  assert.deepEqual(
    ordered.slice(0, 10).map((candidate) => candidate.id),
    [100, 99, 98, 94, 93, 92, 90, 89, 88, 97],
  );
  const counts = [0, 0, 0];
  for (const candidate of ordered.slice(0, 9)) counts[candidate.neighborhoodId] += 1;
  assert.deepEqual(counts, [3, 3, 3]);

  const oneNeighborhood = Array.from({ length: 15 }, (_, index) => ({
    id: index,
    score: 100 - index,
    neighborhoodId: 0,
  }));
  const relaxed = orderByNeighborhoodCap(oneNeighborhood, { cap: 3, top: 10 });
  assert.deepEqual(
    relaxed.slice(0, 10).map((candidate) => candidate.id),
    Array.from({ length: 10 }, (_, index) => index),
  );

  const uncapped = orderByNeighborhoodCap(candidates, { cap: null, top: 10 });
  assert.deepEqual(
    uncapped.slice(0, 10).map((candidate) => candidate.id),
    [100, 99, 98, 97, 96, 95, 94, 93, 92, 91],
  );
});

test("large cities publish 20 and scale the neighborhood cap from 3 to 6", () => {
  const minPopulation = largeMinPopulation(tiers);
  assert.equal(minPopulation, 300000);
  const centers = { neighborhood_centers: { centers: [{ lat: 1, lng: 1 }] } };
  const centersJson = {
    neighborhood_centers_json: JSON.stringify({ centers: [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }] }),
  };
  assert.equal(isLargeCity({ tier: "T5", population: 300000, ...centers }, { minPopulation }), true);
  assert.equal(isLargeCity({ tier: "T5", population: 333888, ...centersJson }, { minPopulation }), true);
  assert.equal(isLargeCity({ tier: "T5", population: 299999, ...centers }, { minPopulation }), false);
  assert.equal(isLargeCity({ tier: "T4", population: 264033, ...centers }, { minPopulation }), false);
  assert.equal(isLargeCity({ tier: "T5", population: 333888 }, { minPopulation }), false);
  assert.equal(
    isLargeCity({ tier: "T5", population: 333888, neighborhood_centers: { centers: [] } }, { minPopulation }),
    false,
  );
  assert.equal(
    isLargeCity({ tier: "T5", population: 333888, neighborhood_centers_json: "not-json" }, { minPopulation }),
    false,
  );

  const options = {
    topPublic: 10,
    topPublicLarge: 20,
    minPopulation,
    caps: { T4: 4, T5: 3 },
  };
  const large = { tier: "T5", population: 1002632, ...centersJson };
  const mid = { tier: "T4", population: 264033, neighborhood_centers: { centers: [{}, {}] } };
  const town = { tier: "T1", population: 452 };
  assert.equal(publicListLength(large, options), 20);
  assert.equal(scaledNeighborhoodCap(large, options), 6);
  assert.equal(publicListLength(mid, options), 10);
  assert.equal(scaledNeighborhoodCap(mid, options), 4);
  assert.equal(publicListLength(town, options), 10);
  assert.equal(scaledNeighborhoodCap(town, options), null);
  // The cap tracks the list length. 3 per 10 is 9 per 30, not a fixed 6.
  assert.equal(
    scaledNeighborhoodCap(large, { ...options, topPublicLarge: 30 }),
    9,
  );
  assert.equal(publicListLength(large, { ...options, topPublicLarge: null }), 10);
});

test("a top 20 list keeps at most 6 from a neighborhood, then fills by score", () => {
  const candidates = [
    ...[100, 99, 98, 97, 96, 95, 94, 93, 92, 91].map((score) => ({ id: score, score, neighborhoodId: 0 })),
    ...[90, 89, 88, 87, 86, 85, 84].map((score) => ({ id: score, score, neighborhoodId: 1 })),
    ...[80, 79, 78, 77, 76, 75, 74].map((score) => ({ id: score, score, neighborhoodId: 2 })),
  ];
  const ordered = orderByNeighborhoodCap(candidates, { cap: 6, top: 20 });
  assert.deepEqual(
    ordered.slice(0, 20).map((candidate) => candidate.id),
    [100, 99, 98, 97, 96, 95, 90, 89, 88, 87, 86, 85, 80, 79, 78, 77, 76, 75, 94, 93],
  );
  const counts = [0, 0, 0];
  for (const candidate of ordered.slice(0, 18)) counts[candidate.neighborhoodId] += 1;
  assert.deepEqual(counts, [6, 6, 6]);
});

test("expansion stops for enough places, a dry step, the step limit, the radius cap, budget, and T5", () => {
  const jerome = { publishable: 4, stepsTaken: 0, radiusM: 2000, baseRadiusM: 2000, tierCapM: 6000 };
  const first = nextExpansion({ ...jerome, expansion });
  assert.equal(first.stop, false);
  assert.equal(first.nextRadiusM, 3000);
  const second = nextExpansion({
    ...jerome,
    publishable: 7,
    addedPublishable: 3,
    stepsTaken: 1,
    radiusM: 3000,
    expansion,
  });
  assert.equal(second.stop, false);
  assert.equal(second.nextRadiusM, 4000);
  assert.equal(
    nextExpansion({ ...jerome, publishable: 8, addedPublishable: 2, stepsTaken: 2, radiusM: 4000, expansion }).reason,
    "max_steps",
  );
  assert.equal(
    nextExpansion({ ...jerome, publishable: 7, addedPublishable: 0, stepsTaken: 1, radiusM: 3000, expansion }).reason,
    "no_new",
  );
  assert.equal(nextExpansion({ ...jerome, publishable: 10, expansion }).reason, "enough");
  assert.equal(nextExpansion({ ...jerome, budgetExhausted: true, expansion }).reason, "budget");
  assert.equal(nextExpansion({ ...jerome, tierCapM: null, expansion }).reason, "tier");

  // 2x the original 5 km is 10 km, but a T1 city cannot pass 6 km.
  const capped = nextExpansion({
    publishable: 9,
    stepsTaken: 0,
    radiusM: 5000,
    baseRadiusM: 5000,
    tierCapM: 6000,
    expansion,
  });
  assert.equal(capped.nextRadiusM, 6000);
  assert.equal(
    nextExpansion({
      publishable: 9,
      addedPublishable: 1,
      stepsTaken: 1,
      radiusM: 6000,
      baseRadiusM: 5000,
      tierCapM: 6000,
      expansion,
    }).reason,
    "max_radius",
  );

  // Bar Harbor starts at 3 km. T2's 8 km cap is above 2x the start, so 6 km wins.
  assert.equal(
    nextExpansion({ publishable: 9, stepsTaken: 0, radiusM: 3000, baseRadiusM: 3000, tierCapM: 8000, expansion })
      .nextRadiusM,
    4500,
  );
  assert.equal(
    nextExpansion({
      publishable: 9,
      addedPublishable: 1,
      stepsTaken: 1,
      radiusM: 4500,
      baseRadiusM: 3000,
      tierCapM: 8000,
      expansion,
    }).nextRadiusM,
    6000,
  );
  assert.equal(scaledRadius(2000, 2.25, 6000, 2), 4000);
  assert.equal(scaledRadius(3500, 1, null, 2), 3500);
});

test("island localities that name another town are dropped", () => {
  assert.equal(isClearlyDifferentLocality("Mackinac Island", "Mackinac Island"), false);
  assert.equal(isClearlyDifferentLocality("Mackinac Island", "Mackinaw City"), true);
  assert.equal(isClearlyDifferentLocality("Jekyll Island", "Brunswick"), true);
  assert.equal(isClearlyDifferentLocality("Jekyll Island", null), false);
  assert.equal(isClearlyDifferentLocality("St. Simons Island", "Saint Simons Island"), false);
});

test("cities.json round-trips neighborhood centers and island flags", () => {
  const cities = [
    {
      name: "Jekyll Island",
      state: "GA",
      population: 866,
      population_note: "note",
      island: true,
      no_expand: true,
      centers: [{ lat: 31.0688, lng: -81.4182, radius: 5000 }],
      neighborhood_centers: {
        source: "auto",
        generated_at: "2026-12-03T00:00:00.000Z",
        centers: [
          { lat: 31.07, lng: -81.42, radius: 3500 },
          { lat: 31.06, lng: -81.41, radius: 3500 },
        ],
      },
    },
  ];
  const parsed = JSON.parse(formatCitiesFile(cities));
  assert.equal(parsed[0].island, true);
  assert.equal(parsed[0].no_expand, true);
  assert.equal(parsed[0].neighborhood_centers.source, "auto");
  assert.equal(parsed[0].neighborhood_centers.centers.length, 2);
  assert.equal(formatCitiesFile(parsed), formatCitiesFile(cities));
});

test("seeded tiers and rerank honor the cap, then a pin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roam-coverage-"));
  process.env.DB_PATH = join(dir, "test.sqlite");
  const { cityPublication, db, rerankCity, seedCities } = await import("../lib/db.mjs");
  seedCities();
  const orlando = db.prepare("SELECT * FROM cities WHERE slug = ?").get("orlando-fl");
  assert.equal(orlando.tier, "T5");
  assert.equal(orlando.population, 333888);
  assert.deepEqual(cityPublication(orlando), { large: true, top: 20, cap: 6 });
  const largeSlugs = db
    .prepare("SELECT * FROM cities")
    .all()
    .filter((city) => cityPublication(city).large)
    .map((city) => city.slug)
    .sort();
  assert.deepEqual(largeSlugs, [
    "austin-tx",
    "dallas-tx",
    "honolulu-hi",
    "houston-tx",
    "lexington-ky",
    "louisville-ky",
    "memphis-tn",
    "nashville-tn",
    "new-orleans-la",
    "orlando-fl",
    "san-antonio-tx",
    "tucson-az",
  ]);
  assert.equal(cityPublication(db.prepare("SELECT * FROM cities WHERE slug = ?").get("scottsdale-az")).large, false);
  const jekyll = db.prepare("SELECT * FROM cities WHERE slug = ?").get("jekyll-island-ga");
  assert.equal(jekyll.tier, "T1");
  assert.equal(jekyll.island, 1);
  assert.equal(jekyll.no_expand, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cities").get().n, 156);

  const insert = db.prepare(`
    INSERT INTO restaurants (city_id, name, slug, place_id, internal_score, flags_json, active, center_index, pinned)
    VALUES (?, ?, ?, ?, ?, '[]', 1, ?, ?)
  `);
  const add = (cityId, score, center, pinned = 0) => {
    insert.run(cityId, `P${score}`, `p-${cityId}-${score}`, `id-${cityId}-${score}`, score, center, pinned);
  };
  for (const score of [100, 99, 98, 97, 96, 95, 94, 93, 92, 91]) add(orlando.id, score, 0);
  for (const score of [90, 89, 88, 87, 86, 85, 84]) add(orlando.id, score, 1);
  for (const score of [80, 79, 78, 77, 76, 75, 74]) add(orlando.id, score, 2);
  insert.run(orlando.id, "Pinned", "pinned", "id-pin", 1, 0, 1);
  rerankCity(orlando.id);
  const top = db
    .prepare("SELECT name, rank FROM restaurants WHERE city_id = ? AND rank <= 20 ORDER BY rank")
    .all(orlando.id);
  assert.deepEqual(
    top.map((row) => row.name),
    [
      "P100", "P99", "P98", "P97", "P96", "P95",
      "P90", "P89", "P88", "P87", "P86", "P85",
      "P80", "P79", "P78", "P77", "P76", "P75",
      "P94", "Pinned",
    ],
  );
  assert.deepEqual(top.map((row) => row.rank), Array.from({ length: 20 }, (_, index) => index + 1));
  const displaced = db.prepare("SELECT rank, active FROM restaurants WHERE city_id = ? AND name = 'P93'").get(orlando.id);
  assert.equal(displaced.rank, null);
  assert.equal(displaced.active, 1);
  const stored = db.prepare("SELECT COUNT(*) AS n FROM restaurants WHERE city_id = ? AND active = 1").get(orlando.id);
  assert.equal(stored.n, 25);

  const stPete = db.prepare("SELECT * FROM cities WHERE slug = ?").get("st-petersburg-fl");
  assert.equal(stPete.tier, "T4");
  assert.ok(stPete.neighborhood_centers_json);
  assert.deepEqual(cityPublication(stPete), { large: false, top: 10, cap: 4 });
  for (const score of [50, 49, 48, 47, 46, 45]) add(stPete.id, score, 0);
  for (const score of [40, 39, 38, 37, 36, 35]) add(stPete.id, score, 1);
  rerankCity(stPete.id);
  const stPetePublic = db
    .prepare("SELECT name FROM restaurants WHERE city_id = ? AND rank <= 10 ORDER BY rank")
    .all(stPete.id);
  assert.deepEqual(
    stPetePublic.map((row) => row.name),
    ["P50", "P49", "P48", "P47", "P40", "P39", "P38", "P37", "P46", "P45"],
  );
  const stPeteEleventh = db.prepare("SELECT name, rank FROM restaurants WHERE city_id = ? AND rank = 11").get(stPete.id);
  assert.equal(stPeteEleventh.name, "P36");
  assert.equal(stPeteEleventh.rank, 11);

  const jerome = db.prepare("SELECT * FROM cities WHERE slug = ?").get("jerome-az");
  assert.equal(jerome.tier, "T1");
  for (let score = 5; score >= 1; score--) {
    insert.run(jerome.id, `J ${score}`, `j-${score}`, `jid-${score}`, score, 0, 0);
  }
  rerankCity(jerome.id);
  const jeromeRanks = db
    .prepare("SELECT name FROM restaurants WHERE city_id = ? AND rank IS NOT NULL ORDER BY rank")
    .all(jerome.id);
  assert.deepEqual(jeromeRanks.map((row) => row.name), ["J 5", "J 4", "J 3", "J 2", "J 1"]);
});
