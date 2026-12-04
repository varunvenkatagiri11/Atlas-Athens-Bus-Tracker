const SUPABASE_URL = "https://nlignyisdlultywzgfbp.supabase.co";
const SUPABASE_KEY = "sb_publishable_MSZ_4ZU5ht59mTHoS1c3yA_37EiRcLu";
const ATHENS_BUS_ID = "ec979090-0c74-4675-a251-30846450fc86";

const SCHEDULES = [
  { key: "atlas-weekday", label: "Weekday" },
  { key: "atlas-weekend", label: "Weekend" },
  { key: "atlas-nights", label: "Nights" },
];

// Display names for the stops, keyed by the name stored in the database
// ("Stop 1", "Stop3", ...). "*" applies to every schedule.
const STOP_NAMES = {
  "*": { 1: "Atlas Athens" },
  "atlas-nights": { 2: "The Arch" },
  "atlas-weekday": {
    2: "Main Library",
    3: "Instructional Plaza",
    4: "Tate Center",
    5: "Myers Quad",
    6: "Stegeman Coliseum",
    7: "Joe Frank",
  },
};

// The map never pans outside this box or zooms out past the zoom that fits it.
// It covers every route (campus, downtown, Lexington Rd, Barnett Shoals) with
// some margin; once the routes load, the box is tightened around them.
const REGION = L.latLngBounds([33.895, -83.42], [33.985, -83.27]);
const REGION_PAD = 0.15;

// Bus travel between stops is slower than the car times the road router gives.
const BUS_TIME_FACTOR = 1.3;
const FALLBACK_MPH = 15;

// While guessing between pings, the bus stops at the next stop ahead and waits
// there for a real ping instead of driving past it. A stop closer than this
// ahead of the last ping is the one it's pulling away from, so it's skipped.
const HOLD_SKIP_METERS = 6;

const STALE_MS = 20 * 60 * 1000;
const CHECK_MS = 5000;
const ON_ROAD_METERS = 80;
const MAX_PROJECT_SECONDS = 70;
const TRACK_METERS = 40;
const DAY_START = 6 * 60;
const DAY_END = 19 * 60 + 30;

const state = {
  fixes: [],
  stops: [],
  paths: new Map(),
  scheduleKey: scheduleByTime(),
  follow: false,
  online: false,
  fitted: false,
  tracking: null,
  trackingDismissed: false,
};

const els = {
  lamp: document.getElementById("lamp"),
  status: document.getElementById("status"),
  detail: document.getElementById("detail"),
  liveLabel: document.getElementById("live-label"),
  clock: document.getElementById("clock"),
  routeCaption: document.getElementById("route-caption"),
  stops: document.getElementById("stops"),
  toast: document.getElementById("toast"),
  fit: document.getElementById("fit"),
  follow: document.getElementById("follow"),
  sheet: document.getElementById("sheet"),
  timeline: document.getElementById("timeline"),
  trackingOff: document.getElementById("tracking-off"),
  trackingOffClose: document.getElementById("tracking-off-close"),
};

let casing = null;
let routeLine = null;
let bus = null;
let busPoint = null;
let stopMarkers = [];
let toastTimer = 0;
let polling = false;
let failures = 0;
let liveSocket = null;
let liveRef = 0;
let routeMetric = null;
let iconKey = "";
let followedAt = null;
let roadToken = 0;
let streetAhead = null;
let shown = null;
let nearestShown = null;
let timelineBusAt = "";
let stopAlongs = { metric: null, list: [] };
const legMinutes = new Map();
const roadCache = new Map();

els.fit.addEventListener("click", () => {
  state.follow = false;
  syncFollowButton();
  fitRoute();
});
els.follow.addEventListener("click", () => {
  state.follow = !state.follow;
  syncFollowButton();
  const fix = currentFix();
  if (state.follow && fix) focusBus(pointOf(fix));
});
els.trackingOffClose.addEventListener("click", () => {
  state.trackingDismissed = true;
  els.trackingOff.hidden = true;
});

const map = L.map("map", {
  zoomControl: false,
  attributionControl: true,
  maxBoundsViscosity: 1,
  zoomSnap: 0.25,
}).setView([33.951, -83.36], 14);
let region = REGION;
lockRegion();
window.addEventListener("resize", lockRegion);

L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  {
    maxZoom: 19,
    attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
  }
).addTo(map);
L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
  { maxZoom: 19, opacity: 0.72, attribution: "" }
).addTo(map);
L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
  { maxZoom: 19, attribution: "" }
).addTo(map);
L.control.zoom({ position: "bottomright" }).addTo(map);

casing = L.polyline([], {
  color: "#ffffff",
  weight: 9,
  opacity: 0.92,
  lineCap: "round",
  lineJoin: "round",
}).addTo(map);
routeLine = L.polyline([], {
  color: "#0a84ff",
  weight: 5,
  opacity: 1,
  lineCap: "round",
  lineJoin: "round",
}).addTo(map);

map.on("dragstart", () => {
  if (!state.follow) return;
  state.follow = false;
  syncFollowButton();
});

boot();

async function boot() {
  try {
    const [stops, paths] = await Promise.all([
      sb(
        `bus_stops?select=name,address,latitude,longitude,sequence,schedule_key,is_waypoint&bus_id=eq.${ATHENS_BUS_ID}&order=sequence.asc`
      ),
      sb(`route_paths?select=schedule_key,encoded_polyline&bus_id=eq.${ATHENS_BUS_ID}`),
    ]);
    state.stops = stops;
    state.paths = new Map(paths.map((path) => [path.schedule_key, path.encoded_polyline]));
    region = allRoutesBounds() || REGION;
    lockRegion();
    drawRoute();
    renderStops();
  } catch (error) {
    setOnline(false);
    toast("Couldn’t load the route.");
    console.error(error);
  }

  await tick();
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    tick();
  }, CHECK_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") tick();
  });
  connectLive();
  requestAnimationFrame(() => map.invalidateSize());
  requestAnimationFrame(paintEstimate);
}

async function tick() {
  if (polling) return;
  polling = true;
  try {
    const rows = await sb(
      `bus_locations?select=latitude,longitude,speed_mph,heading,battery_pct,recorded_at&bus_id=eq.${ATHENS_BUS_ID}&order=recorded_at.desc&limit=6`
    );
    failures = 0;
    setOnline(true);
    const fixes = rows.filter(validFix);
    if (fixes.length) rememberFixes(fixes);
    else pickSchedule();
  } catch (error) {
    failures += 1;
    if (failures >= 5) setOnline(false);
    console.error(error);
  } finally {
    polling = false;
  }
}

function rememberFixes(fixes) {
  const byTime = new Map(state.fixes.map((fix) => [fix.recorded_at, fix]));
  fixes.forEach((fix) => {
    if (validFix(fix)) byTime.set(fix.recorded_at, fix);
  });
  state.fixes = [...byTime.values()]
    .sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at))
    .slice(0, 8);
  const switched = pickSchedule();
  renderFix();
  if (!state.fitted && currentFix()) {
    state.fitted = true;
    if (!switched) fitRoute();
  }
}

function connectLive() {
  const socket = new WebSocket(
    `wss://nlignyisdlultywzgfbp.supabase.co/realtime/v1/websocket?apikey=${encodeURIComponent(SUPABASE_KEY)}&vsn=1.0.0`
  );
  liveSocket = socket;
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(++liveRef) }));
    }
  }, 25000);

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({
      topic: "realtime:public:bus_locations",
      event: "phx_join",
      payload: {
        config: {
          broadcast: { self: false },
          presence: { key: "" },
          postgres_changes: [{
            event: "*",
            schema: "public",
            table: "bus_locations",
            filter: `bus_id=eq.${ATHENS_BUS_ID}`,
          }],
        },
      },
      ref: String(++liveRef),
    }));
  });

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const record = message.payload?.data?.record || message.payload?.record;
    if (!record || record.bus_id !== ATHENS_BUS_ID) return;
    failures = 0;
    setOnline(true);
    rememberFixes([record]);
  });

  socket.addEventListener("close", () => {
    clearInterval(heartbeat);
    if (liveSocket === socket) {
      liveSocket = null;
      setTimeout(connectLive, 1000);
    }
  });
}

function paintEstimate() {
  const estimate = estimateNow();
  if (estimate) {
    const fix = currentFix();
    const kind = statusOf(fix);
    const shownFix = presentEstimate(estimate);
    placeMarker(shownFix, kind);
    const nearest = nearestStop({ latitude: shownFix.lat, longitude: shownFix.lng });
    if (state.online) showStatus(fix, kind, nearest);
    if (nearest) markNearest(nearest.stop);
    placeTimelineBus(kind === "moving" ? shownFix : null, nearest);
    if (state.follow) {
      const moved = !followedAt || distanceMiles(followedAt[0], followedAt[1], estimate.lat, estimate.lng) > 0.02;
      if (moved) {
        followedAt = [shownFix.lat, shownFix.lng];
        focusBus(followedAt);
      }
    }
  }
  requestAnimationFrame(paintEstimate);
}

function estimateNow() {
  const fix = currentFix();
  if (!fix) return null;
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  const ageSeconds = (Date.now() - new Date(fix.recorded_at).getTime()) / 1000;
  const reportedMph = Math.max(0, Number(fix.speed_mph) || 0);
  const traveled = courseFromPings(fix);
  const moving = reportedMph >= 3;
  const snap = snapToRoute(lat, lng);
  if (!moving || ageSeconds <= 0 || ageSeconds > STALE_MS / 1000) {
    if (snap && snap.distance <= ON_ROAD_METERS) {
      const point = pointAtAlong(snap.along);
      return { lat: point.lat, lng: point.lng, heading: snap.tangent, traveled: 0, mode: "route" };
    }
    return { lat, lng, heading: traveled?.bearing ?? null, traveled: 0, mode: "ping" };
  }
  const ride = leadMeters(reportedMph, traveled?.impliedMph, ageSeconds);
  const course = traveled?.bearing ?? reliableHeading(fix);
  const alignment = course == null || !snap ? null : angleDiff(course, snap.tangent);
  const direction = alignment == null ? 0 : alignment <= 90 ? 1 : -1;
  const progressed = progressOnRoute(snap, direction, ride.meters);
  if (progressed) {
    return { lat: progressed.lat, lng: progressed.lng, heading: progressed.bearing, traveled: ride.meters, mode: "route", mph: ride.mph, direction };
  }
  const street = course == null ? null : streetAheadFrom(fix, course);
  if (street) {
    const point = pointAtAlong(ride.meters, street);
    return { lat: point.lat, lng: point.lng, heading: point.bearing, traveled: ride.meters, mode: "route", mph: ride.mph, direction };
  }
  if (course != null) {
    const point = offsetByMeters(lat, lng, ride.meters, course);
    return { lat: point.lat, lng: point.lng, heading: course, traveled: ride.meters, mode: "heading", mph: ride.mph, direction };
  }
  return { lat, lng, heading: course, traveled: 0, mode: "ping", mph: 0 };
}

function progressOnRoute(snap, direction, meters) {
  if (!snap || !routeMetric || snap.distance > ON_ROAD_METERS || direction === 0) return null;
  const target = snap.along + direction * meters;
  const clamped = Math.max(0, Math.min(routeMetric.total, target));
  const stop = nextStopAlong(snap.along, direction);
  if (stop != null && (clamped - stop) * direction >= 0) {
    return { ...pointAtAlong(stop), held: true };
  }
  if (meters < 8 || Math.abs(clamped - snap.along) < 12) return null;
  return pointAtAlong(clamped);
}

// The first passenger stop ahead of `along` in the direction of travel, as a
// distance along the route. Stops drawn far off the line are ignored.
function nextStopAlong(along, direction) {
  let best = null;
  for (const stop of stopsAlongRoute(true)) {
    const ahead = (stop - along) * direction;
    if (ahead <= HOLD_SKIP_METERS) continue;
    if (best == null || ahead < (best - along) * direction) best = stop;
  }
  return best;
}

function leadMeters(reportedMph, impliedMph, ageSeconds) {
  const cruise = cruiseMph(reportedMph, impliedMph);
  const seconds = Math.min(Math.max(0, ageSeconds), MAX_PROJECT_SECONDS);
  return { mph: cruise, meters: cruise * 0.44704 * seconds };
}

function cruiseMph(reportedMph, impliedMph) {
  if (!Number.isFinite(impliedMph)) return reportedMph * 0.85;
  return Math.min(reportedMph, Math.max(impliedMph, reportedMph * 0.45));
}

function rideStatus(fix, kind, nearest) {
  if (kind === "stale") return `Last seen ${ago(fix.recorded_at)}`;
  const stopped = kind !== "moving";
  if (nearest && nearest.miles <= 0.08) return `${stopped ? "Stopped at" : "At"} ${stopTitle(nearest.stop)}`;
  if (nearest && nearest.miles < 0.7) {
    return `${stopped ? "Stopped " : ""}${formatDistance(nearest.miles)} from ${stopTitle(nearest.stop)}`;
  }
  return stopped ? "Stopped" : "On the route";
}

function presentEstimate(target) {
  const now = performance.now();
  if (!shown) {
    shown = { lat: target.lat, lng: target.lng, heading: target.heading, at: now, along: alongOf(target) };
    return target;
  }
  const dt = Math.min(0.05, (now - shown.at) / 1000);
  shown.at = now;
  let along = alongOf(target);
  if (along != null && shown.along == null) shown.along = along;
  const rate = Math.max(24, ((target.mph || 0) < 3 ? 36 : target.mph * 0.44704 * 1.6));
  if (along != null && shown.along != null) {
    const delta = along - shown.along;
    const gap = Math.abs(delta);
    const step = gap < 40 ? gap : Math.min(gap, rate * dt);
    shown.along += Math.sign(delta) * step;
    const point = pointAtAlong(shown.along);
    shown.lat = point.lat;
    shown.lng = point.lng;
    shown.heading = point.bearing ?? target.heading;
    return { ...target, lat: shown.lat, lng: shown.lng, heading: shown.heading };
  }
  const gap = metersBetween([shown.lat, shown.lng], [target.lat, target.lng]);
  if (gap < 40 || gap > 500) {
    shown = { lat: target.lat, lng: target.lng, heading: target.heading, at: now, along };
    return { ...target, lat: shown.lat, lng: shown.lng, heading: shown.heading };
  }
  const step = Math.min(gap, rate * dt);
  const t = gap < 0.5 ? 1 : step / gap;
  shown.lat += (target.lat - shown.lat) * t;
  shown.lng += (target.lng - shown.lng) * t;
  shown.heading = target.heading;
  shown.along = along;
  return { ...target, lat: shown.lat, lng: shown.lng, heading: shown.heading };
}

function alongOf(target) {
  const snap = snapToRoute(target.lat, target.lng);
  if (!snap || snap.distance > 25) return null;
  return snap.along;
}

function courseFromPings(fix) {
  const previous = state.fixes[1];
  if (!previous) return null;
  const seconds = (new Date(fix.recorded_at) - new Date(previous.recorded_at)) / 1000;
  if (seconds < 5 || seconds > 180) return null;
  const from = [Number(previous.latitude), Number(previous.longitude)];
  const to = [Number(fix.latitude), Number(fix.longitude)];
  const meters = metersBetween(from, to);
  if (meters < 12) return null;
  return {
    bearing: bearingDegrees(from, to),
    impliedMph: meters / 1609.344 / (seconds / 3600),
  };
}

function reliableHeading(fix) {
  const heading = Number(fix.heading);
  const speed = Number(fix.speed_mph) || 0;
  if (!Number.isFinite(heading) || speed < 3) return null;
  if (heading === 0 && speed < 8) return null;
  return heading;
}

function renderFix() {
  const fix = currentFix();
  if (!fix) {
    els.status.textContent = "No recent location";
    els.detail.hidden = true;
    return;
  }

  const kind = statusOf(fix);
  const label = kind === "moving" ? "Moving" : kind === "stale" ? "Signal is old" : "Stopped";
  const nearest = nearestStop(fix);
  showStatus(fix, kind, nearest);
  els.lamp.className = `lamp ${kind === "idle" ? "live" : kind}`;
  els.liveLabel.textContent = kind === "stale" ? "Offline" : "Live";
  els.clock.textContent = formatClock(fix.recorded_at);
  els.clock.dateTime = fix.recorded_at;
  markNearest(nearest?.stop);
  document.title = `Atlas Athens · ${label}`;
}

// One headline (where the bus is) and one quiet line (the stop's address and
// the direction of travel), each said once.
function showStatus(fix, kind, nearest) {
  els.status.textContent = rideStatus(fix, kind, nearest);
  const parts = [];
  if (kind !== "stale" && nearest && nearest.miles < 0.7) {
    const place = placeLine(nearest.stop);
    if (place && place !== stopTitle(nearest.stop)) parts.push(place);
  }
  if (kind === "moving" && Number.isFinite(Number(fix.heading))) {
    parts.push(`Heading ${formatHeading(fix)}`);
  }
  const text = parts.join(" · ");
  if (els.detail.textContent !== text) els.detail.textContent = text;
  els.detail.hidden = !text;
}

function renderStops() {
  const stops = activeStops();
  els.routeCaption.textContent = routeCaption(stops);
  els.stops.innerHTML = stops
    .map(
      (stop) => `<li data-id="${esc(stopKey(stop))}">
        <button type="button" title="${esc(placeLine(stop))}">
          <span class="stop-dot" aria-hidden="true"></span>
          <span class="stop-name">${esc(stopTitle(stop))}</span>
        </button>
      </li>`
    )
    .join("");

  els.stops.querySelectorAll("li").forEach((item, index) => {
    item.querySelector("button").addEventListener("click", () => focusStop(stops[index]));
  });

  nearestShown = null;
  timelineBusAt = "";
  const fix = currentFix();
  if (fix) markNearest(nearestStop(fix)?.stop);
  showLegTimes();
}

// Writes "4 min" on the line between each pair of stops, once known.
function showLegTimes() {
  const key = state.scheduleKey;
  const minutes = legMinutes.get(key);
  if (!minutes) {
    loadLegTimes(key);
    return;
  }
  [...els.stops.children].forEach((item, index) => {
    item.querySelector(".leg-time")?.remove();
    if (!Number.isFinite(minutes[index])) return;
    item.insertAdjacentHTML(
      "beforeend",
      `<span class="leg-time" aria-label="About ${minutes[index]} minutes to the next stop">${minutes[index]} min</span>`
    );
  });
}

// Minutes between consecutive passenger stops for one schedule. Asks the road
// router for one trip through every stop and waypoint in order, then adds up
// the legs between passenger stops. Falls back to straight-line distance at a
// slow bus speed if the router doesn't answer.
async function loadLegTimes(key) {
  if (legMinutes.has(key)) return;
  legMinutes.set(key, null);
  const points = state.stops
    .filter((stop) => stop.schedule_key === key)
    .filter((stop) => Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)))
    .sort((a, b) => a.sequence - b.sequence);
  const passengers = points.filter((stop) => !stop.is_waypoint);
  if (passengers.length < 2) {
    legMinutes.delete(key);
    return;
  }
  let seconds = null;
  try {
    const coords = points.map((stop) => `${Number(stop.longitude).toFixed(5)},${Number(stop.latitude).toFixed(5)}`).join(";");
    const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=false`);
    const legs = response.ok ? (await response.json()).routes?.[0]?.legs : null;
    if (legs && legs.length === points.length - 1) {
      seconds = [];
      let running = 0;
      points.forEach((stop, index) => {
        if (index > 0) running += legs[index - 1].duration;
        if (index > 0 && !stop.is_waypoint) {
          seconds.push(running);
          running = 0;
        }
      });
    }
  } catch {
    /* fall back below */
  }
  const minutes = passengers.slice(1).map((stop, index) => {
    const prior = passengers[index];
    const travel = seconds
      ? seconds[index] * BUS_TIME_FACTOR
      : (distanceMiles(Number(prior.latitude), Number(prior.longitude), Number(stop.latitude), Number(stop.longitude)) * 1.3 / FALLBACK_MPH) * 3600;
    return Math.max(1, Math.round(travel / 60));
  });
  legMinutes.set(key, minutes);
  if (state.scheduleKey === key) showLegTimes();
}

function drawRoute() {
  const encoded = state.paths.get(state.scheduleKey);
  const line = encoded ? decodePolyline(encoded) : [];
  setRouteLine(line);
  const token = ++roadToken;
  const key = state.scheduleKey;
  followRoads(key, line).then((road) => {
    if (token !== roadToken || key !== state.scheduleKey || !road) return;
    setRouteLine(road);
  });

  stopMarkers.forEach((marker) => marker.remove());
  const nearest = currentFix() ? nearestStop(currentFix()) : null;
  stopMarkers = activeStops()
    .map((stop, index) => ({ stop, label: String(index + 1) }))
    .filter(({ stop }) => Number.isFinite(Number(stop.latitude)) && Number.isFinite(Number(stop.longitude)))
    .map(({ stop, label }) => {
      const active = nearest && stopKey(nearest.stop) === stopKey(stop);
      return L.marker([Number(stop.latitude), Number(stop.longitude)], {
        icon: stopIcon(label, active),
        title: stopTitle(stop),
        keyboard: true,
        zIndexOffset: active ? 400 : 300,
      })
        .on("click", () => focusStop(stop))
        .addTo(map);
    });
}

function placeMarker(estimate, kind) {
  const heading = Number.isFinite(estimate.heading) ? Math.round(estimate.heading / 10) * 10 : null;
  const key = `${kind}:${heading ?? "x"}`;
  const latlng = [estimate.lat, estimate.lng];
  if (!bus) {
    bus = L.marker(latlng, {
      icon: busIcon(kind, heading),
      zIndexOffset: 800,
      keyboard: true,
      title: "Atlas Athens bus",
    }).addTo(map);
  } else {
    bus.setLatLng(latlng);
    if (iconKey !== key) bus.setIcon(busIcon(kind, heading));
  }
  iconKey = key;
  busPoint = latlng;
}

function setRouteLine(line) {
  casing.setLatLngs(line);
  routeLine.setLatLngs(line);
  routeMetric = buildRouteMetric(line);
  shown = null;
}

// Live tracking decides the route when the bus is fresh and sits on one of the
// drawn routes; otherwise the Eastern-time schedule does.
function pickSchedule() {
  const tracked = scheduleByBus();
  setTracking(Boolean(tracked));
  const key = tracked || scheduleByTime();
  if (key === state.scheduleKey || !state.paths.has(key)) return false;
  state.scheduleKey = key;
  drawRoute();
  renderStops();
  fitRoute();
  return true;
}

// Shows "Route tracking is off" while we fall back to the timetable. A dismissed
// popup stays closed until tracking comes back and drops again.
function setTracking(on) {
  if (state.tracking === on) return;
  state.tracking = on;
  if (on) state.trackingDismissed = false;
  els.trackingOff.hidden = on || state.trackingDismissed;
}

function scheduleByBus() {
  const fix = currentFix();
  if (!fix || statusOf(fix) === "stale" || !state.paths.size) return null;
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  const near = new Map();
  SCHEDULES.forEach((schedule) => {
    const encoded = state.paths.get(schedule.key);
    if (!encoded) return;
    const snap = snapToMetric(buildRouteMetric(decodePolyline(encoded)), lat, lng);
    if (snap && snap.distance <= TRACK_METERS) near.set(schedule.key, snap.distance);
  });
  if (!near.size) return null;
  // Routes share streets: stay put, then prefer the timetable, before jumping.
  if (near.has(state.scheduleKey)) return state.scheduleKey;
  const timed = scheduleByTime();
  if (near.has(timed)) return timed;
  return [...near.entries()].sort((a, b) => a[1] - b[1])[0][0];
}

function followRoads(key, line) {
  if (!line || line.length < 2) return Promise.resolve(line);
  if (!roadCache.has(key)) roadCache.set(key, stitchRoads(line));
  return roadCache.get(key);
}

async function stitchRoads(line) {
  const out = [];
  let index = 0;
  while (index < line.length - 1) {
    let next = index + 1;
    let span = 0;
    const chunk = [line[index]];
    while (next < line.length && chunk.length < 6) {
      span += metersBetween(line[next - 1], line[next]);
      chunk.push(line[next]);
      next += 1;
      if (span > 700) break;
    }
    const road = span > 40 ? await drivingPath(chunk, span) : null;
    const piece = road || chunk;
    if (out.length) piece.shift();
    out.push(...piece);
    index = next - 1;
  }
  return out.length > 1 ? out : line;
}

async function drivingPath(points, straight) {
  const coords = points.map((point) => `${Number(point[1]).toFixed(5)},${Number(point[0]).toFixed(5)}`).join(";");
  try {
    const response = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`
    );
    if (!response.ok) return null;
    const data = await response.json();
    const route = data.routes?.[0];
    if (!route || route.distance > straight * 1.4 || route.distance < straight * 0.75) return null;
    const line = route.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    return line.length > 1 ? line : null;
  } catch {
    return null;
  }
}

function streetAheadFrom(fix, course) {
  const key = `${fix.recorded_at}:${Math.round(course / 5) * 5}`;
  if (streetAhead?.key === key) {
    if (streetAhead.metric) return streetAhead.metric;
    if (streetAhead.pending === key || streetAhead.failed) return null;
  }
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  const dest = offsetByMeters(lat, lng, 650, course);
  streetAhead = { key, pending: key, metric: null };
  fetch(
    `https://router.project-osrm.org/route/v1/driving/${lng.toFixed(5)},${lat.toFixed(5)};${dest.lng.toFixed(5)},${dest.lat.toFixed(5)}?overview=full&geometries=geojson`
  )
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (streetAhead?.pending !== key) return;
      const route = data?.routes?.[0];
      const origin = route?.geometry?.coordinates?.[0];
      const originGap = origin ? metersBetween([lat, lng], [origin[1], origin[0]]) : Infinity;
      if (!route || route.distance > 2800 || originGap > 70) {
        streetAhead = { key, pending: null, metric: null, failed: true };
        return;
      }
      streetAhead = {
        key,
        pending: null,
        metric: buildRouteMetric(route.geometry.coordinates.map(([lng, lat]) => [lat, lng])),
      };
    })
    .catch(() => {
      if (streetAhead?.pending === key) streetAhead = { key, pending: null, metric: null, failed: true };
    });
  return null;
}

function buildRouteMetric(line) {
  if (!line || line.length < 2) return null;
  const points = line.map((point) => [point[0], point[1]]);
  const cum = [0];
  for (let index = 1; index < points.length; index += 1) {
    cum.push(cum[index - 1] + metersBetween(points[index - 1], points[index]));
  }
  return { points, cum, total: cum[cum.length - 1] };
}

function snapToRoute(lat, lng) {
  return snapToMetric(routeMetric, lat, lng);
}

function snapToMetric(metric, lat, lng) {
  if (!metric || metric.total <= 0) return null;
  let best = null;
  for (let index = 1; index < metric.points.length; index += 1) {
    const start = metric.points[index - 1];
    const end = metric.points[index];
    const projected = projectSegment(lat, lng, start, end);
    const distance = metersBetween([lat, lng], [projected.lat, projected.lng]);
    if (best && distance >= best.distance) continue;
    const span = metric.cum[index] - metric.cum[index - 1];
    best = {
      distance,
      along: metric.cum[index - 1] + projected.t * span,
      tangent: bearingDegrees(start, end),
    };
  }
  return best;
}

function pointAtAlong(distance, metric = routeMetric) {
  const route = metric;
  const clamped = Math.max(0, Math.min(route.total, distance));
  let index = 1;
  while (index < route.cum.length - 1 && route.cum[index] < clamped) index += 1;
  const span = route.cum[index] - route.cum[index - 1] || 1;
  const t = (clamped - route.cum[index - 1]) / span;
  const start = route.points[index - 1];
  const end = route.points[index];
  return {
    lat: start[0] + (end[0] - start[0]) * t,
    lng: start[1] + (end[1] - start[1]) * t,
    bearing: bearingDegrees(start, end),
  };
}

function projectSegment(lat, lng, start, end) {
  const lat0 = ((start[0] + end[0]) / 2) * (Math.PI / 180);
  const xOf = (value) => value * (Math.PI / 180) * 6378137 * Math.cos(lat0);
  const yOf = (value) => value * (Math.PI / 180) * 6378137;
  const ax = xOf(start[1]);
  const ay = yOf(start[0]);
  const bx = xOf(end[1]);
  const by = yOf(end[0]);
  const px = xOf(lng);
  const py = yOf(lat);
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  const x = ax + dx * t;
  const y = ay + dy * t;
  return {
    t,
    lat: (y / 6378137) * (180 / Math.PI),
    lng: (x / (6378137 * Math.cos(lat0))) * (180 / Math.PI),
  };
}

function metersBetween(from, to) {
  return distanceMiles(from[0], from[1], to[0], to[1]) * 1609.344;
}

function bearingDegrees(from, to) {
  const lat1 = (from[0] * Math.PI) / 180;
  const lat2 = (to[0] * Math.PI) / 180;
  const dLng = ((to[1] - from[1]) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
}

function angleDiff(a, b) {
  const difference = Math.abs(a - b) % 360;
  return difference > 180 ? 360 - difference : difference;
}

function offsetByMeters(lat, lng, meters, course) {
  const radians = (course * Math.PI) / 180;
  const north = meters * Math.cos(radians);
  const east = meters * Math.sin(radians);
  return {
    lat: lat + north / 111320,
    lng: lng + east / (111320 * Math.cos((lat * Math.PI) / 180)),
  };
}

function routeBounds() {
  const bounds = L.latLngBounds([]);
  routeLine.getLatLngs().forEach((point) => bounds.extend(point));
  stopMarkers.forEach((marker) => bounds.extend(marker.getLatLng()));
  return bounds;
}

function fitRoute(animate = false) {
  lockRegion();
  const bounds = routeBounds();
  if (!bounds.isValid()) return;
  const view = bounds.pad(0.08);
  const chrome = mapChrome();
  map.fitBounds(view, {
    paddingTopLeft: chrome.topLeft,
    paddingBottomRight: chrome.bottomRight,
    maxZoom: 15,
    animate,
  });
}

// Stops zooming out once the whole region fits in the part of the map that the
// panel, stop timeline and buttons don't cover, so every route can always be
// seen in full on a phone or a computer. Panning is held to the region, with
// enough slack that it can sit in that uncovered area. Re-run whenever the
// region, the window size or the panel changes.
function lockRegion() {
  map.invalidateSize({ animate: false });
  const chrome = mapChrome();
  const covered = L.point(
    chrome.topLeft[0] + chrome.bottomRight[0],
    chrome.topLeft[1] + chrome.bottomRight[1]
  );
  const zoom = Math.floor(map.getBoundsZoom(region, false, covered) * 4) / 4;
  map.setMinZoom(zoom);
  const northWest = map.project(region.getNorthWest(), zoom).subtract(L.point(chrome.topLeft));
  const southEast = map.project(region.getSouthEast(), zoom).add(L.point(chrome.bottomRight));
  map.setMaxBounds(L.latLngBounds(map.unproject(northWest, zoom), map.unproject(southEast, zoom)));
}

// Every schedule's route plus its stops, padded, so switching routes never
// needs a wider view.
function allRoutesBounds() {
  const bounds = L.latLngBounds([]);
  state.paths.forEach((encoded) => decodePolyline(encoded).forEach((point) => bounds.extend(point)));
  state.stops.forEach((stop) => {
    const lat = Number(stop.latitude);
    const lng = Number(stop.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) bounds.extend([lat, lng]);
  });
  return bounds.isValid() ? bounds.pad(REGION_PAD) : null;
}

function mapChrome() {
  const narrow = window.innerWidth <= 760;
  const top = Math.round(els.sheet.getBoundingClientRect().bottom || 140) + 16;
  const bottom = (els.timeline.offsetHeight || 96) + 24 + (narrow ? 56 : 0);
  return {
    topLeft: [narrow ? 16 : 24, top],
    bottomRight: [narrow ? 16 : 24, bottom],
    shift: L.point(0, (bottom - top) / 2),
  };
}

function placeInView(latLng, zoom = map.getZoom()) {
  const target = L.latLng(latLng);
  const center = map.unproject(map.project(target, zoom).add(mapChrome().shift), zoom);
  map.setView(center, zoom, { animate: true });
}

function focusBus(latLng) {
  placeInView(latLng);
}

function focusStop(stop) {
  if (!Number.isFinite(Number(stop.latitude))) return;
  state.follow = false;
  syncFollowButton();
  placeInView([Number(stop.latitude), Number(stop.longitude)], Math.max(map.getZoom(), 16));
  const row = els.stops.querySelector(`[data-id="${cssEscape(stopKey(stop))}"]`);
  row?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
}

function busIcon(kind, heading) {
  const rotation = Number.isFinite(heading) ? `transform:rotate(${heading}deg)` : "";
  return L.divIcon({
    className: "bus-icon",
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    html: `<div class="puck ${kind}"><div class="puck-disc" style="${rotation}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#007aff" d="M6 3.5h12a2 2 0 0 1 2 2V16a2 2 0 0 1-2 2h-.2a1.8 1.8 0 0 1-3.6 0H9.8a1.8 1.8 0 0 1-3.6 0H6a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Zm1.2 3.2v3.2h9.6V6.7H7.2Zm0 5v2.2h3.2v-2.2H7.2Zm6.4 0v2.2H17v-2.2h-3.4Z"/></svg></div></div>`,
  });
}

function stopIcon(label, active) {
  return L.divIcon({
    className: "stop-icon",
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    html: `<div class="stop-pin${active ? " on" : ""}">${esc(label)}</div>`,
  });
}

function currentFix() {
  return state.fixes[0] || null;
}

function pointOf(fix) {
  return { lat: Number(fix.latitude), lng: Number(fix.longitude) };
}

// Passenger stops only. Waypoints stay in state.stops but are never shown or used for "nearest".
function activeStops() {
  return state.stops
    .filter((stop) => stop.schedule_key === state.scheduleKey && !stop.is_waypoint)
    .slice()
    .sort((a, b) => a.sequence - b.sequence);
}

function nearestStop(fix) {
  let best = null;
  for (const stop of activeStops()) {
    const lat = Number(stop.latitude);
    const lng = Number(stop.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const miles = distanceMiles(Number(fix.latitude), Number(fix.longitude), lat, lng);
    if (!best || miles < best.miles) best = { stop, miles };
  }
  return best;
}

// Puts a bus between two dots on the timeline while the bus is driving from one
// stop toward the next. Hidden when it's stopped, at a stop, or off the route.
function placeTimelineBus(estimate, nearest) {
  let at = "";
  if (estimate && estimate.direction && !(nearest && nearest.miles <= 0.08)) {
    const snap = snapToRoute(estimate.lat, estimate.lng);
    const stops = stopsAlongRoute();
    if (snap && snap.distance <= ON_ROAD_METERS) {
      for (let index = 0; index < stops.length - 1; index += 1) {
        const low = Math.min(stops[index], stops[index + 1]);
        const high = Math.max(stops[index], stops[index + 1]);
        if (snap.along > low && snap.along < high) {
          const forward = (stops[index + 1] > stops[index]) === (estimate.direction > 0);
          at = `${index}:${forward ? "fwd" : "back"}`;
          break;
        }
      }
    }
  }
  if (at === timelineBusAt) return;
  timelineBusAt = at;
  els.stops.querySelector(".timeline-bus")?.remove();
  els.stops.querySelector("li.has-bus")?.classList.remove("has-bus");
  if (!at) return;
  const [index, way] = at.split(":");
  const item = els.stops.children[Number(index)];
  if (!item) return;
  item.classList.add("has-bus");
  item.insertAdjacentHTML(
    "beforeend",
    `<span class="timeline-bus${way === "back" ? " back" : ""}" aria-label="Bus heading to ${esc(
      stopTitle(activeStops()[Number(index) + (way === "back" ? 0 : 1)])
    )}"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M6 3.5h12a2 2 0 0 1 2 2V16a2 2 0 0 1-2 2h-.2a1.8 1.8 0 0 1-3.6 0H9.8a1.8 1.8 0 0 1-3.6 0H6a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Zm1.2 3.2v3.2h9.6V6.7H7.2Zm0 5v2.2h3.2v-2.2H7.2Zm6.4 0v2.2H17v-2.2h-3.4Z"/></svg></span>`
  );
}

// Distance along the drawn route of each passenger stop, in timeline order.
// onRouteOnly drops stops whose pin sits too far from the line to trust.
function stopsAlongRoute(onRouteOnly = false) {
  if (stopAlongs.metric !== routeMetric || stopAlongs.key !== state.scheduleKey) {
    const snaps = activeStops().map((stop) => snapToRoute(Number(stop.latitude), Number(stop.longitude)));
    stopAlongs = {
      metric: routeMetric,
      key: state.scheduleKey,
      list: snaps.map((snap) => snap?.along ?? NaN),
      onRoute: snaps.filter((snap) => snap && snap.distance <= ON_ROAD_METERS).map((snap) => snap.along),
    };
  }
  return onRouteOnly ? stopAlongs.onRoute : stopAlongs.list;
}

function markNearest(stop) {
  const id = stop ? stopKey(stop) : "";
  if (id === nearestShown) return;
  nearestShown = id;
  els.stops.querySelectorAll("li").forEach((item) => {
    const on = item.dataset.id === id;
    item.classList.toggle("current", on);
    if (on) {
      const list = els.stops;
      list.scrollTo({ left: item.offsetLeft - (list.clientWidth - item.offsetWidth) / 2, behavior: "smooth" });
    }
  });
}

function routeCaption(stops) {
  const label = SCHEDULES.find((schedule) => schedule.key === state.scheduleKey)?.label || "Route";
  if (!stops.length) return label;
  if (stops.length === 1) return `${label} · ${placeLine(stops[0]) || stopTitle(stops[0])}`;
  return `${label} · ${shortPlace(stops[0])} to ${shortPlace(stops[stops.length - 1])}`;
}

function shortPlace(stop) {
  const title = stopTitle(stop);
  if (!/^stop\s*\d+$/i.test(title.trim())) return title.trim();
  return (stop.address || stop.name || "Stop").split(",")[0];
}

function placeLine(stop) {
  if (!stop.address) return "";
  const [street, city] = stop.address.split(",").map((part) => part.trim());
  if (/^stop\s*\d+$/i.test(stopTitle(stop).trim())) return stop.address;
  return city ? `${street}` : stop.address;
}

function statusOf(fix) {
  const age = Date.now() - new Date(fix.recorded_at).getTime();
  if (age > STALE_MS) return "stale";
  if ((Number(fix.speed_mph) || 0) >= 3) return "moving";
  return "idle";
}

function setOnline(online) {
  if (state.online === online) return;
  state.online = online;
  if (!online) {
    setTracking(false);
    els.lamp.className = "lamp down";
    els.liveLabel.textContent = "Offline";
    els.status.textContent = "Live feed didn’t respond. Retrying…";
    els.detail.hidden = true;
    toast("Live feed didn’t respond. Retrying…");
  }
}

function syncFollowButton() {
  els.follow.classList.toggle("on", state.follow);
  els.follow.setAttribute("aria-pressed", String(state.follow));
}

function toast(message) {
  els.toast.hidden = false;
  els.toast.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2200);
}

async function sb(query) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${query}`, {
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

function validFix(fix) {
  const lat = Number(fix.latitude);
  const lng = Number(fix.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function decodePolyline(encoded) {
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const deltaLat = result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const deltaLng = result & 1 ? ~(result >> 1) : result >> 1;
    lat += deltaLat;
    lng += deltaLng;
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

function distanceMiles(lat1, lng1, lat2, lng2) {
  const toRad = (value) => (value * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(a));
}

function formatDistance(miles) {
  if (miles < 0.1) return `${Math.max(1, Math.round(miles * 5280))} ft`;
  return `${miles.toFixed(miles < 10 ? 1 : 0)} mi`;
}

function formatHeading(fix) {
  const heading = Number(fix.heading);
  if (!Number.isFinite(heading)) return "ahead";
  const names = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
  return names[Math.round(heading / 45) % 8];
}

function formatClock(iso) {
  return new Date(iso).toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  });
}

function ago(iso) {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 15) return "just now";
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days}d ago`;
}

// Weekday Mon–Fri and Weekend Sat–Sun run 6:00am–7:30pm Eastern. Nights run from
// 7:30pm Thu/Fri/Sat until 6:00am the next morning. Outside service hours this
// returns the next schedule to run.
function scheduleByTime(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(value("weekday"));
  const minutes = Number(value("hour")) * 60 + Number(value("minute"));
  const nightDay = (d) => d === 4 || d === 5 || d === 6;
  const dayKey = (d) => (d === 0 || d === 6 ? "atlas-weekend" : "atlas-weekday");
  if (minutes < DAY_START) return nightDay((day + 6) % 7) ? "atlas-nights" : dayKey(day);
  if (minutes < DAY_END) return dayKey(day);
  return nightDay(day) ? "atlas-nights" : dayKey((day + 1) % 7);
}

function stopTitle(stop) {
  const number = /^stop\s*(\d+)$/i.exec((stop.name || "").trim())?.[1];
  const renamed = number && (STOP_NAMES[stop.schedule_key]?.[number] || STOP_NAMES["*"][number]);
  return renamed || stop.name || "Stop";
}

function stopKey(stop) {
  return `${stop.schedule_key}:${stop.sequence}:${stop.name}`;
}

function cssEscape(value) {
  return window.CSS?.escape ? CSS.escape(value) : value.replace(/"/g, '\\"');
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
  );
}
