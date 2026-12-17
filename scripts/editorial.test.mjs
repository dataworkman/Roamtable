// Editorial copy is a one-time seed. No network and no Google calls.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "roamtable-editorial-"));
process.env.DB_PATH = join(dir, "test.sqlite");

const { applyEditorial, db, seedCities, slugify } = await import("../lib/db.mjs");

const cities = JSON.parse(readFileSync(new URL("../data/cities.json", import.meta.url), "utf8"));
const intros = JSON.parse(readFileSync(new URL("../data/introductions.json", import.meta.url), "utf8"));
const descriptions = JSON.parse(readFileSync(new URL("../data/descriptions.json", import.meta.url), "utf8"));

test("every destination has one original introduction", () => {
  const slugs = cities.map((city) => slugify(`${city.name} ${city.state}`));
  assert.deepEqual(Object.keys(intros).sort(), [...slugs].sort());
  for (const [slug, text] of Object.entries(intros)) {
    assert.equal(typeof text, "string", slug);
    assert.ok(text.length > 80, slug);
    assert.ok(!text.includes("internal_score"), slug);
    assert.ok(!/\b(best|award-winning|#1)\b/i.test(text), slug);
  }
});

test("descriptions are non-empty and name a known destination", () => {
  const slugs = new Set(cities.map((city) => slugify(`${city.name} ${city.state}`)));
  assert.ok(descriptions.length > 0);
  for (const entry of descriptions) {
    assert.ok(slugs.has(entry.slug), entry.slug);
    assert.ok(entry.name.trim().length > 1);
    assert.ok(entry.text.trim().length > 15, entry.name);
  }
});

test("applyEditorial runs once and then leaves database edits alone", () => {
  seedCities();
  const marked = (id) => db.prepare("SELECT applied_at FROM editorial_applied WHERE id = ?").get(id);

  const beforeRestaurants = applyEditorial();
  assert.equal(beforeRestaurants.introsApplied, cities.length);
  assert.equal(beforeRestaurants.descriptionsPending, true);
  assert.equal(beforeRestaurants.filled, 0);
  assert.ok(marked("introductions"));
  assert.equal(marked("descriptions"), undefined);
  assert.equal(
    db.prepare("SELECT introduction FROM cities WHERE slug = ?").get("charleston-sc").introduction,
    intros["charleston-sc"],
  );

  db.prepare("UPDATE cities SET introduction = ? WHERE slug = ?").run("manual intro", "charleston-sc");
  const orlando = db.prepare("SELECT id FROM cities WHERE slug = ?").get("orlando-fl");
  const sample = descriptions.find((entry) => entry.slug === "orlando-fl");
  const other = descriptions.find((entry) => entry.slug === "orlando-fl" && entry.name !== sample.name);
  const insert = db.prepare(`
    INSERT INTO restaurants (city_id, name, slug, place_id, rank, internal_score, flags_json, short_description)
    VALUES (?, ?, ?, ?, 1, 1, '[]', ?)
  `);
  insert.run(orlando.id, sample.name, "sample", "place-sample", null);
  insert.run(orlando.id, other.name, "other", "place-other", "Already written by hand.");
  insert.run(orlando.id, "Not In The File", "extra", "place-extra", null);

  const withRestaurants = applyEditorial();
  assert.equal(withRestaurants.introsApplied, 0);
  assert.equal(withRestaurants.filled, 1);
  assert.equal(withRestaurants.skippedExisting, 1);
  assert.equal(withRestaurants.descriptionsPending, false);
  assert.equal(
    db.prepare("SELECT introduction FROM cities WHERE slug = ?").get("charleston-sc").introduction,
    "manual intro",
  );
  assert.equal(
    db.prepare("SELECT short_description FROM restaurants WHERE place_id = ?").get("place-sample").short_description,
    sample.text.trim(),
  );
  assert.equal(
    db.prepare("SELECT short_description FROM restaurants WHERE place_id = ?").get("place-other").short_description,
    "Already written by hand.",
  );
  assert.equal(
    db.prepare("SELECT short_description FROM restaurants WHERE place_id = ?").get("place-extra").short_description,
    null,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n, 3);

  db.prepare("UPDATE cities SET introduction = ? WHERE slug = ?").run("manual intro revised", "charleston-sc");
  db.prepare("UPDATE restaurants SET short_description = ? WHERE place_id = ?").run("edited after seed", "place-sample");
  const introStamp = marked("introductions").applied_at;
  const descriptionStamp = marked("descriptions").applied_at;
  const again = applyEditorial();
  assert.equal(again.alreadyApplied, true);
  assert.equal(again.filled, 0);
  assert.equal(again.introsApplied, 0);
  assert.equal(
    db.prepare("SELECT introduction FROM cities WHERE slug = ?").get("charleston-sc").introduction,
    "manual intro revised",
  );
  assert.equal(
    db.prepare("SELECT short_description FROM restaurants WHERE place_id = ?").get("place-sample").short_description,
    "edited after seed",
  );
  assert.equal(
    db.prepare("SELECT short_description FROM restaurants WHERE place_id = ?").get("place-other").short_description,
    "Already written by hand.",
  );
  assert.equal(marked("introductions").applied_at, introStamp);
  assert.equal(marked("descriptions").applied_at, descriptionStamp);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cities").get().n, cities.length);
});
