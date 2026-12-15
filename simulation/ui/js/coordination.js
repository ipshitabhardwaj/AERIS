import { formatDuration } from './utils.js';

function escapeHtml(txt) {
  return String(txt ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function initCoordination(state, { onAcknowledge, onUpdateStatus, onAddNote, onFocusIncident, onInspectRoute }) {
  let lastQueueSig = null;
  let lastDetailSig = null;

  function renderCoordination() {
    const queueEl = document.getElementById('coord-incident-list');
    const detailEl = document.getElementById('coord-detail-body');
    const badgeEl = document.getElementById('nav-incident-badge');
    if (!queueEl || !detailEl) return;

    const incidents = state.incidents || [];
    const unackCount = incidents.filter((i) => !i.acknowledged).length;
    if (badgeEl) {
      badgeEl.textContent = String(unackCount);
      badgeEl.style.display = unackCount > 0 ? 'inline-flex' : 'none';
    }

    if (!state.selectedIncidentId && incidents.length > 0) {
      state.selectedIncidentId = incidents[0].incident_id;
    } else if (state.selectedIncidentId && !incidents.some((i) => i.incident_id === state.selectedIncidentId)) {
      state.selectedIncidentId = incidents[0]?.incident_id || null;
    }

    const qSig = incidents.map((i) => `${i.incident_id}:${i.priority}:${i.workflow_status}:${i.acknowledged}:${i.incident_id === state.selectedIncidentId}`).join('|');
    if (qSig !== lastQueueSig) {
      lastQueueSig = qSig;
      if (!incidents.length) {
        queueEl.innerHTML = '<div class="empty-feed">Launch a search in Planning. Each confirmed thermal contact will appear here for review.</div>';
      } else {
        queueEl.innerHTML = incidents
          .map((inc) => {
            const pCls = `prio-${(inc.priority || 'medium').toLowerCase()}`;
            const sel = inc.incident_id === state.selectedIncidentId ? 'selected' : '';
            return `
            <div class="inc-card ${sel}" data-inc-id="${inc.incident_id}">
              <div class="inc-top">
                <span class="inc-id">${escapeHtml(inc.incident_id)}</span>
                <span class="inc-prio ${pCls}">${escapeHtml(inc.priority)}</span>
              </div>
              <div class="inc-sub">Sector ${escapeHtml(inc.sector_id)} · ${escapeHtml(inc.detecting_drone_label)} · T+${formatDuration(inc.detected_at_elapsed)}</div>
              <div class="inc-wf">
                <span class="wf-pill ${inc.acknowledged ? 'ack' : 'unack'}">${inc.acknowledged ? 'Acknowledged' : 'Awaiting Review'}</span>
                ${['acknowledged','awaiting_review'].includes(inc.workflow_status) ? '' :
                  `<span class="wf-status">${escapeHtml(inc.workflow_status.replace(/_/g, ' '))}</span>`}
              </div>
            </div>`;
          })
          .join('');
      }
    }

    const inc = incidents.find((i) => i.incident_id === state.selectedIncidentId) || null;
    const route = state.activeRoute;
    const dSig = inc
      ? `${inc.incident_id}:${inc.workflow_status}:${inc.acknowledged}:${(inc.notes || []).length}:${JSON.stringify(route || null)}`
      : 'none';
    if (dSig === lastDetailSig) return;
    lastDetailSig = dSig;

    if (!inc) {
      detailEl.innerHTML = '<div class="empty-feed">Select a simulated contact to review the location, nearby hazards and ground access.</div>';
      return;
    }

    const hzList = (inc.nearby_hazards || []).map((h) => `${h.sector_id} (${h.hazard})`).join(', ') || 'None discovered in 3x3 vicinity';
    const factorsHtml = (inc.priority_factors || []).map((f) => `<li>${escapeHtml(f)}</li>`).join('');
    const notesHtml = (inc.notes || []).length
      ? inc.notes.map((n) => `<div class="note-item"><span>${escapeHtml(n.ts)} · ${escapeHtml(n.author)}</span><p>${escapeHtml(n.text)}</p></div>`).join('')
      : '<div class="empty-feed" style="padding:6px;">No operator notes added.</div>';

    const routeHtml = route
      ? route.available
        ? `<div class="route-box">
             <div><b>Schematic route</b> ${route.road_distance_km} km road + ${route.off_road_approach_km} km off-road approach</div>
             <div><b>Access notes</b> ${escapeHtml(route.advisory)}</div>
             <div class="muted-note">${escapeHtml(route.limitation)}</div>
           </div>`
        : `<div class="route-box">${escapeHtml(route.reason)}</div>`
      : '';

    detailEl.innerHTML = `
      <div class="coord-notice">${escapeHtml(inc.disclaimer)}</div>
      <div class="detail-grid">
        <div><span>Incident ID</span><b>${escapeHtml(inc.incident_id)}</b></div>
        <div><span>Aircraft</span><b>${escapeHtml(inc.detecting_drone_label)}</b></div>
        <div><span>Sector</span><b>${escapeHtml(inc.sector_id)}</b></div>
        <div><span>Time of detection</span><b>T+${formatDuration(inc.detected_at_elapsed)}</b></div>
        <div><span>Grid position (u)</span><b>(${inc.sim_coordinates[0]}, ${inc.sim_coordinates[2]})</b></div>
        <div><span>Latitude, longitude</span><b>${inc.geo_coordinates.lat.toFixed(5)}, ${inc.geo_coordinates.lon.toFixed(5)}</b></div>
        <div><span>Priority</span><b>${escapeHtml(inc.priority)} (${inc.priority_score} pts)</b></div>
        <div><span>Simulated confidence</span><b>${Math.round((inc.sensor_confidence || 0) * 100)}% (Model)</b></div>
      </div>

      <div class="detail-section">
        <div class="sec-lbl">Nearby hazards</div>
        <div class="sec-val">${escapeHtml(hzList)}</div>
      </div>

      <div class="detail-section">
        <div class="sec-lbl">Why this priority</div>
        <ul class="factor-list">${factorsHtml}</ul>
      </div>

      <div class="detail-section">
        <div class="sec-lbl">Response status</div>
        <div class="wf-controls">
          <button id="btn-inc-ack" class="btn-primary" style="padding:6px 10px; font-size:11px;" ${inc.acknowledged ? 'disabled' : ''}>
            ${inc.acknowledged ? 'Acknowledged ✓' : 'Acknowledge'}
          </button>
          <select id="sel-inc-status" class="ctrl-select">
            <option value="awaiting_review" ${inc.workflow_status === 'awaiting_review' ? 'selected' : ''}>Awaiting review</option>
            <option value="acknowledged" ${inc.workflow_status === 'acknowledged' ? 'selected' : ''}>Acknowledged</option>
            <option value="ground_team_recommended" ${inc.workflow_status === 'ground_team_recommended' ? 'selected' : ''}>Ground review recommended</option>
            <option value="investigation_recorded" ${inc.workflow_status === 'investigation_recorded' ? 'selected' : ''}>Investigation Recorded</option>
            <option value="closed" ${inc.workflow_status === 'closed' ? 'selected' : ''}>Closed</option>
            <option value="unresolved" ${inc.workflow_status === 'unresolved' ? 'selected' : ''}>Unresolved</option>
          </select>
        </div>
        <div class="wf-controls" style="margin-top:6px;">
          <button id="btn-inc-focus" class="ctrl-btn">Locate on map</button>
          <button id="btn-inc-route" class="ctrl-btn">Show schematic route</button>
        </div>
        ${routeHtml}
      </div>

      <div class="detail-section">
        <div class="sec-lbl">Operator Notes</div>
        <div class="notes-list">${notesHtml}</div>
        <div class="note-compose">
          <input id="inp-inc-note" type="text" placeholder="Record field note or verification context..." />
          <button id="btn-inc-note" class="ctrl-btn">Add Note</button>
        </div>
      </div>
    `;

    document.getElementById('btn-inc-ack')?.addEventListener('click', () => onAcknowledge?.(inc.incident_id));
    document.getElementById('sel-inc-status')?.addEventListener('change', (e) => onUpdateStatus?.(inc.incident_id, e.target.value));
    document.getElementById('btn-inc-focus')?.addEventListener('click', () => onFocusIncident?.(inc));
    document.getElementById('btn-inc-route')?.addEventListener('click', () => onInspectRoute?.(inc));
    document.getElementById('btn-inc-note')?.addEventListener('click', () => {
      const inp = document.getElementById('inp-inc-note');
      if (inp && inp.value.trim()) {
        onAddNote?.(inc.incident_id, inp.value.trim());
        inp.value = '';
      }
    });
  }

  document.getElementById('coord-incident-list')?.addEventListener('click', (e) => {
    const card = e.target.closest('.inc-card');
    if (!card) return;
    state.selectedIncidentId = card.getAttribute('data-inc-id');
    state.activeRoute = null;
    lastQueueSig = null;
    lastDetailSig = null;
    renderCoordination();
  });

  return {
    renderCoordination,
    invalidateCoordination: () => {
      lastQueueSig = null;
      lastDetailSig = null;
      renderCoordination();
    },
  };
}
