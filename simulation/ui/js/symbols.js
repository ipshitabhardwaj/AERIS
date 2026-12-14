// Professional GIS SVG symbology builders for AERIS 2.0 (matching local assets/icons/*.svg)

export function shortStatusLabel(d) {
  const st = d?.status || 'idle';
  if (st === 'offline') return 'Offline';
  if (st === 'charging') return 'Charging';
  if (st === 'scanning') return 'Scanning';
  if (d?.returning_to_base || d?.target_sector === '__RECALL__') return 'RTB';
  const op = (d?.operational_status || '').toLowerCase();
  if (op.includes('investigating')) return 'Investigating';
  if (st === 'moving' || d?.target_sector) return 'Searching';
  return 'Ready';
}

/**
 * Top-down quadcopter SVG with contrasting dark+light outline, forward direction nose,
 * 4 rotors, arms, and state-specific coloring / badges.
 */
export function buildQuadcopterHtml({ label, battery, statusText, colorHex, stateKind, isSelected, deg }) {
  const isOffline = stateKind === 'offline';
  const isScanning = stateKind === 'scanning';
  const isRtb = stateKind === 'returning';
  const isCharging = stateKind === 'charging';

  const bodyFill = isOffline ? '#64748b' : colorHex;
  const strokeMain = isOffline ? '#ef4444' : '#f8fafc';
  const armStroke = isOffline ? '#475569' : '#1e293b';
  const rotorStroke = isOffline ? '#94a3b8' : '#e2e8f0';
  const rotorFill = isOffline ? 'rgba(100,116,139,0.22)' : 'rgba(15,23,42,0.45)';

  const badgeHtml = isRtb
    ? '<span class="uav-state-badge rtb" title="Returning to base">RTB</span>'
    : isCharging
      ? '<span class="uav-state-badge chg" title="Charging at base">⚡</span>'
      : isOffline
        ? '<span class="uav-state-badge off" title="Offline / Fault">✕</span>'
        : '';

  const scanRingHtml = isScanning
    ? `<span class="aeris-scan-ring" style="border-color:${colorHex};"></span>`
    : '';

  const selectRingHtml = isSelected
    ? '<span class="aeris-select-ring"></span>'
    : '';

  const batStr = typeof battery === 'number' ? `${Math.round(battery)}%` : '—';

  return `
    <div class="aeris-uav-wrap ${isSelected ? 'is-selected' : ''} ${isOffline ? 'is-offline' : ''}">
      ${scanRingHtml}
      ${selectRingHtml}
      <div class="aeris-uav-rotator" style="transform:rotate(${deg.toFixed(1)}deg);">
        <svg viewBox="0 0 64 64" class="aeris-uav-svg" aria-hidden="true">
          <!-- Contrasting dark backing silhouette -->
          <g stroke="#0b0f14" stroke-linecap="round" stroke-linejoin="round" fill="none">
            <line x1="15" y1="15" x2="49" y2="49" stroke-width="8"/>
            <line x1="49" y1="15" x2="15" y2="49" stroke-width="8"/>
            <circle cx="15" cy="15" r="10.5" stroke-width="4.2"/>
            <circle cx="49" cy="15" r="10.5" stroke-width="4.2"/>
            <circle cx="15" cy="49" r="10.5" stroke-width="4.2"/>
            <circle cx="49" cy="49" r="10.5" stroke-width="4.2"/>
            <path d="M32 10 L40 23 L40 43 L35 50 L29 50 L24 43 L24 23 Z" stroke-width="4.5"/>
          </g>
          <!-- Arms -->
          <line x1="15" y1="15" x2="27" y2="27" stroke="${armStroke}" stroke-width="4.2" stroke-linecap="round"/>
          <line x1="49" y1="15" x2="37" y2="27" stroke="${armStroke}" stroke-width="4.2" stroke-linecap="round"/>
          <line x1="15" y1="49" x2="27" y2="37" stroke="${armStroke}" stroke-width="4.2" stroke-linecap="round"/>
          <line x1="49" y1="49" x2="37" y2="37" stroke="${armStroke}" stroke-width="4.2" stroke-linecap="round"/>
          <!-- 4 Rotors -->
          <circle cx="15" cy="15" r="9.5" fill="${rotorFill}" stroke="${rotorStroke}" stroke-width="1.8"/>
          <circle cx="49" cy="15" r="9.5" fill="${rotorFill}" stroke="${rotorStroke}" stroke-width="1.8"/>
          <circle cx="15" cy="49" r="9.5" fill="${rotorFill}" stroke="${rotorStroke}" stroke-width="1.8"/>
          <circle cx="49" cy="49" r="9.5" fill="${rotorFill}" stroke="${rotorStroke}" stroke-width="1.8"/>
          <circle cx="15" cy="15" r="2.2" fill="${bodyFill}" stroke="#0b0f14" stroke-width="1"/>
          <circle cx="49" cy="15" r="2.2" fill="${bodyFill}" stroke="#0b0f14" stroke-width="1"/>
          <circle cx="15" cy="49" r="2.2" fill="${bodyFill}" stroke="#0b0f14" stroke-width="1"/>
          <circle cx="49" cy="49" r="2.2" fill="${bodyFill}" stroke="#0b0f14" stroke-width="1"/>
          <!-- Central fuselage + clear forward nose -->
          <path d="M32 11 L39 23 L39 43 L35 49 L29 49 L25 43 L25 23 Z" fill="${bodyFill}" stroke="${strokeMain}" stroke-width="1.8" stroke-linejoin="round"/>
          <polygon points="32,8.5 36.2,17.5 27.8,17.5" fill="#f8fafc" stroke="#0b0f14" stroke-width="1"/>
          <circle cx="32" cy="31" r="3.4" fill="#0b0f14" stroke="#f8fafc" stroke-width="1"/>
        </svg>
      </div>
      ${badgeHtml}
      <div class="aeris-uav-label" style="border-color:${isOffline ? '#ef4444' : colorHex};">
        <span class="ul-id">${label}</span>
        <span class="ul-bat ${typeof battery === 'number' && battery < 25 ? 'low' : ''}">${batStr}</span>
        <span class="ul-st">${statusText}</span>
      </div>
    </div>`;
}

/**
 * Human-shaped survivor detection GIS pin with Incident ID & priority badge.
 */
export function buildSurvivorMarkerHtml(inc) {
  const prio = (inc?.priority || 'MEDIUM').toUpperCase();
  const shortPrio = prio === 'CRITICAL' ? 'CRIT' : prio === 'MEDIUM' ? 'MED' : prio;
  const fill = prio === 'CRITICAL' ? '#ef4444' : prio === 'HIGH' ? '#f59e0b' : '#22c55e';
  const idTxt = inc?.incident_id || 'DETECT';

  return `
    <div class="aeris-survivor-wrap">
      <div class="aeris-survivor-pin" style="background:${fill};">
        <svg viewBox="0 0 32 32" class="aeris-survivor-svg" aria-hidden="true">
          <circle cx="16" cy="7.5" r="4" fill="#f8fafc" stroke="#0b0f14" stroke-width="1.6"/>
          <path d="M9 28 L10.5 17 L8 13.5 C8 12 9.5 11.5 11 12.2 L16 14.5 L21 12.2 C22.5 11.5 24 12 24 13.5 L21.5 17 L23 28 L19.2 28 L18 21.5 L16 21.5 L14 21.5 L12.8 28 Z" fill="#f8fafc" stroke="#0b0f14" stroke-width="1.5" stroke-linejoin="round"/>
        </svg>
      </div>
      <div class="aeris-survivor-tag">
        <span class="sp-id">${idTxt}</span>
        <span class="sp-prio" style="color:${fill};">${shortPrio}</span>
      </div>
    </div>`;
}

export function buildBaseMarkerHtml(label = 'BASE') {
  return `
    <div class="aeris-base-wrap">
      <svg viewBox="0 0 32 32" class="aeris-base-svg" aria-hidden="true">
        <polygon points="10,3 22,3 29,10 29,22 22,29 10,29 3,22 3,10" fill="#0f172a" stroke="#22b8cf" stroke-width="2.2"/>
        <circle cx="16" cy="16" r="9.5" fill="none" stroke="rgba(34,184,207,0.45)" stroke-width="1.2"/>
        <path d="M11.5 10 V22 M20.5 10 V22 M11.5 16 H20.5" stroke="#f8fafc" stroke-width="2.4" stroke-linecap="round"/>
      </svg>
      <span class="aeris-base-lbl">${label}</span>
    </div>`;
}

export function buildHazardSectorSymbolHtml(hazard) {
  if (hazard === 'fire') {
    return `
      <div class="aeris-hazard-sym fire" title="Active Fire Sector">
        <svg viewBox="0 0 28 28" width="16" height="16" aria-hidden="true">
          <polygon points="14,2 26,24 2,24" fill="#7f1d1d" stroke="#ef4444" stroke-width="2" stroke-linejoin="round"/>
          <path d="M14 9 C16 12 17.5 14 17.5 16.5 A3.5 3.5 0 0 1 10.5 16.5 C10.5 14.5 12 12.5 13 11.5 C13.2 13 14 13.8 14.5 14 C14.2 12 14 10.5 14 9 Z" fill="#fca5a5"/>
        </svg>
      </div>`;
  }
  return `
    <div class="aeris-hazard-sym smoke" title="Smoke Zone Sector">
      <svg viewBox="0 0 28 28" width="14" height="14" aria-hidden="true">
        <rect x="3" y="3" width="22" height="22" rx="4" fill="#451a03" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="3,2"/>
        <path d="M8 18 C6.8 18 6 17 6 15.8 C6 14.6 6.9 13.7 8.1 13.6 C8.5 11.6 10.3 10.2 12.4 10.2 C14.7 10.2 16.6 11.9 16.8 14.1 C17.1 14 17.5 14 17.8 14 C19.6 14 21 15.3 21 17 C21 18.6 19.6 19.8 17.9 19.8 H9 C8.6 19.8 8.3 19.7 8 19.6 Z" fill="#fcd34d" opacity="0.9"/>
      </svg>
    </div>`;
}
