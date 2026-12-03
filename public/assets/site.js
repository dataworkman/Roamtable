import { onMap, projectPoint } from "./map-projection.js?v=8";

const city = document.querySelector("[data-city]")?.dataset.city ?? null;
// Relative path back to the site root, set by the server for the current page.
const trackUrl = `${document.body.dataset.base ?? "/"}api/track`;

function track(type, detail = {}) {
  const body = JSON.stringify({ type, city, ...detail });
  // sendBeacon survives the navigation that follows an outbound click.
  if (!navigator.sendBeacon?.(trackUrl, new Blob([body], { type: "application/json" }))) {
    fetch(trackUrl, { method: "POST", body, keepalive: true }).catch(() => {});
  }
}

document.addEventListener("click", (event) => {
  const card = event.target.closest(".restaurant");
  if (!card) return;
  const link = event.target.closest("[data-track]");
  track(link ? link.dataset.track : "card_click", { restaurantId: Number(card.dataset.id) });
});

const mapSvg = document.querySelector("#mapSvg");
if (mapSvg) {
  const SVG = "http://www.w3.org/2000/svg";
  const base = document.body.dataset.base ?? "/";
  const cities = JSON.parse(document.querySelector("#mapData").textContent);
  const pins = document.querySelector("#mapPins");
  const panel = document.querySelector("#mapPanel");
  const reset = document.querySelector("#mapReset");
  const locate = document.querySelector("#mapLocate");
  const tip = document.querySelector("#mapTip");
  // Screen pixels; dots closer than this merge into one numbered dot.
  const PIN_RADIUS = 7;
  const MERGE_DISTANCE = 18;
  // Zooming in never goes past this many map units across, so state borders
  // (drawn at full-map scale) stay thin.
  const MIN_VIEW_WIDTH = 240;
  const FULL_VIEW = { x: 0, y: 0, w: 975, h: 610 };
  let view = FULL_VIEW;
  let selected = null;
  // The visitor's position on the map. It stays in the browser.
  let me = null;

  function setView(next) {
    view = next;
    mapSvg.setAttribute("viewBox", `${next.x} ${next.y} ${next.w} ${next.h}`);
    reset.hidden = next === FULL_VIEW;
    draw();
  }

  // Frames a group of destinations so their dots separate.
  function zoomTo(group) {
    const xs = group.map((city) => city.x);
    const ys = group.map((city) => city.y);
    const width = Math.max(
      MIN_VIEW_WIDTH,
      (Math.max(...xs) - Math.min(...xs)) * 1.6,
      ((Math.max(...ys) - Math.min(...ys)) * 1.6 * FULL_VIEW.w) / FULL_VIEW.h,
    );
    if (width >= view.w) return;
    const height = (width * FULL_VIEW.h) / FULL_VIEW.w;
    const centerX = (Math.max(...xs) + Math.min(...xs)) / 2;
    const centerY = (Math.max(...ys) + Math.min(...ys)) / 2;
    setView({ x: centerX - width / 2, y: centerY - height / 2, w: width, h: height });
  }

  reset.addEventListener("click", () => setView(FULL_VIEW));

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.append(...children);
    return node;
  };

  const cityUrl = (city) => `${base}best-restaurants/${city.slug}`;
  const cityLink = (city, label) => el("a", { class: "button", href: cityUrl(city) }, label);

  function showGroup(group) {
    selected = group;
    const buttons = group.map((city) => cityLink(city, `${city.name}, ${city.state}`));
    panel.replaceChildren(
      el("div", { class: "panel-head" }, el("h2", {}, `${group.length} destinations here`)),
      el("div", { class: "group-list" }, ...buttons),
    );
    zoomTo(group);
    draw();
  }

  function milesBetween(a, b) {
    const rad = Math.PI / 180;
    const h =
      Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
    return 7918 * Math.asin(Math.sqrt(h));
  }

  function showNearest(position) {
    const nearest = cities
      .map((city) => ({ city, miles: milesBetween(position, city) }))
      .sort((a, b) => a.miles - b.miles)
      .slice(0, 3);
    selected = null;
    const buttons = nearest.map(({ city, miles }) =>
      cityLink(city, `${city.name}, ${city.state} · ${Math.round(miles).toLocaleString("en-US")} mi`),
    );
    panel.replaceChildren(
      el("div", { class: "panel-head" }, el("h2", {}, "Closest to you")),
      el("div", { class: "group-list" }, ...buttons),
    );
    setView(FULL_VIEW);
    zoomTo([me, nearest[0].city]);
  }

  function showMessage(...lines) {
    panel.replaceChildren(...lines.map((line) => el("p", { class: "map-hint" }, line)));
    panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  // Apple devices keep a separate system switch for websites' location.
  const appleDevice = /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent);
  const LOCATE_HELP = appleDevice
    ? "On an iPad or iPhone: Settings → Privacy & Security → Location Services must be on, and Safari Websites set to “While Using the App”. Then reload this page and tap the button again."
    : "Allow location for this site from the icon next to the address bar, then try again.";

  // Records only the outcome (never the position) so failures on real
  // devices can be diagnosed.
  const reportLocate = (outcome) => track("locate_result", { value: outcome });

  function locateFailed(label, ...lines) {
    locate.disabled = false;
    locate.textContent = label;
    showMessage(...lines);
  }

  locate.addEventListener("click", () => {
    reportLocate("tap");
    if (!navigator.geolocation || !window.isSecureContext) {
      reportLocate("unsupported");
      return locateFailed("Location unavailable", "This browser can’t share its location on this page.");
    }
    locate.disabled = true;
    locate.textContent = "Locating…";
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        locate.disabled = false;
        locate.textContent = "Update my location";
        const position = { lat: coords.latitude, lng: coords.longitude };
        if (!onMap(position.lat, position.lng)) {
          reportLocate("outside");
          me = null;
          draw();
          return showMessage("You seem to be outside the mainland US and Hawaii, so we can’t place you on this map.");
        }
        reportLocate("ok");
        me = projectPoint(position.lat, position.lng);
        showNearest(position);
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          reportLocate("denied");
          locateFailed("Location blocked", "Location access is turned off for this site.", LOCATE_HELP);
        } else if (error.code === error.TIMEOUT) {
          reportLocate("timeout");
          locateFailed("Try again", "Finding your location took too long.", LOCATE_HELP);
        } else {
          reportLocate("unavailable");
          locateFailed("Try again", "Your device couldn’t determine its location.", LOCATE_HELP);
        }
      },
      { timeout: 15000, maximumAge: 600000 },
    );
  });

  function tipText(group) {
    if (group.length === 1) {
      const [city] = group;
      return `${city.name}, ${city.state}${city.listed ? "" : " · coming soon"}`;
    }
    const names = group.map((city) => city.name);
    return names.length <= 4 ? names.join(", ") : `${names.slice(0, 3).join(", ")} +${names.length - 3} more`;
  }

  // Shown above a dot on mouse hover and keyboard focus; touch taps open the
  // panel instead.
  function showTip(group, pin) {
    tip.textContent = tipText(group);
    tip.hidden = false;
    const map = tip.parentElement.getBoundingClientRect();
    const dot = pin.getBoundingClientRect();
    const half = tip.offsetWidth / 2;
    const center = dot.left + dot.width / 2 - map.left;
    tip.style.left = `${Math.min(Math.max(center, half + 6), map.width - half - 6)}px`;
    tip.style.top = `${dot.top - map.top - 6}px`;
  }

  function hideTip() {
    tip.hidden = true;
  }

  function draw() {
    hideTip();
    const unit = view.w / mapSvg.getBoundingClientRect().width;
    if (!Number.isFinite(unit)) return;
    const groups = [];
    for (const city of cities) {
      const near = groups.find(
        (group) => Math.hypot(group.x - city.x, group.y - city.y) < MERGE_DISTANCE * unit,
      );
      if (near) {
        near.cities.push(city);
        near.x += (city.x - near.x) / near.cities.length;
        near.y += (city.y - near.y) / near.cities.length;
      } else {
        groups.push({ x: city.x, y: city.y, cities: [city] });
      }
    }

    pins.replaceChildren();
    for (const group of groups) {
      const single = group.cities.length === 1;
      const [first] = group.cities;
      const pin = document.createElementNS(SVG, "g");
      pin.setAttribute("class", [
        "pin",
        single && !first.listed ? "soon" : "",
        selected && group.cities.some((city) => selected.includes(city)) ? "active" : "",
      ].join(" "));
      pin.setAttribute("tabindex", "0");
      pin.setAttribute("role", "button");
      pin.setAttribute(
        "aria-label",
        single ? `${first.name}, ${first.state}` : group.cities.map((city) => city.name).join(", "),
      );
      const dot = document.createElementNS(SVG, "circle");
      dot.setAttribute("cx", group.x);
      dot.setAttribute("cy", group.y);
      dot.setAttribute("r", (single ? PIN_RADIUS : PIN_RADIUS + 3) * unit);
      dot.setAttribute("stroke-width", 2 * unit);
      pin.append(dot);
      if (!single) {
        const count = document.createElementNS(SVG, "text");
        count.setAttribute("x", group.x);
        count.setAttribute("y", group.y);
        count.setAttribute("font-size", 11 * unit);
        count.textContent = group.cities.length;
        pin.append(count);
      }
      // A single destination opens its full list; merged dots zoom in first.
      const open = () => (single ? location.assign(cityUrl(first)) : showGroup(group.cities));
      pin.addEventListener("click", open);
      pin.addEventListener("pointerenter", (event) => {
        if (event.pointerType === "mouse") showTip(group.cities, pin);
      });
      pin.addEventListener("pointerleave", hideTip);
      pin.addEventListener("focus", () => showTip(group.cities, pin));
      pin.addEventListener("blur", hideTip);
      pin.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
      pins.append(pin);
    }

    if (me) {
      const marker = document.createElementNS(SVG, "g");
      marker.setAttribute("class", "me");
      marker.setAttribute("aria-label", "Your location");
      for (const [radius, className] of [[14, "me-halo"], [6, "me-dot"]]) {
        const circle = document.createElementNS(SVG, "circle");
        circle.setAttribute("class", className);
        circle.setAttribute("cx", me.x);
        circle.setAttribute("cy", me.y);
        circle.setAttribute("r", radius * unit);
        circle.setAttribute("stroke-width", 2 * unit);
        marker.append(circle);
      }
      pins.prepend(marker);
    }
  }

  draw();
  new ResizeObserver(draw).observe(mapSvg);
}

const search = document.querySelector("#destinationSearch");
if (search) {
  const destinations = [...document.querySelectorAll(".destination")];
  const regions = [...document.querySelectorAll(".region")];
  const unsupported = document.querySelector("#unsupported");
  const reported = new Set();
  let reportTimer;

  search.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    for (const destination of destinations) {
      const match = destination.dataset.name.includes(query);
      destination.hidden = !match;
      if (match) matches++;
    }
    unsupported.hidden = matches > 0;
    for (const region of regions) {
      region.hidden = !region.querySelector(".destination:not([hidden])");
    }

    // Unsupported searches tell us which destinations to add next; wait until
    // typing settles so partial words are not recorded.
    clearTimeout(reportTimer);
    if (matches === 0 && query.length >= 3 && !reported.has(query)) {
      reportTimer = setTimeout(() => {
        reported.add(query);
        track("unsupported_search", { value: query });
      }, 1500);
    }
  });
}
