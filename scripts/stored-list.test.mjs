// Published lists follow the order already stored in the database.
// No network and no Google Places calls. The fixture mirrors a large city
// whose stored rows include previously reactivated restaurants, plus blocked
// places that used to occupy the refresh batch and knock the list under 20.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("large-city lists stay at 20 in stored database order without Google", async () => {
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetches += 1;
    throw new Error("Google Places must not be called");
  };
  const dir = mkdtempSync(join(tmpdir(), "roam-stored-order-"));
  process.env.DB_PATH = join(dir, "test.sqlite");
  try {
    const { cityPublication, db, rerankCity, seedCities } = await import("../lib/db.mjs");
    const { storeCity } = await import("../scripts/refresh.mjs");
    seedCities();

    const austin = db.prepare("SELECT * FROM cities WHERE slug = ?").get("austin-tx");
    const honolulu = db.prepare("SELECT * FROM cities WHERE slug = ?").get("honolulu-hi");
    const nashville = db.prepare("SELECT * FROM cities WHERE slug = ?").get("nashville-tn");
    for (const city of [austin, honolulu, nashville]) {
      assert.deepEqual(cityPublication(city), { large: true, top: 20, cap: 6 });
    }

    const insert = db.prepare(`
      INSERT INTO restaurants (
        city_id, name, slug, place_id, rank, internal_score, flags_json,
        active, excluded, center_index, short_description
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    const add = (city, name, { score, rank = null, active = 1, flags = [], excluded = 0, description }) => {
      insert.run(
        city.id,
        name,
        `${city.slug}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        `${city.id}-${name}`,
        rank,
        score,
        JSON.stringify(flags),
        active,
        excluded,
        description,
      );
    };
    const blocking = ["chain", "closed", "not_restaurant", "low_reviews", "duplicate"];

    // Scores rise with the rank number, so a score sort would reverse the list.
    // Ranks 17–20 were already reactivated from rows stored in the database.
    for (let rank = 1; rank <= 20; rank += 1) {
      const name = `A${String(rank).padStart(2, "0")}`;
      add(austin, name, {
        score: rank,
        rank,
        description: rank > 16 ? "Reactivated from the stored list." : "Stored list.",
      });
    }
    add(austin, "Next stored", {
      score: 123456,
      description: "Next stored restaurant.",
    });
    blocking.forEach((flag, index) => {
      add(austin, `Blocked ${flag}`, {
        score: 100000 - index,
        flags: [flag],
        description: "Blocked description stays.",
      });
    });
    add(austin, "Excluded spot", {
      score: 100000,
      excluded: 1,
      description: "Excluded description stays.",
    });
    for (const [name, score] of [["Dormant high", 80000], ["Dormant mid", 70000], ["Dormant low", 60000]]) {
      add(austin, name, { score, active: 0, description: "Dormant description stays." });
    }

    // Honolulu's reactivated rows are active again but not yet ranked. They
    // follow the stored ranks. A higher-scoring dormant row must not pass them.
    for (let rank = 1; rank <= 16; rank += 1) {
      add(honolulu, `H${String(rank).padStart(2, "0")}`, {
        score: rank,
        rank,
        description: "Stored list.",
      });
    }
    [40, 30, 20, 10].forEach((score, index) => {
      add(honolulu, `H${String(17 + index).padStart(2, "0")}`, {
        score,
        description: "Reactivated from the stored list.",
      });
    });
    add(honolulu, "Honolulu dormant", {
      score: 90000,
      active: 0,
      description: "Dormant description stays.",
    });
    blocking.forEach((flag, index) => {
      add(honolulu, `Blocked ${flag}`, {
        score: 100000 - index,
        flags: [flag],
        description: "Blocked description stays.",
      });
    });

    // Nashville is the short list: 16 ranked rows, and 14 blocked rows that
    // would have filled a 30-candidate Google batch. The four stored rows that
    // make 20 are inactive until ranking reactivates them.
    for (let rank = 1; rank <= 16; rank += 1) {
      add(nashville, `N${String(rank).padStart(2, "0")}`, {
        score: rank,
        rank,
        description: "Stored list.",
      });
    }
    [40, 30, 20, 10].forEach((score, index) => {
      add(nashville, `N${String(17 + index).padStart(2, "0")}`, {
        score,
        active: 0,
        description: "Reactivated from the stored list.",
      });
    });
    for (let index = 0; index < 14; index += 1) {
      const flag = blocking[index % blocking.length];
      add(nashville, `Blocked ${index}`, {
        score: 100000 - index,
        flags: [flag],
        description: "Blocked description stays.",
      });
    }

    const before = db.prepare("SELECT id, name, short_description FROM restaurants").all();
    const cityCount = db.prepare("SELECT COUNT(*) AS n FROM cities").get().n;
    assert.equal(cityCount, 156);

    // Same query the public city page uses.
    const published = (city) => db.prepare(
      "SELECT name, rank, short_description FROM restaurants WHERE city_id = ? AND rank <= ? ORDER BY rank",
    ).all(city.id, cityPublication(city).top);

    rerankCity(austin.id);
    rerankCity(honolulu.id);
    rerankCity(nashville.id);

    const austinList = published(austin);
    assert.deepEqual(austinList.map((row) => row.name), Array.from({ length: 20 }, (_, index) => `A${String(index + 1).padStart(2, "0")}`));
    assert.deepEqual(austinList.map((row) => row.rank), Array.from({ length: 20 }, (_, index) => index + 1));
    assert.equal(austinList[16].short_description, "Reactivated from the stored list.");
    const nextStored = db.prepare("SELECT rank, active FROM restaurants WHERE city_id = ? AND name = ?").get(austin.id, "Next stored");
    assert.equal(nextStored.rank, null);
    assert.equal(nextStored.active, 1);
    const dormant = db.prepare("SELECT rank, active FROM restaurants WHERE city_id = ? AND name = ?").get(austin.id, "Dormant high");
    assert.equal(dormant.rank, null);
    assert.equal(dormant.active, 0);

    const honoluluList = published(honolulu);
    assert.deepEqual(
      honoluluList.map((row) => row.name),
      [...Array.from({ length: 16 }, (_, index) => `H${String(index + 1).padStart(2, "0")}`), "H17", "H18", "H19", "H20"],
    );
    assert.equal(honoluluList.length, 20);
    assert.equal(honoluluList[16].short_description, "Reactivated from the stored list.");
    const honoluluDormant = db.prepare("SELECT rank, active FROM restaurants WHERE city_id = ? AND name = ?").get(honolulu.id, "Honolulu dormant");
    assert.equal(honoluluDormant.rank, null);
    assert.equal(honoluluDormant.active, 0);

    const nashvilleList = published(nashville);
    assert.deepEqual(
      nashvilleList.map((row) => row.name),
      Array.from({ length: 20 }, (_, index) => `N${String(index + 1).padStart(2, "0")}`),
    );
    assert.equal(nashvilleList.length, 20);
    for (const name of ["N17", "N18", "N19", "N20"]) {
      const row = db.prepare("SELECT rank, active, short_description FROM restaurants WHERE city_id = ? AND name = ?").get(nashville.id, name);
      assert.equal(row.active, 1);
      assert.equal(row.short_description, "Reactivated from the stored list.");
      assert.ok(row.rank >= 17 && row.rank <= 20);
    }
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM restaurants WHERE city_id = ? AND name LIKE 'Blocked %' AND rank IS NOT NULL").get(nashville.id).n,
      0,
    );

    const countBeforeRefresh = db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n;
    storeCity(austin, [
      candidate(`${austin.id}-A01`, "A01", 1),
      candidate(`${austin.id}-A20`, "A20", 999999),
      candidate(`${austin.id}-Dormant high`, "Dormant high", 999998),
      candidate("google-newcomer", "Google newcomer", 888888),
      candidate("google-blocked", "Google blocked", 777777, ["chain"]),
    ]);
    assert.deepEqual(published(austin).map((row) => row.name), austinList.map((row) => row.name));
    const rescored = db.prepare("SELECT rank, internal_score, short_description FROM restaurants WHERE city_id = ? AND name = ?").get(austin.id, "A20");
    assert.equal(rescored.rank, 20);
    assert.equal(rescored.internal_score, 999999);
    assert.equal(rescored.short_description, "Reactivated from the stored list.");
    assert.equal(db.prepare("SELECT id FROM restaurants WHERE name = ?").get("Google newcomer"), undefined);
    const dormantAfterRefresh = db.prepare(
      "SELECT rank, active, short_description FROM restaurants WHERE city_id = ? AND name = ?",
    ).get(austin.id, "Dormant high");
    assert.equal(dormantAfterRefresh.rank, null);
    assert.equal(dormantAfterRefresh.active, 0);
    assert.equal(dormantAfterRefresh.short_description, "Dormant description stays.");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM restaurants").get().n, countBeforeRefresh);

    db.prepare("UPDATE restaurants SET excluded = 1 WHERE city_id = ? AND name = ?").run(austin.id, "A05");
    rerankCity(austin.id);
    assert.deepEqual(published(austin).map((row) => row.name), [
      "A01", "A02", "A03", "A04",
      ...Array.from({ length: 15 }, (_, index) => `A${String(index + 6).padStart(2, "0")}`),
      "Next stored",
    ]);
    const removed = db.prepare("SELECT rank, excluded, short_description FROM restaurants WHERE city_id = ? AND name = ?").get(austin.id, "A05");
    assert.equal(removed.rank, null);
    assert.equal(removed.excluded, 1);
    assert.equal(removed.short_description, "Stored list.");
    const stillDormant = db.prepare("SELECT active, short_description FROM restaurants WHERE city_id = ? AND name = ?").get(austin.id, "Dormant high");
    assert.equal(stillDormant.active, 0);
    assert.equal(stillDormant.short_description, "Dormant description stays.");

    for (const row of before) {
      const stored = db.prepare("SELECT short_description FROM restaurants WHERE id = ?").get(row.id);
      assert.ok(stored, `${row.name} was deleted`);
      assert.equal(stored.short_description, row.short_description);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cities").get().n, cityCount);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_calls").get().n, 0);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function candidate(placeId, name, score, flags = []) {
  return {
    place: { id: placeId, displayName: { text: name } },
    name,
    score,
    flags: [...flags],
    chain: flags.includes("chain"),
    input: { rating: 4.8, reviews: 500 },
    centerIndex: 0,
  };
}
