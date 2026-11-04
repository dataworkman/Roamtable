// Re-applies data/chains.json to restaurants already stored and re-ranks the
// destinations that changed, without searching Google Places. Run it after
// editing the chain list:
//
//   node scripts/apply-chains.mjs
import { db, rerankCity } from "../lib/db.mjs";
import { isChain } from "../lib/ranking.mjs";

const update = db.prepare("UPDATE restaurants SET is_chain = ?, flags_json = ? WHERE id = ?");
const changedCities = new Set();

db.exec("BEGIN");
try {
  for (const row of db.prepare("SELECT id, city_id, name, is_chain, flags_json FROM restaurants").all()) {
    const chain = isChain(row.name);
    const flags = JSON.parse(row.flags_json).filter((flag) => flag !== "chain");
    if (chain) flags.push("chain");
    if (chain === Boolean(row.is_chain) && flags.length === JSON.parse(row.flags_json).length) continue;
    update.run(chain ? 1 : 0, JSON.stringify(flags), row.id);
    changedCities.add(row.city_id);
    console.log(`${chain ? "chain   " : "unchain "} ${row.name}`);
  }
  for (const cityId of changedCities) rerankCity(cityId);
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}
console.log(`Re-ranked ${changedCities.size} destination(s)`);
