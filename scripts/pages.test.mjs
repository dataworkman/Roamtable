// Public pages: attribution, terms, AdSense, ranking copy, and structured data.
// A temp database and a local server. No Google Places calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "roamtable-pages-"));
const children = [];

const MAPS_NOTE = "Each pick links to its Google Maps page for current hours, directions and reviews.";
const MAPS_TERMS = "https://maps.google.com/help/terms_maps/";
const GOOGLE_PRIVACY = "https://policies.google.com/privacy";
const TERMS_SENTENCE = "Roamtable includes Google Maps features and content.";
const TERMS_MAPS = "Your use of Google Maps features and content is subject to the Google Maps/Google Earth Additional Terms of Service (https://maps.google.com/help/terms_maps/) and the Google Privacy Policy (https://policies.google.com/privacy).";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
    probe.on("error", reject);
  });
}

async function startServer(name, adsense) {
  const port = await freePort();
  const dbPath = join(dir, `${name}.sqlite`);
  const env = { ...process.env, HOST: "127.0.0.1", PORT: String(port), DB_PATH: dbPath };
  delete env.ADSENSE_CLIENT;
  delete env.GOOGLE_MAPS_API_KEY;
  if (adsense !== undefined) env.ADSENSE_CLIENT = adsense;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start\n${out}\n${err}`)), 15000);
    let settled = false;
    const succeed = () => {
      if (settled || !out.includes("listening")) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`server exited ${code}\n${out}\n${err}`));
    });
    child.stdout.on("data", succeed);
    succeed();
  });
  return { origin: `http://127.0.0.1:${port}`, dbPath };
}

async function get(origin, path) {
  const res = await fetch(`${origin}${path}`);
  return { status: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
}

function jsonLd(html) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.ok(blocks.length >= 1, "json-ld present");
  return blocks.map((block) => JSON.parse(block[1]));
}

function typesOf(node, found = []) {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const item of node) typesOf(item, found);
    return found;
  }
  if (typeof node["@type"] === "string") found.push(node["@type"]);
  for (const value of Object.values(node)) typesOf(value, found);
  return found;
}

function scriptSrcs(html) {
  return [...html.matchAll(/<script\b[^>]*>/g)]
    .map((match) => /src="([^"]*)"/.exec(match[0])?.[1])
    .filter(Boolean);
}

const plain = await startServer("plain");
const enabled = await startServer("enabled", "ca-pub-9876543210");
const invalid = await startServer("invalid", "pub-123");

process.env.DB_PATH = plain.dbPath;
const { db } = await import("../lib/db.mjs");
const charleston = db.prepare("SELECT * FROM cities WHERE slug = ?").get("charleston-sc");
const rhodeIsland = db.prepare("SELECT slug, state FROM cities WHERE state = 'RI' AND active = 1").get();
const sameState = db.prepare(
  "SELECT COUNT(*) AS n FROM cities WHERE state = 'SC' AND active = 1 AND id != ?",
).get(charleston.id).n;
assert.ok(charleston);
assert.ok(sameState >= 3 && sameState <= 6);
db.prepare("UPDATE cities SET last_refreshed_at = ? WHERE id = ?").run("2026-06-15T18:00:00.000Z", charleston.id);
const insert = db.prepare(`
  INSERT INTO restaurants (
    city_id, name, slug, place_id, rank, internal_score, google_maps_url, flags_json, active
  ) VALUES (?, ?, ?, ?, ?, 1, ?, '[]', 1)
`);
insert.run(
  charleston.id,
  "Harbor Test Kitchen",
  "harbor-test-kitchen",
  "harbor-place",
  1,
  "https://www.google.com/maps/search/?api=1&query=Harbor%20Test%20Kitchen&query_place_id=harbor-place",
);
insert.run(charleston.id, "Second Kitchen", "second-kitchen", "second-place", 2, null);
db.close();

test.after(() => {
  for (const child of children) child.kill("SIGTERM");
});

test("city page attributes Google Maps, dates the list, and links each card", async () => {
  const { status, text } = await get(plain.origin, "/best-restaurants/charleston-sc");
  assert.equal(status, 200);
  assert.match(text, /<html lang="en">/);
  assert.match(text, /<h1>Best restaurants in Charleston, SC<\/h1>/);
  assert.match(text, /<title>Best restaurants in Charleston, SC — Roamtable<\/title>/);
  assert.match(text, /<meta name="description" content="/);
  assert.match(text, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/best-restaurants\/charleston-sc">/);
  assert.match(text, /<meta property="og:title" content="Best restaurants in Charleston, SC — Roamtable">/);
  assert.match(text, /<meta property="og:description" content="/);
  assert.match(text, /<meta name="twitter:title" content="Best restaurants in Charleston, SC — Roamtable">/);
  assert.match(text, /<meta name="twitter:description" content="/);
  assert.match(text, /aria-label="Breadcrumb"[\s\S]*<a href="\.\.\/">Home<\/a>[\s\S]*South Carolina[\s\S]*Charleston, SC/);
  assert.match(text, /Last updated June 15, 2026/);

  const listAt = text.indexOf('class="restaurant-list"');
  const attributionAt = text.indexOf('<p class="gmp-attribution" translate="no">Data from Google Maps</p>');
  const noteAt = text.indexOf(MAPS_NOTE);
  const verifiedAt = text.indexOf("Last verified June 2026");
  assert.ok(listAt !== -1 && listAt < attributionAt);
  assert.ok(attributionAt !== -1 && attributionAt < noteAt);
  assert.ok(noteAt < verifiedAt);
  assert.match(text, /<a href="\.\.\/how-we-rank">How we rank<\/a>/);
  assert.match(text, /<a href="\.\.\/how-we-rank">How we rank<\/a>[\s\S]*class="restaurant-list"/);

  const mapsLinks = [...text.matchAll(/<a class="button primary"[^>]*>View on Google Maps<\/a>/g)].map((match) => match[0]);
  assert.equal(mapsLinks.length, 2);
  for (const link of mapsLinks) {
    assert.match(link, /rel="noopener"/);
    assert.match(link, /query_place_id=/);
    assert.match(link, /^<a /);
  }
  assert.match(text, /query_place_id=harbor-place/);
  assert.match(text, /query_place_id=second-place/);
  assert.equal(text.includes("google-adsense-account"), false);
  assert.equal(text.includes("adsbygoogle"), false);
});

test("nearby destinations stay in-state when the state has enough cities", async () => {
  const { text } = await get(plain.origin, "/best-restaurants/charleston-sc");
  const section = text.match(/<section class="nearby"[\s\S]*?<\/section>/)?.[0] ?? "";
  const hrefs = [...section.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(hrefs.length, sameState);
  assert.ok(hrefs.length >= 3 && hrefs.length <= 6);
  for (const href of hrefs) {
    assert.match(href, /best-restaurants\/[a-z0-9-]+-sc$/);
    assert.equal(href.includes("charleston-sc"), false);
  }
});

test("nearby destinations fall back to the nearest cities", async () => {
  const { status, text } = await get(plain.origin, `/best-restaurants/${rhodeIsland.slug}`);
  assert.equal(status, 200);
  const section = text.match(/<section class="nearby"[\s\S]*?<\/section>/)?.[0] ?? "";
  const hrefs = [...section.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(hrefs.length >= 3 && hrefs.length <= 6);
  assert.ok(hrefs.some((href) => !href.endsWith("-ri")));
  assert.equal(hrefs.some((href) => href.endsWith(`/${rhodeIsland.slug}`)), false);
});

test("city page JSON-LD is an item list and breadcrumbs, without review markup", async () => {
  const { text } = await get(plain.origin, "/best-restaurants/charleston-sc");
  const graphs = jsonLd(text);
  const types = graphs.flatMap((graph) => typesOf(graph));
  for (const expected of ["WebSite", "Organization", "ItemList", "BreadcrumbList"]) {
    assert.ok(types.includes(expected), expected);
  }
  assert.equal(types.includes("Review"), false);
  assert.equal(types.includes("AggregateRating"), false);
  assert.equal(text.includes("aggregateRating"), false);

  const graph = graphs[0]["@graph"];
  const org = graph.find((node) => node["@type"] === "Organization");
  assert.equal(org.name, "Roamtable");
  assert.equal(org.email, "dataworkman@gmail.com");
  const list = graph.find((node) => node["@type"] === "ItemList");
  assert.deepEqual(
    list.itemListElement.map((item) => item.position),
    [1, 2],
  );
  assert.deepEqual(
    list.itemListElement.map((item) => item.name),
    ["Harbor Test Kitchen", "Second Kitchen"],
  );
  assert.match(list.itemListElement[0].url, /query_place_id=harbor-place/);
  assert.match(list.itemListElement[1].url, /query_place_id=second-place/);
  const crumbs = graph.find((node) => node["@type"] === "BreadcrumbList").itemListElement;
  assert.deepEqual(crumbs.map((crumb) => crumb.name), ["Home", "South Carolina", "Charleston, SC"]);
  assert.deepEqual(crumbs.map((crumb) => crumb.position), [1, 2, 3]);
});

test("home page publishes WebSite and Organization structured data", async () => {
  const { status, text } = await get(plain.origin, "/");
  assert.equal(status, 200);
  const types = jsonLd(text).flatMap((graph) => typesOf(graph));
  assert.ok(types.includes("WebSite"));
  assert.ok(types.includes("Organization"));
  assert.equal(types.includes("ItemList"), false);
  assert.match(text, /<a href="\.\/about">About<\/a> · <a href="\.\/privacy">Privacy<\/a> · <a href="\.\/terms">Terms<\/a> · <a href="\.\/how-we-rank">How we rank<\/a>/);
  for (const src of scriptSrcs(text)) assert.equal(src.startsWith("http"), false);
});

test("/how-we-rank explains the stored list and links out to Maps", async () => {
  const { status, text } = await get(plain.origin, "/how-we-rank");
  assert.equal(status, 200);
  assert.match(text, /<title>How we rank — Roamtable<\/title>/);
  assert.match(text, /editorial selection/);
  assert.match(text, /Most destinations show 10 restaurants/);
  assert.match(text, /shows 20/);
  assert.match(text, /no more than 6 restaurants from the same neighborhood/);
  assert.match(text, /fewer than 100 reviews/);
  assert.match(text, /national chains are left off/i);
  assert.match(text, /reviewed about once a year/);
  assert.match(text, /Last verified/);
  assert.match(text, /mailto:dataworkman@gmail.com/);
  assert.ok(text.includes(MAPS_NOTE));
  assert.match(text, /<a href="\.\/how-we-rank">How we rank<\/a>/);
});

test("/terms states the rules and the footer links to it", async () => {
  const { status, text } = await get(plain.origin, "/terms");
  assert.equal(status, 200);
  assert.match(text, /<title>Terms of use — Roamtable<\/title>/);
  assert.match(text, /informational site/);
  assert.match(text, /editorial opinion based on public data and may be out of date/);
  assert.match(text, /no warranty/);
  assert.match(text, /Check with the restaurant before visiting/);
  assert.match(text, /Acceptable use/);
  assert.match(text, /mailto:dataworkman@gmail.com/);
  assert.ok(text.includes(TERMS_SENTENCE));
  assert.ok(text.includes(TERMS_MAPS));
  assert.match(text, /<a href="\.\/terms">Terms<\/a>/);
});

test("about names the publisher and privacy links Google’s policies, without photos", async () => {
  const about = await get(plain.origin, "/about");
  assert.equal(about.status, 200);
  assert.match(about.text, /independent site run by Michael Sohn/);
  assert.match(about.text, /mailto:dataworkman@gmail.com/);
  assert.match(about.text, /do not pay for a place on a list/);
  assert.match(about.text, /not affiliated with the restaurants/);
  assert.match(about.text, /href="\.\/how-we-rank"/);
  assert.match(about.text, /href="\.\/terms"/);
  assert.doesNotMatch(about.text, /photo/i);

  const privacy = await get(plain.origin, "/privacy");
  assert.equal(privacy.status, 200);
  assert.match(privacy.text, new RegExp(MAPS_TERMS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(privacy.text, new RegExp(GOOGLE_PRIVACY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(privacy.text, /photo/i);
  assert.doesNotMatch(privacy.text, /If a card includes a photo/);
});

test("sitemap lists the policy pages and robots points at it", async () => {
  const sitemap = await get(plain.origin, "/sitemap.xml");
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.type, /application\/xml/);
  assert.match(sitemap.text, /<loc>http:\/\/127\.0\.0\.1:\d+\/terms<\/loc>/);
  assert.match(sitemap.text, /<loc>http:\/\/127\.0\.0\.1:\d+\/how-we-rank<\/loc>/);
  assert.match(sitemap.text, /<loc>http:\/\/127\.0\.0\.1:\d+\/best-restaurants\/charleston-sc<\/loc>/);

  const robots = await get(plain.origin, "/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.text, /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);
});

test("attribution style is small and readable", async () => {
  const css = await get(plain.origin, "/assets/site.css");
  assert.equal(css.status, 200);
  const rule = css.text.match(/\.gmp-attribution\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(rule, /font-size:\s*0\.8125rem/);
  assert.match(rule, /color:\s*var\(--text-2\)/);
  assert.doesNotMatch(rule, /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0\b/);
});

test("ads.txt and the AdSense tag follow ADSENSE_CLIENT", async () => {
  const off = await get(plain.origin, "/ads.txt");
  assert.equal(off.status, 404);
  const offHome = await get(plain.origin, "/");
  assert.equal(offHome.text.includes("google-adsense-account"), false);
  assert.equal(offHome.text.includes("adsbygoogle.js"), false);

  const bad = await get(invalid.origin, "/ads.txt");
  assert.equal(bad.status, 404);
  const badHome = await get(invalid.origin, "/");
  assert.equal(badHome.text.includes("google-adsense-account"), false);
  assert.equal(badHome.text.includes("adsbygoogle.js"), false);

  const on = await get(enabled.origin, "/ads.txt");
  assert.equal(on.status, 200);
  assert.match(on.type, /^text\/plain/);
  assert.equal(on.text.trim(), "google.com, pub-9876543210, DIRECT, f08c47fec0942fa0");
  const onHome = await get(enabled.origin, "/");
  assert.match(onHome.text, /<meta name="google-adsense-account" content="ca-pub-9876543210">/);
  assert.match(
    onHome.text,
    /<script async src="https:\/\/pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js\?client=ca-pub-9876543210" crossorigin="anonymous"><\/script>/,
  );
  const external = scriptSrcs(onHome.text).filter((src) => src.startsWith("http"));
  assert.deepEqual(external, [
    "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9876543210",
  ]);
});
