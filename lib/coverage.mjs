// Pure coverage rules: population tiers, neighborhood counts, k-means centers,
// per-neighborhood publication caps, and small-city radius expansion.
// Numeric thresholds come from config.json; this module does not read it
// and does not call Google.

export function tierForPopulation(population, tiers) {
  if (population == null || Number.isNaN(Number(population))) return null;
  const people = Number(population);
  for (const tier of tiers) {
    if (tier.max_population == null || people <= tier.max_population) return tier.id;
  }
  return tiers.at(-1)?.id ?? null;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

// T5 spreads one center per `t5_population_divisor` people, clamped.
// T4 is a fixed count. Smaller tiers keep a single area (hand-set centers).
export function neighborhoodCount(population, params) {
  const tier = tierForPopulation(population, params.tiers);
  if (tier === "T5") {
    const raw = Math.ceil(Number(population) / params.t5_population_divisor);
    return clamp(raw, params.t5_min, params.t5_max);
  }
  if (tier === "T4") return params.t4_count;
  return 1;
}

export function coverageParams(config) {
  return {
    tiers: config.tiers,
    t5_population_divisor: config.neighborhoods.t5_population_divisor,
    t5_min: config.neighborhoods.t5_min,
    t5_max: config.neighborhoods.t5_max,
    t4_count: config.neighborhoods.t4_count,
  };
}

function project(points) {
  const lat0 = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
  const lng0 = points.reduce((sum, point) => sum + point.lng, 0) / points.length;
  const metersPerDegLat = 111320;
  const metersPerDegLng = metersPerDegLat * Math.cos((lat0 * Math.PI) / 180);
  return {
    lat0,
    lng0,
    metersPerDegLat,
    metersPerDegLng,
    xy: points.map((point) => ({
      x: (point.lng - lng0) * metersPerDegLng,
      y: (point.lat - lat0) * metersPerDegLat,
    })),
  };
}

function dist2(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

// mulberry32. The seed is the only source of randomness, so the same points
// and seed always produce the same centers.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function chooseWeighted(weights, rng) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return null;
  let threshold = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    threshold -= weights[i];
    if (threshold <= 0) return i;
  }
  return weights.length - 1;
}

function kmeanspp(xy, k, rng) {
  const centroids = [];
  const first = Math.min(xy.length - 1, Math.floor(rng() * xy.length));
  centroids.push({ x: xy[first].x, y: xy[first].y });
  while (centroids.length < k) {
    const weights = xy.map((point) => Math.min(...centroids.map((centroid) => dist2(point, centroid))));
    const picked = chooseWeighted(weights, rng);
    const index = picked ?? centroids.length % xy.length;
    centroids.push({ x: xy[index].x, y: xy[index].y });
  }
  return centroids;
}

function assign(xy, centroids) {
  return xy.map((point) => {
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < centroids.length; i++) {
      const distance = dist2(point, centroids[i]);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    return best;
  });
}

function reseedEmpty(xy, centroids, groups) {
  const next = centroids.map((centroid) => ({ x: centroid.x, y: centroid.y }));
  for (let i = 0; i < next.length; i++) {
    if (groups[i].length > 0) continue;
    let farIndex = 0;
    let farDistance = -1;
    for (let p = 0; p < xy.length; p++) {
      let nearest = Infinity;
      for (let c = 0; c < next.length; c++) {
        if (c === i) continue;
        nearest = Math.min(nearest, dist2(xy[p], next[c]));
      }
      if (nearest > farDistance) {
        farDistance = nearest;
        farIndex = p;
      }
    }
    next[i] = { x: xy[farIndex].x, y: xy[farIndex].y };
  }
  return next;
}

function meanCentroids(xy, assignments, k, previous) {
  const groups = Array.from({ length: k }, () => []);
  assignments.forEach((cluster, index) => groups[cluster].push(xy[index]));
  const centroids = groups.map((group, index) => {
    if (group.length === 0) return { x: previous[index].x, y: previous[index].y };
    return {
      x: group.reduce((sum, point) => sum + point.x, 0) / group.length,
      y: group.reduce((sum, point) => sum + point.y, 0) / group.length,
    };
  });
  return reseedEmpty(xy, centroids, groups);
}

// k-means++ with a fixed seed, then Lloyd updates. k is reduced to the
// number of points. Empty clusters are reseeded to the farthest point so a
// center is never left undefined.
export function kmeans(points, k, { seed = 1, maxIterations = 30 } = {}) {
  if (!points?.length || k < 1) return { centroids: [], assignments: [] };
  const count = Math.min(Math.floor(k), points.length);
  const projected = project(points);
  let centroids = kmeanspp(projected.xy, count, mulberry32(seed));
  let assignments = assign(projected.xy, centroids);
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    centroids = meanCentroids(projected.xy, assignments, count, centroids);
    const next = assign(projected.xy, centroids);
    const stable = next.every((cluster, index) => cluster === assignments[index]);
    assignments = next;
    if (stable) break;
  }
  const groups = Array.from({ length: count }, () => []);
  assignments.forEach((cluster, index) => groups[cluster].push(points[index]));
  const out = centroids.map((centroid, index) => {
    const members = groups[index];
    if (members.length === 0) {
      return {
        lat: projected.lat0 + centroid.y / projected.metersPerDegLat,
        lng: projected.lng0 + centroid.x / projected.metersPerDegLng,
      };
    }
    return {
      lat: members.reduce((sum, point) => sum + point.lat, 0) / members.length,
      lng: members.reduce((sum, point) => sum + point.lng, 0) / members.length,
    };
  });
  return { centroids: out, assignments };
}

export function distanceMeters(from, to) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371e3 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Lower index wins a distance tie so assignment does not depend on order of discovery.
export function nearestCenterIndex(point, centers) {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < centers.length; i++) {
    const distance = distanceMeters(point, centers[i]);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

// T5 is the open-ended tier. A large city starts at the first population that
// falls in that tier: one above the highest bounded max (300,000 with the
// current table).
export function largeMinPopulation(tiers) {
  const caps = (tiers ?? []).map((tier) => tier.max_population).filter((max) => max != null);
  if (caps.length === 0) return 300000;
  return Math.max(...caps) + 1;
}

// neighborhood_centers_json is the DB column; neighborhood_centers is the
// cities.json object. A raw centers array is accepted too.
export function neighborhoodCenterCount(city) {
  const raw = city?.neighborhood_centers_json ?? city?.neighborhood_centers ?? null;
  if (raw == null || raw === "") return 0;
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 0;
    }
  }
  const centers = Array.isArray(parsed) ? parsed : parsed?.centers;
  return Array.isArray(centers) ? centers.length : 0;
}

// Large cities are the ones split into neighborhoods: population at or above
// the T5 line, tier T5, and at least one stored neighborhood center.
export function isLargeCity(city, { minPopulation }) {
  if (!city || city.tier !== "T5") return false;
  const people = Number(city.population);
  if (!Number.isFinite(people) || people < minPopulation) return false;
  return neighborhoodCenterCount(city) > 0;
}

// Smaller cities keep top_public. Large cities use top_public_large.
export function publicListLength(city, options) {
  const extended = Number(options.topPublicLarge);
  if (isLargeCity(city, options) && Number.isFinite(extended) && extended > 0) return extended;
  return options.topPublic;
}

// The base cap is for a list of top_public. A longer list scales it by the
// same ratio, so T5's 3 per 10 becomes 6 per 20. T1–T3 stay uncapped.
export function scaledNeighborhoodCap(city, options) {
  const base = options.caps?.[city?.tier] ?? null;
  if (base == null) return null;
  const top = publicListLength(city, options);
  if (!isLargeCity(city, options) || !options.topPublic) return base;
  return Math.max(1, Math.round((base * top) / options.topPublic));
}

// Public list: highest scores first, but at most `cap` from one neighborhood.
// If that cannot fill `top`, the cap is dropped and the remaining slots follow
// score. `cap` null means score order only (T1–T3).
export function orderByNeighborhoodCap(candidates, { cap, top }) {
  const sorted = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort(
      (a, b) =>
        (b.candidate.score ?? 0) - (a.candidate.score ?? 0) ||
        (a.candidate.id ?? a.index) - (b.candidate.id ?? b.index),
    )
    .map((entry) => entry.candidate);
  if (!cap || cap < 1 || !top) return sorted;
  const picked = [];
  const counts = new Map();
  const deferred = [];
  for (const candidate of sorted) {
    const neighborhood = candidate.neighborhoodId ?? 0;
    const used = counts.get(neighborhood) ?? 0;
    if (picked.length < top && used < cap) {
      picked.push(candidate);
      counts.set(neighborhood, used + 1);
    } else {
      deferred.push(candidate);
    }
  }
  for (const candidate of deferred) {
    if (picked.length >= top) break;
    picked.push(candidate);
  }
  const pickedSet = new Set(picked);
  return [...picked, ...sorted.filter((candidate) => !pickedSet.has(candidate))];
}

// Grown radius cannot pass the smaller of "twice the original radius" and
// the tier cap. A null tier cap means the tier does not expand (T5).
export function scaledRadius(baseRadiusM, scale, tierCapM, maxFactor) {
  const grown = baseRadiusM * (scale || 1);
  if (tierCapM == null) return grown;
  return Math.min(grown, baseRadiusM * maxFactor, tierCapM);
}

// One decision after a finished search. `addedPublishable` is omitted on the
// first search; 0 means the latest expansion step contributed nothing new.
// `stepsTaken` counts completed expansion steps, not the initial search.
export function nextExpansion({
  publishable,
  addedPublishable,
  stepsTaken,
  radiusM,
  baseRadiusM,
  tierCapM,
  budgetExhausted,
  expansion,
}) {
  if (tierCapM == null) return { stop: true, reason: "tier" };
  if (publishable >= expansion.min_publishable) return { stop: true, reason: "enough" };
  if (budgetExhausted) return { stop: true, reason: "budget" };
  if (addedPublishable === 0) return { stop: true, reason: "no_new" };
  if (stepsTaken >= expansion.max_steps) return { stop: true, reason: "max_steps" };
  const maxRadius = Math.min(baseRadiusM * expansion.max_radius_factor, tierCapM);
  if (radiusM >= maxRadius - 1e-6) return { stop: true, reason: "max_radius" };
  const nextRadiusM = Math.min(radiusM * expansion.radius_multiplier, maxRadius);
  if (nextRadiusM <= radiusM + 1e-6) return { stop: true, reason: "max_radius" };
  return { stop: false, reason: "expand", nextRadiusM };
}

function normalizePlaceName(value) {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’‘`]/g, "")
    .replace(/&/g, " and ")
    .replace(/\bst\b/g, "saint")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// True when a locality was returned and it is not this destination. A missing
// locality is not "clearly" somewhere else, so the candidate stays.
export function isClearlyDifferentLocality(cityName, locality) {
  if (!locality) return false;
  const city = normalizePlaceName(cityName);
  const place = normalizePlaceName(locality);
  if (!city || !place) return false;
  if (city === place || city.includes(place) || place.includes(city)) return false;
  return true;
}
