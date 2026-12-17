// cities.json is both the hand-set catalog and the place auto-generated
// neighborhood centers are written back to. Formatting stays stable so
// rewriting the file does not reshuffle it.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

function formatNumber(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1e6) / 1e6);
}

function formatCenter(center, indent) {
  return `${indent}{ "lat": ${formatNumber(center.lat)}, "lng": ${formatNumber(center.lng)}, "radius": ${formatNumber(center.radius)} }`;
}

function formatCenterList(centers, indent) {
  if (centers.length === 1) return `[${formatCenter(centers[0], "").trim()}]`;
  const inner = centers.map((center) => formatCenter(center, `${indent}  `)).join(",\n");
  return `[\n${inner}\n${indent}]`;
}

function formatCity(city) {
  const lines = [
    `    "name": ${JSON.stringify(city.name)}`,
    `    "state": ${JSON.stringify(city.state)}`,
    `    "population": ${city.population}`,
  ];
  if (city.population_note) lines.push(`    "population_note": ${JSON.stringify(city.population_note)}`);
  if (city.island) lines.push(`    "island": true`);
  if (city.no_expand) lines.push(`    "no_expand": true`);
  if (city.centers_locked) lines.push(`    "centers_locked": true`);
  lines.push(`    "centers": ${formatCenterList(city.centers, "    ")}`);
  if (city.neighborhood_centers?.centers?.length) {
    const block = city.neighborhood_centers;
    const inner = [
      `      "source": ${JSON.stringify(block.source)}`,
      `      "generated_at": ${JSON.stringify(block.generated_at)}`,
      `      "centers": ${formatCenterList(block.centers, "      ")}`,
    ].join(",\n");
    lines.push(`    "neighborhood_centers": {\n${inner}\n    }`);
  }
  return `  {\n${lines.join(",\n")}\n  }`;
}

export function formatCities(cities) {
  return `[\n${cities.map(formatCity).join(",\n")}\n]\n`;
}

export function loadCities(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function saveCities(path, cities) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, formatCities(cities));
  renameSync(tmp, path);
}
