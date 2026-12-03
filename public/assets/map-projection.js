// Places points on the home page map. public/assets/us-map.svg comes from
// us-atlas' states-albers-10m (scripts/build-map.mjs), which is drawn in d3's
// geoAlbersUsa projection on a 975×610 canvas; this reproduces that
// projection (the contiguous states plus the Hawaii inset) so markers line
// up with it. Shared by the server (destinations) and the browser (the
// visitor's location).
export const MAP_WIDTH = 975;
export const MAP_HEIGHT = 610;

const RAD = Math.PI / 180;
const SCALE = 1300;
const TRANSLATE = [487.5, 305];

// An Albers conic equal-area projection with d3's rotate/center/parallels
// settings, scaled and translated onto the canvas.
function albers({ rotate, center, parallels, scale, translate }) {
  const sy0 = Math.sin(parallels[0] * RAD);
  const n = (sy0 + Math.sin(parallels[1] * RAD)) / 2;
  const c = 1 + sy0 * (2 * n - sy0);
  const r0 = Math.sqrt(c) / n;
  // In radians, before scaling (y points up).
  const conic = (lambda, phi) => {
    const r = Math.sqrt(Math.max(0, c - 2 * n * Math.sin(phi))) / n;
    return [r * Math.sin(lambda * n), r0 - r * Math.cos(lambda * n)];
  };
  const [cx, cy] = conic(center[0] * RAD, center[1] * RAD);
  return (lat, lng) => {
    let lambda = (lng + rotate) * RAD;
    if (lambda > Math.PI) lambda -= 2 * Math.PI;
    if (lambda < -Math.PI) lambda += 2 * Math.PI;
    const [x, y] = conic(lambda, lat * RAD);
    return { x: translate[0] + scale * (x - cx), y: translate[1] - scale * (y - cy) };
  };
}

const mainland = albers({
  rotate: 96, center: [-0.6, 38.7], parallels: [29.5, 45.5], scale: SCALE, translate: TRANSLATE,
});
const hawaii = albers({
  rotate: 157, center: [-3, 19.9], parallels: [8, 18], scale: SCALE,
  translate: [TRANSLATE[0] - 0.205 * SCALE, TRANSLATE[1] + 0.212 * SCALE],
});

function inHawaii(lat, lng) {
  return lat >= 18.5 && lat <= 22.6 && lng >= -160.6 && lng <= -154.5;
}

// Rough boxes around the contiguous states and Hawaii; elsewhere the map has
// no place for the point (Alaska is not covered).
export function onMap(lat, lng) {
  return inHawaii(lat, lng) || (lat >= 24 && lat <= 49.5 && lng >= -125 && lng <= -66.5);
}

// Returns map coordinates for a point in the contiguous states or Hawaii.
export function projectPoint(lat, lng) {
  return inHawaii(lat, lng) ? hawaii(lat, lng) : mainland(lat, lng);
}
