// refresh.mjs searches Google only for a destination with no stored rank.
// A ranked destination logs "skipped: already ranked", calls no fetch, and
// writes nothing. No flag turns that search back on.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("ranked cities skip Google and unranked cities get a first list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roam-refresh-skip-"));
  process.env.DB_PATH = join(dir, "test.sqlite");
  process.env.GOOGLE_MAPS_API_KEY = "test-key";
  let fetches = 0;
  let place = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetches += 1;
    assert.match(String(url), /places\.googleapis\.com/);
    return {
      ok: true,
      status: 200,
      json: async () => ({ places: place ? [place] : [] }),
    };
  };
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
  };
  try {
    const { db, seedCities } = await import("../lib/db.mjs");
    const { runRefresh } = await import("../scripts/refresh.mjs");
    seedCities();
    const austin = db.prepare("SELECT * FROM cities WHERE slug = ?").get("austin-tx");
    const jerome = db.prepare("SELECT * FROM cities WHERE slug = ?").get("jerome-az");
    assert.equal(jerome.tier, "T1");
    db.prepare(`
      INSERT INTO restaurants (
        city_id, name, slug, place_id, rank, internal_score, flags_json,
        active, short_description
      ) VALUES (?, 'Franklin Barbecue', 'franklin', 'franklin-place', 1, 10, '[]', 1, 'Stored description.')
    `).run(austin.id);

    const snapshot = () => ({
      restaurants: db.prepare("SELECT * FROM restaurants ORDER BY id").all(),
      cities: db.prepare("SELECT * FROM cities ORDER BY id").all(),
      calls: db.prepare("SELECT * FROM api_calls ORDER BY id").all(),
      snapshots: db.prepare("SELECT * FROM ranking_snapshots ORDER BY id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY id").all(),
    });
    const before = snapshot();
    const rankedCode = await runRefresh(["austin-tx", "--recluster"]);
    assert.equal(rankedCode, 0);
    assert.equal(fetches, 0);
    assert.deepEqual(logs, ["skipped: already ranked"]);
    assert.deepEqual(snapshot(), before);

    place = {
      id: "jerome-test-place",
      displayName: { text: "Jerome Test Kitchen" },
      rating: 4.6,
      userRatingCount: 250,
      location: { latitude: jerome.latitude, longitude: jerome.longitude },
      businessStatus: "OPERATIONAL",
      primaryType: "restaurant",
      primaryTypeDisplayName: { text: "Restaurant" },
      addressComponents: [
        { types: ["administrative_area_level_1"], shortText: jerome.state, longText: "Arizona" },
        { types: ["locality"], longText: jerome.name },
      ],
      websiteUri: "https://example.com/jerome-test",
    };
    logs.length = 0;
    const firstCode = await runRefresh(["jerome-az"]);
    assert.equal(firstCode, 0);
    assert.ok(fetches > 0);
    const listed = db.prepare(
      "SELECT name, rank, short_description FROM restaurants WHERE city_id = ? AND rank IS NOT NULL ORDER BY rank",
    ).all(jerome.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Jerome Test Kitchen");
    assert.equal(listed[0].rank, 1);
    const austinRow = db.prepare(
      "SELECT name, rank, short_description, active FROM restaurants WHERE city_id = ?",
    ).get(austin.id);
    assert.equal(austinRow.name, "Franklin Barbecue");
    assert.equal(austinRow.rank, 1);
    assert.equal(austinRow.short_description, "Stored description.");
    assert.equal(austinRow.active, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n, 2);
    const queue = readFileSync(new URL("./big-queue.sh", import.meta.url), "utf8");
    assert.match(queue, /scripts\/refresh\.mjs/);
    assert.match(queue, /limit reached/);
  } finally {
    console.log = originalLog;
    globalThis.fetch = originalFetch;
  }
});
