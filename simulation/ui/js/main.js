import * as THREE from 'three';
import { apiClient, createStateStream, getApiBase } from './api.js';
import { initState } from './state.js';
import { buildScene } from './scene.js';
import { initEnvironment } from './environment.js';
import { buildDroneVisual } from './drones.js';
import { initLogs } from './logs.js';
import { initHud } from './hud.js';
import { createGeoMap } from './geomap.js';
import { initCoordination } from './coordination.js';
import { initAnalytics } from './analytics.js';
import {
  DRONE_FLY_HEIGHT,
  clamp,
  droneIndexFromId,
  fleetColor,
  formatDroneId,
  formatDuration,
  getTerrainHeight,
} from './utils.js';

(async function bootstrap() {
  const SETTINGS = await (window.fetchSettings ? window.fetchSettings().catch(() => ({})) : Promise.resolve({}));
  const state = initState(SETTINGS);

  const simHost = document.getElementById('sim-3d-host');
  const { scene, renderer, cam, controls, applyQuality, applyLighting, setThermalScene } = buildScene(state);
  if (simHost && renderer.domElement) {
    simHost.appendChild(renderer.domElement);
  }
  const env = initEnvironment(state, scene);

  function resizeRendererToHost() {
    if (!simHost?.clientWidth || !simHost.clientHeight) return;
    const w = Math.max(200, simHost.clientWidth || window.innerWidth);
    const h = Math.max(200, simHost.clientHeight || window.innerHeight);
    cam.aspect = w / h;
    cam.updateProjectionMatrix();
    renderer.setSize(w, h);
  }
  new ResizeObserver(resizeRendererToHost).observe(simHost);

  // ─── TOAST NOTIFICATIONS ───
  let toastTimeout = null;
  function showToast(msg, tone = 'info') {
    const el = document.getElementById('event-toast');
    if (!el) return;
    el.textContent = msg;
    el.className = `event-toast show tone-${tone}`;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.remove('show'), 3600);
  }

  window.addEventListener('command-error', e => showToast(e.detail, 'danger'));

  function selectedDroneId() {
    if (!state.droneOrder.length) return null;
    return state.droneOrder[clamp(state.activeDroneIdx, 0, state.droneOrder.length - 1)];
  }

  function highlightedMapDroneId() {
    if (state.selectedMapDroneId && state.droneOrder.includes(state.selectedMapDroneId)) {
      return state.selectedMapDroneId;
    }
    if (['follow', 'drone_cam', 'thermal'].includes(state.cameraMode)) {
      return selectedDroneId();
    }
    return null;
  }

  // ─── LEAFLET GIS MAPS (3 WORKSPACE INSTANCES) ───
  function syncBasemapAll(mode, sourceMap) {
    const chk = document.getElementById('chk-online-basemap');
    if (chk) chk.checked = mode === 'street';
    [intelMap, liveMap, coordMap].forEach((m) => {
      if (m && m !== sourceMap) m.setBasemapMode(mode);
    });
  }

  const intelMap = createGeoMap('map-intel', {
    interactiveBbox: true,
    legendDefaultOpen: true,
    onBasemapChange: (mode) => syncBasemapAll(mode, intelMap),
    onBboxChange: (bbox) => {
      state.selectedBbox = bbox;
      renderPlanningEstimates();
      renderIntelMeta();
      apiClient.setGeospatialContext({ scenario_id: state.selectedScenarioId, bbox });
    },
  });

  const liveMap = createGeoMap('map-live', {
    interactiveBbox: false,
    legendDefaultOpen: false,
    onBasemapChange: (mode) => syncBasemapAll(mode, liveMap),
    onSelectDrone: (did) => focusDrone(did),
    onSelectIncident: (incId) => {
      state.selectedIncidentId = incId;
      state.activeRoute = null;
      coordination.invalidateCoordination();
      switchWorkspace('coordination');
    },
  });

  const coordMap = createGeoMap('map-coord', {
    interactiveBbox: false,
    legendDefaultOpen: false,
    onBasemapChange: (mode) => syncBasemapAll(mode, coordMap),
    onSelectIncident: (incId) => {
      state.selectedIncidentId = incId;
      state.activeRoute = null;
      coordination.invalidateCoordination();
    },
  });

  // ─── WORKSPACE NAVIGATION ───
  let lastGuide;
  function showStep() {
    const ws = state.activeWorkspace;
    const detected = state.incidents.length > 0;
    const key = [ws, detected, state.missionStatus].join();
    if (key === lastGuide) return;
    lastGuide = key;
    const step = { intelligence:0, planning:1, operations:detected ? 3 : 2, coordination:4, analytics:5 }[ws];
    document.querySelectorAll('#steps span').forEach((el,i) => el.classList.toggle('current', i === step));
    document.getElementById('guide').textContent = {
      intelligence:'Drag the pin to set the search area, then continue to Planning.',
      planning:'Choose the fleet and objective, review feasibility, then launch.',
      operations:state.missionStatus === 'waiting' ? 'Launch a mission in Planning to start thermal scans.' :
        detected ? 'Select a survivor marker to review its incident.' : 'Follow the fleet or simulate a failure to test coordination.',
      coordination:'Select a detection, check its priority and acknowledge it.',
      analytics:'Run paired trials to compare both strategies on identical seeds.'
    }[ws];
  }

  function switchWorkspace(ws) {
    state.activeWorkspace = ws;
    document.querySelectorAll('.ws-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ws === ws);
    });
    document.querySelectorAll('.workspace-view').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `ws-${ws}`);
    });
    document.getElementById('drone-labels-layer').hidden = ws !== 'operations' || state.liveViewMode === 'map';
    showStep();
    requestAnimationFrame(() => {
      if (state.activeWorkspace !== ws) return;
      ({ intelligence: intelMap, operations: liveMap, coordination: coordMap })[ws]?.invalidateSize();
      resizeRendererToHost();
    });

    if (ws === 'analytics') {
      refreshExperimentStatus();
      refreshReplay();
    } else if (ws === 'planning') {
      renderPlanningEstimates();
    }
  }

  function setLiveViewMode(mode) {
    state.liveViewMode = mode;
    document.getElementById('drone-labels-layer').hidden = mode === 'map' || state.activeWorkspace !== 'operations';
    if (mode === 'map' && state.cameraMode !== 'overview') setCameraMode('overview');
    document.querySelectorAll('.view-mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === mode));
    const stage = document.getElementById('live-stage');
    if (stage) {
      stage.className = `live-stage mode-${mode}`;
    }
    setTimeout(() => {
      liveMap.invalidateSize();
      resizeRendererToHost();
    }, 50);
  }

  // ─── CAMERA MODES & THERMAL SENSOR HUD ───
  function updateCameraButtons() {
    document.querySelectorAll('.cam-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cam === state.cameraMode);
    });
    const thermalOverlay = document.getElementById('thermal-hud');
    if (thermalOverlay) {
      const showTh = state.cameraMode === 'thermal' && state.activeWorkspace === 'operations';
      thermalOverlay.style.display = showTh ? 'flex' : 'none';
      if (showTh) {
        const did = selectedDroneId();
        const d = did ? state.fleetVisuals[did]?.serverData : null;
        const contactsInRange = (state.thermalContacts || []).length;
        const lastInc = state.incidents[state.incidents.length - 1];
        document.getElementById('th-drone-id').textContent = did ? `${formatDroneId(did)} · ${d?.operational_status || 'Ready'}` : 'NO UAV';
        document.getElementById('th-range').textContent = `${Math.round((state.SETTINGS.thermal_scan_radius || 12) * 2.2)}u / FOV 72°`;
        document.getElementById('th-contacts').textContent = `${contactsInRange} in range (${state.metrics.survivors_found} confirmed)`;
        document.getElementById('th-last-ts').textContent = lastInc ? `T+${formatDuration(lastInc.detected_at_elapsed)} (${lastInc.incident_id})` : 'None';
        document.getElementById('th-scan-st').textContent = d?.status === 'scanning' ? `SCANNING ${d.scan_sector_id || ''}` : (d?.target_sector || 'STANDBY');
      }
    }
    const selRow = document.getElementById('selected-drone-banner');
    if (selRow) {
      const did = selectedDroneId();
      const showSel = did && ['follow', 'drone_cam'].includes(state.cameraMode) && state.activeWorkspace === 'operations';
      selRow.style.display = showSel ? 'flex' : 'none';
      if (showSel) {
        const d = state.fleetVisuals[did]?.serverData || {};
        selRow.querySelector('.sd-name').textContent = `${formatDroneId(did)} · ${d.operational_status || 'Ready'}`;
        selRow.querySelector('.sd-meta').textContent = `BAT ${(d.battery ?? 100).toFixed(0)}% · ${d.current_task || 'Standby'}`;
      }
    }
  }

  function setCameraMode(mode, droneId = null) {
    if (state.liveViewMode === 'map' && mode !== 'overview') setLiveViewMode(mode === 'thermal' ? 'sim3d' : 'split');
    const prevThermal = state.cameraMode === 'thermal';
    state.cameraMode = mode;
    if (droneId && state.droneOrder.includes(droneId)) {
      state.selectedMapDroneId = droneId;
      state.activeDroneIdx = state.droneOrder.indexOf(droneId);
    } else if (state.activeDroneIdx >= state.droneOrder.length) {
      state.activeDroneIdx = 0;
    }

    const isThermal = mode === 'thermal';
    if (prevThermal !== isThermal) {
      setThermalScene(isThermal);
      env.setThermalMode(isThermal);
      Object.values(state.fleetVisuals).forEach((fv) => fv.visual.setThermalMode(isThermal));
    }

    if (mode === 'overview') {
      controls.enabled = true;
      cam.position.set(105, 118, -32);
      controls.target.set(state.GRID / 2, 2, state.GRID / 2);
      Object.values(state.fleetVisuals).forEach((fv) => (fv.lastCamFollow = null));
    } else if (mode === 'tactical') {
      controls.enabled = true;
      cam.position.set(state.GRID / 2, 232, state.GRID / 2 + 12);
      controls.target.set(state.GRID / 2, 0, state.GRID / 2);
      Object.values(state.fleetVisuals).forEach((fv) => (fv.lastCamFollow = null));
    } else if (mode === 'follow') {
      controls.enabled = true;
      const did = selectedDroneId();
      const fv = did ? state.fleetVisuals[did] : null;
      if (fv) fv.lastCamFollow = null;
    } else if (mode === 'drone_cam' || mode === 'thermal') {
      controls.enabled = false;
    }
    updateCameraButtons();
  }

  function focusDrone(droneId) {
    if (!state.droneOrder.includes(droneId)) return;
    state.selectedMapDroneId = droneId;
    if (state.liveViewMode === 'map') {
      state.activeDroneIdx = state.droneOrder.indexOf(droneId);
      updateHud();
      liveMap.updateOperational({ world:state.world, fleetVisuals:state.fleetVisuals, selectedDroneId:droneId });
      return;
    }
    const targetMode = ['drone_cam', 'thermal'].includes(state.cameraMode) ? state.cameraMode : 'follow';
    setCameraMode(targetMode, droneId);
    if (state.world) {
      liveMap.updateOperational({ world: state.world, fleetVisuals: state.fleetVisuals, route: null, selectedDroneId: highlightedMapDroneId() });
    }
  }

  // ─── MODULE INITIALIZATION ───
  const { renderLogs, invalidateLogs } = initLogs(state);

  const { updateHud } = initHud(state, {
    onFocusDrone: (did) => focusDrone(did),
    onRecallDrone: async (did) => {
      const r = await apiClient.recallDrone(did);
      if (r.ok) showToast(`${formatDroneId(did)} recalled to base`, 'warn');
    },
    onFailDrone: async (did) => {
      const r = await apiClient.simulateFailure(did);
      if (r.ok) showToast(`${formatDroneId(did)} simulated failure — reassigning sectors`, 'danger');
    },
    onLowBattery: async (did) => {
      const r = await apiClient.triggerLowBattery(did, 14);
      if (r.ok) showToast(`${formatDroneId(did)} low battery triggered (14%)`, 'warn');
    },
  });

  const coordination = initCoordination(state, {
    onAcknowledge: async (incId) => {
      const r = await apiClient.updateIncident(incId, { acknowledged: true });
      if (r.ok) {
        const s = await apiClient.getState();
        if (s.ok) applyWorldState(s.json);
        showToast(`Incident ${incId} acknowledged`, 'success');
      }
    },
    onUpdateStatus: async (incId, workflow_status) => {
      const r = await apiClient.updateIncident(incId, { workflow_status });
      if (r.ok) {
        const s = await apiClient.getState();
        if (s.ok) applyWorldState(s.json);
      }
    },
    onAddNote: async (incId, note) => {
      const r = await apiClient.updateIncident(incId, { note });
      if (r.ok) {
        const s = await apiClient.getState();
        if (s.ok) applyWorldState(s.json);
      }
    },
    onFocusIncident: (inc) => {
      if (inc?.geo_coordinates) {
        coordMap.focusLatLon(inc.geo_coordinates.lat, inc.geo_coordinates.lon, 15);
      }
    },
    onInspectRoute: async (inc) => {
      if (!inc?.geo_coordinates) return;
      const epoch = state.world.mission_epoch;
      const r = await apiClient.computeRoute({
        scenario_id: state.selectedScenarioId,
        lat: inc.geo_coordinates.lat,
        lon: inc.geo_coordinates.lon,
      });
      if (r.ok && r.json) {
        if (epoch !== state.world.mission_epoch || inc.incident_id !== state.selectedIncidentId) return;
        state.activeRoute = r.json;
        if (r.json.available && r.json.route_points?.length) {
          coordMap.map.fitBounds(r.json.route_points, {padding:[26,65], maxZoom:16, animate:false});
        }
        coordination.invalidateCoordination();
        if (state.world) {
          coordMap.updateOperational({ world: state.world, fleetVisuals: state.fleetVisuals, route: state.activeRoute });
        }
      }
    },
  });

  const analytics = initAnalytics(state, {
    onRunExperiment: async (cfg) => {
      const runButton = document.getElementById('btn-run-experiment');
      runButton.disabled = true;
      const r = await apiClient.runExperiment(cfg);
      if (!r.ok) runButton.disabled = false;
      if (r.ok) {
        showToast(r.json.status === 'already_running' ? 'Trials already in progress' : 'Paired trials started', 'info');
        await refreshExperimentStatus();
        pollExperiment();
      }
    },
    onRefreshReplay: () => refreshReplay(),
  });

  async function refreshExperimentStatus() {
    const r = await apiClient.getExperimentStatus().catch(() => null);
    if (r?.ok && r.json) {
      state.experimentStatus = r.json;
      analytics.renderAnalytics();
    }
  }

  let expPollTimer = null;
  function pollExperiment() {
    clearInterval(expPollTimer);
    expPollTimer = setInterval(async () => {
      await refreshExperimentStatus();
      if (state.experimentStatus && !state.experimentStatus.running) {
        clearInterval(expPollTimer);
        if (state.experimentStatus.latest_result) {
          showToast('Strategy A vs B comparison complete', 'success');
        }
      }
    }, 600);
  }

  async function refreshReplay() {
    const r = await apiClient.getReplay().catch(() => null);
    if (r?.ok && r.json?.mission_id === state.missionId) {
      state.replayData = r.json;
      state.replayIndex = Math.max(0, (r.json.frames || []).length - 1);
      analytics.renderAnalytics();
    }
  }

  // ─── SCENARIO METADATA & MISSION PLANNING LOGIC ───
  function currentScenario() {
    return state.scenarios.find((s) => s.id === state.selectedScenarioId) || state.scenarios[0] || null;
  }

  function renderIntelMeta() {
    const sc = currentScenario();
    const box = document.getElementById('intel-details');
    if (!box || !sc) return;
    const b = state.selectedBbox || sc.default_bbox;
    const latKm = ((b.north - b.south) * 111.32).toFixed(2);
    const lonKm = ((b.east - b.west) * 111.32 * Math.cos(((b.north + b.south) / 2) * (Math.PI / 180))).toFixed(2);
    const areaKm2 = (parseFloat(latKm) * parseFloat(lonKm)).toFixed(2);

    box.innerHTML = `
      <div class="intel-badge ${sc.designation === 'synthetic_training_scenario' ? 'syn' : 'hist'}">${sc.designation === 'synthetic_training_scenario' ? 'Synthetic training scenario' : 'Historical setting · simulated mission'}</div>
      <div class="intel-kv"><span>Region</span><b>${sc.region_name}</b></div>
      <div class="intel-kv"><span>Period</span><b>${sc.incident_date_range}</b></div>
      <div class="intel-kv"><span>Search area</span><b>${b.south.toFixed(3)}°N – ${b.north.toFixed(3)}°N, ${b.west.toFixed(3)}°E – ${b.east.toFixed(3)}°E (${areaKm2} km²)</b></div>
      <div class="intel-kv"><span>Terrain</span><p>${sc.terrain_summary}</p></div>
      <div class="intel-kv"><span>Scenario background</span><ul>${(sc.verified_facts || []).map((f) => `<li>${f}</li>`).join('')}</ul></div>
      <div class="intel-kv"><span>Sources (Retrieved ${sc.retrieval_date})</span><ul>${(sc.sources || []).map((s) => `<li>${s}</li>`).join('')}</ul></div>
      <div class="intel-kv warn-box"><span>Data &amp; Model Limitations</span><ul>${(sc.limitations || []).map((l) => `<li>${l}</li>`).join('')}</ul></div>
    `;
  }

  function getPlanningPayload() {
    return {
      scenario_id: state.selectedScenarioId,
      bbox: state.selectedBbox,
      active_drones: parseInt(document.getElementById('plan-drones')?.value || '5', 10),
      survivor_count: parseInt(document.getElementById('plan-survivors')?.value || '6', 10),
      initial_battery: parseFloat(document.getElementById('plan-battery')?.value || '100'),
      wind_speed_kmh: parseFloat(document.getElementById('plan-wind-speed')?.value || '32'),
      wind_angle_deg: parseFloat(document.getElementById('plan-wind-angle')?.value || '45'),
      strategy_mode: document.getElementById('plan-strategy')?.value || 'adaptive',
      goal: document.getElementById('plan-goal')?.value || 'scanAll',
      time_limit_seconds: parseInt(document.getElementById('plan-timelimit')?.value || '0', 10),
      hazard_intensity: document.getElementById('plan-hazard')?.value || 'medium',
      seed: document.getElementById('plan-seed')?.value ? parseInt(document.getElementById('plan-seed').value, 10) : null,
      use_scenario_profile: true,
    };
  }

  let estimateRequest = 0;
  function validPlan(report) {
    const limit = document.getElementById('plan-timelimit');
    limit.min = document.getElementById('plan-goal').value === 'timeBudget' ? '1' : '0';
    for (const field of document.querySelectorAll('.plan-form-grid input')) {
      field.required = field.id !== 'plan-seed';
      field.setCustomValidity(field.value && !Number.isSafeInteger(field.valueAsNumber) ? 'Enter a whole number within range.' : '');
      if (!(report ? field.reportValidity() : field.checkValidity())) return false;
    }
    return true;
  }

  async function renderPlanningEstimates() {
    const request = ++estimateRequest;
    const valid = validPlan(false);
    const estimate = document.getElementById('plan-estimates-box');
    const brief = document.getElementById('plan-commander-rec');
    if (!valid) {
      estimate.textContent = 'Check the highlighted values. A timed search needs a positive time limit.';
      brief.textContent = 'Correct the settings to refresh the brief.';
      return;
    }
    const payload = getPlanningPayload();
    const sumEl = document.getElementById('plan-region-summary');
    if (sumEl) {
      const sc = currentScenario();
      sumEl.textContent = sc?.region_name || 'Selected search area';
    }
    const r = await apiClient.commanderPreplan(payload).catch(() => null);
    if (request !== estimateRequest) return;
    if (!r?.ok || !r.json?.estimates) {
      estimate.textContent = 'Estimate unavailable. Check the server and select Recalculate.';
      brief.textContent = 'Waiting for an estimate.';
      return;
    }
    state.preplanData = r.json;
    const est = r.json.estimates;
    const estEl = document.getElementById('plan-estimates-box');
    if (estEl) {
      estEl.innerHTML = `
        <div class="est-grid">
          <div><span>Search Area</span><b>${est.area_km2} km²</b></div>
          <div><span>Grid Sectors</span><b>${est.sector_count} (${est.sector_approx_km})</b></div>
          <div><span>Est. Distance</span><b>${est.estimated_flight_distance_units} u</b></div>
          <div><span>Scan Workload</span><b>${est.estimated_scan_workload_sec}s total</b></div>
          <div><span>Est. Duration</span><b>~${est.estimated_mission_duration_sec}s</b></div>
          <div><span>Feasibility</span><b>${est.battery_feasibility}</b></div>
        </div>
        <div class="est-sub">Planning checks</div>
        <ul class="factor-list">${(est.constraints || []).map((c) => `<li>${c}</li>`).join('')}</ul>
        <div class="est-sub">Assumptions</div>
        <ul class="factor-list">${(est.assumptions || []).map((a) => `<li>${a}</li>`).join('')}</ul>
      `;
    }
    const recEl = document.getElementById('plan-commander-rec');
    if (recEl) {
      recEl.innerHTML = `
        <div class="rec-title">Rule-based estimate</div>
        <p>${r.json.recommended_strategy}</p>
        <div class="muted-note">The selected model can suggest priorities during adaptive flight. The coordinator assigns each sector.</div>
      `;
    }
  }

  // ─── AI MISSION COMMANDER LIVE PANEL ───
  let lastCmdSig = '';
  function renderCommanderPanel() {
    const box = document.getElementById('commander-panel-body');
    if (!box) return;
    const c = state.commander || {};
    if (state.missionStatus === 'waiting') {
      if (lastCmdSig !== 'waiting') box.textContent = 'After deployment, review model proposals, rule-based assignments and recovery events here.';
      lastCmdSig = 'waiting';
      return;
    }
    const events = state.timelineEvents;
    const failure = events.findLast(e => e.category === 'fleet' && e.severity === 'critical');
    const recovery = events.findLast(e => e.category === 'reassignment' && (!failure || e.id > failure.id));
    const plan = events.findLast(e => e.category === 'ai' && e.message.startsWith('AI Planner'));
    const operator = events.findLast(e => e.category === 'ai' && e.message.startsWith('Operator'));
    const action = events.findLast(e => e.decision || e.category === 'battery');
    const outcome = e => {
      const sector = state.world.sectors?.[e?.decision?.sector];
      return !sector ? '' : sector.thermal_scanned ? 'Thermal scan complete' :
        sector.assigned_to ? 'Assigned to ' + formatDroneId(sector.assigned_to) : 'Awaiting assignment';
    };
    const {last_evaluated_at, ...assessment} = c;
    const sig = JSON.stringify([assessment,failure,recovery,plan,operator,action,outcome(action),outcome(recovery)]);
    if (sig === lastCmdSig) return;
    lastCmdSig = sig;

    const concernsHtml = (c.immediate_concerns || []).length
      ? c.immediate_concerns.map((x) => `<li>${x}</li>`).join('')
      : '<li>No critical operational alerts at this time.</li>';

    const recsHtml = (c.recommendations || []).length
      ? c.recommendations
          .map((r) => {
            const st = r.status || 'pending';
            const actionsHtml =
              st === 'pending'
                ? `<div class="cmd-rec-actions">
                     <button class="dc-btn" data-cmd-act="approve" data-rec-id="${r.id}">Approve</button>
                     <button class="dc-btn danger" data-cmd-act="dismiss" data-rec-id="${r.id}">Dismiss</button>
                   </div>`
                : `<span class="cmd-rec-status st-${st}">${st.replace('_', ' ')}</span>`;
            return `
            <div class="cmd-rec-card">
              <div class="cmd-rec-hdr"><b>${r.title}</b>${actionsHtml}</div>
              <div class="cmd-rec-rat">${r.rationale}</div>
              <div class="cmd-rec-ev">Evidence: ${r.evidence}</div>
            </div>`;
          })
          .join('')
      : '<div class="empty-feed" style="padding:4px;">Review alerts here when hazards or battery levels change.</div>';

    box.innerHTML = `
      <div class="decisions"></div>
      <div class="cmd-assess"></div>
      <div class="cmd-sub">Immediate Concerns</div>
      <ul class="factor-list">${concernsHtml}</ul>
      <div class="cmd-sub">Rule-based recommendations</div>
      <div class="cmd-recs">${recsHtml}</div>
      <div class="cmd-sub">Uncertainties (${c.stale_responses_rejected || 0} stale rejected)</div>
      <ul class="factor-list">${(c.uncertainties || []).map((u) => `<li>${u}</li>`).join('')}</ul>
    `;
    // Assessments may contain model text. Never parse them as HTML.
    box.querySelector('.cmd-assess').textContent = c.assessment || 'Reviewing observations…';
    const cards = box.querySelector('.decisions');
    function card(title, lines, tone='') {
      const item = document.createElement('article');
      item.className = 'decision ' + tone;
      const heading = document.createElement('b');
      heading.textContent = title;
      item.append(heading);
      for (const line of lines.filter(Boolean)) {
        const row = document.createElement('p');
        row.textContent = line;
        item.append(row);
      }
      cards.append(item);
    }
    if (failure || recovery) card(recovery ? 'Task reassigned' : 'Aircraft offline',
      [failure?.message, recovery?.message, outcome(recovery), 'Deterministic coordination'], recovery ? 'ok' : 'warn');
    if (plan) card('Model proposal · T+' + formatDuration(plan.mission_time), [plan.message], 'proposal');
    if (action && action !== recovery) {
      const d = action.decision;
      card(d?.source || 'Battery event', [action.message, d?.observed,
        d?.reason && 'Reason · ' + d.reason.replaceAll('_',' '), outcome(action)]);
    }
    if (operator) card('Operator action', [operator.message]);
  }

  document.getElementById('commander-panel-body')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cmd-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-cmd-act');
    const recId = btn.getAttribute('data-rec-id');
    const r = act === 'approve' ? await apiClient.approveRecommendation(recId) : await apiClient.dismissRecommendation(recId);
    if (r.ok) {
      const s = await apiClient.getState();
      if (s.ok) applyWorldState(s.json);
      showToast(`Recommendation ${recId} ${act}d`, act === 'approve' ? 'success' : 'info');
    }
  });

  // ─── SYNC AUTHORITATIVE WORLD STATE ───
  let lastTimelineId = 0;
  let completionModalShown = false;

  function syncFleetVisuals(dronesMap) {
    const serverIds = Object.keys(dronesMap || {}).sort((a, b) => droneIndexFromId(a) - droneIndexFromId(b));
    state.droneOrder = serverIds;

    Object.keys(state.fleetVisuals).forEach((did) => {
      if (!dronesMap[did]) {
        state.fleetVisuals[did].visual.dispose();
        document.getElementById(`drone-label-${did}`)?.remove();
        delete state.fleetVisuals[did];
      }
    });

    serverIds.forEach((did) => {
      const sDrone = dronesMap[did];
      const idx = droneIndexFromId(did);
      const col = fleetColor(idx);
      const [sx, , sz] = sDrone.coordinates || [state.BASE.x, 5, state.BASE.z];
      const groundH = getTerrainHeight(sx, sz);
      const targetY = sDrone.status === 'charging'
        ? groundH + 0.95
        : sDrone.status === 'offline'
          ? groundH + 0.85
          : Math.max(DRONE_FLY_HEIGHT, groundH + 7.5);

      if (!state.fleetVisuals[did]) {
        const visual = buildDroneVisual({
          colorHex: col,
          scanRadius: state.SETTINGS.thermal_scan_radius || 12,
          pos: [sx, targetY, sz],
          flyHeight: targetY,
          scene,
        });
        if (state.cameraMode === 'thermal') visual.setThermalMode(true);

        const lbl = document.createElement('div');
        lbl.id = `drone-label-${did}`;
        lbl.className = 'drone-tag-3d';
        lbl.style.borderColor = col;
        lbl.addEventListener('click', () => focusDrone(did));
        document.getElementById('drone-labels-layer')?.appendChild(lbl);

        state.fleetVisuals[did] = {
          visual,
          labelEl: lbl,
          curPos: new THREE.Vector3(sx, targetY, sz),
          targetPos: new THREE.Vector3(sx, targetY, sz),
          heading: sDrone.heading_rad || 0,
          trail: [{ x: sx, z: sz }],
          lastCamFollow: null,
          serverData: sDrone,
        };
      } else {
        const fv = state.fleetVisuals[did];
        fv.targetPos.set(sx, targetY, sz);
        fv.serverData = sDrone;
        const lastPt = fv.trail[fv.trail.length - 1];
        if (!lastPt || Math.hypot(sx - lastPt.x, sz - lastPt.z) > 1.2) {
          fv.trail.push({ x: sx, z: sz });
          if (fv.trail.length > 90) fv.trail.shift();
        }
      }
    });

    if (state.activeDroneIdx >= state.droneOrder.length) state.activeDroneIdx = 0;
  }

  function applyWorldState(world) {
    if (!world) return;
    if (state.world?.mission_epoch !== world.mission_epoch) {
      Object.values(state.fleetVisuals).forEach(f => f.trail.length = 0);
      clearTimeout(toastTimeout);
      document.getElementById('event-toast')?.classList.remove('show');
      state.selectedMapDroneId = state.selectedIncidentId = state.activeRoute = null;
      state.activeDroneIdx = lastTimelineId = 0;
      state.replayData = null;
      lastCmdSig = '';
      invalidateLogs();
      if (state.activeWorkspace === 'analytics') analytics.renderAnalytics();
      if (world.mission_status === 'waiting' && state.exhibitionMode && exhibitionPhase !== 'analytics_done') exhibitionPhase = 'idle';
    }
    if (world.mission_status !== state.world?.mission_status) {
      for (const btn of document.querySelectorAll('#btn-pause,#scn-lowbat,#scn-fail,#scn-fire,#scn-wind')) {
        btn.disabled = world.mission_status !== 'active';
      }
    }
    state.world = world;
    state.missionId = world.mission_id || state.missionId;
    state.missionStatus = world.mission_status || 'waiting';
    state.paused = !!world.paused;
    state.wind = world.wind || state.wind;
    state.aiStatus = world.ai_status || state.aiStatus;
    state.commander = world.commander || state.commander;
    state.discoveredSurvivors = world.discovered_survivor_details || [];
    state.incidents = world.incidents || [];
    state.thermalContacts = world.thermal_contacts || [];
    state.timelineEvents = world.timeline_events || [];
    state.technicalLogs = world.technical_logs || [];

    const m = world.metrics || {};
    state.metrics = {
      coverage_pct: world.coverage_pct ?? 0,
      discovery_pct: world.discovery_pct ?? 0,
      sectors_scanned: world.sectors_scanned ?? 0,
      sectors_discovered: world.sectors_discovered ?? 0,
      sectors_total: world.total_scannable_sectors ?? 100,
      thermal_scanned: world.thermal_scanned ?? 0,
      survivors_found: world.found_survivors ?? 0,
      total_survivors: world.total_survivors ?? 0,
      elapsed: world.elapsed_seconds ?? 0,
      active_drones: m.active_drones ?? 0,
      total_drones: m.total_drones ?? 0,
      fleet_avg_battery: m.fleet_avg_battery ?? 0,
      fleet_min_battery: m.fleet_min_battery ?? 0,
      drone_failures: m.drone_failures ?? 0,
      completed_assignments: m.completed_assignments ?? 0,
      time_to_first_survivor: m.time_to_first_survivor ?? null,
      time_to_final_survivor: m.time_to_final_survivor ?? null,
      redundant_search_attempts: m.redundant_search_attempts ?? 0,
      reassigned_tasks: m.reassigned_tasks ?? 0,
      total_distance_travelled: m.total_distance_travelled ?? 0,
      total_energy_consumed: m.total_energy_consumed ?? 0,
    };

    state.timelineEvents.forEach((evt) => {
      if (evt.id > lastTimelineId) {
        lastTimelineId = evt.id;
        if (evt.category === 'survivor' || evt.severity === 'critical' || evt.category === 'reassignment') {
          showToast(evt.message, evt.severity === 'critical' ? 'danger' : evt.category === 'survivor' ? 'success' : 'info');
        }
      }
    });

    syncFleetVisuals(world.drones || {});
    env.syncFromWorld(world);

    liveMap.updateOperational({ world, fleetVisuals: state.fleetVisuals, route: null, selectedDroneId: highlightedMapDroneId() });
    coordMap.updateOperational({ world, fleetVisuals: state.fleetVisuals, route: state.activeRoute, selectedDroneId: highlightedMapDroneId() });

    const pauseBtn = document.getElementById('btn-pause');
    if (pauseBtn) {
      pauseBtn.textContent = state.paused ? '▶ Resume' : '⏸ Pause';
      pauseBtn.classList.toggle('active', state.paused);
    }

    const modal = document.getElementById('completion-modal');
    if (world.mission_complete && !completionModalShown) {
      completionModalShown = true;
      if (modal && !state.exhibitionMode) {
        document.getElementById('modal-title').textContent =
          state.missionStatus === 'success' ? 'Mission Complete' : `Mission Ended (${state.missionStatus})`;
        document.getElementById('modal-time').textContent = formatDuration(state.metrics.elapsed);
        document.getElementById('modal-coverage').textContent = `${state.metrics.coverage_pct}% (${state.metrics.thermal_scanned}/${state.metrics.sectors_total})`;
        document.getElementById('modal-survivors').textContent = `${state.metrics.survivors_found}/${state.metrics.total_survivors} detected`;
        document.getElementById('modal-distance').textContent = `${state.metrics.total_distance_travelled} u`;
        modal.style.display = 'flex';
      }
    } else if (!world.mission_complete && completionModalShown) {
      completionModalShown = false;
      if (modal) modal.style.display = 'none';
    }

    showStep();
    updateHud();
    updateCameraButtons();
    renderCommanderPanel();
    coordination.renderCoordination();
    renderLogs();
  }

  // ─── MISSION & SCENARIO ACTIONS ───
  async function launchMission(overridePayload = null) {
    if (!overridePayload && !validPlan(true)) return;
    const deploy = document.getElementById('btn-plan-launch');
    if (deploy.disabled) return;
    deploy.disabled = true;
    const payload = overridePayload || getPlanningPayload();
    const resp = await apiClient.startMission(payload);
    deploy.disabled = false;
    if (resp.ok && resp.json?.world) {
      lastTimelineId = 0;
      completionModalShown = false;
      state.activeRoute = null;
      applyWorldState(resp.json.world);
      switchWorkspace('operations');
      showToast(`Mission ${resp.json.mission_id} active — ${resp.json.active_drones} UAVs deployed`, 'success');
    } else {
      showToast('Deployment failed. Review the settings and server connection.', 'danger');
    }
  }

  async function resetMission() {
    const resp = await apiClient.resetMission();
    if (resp.ok && resp.json?.world) {
      lastTimelineId = 0;
      completionModalShown = false;
      state.activeRoute = null;
      state.selectedIncidentId = null;
      state.selectedMapDroneId = null;
      document.getElementById('completion-modal').style.display = 'none';
      applyWorldState(resp.json.world);
      if (['follow', 'drone_cam', 'thermal'].includes(state.cameraMode)) {
        setCameraMode('overview');
      }
      showToast('Mission reset to standby', 'info');
    }
  }

  // ─── EIGHT-STAGE UNATTENDED EXHIBITION SEQUENCE ───
  let exhibitionTimer = null;
  let exhibitionPhase = 'idle';
  let exhibitionBusy = false;
  let exhibitionDisruptionDone = false;
  let exhibitionCoordPreviewDone = false;
  let exhibitionPostCompleteAt = 0;
  let failureEventId = 0;
  let recoveryShown = false;
  let failedSector = null;

  function setExhibitionCaption(text) {
    const cap = document.getElementById('exhibition-caption');
    if (!cap) return;
    const stage = text.match(/^([1-8])\/8 · /);
    document.querySelector('.ex-pill').textContent = stage ? 'Stage ' + stage[1] + ' of 8' : 'Exhibition';
    cap.textContent = stage ? text.slice(stage[0].length) : text;
  }

  async function tickExhibition() {
    if (!state.exhibitionMode || exhibitionBusy) return;
    exhibitionBusy = true;
    try {
      // Phase 1-3: Introduction -> Planning -> Seeded Launch
      if (state.missionStatus === 'waiting') {
        if (exhibitionPhase === 'idle' || exhibitionPhase === 'analytics_done') {
          exhibitionPhase = 'intel';
          exhibitionDisruptionDone = recoveryShown = false;
          failureEventId = 0;
          failedSector = null;
          exhibitionCoordPreviewDone = false;
          exhibitionPostCompleteAt = 0;
          switchWorkspace('intelligence');
          setExhibitionCaption('1/8 · ' + currentScenario().name + ' · Simulated reconnaissance');
          return;
        }
        if (exhibitionPhase === 'intel') {
          exhibitionPhase = 'planning';
          setExhibitionCaption('2/8 · Five drones will divide the search, scan for six simulated survivors and flag contacts for review.');
          return;
        }
        if (exhibitionPhase === 'planning') {
          exhibitionPhase = 'active';
          await launchMission({
            scenario_id: state.selectedScenarioId,
            bbox: state.selectedBbox,
            active_drones: 5,
            survivor_count: 6,
            seed: 2024,
            goal: 'scanAll',
            strategy_mode: 'adaptive',
            hazard_intensity: 'medium',
            use_scenario_profile: true,
          });
          if (state.missionStatus !== 'active') {
            exhibitionPhase = 'planning';
            setExhibitionCaption('Deployment failed. Check the server connection.');
            return;
          }
          setLiveViewMode('map');
          setExhibitionCaption('3/8 · Fleet deployed. Dashed lines connect each aircraft to its assigned sector.');
          return;
        }
      }

      const done = state.world?.mission_complete;
      if (!done && (state.missionStatus !== 'active' || state.paused)) return;

      if (!done && exhibitionPhase === 'active') {
        if (!Object.values(state.world.drones).some(d => d.target_sector) && !state.metrics.thermal_scanned) return;
        exhibitionPhase = 'search';
        setExhibitionCaption('4/8 · Drones scan independently. Green cells show completed scans and warm colors mark simulated hazards.');
        return;
      }
      if (!done && !exhibitionDisruptionDone) {
        const active = Object.values(state.world.drones).filter(d => d.status !== 'offline');
        const candidates = active.filter(d => d.target_sector && state.world.sectors[d.target_sector]?.assigned_to === d.id);
        const target = candidates.find(d => d.status === 'moving') || candidates[0];
        if (state.metrics.coverage_pct >= 20 && target && active.length > 1) {
          failureEventId = state.timelineEvents.at(-1)?.id || 0;
          failedSector = target.target_sector;
          const result = await apiClient.simulateFailure(target.id);
          if (result.ok && !result.json?.error) {
            exhibitionDisruptionDone = true;
            setExhibitionCaption(`5/8 · Simulated failure on ${formatDroneId(target.id)}. Watch the assignment for ${failedSector}.`);
          }
        } else {
          setExhibitionCaption(`4/8 · Thermal coverage ${state.metrics.coverage_pct}%. Aircraft divide unfinished sectors to avoid duplicate scans.`);
        }
        return;
      }
      if (exhibitionDisruptionDone && !recoveryShown) {
        const event = state.timelineEvents.find(e => e.id > failureEventId && e.category === 'reassignment' && e.decision?.sector === failedSector);
        const cell = state.world.sectors[failedSector];
        if (event || cell?.thermal_scanned || cell?.assigned_to || done) {
          recoveryShown = true;
          const result = cell?.thermal_scanned ? 'Scan complete.' : cell?.assigned_to ?
            'Assigned to ' + formatDroneId(cell.assigned_to) : 'No new owner recorded.';
          setExhibitionCaption('6/8 · ' + (event?.message || failedSector) + ' ' + result);
        } else {
          setExhibitionCaption(`6/8 · ${failedSector} is unassigned. The remaining fleet has scanned ${state.metrics.coverage_pct}% overall.`);
        }
        return;
      }
      if (!exhibitionCoordPreviewDone && (state.incidents.length || done)) {
        exhibitionCoordPreviewDone = true;
        const incident = state.incidents[0];
        if (incident) switchWorkspace('coordination');
        setExhibitionCaption(incident ? `7/8 · ${incident.incident_id} · ${incident.priority} priority. A thermal contact creates an incident for human review.` :
          '7/8 · No confirmed thermal contacts in this sortie.');
        return;
      }
      if (!done) {
        if (state.activeWorkspace !== 'operations') switchWorkspace('operations');
        setExhibitionCaption(`7/8 · Search in progress · ${state.metrics.coverage_pct}% scanned · ${state.incidents.length} incidents · ${state.metrics.reassigned_tasks} tasks reassigned`);
        return;
      }
      if (exhibitionPhase !== 'results') {
        exhibitionPhase = 'results';
        switchWorkspace('analytics');
        await refreshExperimentStatus();
        if (!state.experimentStatus?.running) {
          const run = await apiClient.runExperiment({ trials: 2, base_seed: 2024, active_drones: 5, failure_at_sec: 35, scenario_id: state.selectedScenarioId });
          if (!run.ok) {
            exhibitionPhase = 'retry';
            throw new Error("Comparison failed");
          }
          pollExperiment();
        }
      }
      await refreshExperimentStatus();
      const exp = state.experimentStatus;
      if (exp?.running) {
        setExhibitionCaption('8/8 · Comparing fixed and adaptive search on matching seeds.');
        return;
      }
      setExhibitionCaption(exp?.error || !exp?.latest_result ? '8/8 · Comparison unavailable. Check experiment status.' :
        '8/8 · Compare coverage and battery use after a failure. These paired trials use deterministic coordination.');
      if (!exhibitionPostCompleteAt) exhibitionPostCompleteAt = performance.now();
      if (performance.now() - exhibitionPostCompleteAt >= 12000) {
        exhibitionPhase = 'analytics_done';
        await resetMission();
      }
    } catch (err) {
      console.error(err);
      setExhibitionCaption('Demonstration interrupted. Check the server connection.');
    } finally {
      exhibitionBusy = false;
    }
  }

  async function setExhibitionMode(enabled) {
    state.exhibitionMode = !!enabled;
    document.body.classList.toggle('presenting', !!enabled);
    if (enabled) {
      exhibitionDisruptionDone = recoveryShown = exhibitionCoordPreviewDone = false;
      exhibitionPostCompleteAt = 0;
      document.getElementById('completion-modal').style.display = 'none';
      if (state.missionStatus !== 'waiting') {
        await resetMission();
      }
    }
    await apiClient.setExhibitionBackend(state.exhibitionMode).catch(() => {});
    const btn = document.getElementById('btn-exhibition');
    const bar = document.getElementById('exhibition-bar');
    if (btn) {
      btn.classList.toggle('active', state.exhibitionMode);
      btn.textContent = state.exhibitionMode ? '● Exhibition On' : 'Exhibition';
    }
    if (bar) bar.style.display = state.exhibitionMode ? 'flex' : 'none';

    if (exhibitionTimer) {
      clearInterval(exhibitionTimer);
      exhibitionTimer = null;
    }
    if (state.exhibitionMode) {
      exhibitionPhase = state.missionStatus === 'active' ? 'active' : 'idle';
      await tickExhibition();
      exhibitionTimer = setInterval(tickExhibition, 7500);
      showToast('Automated Exhibition Mode started', 'info');
    } else {
      setExhibitionCaption('Manual operator control');
      showToast('Manual operator control restored', 'info');
    }
  }

  // ─── EVENT WIRING ───
  document.querySelectorAll('.ws-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchWorkspace(btn.dataset.ws));
  });
  document.querySelectorAll('.view-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setLiveViewMode(btn.dataset.view));
  });
  document.querySelectorAll('.cam-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.liveViewMode === 'map') setLiveViewMode('sim3d');
      setCameraMode(btn.dataset.cam);
    });
  });

  document.getElementById('btn-exhibition')?.addEventListener('click', () => setExhibitionMode(!state.exhibitionMode));
  document.getElementById('btn-exit-exhibition')?.addEventListener('click', () => setExhibitionMode(false));
  document.getElementById('btn-plan-exhibition')?.addEventListener('click', () => setExhibitionMode(true));

  document.getElementById('btn-intel-proceed')?.addEventListener('click', async () => {
    await apiClient.setGeospatialContext({ scenario_id: state.selectedScenarioId, bbox: state.selectedBbox });
    switchWorkspace('planning');
  });
  document.getElementById('btn-intel-reset-box')?.addEventListener('click', () => {
    const sc = currentScenario();
    if (sc?.default_bbox) {
      state.selectedBbox = { ...sc.default_bbox };
      intelMap.setBbox(state.selectedBbox, { fit: true });
      apiClient.setGeospatialContext({scenario_id:state.selectedScenarioId, bbox:state.selectedBbox});
      renderIntelMeta();
      renderPlanningEstimates();
    }
  });
  document.getElementById('chk-online-basemap')?.addEventListener('change', (e) => {
    const mode = e.target.checked ? 'street' : 'terrain';
    intelMap.setBasemapMode(mode);
    liveMap.setBasemapMode(mode);
    coordMap.setBasemapMode(mode);
  });

  document.getElementById('sel-intel-scenario')?.addEventListener('change', (e) => {
    state.selectedScenarioId = e.target.value;
    const sc = currentScenario();
    if (sc) {
      state.selectedBbox = { ...sc.default_bbox };
      intelMap.setScenario(sc, state.selectedBbox);
      liveMap.setScenario(sc, state.selectedBbox);
      coordMap.setScenario(sc, state.selectedBbox);
      renderIntelMeta();
      renderPlanningEstimates();
      apiClient.setGeospatialContext({ scenario_id: state.selectedScenarioId, bbox: state.selectedBbox });
    }
  });

  ['plan-drones', 'plan-survivors', 'plan-battery', 'plan-wind-speed', 'plan-wind-angle', 'plan-strategy', 'plan-goal', 'plan-timelimit', 'plan-hazard'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', renderPlanningEstimates);
  });
  document.getElementById('btn-plan-preplan')?.addEventListener('click', renderPlanningEstimates);
  document.getElementById('btn-plan-launch')?.addEventListener('click', () => launchMission());

  document.getElementById('btn-pause')?.addEventListener('click', async () => {
    const r = await apiClient.togglePause();
    if (r.ok) {
      const s = await apiClient.getState();
      if (s.ok) applyWorldState(s.json);
    }
  });
  document.getElementById('btn-reset')?.addEventListener('click', resetMission);
  document.getElementById('btn-modal-restart')?.addEventListener('click', async () => {
    await resetMission();
    await launchMission();
  });
  document.getElementById('btn-modal-analytics')?.addEventListener('click', () => {
    document.getElementById('completion-modal').style.display = 'none';
    switchWorkspace('analytics');
  });
  document.getElementById('btn-modal-close')?.addEventListener('click', () => {
    document.getElementById('completion-modal').style.display = 'none';
  });

  // Scenario controls
  document.getElementById('scn-fire')?.addEventListener('click', async () => {
    const r = await apiClient.introduceFire();
    if (r.ok && r.json?.sector_id) showToast(`Fire outbreak introduced in ${r.json.sector_id}`, 'danger');
  });
  document.getElementById('scn-wind')?.addEventListener('click', async () => {
    const r = await apiClient.setWind({ delta_kmh: 12 });
    if (r.ok && r.json?.wind) showToast(`Wind increased to ${r.json.wind.speed_kmh} km/h`, 'warn');
  });
  document.getElementById('scn-lowbat')?.addEventListener('click', async () => {
    const did = selectedDroneId() || state.droneOrder[0];
    if (!did) return showToast('Deploy fleet first', 'warn');
    const r = await apiClient.triggerLowBattery(did, 14);
    if (r.ok) showToast(`${formatDroneId(did)} battery dropped to 14%`, 'warn');
  });
  document.getElementById('scn-fail')?.addEventListener('click', async () => {
    const active = state.droneOrder.filter((id) => state.fleetVisuals[id]?.serverData?.status !== 'offline');
    const did = (selectedDroneId() && active.includes(selectedDroneId())) ? selectedDroneId() : active[0];
    if (!did) return showToast('No active drone available', 'warn');
    const r = await apiClient.simulateFailure(did);
    if (r.ok) showToast(`Simulated failure on ${formatDroneId(did)}`, 'danger');
  });

  // Display controls
  const coverageBtn = document.getElementById('btn-coverage-overlay');
  coverageBtn?.addEventListener('click', () => {
    state.showCoverageOverlay = !state.showCoverageOverlay;
    coverageBtn.classList.toggle('active', state.showCoverageOverlay);
    if (state.world) env.syncFromWorld(state.world);
  });
  document.getElementById('select-lighting')?.addEventListener('change', (e) => applyLighting(e.target.value));
  document.getElementById('select-quality')?.addEventListener('change', (e) => {
    applyQuality(e.target.value);
    showToast(`Quality preset: ${e.target.value.toUpperCase()}`, 'info');
  });
  document.getElementById('select-speed')?.addEventListener('change', async (e) => {
    const mult = parseFloat(e.target.value);
    await apiClient.updateSettings({ speed_multiplier: mult });
  });

  document.querySelectorAll('.ai-provider-select').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      const val = e.target.value;
      const r = await apiClient.setAiProvider(val);
      if (!r.ok) {
        sel.value = state.aiStatus.requested_provider || 'auto';
        return;
      }
      document.querySelectorAll('.ai-provider-select').forEach((el) => (el.value = val));
      const s = await apiClient.getState();
      if (s.ok) applyWorldState(s.json);
      showToast('Planner preference saved', 'info');
    });
  });

  document.getElementById('toggle-left-dock')?.addEventListener('click', () => {
    document.getElementById('left-dock')?.classList.toggle('collapsed');
    setTimeout(() => { liveMap.invalidateSize(); resizeRendererToHost(); }, 240);
  });
  document.getElementById('toggle-right-dock')?.addEventListener('click', () => {
    document.getElementById('right-dock')?.classList.toggle('collapsed');
    setTimeout(() => { liveMap.invalidateSize(); resizeRendererToHost(); }, 240);
  });

  document.querySelectorAll('.log-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.logTab = btn.dataset.tab;
      document.querySelectorAll('.log-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      invalidateLogs();
    });
  });

  document.getElementById('btn-fullscreen')?.addEventListener('click', () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  });

  // Report download links
  document.querySelectorAll('[data-export]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fmt = btn.getAttribute('data-export');
      const base = getApiBase();
      window.open(`${base}/report/${fmt}`, '_blank');
    });
  });

  // Settings drawer
  const settingsDrawer = document.getElementById('settings-drawer');
  document.getElementById('btn-settings')?.addEventListener('click', () => settingsDrawer?.classList.toggle('open'));
  document.getElementById('btn-settings-close')?.addEventListener('click', () => settingsDrawer?.classList.remove('open'));
  document.getElementById('set-api-base').value = getApiBase();
  document.getElementById('set-drain').value = SETTINGS.drain_per_unit ?? 0.05;
  document.getElementById('set-scan-cost').value = SETTINGS.scan_cost ?? 0.5;
  document.getElementById('set-safety').value = SETTINGS.safety_margin ?? 10.0;
  document.getElementById('set-speed').value = SETTINGS.autopilot_speed ?? 12.0;

  document.getElementById('btn-settings-save')?.addEventListener('click', async () => {
    for (const field of settingsDrawer.querySelectorAll('input[type=number]')) {
      if (!field.reportValidity()) return;
    }
    const newBase = document.getElementById('set-api-base').value.trim();
    if (newBase && !/^https?:\/\/[^/\s]+/i.test(newBase)) {
      showToast('Use a full HTTP or HTTPS server address.', 'warn');
      return;
    }
    const oldBase = getApiBase();
    if (newBase !== oldBase) window.setApiBase?.(newBase);
    const result = await apiClient.updateSettings({
      drain_per_unit: parseFloat(document.getElementById('set-drain').value),
      scan_cost: parseFloat(document.getElementById('set-scan-cost').value),
      safety_margin: parseFloat(document.getElementById('set-safety').value),
      autopilot_speed: parseFloat(document.getElementById('set-speed').value),
    });
    if (!result.ok) {
      window.setApiBase?.(oldBase);
      return;
    }
    if (getApiBase() !== oldBase) return window.location.reload();
    Object.assign(SETTINGS, result.json.updated);
    renderPlanningEstimates();
    document.getElementById('settings-save-msg').textContent = 'Saved.';
    setTimeout(() => (document.getElementById('settings-save-msg').textContent = ''), 2000);
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    const k = e.key.toLowerCase();
    if (k === '0') setCameraMode('overview');
    else if (k === 't') setCameraMode('tactical');
    else if (k === 'c') setCameraMode('drone_cam');
    else if (k === 'v') setCameraMode('thermal');
    else if (k >= '1' && k <= '5') {
      const idx = parseInt(k, 10) - 1;
      if (state.droneOrder[idx]) focusDrone(state.droneOrder[idx]);
    } else if (k === 'p') document.getElementById('btn-pause')?.click();
    else if (k === 'e') setExhibitionMode(!state.exhibitionMode);
    else if (k === 'f') document.getElementById('btn-fullscreen')?.click();
  });

  // ─── 60 FPS RENDER LOOP ───
  const clock = new THREE.Clock();
  let simVisualTime = 0;

  function updateLabelsAndDrones(dt) {
    const hideLabels = ['drone_cam', 'thermal'].includes(state.cameraMode) || state.activeWorkspace !== 'operations' || state.liveViewMode === 'map';
    const occupied = [];
    const proj = new THREE.Vector3();
    const hostRect = simHost?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

    state.droneOrder.forEach((did) => {
      const fv = state.fleetVisuals[did];
      if (!fv) return;
      const d = fv.serverData || {};
      const v = fv.visual;
      const isOffline = d.status === 'offline';
      const isCharging = d.status === 'charging';
      const isScanning = d.status === 'scanning';
      const isMoving = d.status === 'moving';

      const alpha = Math.min(1, dt * 8.5);
      const prevX = fv.curPos.x;
      const prevZ = fv.curPos.z;
      fv.curPos.lerp(fv.targetPos, alpha);

      const moveDx = fv.curPos.x - prevX;
      const moveDz = fv.curPos.z - prevZ;
      if (Math.hypot(moveDx, moveDz) > 0.01) {
        const desiredHeading = Math.atan2(moveDx, moveDz);
        let diff = desiredHeading - fv.heading;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        fv.heading += diff * Math.min(1, dt * 10);
      } else if (typeof d.heading_rad === 'number') {
        let diff = d.heading_rad - fv.heading;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        fv.heading += diff * Math.min(1, dt * 6);
      }

      const hoverBob = (!isOffline && !isCharging) ? Math.sin(simVisualTime * 3.2 + droneIndexFromId(did)) * 0.22 : 0;
      v.root.position.set(fv.curPos.x, fv.curPos.y + hoverBob, fv.curPos.z);
      v.root.rotation.y = fv.heading;
      v.bodyPivot.rotation.x = isMoving ? 0.14 : (isOffline ? 0.18 : 0.0);
      v.bodyPivot.rotation.z = isOffline ? 0.22 : 0.0;

      const rotorSpeed = isOffline ? 0 : isCharging ? 0 : isScanning ? 24 : isMoving ? 34 : 18;
      v.rotors.forEach((r, rIdx) => { r.rotation.y += (rIdx % 2 === 0 ? 1 : -1) * rotorSpeed * dt; });
      v.rotorDiscs.forEach((disc) => { disc.visible = rotorSpeed > 0; });

      const pulse = Math.sin(simVisualTime * 6 + droneIndexFromId(did)) > 0.2;
      if (isOffline) v.strobeMat.color.setHex(0xef4444);
      else if (d.returning_to_base || isCharging) v.strobeMat.color.setHex(pulse ? 0xf59e0b : 0x78350f);
      else if (isScanning) v.strobeMat.color.setHex(pulse ? 0x22c55e : 0x15803d);
      else v.strobeMat.color.setHex(pulse ? 0x22b8cf : 0x0e7490);

      v.scanCone.visible = isScanning;
      v.scanCone.rotation.y += dt * 1.8;
      const groundH = getTerrainHeight(fv.curPos.x, fv.curPos.z);
      v.footprintRing.visible = !isOffline && state.showScanFootprints;
      v.footprintRing.position.set(fv.curPos.x, groundH + 0.35, fv.curPos.z);

      const lbl = fv.labelEl;
      if (lbl) {
        if (hideLabels || state.missionStatus === 'waiting') {
          lbl.style.display = 'none';
        } else {
          proj.set(fv.curPos.x, fv.curPos.y + 2.4, fv.curPos.z);
          proj.project(cam);
          if (proj.z > 1 || proj.z < -1) {
            lbl.style.display = 'none';
          } else {
            const sx = hostRect.left + (proj.x * 0.5 + 0.5) * hostRect.width;
            const sy = hostRect.top + (-proj.y * 0.5 + 0.5) * hostRect.height;
            if (sx < hostRect.left+62 || sx > hostRect.right-62 || sy < hostRect.top+42 ||
                sy > hostRect.bottom || occupied.some(([x,y]) => Math.abs(sx-x)<130 && Math.abs(sy-y)<28)) {
              lbl.style.display = 'none';
              return;
            }
            occupied.push([sx,sy]);
            lbl.style.display = 'flex';
            lbl.style.left = `${Math.round(sx)}px`;
            lbl.style.top = `${Math.round(sy)}px`;
            lbl.innerHTML = `<span class="dt-id">${formatDroneId(did)}</span><span class="dt-st">${d.operational_status || 'Ready'}</span><span class="dt-bat">${(d.battery ?? 100).toFixed(0)}%</span>`;
            lbl.classList.toggle('dt-offline', isOffline);
          }
        }
      }
    });
  }

  function updateActiveCamera() {
    const did = selectedDroneId();
    const fv = did ? state.fleetVisuals[did] : null;
    if (!fv) return;
    const dp = fv.visual.root.position;
    if (state.cameraMode === 'follow') {
      if (!fv.lastCamFollow) {
        fv.lastCamFollow = dp.clone();
        cam.position.set(dp.x - Math.sin(fv.heading) * 18, dp.y + 10, dp.z - Math.cos(fv.heading) * 18);
        controls.target.copy(dp);
      } else {
        const delta = dp.clone().sub(fv.lastCamFollow);
        cam.position.add(delta);
        controls.target.add(delta);
        fv.lastCamFollow.copy(dp);
      }
    } else if (state.cameraMode === 'drone_cam' || state.cameraMode === 'thermal') {
      const fwdX = Math.sin(fv.heading);
      const fwdZ = Math.cos(fv.heading);
      cam.position.set(dp.x + fwdX * 0.9, dp.y - 0.55, dp.z + fwdZ * 0.9);
      controls.target.set(dp.x + fwdX * 26, Math.max(0, dp.y - 10.5), dp.z + fwdZ * 26);
      cam.lookAt(controls.target);
    }
  }

  function animate() {
    requestAnimationFrame(animate);
    const dt = Math.min(0.1, clock.getDelta());
    if (!state.paused) {
      simVisualTime += dt;
      if (state.activeWorkspace === 'operations' && state.liveViewMode !== 'map') env.update(simVisualTime);
    }
    if (state.activeWorkspace !== 'operations' || state.liveViewMode === 'map') return;
    updateLabelsAndDrones(dt);
    updateActiveCamera();
    if (controls.enabled) controls.update();
    renderer.render(scene, cam);
  }
  animate();

  // ─── HYDRATE SCENARIOS, AI, STATE & STREAM ───
  try {
    await apiClient.connect();
    const [scResp, stResp, aiResp] = await Promise.all([
      apiClient.getScenarios(),
      apiClient.getState(),
      apiClient.getAiStatus(),
    ]);
    if (scResp.ok && scResp.json?.scenarios) {
      state.scenarios = scResp.json.scenarios;
      state.selectedScenarioId = stResp.json?.geospatial?.scenario_id || state.selectedScenarioId;
      const sel = document.getElementById('sel-intel-scenario');
      if (sel) {
        sel.innerHTML = state.scenarios.map((s) => `<option value="${s.id}">${s.name}</option>`).join('');
        sel.value = state.selectedScenarioId;
      }
      const sc = currentScenario();
      if (sc) {
        state.selectedBbox = { ...(stResp.json?.geospatial?.bbox || sc.default_bbox) };
        intelMap.setScenario(sc, state.selectedBbox);
        liveMap.setScenario(sc, state.selectedBbox);
        coordMap.setScenario(sc, state.selectedBbox);
        renderIntelMeta();
      }
    }
    if (aiResp.ok && aiResp.json) {
      state.aiCapabilities = aiResp.json;
      document.querySelectorAll('.ai-provider-select').forEach((sel) => {
        sel.value = aiResp.json.requested_provider || 'auto';
      });
      const gemNote = document.getElementById('gemini-status-note');
      if (gemNote) gemNote.textContent = [
        aiResp.json.ollama_available ? 'Local model · ' + aiResp.json.ollama_model : 'Ollama unavailable',
        aiResp.json.gemini_configured ? 'Gemini configured' : 'Gemini unavailable'
      ].join('   /   ');
    }
    if (stResp.ok && stResp.json) {
      applyWorldState(stResp.json);
      if (stResp.json.mission_status === 'active') {
        switchWorkspace('operations');
      }
    }
    renderPlanningEstimates();
  } catch (e) {
    showToast('Backend unreachable on ' + getApiBase(), 'danger');
  }

  let wsConnected = false;
  createStateStream({
    onState: (world) => applyWorldState(world),
    onStatus: (ok) => {
      wsConnected = ok;
      const dot = document.getElementById('conn-dot');
      const txt = document.getElementById('conn-txt');
      if (dot) dot.className = `conn-dot ${ok ? 'ok' : 'warn'}`;
      if (txt) txt.textContent = ok ? 'LIVE' : 'SYNC';
    },
  });

  setInterval(async () => {
    if (wsConnected) return;
    const resp = await apiClient.getState().catch(() => null);
    if (resp?.ok && resp.json) applyWorldState(resp.json);
  }, 600);

  const params = new URLSearchParams(window.location.search);
  if (params.get('exhibition') === '1') {
    setExhibitionMode(true);
  }
})();
