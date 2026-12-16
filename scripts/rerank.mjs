// Recompute ranks from restaurants already stored. Does not search Google Places.
// A destination that already has ranks keeps that stored order. A list shorter
// than the city's public length is filled by reactivating other eligible rows
// already in the database, not by searching Google. Score order and the
// neighborhood cap apply only before any rank is stored.
// Large cities (tier T5, population >= 300,000, neighborhood centers) publish
// 20, with the per-neighborhood cap scaled from 3 to 6. Every other
// destination stays at 10. Run this after the list length changes so existing
// rows pick up the new order without a refresh:
//
//   node scripts/rerank.mjs                  every large city
//   node scripts/rerank.mjs orlando-fl       one or more slugs
//   node scripts/rerank.mjs --all            every destination
import { cityPublication, db, rerankCity, seedCities } from "../lib/db.mjs";

seedCities();

const args = process.argv.slice(2);
const all = args.includes("--all");
const slugs = args.filter((arg) => !arg.startsWith("--"));

let cities;
if (slugs.length) {
  cities = slugs.map((slug) => {
    const city = db.prepare("SELECT * FROM cities WHERE slug = ?").get(slug);
    if (!city) throw new Error(`Unknown destination: ${slug}`);
    return city;
  });
} else if (all) {
  cities = db.prepare("SELECT * FROM cities WHERE active = 1 ORDER BY priority").all();
} else {
  cities = db
    .prepare("SELECT * FROM cities WHERE active = 1 ORDER BY priority")
    .all()
    .filter((city) => cityPublication(city).large);
}

if (cities.length === 0) {
  console.log(slugs.length || all ? "No destinations to re-rank." : "No large destinations to re-rank.");
  process.exit(0);
}

const rankedInList = db.prepare(
  "SELECT COUNT(*) AS n FROM restaurants WHERE city_id = ? AND rank IS NOT NULL AND rank <= ?",
);
const activeCount = db.prepare("SELECT COUNT(*) AS n FROM restaurants WHERE city_id = ? AND active = 1");

db.exec("BEGIN");
try {
  for (const city of cities) {
    rerankCity(city.id);
    const { large, top, cap } = cityPublication(city);
    const ranked = rankedInList.get(city.id, top).n;
    const active = activeCount.get(city.id).n;
    console.log(
      [
        city.slug,
        large ? "large" : "standard",
        `public ${top}`,
        cap ? `cap ${cap}` : "no cap",
        `ranked ${ranked}`,
        `active ${active}`,
      ].join("  "),
    );
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}
console.log(`Re-ranked ${cities.length} destination(s). No Google Places calls.`);
