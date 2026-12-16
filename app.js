/* RutaGo · PWA Offline-First para Reparto en iOS
 * Arquitectura:
 * - IndexedDB persistente vía Dexie (pines permanentes + ruta activa del día)
 * - MapLibre GL JS con OpenFreeMap Dark (caché agresivo vía Service Worker)
 * - Optimización local TSP (Vecino Más Cercano + 2-opt) sin internet
 * - Asistente de cobro con globitos automáticos y ajuste de cambio en carro
 */

// 1. Inicializar Base de Datos Persistente (IndexedDB)
const db = new Dexie("RutaGoDB");
db.version(1).stores({
  permanentPins: "++id, name, icon, lng, lat, permNote, createdAt",
  activeStops: "++id, pinId, orderIndex, amount, tempNote, payMethod, paidWith, idealChange, actualChange, netCash, delivered"
});

// Solicitar almacenamiento persistente en iOS Safari para evitar borrado automático
async function ensurePersistentStorage() {
  if (navigator.storage && navigator.storage.persist) {
    try {
      await navigator.storage.persist();
    } catch (e) {
      console.warn("Persistencia no disponible:", e);
    }
  }
}

// Registrar Service Worker
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(err => console.warn("SW error:", err));
  });
}

// Estado global en memoria
const CHIHUAHUA_CENTER = [-106.0691, 28.6330];
let map = null;
let markersMap = new Map(); // pinId -> maplibregl.Marker
let userLocation = null; // [lng, lat]
let userMarker = null;
let gpsWatchId = null;

let isAddingPinMode = false;
let editingPinId = null;
let pendingCoords = null;
let selectedModalPinId = null;
let selectedIcon = "🏠";

// Elementos DOM frecuentes
const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => t.classList.add("hidden"), 2600);
}

// 2. Inicializar Mapa (Ahorro extremo de batería y estilo Gemini/Maps)
function initMap() {
  map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/dark",
    center: CHIHUAHUA_CENTER,
    zoom: 12.5,
    attributionControl: false,
    pitchWithRotate: false,
    dragRotate: false
  });

  map.on("load", async () => {
    // Capa para la línea de ruta optimizada
    map.addSource("route-line", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] }
    });

    map.addLayer({
      id: "route-line-layer",
      type: "line",
      source: "route-line",
      layout: {
        "line-join": "round",
        "line-cap": "round"
      },
      paint: {
        "line-color": "#a8c7fa",
        "line-width": 4.5,
        "line-opacity": 0.88
      }
    });

    await refreshAllUI();
    startBatterySmartGPS();
  });

  // Mostrar/ocultar etiquetas de texto según nivel de zoom para evitar amontonamiento
  map.on("zoom", updatePinLabelsVisibility);

  // Tocar el mapa en modo "Nuevo Pin"
  map.on("click", (e) => {
    if (!isAddingPinMode) return;
    pendingCoords = [e.lngLat.lng, e.lngLat.lat];
    toggleAddPinMode(false);
    openCreatePinModal();
  });
}

function updatePinLabelsVisibility() {
  if (!map) return;
  const z = map.getZoom();
  const labels = document.querySelectorAll(".pin-label-tag");
  labels.forEach(lbl => {
    const isInRoute = lbl.dataset.inroute === "1";
    // Si está en la ruta activa se ve desde zoom 11; si no, desde zoom 13.2
    if (isInRoute || z >= 13.2) {
      lbl.style.opacity = "1";
      lbl.style.transform = "scale(1)";
    } else {
      lbl.style.opacity = "0";
      lbl.style.transform = "scale(0.85)";
    }
  });
}

// 3. GPS Inteligente de Bajo Consumo (se pausa al bloquear pantalla)
function startBatterySmartGPS() {
  if (!("geolocation" in navigator)) return;

  const startWatch = () => {
    if (gpsWatchId !== null) return;
    gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        userLocation = [pos.coords.longitude, pos.coords.latitude];
        renderUserLocationMarker();
      },
      (err) => console.warn("GPS aviso:", err.message),
      {
        enableHighAccuracy: true,
        maximumAge: 8000, // Reutiliza lecturas recientes para ahorrar batería
        timeout: 15000
      }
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
    if (document.hidden) {
      stopWatch();
    } else {
      startWatch();
    }
  });
}

function renderUserLocationMarker() {
  if (!map || !userLocation) return;
  if (!userMarker) {
    const el = document.createElement("div");
    el.className = "user-gps-dot";
    userMarker = new maplibregl.Marker({ element: el })
      .setLngLat(userLocation)
      .addTo(map);
  } else {
    userMarker.setLngLat(userLocation);
  }
}

// 4. Renderizado de Pines Permanentes + Estado en Ruta Activa
async function refreshAllUI() {
  const pins = await db.permanentPins.toArray();
  const stops = await db.activeStops.orderBy("orderIndex").toArray();
  const stopByPinId = new Map(stops.map(s => [s.pinId, s]));

  // Limpiar marcadores que ya no existan
  const validIds = new Set(pins.map(p => p.id));
  for (const [id, marker] of markersMap.entries()) {
    if (!validIds.has(id)) {
      marker.remove();
      markersMap.delete(id);
    }
  }

  // Crear o actualizar marcadores permanentes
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
  drawRouteLine(pins, stops);
  renderDrawerStops(pins, stops);
  updateTopHUD(stops);
  $("totalSavedPinsCount").textContent = pins.length;
}

function drawRouteLine(pins, stops) {
  if (!map || !map.getSource("route-line")) return;
  const pinMap = new Map(pins.map(p => [p.id, p]));
  const coords = [];

  if (userLocation && stops.some(s => !s.delivered)) {
    coords.push(userLocation);
  }

  stops.forEach(stop => {
    if (stop.delivered) return;
    const p = pinMap.get(stop.pinId);
    if (p) coords.push([p.lng, p.lat]);
  });

  map.getSource("route-line").setData({
    type: "FeatureCollection",
    features: coords.length >= 2 ? [{
      type: "Feature",
      geometry: { type: "LineString", coordinates: coords }
    }] : []
  });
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

function updateTopHUD(stops) {
  const total = stops.length;
  const delivered = stops.filter(s => s.delivered).length;
  const pct = total > 0 ? Math.round((delivered / total) * 100) : 0;

  $("hudTitle").textContent = total === 0 ? "Sin ruta activa" : (delivered === total ? "¡Ruta completada!" : "Ruta en curso");
  $("hudCounter").textContent = `${delivered}/${total} paradas`;
  $("hudProgressBar").style.width = `${pct}%`;

  // Sumar corte real
  let cash = 0, terminal = 0, transfer = 0;
  stops.forEach(s => {
    if (!s.delivered) return;
    const amt = Number(s.amount || 0);
    if (s.payMethod === "efectivo") {
      cash += (s.netCash !== undefined && s.netCash !== null) ? Number(s.netCash) : amt;
    } else if (s.payMethod === "terminal") {
      terminal += amt;
    } else if (s.payMethod === "transferencia") {
      transfer += amt;
    }
  });

  const grandTotal = cash + terminal + transfer;
  $("hudTotalCash").textContent = `$${grandTotal.toLocaleString("es-MX")}`;
  $("cutCash").textContent = `$${cash.toLocaleString("es-MX")}`;
  $("cutTerminal").textContent = `$${terminal.toLocaleString("es-MX")}`;
  $("cutTransfer").textContent = `$${transfer.toLocaleString("es-MX")}`;
  $("cutTotal").textContent = `$${grandTotal.toLocaleString("es-MX")}`;
}

// 5. Optimización Local de Ruta (TSP Vecino Más Cercano + 2-opt, 0 datos móviles)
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
    showToast("Agrega al menos 2 paradas pendientes para optimizar");
    return;
  }

  const startCoord = userLocation || (map ? [map.getCenter().lng, map.getCenter().lat] : CHIHUAHUA_CENTER);

  // Vecino más cercano desde la ubicación actual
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

  // Mejora local 2-opt para eliminar cruces innecesarios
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
  showToast("✨ Ruta optimizada al orden más rápido");
}

// 6. Modal de Acción sobre un Pin (Añadir a Ruta o Preparar Cobro en Carro)
async function openPinActionModal(pinId) {
  selectedModalPinId = pinId;
  const pin = await db.permanentPins.get(pinId);
  if (!pin) return;

  const activeStop = await db.activeStops.where("pinId").equals(pinId).first();

  $("modalPinIcon").textContent = pin.icon || "🏠";
  $("modalPinName").textContent = pin.name;
  $("modalPinPermNote").textContent = pin.permNote || "Sin nota permanente";

  if (!activeStop) {
    // Vista para añadir a la ruta de hoy
    $("pinAddSection").classList.remove("hidden");
    $("pinActiveSection").classList.add("hidden");
    $("tempAmountInput").value = "";
    $("tempNoteInput").value = "";
  } else {
    // Vista de parada activa + Asistente de cobro desde el carro
    $("pinAddSection").classList.add("hidden");
    $("pinActiveSection").classList.remove("hidden");

    $("activeStopOrderLabel").textContent = `Parada #${activeStop.orderIndex + 1}`;
    $("activeStopTempNote").textContent = activeStop.tempNote ? `· ${activeStop.tempNote}` : "";
    $("activeAmountEdit").value = activeStop.amount || "";

    selectPayMethodUI(activeStop.payMethod || "efectivo", activeStop);
  }

  $("pinModalOverlay").classList.remove("hidden");
}

// Generador de Globitos Automáticos de Pago y Cambio
function generateBillBubbles(amount, selectedPaidWith) {
  const container = $("quickBillBubbles");
  const amt = Math.max(0, Number(amount) || 0);

  if (amt <= 0) {
    container.innerHTML = `<span class="muted-text">Escribe el monto del pedido arriba para ver los globitos de cambio.</span>`;
    $("displayPaidWith").textContent = "$0";
    $("displayIdealChange").textContent = "$0";
    return;
  }

  // Calcular denominaciones probables superiores al monto (exacto, siguiente 50, siguiente 100, 200, 500, 1000)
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

// 7. Crear / Editar Pines Permanentes
function toggleAddPinMode(active) {
  isAddingPinMode = active;
  $("addPinBanner").classList.toggle("hidden", !active);
  map.getCanvas().style.cursor = active ? "crosshair" : "";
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

// 8. Pre-descarga de Zona Visible en Wi-Fi para Caché Offline
async function downloadVisibleZoneOffline() {
  if (!map) return;
  const btnText = $("offlineBtnText");
  btnText.textContent = "Guardando zona...";
  showToast("Descargando calles de la zona visible en caché...");

  // Fuerza carga de tiles moviendo ligeramente los niveles de zoom en segundo plano
  const currentCenter = map.getCenter();
  const currentZoom = map.getZoom();
  const zoomLevels = [13, 14, 15];

  for (const z of zoomLevels) {
    map.jumpTo({ center: currentCenter, zoom: z });
    await new Promise(r => setTimeout(r, 650));
  }
  map.jumpTo({ center: currentCenter, zoom: currentZoom });

  btnText.textContent = "Zona guardada ✓";
  showToast("Mapa de esta zona guardado para uso sin datos");
  setTimeout(() => { btnText.textContent = "Guardar mapa Wi-Fi"; }, 3500);
}

// 9. Respaldo y Restauración de Pines en 1 Clic
async function exportPermanentPins() {
  const pins = await db.permanentPins.toArray();
  const blob = new Blob([JSON.stringify({ app: "RutaGo", version: 1, exportedAt: new Date().toISOString(), pins }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `respaldo-pines-rutago-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Respaldo descargado");
}

async function importPermanentPins(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.pins;
    if (!Array.isArray(list)) throw new Error("Formato inválido");

    await db.transaction("rw", db.permanentPins, async () => {
      for (const item of list) {
        if (item.name && typeof item.lng === "number" && typeof item.lat === "number") {
          await db.permanentPins.add({
            name: item.name,
            icon: item.icon || "🏠",
            lng: item.lng,
            lat: item.lat,
            permNote: item.permNote || "",
            createdAt: item.createdAt || Date.now()
          });
        }
      }
    });
    await refreshAllUI();
    showToast(`${list.length} pines restaurados correctamente`);
  } catch (e) {
    showToast("No se pudo leer el archivo de respaldo");
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// 10. Eventos de Interfaz
function bindUIEvents() {
  // Expandir/Contraer Drawer
  $("drawerHandle").addEventListener("click", () => {
    const drawer = $("routeDrawer");
    drawer.classList.toggle("expanded");
    document.querySelector(".fab-stack").style.bottom = drawer.classList.contains("expanded")
      ? "calc(54vh + 14px)"
      : "calc(var(--safe-bottom) + 148px)";
  });

  // Nuevo Pin Permanente
  $("btnNewPinMode").addEventListener("click", () => toggleAddPinMode(true));
  $("btnCancelAddPin").addEventListener("click", () => toggleAddPinMode(false));

  // Selector de íconos
  document.querySelectorAll(".icon-choice").forEach(btn => {
    btn.addEventListener("click", () => selectIconChoice(btn.dataset.icon));
  });

  // Guardar Pin Permanente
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

  // Eliminar Pin Permanente (con confirmación)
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

  // Añadir Pin a la Ruta Activa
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
    showToast("Añadido y ruta recalculada");
  });

  $("btnEditPermanentPin").addEventListener("click", () => {
    if (selectedModalPinId) openEditExistingPinModal(selectedModalPinId);
  });

  // Cambio de monto dentro de parada activa -> regenera globitos al instante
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

  // Métodos de pago (Efectivo / Terminal / Transferencia)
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

  // Ajuste de cambio físico cuando no hay feria completa en el carro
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

  // Marcar Parada Entregada
  $("btnMarkDelivered").addEventListener("click", async () => {
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    if (!stop) return;
    await db.activeStops.update(stop.id, { delivered: true });
    $("pinModalOverlay").classList.add("hidden");
    await refreshAllUI();
    showToast("✅ Entrega registrada");
  });

  // Quitar parada de la ruta de hoy (sin borrar pin permanente)
  $("btnRemoveFromRoute").addEventListener("click", async () => {
    const stop = await db.activeStops.where("pinId").equals(selectedModalPinId).first();
    if (!stop) return;
    await db.activeStops.delete(stop.id);
    $("pinModalOverlay").classList.add("hidden");
    await refreshAllUI();
    showToast("Quitado de la ruta de hoy (pin intacto)");
  });

  // Finalizar Ruta y Limpiar Paradas Temporales
  $("btnFinishRoute").addEventListener("click", async () => {
    if (!confirm("¿Finalizar la ruta de hoy? Se limpiarán las paradas y cobros del día, pero todos tus pines permanentes seguirán intactos en el mapa.")) return;
    await db.activeStops.clear();
    await refreshAllUI();
    $("summaryOverlay").classList.remove("hidden");
    showToast("Ruta finalizada · Pines permanentes listos para mañana");
  });

  // Botones superiores
  $("btnOptimizeRoute").addEventListener("click", optimizeActiveRoute);
  $("btnOfflineDownload").addEventListener("click", downloadVisibleZoneOffline);
  $("btnLocateMe").addEventListener("click", () => {
    if (userLocation && map) {
      map.flyTo({ center: userLocation, zoom: 15 });
    } else {
      showToast("Buscando señal satelital GPS...");
    }
  });

  $("btnOpenSummary").addEventListener("click", () => $("summaryOverlay").classList.remove("hidden"));
  $("btnBackupMenu").addEventListener("click", () => $("summaryOverlay").classList.remove("hidden"));
  $("btnCloseSummary").addEventListener("click", () => $("summaryOverlay").classList.add("hidden"));

  $("btnExportPins").addEventListener("click", exportPermanentPins);
  $("inputImportPins").addEventListener("change", (e) => {
    if (e.target.files[0]) importPermanentPins(e.target.files[0]);
  });

  // Indicador de red online/offline
  const updateNetIndicator = () => {
    $("netStatusDot").classList.toggle("offline", !navigator.onLine);
  };
  window.addEventListener("online", updateNetIndicator);
  window.addEventListener("offline", updateNetIndicator);
  updateNetIndicator();
}

// Arranque
window.addEventListener("DOMContentLoaded", async () => {
  await ensurePersistentStorage();
  bindUIEvents();
  initMap();
});
