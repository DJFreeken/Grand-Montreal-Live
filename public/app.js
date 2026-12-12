/* Grand Montréal Live — Métro, REM, STM, RTL & STL Real-Time Regional Map */

(() => {
  "use strict";

  const AGENCIES = ["METRO", "REM", "STM", "RTL", "STL"];
  const AGENCY_LABELS = {
    METRO: "Métro de Montréal (STM)",
    REM: "REM (Réseau express métropolitain)",
    STM: "STM (Montréal)",
    RTL: "RTL (Longueuil)",
    STL: "STL (Laval)",
  };
  const SERVICE_NAMES = { SE: "Semaine", SA: "Samedi", DI: "Dimanche" };

  const state = {
    routes: [],
    routeById: new Map(),
    routesGeo: null,
    busFeatures: [],
    railFeatures: [],
    stops: {},
    railStations: [],
    shapes: {},
    schedules: { SE: {}, SA: {}, DI: {} }, // schedules[svc][agency] = [...]

    enabledAgencies: new Set(AGENCIES),
    service: "SE",
    simSec: 8 * 3600,
    isPlaying: true,
    isLiveClock: true,
    speed: 1,
    showTrails: true,
    theme: "dark",

    selectedRouteId: null,
    selectedVehicleKey: null,
    followVehicle: false,
    hoveredVehicle: null,

    sidebarScope: "ALL", // ALL | METRO | REM | STM | RTL | STL
    searchQuery: "",

    renderedVehicles: [],
    activeCountByRoute: new Map(),
    activeCountByAgency: { METRO: 0, REM: 0, STM: 0, RTL: 0, STL: 0 },

    highlightLines: [],
    highlightStops: [],
  };

  const $ = (id) => document.getElementById(id);
  const elLoading = $("loading-overlay");
  const elLoadingStatus = $("loading-status");
  const elLoadingFill = $("loading-fill");
  const elCanvas = $("transit-canvas");
  const ctx = elCanvas.getContext("2d");

  const elClock = $("clock-display");
  const elServiceCaption = $("service-caption");
  const elTotalCount = $("active-total-count");
  const elSidebar = $("sidebar");
  const elRouteList = $("route-list");
  const elSearch = $("route-search");
  const elClearSearch = $("btn-clear-search");
  const elClearRoute = $("btn-clear-route");
  const elInspector = $("inspector");
  const elTooltip = $("hover-tooltip");
  const elScrubber = $("time-scrubber");
  const elSparkline = $("activity-sparkline");
  const elBtnPlay = $("btn-play-pause");
  const elIconPlay = $("icon-play");
  const elIconPause = $("icon-pause");
  const elBtnNow = $("btn-now");

  // ---------------------------------------------------------------------------
  // Montreal Time Helpers
  // ---------------------------------------------------------------------------
  function getMontrealNow() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Toronto",
      hour12: false,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(now);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    let h = parseInt(map.hour, 10);
    if (h === 24) h = 0;
    let sec = h * 3600 + parseInt(map.minute, 10) * 60 + parseInt(map.second, 10) + now.getMilliseconds() / 1000;
    if (sec < 4 * 3600) sec += 24 * 3600;
    let svc = "SE";
    if (map.weekday === "Sat") svc = "SA";
    else if (map.weekday === "Sun") svc = "DI";
    return { sec, svc };
  }

  function formatSec(sec) {
    const t = Math.floor(sec) % 86400;
    return `${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  }

  function formatHM(sec) {
    const t = Math.floor(sec) % 86400;
    return `${String(Math.floor(t / 3600)).padStart(2, "0")}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}`;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // ---------------------------------------------------------------------------
  // MapLibre GL Initialization (centered on Greater Montreal)
  // ---------------------------------------------------------------------------
  const INITIAL_CENTER = [-73.585, 45.522];
  const INITIAL_ZOOM = 10.9;

  const map = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      sources: {
        basemap: {
          type: "raster",
          tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
          tileSize: 256,
          attribution: "© OpenStreetMap · Données STM, REM, RTL, STL",
        },
      },
      layers: [{ id: "basemap", type: "raster", source: "basemap", minzoom: 0, maxzoom: 19 }],
    },
    center: INITIAL_CENTER,
    zoom: INITIAL_ZOOM,
    minZoom: 9.0,
    maxZoom: 18,
    pitchWithRotate: true,
    antialias: true,
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");

  // ---------------------------------------------------------------------------
  // Canvas Sizing
  // ---------------------------------------------------------------------------
  let dpr = window.devicePixelRatio || 1;
  let canvasW = 0;
  let canvasH = 0;

  function resizeCanvas() {
    dpr = window.devicePixelRatio || 1;
    canvasW = window.innerWidth;
    canvasH = window.innerHeight;
    elCanvas.width = Math.round(canvasW * dpr);
    elCanvas.height = Math.round(canvasH * dpr);
    elCanvas.style.width = `${canvasW}px`;
    elCanvas.style.height = `${canvasH}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();

  // ---------------------------------------------------------------------------
  // Geometry & Interpolation Engine
  // ---------------------------------------------------------------------------
  function computeBearing(lon1, lat1, lon2, lat2) {
    const dx = (lon2 - lon1) * 0.701; // cos(45.5 deg)
    const dy = lat2 - lat1;
    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return 0;
    return Math.atan2(dx, dy);
  }

  function sampleShapeAtDist(shapePts, targetDist) {
    const n = shapePts.length;
    if (n === 0) return null;
    if (n === 1 || targetDist <= shapePts[0][2]) {
      const p0 = shapePts[0], p1 = shapePts[Math.min(1, n - 1)];
      return { lon: p0[0], lat: p0[1], bearing: computeBearing(p0[0], p0[1], p1[0], p1[1]) };
    }
    if (targetDist >= shapePts[n - 1][2]) {
      const p0 = shapePts[n - 2], p1 = shapePts[n - 1];
      return { lon: p1[0], lat: p1[1], bearing: computeBearing(p0[0], p0[1], p1[0], p1[1]) };
    }
    let lo = 0, hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (shapePts[mid][2] <= targetDist) lo = mid;
      else hi = mid;
    }
    const a = shapePts[lo], b = shapePts[lo + 1];
    const span = b[2] - a[2];
    const f = span > 0.001 ? (targetDist - a[2]) / span : 0;
    return {
      lon: a[0] + (b[0] - a[0]) * f,
      lat: a[1] + (b[1] - a[1]) * f,
      bearing: computeBearing(a[0], a[1], b[0], b[1]),
    };
  }

  function interpolateTrip(trip, simSec) {
    const pts = trip.pts;
    const n = pts.length;
    if (n < 2) return null;
    let lo = 0, hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid][0] <= simSec) lo = mid;
      else hi = mid;
    }
    const p0 = pts[lo], p1 = pts[lo + 1];
    const dt = p1[0] - p0[0];
    const f = dt > 0 ? Math.max(0, Math.min(1, (simSec - p0[0]) / dt)) : 0;
    const dist = p0[1] + (p1[1] - p0[1]) * f;
    const shapePts = state.shapes[trip.s];
    if (!shapePts) return null;
    const pos = sampleShapeAtDist(shapePts, dist);
    if (!pos) return null;
    return {
      lon: pos.lon,
      lat: pos.lat,
      bearing: pos.bearing,
      dist,
      progress: Math.max(0, Math.min(1, (simSec - trip.st) / Math.max(1, trip.en - trip.st))),
      nextStopId: p1[2],
      nextStopTime: p1[0],
      shapePts,
    };
  }

  function drawRoundedRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  // ---------------------------------------------------------------------------
  // Network Lines & Rail Stations Rendering
  // ---------------------------------------------------------------------------
  function drawNetworks(isDark, zoom) {
    const hasSel = state.selectedRouteId !== null;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    // 1. Bus network lines (subtle background web)
    ctx.lineWidth = hasSel ? 0.9 : zoom >= 12.5 ? 1.4 : 1.05;
    ctx.globalAlpha = hasSel ? 0.07 : isDark ? 0.19 : 0.24;
    for (let i = 0; i < state.busFeatures.length; i++) {
      const f = state.busFeatures[i];
      if (!state.enabledAgencies.has(f.properties.agency)) continue;
      const coords = f.geometry.coordinates;
      ctx.beginPath();
      for (let j = 0; j < coords.length; j++) {
        const pt = map.project(coords[j]);
        if (j === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.strokeStyle = f.properties.color;
      ctx.stroke();
    }

    // 2. Rail lines (Métro & REM — vivid glowing corridors!)
    for (let i = 0; i < state.railFeatures.length; i++) {
      const f = state.railFeatures[i];
      if (!state.enabledAgencies.has(f.properties.agency)) continue;
      const coords = f.geometry.coordinates;
      ctx.beginPath();
      for (let j = 0; j < coords.length; j++) {
        const pt = map.project(coords[j]);
        if (j === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      const railAlpha = hasSel ? 0.22 : 1.0;
      // Soft outer glow
      ctx.globalAlpha = 0.24 * railAlpha;
      ctx.lineWidth = zoom >= 12.5 ? 9.5 : 7.0;
      ctx.strokeStyle = f.properties.color;
      ctx.stroke();
      // Crisp core track
      ctx.globalAlpha = 0.92 * railAlpha;
      ctx.lineWidth = zoom >= 12.5 ? 3.6 : 2.8;
      ctx.strokeStyle = f.properties.color;
      ctx.stroke();
    }

    // 3. Permanent Métro & REM station dots
    if (!hasSel) {
      const stR = zoom >= 12.5 ? 3.5 : 2.3;
      ctx.globalAlpha = 0.92;
      for (let i = 0; i < state.railStations.length; i++) {
        const st = state.railStations[i];
        if (!state.enabledAgencies.has(st.agency)) continue;
        const pt = map.project([st.lon, st.lat]);
        if (pt.x < -10 || pt.x > canvasW + 10 || pt.y < -10 || pt.y > canvasH + 10) continue;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, stR, 0, Math.PI * 2);
        ctx.fillStyle = isDark ? "#0b101b" : "#ffffff";
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = st.agency === "REM" ? "#8CC63F" : "#e2e8f0";
        ctx.stroke();
      }
    }

    // 4. Highlighted route & its stops
    if (hasSel && state.highlightLines.length > 0) {
      for (const line of state.highlightLines) {
        const coords = line.coords;
        if (coords.length < 2) continue;
        ctx.beginPath();
        for (let j = 0; j < coords.length; j++) {
          const pt = map.project(coords[j]);
          if (j === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        }
        ctx.globalAlpha = 0.30;
        ctx.lineWidth = 10;
        ctx.strokeStyle = line.color;
        ctx.stroke();

        ctx.globalAlpha = 0.96;
        ctx.lineWidth = 3.8;
        ctx.strokeStyle = line.color;
        ctx.stroke();
      }
      const sr = zoom >= 13 ? 4.2 : 2.8;
      ctx.globalAlpha = 0.95;
      for (const st of state.highlightStops) {
        const pt = map.project([st.lon, st.lat]);
        if (pt.x < -10 || pt.x > canvasW + 10 || pt.y < -10 || pt.y > canvasH + 10) continue;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, sr, 0, Math.PI * 2);
        ctx.fillStyle = isDark ? "#0b101b" : "#ffffff";
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = st.color;
        ctx.stroke();
      }
    }

    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------------------
  // Active Vehicles Computation & Rendering (60 FPS)
  // ---------------------------------------------------------------------------
  function renderFrame() {
    ctx.clearRect(0, 0, canvasW, canvasH);

    const zoom = map.getZoom();
    const isDark = state.theme === "dark";
    const mapBearingRad = (map.getBearing() * Math.PI) / 180;
    const showBusBadges = zoom >= 12.65 || state.selectedRouteId !== null;

    // 0. Draw network lines & rail stations
    drawNetworks(isDark, zoom);

    const sim = state.simSec;
    const svcScheds = state.schedules[state.service] || {};
    const routeCounts = new Map();
    const agencyCounts = { METRO: 0, REM: 0, STM: 0, RTL: 0, STL: 0 };
    const busVehicles = [];
    const railVehicles = [];
    const visibleList = [];
    let selectedObj = null;

    for (const agency of AGENCIES) {
      const list = svcScheds[agency];
      if (!list) continue;
      const enabled = state.enabledAgencies.has(agency);

      for (let i = 0; i < list.length; i++) {
        const trip = list[i];
        if (trip.st > sim) break;
        if (trip.en < sim) continue;

        agencyCounts[agency]++;
        if (!enabled) continue;

        const route = state.routeById.get(trip.r);
        if (!route) continue;
        routeCounts.set(route.id, (routeCounts.get(route.id) || 0) + 1);

        const interp = interpolateTrip(trip, sim);
        if (!interp) continue;

        const pt = map.project([interp.lon, interp.lat]);
        const v = {
          key: trip.t,
          agency,
          mode: route.mode,
          routeId: route.id,
          shortName: route.shortName,
          routeName: route.longName,
          color: route.color,
          textColor: route.textColor,
          headsign: trip.h || route.longName,
          lon: interp.lon,
          lat: interp.lat,
          sx: pt.x,
          sy: pt.y,
          bearing: interp.bearing,
          dist: interp.dist,
          shapePts: interp.shapePts,
          progress: interp.progress,
          nextStopId: interp.nextStopId,
          nextStopTime: interp.nextStopTime,
          tripStart: trip.st,
          tripEnd: trip.en,
        };

        if (v.key === state.selectedVehicleKey) selectedObj = v;
        if (pt.x < -50 || pt.x > canvasW + 50 || pt.y < -50 || pt.y > canvasH + 50) continue;

        if (agency === "METRO" || agency === "REM") railVehicles.push(v);
        else busVehicles.push(v);
      }
    }

    state.activeCountByRoute = routeCounts;
    state.activeCountByAgency = agencyCounts;

    // 1. Draw bus trails & bus markers
    if (state.showTrails) {
      ctx.lineCap = "round";
      const trailLen = zoom >= 13 ? 170 : 320;
      for (let i = 0; i < busVehicles.length; i++) {
        const v = busVehicles[i];
        if (state.selectedRouteId && v.routeId !== state.selectedRouteId && v.key !== state.selectedVehicleKey) continue;
        let px = v.sx, py = v.sy;
        for (let s = 1; s <= 3; s++) {
          const tp = sampleShapeAtDist(v.shapePts, Math.max(0, v.dist - (trailLen * s) / 3));
          if (!tp) break;
          const pt = map.project([tp.lon, tp.lat]);
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(pt.x, pt.y);
          ctx.strokeStyle = v.color;
          ctx.globalAlpha = (1 - s / 4) * (isDark ? 0.52 : 0.42);
          ctx.lineWidth = Math.max(1.2, (4 - s) * 0.85);
          ctx.stroke();
          px = pt.x;
          py = pt.y;
        }
      }
      ctx.globalAlpha = 1;
    }

    for (let i = 0; i < busVehicles.length; i++) {
      const v = busVehicles[i];
      const isSel = v.key === state.selectedVehicleKey;
      const isHov = state.hoveredVehicle && state.hoveredVehicle.key === v.key;
      const isDim = state.selectedRouteId && v.routeId !== state.selectedRouteId && !isSel;
      if (!isDim) visibleList.push(v);

      ctx.globalAlpha = isDim ? 0.12 : 1.0;

      if (showBusBadges && !isDim) {
        const label = v.shortName;
        const pw = Math.max(22, label.length * 7.2 + 10);
        const ph = 17;
        const sc = isSel ? 1.25 : isHov ? 1.15 : 1.0;

        ctx.save();
        ctx.translate(v.sx, v.sy);
        ctx.scale(sc, sc);

        // Direction arrow
        ctx.save();
        ctx.rotate(v.bearing - mapBearingRad);
        ctx.beginPath();
        ctx.moveTo(0, -(ph * 0.5 + 5.5));
        ctx.lineTo(-4, -(ph * 0.5 - 1));
        ctx.lineTo(4, -(ph * 0.5 - 1));
        ctx.closePath();
        ctx.fillStyle = isDark ? "#ffffff" : "#0f172a";
        ctx.fill();
        ctx.restore();

        drawRoundedRect(-pw / 2, -ph / 2, pw, ph, 5.5);
        ctx.fillStyle = v.color;
        ctx.fill();
        ctx.lineWidth = isSel ? 2 : 1.1;
        ctx.strokeStyle = isSel ? "#ffffff" : isDark ? "rgba(255,255,255,0.8)" : "rgba(15,23,42,0.45)";
        ctx.stroke();

        ctx.fillStyle = v.textColor || "#FFFFFF";
        ctx.font = "700 10px Inter, -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, 0, 0.5);
        ctx.restore();
      } else {
        const r = isSel ? 6 : isHov ? 5 : 2.9;
        if (!isDim && isDark) {
          ctx.beginPath();
          ctx.arc(v.sx, v.sy, r * 2.0, 0, Math.PI * 2);
          ctx.fillStyle = v.color;
          ctx.globalAlpha = 0.22;
          ctx.fill();
          ctx.globalAlpha = 1.0;
        }
        ctx.beginPath();
        ctx.arc(v.sx, v.sy, r, 0, Math.PI * 2);
        ctx.fillStyle = v.color;
        ctx.fill();
        ctx.lineWidth = 0.9;
        ctx.strokeStyle = isDark ? "rgba(255,255,255,0.85)" : "#0f172a";
        ctx.stroke();
      }
    }

    // 2. Draw Métro & REM trains ON TOP as sleek elongated glowing train capsules!
    for (let i = 0; i < railVehicles.length; i++) {
      const v = railVehicles[i];
      const isSel = v.key === state.selectedVehicleKey;
      const isHov = state.hoveredVehicle && state.hoveredVehicle.key === v.key;
      const isDim = state.selectedRouteId && v.routeId !== state.selectedRouteId && !isSel;
      if (!isDim) visibleList.push(v);

      ctx.globalAlpha = isDim ? 0.15 : 1.0;

      const angle = v.bearing - mapBearingRad;
      const sc = isSel ? 1.35 : isHov ? 1.2 : 1.0;
      const len = zoom >= 12.2 ? 20 : 15;
      const wid = zoom >= 12.2 ? 7.5 : 5.8;

      ctx.save();
      ctx.translate(v.sx, v.sy);
      ctx.rotate(angle);
      ctx.scale(sc, sc);

      // Soft train aura
      if (!isDim) {
        ctx.beginPath();
        ctx.ellipse(0, 0, wid * 1.4, len * 0.9, 0, 0, Math.PI * 2);
        ctx.fillStyle = v.color;
        ctx.globalAlpha = 0.34;
        ctx.fill();
        ctx.globalAlpha = 1.0;
      }

      // Elongated train body (oriented along track)
      drawRoundedRect(-wid / 2, -len / 2, wid, len, wid / 2);
      ctx.fillStyle = v.color;
      ctx.fill();
      ctx.lineWidth = isSel ? 2.2 : 1.5;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();

      // Headlight dot at front of train
      ctx.beginPath();
      ctx.arc(0, -len / 2 + 2.4, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();

      ctx.restore();
    }

    ctx.globalAlpha = 1;
    state.renderedVehicles = visibleList;

    // Update top HUD counters
    let totalEnabled = 0;
    for (const a of AGENCIES) {
      const c = agencyCounts[a] || 0;
      $(`cnt-${a}`).textContent = String(c);
      if (state.enabledAgencies.has(a)) totalEnabled += c;
    }
    elTotalCount.textContent = String(totalEnabled);
    elClock.textContent = formatSec(state.simSec);

    if (state.selectedVehicleKey) {
      if (selectedObj) {
        updateInspector(selectedObj);
        if (state.followVehicle) {
          map.easeTo({ center: [selectedObj.lon, selectedObj.lat], duration: 280, easing: (t) => t });
        }
      } else {
        closeInspector();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Animation Loop
  // ---------------------------------------------------------------------------
  let lastFrameMs = performance.now();
  let lastSidebarSync = 0;

  function tick(nowMs) {
    const dt = Math.min(0.25, (nowMs - lastFrameMs) / 1000);
    lastFrameMs = nowMs;

    if (state.isLiveClock && state.isPlaying && state.speed === 1) {
      state.simSec = getMontrealNow().sec;
    } else if (state.isPlaying) {
      state.simSec += dt * state.speed;
      if (state.simSec > 91800) state.simSec = 16200;
    }
    elScrubber.value = String(Math.max(16200, Math.min(91800, Math.round(state.simSec))));

    renderFrame();

    if (nowMs - lastSidebarSync > 1200) {
      lastSidebarSync = nowMs;
      updateSidebarCounts();
    }
    requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------------------
  // Route Highlighting & Sidebar
  // ---------------------------------------------------------------------------
  function updateHighlightGeometry() {
    const rid = state.selectedRouteId;
    if (!rid) {
      state.highlightLines = [];
      state.highlightStops = [];
      return null;
    }
    const route = state.routeById.get(rid);
    if (!route) return null;

    const lines = [];
    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    for (const shid of route.shapes.slice(0, 4)) {
      const pts = state.shapes[shid];
      if (!pts) continue;
      const coords = [];
      for (const p of pts) {
        coords.push([p[0], p[1]]);
        if (p[0] < minLon) minLon = p[0];
        if (p[0] > maxLon) maxLon = p[0];
        if (p[1] < minLat) minLat = p[1];
        if (p[1] > maxLat) maxLat = p[1];
      }
      lines.push({ color: route.color, coords });
    }
    state.highlightLines = lines;

    const stopSet = new Set();
    const list = (state.schedules[state.service] || {})[route.agency] || [];
    let found = 0;
    for (const tr of list) {
      if (tr.r === rid) {
        for (const pt of tr.pts) stopSet.add(pt[2]);
        if (++found >= 6) break;
      }
    }
    const stopArr = [];
    for (const sid of stopSet) {
      const st = state.stops[sid];
      if (st) stopArr.push({ lon: st[0], lat: st[1], name: st[2], color: route.color });
    }
    state.highlightStops = stopArr;
    return minLon < Infinity ? [[minLon, minLat], [maxLon, maxLat]] : null;
  }

  function selectRoute(rid, fit = true) {
    if (state.selectedRouteId === rid) {
      state.selectedRouteId = null;
      elClearRoute.classList.add("hidden");
    } else {
      state.selectedRouteId = rid;
      elClearRoute.classList.remove("hidden");
      const r = state.routeById.get(rid);
      if (r && !state.enabledAgencies.has(r.agency)) {
        state.enabledAgencies.add(r.agency);
        document.querySelector(`.agency-pill[data-agency="${r.agency}"]`)?.classList.add("active");
      }
    }
    const bounds = updateHighlightGeometry();
    if (fit && bounds && state.selectedRouteId) {
      map.fitBounds(bounds, { padding: { top: 96, bottom: 120, left: 340, right: 80 }, maxZoom: 13.8, duration: 750 });
    }
    renderRouteList();
  }

  function renderRouteList() {
    const q = state.searchQuery.trim().toLowerCase();
    const frag = document.createDocumentFragment();
    let shown = 0;

    for (const r of state.routes) {
      if (state.sidebarScope !== "ALL" && r.agency !== state.sidebarScope) continue;
      if (q) {
        const hay = `${r.shortName} ${r.longName} ${r.agency}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const c = state.activeCountByRoute.get(r.id) || 0;
      const item = document.createElement("div");
      item.className = "route-item" + (state.selectedRouteId === r.id ? " selected" : "");
      item.innerHTML = `
        <span class="route-pill" style="background:${r.color};color:${r.textColor}">${escapeHtml(r.shortName)}</span>
        <div class="route-meta">
          <div class="route-name" title="${escapeHtml(r.longName)}">${escapeHtml(r.longName)}</div>
          <div class="route-agency-tag">${r.agency === "METRO" ? "MÉTRO" : r.agency}</div>
        </div>
        <span class="route-count ${c > 0 ? "live" : ""}" data-rc="${r.id}">${c}</span>
      `;
      item.addEventListener("click", () => selectRoute(r.id, true));
      frag.appendChild(item);
      shown++;
      if (shown >= 220 && !q) break; // keep DOM super snappy
    }

    elRouteList.innerHTML = "";
    elRouteList.appendChild(frag);
  }

  function updateSidebarCounts() {
    const els = elRouteList.querySelectorAll("[data-rc]");
    for (const el of els) {
      const c = state.activeCountByRoute.get(el.dataset.rc) || 0;
      el.textContent = String(c);
      el.classList.toggle("live", c > 0);
    }
  }

  // ---------------------------------------------------------------------------
  // Activity Sparkline
  // ---------------------------------------------------------------------------
  function drawSparkline() {
    const svcScheds = state.schedules[state.service] || {};
    const minT = 16200, maxT = 91800, buckets = 96;
    const counts = new Uint16Array(buckets);
    let maxC = 1;

    for (let b = 0; b < buckets; b++) {
      const t = minT + ((b + 0.5) / buckets) * (maxT - minT);
      let c = 0;
      for (const a of AGENCIES) {
        if (!state.enabledAgencies.has(a)) continue;
        const list = svcScheds[a] || [];
        for (let i = 0; i < list.length; i++) {
          if (list[i].st > t) break;
          if (list[i].en >= t) c++;
        }
      }
      counts[b] = c;
      if (c > maxC) maxC = c;
    }

    const rect = elSparkline.getBoundingClientRect();
    const w = Math.max(200, Math.round(rect.width));
    const h = Math.max(24, Math.round(rect.height));
    elSparkline.width = w * dpr;
    elSparkline.height = h * dpr;
    const sctx = elSparkline.getContext("2d");
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sctx.clearRect(0, 0, w, h);

    const bw = w / buckets;
    for (let b = 0; b < buckets; b++) {
      const bh = (counts[b] / maxC) * (h - 4);
      sctx.fillStyle = "rgba(0, 158, 224, 0.5)";
      sctx.fillRect(b * bw, h - bh, Math.max(1, bw - 1), bh);
    }
  }
  window.addEventListener("resize", () => drawSparkline());

  // ---------------------------------------------------------------------------
  // Hover, Click & Inspector
  // ---------------------------------------------------------------------------
  function findVehicleAt(x, y, maxDist = 20) {
    let best = null, bestD2 = maxDist * maxDist;
    // Prefer rail vehicles on tie by scanning from end (rail vehicles are pushed last)
    for (let i = state.renderedVehicles.length - 1; i >= 0; i--) {
      const v = state.renderedVehicles[i];
      const dx = v.sx - x, dy = v.sy - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = v;
      }
    }
    return best;
  }

  const mapContainer = map.getContainer();
  mapContainer.addEventListener("mousemove", (e) => {
    const rect = mapContainer.getBoundingClientRect();
    const hit = findVehicleAt(e.clientX - rect.left, e.clientY - rect.top, 20);
    state.hoveredVehicle = hit;
    if (hit) {
      map.getCanvas().style.cursor = "pointer";
      const tag = hit.agency === "METRO" ? "MÉTRO" : hit.agency;
      elTooltip.innerHTML = `
        <span class="tooltip-badge" style="background:${hit.color};color:${hit.textColor}">${escapeHtml(hit.shortName)}</span>
        <span><strong>${escapeHtml(hit.routeName)}</strong> (${tag}) · → ${escapeHtml(hit.headsign)}</span>
      `;
      elTooltip.style.left = `${Math.min(window.innerWidth - 320, e.clientX + 14)}px`;
      elTooltip.style.top = `${Math.max(76, e.clientY - 36)}px`;
      elTooltip.classList.remove("hidden");
    } else {
      map.getCanvas().style.cursor = "";
      elTooltip.classList.add("hidden");
    }
  });
  mapContainer.addEventListener("mouseleave", () => {
    state.hoveredVehicle = null;
    elTooltip.classList.add("hidden");
  });

  map.on("click", (e) => {
    const hit = findVehicleAt(e.point.x, e.point.y, 24);
    if (hit) {
      state.selectedVehicleKey = hit.key;
      state.followVehicle = false;
      $("btn-follow").classList.remove("following");
      $("btn-follow").querySelector("span").textContent = "Suivre ce véhicule";
      updateInspector(hit);
      elInspector.classList.remove("hidden");
    }
  });

  function updateInspector(v) {
    const badge = $("insp-badge");
    badge.textContent = v.shortName;
    badge.style.background = v.color;
    badge.style.color = v.textColor;
    $("insp-route-name").textContent = v.routeName;
    $("insp-headsign").textContent = `→ ${v.headsign}`;
    const st = state.stops[v.nextStopId];
    $("insp-next-stop").textContent = st ? st[2] : "En transit";
    const etaSec = Math.max(0, Math.round(v.nextStopTime - state.simSec));
    const etaMin = Math.floor(etaSec / 60);
    $("insp-eta").textContent = etaMin > 0 ? `${formatHM(v.nextStopTime)} (${etaMin} min)` : `${formatHM(v.nextStopTime)} (< 1 min)`;
    $("insp-agency").textContent = AGENCY_LABELS[v.agency] || v.agency;
    $("insp-trip-window").textContent = `${formatHM(v.tripStart)} – ${formatHM(v.tripEnd)}`;
    const pct = Math.round(v.progress * 100);
    $("insp-progress-pct").textContent = `${pct}%`;
    $("insp-progress-fill").style.width = `${pct}%`;
  }

  function closeInspector() {
    state.selectedVehicleKey = null;
    state.followVehicle = false;
    elInspector.classList.add("hidden");
  }

  // ---------------------------------------------------------------------------
  // UI Event Bindings
  // ---------------------------------------------------------------------------
  document.querySelectorAll(".agency-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.agency;
      if (state.enabledAgencies.has(a)) {
        state.enabledAgencies.delete(a);
        btn.classList.remove("active");
      } else {
        state.enabledAgencies.add(a);
        btn.classList.add("active");
      }
      drawSparkline();
    });
  });

  function syncPlayButtons() {
    elIconPause.classList.toggle("hidden", !state.isPlaying);
    elIconPlay.classList.toggle("hidden", state.isPlaying);
  }

  elBtnPlay.addEventListener("click", () => {
    state.isPlaying = !state.isPlaying;
    if (!state.isPlaying) { state.isLiveClock = false; elBtnNow.classList.remove("active"); }
    syncPlayButtons();
  });

  elBtnNow.addEventListener("click", async () => {
    const mtl = getMontrealNow();
    await loadService(mtl.svc);
    state.simSec = mtl.sec;
    state.speed = 1;
    state.isPlaying = true;
    state.isLiveClock = true;
    elBtnNow.classList.add("active");
    document.querySelectorAll(".speed-btn").forEach((b) => b.classList.toggle("active", b.dataset.speed === "1"));
    syncPlayButtons();
  });

  document.querySelectorAll(".speed-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.speed = Number(btn.dataset.speed);
      state.isPlaying = true;
      if (state.speed !== 1) { state.isLiveClock = false; elBtnNow.classList.remove("active"); }
      document.querySelectorAll(".speed-btn").forEach((b) => b.classList.toggle("active", b === btn));
      syncPlayButtons();
    });
  });

  elScrubber.addEventListener("input", () => {
    state.simSec = Number(elScrubber.value);
    state.isLiveClock = false;
    elBtnNow.classList.remove("active");
  });

  document.querySelectorAll(".svc-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.isLiveClock = false;
      elBtnNow.classList.remove("active");
      loadService(btn.dataset.svc);
    });
  });

  $("btn-toggle-sidebar").addEventListener("click", () => elSidebar.classList.toggle("collapsed"));

  elSearch.addEventListener("input", () => {
    state.searchQuery = elSearch.value;
    elClearSearch.classList.toggle("hidden", !state.searchQuery);
    renderRouteList();
  });
  elClearSearch.addEventListener("click", () => {
    elSearch.value = ""; state.searchQuery = ""; elClearSearch.classList.add("hidden"); renderRouteList();
  });

  document.querySelectorAll(".filter-chip[data-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sidebarScope = btn.dataset.scope;
      document.querySelectorAll(".filter-chip[data-scope]").forEach((b) => b.classList.toggle("active", b === btn));
      renderRouteList();
    });
  });

  elClearRoute.addEventListener("click", () => { if (state.selectedRouteId) selectRoute(state.selectedRouteId, false); });

  $("btn-trails").addEventListener("click", (e) => {
    state.showTrails = !state.showTrails;
    e.currentTarget.classList.toggle("active", state.showTrails);
  });

  $("btn-theme").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    document.body.classList.toggle("theme-light", state.theme === "light");
    $("theme-label").textContent = state.theme === "dark" ? "Clair" : "Sombre";
  });

  $("btn-reset-view").addEventListener("click", () => {
    state.followVehicle = false;
    map.flyTo({ center: INITIAL_CENTER, zoom: INITIAL_ZOOM, bearing: 0, pitch: 0, duration: 750 });
  });

  $("btn-close-inspector").addEventListener("click", closeInspector);
  $("btn-follow").addEventListener("click", (e) => {
    state.followVehicle = !state.followVehicle;
    e.currentTarget.classList.toggle("following", state.followVehicle);
    e.currentTarget.querySelector("span").textContent = state.followVehicle ? "Suivi actif ✓" : "Suivre ce véhicule";
  });
  $("btn-isolate-route").addEventListener("click", () => {
    const v = state.renderedVehicles.find((x) => x.key === state.selectedVehicleKey);
    if (v && state.selectedRouteId !== v.routeId) selectRoute(v.routeId, true);
  });

  window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && document.activeElement.tagName !== "INPUT") {
      e.preventDefault();
      elBtnPlay.click();
    }
  });

  // ---------------------------------------------------------------------------
  // Data Loading
  // ---------------------------------------------------------------------------
  async function loadService(svc) {
    state.service = svc;
    elServiceCaption.textContent = SERVICE_NAMES[svc] || svc;
    document.querySelectorAll(".svc-btn").forEach((b) => b.classList.toggle("active", b.dataset.svc === svc));

    const missing = AGENCIES.filter((a) => !state.schedules[svc][a]);
    if (missing.length > 0) {
      await Promise.all(
        missing.map(async (a) => {
          const data = await fetch(`./data/sched_${a}_${svc}.json`).then((r) => r.json());
          state.schedules[svc][a] = data;
        })
      );
    }
    drawSparkline();
    updateHighlightGeometry();
    renderRouteList();
  }

  async function init() {
    try {
      const mtl = getMontrealNow();
      state.service = mtl.svc;
      state.simSec = mtl.sec;

      elLoadingStatus.textContent = "Chargement des lignes, arrêts et stations Métro / REM…";
      elLoadingFill.style.width = "25%";

      const [routes, routesGeo, stops, railStations, shapes] = await Promise.all([
        fetch("./data/routes.json").then((r) => r.json()),
        fetch("./data/routes_geo.json").then((r) => r.json()),
        fetch("./data/stops.json").then((r) => r.json()),
        fetch("./data/rail_stations.json").then((r) => r.json()),
        fetch("./data/shapes.json").then((r) => r.json()),
      ]);

      state.routes = routes;
      for (const r of routes) state.routeById.set(r.id, r);
      state.routesGeo = routesGeo;
      for (const f of routesGeo.features) {
        if (f.properties.agency === "METRO" || f.properties.agency === "REM") state.railFeatures.push(f);
        else state.busFeatures.push(f);
      }
      state.stops = stops;
      state.railStations = railStations;
      state.shapes = shapes;

      elLoadingStatus.textContent = "Chargement des horaires (Métro, REM, STM, RTL, STL)…";
      elLoadingFill.style.width = "70%";

      await loadService(state.service);

      elLoadingFill.style.width = "100%";
      elLoadingStatus.textContent = "Prêt !";

      renderFrame();
      renderRouteList();

      setTimeout(() => {
        elLoading.classList.add("fade-out");
        setTimeout(() => elLoading.remove(), 450);
      }, 220);

      requestAnimationFrame(tick);
    } catch (err) {
      elLoadingStatus.textContent = `Erreur : ${err.message}`;
      console.error(err);
    }
  }

  init();

  // ---------------------------------------------------------------------------
  // PWA Service Worker Registration & Install Prompt
  // ---------------------------------------------------------------------------
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((err) => console.warn("SW error:", err));
    });
  }

  let deferredInstallPrompt = null;
  const elInstallBtn = $("btn-install-pwa");
  const elInstallModal = $("install-modal");

  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  if (isStandalone && elInstallBtn) {
    elInstallBtn.classList.add("hidden");
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (elInstallBtn) elInstallBtn.classList.remove("hidden");
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    if (elInstallBtn) elInstallBtn.classList.add("hidden");
    if (elInstallModal) elInstallModal.classList.add("hidden");
  });

  if (elInstallBtn) {
    elInstallBtn.addEventListener("click", async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
      } else if (elInstallModal) {
        elInstallModal.classList.remove("hidden");
      }
    });
  }

  const elCloseInstall = $("btn-close-install");
  if (elCloseInstall) {
    elCloseInstall.addEventListener("click", () => elInstallModal.classList.add("hidden"));
  }
  if (elInstallModal) {
    elInstallModal.addEventListener("click", (e) => {
      if (e.target === elInstallModal) elInstallModal.classList.add("hidden");
    });
  }
})();
