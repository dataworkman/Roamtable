// Builds public/assets/us-map.svg from us-atlas' pre-projected state shapes
// and checks that every destination lands inside its own state.
//
//   curl -sSfLO https://cdn.jsdelivr.net/npm/us-atlas@3.0.1/states-albers-10m.json
//   node scripts/build-map.mjs states-albers-10m.json
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../lib/db.mjs";
import { MAP_HEIGHT, MAP_WIDTH, projectPoint } from "../public/assets/map-projection.js";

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

const source = process.argv[2];
if (!source) {
  console.log("Usage: node scripts/build-map.mjs <states-albers-10m.json>");
  process.exit(1);
}
const topology = JSON.parse(readFileSync(source, "utf8"));
const { scale, translate } = topology.transform;

// TopoJSON arcs are quantized and delta-encoded.
const arcs = topology.arcs.map((arc) => {
  let x = 0;
  let y = 0;
  return arc.map(([dx, dy]) => {
    x += dx;
    y += dy;
    return [x * scale[0] + translate[0], y * scale[1] + translate[1]];
  });
});

function ring(indexes) {
  const points = [];
  for (const index of indexes) {
    const arc = index < 0 ? [...arcs[~index]].reverse() : arcs[index];
    points.push(...(points.length ? arc.slice(1) : arc));
  }
  return points;
}

function polygons(geometry) {
  const list = geometry.type === "Polygon" ? [geometry.arcs] : geometry.arcs;
  return list.map((polygon) => polygon.map(ring));
}

const round = (value) => Math.round(value * 10) / 10;
function pathData(rings) {
  return rings
    .map((points) => `M${points.map(([x, y]) => `${round(x)},${round(y)}`).join("L")}Z`)
    .join("");
}

function insideRing([x, y], points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const states = topology.objects.states.geometries.map((geometry) => ({
  name: geometry.properties.name,
  polygons: polygons(geometry),
}));

const paths = states
  .map((state) => `<path d="${state.polygons.map(pathData).join("")}"/>`)
  .join("\n");
writeFileSync(
  join(ROOT, "public", "assets", "us-map.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MAP_WIDTH} ${MAP_HEIGHT}">
<g fill="#f3e6dc" stroke="#fffaf5" stroke-width="1" stroke-linejoin="round">
${paths}
</g>
</svg>
`,
);

// A destination outside its state means the projection is off.
let misplaced = 0;
const cities = JSON.parse(readFileSync(join(ROOT, "data", "cities.json"), "utf8"));
for (const city of cities) {
  const point = projectPoint(city.centers[0].lat, city.centers[0].lng);
  const state = states.find((candidate) =>
    candidate.polygons.some((polygon) => insideRing([point.x, point.y], polygon[0])),
  );
  if (state?.name !== STATE_NAMES[city.state]) {
    misplaced++;
    console.log(`${city.name}, ${city.state}: lands in ${state?.name ?? "no state"}`);
  }
}
console.log(`Wrote public/assets/us-map.svg; ${cities.length - misplaced}/${cities.length} destinations inside their state`);
