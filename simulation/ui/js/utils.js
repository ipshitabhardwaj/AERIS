// Shared geometry, terrain elevation, formatting, and color utilities for AERIS.

export const DRONE_FLY_HEIGHT = 12.5;

export const FLEET_PALETTE = [
  '#22b8cf', // D-01 Teal
  '#38bdf8', // D-02 Sky
  '#a78bfa', // D-03 Violet
  '#f59e0b', // D-04 Amber
  '#34d399', // D-05 Mint
  '#fb7185', // D-06 Rose
  '#60a5fa', // D-07 Blue
  '#facc15', // D-08 Gold
];

export function fleetColor(idx) {
  return FLEET_PALETTE[idx % FLEET_PALETTE.length];
}

export function formatDroneId(droneId) {
  if (!droneId) return 'FLEET';
  const m = String(droneId).match(/^drone_(\d+)$/i);
  if (m) return `D-${String(m[1]).padStart(2, '0')}`;
  return String(droneId).toUpperCase();
}

export function droneIndexFromId(droneId) {
  const m = String(droneId || '').match(/(\d+)$/);
  return m ? Math.max(0, parseInt(m[1], 10) - 1) : 0;
}

export function formatDuration(totalSec) {
  const s = Math.max(0, Math.floor(totalSec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Deterministic natural terrain elevation compatible with the 200x200 simulation grid.
 * Keeps base camp (0..36, 0..36) and main access road flat, with gentle hills and a scenic ridge.
 */
export function getTerrainHeight(x, z) {
  // Flatten base camp zone
  const baseDist = Math.hypot(x - 14, z - 14);
  const baseFlatten = smoothstep(14, 34, baseDist);

  // Flatten center outpost clearing
  const centerDist = Math.hypot(x - 100, z - 100);
  const centerFlatten = smoothstep(8, 22, centerDist);

  // Subtle rolling hills
  const n1 = Math.sin(x * 0.032) * Math.cos(z * 0.028) * 2.2;
  const n2 = Math.sin((x + z) * 0.055) * 0.9;
  const n3 = Math.cos(x * 0.09 - z * 0.07) * 0.45;

  // Scenic mountain ridge near far-west / north-west boundary (178, 32)
  const ridgeDist = Math.hypot(x - 178, z - 32);
  const ridge = Math.max(0, 1 - ridgeDist / 38);
  const ridgeH = ridge * ridge * 11.5;

  // Secondary gentle knoll near (30, 172)
  const knollDist = Math.hypot(x - 32, z - 172);
  const knoll = Math.max(0, 1 - knollDist / 32);
  const knollH = knoll * knoll * 5.2;

  // Road corridor flattening along curved path from (18,18) -> (100,98) -> (178,175)
  const roadDist = distanceToRoad(x, z);
  const roadFlatten = smoothstep(2.8, 9.0, roadDist);

  const raw = Math.max(0, 1.4 + n1 + n2 + n3) + ridgeH + knollH;
  return raw * baseFlatten * centerFlatten * roadFlatten;
}

/**
 * Parametric piecewise road centerline across the 200x200 forest map.
 */
export const ROAD_POINTS = [
  [16, 16],
  [36, 38],
  [65, 58],
  [98, 96],
  [132, 118],
  [164, 152],
  [188, 184],
];

export const TRAIL_POINTS = [
  [98, 96],
  [112, 66],
  [136, 48],
  [158, 42],
];

function pointToSegmentDist(px, pz, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const wx = px - ax;
  const wz = pz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-6) return Math.hypot(px - ax, pz - az);
  const t = clamp((wx * vx + wz * vz) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * vx), pz - (az + t * vz));
}

export function distanceToRoad(x, z) {
  let minD = Infinity;
  for (let i = 0; i < ROAD_POINTS.length - 1; i++) {
    const [ax, az] = ROAD_POINTS[i];
    const [bx, bz] = ROAD_POINTS[i + 1];
    minD = Math.min(minD, pointToSegmentDist(x, z, ax, az, bx, bz));
  }
  return minD;
}

export function distanceToTrail(x, z) {
  let minD = Infinity;
  for (let i = 0; i < TRAIL_POINTS.length - 1; i++) {
    const [ax, az] = TRAIL_POINTS[i];
    const [bx, bz] = TRAIL_POINTS[i + 1];
    minD = Math.min(minD, pointToSegmentDist(x, z, ax, az, bx, bz));
  }
  return minD;
}

export function statusBadgeClass(opStatus) {
  const s = (opStatus || '').toLowerCase();
  if (s.includes('offline')) return 'status-offline';
  if (s.includes('scanning')) return 'status-scanning';
  if (s.includes('investigating')) return 'status-investigating';
  if (s.includes('returning')) return 'status-returning';
  if (s.includes('charging')) return 'status-charging';
  if (s.includes('searching')) return 'status-searching';
  return 'status-ready';
}

export function hexToRgba(hex, alpha) {
  const clean = (hex || '#22b8cf').replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 34;
  const g = parseInt(clean.slice(2, 4), 16) || 184;
  const b = parseInt(clean.slice(4, 6), 16) || 207;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
