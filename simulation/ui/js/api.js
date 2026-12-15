// REST & WebSocket API bridge for AERIS 2.0

export function getApiBase() {
  if (window.API_BASE) return window.API_BASE.replace(/\/+$/, '');
  const stored = localStorage.getItem('API_BASE');
  if (stored) return stored.replace(/\/+$/, '');
  const origin = window.location.origin;
  if (origin && origin !== 'null' && !origin.startsWith('file:')) {
    return origin.replace(/\/+$/, '');
  }
  return 'http://localhost:8010';
}

export async function apiFetch(path, options = {}) {
  const base = getApiBase();
  const url = `${base}${path}`;
  try {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      cache: 'no-store',
      ...options,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {}
    const ok = res.ok && !json?.error;
    if (!ok && options.method === 'POST') {
      window.dispatchEvent(new CustomEvent('command-error', {detail: json?.error || 'Command rejected. Check the inputs.'}));
    }
    return { ok, status: res.status, json, text };
  } catch {
    if (options.method === 'POST') window.dispatchEvent(new CustomEvent('command-error', {detail:'Server unavailable. Check the connection.'}));
    return {ok:false, status:0, json:null, text:''};
  }
}

export const apiClient = {
  connected: false,
  async connect() {
    const ping = await apiFetch('/settings');
    if (ping.ok) {
      this.connected = true;
      return true;
    }
    this.connected = false;
    throw new Error('AERIS backend API unreachable');
  },
  getState: () => apiFetch('/state'),
  getScenarios: () => apiFetch('/geospatial/scenarios'),
  setGeospatialContext: (payload) =>
    apiFetch('/geospatial/context', { method: 'POST', body: JSON.stringify(payload || {}) }),
  computeRoute: (payload) =>
    apiFetch('/geospatial/route', { method: 'POST', body: JSON.stringify(payload || {}) }),

  getAiStatus: () => apiFetch('/ai/status'),
  setAiProvider: (provider) =>
    apiFetch('/commands/ai_provider', { method: 'POST', body: JSON.stringify({ provider }) }),
  commanderPreplan: (payload) =>
    apiFetch('/commander/preplan', { method: 'POST', body: JSON.stringify(payload || {}) }),
  approveRecommendation: (recId) =>
    apiFetch(`/commander/recommendations/${encodeURIComponent(recId)}/approve`, { method: 'POST', body: '{}' }),
  dismissRecommendation: (recId) =>
    apiFetch(`/commander/recommendations/${encodeURIComponent(recId)}/dismiss`, { method: 'POST', body: '{}' }),

  startMission: (payload) =>
    apiFetch('/commands/start', { method: 'POST', body: JSON.stringify(payload || {}) }),
  resetMission: () =>
    apiFetch('/commands/reset', { method: 'POST', body: '{}' }),
  togglePause: (paused = null) =>
    apiFetch('/commands/toggle_pause', { method: 'POST', body: JSON.stringify({ paused }) }),
  recallDrone: (drone_id) =>
    apiFetch('/commands/recall', { method: 'POST', body: JSON.stringify({ drone_id }) }),
  simulateFailure: (drone_id) =>
    apiFetch('/commands/simulate_failure', { method: 'POST', body: JSON.stringify({ drone_id }) }),
  introduceFire: (sector_id = null) =>
    apiFetch('/commands/introduce_fire', { method: 'POST', body: JSON.stringify(sector_id ? { sector_id } : {}) }),
  setWind: (payload) =>
    apiFetch('/commands/set_wind', { method: 'POST', body: JSON.stringify(payload || {}) }),
  triggerLowBattery: (drone_id, battery = 14) =>
    apiFetch('/commands/trigger_low_battery', { method: 'POST', body: JSON.stringify({ drone_id, battery }) }),
  setExhibitionBackend: (enabled) =>
    apiFetch('/commands/exhibition', { method: 'POST', body: JSON.stringify({ enabled: !!enabled }) }),
  updateSettings: (payload) =>
    apiFetch('/settings', { method: 'POST', body: JSON.stringify(payload || {}) }),

  updateIncident: (incidentId, payload) =>
    apiFetch(`/incidents/${encodeURIComponent(incidentId)}/update`, { method: 'POST', body: JSON.stringify(payload || {}) }),

  runExperiment: (payload) =>
    apiFetch('/experiments/run', { method: 'POST', body: JSON.stringify(payload || {}) }),
  getExperimentStatus: () => apiFetch('/experiments/status'),
  getReplay: () => apiFetch('/replay'),
};

export function createStateStream({ onState, onStatus }) {
  let ws = null;
  let closed = false;
  let reconnectTimer = null;

  function connect() {
    if (closed) return;
    const base = getApiBase();
    const wsUrl = base.replace(/^http/i, 'ws') + '/stream';
    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        apiClient.connected = true;
        onStatus?.(true, 'ws');
      };
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          onState?.(data);
        } catch (_) {}
      };
      ws.onerror = () => {
        onStatus?.(false, 'ws');
      };
      ws.onclose = () => {
        if (!closed) {
          onStatus?.(false, 'reconnecting');
          reconnectTimer = setTimeout(connect, 2000);
        }
      };
    } catch (_) {
      onStatus?.(false, 'polling');
    }
  }

  connect();
  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try { ws?.close(); } catch (_) {}
  };
}
