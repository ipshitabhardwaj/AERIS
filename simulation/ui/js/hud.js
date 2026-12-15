import {
  droneIndexFromId,
  fleetColor,
  formatDroneId,
  formatDuration,
  statusBadgeClass,
} from './utils.js';

export function initHud(state, { onFocusDrone, onRecallDrone, onFailDrone, onLowBattery }) {
  let lastFleetSignature = '';
  let lastMetricsSignature = '';

  function updateClock() {
    const el = document.getElementById('clock-display');
    if (el) {
      el.textContent = new Date().toLocaleTimeString([], { hour12: false });
    }
  }
  updateClock();
  setInterval(updateClock, 1000);

  function renderTopBar() {
    const statusPill = document.getElementById('mission-status-pill');
    if (statusPill) {
      let label = 'STANDBY';
      let cls = 'pill-waiting';
      if (state.paused) {
        label = 'PAUSED';
        cls = 'pill-paused';
      } else if (state.missionStatus === 'active') {
        label = 'ACTIVE';
        cls = 'pill-active';
      } else if (state.missionStatus === 'success') {
        label = 'COMPLETE';
        cls = 'pill-success';
      } else if (state.missionStatus === 'failure') {
        label = 'FAULT';
        cls = 'pill-danger';
      }
      statusPill.textContent = label;
      statusPill.className = `status-pill ${cls}`;
    }

    const timerEl = document.getElementById('mission-timer-display');
    if (timerEl) {
      timerEl.textContent = `T+${formatDuration(state.metrics.elapsed || 0)}`;
    }

    const windEl = document.getElementById('wind-display');
    if (windEl && state.wind) {
      const spd = Math.round(state.wind.speed_kmh || 0);
      const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
      const dir = dirs[Math.round((state.wind.angle_deg || 0) / 45) % 8];
      windEl.textContent = `${spd} km/h ${dir}`;
    }

    const tempEl = document.getElementById('temp-display');
    if (tempEl) {
      const fireCount = Object.values(state.groundTruthHazards || {}).filter((h) => h === 'fire').length;
      const ambientC = Math.round(27 + fireCount * 1.6);
      tempEl.textContent = `${ambientC}°C`;
    }

    const aiBadge = document.getElementById('ai-provider-badge');
    if (aiBadge && state.aiStatus) {
      const p = state.aiStatus.provider || 'heuristic';
      const m = state.aiStatus.model || 'deterministic';
      let label = 'Heuristic (Deterministic)';
      let cls = 'ai-heuristic';
      if (p === 'ollama') {
        label = `Ollama · ${m}`;
        cls = 'ai-llm';
      } else if (p === 'gemini') {
        label = `Gemini · ${m}`;
        cls = 'ai-llm';
      } else if (p === 'anthropic') {
        label = `Anthropic · ${m}`;
        cls = 'ai-llm';
      }
      if (state.aiStatus.fallback_active) {
        label = 'Heuristic Fallback';
        cls = 'ai-fallback';
      }
      aiBadge.textContent = state.missionStatus === 'waiting' ? 'Ready · ' + label : label;
      aiBadge.title = state.missionStatus === 'waiting' ? 'Configured planner availability' : state.aiStatus.last_decision || 'Latest planning source';
      aiBadge.className = `ai-badge ${cls}`;
    }
  }

  function renderMetrics() {
    const m = state.metrics;
    const sig = state.missionStatus + JSON.stringify(m);
    if (sig === lastMetricsSignature) return;
    lastMetricsSignature = sig;

    const el = document.getElementById('metrics-grid');
    if (!el) return;

    if (state.missionStatus === 'waiting') {
      el.innerHTML = '<div class="standby">Telemetry begins at deployment.</div>';
      return;
    }
    const firstSurv = m.time_to_first_survivor != null ? formatDuration(m.time_to_first_survivor) : '—';
    const items = [
      ['Active Fleet', `${m.active_drones}/${m.total_drones}`, ''],
      ['Thermal Coverage', `${m.coverage_pct}% (${m.thermal_scanned}/${m.sectors_total})`, 'accent'],
      ['Discovered Sectors', `${m.sectors_discovered}/${m.sectors_total} (${m.discovery_pct}%)`, ''],
      ['Survivors Detected', `${m.survivors_found}/${m.total_survivors}`, m.survivors_found > 0 ? 'good' : ''],
      ['Battery avg / min', `${m.fleet_avg_battery}% / ${m.fleet_min_battery}%`, m.fleet_min_battery > 0 && m.fleet_min_battery < 22 ? 'warn' : ''],
      ['Completed Scans', `${m.completed_assignments}`, ''],
      ['First detection', firstSurv, ''],
      ['Distance / battery', `${m.total_distance_travelled}u / ${m.total_energy_consumed} pp`, ''],
      ['Failures / reassignments', `${m.drone_failures} / ${m.reassigned_tasks}`, m.drone_failures > 0 ? 'warn' : ''],
      ['Repeat attempts', `${m.redundant_search_attempts}`, ''],
    ];

    el.innerHTML = items
      .map(
        ([lbl, val, tone]) => `
      <div class="metric-cell ${tone}">
        <div class="metric-lbl">${lbl}</div>
        <div class="metric-val">${val}</div>
      </div>`
      )
      .join('');
  }

  function renderFleet() {
    const listEl = document.getElementById('fleet-list');
    if (!listEl) return;

    const order = state.droneOrder || [];
    if (!order.length) {
      if (lastFleetSignature !== 'empty') {
        lastFleetSignature = 'empty';
        listEl.innerHTML = '<div class="empty-feed">Choose the fleet in Planning, then deploy.</div>';
      }
      return;
    }

    const activeDid = state.selectedMapDroneId || order[state.activeDroneIdx];
    const sigParts = order.map((did) => {
      const d = state.fleetVisuals[did]?.serverData || {};
      return `${did}:${d.current_task}:${Math.round(d.battery)}:${d.operational_status}:${d.target_sector}:${d.survivors_located}:${did === activeDid}`;
    });
    const sig = sigParts.join('|');
    if (sig === lastFleetSignature) return;
    lastFleetSignature = sig;

    listEl.innerHTML = order
      .map((did) => {
        const d = state.fleetVisuals[did]?.serverData || {};
        const idx = droneIndexFromId(did);
        const col = fleetColor(idx);
        const opStatus = d.operational_status || 'Ready';
        const bat = typeof d.battery === 'number' ? d.battery : 100;
        const batTone = d.status === 'offline' ? 'bat-off' : bat < 22 ? 'bat-low' : bat < 45 ? 'bat-mid' : 'bat-ok';
        const isFocused = did === activeDid;
        const sectorText = d.target_sector === '__RECALL__' ? 'BASE (RTB)' : d.scan_sector_id || d.target_sector || '—';
        const rtbFlag = d.returning_to_base ? '<span class="rtb-pill">RTB</span>' : '';

        return `
        <div class="drone-card ${isFocused ? 'focused' : ''} ${d.status === 'offline' ? 'offline' : ''}" data-drone-id="${did}">
          <div class="dc-top">
            <div class="dc-id-wrap">
              <span class="dc-dot" style="background:${col}"></span>
              <span class="dc-id">${formatDroneId(did)}</span>
              ${rtbFlag}
            </div>
            <span class="dc-status ${statusBadgeClass(opStatus)}">${opStatus}</span>
          </div>
          <div class="dc-bat-row">
            <div class="dc-bat-bar"><div class="dc-bat-fill ${batTone}" style="width:${Math.max(0, Math.min(100, bat))}%"></div></div>
            <span class="dc-bat-num">${bat.toFixed(0)}%</span>
          </div>
          <div class="dc-meta">
            <span>Sector: <b>${sectorText}</b></span>
            <span>Found: <b>${d.survivors_located || 0}</b></span>
          </div>
          <div class="dc-task">${d.current_task || 'Standby'}</div>
          ${
            d.status !== 'offline'
              ? `<div class="dc-actions">
                  <button type="button" class="dc-btn" data-action="recall" data-drone-id="${did}" title="Recall drone to base">Recall</button>
                  <button type="button" class="dc-btn warn" data-action="lowbat" data-drone-id="${did}" title="Simulate low battery alert">Low batt.</button>
                  <button type="button" class="dc-btn danger" data-action="fail" data-drone-id="${did}" title="Simulate Drone Failure">Fail</button>
                </div>`
              : ''
          }
        </div>`;
      })
      .join('');
  }

  const fleetListEl = document.getElementById('fleet-list');
  if (fleetListEl) {
    fleetListEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.dc-btn');
      if (btn) {
        e.stopPropagation();
        const did = btn.getAttribute('data-drone-id');
        const act = btn.getAttribute('data-action');
        if (act === 'recall') onRecallDrone?.(did);
        else if (act === 'fail') onFailDrone?.(did);
        else if (act === 'lowbat') onLowBattery?.(did);
        return;
      }
      const card = e.target.closest('.drone-card');
      if (card) {
        const did = card.getAttribute('data-drone-id');
        if (did) onFocusDrone?.(did);
      }
    });
  }

  return {
    updateHud: () => {
      renderTopBar();
      renderMetrics();
      renderFleet();
    },
  };
}
