import { droneIndexFromId, fleetColor, formatDroneId } from './utils.js';
import {
  buildBaseMarkerHtml,
  buildHazardSectorSymbolHtml,
  buildQuadcopterHtml,
  buildSurvivorMarkerHtml,
  shortStatusLabel,
} from './symbols.js';

let osmGeoJsonPromise = null;
function loadNainitalOsmGeoJson() {
  if (!osmGeoJsonPromise) {
    osmGeoJsonPromise = fetch('./assets/geo/nainital-osm.geojson')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return osmGeoJsonPromise;
}

const NAINITAL_DEM_BOUNDS = [
  [29.3055613, 79.3652344],
  [29.4587312, 79.5410156],
];

/**
 * Offline-first Leaflet GIS component for AERIS 2.0.
 * Supports three basemap modes (Terrain DEM Hillshade, Street Map online, Tactical Map offline),
 * bundled attributed OpenStreetMap GeoJSON context, zoom-deconflicted geographical labels,
 * refined synthetic mission/hazard overlays, North arrow, scale bar, collapsible legend,
 * rotating quadcopter markers, telemetry flight trails, and human-shaped survivor incidents.
 */
export function createGeoMap(
  containerId,
  {
    interactiveBbox = false,
    legendDefaultOpen = false,
    onBboxChange = null,
    onSelectDrone = null,
    onSelectIncident = null,
    onBasemapChange = null,
  } = {}
) {
  const el = document.getElementById(containerId);
  if (!el || typeof window.L === 'undefined') {
    return {
      setScenario: () => {},
      setBbox: () => {},
      updateOperational: () => {},
      setOnlineBasemap: () => {},
      setBasemapMode: () => {},
      invalidateSize: () => {},
      focusLatLon: () => {},
    };
  }

  const L = window.L;
  const map = L.map(el, {
    zoomControl: true,
    zoomAnimation: false,
    minZoom: 10,
    maxZoom: 18,
    zoomSnap: 0.25,
    preferCanvas: true,
  }).setView([29.392, 79.454], 13);

  map.attributionControl.setPrefix(false);
  L.control.scale({ imperial: false, maxWidth: 115, position: 'bottomleft' }).addTo(map);

  // Dedicated panes keep imagery, real vectors, simulation overlays, and UAV telemetry strictly layered
  map.createPane('waterPane').style.zIndex = 315;
  map.createPane('roadPane').style.zIndex = 335;
  map.createPane('sectorPane').style.zIndex = 385;
  map.createPane('trailPane').style.zIndex = 425;
  map.createPane('labelPane').style.zIndex = 460;
  map.getPane('labelPane').style.pointerEvents = 'none';

  const basemapLayerGroup = L.layerGroup().addTo(map);
  const vectorGroup = L.layerGroup().addTo(map); // real OSM lakes/roads/region boundary + tactical grid
  const labelGroup = L.layerGroup().addTo(map); // priority-deconflicted geographic labels
  const sectorGroup = L.layerGroup().addTo(map); // 10x10 sectors + synthetic fire/smoke overlays
  const bboxGroup = L.layerGroup().addTo(map); // mission search box
  const routeGroup = L.layerGroup().addTo(map); // Dijkstra ground corridor
  const trailGroup = L.layerGroup().addTo(map); // UAV trails + planned vectors
  const droneGroup = L.layerGroup().addTo(map); // persistent quadcopters + BASE
  const incidentGroup = L.layerGroup().addTo(map); // confirmed survivor incidents

  const reliefOverlay = L.imageOverlay('./assets/geo/nainital-relief.webp', NAINITAL_DEM_BOUNDS, {
    pane: 'tilePane',
    opacity: 0.96,
    attribution: 'Relief · NASA SRTM / Mapzen Terrarium',
  });
  const contourOverlay = L.imageOverlay('./assets/geo/nainital-contours.png', NAINITAL_DEM_BOUNDS, {
    pane: 'tilePane',
    opacity: 0.72,
    attribution: 'Contours · SRTM 50m/200m',
  });

  // Top-left controls: Fit area + crisp North Arrow indicator
  const homeCtrl = L.control({ position: 'topleft' });
  homeCtrl.onAdd = () => {
    const wrap = L.DomUtil.create('div', 'aeris-tl-stack');
    const b = L.DomUtil.create('button', 'map-fit', wrap);
    b.type = 'button';
    b.textContent = 'Fit area';
    b.title = 'Zoom to selected mission search area';
    L.DomEvent.disableClickPropagation(wrap);
    b.onclick = fitArea;

    const north = L.DomUtil.create('div', 'map-north', wrap);
    north.title = 'True North';
    north.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">' +
      '<polygon points="12,2 17,15 12,12 7,15" fill="#38bdf8" stroke="#0f172a" stroke-width="1"/>' +
      '<polygon points="12,12 17,15 12,22 7,15" fill="#475569" stroke="#0f172a" stroke-width="0.8"/>' +
      '</svg><span>N</span>';
    return wrap;
  };
  homeCtrl.addTo(map);

  // Top-right controls: Compact Basemap Selector (Terrain | Street | Tactical) + Provenance Chip
  let basemapMode = 'terrain'; // 'terrain' | 'street' | 'tactical'
  let streetTileLayer = null;
  let pendingFit = true;
  let fitted = true;
  let latest = null;
  let currentScenario = null;
  let currentBbox = null;
  let osmGeoJson = null;

  const bmButtons = {};
  const sourceNoteEl = L.DomUtil.create('div', 'map-source');
  const topRightCtrl = L.control({ position: 'topright' });
  topRightCtrl.onAdd = () => {
    const box = L.DomUtil.create('div', 'aeris-tr-stack');
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);

    const bar = L.DomUtil.create('div', 'map-basemap-bar', box);
    [
      ['terrain', 'Terrain'],
      ['street', 'Street Map'],
      ['tactical', 'Tactical'],
    ].forEach(([mode, title]) => {
      const btn = L.DomUtil.create('button', 'bm-btn', bar);
      btn.type = 'button';
      btn.textContent = title;
      btn.dataset.mode = mode;
      btn.onclick = () => setBasemapMode(mode, { notify: true });
      bmButtons[mode] = btn;
    });
    box.appendChild(sourceNoteEl);
    return box;
  };
  topRightCtrl.addTo(map);

  // Bottom-right control: Collapsible Cartographic Map Legend (Real vs Simulated layers)
  let legendOpen = Boolean(legendDefaultOpen);
  const legendCtrl = L.control({ position: 'bottomright' });
  legendCtrl.onAdd = () => {
    const wrap = L.DomUtil.create('div', 'map-legend-ctrl');
    L.DomEvent.disableClickPropagation(wrap);
    L.DomEvent.disableScrollPropagation(wrap);

    const toggleBtn = L.DomUtil.create('button', 'map-legend-toggle', wrap);
    toggleBtn.type = 'button';
    const body = L.DomUtil.create('div', 'map-legend-body', wrap);
    body.innerHTML = `
      <div class="leg-sec">Geography · OSM / SRTM</div>
      <div class="leg-row"><i class="sw sw-water"></i><span>Water bodies (Naini Lake)</span></div>
      <div class="leg-row"><i class="sw sw-road-maj"></i><span>Primary &amp; district roads</span></div>
      <div class="leg-row"><i class="sw sw-road-trail"></i><span>Access roads &amp; trails</span></div>
      <div class="leg-sec" style="margin-top:5px;">Simulation</div>
      <div class="leg-row"><i class="sw sw-bbox"></i><span>Mission search boundary</span></div>
      <div class="leg-row"><i class="sw sw-fire"></i><span>Active fire sector</span></div>
      <div class="leg-row"><i class="sw sw-smoke"></i><span>Smoke / haze sector</span></div>
      <div class="leg-row"><i class="sw sw-scan"></i><span>Scanned, clear</span></div>
      <div class="leg-row"><i class="sw sw-inc"></i><span>Thermal contact</span></div>
      <div class="leg-row"><i class="sw sw-route"></i><span>Flight trail / schematic route</span></div>
    `;

    function syncLegendUi() {
      body.style.display = legendOpen ? 'block' : 'none';
      toggleBtn.textContent = legendOpen ? 'Legend ▾' : 'Legend ▴';
      wrap.classList.toggle('open', legendOpen);
    }
    toggleBtn.onclick = () => {
      legendOpen = !legendOpen;
      syncLegendUi();
    };
    syncLegendUi();
    return wrap;
  };
  legendCtrl.addTo(map);

  function updateSourceNote(extra = '') {
    const isSyn = currentScenario?.designation === 'synthetic_training_scenario';
    let geoSrc = 'SRTM relief + OSM';
    el.classList.toggle('synthetic', isSyn);
    if (isSyn) {
      geoSrc = 'Synthetic training map · schematic vectors';
    } else if (basemapMode === 'tactical') {
      geoSrc = 'SRTM contours + OSM';
    } else if (basemapMode === 'street') {
      geoSrc = extra || 'Street · OpenStreetMap (online)';
    }
    if (extra && basemapMode !== 'street') geoSrc += ` · ${extra}`;
    sourceNoteEl.textContent = `${geoSrc} · simulated overlays`;
  }

  function applyBasemapLayers() {
    Object.entries(bmButtons).forEach(([m, btn]) => btn.classList.toggle('active', m === basemapMode));
    el.classList.remove('aeris-bm-terrain', 'aeris-bm-street', 'aeris-bm-tactical');
    el.classList.add(`aeris-bm-${basemapMode}`);

    basemapLayerGroup.clearLayers();
    if (streetTileLayer) {
      map.removeLayer(streetTileLayer);
      streetTileLayer = null;
    }

    const isNainital = currentScenario?.id === 'uttarakhand_nainital_2024';

    if (basemapMode === 'street' && currentScenario?.designation !== 'synthetic_training_scenario') {
      if (!el.clientWidth || !el.clientHeight) {
        updateSourceNote();
        return;
      }
      const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
      });
      streetTileLayer = tiles;
      let loadedAny = false;
      updateSourceNote('Loading OpenStreetMap…');
      tiles.once('tileload', () => {
        if (streetTileLayer !== tiles) return;
        loadedAny = true;
        updateSourceNote('Street · OpenStreetMap (online)');
        renderContextVectors();
      });
      tiles.on('tileerror', () => {
        if (streetTileLayer !== tiles || loadedAny) return;
        basemapMode = 'terrain';
        applyBasemapLayers();
        updateSourceNote('OSM unreachable');
        onBasemapChange?.(basemapMode);
      });
      tiles.addTo(basemapLayerGroup);
      renderContextVectors();
      return;
    }

    if (isNainital) {
      if (osmGeoJson) {
        const credit = L.layerGroup();
        credit.getAttribution = () => '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>';
        credit.addTo(basemapLayerGroup);
      }
      if (basemapMode === 'terrain') {
        reliefOverlay.addTo(basemapLayerGroup);
      } else if (basemapMode === 'tactical') {
        contourOverlay.addTo(basemapLayerGroup);
      }
    }
    updateSourceNote();
    renderContextVectors();
  }

  function setBasemapMode(mode, { notify = false } = {}) {
    if (!['terrain', 'street', 'tactical'].includes(mode)) return;
    if (mode === 'street' && currentScenario?.designation === 'synthetic_training_scenario') {
      mode = 'tactical';
    }
    basemapMode = mode;
    applyBasemapLayers();
    if (notify) onBasemapChange?.(basemapMode);
  }

  function setOnlineBasemap(enabled) {
    setBasemapMode(enabled ? 'street' : 'terrain', { notify: false });
  }

  function fitArea() {
    pendingFit = true;
    if (!currentBbox || !el.clientWidth || !el.clientHeight) return;
    const { south, west, north, east } = currentBbox;
    map.fitBounds(
      [
        [south, west],
        [north, east],
      ],
      { padding: [28, 44], animate: false, maxZoom: 16 }
    );
    pendingFit = false;
    fitted = true;
  }
  map.on('dragstart zoomstart', () => {
    fitted = false;
  });

  // Label collision registry & zoom-adaptive priority filter
  let labelEntries = []; // [{ marker, lat, lon, minZoom, priority, elWidth, elHeight }]
  let baseMarker = null;
  let lastBaseGeo = null;
  const droneEntries = new Map();

  function boxesOverlap(a, b, pad = 6) {
    return !(
      a.x1 + pad < b.x0 ||
      b.x1 + pad < a.x0 ||
      a.y1 + pad < b.y0 ||
      b.y1 + pad < a.y0
    );
  }

  function deconflictLabels() {
    if (!el.clientWidth || !el.clientHeight) return;
    const z = map.getZoom();
    const occupied = [
      { x0: el.clientWidth - 245, y0: 0, x1: el.clientWidth, y1: 75 },
      { x0: 0, y0: 0, x1: 76, y1: 155 },
    ];

    // Reserve bounding rect for BASE helipad + Staging icon so labels never collide with it
    const activeBase = lastBaseGeo || (currentScenario?.base_coordinates ? { lat: currentScenario.base_coordinates[0], lon: currentScenario.base_coordinates[1] } : null);
    if (activeBase) {
      const bp = map.latLngToContainerPoint([activeBase.lat, activeBase.lon]);
      occupied.push({ x0: bp.x - 28, y0: bp.y - 26, x1: bp.x + 28, y1: bp.y + 28 });
    }

    const sorted = [...labelEntries].sort((a, b) => a.priority - b.priority);
    for (const item of sorted) {
      const node = item.marker.getElement();
      if (!node) continue;
      if (z < item.minZoom) {
        node.classList.add('aeris-lbl-hidden');
        continue;
      }
      const pt = map.latLngToContainerPoint([item.lat, item.lon]);
      const w = item.w;
      const h = item.h;
      const box = {
        x0: pt.x - w / 2,
        y0: pt.y - h / 2,
        x1: pt.x + w / 2,
        y1: pt.y + h / 2,
      };
      if (occupied.some((o) => boxesOverlap(box, o, 7))) {
        node.classList.add('aeris-lbl-hidden');
      } else {
        node.classList.remove('aeris-lbl-hidden');
        occupied.push(box);
      }
    }
  }

  function syncZoomClass() {
    const z = map.getZoom();
    el.classList.remove('aeris-zoom-compact', 'aeris-zoom-normal', 'aeris-zoom-detail');
    if (z < 12.4) el.classList.add('aeris-zoom-compact');
    else if (z >= 14.3) el.classList.add('aeris-zoom-detail');
    else el.classList.add('aeris-zoom-normal');
    deconflictLabels();
  }
  map.on('zoomend', syncZoomClass);
  map.on('moveend', deconflictLabels);
  syncZoomClass();

  function resize() {
    if (!el.clientWidth || !el.clientHeight) {
      if (streetTileLayer) {
        basemapLayerGroup.removeLayer(streetTileLayer);
        streetTileLayer = null;
      }
      return;
    }
    const refit = pendingFit || fitted;
    map.invalidateSize({ pan: true, animate: false });
    if (refit) fitArea();
    if (basemapMode === 'street' && !streetTileLayer) applyBasemapLayers();
    if (latest) updateOperational(latest);
    requestAnimationFrame(deconflictLabels);
  }
  new ResizeObserver(resize).observe(el);
  window.addEventListener('online', () => {
    if (basemapMode === 'street') applyBasemapLayers();
  });

  function addGeoLabel(lat, lon, text, { kind = 'place', priority = 2, minZoom = 12.8 } = {}) {
    const w = Math.max(46, Math.round(text.length * 6.5 + 14));
    const h = 18;
    const mk = L.marker([lat, lon], {
      interactive: false,
      pane: 'labelPane',
      icon: L.divIcon({
        className: `place-label place-label-${kind}`,
        iconSize: [w, h],
        iconAnchor: [w / 2, h / 2],
        html: `<span>${text}</span>`,
      }),
    }).addTo(labelGroup);
    labelEntries.push({ marker: mk, lat, lon, priority, minZoom, w, h });
  }

  function renderContextVectors() {
    vectorGroup.clearLayers();
    labelGroup.clearLayers();
    labelEntries = [];
    if (!currentScenario) return;

    const isStreet = basemapMode === 'street';
    const isTactical = basemapMode === 'tactical';
    const isNainital = currentScenario.id === 'uttarakhand_nainital_2024';

    // Tactical graticule grid (0.01 deg lines inside study region)
    if (isTactical && currentScenario.region_boundary?.length >= 3) {
      const lats = currentScenario.region_boundary.map((p) => p[0]);
      const lons = currentScenario.region_boundary.map((p) => p[1]);
      const minLat = Math.min(...lats);
      const maxLat = Math.max(...lats);
      const minLon = Math.min(...lons);
      const maxLon = Math.max(...lons);
      for (let la = Math.ceil(minLat * 100) / 100; la <= maxLat; la += 0.01) {
        L.polyline(
          [
            [la, minLon],
            [la, maxLon],
          ],
          { interactive: false, color: '#1e293b', weight: 0.8, opacity: 0.7 }
        ).addTo(vectorGroup);
      }
      for (let lo = Math.ceil(minLon * 100) / 100; lo <= maxLon; lo += 0.01) {
        L.polyline(
          [
            [minLat, lo],
            [maxLat, lo],
          ],
          { interactive: false, color: '#1e293b', weight: 0.8, opacity: 0.7 }
        ).addTo(vectorGroup);
      }
    }

    // Study region boundary polygon
    if (currentScenario.region_boundary?.length) {
      L.polygon(currentScenario.region_boundary, {
        interactive: false,
        color: isTactical ? '#334155' : '#64748b',
        weight: 1.2,
        dashArray: '5,5',
        fill: false,
      }).addTo(vectorGroup);
    }

    // Real OpenStreetMap GeoJSON for Nainital OR fallback scenario vectors
    if (isNainital && osmGeoJson?.features?.length) {
      const seenLabelNames = new Set();

      // 1. OSM Water Polygons (Naini Lake, Kurpa Tal, Sukha Tal, Sariyatal)
      osmGeoJson.features
        .filter((f) => f.properties?.layer === 'water' && f.geometry?.type === 'Polygon')
        .forEach((f) => {
          const coords = f.geometry.coordinates[0].map(([lon, lat]) => [lat, lon]);
          const name = f.properties.name || 'Lake';
          L.polygon(coords, {
            pane: 'waterPane',
            color: isStreet ? 'rgba(56, 189, 248, 0.35)' : '#38bdf8',
            weight: isStreet ? 0.8 : 1.1,
            fillColor: isTactical ? '#0f3954' : '#165b7d',
            fillOpacity: isStreet ? 0.08 : 0.82,
          })
            .bindTooltip(`${name} · © OpenStreetMap`, { sticky: true })
            .addTo(vectorGroup);
        });

      // 2. OSM Roads & Trails (skip drawing redundant vector roads if live OSM Street tiles loaded)
      if (!isStreet) {
        const roadOrder = { trail: 1, minor: 2, major: 3 };
        const roads = osmGeoJson.features
          .filter((f) => f.properties?.layer === 'road' && f.geometry?.type === 'LineString')
          .sort((a, b) => (roadOrder[a.properties.tier] || 0) - (roadOrder[b.properties.tier] || 0));

        roads.forEach((f) => {
          const latlngs = f.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
          const tier = f.properties.tier;
          const rName = f.properties.name;
          if (tier === 'major') {
            // Subtle dark road casing + restrained warm stone/ochre carriageway
            L.polyline(latlngs, {
              pane: 'roadPane',
              interactive: false,
              color: '#0b1118',
              weight: 3.4,
              opacity: 0.72,
            }).addTo(vectorGroup);
            const line = L.polyline(latlngs, {
              pane: 'roadPane',
              color: isTactical ? '#cbb88a' : '#dfd2a9',
              weight: 1.7,
              opacity: 0.92,
            }).addTo(vectorGroup);
            if (rName) line.bindTooltip(`${rName} · OSM`, { sticky: true });
          } else if (tier === 'minor') {
            const line = L.polyline(latlngs, {
              pane: 'roadPane',
              color: isTactical ? '#64748b' : '#94a3b8',
              weight: 1.0,
              opacity: isTactical ? 0.68 : 0.62,
            }).addTo(vectorGroup);
            if (rName) line.bindTooltip(`${rName} · OSM`, { sticky: true });
          } else {
            const line = L.polyline(latlngs, {
              pane: 'roadPane',
              color: isTactical ? '#475569' : '#cbd5e1',
              weight: 0.9,
              dashArray: '3,4',
              opacity: 0.52,
            }).addTo(vectorGroup);
            if (rName) line.bindTooltip(`${rName} · trail (OSM)`, { sticky: true });
          }
        });
      }

      // 3. Curated priority geographical labels (real OSM positions + documented ridge peaks)
      // Priority 1 labels stay legible without overlapping Lake / Nainital / BASE
      addGeoLabel(29.3834, 79.4596, 'Naini Lake', { kind: 'water', priority: 1, minZoom: 10.5 });
      seenLabelNames.add('Naini Lake');

      const nainitalTown = osmGeoJson.features.find(
        (f) => f.properties?.layer === 'place' && f.properties?.name === 'Nainital'
      );
      if (nainitalTown) {
        const [lon, lat] = nainitalTown.geometry.coordinates;
        addGeoLabel(lat + 0.0012, lon - 0.001, 'Nainital', { kind: 'town', priority: 1, minZoom: 10.5 });
        seenLabelNames.add('Nainital');
      }

      // Documented mountain ridge & fire belt anchors from scenarios.json (with Nainital DEM elevation)
      const peakLm = (currentScenario.landmarks || []).find((l) => l.name.includes('Naina Peak'));
      if (peakLm) {
        addGeoLabel(peakLm.lat, peakLm.lon, 'Naina Peak · 2615m', { kind: 'peak', priority: 1, minZoom: 11.5 });
        L.circleMarker([peakLm.lat, peakLm.lon], {
          radius: 3,
          color: '#c4b5fd',
          weight: 1.3,
          fillColor: '#0b0f14',
          fillOpacity: 0.9,
        })
          .bindTooltip('Naina Peak (China Peak) · 2,615 m')
          .addTo(vectorGroup);
      }

      // Priority 2 landmarks (Tallital, Mallital, Ayarpata, Bhowali, Snowview, Kilbary)
      (currentScenario.landmarks || []).forEach((lm) => {
        const shortName = lm.name.split(' (')[0];
        if (seenLabelNames.has(shortName) || shortName.includes('Naina Peak') || shortName.includes('Naini Lake')) return;
        const cleanName = shortName.replace(' Bus Stand', '').replace(' Junction', '');
        const prio = /Ayarpata|Tallital|Bhowali/.test(cleanName) ? 2 : 3;
        const minZ = prio === 2 ? 12.8 : 13.8;
        addGeoLabel(lm.lat, lm.lon, cleanName, { kind: lm.type === 'fire_prone_zone' ? 'ridge' : 'place', priority: prio, minZoom: minZ });
        seenLabelNames.add(cleanName);
        seenLabelNames.add(shortName);

        const col = lm.type === 'fire_prone_zone' ? '#f59e0b' : lm.type === 'ridge' ? '#a78bfa' : '#cbd5e1';
        L.circleMarker([lm.lat, lm.lon], {
          radius: 2.5,
          color: col,
          weight: 1.2,
          fillColor: '#0b0f14',
          fillOpacity: 0.9,
        })
          .bindTooltip(`${lm.name} (${lm.type.replace(/_/g, ' ')})`)
          .addTo(vectorGroup);
      });

      // OSM settlements (only shown when zoomed in and collision-free)
      osmGeoJson.features
        .filter((f) => f.properties?.layer === 'place')
        .forEach((f) => {
          let name = f.properties.name;
          if (!name) return;
          if (name === 'Talllital') name = 'Tallital';
          if (seenLabelNames.has(name)) return;
          seenLabelNames.add(name);
          const [lon, lat] = f.geometry.coordinates;
          const p = f.properties.priority || 3;
          addGeoLabel(lat, lon, name, {
            kind: 'place',
            priority: Math.max(2, p),
            minZoom: p <= 2 ? 13.3 : 14.3,
          });
        });
    } else {
      // Synthetic scenario / fallback schematic roads & landmarks
      if (!isStreet) {
        (currentScenario.roads || []).forEach((rd) => {
          const isPrimary = rd.kind === 'primary_road';
          L.polyline(rd.points, {
            pane: 'roadPane',
            color: isPrimary ? '#dfd2a9' : '#94a3b8',
            weight: isPrimary ? 2.2 : 1.3,
            dashArray: rd.kind === 'forest_trail' ? '4,4' : null,
            opacity: 0.85,
          })
            .bindTooltip(rd.name, { sticky: true })
            .addTo(vectorGroup);
        });
      }
      (currentScenario.landmarks || []).forEach((lm, idx) => {
        const label = lm.name.split(' (')[0];
        addGeoLabel(lm.lat, lm.lon, label, { kind: 'place', priority: idx < 2 ? 1 : 2, minZoom: 11.5 });
        const col = lm.type === 'fire_prone_zone' ? '#f59e0b' : lm.type === 'water' ? '#38bdf8' : '#cbd5e1';
        L.circleMarker([lm.lat, lm.lon], {
          radius: 3,
          color: col,
          weight: 1.4,
          fillColor: '#0b0f14',
          fillOpacity: 0.9,
        })
          .bindTooltip(`${lm.name} (${lm.type.replace(/_/g, ' ')})`)
          .addTo(vectorGroup);
      });
    }

    // Synthetic pre-mission fire-prone profile circles (Intelligence / Planning interactive view only)
    (interactiveBbox ? currentScenario.synthetic_fire_profile || [] : []).forEach((fp) => {
      L.circle([fp.lat, fp.lon], {
        pane: 'sectorPane',
        radius: 340,
        color: '#ef4444',
        weight: 1.2,
        dashArray: '4,3',
        fillColor: '#dc2626',
        fillOpacity: 0.14,
      })
        .bindTooltip(`Synthetic Risk Profile · ${fp.label}`, { sticky: true })
        .addTo(vectorGroup);
    });

    // The scenario's route origin differs from the engine's charging pads.
    if (interactiveBbox && currentScenario.base_coordinates?.length === 2) {
      lastBaseGeo = { lat: currentScenario.base_coordinates[0], lon: currentScenario.base_coordinates[1] };
      L.marker(currentScenario.base_coordinates, {
        icon: L.divIcon({
          className: 'aeris-base-icon',
          iconSize: [44, 44],
          iconAnchor: [22, 22],
          html: buildBaseMarkerHtml('STAGING'),
        }),
      })
        .bindTooltip('Simulated ground route origin', { direction: 'top' })
        .addTo(vectorGroup);
    }

    requestAnimationFrame(deconflictLabels);
  }

  async function setScenario(scenario, bbox) {
    currentScenario = scenario;
    if (bbox) currentBbox = { ...bbox };
    if (scenario?.id === 'uttarakhand_nainital_2024' && !osmGeoJson) {
      osmGeoJson = await loadNainitalOsmGeoJson();
    }
    applyBasemapLayers();
    if (currentBbox) {
      renderBboxOverlay();
      fitArea();
    }
    requestAnimationFrame(deconflictLabels);
  }

  function renderBboxOverlay() {
    bboxGroup.clearLayers();
    if (!currentBbox) return;
    const b = [
      [currentBbox.south, currentBbox.west],
      [currentBbox.north, currentBbox.east],
    ];
    L.rectangle(b, {
      interactive: false,
      pane: 'sectorPane',
      color: '#22d3ee',
      weight: 1.5,
      opacity: 0.92,
      fillColor: '#06b6d4',
      fillOpacity: 0.035,
    }).addTo(bboxGroup);

    // Compact search-area pill anchored at bottom-left interior corner (never overlaps top-left BASE)
    const midLatRad = (((currentBbox.north + currentBbox.south) / 2) * Math.PI) / 180;
    const hKm = Math.abs(currentBbox.north - currentBbox.south) * 111.32;
    const wKm = Math.abs(currentBbox.east - currentBbox.west) * 111.32 * Math.max(0.1, Math.cos(midLatRad));
    L.marker([currentBbox.south, currentBbox.west], {
      interactive: false,
      pane: 'labelPane',
      icon: L.divIcon({
        className: 'aeris-bbox-tag-wrap',
        iconSize: [1, 1],
        iconAnchor: [0, 0],
        html: `<div class="aeris-bbox-tag">SEARCH AREA · ${wKm.toFixed(1)}×${hKm.toFixed(1)} km</div>`,
      }),
    }).addTo(bboxGroup);

    if (interactiveBbox) {
      const centerLat = (currentBbox.south + currentBbox.north) / 2;
      const centerLon = (currentBbox.west + currentBbox.east) / 2;
      const halfLat = (currentBbox.north - currentBbox.south) / 2;
      const halfLon = (currentBbox.east - currentBbox.west) / 2;

      const handle = L.marker([centerLat, centerLon], {
        draggable: true,
        title: 'Drag to reposition mission search boundary',
      }).addTo(bboxGroup);
      handle.bindTooltip('Drag center pin to reposition search box', { direction: 'top' });
      handle.on('dragend', () => {
        const ll = handle.getLatLng();
        currentBbox = {
          south: Number((ll.lat - halfLat).toFixed(6)),
          north: Number((ll.lat + halfLat).toFixed(6)),
          west: Number((ll.lng - halfLon).toFixed(6)),
          east: Number((ll.lng + halfLon).toFixed(6)),
        };
        renderBboxOverlay();
        onBboxChange?.({ ...currentBbox });
      });
    }
  }

  function setBbox(bbox, { fit = false } = {}) {
    if (!bbox) return;
    currentBbox = { ...bbox };
    renderBboxOverlay();
    if (fit) fitArea();
  }

  let sectorSignature;
  function drawSectors(world, bbox) {
    sectorGroup.clearLayers();
    const cells = Object.values(world.sectors || {});
    const dLat = (bbox.north - bbox.south) / (1 + Math.max(0, ...cells.map((s) => s.row)));
    const dLon = (bbox.east - bbox.west) / (1 + Math.max(0, ...cells.map((s) => s.col)));
    const sectors = world.sectors || {};
    const gtHazards = world.ground_truth_hazards || {};

    Object.values(sectors).forEach((s) => {
      const r = s.row;
      const c = s.col;
      const sNorth = bbox.north - r * dLat;
      const sSouth = bbox.north - (r + 1) * dLat;
      const sWest = bbox.west + c * dLon;
      const sEast = bbox.west + (c + 1) * dLon;
      const hz = s.discovered ? s.hazard : gtHazards[s.id] || 'clear';

      let color = 'rgba(148, 163, 184, 0.20)';
      let weight = 0.7;
      let fillColor = 'transparent';
      let fillOpacity = 0;
      let dashArray = null;

      if (hz === 'fire') {
        color = '#ef4444';
        weight = 1.4;
        fillColor = '#dc2626';
        fillOpacity = s.thermal_scanned ? 0.34 : 0.25;
      } else if (hz === 'smoke') {
        color = '#f59e0b';
        weight = 1.15;
        fillColor = '#d97706';
        fillOpacity = 0.21;
        dashArray = '4,3';
      } else if (s.thermal_scanned) {
        color = '#22c55e';
        weight = 0.9;
        fillColor = '#15803d';
        fillOpacity = 0.19;
      } else if (s.assigned_to) {
        color = '#22d3ee';
        weight = 1.25;
        fillColor = '#0891b2';
        fillOpacity = 0.1;
      }

      L.rectangle(
        [
          [sSouth, sWest],
          [sNorth, sEast],
        ],
        {
          interactive: false,
          pane: 'sectorPane',
          color,
          weight,
          dashArray,
          fillColor,
          fillOpacity,
        }
      ).addTo(sectorGroup);

      if (hz === 'fire' || hz === 'smoke') {
        L.marker([(sNorth + sSouth) / 2, (sWest + sEast) / 2], {
          interactive: false,
          pane: 'sectorPane',
          icon: L.divIcon({
            className: 'aeris-hazard-sym-icon',
            iconSize: [20, 20],
            iconAnchor: [10, 10],
            html: buildHazardSectorSymbolHtml(hz),
          }),
        }).addTo(sectorGroup);
      }
    });
  }

  function unwrapAngle(prevDeg, targetDeg) {
    if (typeof prevDeg !== 'number' || Number.isNaN(prevDeg)) return targetDeg;
    const diff = (((targetDeg - prevDeg) % 360) + 540) % 360 - 180;
    return prevDeg + diff;
  }

  let incidentSignature = '', displayedRoute;
  function updateOperational({ world, fleetVisuals, route, selectedDroneId }) {
    if (!world || !world.geospatial?.bbox) return;
    if (latest?.world.mission_epoch !== world.mission_epoch) {
      // Clear hidden workspaces too, before their next resize or redraw.
      droneEntries.forEach(({marker}) => droneGroup.removeLayer(marker));
      droneEntries.clear();
      [incidentGroup, routeGroup, trailGroup, sectorGroup].forEach(group => group.clearLayers());
      incidentSignature = sectorSignature = '';
      displayedRoute = null;
    }
    latest = { world, fleetVisuals, route, selectedDroneId };
    if (!el.clientWidth || !el.clientHeight) return;
    const bbox = world.geospatial.bbox;
    if (!currentBbox || Object.keys(bbox).some((k) => currentBbox[k] !== bbox[k])) {
      setBbox(bbox, { fit: true });
    }

    const signature = JSON.stringify([
      bbox,
      world.ground_truth_hazards,
      Object.values(world.sectors || {}).map((s) => [s.id, s.thermal_scanned, s.assigned_to, s.discovered, s.hazard]),
    ]);
    if (signature !== sectorSignature) {
      drawSectors(world, bbox);
      sectorSignature = signature;
    }

    const sectors = world.sectors || {};
    const drones = world.drones || {};
    const base = world.geospatial.base_geo;

    // 1. Emergency Base Helipad Marker
    if (base) {
      const baseChanged = !lastBaseGeo || lastBaseGeo.lat !== base.lat || lastBaseGeo.lon !== base.lon;
      lastBaseGeo = { lat: base.lat, lon: base.lon };
      if (!baseMarker) {
        baseMarker = L.marker([base.lat, base.lon], {
          zIndexOffset: 200,
          icon: L.divIcon({
            className: 'aeris-base-icon',
            iconSize: [44, 44],
            iconAnchor: [22, 22],
            html: buildBaseMarkerHtml('BASE'),
          }),
        })
          .bindTooltip('Emergency Operations Base & Charging Pads (Simulated)', { direction: 'top' })
          .addTo(droneGroup);
      } else {
        baseMarker.setLatLng([base.lat, base.lon]);
      }
      if (baseChanged) requestAnimationFrame(deconflictLabels);
    }

    // Remove drones no longer in fleet (e.g., on reset)
    for (const [did, entry] of droneEntries.entries()) {
      if (!drones[did]) {
        droneGroup.removeLayer(entry.marker);
        droneEntries.delete(did);
      }
    }

    trailGroup.clearLayers();

    // 2. Persistent Rotating Quadcopter Markers + Fading Trails + Planned Vectors
    Object.values(drones).forEach((d) => {
      if (!d.geo) return;
      const idx = droneIndexFromId(d.id);
      const col = fleetColor(idx);
      const isOffline = d.status === 'offline';
      const isSelected = selectedDroneId && d.id === selectedDroneId;

      const fv = fleetVisuals?.[d.id];
      if (fv?.trail?.length > 1) {
        const latlngs = fv.trail.map((pt) => [
          bbox.north - (pt.z / (world.grid_size || 200)) * (bbox.north - bbox.south),
          bbox.west + (pt.x / (world.grid_size || 200)) * (bbox.east - bbox.west),
        ]);
        const bands = 4;
        const opacities = isOffline ? [0.08, 0.12, 0.18, 0.24] : [0.16, 0.30, 0.48, 0.72];
        const n = latlngs.length;
        for (let b = 0; b < bands; b++) {
          const i0 = Math.floor((b * (n - 1)) / bands);
          const i1 = Math.floor(((b + 1) * (n - 1)) / bands);
          if (i1 > i0) {
            L.polyline(latlngs.slice(i0, i1 + 1), {
              interactive: false,
              pane: 'trailPane',
              color: isOffline ? '#64748b' : col,
              weight: 2.0,
              opacity: opacities[b],
            }).addTo(trailGroup);
          }
        }
      }

      if (!isOffline && d.target_sector) {
        let tgtLatLon = null;
        if (d.target_sector === '__RECALL__' && base) {
          tgtLatLon = [base.lat, base.lon];
        } else if (sectors[d.target_sector]?.center) {
          const [cx, cz] = sectors[d.target_sector].center;
          tgtLatLon = [
            bbox.north - (cz / (world.grid_size || 200)) * (bbox.north - bbox.south),
            bbox.west + (cx / (world.grid_size || 200)) * (bbox.east - bbox.west),
          ];
        }
        if (tgtLatLon) {
          const isRtb = d.target_sector === '__RECALL__';
          const vecCol = isRtb ? '#f59e0b' : col;
          L.polyline([[d.geo.lat, d.geo.lon], tgtLatLon], {
            interactive: false,
            pane: 'trailPane',
            color: vecCol,
            weight: 1.5,
            dashArray: '5,5',
            opacity: 0.85,
          }).addTo(trailGroup);
          L.circleMarker(tgtLatLon, {
            interactive: false,
            pane: 'trailPane',
            radius: 3.5,
            color: vecCol,
            weight: 1.5,
            fillColor: '#0b0f14',
            fillOpacity: 0.9,
          }).addTo(trailGroup);
        }
      }

      const rawDeg = typeof d.heading_rad === 'number' ? 180 - (d.heading_rad * 180) / Math.PI : 0;
      const stateKind = isOffline
        ? 'offline'
        : d.status === 'charging'
          ? 'charging'
          : d.status === 'scanning'
            ? 'scanning'
            : d.returning_to_base || d.target_sector === '__RECALL__'
              ? 'returning'
              : 'searching';
      const statusText = shortStatusLabel(d);
      const labelText = formatDroneId(d.id);
      const batNum = typeof d.battery === 'number' ? Math.round(d.battery) : 100;
      const visualSig = `${labelText}:${batNum}:${statusText}:${stateKind}:${!!isSelected}:${col}`;

      let entry = droneEntries.get(d.id);
      if (!entry) {
        const html = buildQuadcopterHtml({
          label: labelText,
          battery: batNum,
          statusText,
          colorHex: col,
          stateKind,
          isSelected,
          deg: rawDeg,
        });
        const marker = L.marker([d.geo.lat, d.geo.lon], {
          zIndexOffset: isSelected ? 600 : 400,
          icon: L.divIcon({
            className: 'aeris-uav-icon',
            iconSize: [52, 52],
            iconAnchor: [26, 26],
            html,
          }),
        }).addTo(droneGroup);
        marker.on('click', () => onSelectDrone?.(d.id));
        entry = { marker, deg: rawDeg, sig: visualSig };
        droneEntries.set(d.id, entry);
      } else {
        entry.deg = unwrapAngle(entry.deg, rawDeg);
        entry.marker.setLatLng([d.geo.lat, d.geo.lon]);
        entry.marker.setZIndexOffset(isSelected ? 600 : 400);
        const iconEl = entry.marker.getElement();
        if (entry.sig !== visualSig || !iconEl) {
          entry.sig = visualSig;
          entry.marker.setIcon(
            L.divIcon({
              className: 'aeris-uav-icon',
              iconSize: [52, 52],
              iconAnchor: [26, 26],
              html: buildQuadcopterHtml({
                label: labelText,
                battery: batNum,
                statusText,
                colorHex: col,
                stateKind,
                isSelected,
                deg: entry.deg,
              }),
            })
          );
        } else {
          const rotEl = iconEl.querySelector('.aeris-uav-rotator');
          if (rotEl) rotEl.style.transform = `rotate(${entry.deg.toFixed(1)}deg)`;
        }
      }
    });

    positionAircraftLabels(selectedDroneId);

    // 3. Confirmed Incident Records ONLY (Human-shaped GIS markers; never reveal undiscovered survivors)
    const contacts = JSON.stringify([world.mission_epoch, (world.incidents || []).map(i =>
      [i.incident_id, i.priority, i.workflow_status, i.acknowledged, i.geo_coordinates])]);
    if (contacts !== incidentSignature) {
      incidentSignature = contacts;
      incidentGroup.clearLayers();
      (world.incidents || []).forEach((inc) => {
        if (!inc.geo_coordinates) return;
        const mk = L.marker([inc.geo_coordinates.lat, inc.geo_coordinates.lon], {
          zIndexOffset: 500,
          icon: L.divIcon({
            className: 'aeris-survivor-icon',
            iconSize: [34, 42],
            iconAnchor: [17, 20],
            html: buildSurvivorMarkerHtml(inc),
          }),
        }).addTo(incidentGroup);
        mk.bindTooltip(
          `${inc.incident_id} (${inc.priority}) · ${inc.detecting_drone_label} · ${inc.workflow_status.replace(/_/g, ' ')}`,
          { direction: 'top' }
        );
        mk.on('click', () => onSelectIncident?.(inc.incident_id));
      });

    }

    // 4. Dijkstra ground route overlay
    if (displayedRoute === route) return;
    displayedRoute = route;
    routeGroup.clearLayers();
    if (route?.available && route.route_points?.length > 1) {
      L.polyline(route.route_points, {
        pane: 'trailPane',
        color: '#38bdf8',
        weight: 3.5,
        dashArray: '6,4',
        opacity: 0.92,
      })
        .bindTooltip(`Schematic ground route (${route.road_distance_km} km road + ${route.off_road_approach_km} km approach)`, { sticky: true })
        .addTo(routeGroup);
    }
  }

  // Fit telemetry around nearby aircraft without displacing the map coordinates.
  function positionAircraftLabels(selectedId) {
    const size = map.getSize();
    const fleet = [...droneEntries].map(([id, {marker}]) => ({
      id, point: map.latLngToContainerPoint(marker.getLatLng()),
      label: marker.getElement()?.querySelector('.aeris-uav-label'),
    }));
    const reserved = fleet.map(({point: {x,y}}) => ({x0:x-15, x1:x+15, y0:y-15, y1:y+15}));
    fleet.sort((a,b) => Number(b.id === selectedId) - Number(a.id === selectedId));
    for (const {id, point: {x,y}, label} of fleet) {
      if (!label) continue;
      const offsets = [[0,29],[0,-29],[78,0],[-78,0],[62,30],[-62,30]];
      let position = null;
      for (const [dx,dy] of offsets) {
        const box = {x0:x+dx-57, x1:x+dx+57, y0:y+dy-10, y1:y+dy+10};
        if (box.x0 < 0 || box.y0 < 0 || box.x1 > size.x || box.y1 > size.y) continue;
        if (reserved.some(r => boxesOverlap(box,r,1))) continue;
        reserved.push(box);
        position = [dx,dy];
        break;
      }
      // In a cluster at base, retain the selected label and all physical icons.
      label.style.visibility = (position || id === selectedId) ? 'visible' : 'hidden';
      const [dx,dy] = position || offsets[0];
      label.style.transform = `translate(calc(-50% + ${dx}px),calc(-50% + ${dy}px))`;
    }
  }
  map.on('zoomend moveend', () => positionAircraftLabels(latest?.selectedDroneId));

  function focusLatLon(lat, lon, zoom = 15) {
    fitted = false;
    map.setView([lat, lon], zoom);
  }

  return {
    map,
    setScenario,
    setBbox,
    updateOperational,
    setOnlineBasemap,
    setBasemapMode,
    focusLatLon,
    invalidateSize: resize,
  };
}
