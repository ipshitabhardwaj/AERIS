// Fetch backend settings so UI stays synchronized with the authoritative Python engine.
// Defaults to same-origin when served over HTTP/HTTPS, with explicit window.API_BASE / localStorage overrides.
(function () {
  const DEFAULTS = {
    grid_size: 200,
    sector_rows: 10,
    sector_cols: 10,
    drain_per_unit: 0.05,
    scan_cost: 0.5,
    safety_margin: 10.0,
    smoke_multiplier: 1.4,
    sector_scan_radius: 30.0,
    thermal_scan_radius: 12.0,
    thermal_scan_duration: 3.0,
    autopilot_speed: 12.0,
    speed_multiplier: 1.0,
    base_x: 5.0,
    base_y: 5.0,
    base_z: 5.0,
    wind_angle_deg: 45.0,
    wind_speed_kmh: 32.0,
  };

  function resolveBase() {
    if (window.API_BASE) return window.API_BASE.replace(/\/+$/, '');
    const stored = localStorage.getItem('API_BASE');
    if (stored) return stored.replace(/\/+$/, '');
    const origin = window.location.origin;
    if (origin && origin !== 'null' && !origin.startsWith('file:')) {
      return origin.replace(/\/+$/, '');
    }
    return 'http://localhost:8010';
  }

  async function tryFetch(url) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  window.getApiBase = resolveBase;

  window.setApiBase = function setApiBase(url) {
    if (url) {
      const clean = url.trim().replace(/\/+$/, '');
      window.API_BASE = clean;
      localStorage.setItem('API_BASE', clean);
    } else {
      delete window.API_BASE;
      localStorage.removeItem('API_BASE');
    }
  };

  window.fetchSettings = async function fetchSettings() {
    const base = resolveBase();
    const attempts = [
      `${base}/settings`,
      '/settings',
      './settings.json',
    ];
    for (const url of attempts) {
      const data = await tryFetch(url);
      if (data) return { ...DEFAULTS, ...data };
    }
    console.warn('[settings] falling back to defaults');
    return { ...DEFAULTS };
  };
})();
