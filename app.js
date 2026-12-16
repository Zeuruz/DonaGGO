/* RutaGo v5 · PWA Offline-First para Reparto en iOS
 * - Conserva intacta la base de datos IndexedDB ("RutaGoDB") con todos tus pines guardados
 * - Historial por Vuelta / Ruta: guarda cada vuelta con lugar, monto y método de pago
 * - Control dinámico de "Cuentas por matar" en el restaurante (puedes acumular varias vueltas y liquidarlas cuando toque)
 * - Buscador instantáneo + trazado real por calles + seguimiento estilo Waze
 */

const db = new Dexie("RutaGoDB");
db.version(3).stores({
  permanentPins: "++id, name, icon, lng, lat, permNote, createdAt",
  activeStops: "++id, pinId, orderIndex, amount, tempNote, payMethod, paidWith, idealChange, actualChange, netCash, delivered",
  routeCache: "key, geometry, updatedAt",
  routeHistory: "++id, createdAt, settled, settledAt, totalCash, totalTerminal, totalTransfer, grandTotal, items"
});

async function ensurePersistentStorage() {
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) {}
  }
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

const CHIHUAHUA_CENTER = [-106.0691, 28.6330];
let map = null;
let markersMap = new Map();
let cachedPinsList = [];
let cachedStopsMap = new Map();
let userLocation = null;
let userHeading = 0;
let userMarker = null;
let gpsWatchId = null;
let isFollowingGPS = true;

let isAddingPinMode = false;
let editingPinId = null;
let pendingCoords = null;
let selectedModalPinId = null;
let selectedIcon = "🏠";

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => t.classList.add("hidden"), 2800);
}

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

function formatShortDate(ts) {
  const d = new Date(ts);
  const hoy = new Date();
  const isToday = d.toDateString() === hoy.toDateString();
  const hora = d.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
  if (isToday) return `Hoy · ${hora}`;
  const fecha = d.toLocaleDateString("es-MX", { day: "numeric", month: "short" });
  return `${fecha} · ${hora}`;
}

// 1. Inicializar Mapa
function initMap() {
  if (typeof maplibregl === "undefined") {
    showToast("Error cargando librería de mapa. Revisa conexión.");
    return;
  }

  map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/dark",
    center: CHIHUAHUA_CENTER,
    zoom: 13.5,
    attributionControl: false
  });

  map.on("load", async () => {
    map.addSource("route-line", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] }
    });

    map.addLayer({
      id: "route-line-casing",
      type: "line",
      source: "route-line",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": "#0b0f17",
        "line-width": 8,
        "line-opacity": 0.75
      }
    });

    map.addLayer({
      id: "route-line-layer",
      type: "line",
      source: "route-line",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": "#a8c7fa",
        "line-width": 5,
        "line-opacity": 0.95
      }
    });

    await refreshAllUI();
    startBatterySmartGPS();
  });

  map.on("dragstart", () => {
    if (isFollowingGPS) setFollowMode(false);
  });

  map.on("zoom", updatePinLabelsVisibility);

  map.on("click", (e) => {
    closeSearchDropdown();
    if (!isAddingPinMode) return;
    pendingCoords = [e.lngLat.lng, e.lngLat.lat];
    toggleAddPinMode(false);
    openCreatePinModal();
  });
}

function setFollowMode(active) {
  isFollowingGPS = active;
  const btn = $("btnFollowMe");
  const txt = $("followBtnText");
  btn.classList.toggle("active-follow", active);
  txt.textContent = active ? "Siguiendo GPS" : "Centrar GPS";

  if (active && userLocation && map) {
    map.easeTo({
      center: userLocation,
      zoom: Math.max(map.getZoom(), 15.2),
      bearing: userHeading || 0,
      pitch: 35,
      duration: 600
    });
  } else if (!active && map) {
    map.easeTo({ pitch: 0, bearing: 0, duration: 400 });
  }
}

function updatePinLabelsVisibility() {
  if (!map) return;
  const z = map.getZoom();
  document.querySelectorAll(".pin-label-tag").forEach(lbl => {
    const isInRoute = lbl.dataset.inroute === "1";
    if (isInRoute || z >= 13.0) {
      lbl.style.opacity = "1";
      lbl.style.transform = "scale(1)";
    } else {
      lbl.style.opacity = "0";
      lbl.style.transform = "scale(0.85)";
    }
  });
}

// 2. Buscador Instantáneo de Pines
function renderSearchResults(rawQuery) {
  const dropdown = $("searchResultsDropdown");
  const clearBtn = $("btnClearSearch");
  const query = normalizeText(rawQuery.trim());

  clearBtn.classList.toggle("hidden", rawQuery.length === 0);

  if (!query) {
    dropdown.classList.add("hidden");
    dropdown.innerHTML = "";
    return;
  }

  const matches = cachedPinsList.filter(pin => {
    const nName = normalizeText(pin.name);
    const nNote = normalizeText(pin.permNote);
    return nName.includes(query) || nNote.includes(query);
  });

  if (matches.length === 0) {
    dropdown.innerHTML = `<div class="search-empty-msg">Sin coincidencias para "${escapeHtml(rawQuery)}"</div>`;
    dropdown.classList.remove("hidden");
    return;
  }

  dropdown.innerHTML = matches.slice(0, 15).map(pin => {
    const activeStop = cachedStopsMap.get(pin.id);
    const badge = activeStop
      ? (activeStop.delivered ? "Entregado ✓" : `Parada #${activeStop.orderIndex + 1}`)
      : "Ver en mapa";
    const desc = pin.permNote ? escapeHtml(pin.permNote) : "Sin descripción";
    return `
      <div class="search-result-item" data-pinid="${pin.id}">
        <div class="sr-left">
          <div class="sr-icon">${pin.icon || "🏠"}</div>
          <div class="sr-text">
            <div class="sr-name">${escapeHtml(pin.name)}</div>
            <div class="sr-desc">${desc}</div>
          </div>
        </div>
        <span class="sr-badge">${badge}</span>
      </div>
    `;
  }).join("");

  dropdown.querySelectorAll(".search-result-item").forEach(item => {
    item.addEventListener("click", () => {
      const pid = Number(item.dataset.pinid);
      const pin = cachedPinsList.find(p => p.id === pid);
      closeSearchDropdown();
      if (pin && map) {
        setFollowMode(false);
        map.flyTo({ center: [pin.lng, pin.lat], zoom: 16, duration: 750 });
        setTimeout(() => openPinActionModal(pin.id), 350);
      }
    });
  });

  dropdown.classList.remove("hidden");
}

function closeSearchDropdown() {
  $("searchResultsDropdown").classList.add("hidden");
}

// 3. GPS Inteligente estilo Waze
function startBatterySmartGPS() {
  if (!("geolocation" in navigator)) return;

  const startWatch = () => {
    if (gpsWatchId !== null) return;
    gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        userLocation = [pos.coords.longitude, pos.coords.latitude];
        if (typeof pos.coords.heading === "number" && !Number.isNaN(pos.coords.heading)) {
          userHeading = pos.coords.heading;
        }
        renderUserLocationMarker();

        if (isFollowingGPS && map) {
          map.easeTo({
            center: userLocation,
            bearing: userHeading || map.getBearing(),
            pitch: 35,
            duration: 700
          });
        }
      },
      (err) => console.warn("GPS aviso:", err.message),
      { enableHighAccuracy: true, maximumAge: 4000, timeout: 15000 }
    );
  };

  const stopWatch = () => {
    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }
  };

  startWatch();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopWatch();
    else startWatch();
  });
}

function renderUserLocationMarker() {
  if (!map || !userLocation) return;
  if (!userMarker) {
    const el = document.createElement("div");
    el.className = "user-gps-nav";
    el.innerHTML = `<div class="user-gps-arrow"></div>`;
    userMarker = new maplibregl.Marker({ element: el, rotationAlignment: "map" })
      .setLngLat(userLocation)
      .addTo(map);
  } else {
    userMarker.setLngLat(userLocation);
  }
  userMarker.setRotation(userHeading || 0);
}

// 4. Trazado Real Calle por Calle (OSRM en Wi-Fi + Caché en IndexedDB)
async function buildStreetRouteGeometry(waypoints) {
  if (waypoints.length < 2) return null;

  const cacheKey = waypoints.map(c => `${c[0].toFixed(5)},${c[1].toFixed(5)}`).join(";");
  const cached = await db.routeCache.get(cacheKey);
  if (cached && cached.geometry) {
    $("routeTypeBadge").textContent = "Calles en caché";
    return cached.geometry;
  }

  if (navigator.onLine) {
    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${cacheKey}?overview=full&geometries=geojson`;
      const resp = await fetch(url);
      if (resp.ok) {
        const data = await resp.json();
        if (data.routes && data.routes[0] && data.routes[0].geometry) {
          const geom = data.routes[0].geometry;
          await db.routeCache.put({ key: cacheKey, geometry: geom, updatedAt: Date.now() });
          $("routeTypeBadge").textContent = "Por calles";
          return geom;
        }
      }
    } catch (e) {
      console.warn("OSRM fallback a línea directa:", e);
    }
  }

  $("routeTypeBadge").textContent = "Directa offline";
  return { type: "LineString", coordinates: waypoints };
}

async function drawRouteLine(pins, stops) {
  if (!map || !map.getSource("route-line")) return;
  const pinMap = new Map(pins.map(p => [p.id, p]));
  const waypoints = [];

  if (userLocation && stops.some(s => !s.delivered)) {
    waypoints.push(userLocation);
  }

  stops.forEach(stop => {
    if (stop.delivered) return;
    const p = pinMap.get(stop.pinId);
    if (p) waypoints.push([p.lng, p.lat]);
  });

  if (waypoints.length < 2) {
    $("routeTypeBadge").textContent = "";
    map.getSource("route-line").setData({ type: "FeatureCollection", features: [] });
    return;
  }

  const geometry = await buildStreetRouteGeometry(waypoints);
  map.getSource("route-line").setData({
    type: "FeatureCollection",
    features: geometry ? [{ type: "Feature", geometry }] : []
  });
}

// 5. Renderizado de Pines, Vuelta Actual e Historial de Cuentas
async function refreshAllUI() {
  const pins = await db.permanentPins.toArray();
  const stops = await db.activeStops.orderBy("orderIndex").toArray();
  const history = await db.routeHistory.orderBy("createdAt").reverse().toArray();
  const stopByPinId = new Map(stops.map(s => [s.pinId, s]));

  cachedPinsList = pins;
  cachedStopsMap = stopByPinId;

  const validIds = new Set(pins.map(p => p.id));
  for (const [id, marker] of markersMap.entries()) {
    if (!validIds.has(id)) {
      marker.remove();
      markersMap.delete(id);
    }
  }

  pins.forEach(pin => {
    const activeStop = stopByPinId.get(pin.id);
    let marker = markersMap.get(pin.id);

    if (!marker) {
      const el = document.createElement("div");
      el.className = "custom-pin-marker";
      el.innerHTML = `
        <div class="pin-label-tag"></div>
        <div class="pin-head"></div>
      `;
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openPinActionModal(pin.id);
      });

      marker = new maplibregl.Marker({ element: el, anchor: "bottom" })
        .setLngLat([pin.lng, pin.lat])
        .addTo(map);
      markersMap.set(pin.id, marker);
    } else {
      marker.setLngLat([pin.lng, pin.lat]);
    }

    const el = marker.getElement();
    const labelEl = el.querySelector(".pin-label-tag");
    const headEl = el.querySelector(".pin-head");

    labelEl.textContent = pin.name;
    labelEl.dataset.inroute = activeStop ? "1" : "0";

    el.classList.remove("in-route", "delivered");
    if (activeStop) {
      if (activeStop.delivered) {
        el.classList.add("delivered");
        headEl.textContent = "✓";
      } else {
        el.classList.add("in-route");
        headEl.textContent = activeStop.orderIndex + 1;
      }
    } else {
      headEl.textContent = pin.icon || "🏠";
    }
  });

  updatePinLabelsVisibility();
  await drawRouteLine(pins, stops);
  renderDrawerStops(pins, stops);
  updateTopHUDAndHistory(stops, history);
  $("totalSavedPinsCount").textContent = pins.length;
}

function renderDrawerStops(pins, stops) {
  const listEl = $("activeStopsList");
  const pinMap = new Map(pins.map(p => [p.id, p]));

  if (stops.length === 0) {
    $("drawerSubtitle").textContent = 'Toca un pin en el mapa y dale "Añadir a la ruta"';
    $("btnFinishRoute").classList.add("hidden");
    $("btnOptimizeRoute").classList.add("hidden");
    listEl.innerHTML = "";
    return;
  }

  const pendingCount = stops.filter(s => !s.delivered).length;
  $("drawerSubtitle").textContent = `${pendingCount} pendientes · ${stops.length - pendingCount} entregados`;
  $("btnFinishRoute").classList.remove("hidden");
  $("btnOptimizeRoute").classList.toggle("hidden", pendingCount < 2);

  listEl.innerHTML = stops.map((stop, idx) => {
    const p = pinMap.get(stop.pinId);
    if (!p) return "";
    const methodLabel = stop.payMethod === "terminal" ? "💳 Terminal" :
                        stop.payMethod === "transferencia" ? "📲 Transf." : "💵 Efectivo";
    return `
      <div class="stop-card ${stop.delivered ? "delivered" : ""}" onclick="openPinActionModal(${p.id})">
        <div class="stop-order-badge">${stop.delivered ? "✓" : idx + 1}</div>
        <div class="stop-info">
          <div class="stop-name">${p.icon} ${escapeHtml(p.name)}</div>
          <div class="stop-meta">${stop.tempNote ? escapeHtml(stop.tempNote) : (p.permNote ? escapeHtml(p.permNote) : "Listo para entrega")}</div>
        </div>
        <div class="stop-amount-pill">
          <div class="stop-price">$${Number(stop.amount || 0).toLocaleString("es-MX")}</div>
          <div class="stop-pay-tag">${methodLabel}</div>
        </div>
      </div>
    `;
  }).join("");
}

function computeStopsTotals(stopsList) {
  let cash = 0, terminal = 0, transfer = 0;
  stopsList.forEach(s => {
    const amt = Number(s.amount || 0);
    if (s.payMethod === "efectivo") {
      cash += amt;
    } else if (s.payMethod === "terminal") {
      terminal += amt;
    } else if (s.payMethod === "transferencia") {
      transfer += amt;
    }
  });
  return { cash, terminal, transfer, grandTotal: cash + terminal + transfer };
}

function updateTopHUDAndHistory(stops, history) {
  const total = stops.length;
  const delivered = stops.filter(s => s.delivered).length;
  const pct = total > 0 ? Math.round((delivered / total) * 100) : 0;

  $("hudTitle").textContent = total === 0 ? "Sin vuelta activa" : (delivered === total ? "¡Vuelta lista para guardar!" : "Vuelta en curso");
  $("hudCounter").textContent = `${delivered}/${total} paradas`;
  $("hudProgressBar").style.width = `${pct}%`;

  // Sumar lo pendiente por matar (vueltas guardadas sin matar + lo entregado en la vuelta actual)
  const unsettledRoutes = history.filter(h => !h.settled);
  let pendingCash = 0, pendingTerm = 0, pendingTransf = 0;

  unsettledRoutes.forEach(r => {
    pendingCash += Number(r.totalCash || 0);
    pendingTerm += Number(r.totalTerminal || 0);
    pendingTransf += Number(r.totalTransfer || 0);
  });

  const activeDelivered = stops.filter(s => s.delivered);
  const activeTotals = computeStopsTotals(activeDelivered);
  pendingCash += activeTotals.cash;
  pendingTerm += activeTotals.terminal;
  pendingTransf += activeTotals.transfer;

  const pendingGrandTotal = pendingCash + pendingTerm + pendingTransf;

  $("hudUnsettledCash").textContent = `$${pendingGrandTotal.toLocaleString("es-MX")}`;
  $("unsettledGrandTotal").textContent = `$${pendingGrandTotal.toLocaleString("es-MX")}`;
  $("unsettledCash").textContent = `$${pendingCash.toLocaleString("es-MX")}`;
  $("unsettledTerminal").textContent = `$${pendingTerm.toLocaleString("es-MX")}`;
  $("unsettledTransfer").textContent = `$${pendingTransf.toLocaleString("es-MX")}`;

  const pendingCount = unsettledRoutes.length;
  $("tabPendingBadge").textContent = pendingCount;
  const histChip = $("btnHistoryChip");
  const histTxt = $("historyChipText");
  if (pendingCount > 0) {
    histChip.classList.add("has-pending");
    histTxt.textContent = `Por matar (${pendingCount})`;
  } else {
    histChip.classList.remove("has-pending");
    histTxt.textContent = "Historial · Cuentas";
  }

  const heroCard = $("unsettledHeroCard");
  heroCard.classList.toggle("all-clear", pendingGrandTotal === 0 && pendingCount === 0);
  $("btnSettleAllPending").classList.toggle("hidden", pendingCount === 0);

  const hasSettled = history.some(h => h.settled);
  $("btnClearSettledHistory").classList.toggle("hidden", !hasSettled);

  renderHistoryList(history);
}

function renderHistoryList(history) {
  const container = $("routesHistoryList");
  if (history.length === 0) {
    container.innerHTML = `<div class="search-empty-msg">Aún no has guardado vueltas. Cuando termines tus entregas toca <strong>"Guardar vuelta"</strong> para registrar el ticket aquí.</div>`;
    return;
  }

  container.innerHTML = history.map((route, idx) => {
    const vueltaNum = history.length - idx;
    const isSettled = Boolean(route.settled);
    const badgeClass = isSettled ? "settled" : "pending";
    const badgeText = isSettled ? "✅ Cuenta matada" : "⏳ Por matar";
    const btnText = isSettled ? "Reabrir cuenta" : "✅ Marcar cuenta matada";

    const itemsHtml = (route.items || []).map(it => {
      const mIcon = it.payMethod === "terminal" ? "💳 Terminal" :
                    it.payMethod === "transferencia" ? "📲 Transf." : "💵 Efectivo";
      return `
        <div class="rh-item-row">
          <span class="rh-item-place">${it.icon || "📍"} ${escapeHtml(it.placeName)}</span>
          <div class="rh-item-right">
            <span class="rh-method-pill">${mIcon}</span>
            <span class="rh-item-amt">$${Number(it.amount || 0).toLocaleString("es-MX")}</span>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="route-history-card ${isSettled ? "settled" : ""}">
        <div class="rh-header">
          <div>
            <div class="rh-title">Vuelta #${vueltaNum} · ${(route.items || []).length} entregas</div>
            <div class="rh-date">${formatShortDate(route.createdAt)}</div>
          </div>
          <span class="rh-status-badge ${badgeClass}">${badgeText}</span>
        </div>
        <div class="rh-items-list">${itemsHtml}</div>
        <div class="rh-footer">
          <span class="rh-total-label">Total vuelta: $${Number(route.grandTotal || 0).toLocaleString("es-MX")}</span>
          <button type="button" class="btn-settle-route" onclick="toggleRouteSettled(${route.id})">${btnText}</button>
        </div>
      </div>
    `;
  }).join("");
}

async function toggleRouteSettled(routeId) {
  const item = await db.routeHistory.get(routeId);
  if (!item) return;
  const nextState = !item.settled;
  await db.routeHistory.update(routeId, {
    settled: nextState,
    settledAt: nextState ? Date.now() : null
  });
  await refreshAllUI();
  showToast(nextState ? "✅ Cuenta marcada como matada" : "Cuenta marcada como pendiente");
}

// 6. Optimización Local de Orden de Paradas
function haversineKm(a, b) {
  const R = 6371;
  const dLat = (b[1] - a[1]) * Math.PI / 180;
  const dLon = (b[0] - a[0]) * Math.PI / 180;
  const lat1 = a[1] * Math.PI / 180;
  const lat2 = b[1] * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

async function optimizeActiveRoute() {
  const pins = await db.permanentPins.toArray();
  const pinMap = new Map(pins.map(p => [p.id, p]));
  const stops = await db.activeStops.orderBy("orderIndex").toArray();

  const deliveredStops = stops.filter(s => s.delivered);
  const pendingStops = stops.filter(s => !s.delivered);

  if (pendingStops.length < 2) {
    await refreshAllUI();
    return;
  }

  const startCoord = userLocation || (map ? [map.getCenter().lng, map.getCenter().lat] : CHIHUAHUA_CENTER);
  const unvisited = [...pendingStops];
  const ordered = [];
  let currentCoord = startCoord;

  while (unvisited.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < unvisited.length; i++) {
      const p = pinMap.get(unvisited[i].pinId);
      const d = p ? haversineKm(currentCoord, [p.lng, p.lat]) : Infinity;
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const chosen = unvisited.splice(bestIdx, 1)[0];
    ordered.push(chosen);
    const chosenPin = pinMap.get(chosen.pinId);
    if (chosenPin) currentCoord = [chosenPin.lng, chosenPin.lat];
  }

  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < ordered.length - 1; i++) {
      for (let k = i + 1; k < ordered.length; k++) {
        const prevCoord = i === 0 ? startCoord : [pinMap.get(ordered[i - 1].pinId).lng, pinMap.get(ordered[i - 1].pinId).lat];
        const cI = [pinMap.get(ordered[i].pinId).lng, pinMap.get(ordered[i].pinId).lat];
        const cK = [pinMap.get(ordered[k].pinId).lng, pinMap.get(ordered[k].pinId).lat];
        const nextCoord = k + 1 < ordered.length ? [pinMap.get(ordered[k + 1].pinId).lng, pinMap.get(ordered[k + 1].pinId).lat] : null;

        const currentCost = haversineKm(prevCoord, cI) + (nextCoord ? haversineKm(cK, nextCoord) : 0);
        const swappedCost = haversineKm(prevCoord, cK) + (nextCoord ? haversineKm(cI, nextCoord) : 0);

        if (swappedCost + 0.01 < currentCost) {
          const segment = ordered.slice(i, k + 1).reverse();
          ordered.splice(i, segment.length, ...segment);
          improved = true;
        }
      }
    }
  }

  const finalSequence = [...deliveredStops, ...ordered];
  await db.transaction("rw", db.activeStops, async () => {
    for (let idx = 0; idx < finalSequence.length; idx++) {
      await db.activeStops.update(finalSequence[idx].id, { orderIndex: idx });
    }
  });

  await refreshAllUI();
  showToast("✨ Ruta calculada y guardada en caché");
}

// 7. Modal de Pin + Enlaces a Google Maps / Apple Maps + Globitos de Cambio
async function openPinActionModal(pinId) {
  selectedModalPinId = pinId;
  const pin = await db.permanentPins.get(pinId);
  if (!pin) return;

  const activeStop = await db.activeStops.where("pinId").equals(pinId).first();

  $("modalPinIcon").textContent = pin.icon || "🏠";
  $("modalPinName").textContent = pin.name;
  $("modalPinPermNote").textContent = pin.permNote || "Sin nota permanente";

  $("btnOpenGoogleMaps").href = `https://www.google.com/maps/dir/?api=1&destination=${pin.lat},${pin.lng}&travelmode=driving`;
  $("btnOpenAppleMaps").href = `https://maps.apple.com/?daddr=${pin.lat},${pin.lng}&dirflg=d`;

  if (!activeStop) {
    $("pinAddSection").classList.remove("hidden");
    $("pinActiveSection").classList.add("hidden");
    $("tempAmountInput").value = "";
    $("tempNoteInput").value = "";
  } else {
    $("pinAddSection").classList.add("hidden");
    $("pinActiveSection").classList.remove("hidden");

    $("activeStopOrderLabel").textContent = `Parada #${activeStop.orderIndex + 1}`;
    $("activeStopTempNote").textContent = activeStop.tempNote ? `· ${activeStop.tempNote}` : "";
    $("activeAmountEdit").value = activeStop.amount || "";

    selectPayMethodUI(activeStop.payMethod || "efectivo", activeStop);
  }

  $("pinModalOverlay").classList.remove("hidden");
}

function generateBillBubbles(amount, selectedPaidWith) {
  const container = $("quickBillBubbles");
  const amt = Math.max(0, Number(amount) || 0);

  if (amt <= 0) {
    container.innerHTML = `<span class="muted-text">Escribe el monto del pedido arriba para ver los globitos de cambio.</span>`;
    $("displayPaidWith").textContent = "$0";
    $("displayIdealChange").textContent = "$0";
    return;
  }

  const candidates = new Set([amt]);
  const next50 = Math.ceil(amt / 50) * 50;
  const next100 = Math.ceil(amt / 100) * 100;
  const next200 = Math.ceil(amt / 200) * 200;
  [next50, next100, next200, 500, 1000].forEach(val => {
    if (val > amt && val <= amt + 900) candidates.add(val);
  });
  if (amt < 1000) candidates.add(1000);

  const sortedBills = Array.from(candidates).sort((a, b) => a - b).slice(0, 5);
  const activePaid = selectedPaidWith && selectedPaidWith >= amt ? selectedPaidWith : sortedBills[0];

  container.innerHTML = sortedBills.map(bill => {
    const change = bill - amt;
    const isSel = bill === activePaid;
    const label = bill === amt ? "Exacto" : `$${bill}`;
    return `
      <button type="button" class="bill-bubble ${isSel ? "selected" : ""}" data-bill="${bill}">
        <span>${label}</span>
        <span class="b-change">→ $${change}</span>
      </button>
    `;
  }).join("");

  container.querySelectorAll(".bill-bubble").forEach(btn => {
    btn.addEventListener("click", async () => {
      const billVal = Number(btn.dataset.bill);
      const idealChg = Math.max(0, billVal - amt);
      $("actualChangeCarried").value = idealChg;
      await saveCashAssistantState(amt, billVal, idealChg, idealChg);
      generateBillBubbles(amt, billVal);
      updateChangeDisplay(amt, billVal, idealChg);
    });
  });

  const currentActual = $("actualChangeCarried").value !== "" ? Number($("actualChangeCarried").value) : (activePaid - amt);
  updateChangeDisplay(amt, activePaid, currentActual);
}

function updateChangeDisplay(amt, paidWith, actualCarried) {
  const idealChange = Math.max(0, paidWith - amt);
  $("displayPaidWith").textContent = paidWith === amt ? `Exacto ($${amt})` : `$${paidWith}`;
  $("displayIdealChange").textContent = `$${idealChange}`;

  const diff = actualCarried - idealChange;
  const adviceEl = $("shortChangeAdvice");

  if (diff === 0) {
    adviceEl.textContent = `Llevas el cambio exacto ($${idealChange}). Neto a tu bolsa: $${amt}.`;
  } else if (diff < 0) {
    const missing = Math.abs(diff);
    adviceEl.textContent = `Llevas $${actualCarried} (te faltan $${missing} de feria). Pide $${missing} al cliente o queda ajuste de $${amt + missing}.`;
  } else {
    adviceEl.textContent = `Llevas billete más grande ($${actualCarried}). Al bajar pídele $${diff} al cliente para completar.`;
  }
}

async function saveCashAssistantState(amount, paidWith, idealChange, actualChange) {
  if (!selectedModalPinId) return;
  const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
  if (!stop) return;
  const netCash = Math.max(0, paidWith - actualChange);
  await db.activeStops.update(stop.id, {
    amount,
    payMethod: "efectivo",
    paidWith,
    idealChange,
    actualChange,
    netCash
  });
}

function selectPayMethodUI(method, stopObj) {
  document.querySelectorAll(".pay-method-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.method === method);
  });

  const isCash = method === "efectivo";
  $("cashAssistantPanel").classList.toggle("hidden", !isCash);

  if (isCash) {
    const amt = Number($("activeAmountEdit").value || 0);
    const paid = stopObj && stopObj.paidWith >= amt ? stopObj.paidWith : amt;
    const ideal = Math.max(0, paid - amt);
    const actual = stopObj && stopObj.actualChange !== undefined ? stopObj.actualChange : ideal;
    $("actualChangeCarried").value = actual;
    generateBillBubbles(amt, paid);
  }
}

// 8. Crear / Editar Pines Permanentes
function toggleAddPinMode(active) {
  isAddingPinMode = active;
  $("addPinBanner").classList.toggle("hidden", !active);
  if (map) map.getCanvas().style.cursor = active ? "crosshair" : "";
}

function openCreatePinModal() {
  editingPinId = null;
  $("editPinModalTitle").textContent = "Nuevo Pin Permanente";
  $("pinNameInput").value = "";
  $("pinPermNoteInput").value = "";
  $("btnDeletePermanentPin").classList.add("hidden");
  selectIconChoice("🏠");
  $("editPinOverlay").classList.remove("hidden");
  setTimeout(() => $("pinNameInput").focus(), 100);
}

async function openEditExistingPinModal(pinId) {
  const pin = await db.permanentPins.get(pinId);
  if (!pin) return;
  editingPinId = pinId;
  pendingCoords = [pin.lng, pin.lat];
  $("editPinModalTitle").textContent = "Editar Pin Permanente";
  $("pinNameInput").value = pin.name;
  $("pinPermNoteInput").value = pin.permNote || "";
  $("btnDeletePermanentPin").classList.remove("hidden");
  selectIconChoice(pin.icon || "🏠");
  $("pinModalOverlay").classList.add("hidden");
  $("editPinOverlay").classList.remove("hidden");
}

function selectIconChoice(icon) {
  selectedIcon = icon;
  document.querySelectorAll(".icon-choice").forEach(btn => {
    btn.classList.toggle("selected", btn.dataset.icon === icon);
  });
}

// 9. Pre-descarga de Zona Visible en Wi-Fi
async function downloadVisibleZoneOffline() {
  if (!map) return;
  const btnText = $("offlineBtnText");
  btnText.textContent = "Guardando...";
  showToast("Descargando calles de la zona visible en caché...");

  const currentCenter = map.getCenter();
  const currentZoom = map.getZoom();
  const zoomLevels = [13, 14, 15];

  for (const z of zoomLevels) {
    map.jumpTo({ center: currentCenter, zoom: z });
    await new Promise(r => setTimeout(r, 650));
  }
  map.jumpTo({ center: currentCenter, zoom: currentZoom });

  btnText.textContent = "Guardado ✓";
  showToast("Mapa de esta zona guardado para uso sin datos");
  setTimeout(() => { btnText.textContent = "Guardar mapa"; }, 3500);
}

// 10. Importación Masiva y Respaldo
async function exportPermanentPins() {
  const pins = await db.permanentPins.toArray();
  const history = await db.routeHistory.toArray();
  const blob = new Blob([JSON.stringify({ app: "RutaGo", version: 2, exportedAt: new Date().toISOString(), pins, routeHistory: history }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `respaldo-rutago-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Respaldo descargado");
}

function extractLatLngFromGoogleUrl(urlStr) {
  if (!urlStr) return null;
  let m = urlStr.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  m = urlStr.match(/[@?=](-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  m = urlStr.match(/\/search\/(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };
  return null;
}

function parseCSVRows(text) {
  const rows = [];
  let row = [], cur = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = ch.charCodeAt(0);
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      row.push(cur.trim()); cur = "";
    } else if ((code === 10 || code === 13) && !inQuotes) {
      if (cur.length > 0 || row.length > 0) { row.push(cur.trim()); rows.push(row); }
      row = []; cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0 || row.length > 0) { row.push(cur.trim()); rows.push(row); }
  return rows;
}

async function importPermanentPins(file) {
  try {
    const text = await file.text();
    const fname = file.name.toLowerCase();
    const toInsert = [];

    if (fname.endsWith(".csv")) {
      const rows = parseCSVRows(text);
      if (rows.length < 2) throw new Error("CSV vacío");
      const headerRowIdx = rows.findIndex(r => r.some(c => ["título", "title", "url"].includes(c.toLowerCase())));
      const startIdx = headerRowIdx >= 0 ? headerRowIdx : 0;
      const headers = rows[startIdx].map(h => h.toLowerCase());
      const titleIdx = headers.findIndex(h => h.includes("título") || h.includes("title") || h.includes("nombre") || h.includes("name"));
      const noteIdx = headers.findIndex(h => h.includes("nota") || h.includes("note") || h.includes("comentario"));
      const urlIdx = headers.findIndex(h => h.includes("url") || h.includes("enlace") || h.includes("link"));

      for (let r = startIdx + 1; r < rows.length; r++) {
        const cols = rows[r];
        let rawTitle = (cols[titleIdx >= 0 ? titleIdx : 0] || "").trim();
        const rawNote = noteIdx >= 0 ? (cols[noteIdx] || "").trim() : "";
        let coords = urlIdx >= 0 ? extractLatLngFromGoogleUrl(cols[urlIdx]) : null;
        if (!coords) {
          for (const c of cols) {
            coords = extractLatLngFromGoogleUrl(c);
            if (coords) break;
          }
        }
        if (coords && !Number.isNaN(coords.lat) && !Number.isNaN(coords.lng)) {
          const isGeneric = !rawTitle || ["pin colocado", "ubicación marcada", "ubicacion marcada", "dropped pin"].includes(rawTitle.toLowerCase());
          const finalName = isGeneric ? (rawNote || "Pin marcado") : rawTitle;
          const finalNote = isGeneric ? "" : (rawNote.toLowerCase() !== rawTitle.toLowerCase() ? rawNote : "");
          toInsert.push({
            name: finalName,
            icon: "📦",
            lng: coords.lng,
            lat: coords.lat,
            permNote: finalNote,
            createdAt: Date.now()
          });
        }
      }
    } else {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed.pins;
      if (!Array.isArray(list)) throw new Error("Formato no reconocido");
      list.forEach(item => {
        if (item.name && typeof item.lng === "number" && typeof item.lat === "number") {
          toInsert.push({
            name: item.name,
            icon: item.icon || "🏠",
            lng: item.lng,
            lat: item.lat,
            permNote: item.permNote || "",
            createdAt: item.createdAt || Date.now()
          });
        }
      });
    }

    if (toInsert.length === 0) {
      showToast("No se encontraron coordenadas válidas en el archivo");
      return;
    }

    await db.permanentPins.bulkAdd(toInsert);
    await refreshAllUI();
    showToast(`🎉 ${toInsert.length} pines importados al mapa`);
  } catch (e) {
    console.error(e);
    showToast("Error al leer el archivo.");
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

function openSummaryModal(tabId = "tabAccounts") {
  document.querySelectorAll(".modal-tab-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.tab === tabId);
  });
  document.querySelectorAll(".tab-panel").forEach(p => {
    p.classList.toggle("hidden", p.id !== tabId);
  });
  $("summaryOverlay").classList.remove("hidden");
}

// 11. Eventos de Interfaz
function bindUIEvents() {
  const searchInput = $("pinSearchInput");
  searchInput.addEventListener("input", (e) => renderSearchResults(e.target.value));
  searchInput.addEventListener("focus", (e) => {
    if (e.target.value.trim()) renderSearchResults(e.target.value);
  });
  $("btnClearSearch").addEventListener("click", () => {
    searchInput.value = "";
    renderSearchResults("");
    searchInput.focus();
  });

  $("drawerHandle").addEventListener("click", () => {
    const drawer = $("routeDrawer");
    drawer.classList.toggle("expanded");
    $("fabStack").style.bottom = drawer.classList.contains("expanded")
      ? "calc(54vh + 14px)"
      : "calc(var(--safe-bottom) + 148px)";
  });

  $("btnNewPinMode").addEventListener("click", () => toggleAddPinMode(true));
  $("btnCancelAddPin").addEventListener("click", () => toggleAddPinMode(false));

  document.querySelectorAll(".icon-choice").forEach(btn => {
    btn.addEventListener("click", () => selectIconChoice(btn.dataset.icon));
  });

  $("btnSavePermanentPin").addEventListener("click", async () => {
    const name = $("pinNameInput").value.trim();
    if (!name) {
      showToast("Escribe un nombre para el pin");
      return;
    }
    const permNote = $("pinPermNoteInput").value.trim();

    if (editingPinId) {
      await db.permanentPins.update(editingPinId, { name, icon: selectedIcon, permNote });
      showToast("Pin permanente actualizado");
    } else if (pendingCoords) {
      await db.permanentPins.add({
        name,
        icon: selectedIcon,
        lng: pendingCoords[0],
        lat: pendingCoords[1],
        permNote,
        createdAt: Date.now()
      });
      showToast("Pin guardado permanentemente en el mapa");
    }

    $("editPinOverlay").classList.add("hidden");
    await refreshAllUI();
  });

  $("btnDeletePermanentPin").addEventListener("click", async () => {
    if (!editingPinId) return;
    if (!confirm("¿Seguro que quieres eliminar este pin permanente del mapa?")) return;
    await db.permanentPins.delete(editingPinId);
    await db.activeStops.where("pinId").equals(editingPinId).delete();
    $("editPinOverlay").classList.add("hidden");
    await refreshAllUI();
    showToast("Pin eliminado");
  });

  $("btnCloseEditPin").addEventListener("click", () => $("editPinOverlay").classList.add("hidden"));
  $("btnClosePinModal").addEventListener("click", () => $("pinModalOverlay").classList.add("hidden"));

  $("btnAddToRoute").addEventListener("click", async () => {
    if (!selectedModalPinId) return;
    const count = await db.activeStops.count();
    const amount = Number($("tempAmountInput").value || 0);
    const tempNote = $("tempNoteInput").value.trim();

    await db.activeStops.add({
      pinId: selectedModalPinId,
      orderIndex: count,
      amount,
      tempNote,
      payMethod: "efectivo",
      paidWith: amount,
      idealChange: 0,
      actualChange: 0,
      netCash: amount,
      delivered: false
    });

    $("pinModalOverlay").classList.add("hidden");
    await optimizeActiveRoute();
  });

  $("btnEditPermanentPin").addEventListener("click", () => {
    if (selectedModalPinId) openEditExistingPinModal(selectedModalPinId);
  });

  $("activeAmountEdit").addEventListener("input", async (e) => {
    const amt = Number(e.target.value || 0);
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    if (!stop) return;
    await db.activeStops.update(stop.id, { amount: amt, netCash: amt });
    if (stop.payMethod === "efectivo") {
      $("actualChangeCarried").value = 0;
      generateBillBubbles(amt, amt);
    }
    await refreshAllUI();
  });

  document.querySelectorAll(".pay-method-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const method = btn.dataset.method;
      const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
      if (!stop) return;
      const amt = Number($("activeAmountEdit").value || 0);
      await db.activeStops.update(stop.id, { payMethod: method, amount: amt, netCash: amt });
      selectPayMethodUI(method, { ...stop, amount: amt, payMethod: method });
      await refreshAllUI();
    });
  });

  $("actualChangeCarried").addEventListener("input", async (e) => {
    const carried = Math.max(0, Number(e.target.value || 0));
    const amt = Number($("activeAmountEdit").value || 0);
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    const paidWith = stop && stop.paidWith >= amt ? stop.paidWith : amt;
    const ideal = Math.max(0, paidWith - amt);
    await saveCashAssistantState(amt, paidWith, ideal, carried);
    updateChangeDisplay(amt, paidWith, carried);
    await refreshAllUI();
  });

  document.querySelectorAll(".step-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.step);
      const curr = Number($("actualChangeCarried").value || 0);
      $("actualChangeCarried").value = Math.max(0, curr + delta);
      $("actualChangeCarried").dispatchEvent(new Event("input"));
    });
  });

  $("btnMarkDelivered").addEventListener("click", async () => {
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    if (!stop) return;
    await db.activeStops.update(stop.id, { delivered: true });
    $("pinModalOverlay").classList.add("hidden");
    await refreshAllUI();
    showToast("✅ Entrega registrada");
  });

  $("btnRemoveFromRoute").addEventListener("click", async () => {
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    if (!stop) return;
    await db.activeStops.delete(stop.id);
    $("pinModalOverlay").classList.add("hidden");
    await refreshAllUI();
    showToast("Quitado de la vuelta (pin intacto)");
  });

  // Guardar vuelta en el historial y liberar el mapa para la siguiente vuelta
  $("btnFinishRoute").addEventListener("click", async () => {
    const stops = await db.activeStops.orderBy("orderIndex").toArray();
    if (stops.length === 0) return;

    const pins = await db.permanentPins.toArray();
    const pinMap = new Map(pins.map(p => [p.id, p]));

    const items = stops.map(s => {
      const p = pinMap.get(s.pinId);
      return {
        placeName: p ? p.name : "Punto de entrega",
        icon: p ? p.icon : "📍",
        amount: Number(s.amount || 0),
        payMethod: s.payMethod || "efectivo",
        tempNote: s.tempNote || ""
      };
    });

    const totals = computeStopsTotals(stops);

    await db.routeHistory.add({
      createdAt: Date.now(),
      settled: false,
      settledAt: null,
      totalCash: totals.cash,
      totalTerminal: totals.terminal,
      totalTransfer: totals.transfer,
      grandTotal: totals.grandTotal,
      items
    });

    await db.activeStops.clear();
    await refreshAllUI();
    openSummaryModal("tabAccounts");
    showToast("📋 Vuelta guardada en historial · Lista para la siguiente");
  });

  // Matar todas las cuentas pendientes de golpe
  $("btnSettleAllPending").addEventListener("click", async () => {
    const unsettled = await db.routeHistory.filter(r => !r.settled).toArray();
    if (unsettled.length === 0) return;
    await db.transaction("rw", db.routeHistory, async () => {
      for (const r of unsettled) {
        await db.routeHistory.update(r.id, { settled: true, settledAt: Date.now() });
      }
    });
    await refreshAllUI();
    showToast("✅ ¡Todas las cuentas quedaron matadas!");
  });

  // Limpiar historial de cuentas que ya fueron matadas
  $("btnClearSettledHistory").addEventListener("click", async () => {
    if (!confirm("¿Borrar del historial las vueltas que ya tienen cuenta matada?")) return;
    const settled = await db.routeHistory.filter(r => Boolean(r.settled)).toArray();
    await db.routeHistory.bulkDelete(settled.map(s => s.id));
    await refreshAllUI();
    showToast("Historial liquidado limpio");
  });

  $("btnOptimizeRoute").addEventListener("click", optimizeActiveRoute);
  $("btnOfflineDownload").addEventListener("click", downloadVisibleZoneOffline);
  $("btnFollowMe").addEventListener("click", () => {
    if (!userLocation) {
      showToast("Buscando señal satelital GPS...");
      return;
    }
    setFollowMode(!isFollowingGPS);
  });

  $("btnOpenSummary").addEventListener("click", () => openSummaryModal("tabAccounts"));
  $("btnHistoryChip").addEventListener("click", () => openSummaryModal("tabAccounts"));
  $("btnBackupMenu").addEventListener("click", () => openSummaryModal("tabPins"));
  $("btnCloseSummary").addEventListener("click", () => $("summaryOverlay").classList.add("hidden"));

  document.querySelectorAll(".modal-tab-btn").forEach(btn => {
    btn.addEventListener("click", () => openSummaryModal(btn.dataset.tab));
  });

  $("btnExportPins").addEventListener("click", exportPermanentPins);
  $("inputImportPins").addEventListener("change", (e) => {
    if (e.target.files[0]) importPermanentPins(e.target.files[0]);
  });

  const updateNetIndicator = () => {
    $("netStatusDot").classList.toggle("offline", !navigator.onLine);
  };
  window.addEventListener("online", updateNetIndicator);
  window.addEventListener("offline", updateNetIndicator);
  updateNetIndicator();
}

window.addEventListener("DOMContentLoaded", async () => {
  await ensurePersistentStorage();
  bindUIEvents();
  initMap();
});
