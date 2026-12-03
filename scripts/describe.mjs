// Helpers for writing restaurant descriptions by hand, without calling Google.
//
//   node scripts/describe.mjs missing            published restaurants with no description
//   node scripts/describe.mjs list <slug>…       a destination's Top 10 with ids and websites
//   node scripts/describe.mjs save <slug> <file.json>
//
// The JSON file holds [{ "id": 1, "name": "…", "text": "…" | null, "items": ["…"] }].
// Every id must belong to the destination and match its name exactly, or
// nothing is written.
import { readFileSync } from "node:fs";
import { config, db } from "../lib/db.mjs";

const [command, ...rest] = process.argv.slice(2);
const top = config.selection.top_public;

function row(r) {
  return [r.id, r.rank, r.name, r.cuisine, r.neighborhood, r.official_website_url].join(" | ");
}

if (command === "missing") {
  const rows = db.prepare(`
    SELECT c.slug, r.* FROM restaurants r JOIN cities c ON c.id = r.city_id
    WHERE r.rank <= ? AND r.short_description IS NULL ORDER BY c.priority, r.rank
  `).all(top);
  for (const r of rows) console.log(`${r.slug} | ${row(r)}`);
  console.log(`${rows.length} without a description`);
} else if (command === "list") {
  for (const slug of rest) {
    console.log(`== ${slug}`);
    const rows = db.prepare(`
      SELECT r.* FROM restaurants r JOIN cities c ON c.id = r.city_id
      WHERE c.slug = ? AND r.rank <= ? ORDER BY r.rank
    `).all(slug, top);
    for (const r of rows) console.log(row(r));
  }
} else if (command === "save") {
  const [slug, file] = rest;
  const entries = JSON.parse(readFileSync(file, "utf8"));
  const update = db.prepare(`
    UPDATE restaurants SET short_description = ?, recommended_items_json = ?
    WHERE id = ? AND name = ? AND city_id = (SELECT id FROM cities WHERE slug = ?)
  `);
  db.exec("BEGIN");
  for (const { id, name, text, items = [] } of entries) {
    const { changes } = update.run(text || null, items.length ? JSON.stringify(items) : null, id, name, slug);
    if (changes !== 1) {
      db.exec("ROLLBACK");
      throw new Error(`No match for ${id} ${name} in ${slug}`);
    }
  }
  db.exec("COMMIT");
  console.log(slug, JSON.stringify(db.prepare(`
    SELECT COUNT(*) AS listed, SUM(short_description IS NOT NULL) AS described
    FROM restaurants WHERE rank <= ? AND city_id = (SELECT id FROM cities WHERE slug = ?)
  `).get(top, slug)));
} else {
  console.log("Usage: node scripts/describe.mjs missing | list <slug>… | save <slug> <file.json>");
  process.exit(1);
}
