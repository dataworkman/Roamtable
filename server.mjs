// Public site (home + destination pages rendered from SQLite), analytics
// endpoint and the internal admin tool. Page views read the database and
// do not search Google Places.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import {
  ROOT, config, db, applyEditorial, cityPublication, isPublishable, logEvent, monthStart, monthSpendUsd, monthUsage, rerankCity, seedCities,
} from "./lib/db.mjs";
import { largeMinPopulation } from "./lib/coverage.mjs";
import { distanceMeters } from "./lib/ranking.mjs";
import { MAP_HEIGHT, MAP_WIDTH, projectPoint } from "./public/assets/map-projection.js";

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_DIR = join(ROOT, "public");
// ca-pub- plus digits, for example ca-pub-1234. Anything else is ignored so a
// bad value does not publish an account tag or an ads.txt file.
const ADSENSE_CLIENT = /^ca-pub-\d+$/.test((process.env.ADSENSE_CLIENT ?? "").trim())
  ? process.env.ADSENSE_CLIENT.trim()
  : null;
const TRACKED_EVENTS = new Set([
  "maps_click", "website_click", "card_click", "unsupported_search", "locate_result",
]);

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};

// Browsers that still hold the old near-me page in cache request its script,
// which no longer exists and leaves the page unstyled. Answer with a one-time
// reload so they pick up the current page.
const LEGACY_SCRIPTS = new Set(["/assets/app.js", "/assets/index-BvunU4SZ.js"]);
const LEGACY_RELOAD_SCRIPT = `try {
  if (!sessionStorage.getItem("bnm-reloaded")) {
    sessionStorage.setItem("bnm-reloaded", "1");
    location.reload();
  }
} catch {}
`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

seedCities();
const editorial = applyEditorial();
if (editorial.alreadyApplied && editorial.descriptionsPending) {
  console.log("editorial: introductions already applied; descriptions wait until this database has restaurants");
} else if (editorial.alreadyApplied) {
  console.log("editorial: copy already applied; database text left unchanged");
} else {
  if (editorial.unknownIntroSlugs.length) {
    console.error(`editorial: no city row for ${editorial.unknownIntroSlugs.join(", ")}`);
  }
  console.log(
    `editorial: ${editorial.introsApplied} city introductions set; ${editorial.filled} empty restaurant descriptions filled; ${editorial.skippedExisting} left unchanged; ${editorial.unmatched.length} description names not in this database`,
  );
  if (editorial.descriptionsPending) {
    console.log("editorial: no restaurants yet; descriptions will be applied once on a later start");
  } else if (editorial.unmatched.length) {
    console.error(`editorial: description names not found:\n${editorial.unmatched.join("\n")}`);
  }
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function metaDescription(text, fallback) {
  if (!text) return fallback;
  if (text.length <= 160) return text;
  const cut = text.slice(0, 157);
  const space = cut.lastIndexOf(" ");
  return `${space > 80 ? cut.slice(0, space) : cut}…`;
}

function adsenseHead() {
  if (!ADSENSE_CLIENT) return "";
  const client = esc(ADSENSE_CLIENT);
  return `<meta name="google-adsense-account" content="${client}">
<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${client}" crossorigin="anonymous"></script>
`;
}

const STATE_NAMES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
  CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada",
  NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon",
  PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};

function stateLabel(state) {
  const code = String(state ?? "").trim();
  if (!code) return "";
  return STATE_NAMES[code] ?? code;
}

function formatDate(iso, options) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { timeZone: "UTC", ...options });
}

// Stored google_maps_url already uses query_place_id. A row that never received
// one still links the same way when a place id is on the record.
function mapsPlaceUrl(restaurant) {
  if (restaurant.google_maps_url) return restaurant.google_maps_url;
  if (!restaurant.place_id) return "";
  const query = encodeURIComponent(restaurant.name ?? "");
  const placeId = encodeURIComponent(restaurant.place_id);
  return `https://www.google.com/maps/search/?api=1&query=${query}&query_place_id=${placeId}`;
}

function seoHead({ title, description, canonical }) {
  if (!canonical) return "";
  return `<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(canonical)}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
`;
}

function siteNodes(origin) {
  return [
    { "@type": "WebSite", name: "Roamtable", url: `${origin}/` },
    { "@type": "Organization", name: "Roamtable", url: `${origin}/`, email: "dataworkman@gmail.com" },
  ];
}

function structuredDataScript(nodes) {
  if (!nodes.length) return "";
  const payload = JSON.stringify({ "@context": "https://schema.org", "@graph": nodes }).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">${payload}</script>
`;
}

// base is the relative path back to the site root ("./", "../", …) so pages
// also work when the site is mounted under a sub-path by a reverse proxy.
function layout({ base, title, description, body, admin = false, origin = "", path = "", structuredData = [] }) {
  const canonical = !admin && origin && path ? `${origin}${path}` : "";
  const graph = !admin && origin ? [...siteNodes(origin), ...structuredData] : [];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="theme-color" content="#2D1206">
<meta name="description" content="${esc(description)}">
${admin ? '<meta name="robots" content="noindex">' : ""}
${adsenseHead()}${seoHead({ title, description, canonical })}${structuredDataScript(graph)}<link rel="manifest" href="${base}manifest.webmanifest">
<link rel="apple-touch-icon" href="${base}icon-180.png">
<link rel="icon" type="image/svg+xml" href="${base}icon.svg">
<link rel="stylesheet" href="${base}assets/site.css?v=18">
<title>${esc(title)}</title>
</head>
<body data-base="${base}"${admin ? ' class="admin"' : ""}>
<header class="site-header">
  <a class="brand" href="${base}"><img src="${base}icon.svg" alt="" width="28" height="28"><span>Roamtable</span></a>
</header>
<main>
${body}
</main>
<footer class="site-footer">
  <p>Each list is short on purpose. Open a place in Google Maps for hours, directions and reviews.</p>
  <p class="footer-links"><a href="${base}about">About</a> · <a href="${base}privacy">Privacy</a> · <a href="${base}terms">Terms</a> · <a href="${base}how-we-rank">How we rank</a></p>
</footer>
<script type="module" src="${base}assets/site.js?v=12"></script>
</body>
</html>`;
}

// listed/described count rank <= the city's own public length, so a large
// city's ranks 11–20 are part of the list and a smaller city's are not.
function withPublicationCounts(cities) {
  const tops = new Map(cities.map((city) => [city.id, cityPublication(city).top]));
  const rows = db.prepare(`
    SELECT city_id, rank, short_description IS NOT NULL AS described
    FROM restaurants WHERE rank IS NOT NULL
  `).all();
  const listed = new Map();
  const described = new Map();
  for (const row of rows) {
    const top = tops.get(row.city_id);
    if (top == null || row.rank > top) continue;
    listed.set(row.city_id, (listed.get(row.city_id) ?? 0) + 1);
    if (row.described) described.set(row.city_id, (described.get(row.city_id) ?? 0) + 1);
  }
  return cities.map((city) => ({
    ...city,
    listed: listed.get(city.id) ?? 0,
    described: described.get(city.id) ?? 0,
  }));
}

function publicCities() {
  return withPublicationCounts(
    db.prepare("SELECT * FROM cities WHERE active = 1 ORDER BY priority").all(),
  );
}

// What the home page map needs to place and label each destination.
function mapData(cities) {
  return cities.map((city) => ({
    slug: city.slug,
    name: city.name,
    state: city.state,
    lat: city.latitude,
    lng: city.longitude,
    ...projectPoint(city.latitude, city.longitude),
    listed: city.listed > 0,
  }));
}

// The home page lists destinations by region, roughly east to west.
const REGIONS = [
  ["Northeast & Mid-Atlantic", ["ME", "NH", "VT", "MA", "RI", "CT", "NY", "NJ", "PA", "DE", "MD", "DC", "VA", "WV"]],
  ["Southeast", ["NC", "SC", "GA", "TN", "KY", "AL", "MS", "LA"]],
  ["Florida", ["FL"]],
  ["Great Lakes & Upper Midwest", ["OH", "IN", "IL", "MI", "WI", "MN", "IA"]],
  ["Plains & Ozarks", ["MO", "AR", "OK", "KS", "NE", "SD", "ND"]],
  ["Texas & the Southwest", ["TX", "NM", "AZ"]],
  ["Rocky Mountains", ["CO", "UT", "WY", "MT", "ID", "NV"]],
  ["California", ["CA"]],
  ["Pacific Northwest", ["OR", "WA", "AK"]],
  ["Hawaii", ["HI"]],
];

function regionOf(state) {
  return REGIONS.find(([, states]) => states.includes(state))?.[0] ?? "Elsewhere";
}

function homePage(base, origin) {
  const cities = publicCities();
  // "<" is escaped so restaurant names cannot close the script element.
  const data = JSON.stringify(mapData(cities)).replace(/</g, "\\u003c");
  const card = (city) => `
      <li class="destination" data-name="${esc(`${city.name} ${city.state}`.toLowerCase())}">
        <a href="${base}best-restaurants/${esc(city.slug)}">
          <span class="destination-name">${esc(city.name)}</span>
          <span class="destination-meta">${esc(city.state)}${city.listed ? "" : " · coming soon"}</span>
        </a>
      </li>`;
  const regions = [...REGIONS.map(([name]) => name), "Elsewhere"]
    .map((region) => [
      region,
      cities
        .filter((city) => regionOf(city.state) === region)
        .sort((a, b) => a.name.localeCompare(b.name, "en")),
    ])
    .filter(([, list]) => list.length);
  const cards = regions
    .map(
      ([region, list]) => `
  <div class="region">
    <h3 class="region-title">${esc(region)} <span class="region-count">${list.length}</span></h3>
    <ul class="destination-grid">${list.map(card).join("")}</ul>
  </div>`,
    )
    .join("");
  return layout({
    base,
    origin,
    path: "/",
    title: "Roamtable — the restaurants worth trying",
    description: "A short list of restaurants in destinations you may not know well.",
    body: `
<section class="hero">
  <h1>Find the restaurants worth trying</h1>
  <p>A short list of restaurants in destinations you may not know well</p>
</section>
<section class="map-section" aria-label="Destination map">
  <div class="map">
    <button id="mapReset" class="button map-reset" type="button" hidden>← Full map</button>
    <button id="mapLocate" class="button map-locate" type="button">Show my location</button>
    <div id="mapTip" class="map-tip" role="tooltip" hidden></div>
    <svg id="mapSvg" viewBox="0 0 ${MAP_WIDTH} ${MAP_HEIGHT}" role="group" aria-label="Destinations on a map of the United States">
      <image href="${base}assets/us-map.svg" width="${MAP_WIDTH}" height="${MAP_HEIGHT}"/>
      <g id="mapPins"></g>
    </svg>
  </div>
  <div id="mapPanel" class="map-panel" aria-live="polite">
    <p class="map-hint">Tap a dot to open its restaurant list</p>
  </div>
  <script type="application/json" id="mapData">${data}</script>
</section>
<section class="destinations">
  <h2 class="section-title">All destinations</h2>
  <input id="destinationSearch" class="search" type="search" placeholder="Search a destination" aria-label="Search a destination" autocomplete="off">
  <div id="destinationGrid">${cards}</div>
  <p id="unsupported" class="notice" hidden>We haven’t added this destination yet.</p>
</section>`,
  });
}

function restaurantCard(restaurant) {
  const items = JSON.parse(restaurant.recommended_items_json ?? "[]");
  const location = [restaurant.cuisine, restaurant.neighborhood].filter(Boolean).join(" · ");
  const maps = mapsPlaceUrl(restaurant);
  return `
  <li class="restaurant" data-id="${restaurant.id}">
    <div class="restaurant-body">
      <h2><span class="rank">#${restaurant.rank}</span> ${esc(restaurant.name)}</h2>
      ${restaurant.short_description ? `<p class="description">${esc(restaurant.short_description)}</p>` : ""}
      ${items.length ? `<p class="try"><span>Try:</span> ${esc(items.join(", "))}</p>` : ""}
      ${location ? `<p class="location">${esc(location)}</p>` : ""}
      <div class="actions">
        ${maps ? `<a class="button primary" data-track="maps_click" href="${esc(maps)}" target="_blank" rel="noopener">View on Google Maps</a>` : ""}
        ${restaurant.official_website_url ? `<a class="button" data-track="website_click" href="${esc(restaurant.official_website_url)}" target="_blank" rel="noopener">Official site</a>` : ""}
      </div>
    </div>
  </li>`;
}

function nearbyDestinations(city) {
  const others = publicCities().filter((other) => other.id !== city.id);
  const distanceTo = (other) => distanceMeters(
    { lat: city.latitude, lng: city.longitude },
    { lat: other.latitude, lng: other.longitude },
  );
  const byDistance = (list) => [...list].sort(
    (a, b) => distanceTo(a) - distanceTo(b) || a.name.localeCompare(b.name, "en"),
  );
  const sameState = city.state ? byDistance(others.filter((other) => other.state === city.state)) : [];
  if (sameState.length >= 3) return sameState.slice(0, 6);
  const elsewhere = byDistance(others.filter((other) => other.state !== city.state));
  return [...sameState, ...elsewhere].slice(0, 6);
}

function breadcrumbHtml(city, base) {
  const state = stateLabel(city.state);
  const here = city.state ? `${city.name}, ${city.state}` : city.name;
  return `<nav class="breadcrumb" aria-label="Breadcrumb">
    <a href="${base}">Home</a>
    ${state ? `<span aria-hidden="true">›</span><span>${esc(state)}</span>` : ""}
    <span aria-hidden="true">›</span>
    <span aria-current="page">${esc(here)}</span>
  </nav>`;
}

function nearbyHtml(city, base) {
  const nearby = nearbyDestinations(city);
  if (!nearby.length) return "";
  const items = nearby.map((other) => {
    const label = other.state ? `${other.name}, ${other.state}` : other.name;
    return `<li><a href="${base}best-restaurants/${esc(other.slug)}">${esc(label)}</a></li>`;
  }).join("");
  return `<section class="nearby" aria-label="Nearby destinations">
  <h2>Nearby destinations</h2>
  <ul>${items}</ul>
</section>`;
}

function listUpdatedAt(city, restaurants) {
  const stamps = [city.last_refreshed_at, ...restaurants.map((restaurant) => restaurant.last_verified_at)].filter(Boolean);
  if (!stamps.length) return "";
  return stamps.reduce((latest, value) => (value > latest ? value : latest));
}

function cityStructuredData(origin, city, restaurants) {
  const state = stateLabel(city.state);
  const place = city.state ? `${city.name}, ${city.state}` : city.name;
  const pageUrl = `${origin}/best-restaurants/${city.slug}`;
  const crumbs = [{ "@type": "ListItem", position: 1, name: "Home", item: `${origin}/` }];
  if (state) crumbs.push({ "@type": "ListItem", position: crumbs.length + 1, name: state, item: `${origin}/` });
  crumbs.push({ "@type": "ListItem", position: crumbs.length + 1, name: place, item: pageUrl });
  return [
    {
      "@type": "ItemList",
      name: `Best restaurants in ${place}`,
      itemListElement: restaurants.map((restaurant) => {
        const entry = { "@type": "ListItem", position: restaurant.rank, name: restaurant.name };
        const url = mapsPlaceUrl(restaurant) || restaurant.official_website_url || "";
        if (url) entry.url = url;
        return entry;
      }),
    },
    { "@type": "BreadcrumbList", itemListElement: crumbs },
  ];
}

function cityPage(slug, base, origin) {
  const city = db.prepare("SELECT * FROM cities WHERE slug = ? AND active = 1").get(slug);
  if (!city) return null;
  const restaurants = db
    .prepare("SELECT * FROM restaurants WHERE city_id = ? AND rank <= ? ORDER BY rank")
    .all(city.id, cityPublication(city).top);
  const place = city.state ? `${city.name}, ${city.state}` : city.name;
  const heading = `Best restaurants in ${place}`;
  const updated = formatDate(listUpdatedAt(city, restaurants), { month: "long", day: "numeric", year: "numeric" });
  const verified = formatDate(city.last_refreshed_at, { month: "long", year: "numeric" });
  return layout({
    base,
    origin,
    path: `/best-restaurants/${city.slug}`,
    title: `${heading} — Roamtable`,
    description: metaDescription(
      city.introduction,
      `A short list of restaurants worth trying in ${place}.`,
    ),
    structuredData: cityStructuredData(origin, city, restaurants),
    body: `
<section class="city-header" data-city="${esc(city.slug)}">
  ${breadcrumbHtml(city, base)}
  <h1>${esc(heading)}</h1>
  ${updated ? `<p class="updated">Last updated ${esc(updated)}</p>` : ""}
  <p>A short list for travelers who don’t want to compare hundreds of reviews</p>
  ${city.introduction ? `<p class="intro">${esc(city.introduction)}</p>` : ""}
</section>
<p class="method-link"><a href="${base}how-we-rank">How we rank</a></p>
${
  restaurants.length
    ? `<ol class="restaurant-list">${restaurants.map((restaurant) => restaurantCard(restaurant)).join("")}</ol>
<p class="gmp-attribution" translate="no">Data from Google Maps</p>
<p class="maps-note">Each pick links to its Google Maps page for current hours, directions and reviews.</p>
${verified ? `<p class="verified">Last verified ${esc(verified)}</p>` : ""}`
    : '<p class="notice">We’re still putting this list together.</p>'
}
${nearbyHtml(city, base)}`,
  });
}

// --- Admin (internal) -------------------------------------------------------

function adminHome(base) {
  const spent = monthSpendUsd();
  const usage = monthUsage();
  const events = db
    .prepare("SELECT type, COUNT(*) AS count FROM events WHERE created_at >= ? GROUP BY type ORDER BY count DESC")
    .all(monthStart());
  const searches = db
    .prepare("SELECT value, COUNT(*) AS count FROM events WHERE type = 'unsupported_search' GROUP BY value ORDER BY count DESC LIMIT 15")
    .all();
  const cities = withPublicationCounts(db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM events e WHERE e.city_slug = c.slug AND e.type = 'page_view') AS views
      FROM cities c ORDER BY c.priority
    `).all());
  const rows = (list, cells) => list.map((item) => `<tr>${cells(item).map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
  return layout({
    base,
    admin: true,
    title: "Admin — Roamtable",
    description: "Internal",
    body: `
<h1>Admin</h1>
<h2>API usage (this month, estimated)</h2>
<p>Billable beyond the free calls: <strong>$${spent.toFixed(2)}</strong> of $${config.api.monthly_budget_usd} allowed</p>
<table><tr><th>Endpoint</th><th>Calls</th><th>Free per month</th><th>Est. billable</th></tr>
${rows(usage, (u) => [esc(u.endpoint), u.calls, u.free, `$${u.billableUsd.toFixed(2)}`])}</table>
<h2>Destinations</h2>
<table><tr><th>Destination</th><th>Listed</th><th>With description</th><th>Page views</th><th>Last verified</th></tr>
${rows(cities, (c) => [
  `<a href="${base}admin/city/${esc(c.slug)}">${esc(c.name)}, ${esc(c.state)}</a>`,
  c.listed, c.described, c.views, esc(c.last_refreshed_at?.slice(0, 10) ?? "—"),
])}</table>
<h2>Events (this month)</h2>
<table><tr><th>Type</th><th>Count</th></tr>${rows(events, (e) => [esc(e.type), e.count])}</table>
<h2>Unsupported destination searches</h2>
<table><tr><th>Search</th><th>Count</th></tr>${rows(searches, (s) => [esc(s.value), s.count])}</table>`,
  });
}

function centersInUse(city) {
  if (!city.centers_locked && city.neighborhood_centers_json) {
    const parsed = JSON.parse(city.neighborhood_centers_json);
    const centers = Array.isArray(parsed) ? parsed : parsed.centers;
    if (centers?.length) return centers;
  }
  return JSON.parse(city.centers_json);
}

function formatKm(meters) {
  return `${(meters / 1000).toFixed(1)} km`;
}

function coverageLine(city, restaurants) {
  const centers = centersInUse(city);
  const radii = [...new Set(centers.map((center) => center.radius))];
  const radius = city.effective_radius_m
    ? formatKm(city.effective_radius_m)
    : radii.map(formatKm).join(" / ");
  const publishable = restaurants.filter(isPublishable).length;
  const top = cityPublication(city).top;
  const published = restaurants.filter((restaurant) => restaurant.rank && restaurant.rank <= top);
  const counts = new Map();
  for (const restaurant of published) {
    const key = restaurant.center_index == null ? "unassigned" : String(restaurant.center_index + 1);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()].map(([key, count]) => `${key}: ${count}`).join(", ") || "—";
  const tier = city.tier ? `${city.tier} · pop ${Number(city.population).toLocaleString("en-US")}` : "tier unknown";
  return `Candidates: ${restaurants.length} stored, ${publishable} publishable. Effective radius: ${radius}. Neighborhoods: ${centers.length}. Published top ${top} by neighborhood: ${breakdown}. ${tier}.`;
}

function adminCity(slug, base) {
  const city = db.prepare("SELECT * FROM cities WHERE slug = ?").get(slug);
  if (!city) return null;
  const publication = cityPublication(city);
  const restaurants = db
    .prepare("SELECT * FROM restaurants WHERE city_id = ? AND active = 1 ORDER BY rank IS NULL, rank, internal_score DESC")
    .all(city.id);
  const forms = restaurants
    .map((r) => {
      const flags = JSON.parse(r.flags_json);
      const listed = r.rank && r.rank <= publication.top;
      return `
<form class="candidate${listed ? " listed" : ""}" method="post" action="${base}admin/restaurant/${r.id}">
  <div class="candidate-head">
    <strong>${r.rank ? `#${r.rank}` : "—"} ${esc(r.name)}</strong>
    <span>score ${r.internal_score.toFixed(1)}${flags.length ? ` · ${esc(flags.join(", "))}` : ""}${r.cuisine ? ` · ${esc(r.cuisine)}` : ""}</span>
    <a href="${esc(r.google_maps_url)}" target="_blank" rel="noopener">Maps</a>
  </div>
  <label>Description (1–2 sentences)<textarea name="short_description" rows="2">${esc(r.short_description)}</textarea></label>
  <label>Recommended items (comma separated)<input name="recommended_items" value="${esc(JSON.parse(r.recommended_items_json ?? "[]").join(", "))}"></label>
  <label>Neighborhood<input name="neighborhood" value="${esc(r.neighborhood)}"></label>
  <label>Official site<input name="official_website_url" value="${esc(r.official_website_url)}"></label>
  <label class="check"><input type="checkbox" name="excluded" value="1"${r.excluded ? " checked" : ""}> Exclude from the list</label>
  <button class="button primary" type="submit">Save</button>
</form>`;
    })
    .join("");
  return layout({
    base,
    admin: true,
    title: `${city.name} — Admin`,
    description: "Internal",
    body: `
<p><a href="${base}admin">← Admin</a> · <a href="${base}best-restaurants/${esc(city.slug)}">Public page</a></p>
<h1>${esc(city.name)}, ${esc(city.state)}</h1>
<p>Top ${publication.top} are public. Candidates are ordered by rank, then score. Last verified ${esc(city.last_refreshed_at?.slice(0, 10) ?? "—")}.</p>
<p>${esc(coverageLine(city, restaurants))}</p>
${forms || '<p class="notice">No candidates yet. scripts/refresh.mjs builds the first list for a destination that has no ranks yet.</p>'}`,
  });
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) throw new HttpError(413, "Request body too large");
  }
  return raw;
}

async function saveRestaurant(id, req) {
  const restaurant = db.prepare("SELECT r.*, c.slug AS city_slug FROM restaurants r JOIN cities c ON c.id = r.city_id WHERE r.id = ?").get(id);
  if (!restaurant) throw new HttpError(404, "Not found");
  const form = new URLSearchParams(await readBody(req));
  const text = (name) => (form.get(name) ?? "").trim() || null;
  const items = (form.get("recommended_items") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const website = text("official_website_url");
  if (website && !/^https?:\/\//i.test(website)) throw new HttpError(400, "Official site must start with http:// or https://");
  db.prepare(`
    UPDATE restaurants SET short_description = ?, recommended_items_json = ?, neighborhood = ?,
      official_website_url = ?, excluded = ? WHERE id = ?
  `).run(text("short_description"), JSON.stringify(items), text("neighborhood"), website, form.has("excluded") ? 1 : 0, id);
  rerankCity(restaurant.city_id);
  // Relative to /admin/restaurant/<id>, so the redirect survives a path prefix.
  return `../city/${restaurant.city_slug}`;
}

// --- Routing ----------------------------------------------------------------

async function track(req) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!TRACKED_EVENTS.has(body.type)) throw new HttpError(400, "Unknown event");
  logEvent(body.type, {
    citySlug: typeof body.city === "string" ? body.city.slice(0, 80) : null,
    restaurantId: Number.isInteger(body.restaurantId) ? body.restaurantId : null,
    value: typeof body.value === "string" ? body.value.trim().toLowerCase().slice(0, 80) : null,
  });
}

async function serveStatic(pathname, res) {
  let relative;
  try {
    relative = normalize(decodeURIComponent(pathname));
  } catch {
    throw new HttpError(400, "Bad path");
  }
  const filePath = join(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR + sep)) throw new HttpError(403, "Forbidden");
  let content;
  try {
    content = await readFile(filePath);
  } catch {
    throw new HttpError(404, "Not found");
  }
  res.writeHead(200, {
    "Content-Type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  res.end(content);
}

function sendHtml(res, html, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  res.end(html);
}

function aboutPage(base, origin) {
  return layout({
    base,
    origin,
    path: "/about",
    title: "About — Roamtable",
    description: "Roamtable is an independent restaurant guide run by Michael Sohn.",
    body: `
<section class="prose">
  <h1>About Roamtable</h1>
  <p>Roamtable is a short list of restaurants worth trying in destinations across the United States, especially places a traveler may not know well.</p>
  <p>Roamtable is an independent site run by Michael Sohn (<a href="mailto:dataworkman@gmail.com">dataworkman@gmail.com</a>).</p>
  <p>The lists are editorially independent. Restaurants do not pay for a place on a list, and Roamtable is not affiliated with the restaurants it names.</p>
  <p>Each page answers a simple question: where should I eat here? The lists stay short so you do not have to sort through hundreds of reviews. Most destinations show ten restaurants. The largest show a longer list. <a href="${base}how-we-rank">How we rank</a> explains the method.</p>
  <p>Places are chosen from publicly available ratings and from how many people have reviewed them. Widely known national chains are usually left off, so a list can lean local. The short note under a restaurant’s name is written for this site.</p>
  <p>Hours, directions, and reviews stay on Google Maps. Many cards also link to the restaurant’s own website. Those pages change faster than this list, so they are the place to confirm what is open.</p>
  <p>Roamtable covers selected destinations in the US, not every city. <a href="${base}">See the ones that are on the map.</a></p>
  <p><a href="${base}privacy">Privacy policy</a> · <a href="${base}terms">Terms of use</a></p>
</section>`,
  });
}

function privacyPage(base, origin) {
  return layout({
    base,
    origin,
    path: "/privacy",
    title: "Privacy policy — Roamtable",
    description: "What Roamtable collects, how location is used, and how advertising cookies work.",
    body: `
<section class="prose">
  <h1>Privacy policy</h1>
  <p>This policy describes what Roamtable itself collects, and what happens when advertising or Google Maps is involved. It was last updated on December 15, 2026.</p>

  <h2>What the site stores</h2>
  <p>Roamtable has no accounts and does not ask for your name or email. The application stores a few events in its own database:</p>
  <ul>
    <li>When you open a destination page, it records a page view with that destination and the time. The home page, this page, and the about page are not recorded that way.</li>
    <li>A click on a restaurant card, “View on Google Maps,” or “Official site” records that kind of click, the destination, and the restaurant.</li>
    <li>If you search the destination list, nothing matches, and you pause on a query of at least three characters, the search text is stored. That is how missing destinations get noticed.</li>
    <li>If you use “Show my location,” the server stores only an outcome word such as tap, ok, denied, timeout, unavailable, unsupported, or outside. It does not store where you were.</li>
  </ul>
  <p>Those events do not include a name. The application does not attach your IP address to them. Ordinary connection logs on the host in front of the site may still exist; they are not part of this database.</p>

  <h2>Location</h2>
  <p>The home page button “Show my location” uses your browser’s location only if you allow it. The coordinates stay in the browser. They are used to draw a dot and to list the closest destinations. They are not sent to Roamtable. You can refuse the prompt and keep using the map and the lists.</p>

  <h2>Cookies and local storage</h2>
  <p>Roamtable does not set cookies, and it does not use a separate analytics service. One leftover script address, kept so an outdated cached page can reload, writes a single flag in the browser’s session storage. That flag is not sent to the server.</p>

  <h2>Advertising</h2>
  <p>When this site shows ads, third-party vendors, including Google, use cookies to serve ads based on prior visits to this website or other websites. Google’s use of advertising cookies enables it and its partners to serve ads based on visits to this site and other sites on the Internet. You can opt out of personalized advertising by visiting <a href="https://adssettings.google.com" target="_blank" rel="noopener">Google Ads Settings</a> or <a href="https://www.aboutads.info" target="_blank" rel="noopener">www.aboutads.info</a>.</p>

  <h2>Google Maps and other sites</h2>
  <p>Restaurant cards link to Google Maps for current hours, directions, and reviews. Google Maps content is subject to the <a href="https://maps.google.com/help/terms_maps/" target="_blank" rel="noopener">Google Maps/Google Earth Additional Terms of Service</a> and <a href="https://policies.google.com/privacy" target="_blank" rel="noopener">Google’s privacy policy</a>. A link to a restaurant’s own website leaves Roamtable, and that site has its own policy.</p>

  <h2>Contact</h2>
  <p>Questions about this policy: <a href="mailto:dataworkman@gmail.com">dataworkman@gmail.com</a>.</p>
</section>`,
  });
}

function termsPage(base, origin) {
  return layout({
    base,
    origin,
    path: "/terms",
    title: "Terms of use — Roamtable",
    description: "Terms for using Roamtable, an informational restaurant guide.",
    body: `
<section class="prose">
  <h1>Terms of use</h1>
  <p>Roamtable is an informational site. It publishes short lists of restaurants for travelers. It does not take reservations, orders, or payments.</p>
  <p>Rankings are editorial opinion based on public data and may be out of date. A rank is not a statement by the restaurant, and it is not a promise that a place is open or right for you.</p>
  <p>The site is provided as is, with no warranty of any kind, including accuracy or availability.</p>
  <p>Check with the restaurant before visiting for hours, menu, price, and whether they can seat you.</p>
  <h2>Acceptable use</h2>
  <p>Use Roamtable for your own reading. Do not try to break the site, disrupt it, or present these lists as your own or as the restaurant’s.</p>
  <p>Roamtable includes Google Maps features and content.</p>
  <p>Your use of Google Maps features and content is subject to the Google Maps/Google Earth Additional Terms of Service (https://maps.google.com/help/terms_maps/) and the Google Privacy Policy (https://policies.google.com/privacy).</p>
  <p><a href="https://maps.google.com/help/terms_maps/" target="_blank" rel="noopener">Google Maps/Google Earth Additional Terms of Service</a> · <a href="https://policies.google.com/privacy" target="_blank" rel="noopener">Google Privacy Policy</a></p>
  <p>Questions: <a href="mailto:dataworkman@gmail.com">dataworkman@gmail.com</a>.</p>
</section>`,
  });
}

function howWeRankPage(base, origin) {
  const top = config.selection.top_public;
  const topLarge = config.selection.top_public_large;
  const neighborhoodCap = Math.round(
    (config.neighborhoods.cap_per_neighborhood.T5 * topLarge) / top,
  );
  const minReviews = config.ranking.minimum_reviews;
  const minPopulation = largeMinPopulation(config.tiers).toLocaleString("en-US");
  const chains = config.ranking.exclude_national_chains
    ? "Widely known national chains are left off, because the site is configured to exclude them. That lets a list lean toward independent and local restaurants."
    : "National chains are not excluded. A chain is scored lower than a similar independent restaurant.";
  return layout({
    base,
    origin,
    path: "/how-we-rank",
    title: "How we rank — Roamtable",
    description: "How Roamtable chooses a short restaurant list from stored public data, with a neighborhood cap for large cities.",
    body: `
<section class="prose">
  <h1>How we rank</h1>
  <p>Each Roamtable list is an editorial selection, not a live search. The order on the page is the order stored for that destination. Opening a page does not call Google, and it does not reshuffle the list.</p>

  <h2>What goes into a first list</h2>
  <p>A destination’s first list is ordered from data already collected: a public star rating and how many people have reviewed the place. Review volume counts for more of that first-pass score than the star rating does. The score is only a way to sort. It is not shown on the page, and it is not a new rating of the restaurant.</p>
  <p>Places with fewer than ${minReviews} reviews are set aside, along with places that are closed, not primarily a restaurant, or a duplicate of another listing. ${chains}</p>

  <h2>How long the list is</h2>
  <p>Most destinations show ${top} restaurants. A large city — at least ${minPopulation} people, and split into neighborhoods — shows ${topLarge}.</p>
  <p>On a large city’s list, the first pass tries to take no more than ${neighborhoodCap} restaurants from the same neighborhood, so the list is not clustered on one street. If that cap would leave the list short, the remaining places are filled in by score. Smaller destinations are not split that way. An editor can also pin a place that belongs on the list, such as a city’s signature restaurant.</p>
  <p>After that first order is stored, later updates keep it. They do not rebuild the ranking from scratch.</p>

  <h2>How often a list is reviewed</h2>
  <p>Lists are reviewed about once a year. The “Last verified” date under a list is when that stored list was last checked. Hours, menus, and whether a table is available change faster than a yearly review, so check with the restaurant before you go.</p>
  <p>Each pick links to its Google Maps page for current hours, directions and reviews.</p>

  <h2>Corrections</h2>
  <p>If a place has closed, a note is wrong, or a restaurant does not belong on the list, write to <a href="mailto:dataworkman@gmail.com">dataworkman@gmail.com</a>.</p>
</section>`,
  });
}

function publicOrigin(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${PORT}`)
    .split(",")[0]
    .trim();
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const local = host.startsWith("127.") || host.startsWith("localhost") || host.startsWith("[::1]");
  const proto = forwarded || (local ? "http" : "https");
  return `${proto}://${host}`;
}

function robotsTxt(req) {
  return `User-agent: *\nAllow: /\nDisallow: /admin\n\nSitemap: ${publicOrigin(req)}/sitemap.xml\n`;
}

function sitemapXml(req) {
  const origin = publicOrigin(req);
  const paths = ["/", "/about", "/privacy", "/terms", "/how-we-rank", ...publicCities().filter((city) => city.listed > 0).map((city) => `/best-restaurants/${city.slug}`)];
  const urls = paths.map((path) => `  <url><loc>${esc(origin)}${esc(path)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

function notFoundPage(base, origin, path) {
  return layout({
    base,
    origin,
    path: path || "/",
    title: "Not found — Roamtable",
    description: "Page not found",
    body: `<section class="city-header"><h1>Page not found</h1><p><a href="${base}">See all destinations</a></p></section>`,
  });
}

const server = createServer(async (req, res) => {
  // Prefixing the origin keeps paths like "//" from being read as a host name,
  // and a URL that still does not parse must not take the server down.
  let url;
  try {
    url = new URL(`http://localhost${req.url}`);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const path = url.pathname;
  const isRead = req.method === "GET" || req.method === "HEAD";
  const base = "../".repeat(Math.max(path.split("/").length - 2, 0)) || "./";
  const origin = publicOrigin(req);
  let match;
  try {
    if (path.startsWith("/admin")) {
      // Tailscale Serve adds this header for tailnet users and strips it from
      // incoming requests; it is absent on public (Funnel) traffic.
      if (!req.headers["tailscale-user-login"]) throw new HttpError(403, "Admin is only available over the tailnet");
      if (isRead && path === "/admin") return sendHtml(res, adminHome(base));
      if (isRead && (match = path.match(/^\/admin\/city\/([\w-]+)$/))) {
        const html = adminCity(match[1], base);
        if (html) return sendHtml(res, html);
      }
      if (req.method === "POST" && (match = path.match(/^\/admin\/restaurant\/(\d+)$/))) {
        res.writeHead(303, { Location: await saveRestaurant(Number(match[1]), req) });
        return res.end();
      }
      throw new HttpError(404, "Not found");
    }
    if (req.method === "POST" && path === "/api/track") {
      await track(req);
      res.writeHead(204);
      return res.end();
    }
    if (!isRead) throw new HttpError(405, "Method not allowed");
    if (path === "/") return sendHtml(res, homePage(base, origin));
    if (/^\/about\/?$/.test(path)) return sendHtml(res, aboutPage(base, origin));
    if (/^\/privacy\/?$/.test(path)) return sendHtml(res, privacyPage(base, origin));
    if (/^\/terms\/?$/.test(path)) return sendHtml(res, termsPage(base, origin));
    if (/^\/how-we-rank\/?$/.test(path)) return sendHtml(res, howWeRankPage(base, origin));
    if (path === "/ads.txt") {
      if (!ADSENSE_CLIENT) throw new HttpError(404, "Not found");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(`google.com, ${ADSENSE_CLIENT.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0\n`);
    }
    if (path === "/robots.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(robotsTxt(req));
    }
    if (path === "/sitemap.xml") {
      res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(sitemapXml(req));
    }
    if ((match = path.match(/^\/best-restaurants\/([\w-]+)\/?$/))) {
      const html = cityPage(match[1], base, origin);
      if (!html) return sendHtml(res, notFoundPage(base, origin, path), 404);
      if (req.method === "GET") logEvent("page_view", { citySlug: match[1] });
      return sendHtml(res, html);
    }
    if (LEGACY_SCRIPTS.has(path)) {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(LEGACY_RELOAD_SCRIPT);
    }
    await serveStatic(path, res);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    if (status === 404 && isRead && !path.startsWith("/api/") && !extname(path)) {
      return sendHtml(res, notFoundPage(base, origin, path), 404);
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: status === 500 ? "Internal error" : error.message }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`roamtable listening on http://${HOST}:${PORT}`);
});
