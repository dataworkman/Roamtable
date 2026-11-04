// Places points on the home page map. public/assets/us-map.svg comes from
// us-atlas' states-albers-10m (scripts/build-map.mjs), which is drawn in d3's
// geoAlbersUsa projection on a 975×610 canvas; this reproduces that
// projection for the contiguous states so markers line up with it. Shared by
// the server (destinations) and the browser (the visitor's location).
export const MAP_WIDTH = 975;
export const MAP_HEIGHT = 610;

const RAD = Math.PI / 180;
const PARALLELS = [29.5, 45.5];
const ROTATE_LNG = 96;
const CENTER = [-0.6, 38.7];
const SCALE = 1300;
const TRANSLATE = [487.5, 305];

const sy0 = Math.sin(PARALLELS[0] * RAD);
const n = (sy0 + Math.sin(PARALLELS[1] * RAD)) / 2;
const c = 1 + sy0 * (2 * n - sy0);
const r0 = Math.sqrt(c) / n;

// Albers conic equal-area, in radians, before scaling (y points up).
function conic(lambda, phi) {
  const r = Math.sqrt(Math.max(0, c - 2 * n * Math.sin(phi))) / n;
  return [r * Math.sin(lambda * n), r0 - r * Math.cos(lambda * n)];
}

const [cx, cy] = conic(CENTER[0] * RAD, CENTER[1] * RAD);

// Returns map coordinates for a point in the contiguous United States.
export function projectPoint(lat, lng) {
  let lambda = (lng + ROTATE_LNG) * RAD;
  if (lambda > Math.PI) lambda -= 2 * Math.PI;
  const [x, y] = conic(lambda, lat * RAD);
  return {
    x: TRANSLATE[0] + SCALE * (x - cx),
    y: TRANSLATE[1] - SCALE * (y - cy),
  };
}

// Rough box around the contiguous states; outside it the map has no place
// for the point (Alaska and Hawaii are drawn as insets).
export function onMainlandMap(lat, lng) {
  return lat >= 24 && lat <= 49.5 && lng >= -125 && lng <= -66.5;
}
