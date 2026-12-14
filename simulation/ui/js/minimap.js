import { droneIndexFromId, fleetColor, formatDroneId, hexToRgba } from './utils.js';

export function initMinimap(state, onSelectDrone) {
  const canvas = document.getElementById('minimap');
  if (!canvas) return { drawMinimap: () => {} };
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const PAD = 6;
  const INNER_W = W - PAD * 2;
  const INNER_H = H - PAD * 2;

  canvas.addEventListener('click', (e) => {
    const rect = canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * W;
    const cy = ((e.clientY - rect.top) / rect.height) * H;
    let bestId = null;
    let bestDist = 16;
    state.droneOrder.forEach((did) => {
      const fv = state.fleetVisuals[did];
      if (!fv) return;
      const dx = PAD + (fv.curPos.x / state.GRID) * INNER_W;
      const dy = PAD + (fv.curPos.z / state.GRID) * INNER_H;
      const dist = Math.hypot(cx - dx, cy - dy);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = did;
      }
    });
    if (bestId && onSelectDrone) {
      onSelectDrone(bestId);
    }
  });

  function drawMinimap() {
    const { GRID, SECTORS, BASE, sectorData, groundTruthHazards, discoveredSurvivors, droneOrder, fleetVisuals, wind, cameraMode, activeDroneIdx } = state;
    const CELL_PX = INNER_W / SECTORS;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1118';
    ctx.fillRect(0, 0, W, H);

    // Sector cells
    for (let r = 0; r < SECTORS; r++) {
      for (let c = 0; c < SECTORS; c++) {
        const sid = `S${r}_${c}`;
        const sec = sectorData[sid] || {};
        const hz = sec.discovered ? (sec.hazard || groundTruthHazards[sid] || 'clear') : (groundTruthHazards[sid] || 'clear');
        const discovered = !!sec.discovered;
        const thermal = !!sec.thermal_scanned;
        const assigned = !!sec.assigned_to && !thermal;

        let fill = '#131d28';
        let stroke = 'rgba(148, 163, 184, 0.14)';
        if (hz === 'fire') {
          fill = thermal ? '#7f1d1d' : '#450a0a';
          stroke = 'rgba(239, 68, 68, 0.55)';
        } else if (hz === 'smoke') {
          fill = thermal ? '#78350f' : '#3a220b';
          stroke = 'rgba(245, 158, 11, 0.42)';
        } else if (thermal) {
          fill = '#0f3d3e';
          stroke = 'rgba(34, 197, 94, 0.45)';
        } else if (discovered) {
          fill = '#192634';
          stroke = 'rgba(56, 189, 248, 0.22)';
        }

        const x = PAD + c * CELL_PX;
        const y = PAD + r * CELL_PX;
        ctx.fillStyle = fill;
        ctx.fillRect(x + 1, y + 1, CELL_PX - 2, CELL_PX - 2);
        ctx.strokeStyle = assigned ? 'rgba(34, 184, 207, 0.7)' : stroke;
        ctx.lineWidth = assigned ? 1.2 : 0.7;
        ctx.strokeRect(x + 1, y + 1, CELL_PX - 2, CELL_PX - 2);
      }
    }

    // Emergency Base marker
    const bx = PAD + (BASE.x / GRID) * INNER_W;
    const by = PAD + (BASE.z / GRID) * INNER_H;
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = '#22b8cf';
    ctx.lineWidth = 1.4;
    ctx.fillRect(bx - 7, by - 7, 14, 14);
    ctx.strokeRect(bx - 7, by - 7, 14, 14);
    ctx.fillStyle = '#22b8cf';
    ctx.font = 'bold 8px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('H', bx, by + 3);

    // Discovered Survivors ONLY (never reveal undiscovered survivors)
    (discoveredSurvivors || []).forEach((s) => {
      const pos = s.pos || s;
      const sx = PAD + (pos[0] / GRID) * INNER_W;
      const sy = PAD + (pos[2] / GRID) * INNER_H;
      const expired = !!s.expired;

      ctx.beginPath();
      ctx.arc(sx, sy, 4.2, 0, Math.PI * 2);
      ctx.fillStyle = expired ? '#64748b' : '#22c55e';
      ctx.fill();
      ctx.strokeStyle = '#0b1118';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      if (!expired) {
        ctx.beginPath();
        ctx.arc(sx, sy, 7.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(34, 197, 94, 0.45)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    });

    // Drones, trails, targets
    const isSingleCam = ['follow', 'drone_cam', 'thermal'].includes(cameraMode);
    const activeDid = droneOrder[activeDroneIdx];

    droneOrder.forEach((did) => {
      const fv = fleetVisuals[did];
      if (!fv) return;
      const d = fv.serverData || {};
      const idx = droneIndexFromId(did);
      const col = fleetColor(idx);
      const isOffline = d.status === 'offline';
      const isFocused = isSingleCam && did === activeDid;

      // Path trail
      if (fv.trail && fv.trail.length > 1) {
        ctx.beginPath();
        ctx.strokeStyle = hexToRgba(col, isOffline ? 0.15 : 0.42);
        ctx.lineWidth = 1.1;
        fv.trail.forEach((pt, pi) => {
          const px = PAD + (pt.x / GRID) * INNER_W;
          const py = PAD + (pt.z / GRID) * INNER_H;
          if (pi === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.stroke();
      }

      const dx = PAD + (fv.curPos.x / GRID) * INNER_W;
      const dy = PAD + (fv.curPos.z / GRID) * INNER_H;

      // Dashed target vector
      if (!isOffline && d.target_sector) {
        let tx = null;
        let ty = null;
        if (d.target_sector === '__RECALL__') {
          tx = bx;
          ty = by;
        } else if (sectorData[d.target_sector]?.center) {
          const [cx, cz] = sectorData[d.target_sector].center;
          tx = PAD + (cx / GRID) * INNER_W;
          ty = PAD + (cz / GRID) * INNER_H;
        }
        if (tx !== null && ty !== null) {
          ctx.beginPath();
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = d.target_sector === '__RECALL__' ? 'rgba(245, 158, 11, 0.65)' : hexToRgba(col, 0.55);
          ctx.lineWidth = 1;
          ctx.moveTo(dx, dy);
          ctx.lineTo(tx, ty);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Sensor ring
      if (!isOffline) {
        const sr = ((state.SETTINGS.thermal_scan_radius || 12) / GRID) * INNER_W;
        ctx.beginPath();
        ctx.arc(dx, dy, sr, 0, Math.PI * 2);
        ctx.strokeStyle = d.status === 'scanning' ? 'rgba(34, 184, 207, 0.7)' : hexToRgba(col, 0.24);
        ctx.lineWidth = d.status === 'scanning' ? 1.4 : 0.8;
        ctx.stroke();
      }

      // Drone marker
      ctx.beginPath();
      ctx.arc(dx, dy, isFocused ? 6.5 : 5, 0, Math.PI * 2);
      ctx.fillStyle = isOffline ? '#475569' : col;
      ctx.fill();
      ctx.strokeStyle = isFocused ? '#ffffff' : '#0b1118';
      ctx.lineWidth = isFocused ? 1.6 : 1;
      ctx.stroke();

      ctx.fillStyle = '#0b1118';
      ctx.font = 'bold 7px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(formatDroneId(did).replace('D-0', '').replace('D-', ''), dx, dy + 2.5);
    });

    // Wind compass badge in top-right corner
    if (wind) {
      const wx = W - 22;
      const wy = 22;
      const rad = ((wind.angle_deg ?? 45) * Math.PI) / 180;
      ctx.save();
      ctx.translate(wx, wy);
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(11, 17, 24, 0.82)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.rotate(rad);
      ctx.beginPath();
      ctx.moveTo(0, -9);
      ctx.lineTo(3.5, 4);
      ctx.lineTo(0, 1.5);
      ctx.lineTo(-3.5, 4);
      ctx.closePath();
      ctx.fillStyle = '#22b8cf';
      ctx.fill();
      ctx.restore();
    }
  }

  return { drawMinimap };
}
