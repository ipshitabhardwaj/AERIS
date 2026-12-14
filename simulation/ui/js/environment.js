import * as THREE from 'three';
import {
  distanceToRoad,
  distanceToTrail,
  getTerrainHeight,
} from './utils.js';

function seededRandom(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function createTerrainGrainTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(128, 128);
  const rand = seededRandom(4242);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 228 + Math.floor(rand() * 27);
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(24, 24);
  return tex;
}

export function initEnvironment(state, scene) {
  const { GRID, SECTORS, CELL, BASE } = state;
  const envGroup = new THREE.Group();
  scene.add(envGroup);

  // ─── 1. NATURAL ELEVATION TERRAIN ───
  const segs = 72;
  const terrainGeo = new THREE.PlaneGeometry(GRID + 40, GRID + 40, segs, segs);
  terrainGeo.rotateX(-Math.PI / 2);
  const posAttr = terrainGeo.attributes.position;
  const baseColors = new Float32Array(posAttr.count * 3);
  const thermalTerrainColors = new Float32Array(posAttr.count * 3);

  const cGrass = new THREE.Color(0x3f6237);
  const cMoss = new THREE.Color(0x2e4d2d);
  const cRoad = new THREE.Color(0x7c6a52);
  const cTrail = new THREE.Color(0x695a46);
  const cBaseApron = new THREE.Color(0x475569);
  const cRock = new THREE.Color(0x645e56);
  const cTemp = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const wx = posAttr.getX(i) + GRID / 2;
    const wz = posAttr.getZ(i) + GRID / 2;
    posAttr.setX(i, wx);
    posAttr.setZ(i, wz);

    const h = getTerrainHeight(wx, wz);
    posAttr.setY(i, h);

    const dRoad = distanceToRoad(wx, wz);
    const dTrail = distanceToTrail(wx, wz);
    const dBase = Math.hypot(wx - 11, wz - 11);

    const variation = (Math.sin(wx * 0.11) + Math.cos(wz * 0.13)) * 0.5;
    cTemp.copy(variation > 0 ? cGrass : cMoss);

    if (h > 4.2) {
      const rockT = Math.min(1, (h - 4.2) / 5.0);
      cTemp.lerp(cRock, rockT);
    }
    if (dTrail < 1.8) {
      const tT = 1 - Math.max(0, dTrail - 0.6) / 1.2;
      cTemp.lerp(cTrail, Math.min(1, tT * 0.85));
    }
    if (dRoad < 3.2) {
      const rT = 1 - Math.max(0, dRoad - 1.5) / 1.7;
      cTemp.lerp(cRoad, Math.min(1, rT));
    }
    if (dBase < 16) {
      const bT = 1 - Math.max(0, dBase - 10) / 6;
      cTemp.lerp(cBaseApron, Math.min(1, bT * 0.9));
    }

    baseColors[i * 3] = cTemp.r;
    baseColors[i * 3 + 1] = cTemp.g;
    baseColors[i * 3 + 2] = cTemp.b;

    // Cool thermal background terrain palette (deep indigo/navy)
    const irVal = 0.08 + Math.min(0.18, h * 0.015);
    thermalTerrainColors[i * 3] = irVal * 0.55;
    thermalTerrainColors[i * 3 + 1] = irVal * 0.85;
    thermalTerrainColors[i * 3 + 2] = irVal * 1.9;
  }

  terrainGeo.setAttribute('color', new THREE.BufferAttribute(baseColors.slice(), 3));
  terrainGeo.computeVertexNormals();

  const grainTex = createTerrainGrainTexture();
  const terrainMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: grainTex,
    roughness: 0.92,
    metalness: 0.04,
  });
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = true;
  envGroup.add(terrainMesh);

  // Scenic forest pond in natural clearing (62, 136)
  const pondX = 62;
  const pondZ = 136;
  const pondY = getTerrainHeight(pondX, pondZ) + 0.08;
  const pondMesh = new THREE.Mesh(
    new THREE.CircleGeometry(7.2, 24),
    new THREE.MeshStandardMaterial({
      color: 0x1d4e6b,
      roughness: 0.16,
      metalness: 0.35,
      transparent: true,
      opacity: 0.88,
    })
  );
  pondMesh.rotation.x = -Math.PI / 2;
  pondMesh.position.set(pondX, pondY, pondZ);
  pondMesh.receiveShadow = true;
  envGroup.add(pondMesh);

  // ─── 2. EMERGENCY RESPONSE BASE & DRONE LANDING PADS ───
  const baseGroup = new THREE.Group();
  const baseH = getTerrainHeight(10, 10);
  baseGroup.position.set(0, baseH, 0);
  envGroup.add(baseGroup);

  const concreteMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85, metalness: 0.1 });
  const padMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7, metalness: 0.2 });
  const markingMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.5 });
  const tealTrimMat = new THREE.MeshStandardMaterial({ color: 0x22b8cf, emissive: 0x0e7490, emissiveIntensity: 0.35, roughness: 0.35 });
  const shelterMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.55, metalness: 0.3 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.65, metalness: 0.35 });
  const windowMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.45, roughness: 0.2 });

  // Main tarmac apron covering pads
  const apron = new THREE.Mesh(new THREE.BoxGeometry(20, 0.25, 16), concreteMat);
  apron.position.set(10, 0.12, 8);
  apron.receiveShadow = true;
  baseGroup.add(apron);

  // 5 Drone Landing Pads aligned with backend pad_offsets around (BASE.x=5, BASE.z=5)
  const padOffsets = [[0, 0], [5, 0], [0, 5], [5, 5], [10, 0]];
  const padGeo = new THREE.CylinderGeometry(1.75, 1.85, 0.12, 16);
  const padRingGeo = new THREE.RingGeometry(1.15, 1.38, 20);
  const hBarGeo = new THREE.BoxGeometry(0.18, 0.03, 0.95);
  const hCrossGeo = new THREE.BoxGeometry(0.65, 0.03, 0.18);

  padOffsets.forEach(([ox, oz]) => {
    const px = BASE.x + ox;
    const pz = BASE.z + oz;
    const pad = new THREE.Mesh(padGeo, padMat);
    pad.position.set(px, 0.26, pz);
    pad.receiveShadow = true;
    baseGroup.add(pad);

    const ring = new THREE.Mesh(padRingGeo, tealTrimMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(px, 0.33, pz);
    baseGroup.add(ring);

    const hLeft = new THREE.Mesh(hBarGeo, markingMat);
    hLeft.position.set(px - 0.28, 0.33, pz);
    const hRight = new THREE.Mesh(hBarGeo, markingMat);
    hRight.position.set(px + 0.28, 0.33, pz);
    const hMid = new THREE.Mesh(hCrossGeo, markingMat);
    hMid.position.set(px, 0.33, pz);
    baseGroup.add(hLeft, hRight, hMid);
  });

  // Command & Operations Shelter
  const hq = new THREE.Mesh(new THREE.BoxGeometry(7.5, 3.2, 4.2), shelterMat);
  hq.position.set(15.5, 1.75, 12.8);
  hq.castShadow = true;
  hq.receiveShadow = true;
  baseGroup.add(hq);

  const hqRoof = new THREE.Mesh(new THREE.BoxGeometry(7.9, 0.3, 4.6), roofMat);
  hqRoof.position.set(15.5, 3.45, 12.8);
  hqRoof.castShadow = true;
  baseGroup.add(hqRoof);

  const hqStripe = new THREE.Mesh(new THREE.BoxGeometry(7.58, 0.24, 4.28), tealTrimMat);
  hqStripe.position.set(15.5, 2.75, 12.8);
  baseGroup.add(hqStripe);

  const hqWin = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.95, 0.12), windowMat);
  hqWin.position.set(15.5, 1.95, 10.68);
  baseGroup.add(hqWin);

  // Rooftop solar panels on Command Shelter
  const solarMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.2, metalness: 0.75 });
  for (let s = 0; s < 2; s++) {
    const panel = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.1, 1.8), solarMat);
    panel.position.set(13.8 + s * 3.2, 3.75, 12.8);
    panel.rotation.x = -0.22;
    baseGroup.add(panel);
  }

  // Telemetry & Comms Mast
  const mastBase = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.65, 1.0, 8), roofMat);
  mastBase.position.set(2.2, 0.6, 13.8);
  const mastPole = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.32, 13.5, 8), concreteMat);
  mastPole.position.set(2.2, 7.2, 13.8);
  mastPole.castShadow = true;
  const mastDish = new THREE.Mesh(new THREE.SphereGeometry(0.65, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5), markingMat);
  mastDish.rotation.x = Math.PI * 0.35;
  mastDish.position.set(2.2, 11.4, 13.4);
  const mastBeacon = new THREE.Mesh(new THREE.SphereGeometry(0.32, 10, 10), tealTrimMat);
  mastBeacon.position.set(2.2, 14.1, 13.8);
  baseGroup.add(mastBase, mastPole, mastDish, mastBeacon);

  // Supply crates
  const crateMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.75 });
  for (const [cx, cz] of [[10.2, 13.5], [11.4, 13.8], [1.8, 11.2]]) {
    const crate = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.8, 0.95), crateMat);
    crate.position.set(cx, 0.6, cz);
    crate.castShadow = true;
    baseGroup.add(crate);
  }

  // ─── 3. CONVINCING BUILDINGS & WATCHTOWER ───
  const wallTimber = new THREE.MeshStandardMaterial({ color: 0x6b5344, roughness: 0.85 });
  const wallStone = new THREE.MeshStandardMaterial({ color: 0x57534e, roughness: 0.9 });
  const cabinRoofMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.7, metalness: 0.25 });
  const warmWinMat = new THREE.MeshStandardMaterial({ color: 0xfde68a, emissive: 0xf59e0b, emissiveIntensity: 0.35, roughness: 0.3 });

  function spawnStructure(cx, cz, yaw = 0, isOutpost = false) {
    const h = getTerrainHeight(cx, cz);
    const g = new THREE.Group();
    const w = isOutpost ? 7.2 : 5.2;
    const d = isOutpost ? 5.6 : 4.2;
    const bh = isOutpost ? 3.2 : 2.6;

    const plinth = new THREE.Mesh(new THREE.BoxGeometry(w + 1.2, 0.5, d + 1.2), wallStone);
    plinth.position.y = 0.2;
    plinth.receiveShadow = true;
    g.add(plinth);

    const body = new THREE.Mesh(new THREE.BoxGeometry(w, bh, d), isOutpost ? wallStone : wallTimber);
    body.position.y = 0.45 + bh / 2;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);

    const roofGeo = new THREE.ConeGeometry(Math.max(w, d) * 0.78, 2.3, 4);
    roofGeo.rotateY(Math.PI / 4);
    const roof = new THREE.Mesh(roofGeo, cabinRoofMat);
    roof.position.y = 0.45 + bh + 1.1;
    roof.scale.set(1.0, 1.0, d / w);
    roof.castShadow = true;
    g.add(roof);

    const win1 = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.8, 0.1), warmWinMat);
    win1.position.set(-w * 0.2, 0.45 + bh * 0.55, d / 2 + 0.04);
    const win2 = win1.clone();
    win2.position.x = w * 0.2;
    g.add(win1, win2);

    const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.65, 2.2, 0.65), wallStone);
    chimney.position.set(-w * 0.25, 0.45 + bh + 0.9, -d * 0.2);
    g.add(chimney);

    g.position.set(cx, h, cz);
    g.rotation.y = yaw;
    envGroup.add(g);
  }

  // Center Ranger Outpost
  spawnStructure(100, 100, 0.35, true);

  // Scattered clearings structures (deterministic placement)
  const buildingSites = [
    [46, 48, 0.5],
    [138, 46, -0.4],
    [166, 142, 0.9],
    [72, 162, 0.2],
    [152, 92, -0.8],
    [48, 122, 1.1],
  ];
  buildingSites.forEach(([bx, bz, yaw]) => spawnStructure(bx, bz, yaw, false));

  // Fire Watchtower on knoll (32, 172)
  {
    const wtX = 32;
    const wtZ = 172;
    const wtH = getTerrainHeight(wtX, wtZ);
    const wt = new THREE.Group();
    const legGeo = new THREE.CylinderGeometry(0.14, 0.18, 9.5, 6);
    for (const [lx, lz] of [[-1.3, -1.3], [1.3, -1.3], [-1.3, 1.3], [1.3, 1.3]]) {
      const leg = new THREE.Mesh(legGeo, wallTimber);
      leg.position.set(lx * 0.85, 4.75, lz * 0.85);
      leg.castShadow = true;
      wt.add(leg);
    }
    const deck = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.3, 3.8), wallTimber);
    deck.position.y = 9.5;
    const cab = new THREE.Mesh(new THREE.BoxGeometry(2.8, 2.2, 2.8), wallStone);
    cab.position.y = 10.7;
    cab.castShadow = true;
    const cabWin = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.85, 2.9), warmWinMat);
    cabWin.position.y = 11.0;
    const cabRoof = new THREE.Mesh(new THREE.ConeGeometry(2.6, 1.4, 4), cabinRoofMat);
    cabRoof.rotation.y = Math.PI / 4;
    cabRoof.position.y = 12.5;
    wt.add(deck, cab, cabWin, cabRoof);
    wt.position.set(wtX, wtH, wtZ);
    envGroup.add(wt);
  }

  // ─── 4. INSTANCED FOREST VEGETATION ───
  const qualityTreeCounts = { low: 180, balanced: 340, high: 520 };
  const targetTreeCount = qualityTreeCounts[state.qualityPreset] || 340;
  const rockCount = state.qualityPreset === 'low' ? 35 : 70;

  const trunkGeo = new THREE.CylinderGeometry(0.22, 0.36, 4.2, 6);
  const pineLowerGeo = new THREE.ConeGeometry(1.9, 4.2, 7);
  const pineUpperGeo = new THREE.ConeGeometry(1.35, 3.4, 7);
  const broadleafGeo = new THREE.DodecahedronGeometry(1.85, 1);
  const rockGeo = new THREE.DodecahedronGeometry(1.0, 0);

  const trunkMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82 });
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.92 });

  const pineSites = [];
  const leafSites = [];
  const rand = seededRandom(1337);

  let attempts = 0;
  while (pineSites.length + leafSites.length < targetTreeCount && attempts < targetTreeCount * 8) {
    attempts++;
    const tx = 6 + rand() * (GRID - 12);
    const tz = 6 + rand() * (GRID - 12);

    // Keep base camp, roads, trails, pond, and structures clear
    if (tx < 30 && tz < 30) continue;
    if (distanceToRoad(tx, tz) < 4.5) continue;
    if (distanceToTrail(tx, tz) < 2.6) continue;
    if (Math.hypot(tx - pondX, tz - pondZ) < 9.5) continue;
    if (Math.hypot(tx - 100, tz - 100) < 11.0) continue;
    if (Math.hypot(tx - 32, tz - 172) < 6.0) continue;
    if (buildingSites.some(([bx, bz]) => Math.hypot(tx - bx, tz - bz) < 7.0)) continue;

    const r = Math.min(SECTORS - 1, Math.floor(tz / CELL));
    const c = Math.min(SECTORS - 1, Math.floor(tx / CELL));
    const sid = `S${r}_${c}`;
    const h = getTerrainHeight(tx, tz);
    const scale = 0.72 + rand() * 0.85;
    const isPine = rand() < 0.68;
    const entry = {
      x: tx,
      y: h,
      z: tz,
      scale,
      sid,
      rotY: rand() * Math.PI * 2,
      shade: 0.82 + rand() * 0.36,
      isPine,
    };
    if (isPine) pineSites.push(entry);
    else leafSites.push(entry);
  }

  const totalTrunks = pineSites.length + leafSites.length;
  const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, Math.max(1, totalTrunks));
  const pineLowerInst = new THREE.InstancedMesh(pineLowerGeo, canopyMat, Math.max(1, pineSites.length));
  const pineUpperInst = new THREE.InstancedMesh(pineUpperGeo, canopyMat, Math.max(1, pineSites.length));
  const leafInst = new THREE.InstancedMesh(broadleafGeo, canopyMat, Math.max(1, leafSites.length));

  const castTreeShadows = state.qualityPreset === 'high';
  trunkInst.castShadow = castTreeShadows;
  pineLowerInst.castShadow = castTreeShadows;
  pineUpperInst.castShadow = castTreeShadows;
  leafInst.castShadow = castTreeShadows;

  envGroup.add(trunkInst, pineLowerInst, pineUpperInst, leafInst);

  // Rocks
  const rockInst = new THREE.InstancedMesh(rockGeo, rockMat, rockCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < rockCount; i++) {
    let rx, rz;
    for (let k = 0; k < 10; k++) {
      rx = 8 + rand() * (GRID - 16);
      rz = 8 + rand() * (GRID - 16);
      if (rx > 28 || rz > 28) break;
    }
    const ry = getTerrainHeight(rx, rz);
    const rs = 0.45 + rand() * 1.1;
    dummy.position.set(rx, ry + rs * 0.35, rz);
    dummy.rotation.set(rand() * 2, rand() * 3, rand() * 2);
    dummy.scale.set(rs * 1.2, rs * 0.65, rs);
    dummy.updateMatrix();
    rockInst.setMatrixAt(i, dummy.matrix);
  }
  rockInst.instanceMatrix.needsUpdate = true;
  envGroup.add(rockInst);

  const healthyTrunkCol = new THREE.Color(0x5c4033);
  const burnedTrunkCol = new THREE.Color(0x1c1917);
  const pineColA = new THREE.Color(0x1f4e2d);
  const pineColB = new THREE.Color(0x275d34);
  const leafColA = new THREE.Color(0x3a6b35);
  const leafColB = new THREE.Color(0x4b7c3a);
  const smokeCanopyCol = new THREE.Color(0x4a5234);
  const burnedCanopyCol = new THREE.Color(0x26211e);

  let isThermalMode = false;

  function updateVegetationAppearance() {
    const tmpCol = new THREE.Color();
    let trunkIdx = 0;

    pineSites.forEach((t, i) => {
      const hz = state.groundTruthHazards[t.sid] || 'clear';
      const isBurned = hz === 'fire';
      const isSmoke = hz === 'smoke';

      // Trunk
      dummy.position.set(t.x, t.y + 2.0 * t.scale, t.z);
      dummy.rotation.set(0, t.rotY, 0);
      dummy.scale.set(t.scale, t.scale, t.scale);
      dummy.updateMatrix();
      trunkInst.setMatrixAt(trunkIdx, dummy.matrix);
      tmpCol.copy(isBurned ? burnedTrunkCol : healthyTrunkCol).multiplyScalar(t.shade);
      if (isThermalMode) tmpCol.setHex(isBurned ? 0xf97316 : 0x1e3a8a);
      trunkInst.setColorAt(trunkIdx, tmpCol);
      trunkIdx++;

      // Canopy tiers (shrink charred canopies in fire zones)
      const cScale = isBurned ? t.scale * 0.35 : t.scale;
      dummy.position.set(t.x, t.y + 4.3 * t.scale, t.z);
      dummy.scale.set(cScale, cScale, cScale);
      dummy.updateMatrix();
      pineLowerInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(t.x, t.y + 6.4 * t.scale, t.z);
      dummy.scale.set(cScale, cScale, cScale);
      dummy.updateMatrix();
      pineUpperInst.setMatrixAt(i, dummy.matrix);

      if (isThermalMode) {
        tmpCol.setHex(isBurned ? 0xfb923c : 0x172554);
      } else if (isBurned) {
        tmpCol.copy(burnedCanopyCol);
      } else if (isSmoke) {
        tmpCol.copy(smokeCanopyCol).multiplyScalar(t.shade);
      } else {
        tmpCol.copy(i % 2 === 0 ? pineColA : pineColB).multiplyScalar(t.shade);
      }
      pineLowerInst.setColorAt(i, tmpCol);
      pineUpperInst.setColorAt(i, tmpCol);
    });

    leafSites.forEach((t, i) => {
      const hz = state.groundTruthHazards[t.sid] || 'clear';
      const isBurned = hz === 'fire';
      const isSmoke = hz === 'smoke';

      dummy.position.set(t.x, t.y + 1.8 * t.scale, t.z);
      dummy.rotation.set(0, t.rotY, 0);
      dummy.scale.set(t.scale, t.scale * 0.9, t.scale);
      dummy.updateMatrix();
      trunkInst.setMatrixAt(trunkIdx, dummy.matrix);
      tmpCol.copy(isBurned ? burnedTrunkCol : healthyTrunkCol).multiplyScalar(t.shade);
      if (isThermalMode) tmpCol.setHex(isBurned ? 0xf97316 : 0x1e3a8a);
      trunkInst.setColorAt(trunkIdx, tmpCol);
      trunkIdx++;

      const cScale = isBurned ? t.scale * 0.25 : t.scale;
      dummy.position.set(t.x, t.y + 4.2 * t.scale, t.z);
      dummy.rotation.set(0.2, t.rotY, 0.1);
      dummy.scale.set(cScale, cScale * 0.85, cScale);
      dummy.updateMatrix();
      leafInst.setMatrixAt(i, dummy.matrix);

      if (isThermalMode) {
        tmpCol.setHex(isBurned ? 0xfb923c : 0x172554);
      } else if (isBurned) {
        tmpCol.copy(burnedCanopyCol);
      } else if (isSmoke) {
        tmpCol.copy(smokeCanopyCol).multiplyScalar(t.shade);
      } else {
        tmpCol.copy(i % 2 === 0 ? leafColA : leafColB).multiplyScalar(t.shade);
      }
      leafInst.setColorAt(i, tmpCol);
    });

    trunkInst.instanceMatrix.needsUpdate = true;
    pineLowerInst.instanceMatrix.needsUpdate = true;
    pineUpperInst.instanceMatrix.needsUpdate = true;
    leafInst.instanceMatrix.needsUpdate = true;
    if (trunkInst.instanceColor) trunkInst.instanceColor.needsUpdate = true;
    if (pineLowerInst.instanceColor) pineLowerInst.instanceColor.needsUpdate = true;
    if (pineUpperInst.instanceColor) pineUpperInst.instanceColor.needsUpdate = true;
    if (leafInst.instanceColor) leafInst.instanceColor.needsUpdate = true;
  }

  // ─── 5. SECTOR OVERLAYS & HAZARD BOUNDARIES ───
  const sectorOverlays = {};
  const tileGeo = new THREE.PlaneGeometry(CELL - 0.8, CELL - 0.8);
  const borderGeo = new THREE.EdgesGeometry(tileGeo);

  for (let r = 0; r < SECTORS; r++) {
    for (let c = 0; c < SECTORS; c++) {
      const sid = `S${r}_${c}`;
      const cx = c * CELL + CELL / 2;
      const cz = r * CELL + CELL / 2;
      const cy = getTerrainHeight(cx, cz) + 0.28;

      const tileMat = new THREE.MeshBasicMaterial({
        color: 0x14b8a6,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const tileMesh = new THREE.Mesh(tileGeo, tileMat);
      tileMesh.rotation.x = -Math.PI / 2;
      tileMesh.position.set(cx, cy, cz);
      envGroup.add(tileMesh);

      const borderMat = new THREE.LineBasicMaterial({
        color: 0x334155,
        transparent: true,
        opacity: 0.16,
      });
      const borderMesh = new THREE.LineSegments(borderGeo, borderMat);
      borderMesh.rotation.x = -Math.PI / 2;
      borderMesh.position.set(cx, cy + 0.04, cz);
      envGroup.add(borderMesh);

      sectorOverlays[sid] = { tileMesh, tileMat, borderMesh, borderMat, r, c, cx, cz, cy };
    }
  }

  // ─── 6. INSTANCED FIRE, EMBER & WIND-RESPONSIVE SMOKE PARTICLES ───
  const pScale = state.qualityPreset === 'low' ? 0.5 : state.qualityPreset === 'high' ? 1.5 : 1.0;
  const MAX_FLAMES = Math.round(180 * pScale);
  const MAX_EMBERS = Math.round(120 * pScale);
  const MAX_SMOKE = Math.round(160 * pScale);

  const flameGeo = new THREE.ConeGeometry(0.85, 3.6, 5);
  const flameMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.88 });
  const flameInst = new THREE.InstancedMesh(flameGeo, flameMat, MAX_FLAMES);
  flameInst.count = 0;
  flameInst.frustumCulled = false;
  envGroup.add(flameInst);

  const emberGeo = new THREE.SphereGeometry(0.18, 5, 5);
  const emberMat = new THREE.MeshBasicMaterial({ color: 0xffedd5, transparent: true, opacity: 0.92 });
  const emberInst = new THREE.InstancedMesh(emberGeo, emberMat, MAX_EMBERS);
  emberInst.count = 0;
  emberInst.frustumCulled = false;
  envGroup.add(emberInst);

  const smokeGeo = new THREE.DodecahedronGeometry(2.4, 1);
  const smokeMat = new THREE.MeshLambertMaterial({ color: 0x889097, transparent: true, opacity: 0.24, depthWrite: false });
  const smokeInst = new THREE.InstancedMesh(smokeGeo, smokeMat, MAX_SMOKE);
  smokeInst.count = 0;
  smokeInst.frustumCulled = false;
  envGroup.add(smokeInst);

  let flameSpecs = [];
  let emberSpecs = [];
  let smokeSpecs = [];
  let lastHazardSignature = '';

  function rebuildHazardEmitters() {
    const fireSids = Object.entries(state.groundTruthHazards)
      .filter(([, h]) => h === 'fire')
      .map(([sid]) => sid);
    const smokeSids = Object.entries(state.groundTruthHazards)
      .filter(([, h]) => h === 'smoke')
      .map(([sid]) => sid);

    const sig = `${fireSids.sort().join(',')}|${smokeSids.sort().join(',')}`;
    if (sig === lastHazardSignature) return;
    lastHazardSignature = sig;

    flameSpecs = [];
    emberSpecs = [];
    smokeSpecs = [];

    const pRand = seededRandom(9901);
    if (fireSids.length > 0) {
      const perFire = Math.max(2, Math.floor(MAX_FLAMES / fireSids.length));
      const embersPerFire = Math.max(1, Math.floor(MAX_EMBERS / fireSids.length));
      for (const sid of fireSids) {
        const ov = sectorOverlays[sid];
        if (!ov) continue;
        for (let i = 0; i < perFire && flameSpecs.length < MAX_FLAMES; i++) {
          const fx = ov.cx + (pRand() - 0.5) * (CELL * 0.78);
          const fz = ov.cz + (pRand() - 0.5) * (CELL * 0.78);
          const fy = getTerrainHeight(fx, fz);
          flameSpecs.push({
            x: fx,
            y: fy,
            z: fz,
            scale: 0.65 + pRand() * 0.9,
            speed: 3.5 + pRand() * 4.5,
            phase: pRand() * Math.PI * 2,
            warmth: pRand(),
          });
        }
        for (let i = 0; i < embersPerFire && emberSpecs.length < MAX_EMBERS; i++) {
          const ex = ov.cx + (pRand() - 0.5) * (CELL * 0.72);
          const ez = ov.cz + (pRand() - 0.5) * (CELL * 0.72);
          const ey = getTerrainHeight(ex, ez);
          emberSpecs.push({
            x: ex,
            y: ey + 0.5,
            z: ez,
            speed: 2.2 + pRand() * 3.0,
            phase: pRand() * 10,
          });
        }
      }
    }

    const smokeSources = [...fireSids, ...smokeSids];
    if (smokeSources.length > 0) {
      const perSmoke = Math.max(1, Math.floor(MAX_SMOKE / smokeSources.length));
      for (const sid of smokeSources) {
        const ov = sectorOverlays[sid];
        if (!ov) continue;
        const isFireSrc = state.groundTruthHazards[sid] === 'fire';
        for (let i = 0; i < perSmoke && smokeSpecs.length < MAX_SMOKE; i++) {
          const sx = ov.cx + (pRand() - 0.5) * (CELL * 0.68);
          const sz = ov.cz + (pRand() - 0.5) * (CELL * 0.68);
          const sy = getTerrainHeight(sx, sz) + (isFireSrc ? 2.2 : 1.0);
          smokeSpecs.push({
            x: sx,
            y: sy,
            z: sz,
            scale: (isFireSrc ? 1.0 : 0.85) + pRand() * 0.75,
            phase: pRand(),
            speed: 0.11 + pRand() * 0.08,
            isFireSrc,
          });
        }
      }
    }

    flameInst.count = flameSpecs.length;
    emberInst.count = emberSpecs.length;
    smokeInst.count = smokeSpecs.length;
    updateVegetationAppearance();
  }

  // ─── 7. SURVIVORS (DISCOVERED ONLY IN NORMAL VIEW; SENSOR-RANGE ONLY IN THERMAL VIEW) ───
  const discoveredGroup = new THREE.Group();
  const thermalContactsGroup = new THREE.Group();
  envGroup.add(discoveredGroup, thermalContactsGroup);
  const discoveredMeshes = new Map();
  const thermalContactMeshes = [];

  function syncDiscoveredSurvivors(details) {
    const keepIds = new Set();
    (details || []).forEach((item) => {
      const id = item.id || `${item.pos[0]},${item.pos[2]}`;
      keepIds.add(id);
      const x = item.pos[0];
      const z = item.pos[2];
      const y = getTerrainHeight(x, z);
      const expired = !!item.expired;

      let entry = discoveredMeshes.get(id);
      if (!entry) {
        const g = new THREE.Group();
        const beaconMat = new THREE.MeshStandardMaterial({
          color: expired ? 0x64748b : 0x22c55e,
          emissive: expired ? 0x334155 : 0x16a34a,
          emissiveIntensity: expired ? 0.2 : 0.75,
          roughness: 0.3,
        });
        const marker = new THREE.Mesh(new THREE.OctahedronGeometry(0.95, 0), beaconMat);
        marker.position.y = 1.4;
        g.add(marker);

        const ringMat = new THREE.MeshBasicMaterial({
          color: expired ? 0x64748b : 0x22c55e,
          transparent: true,
          opacity: 0.45,
          side: THREE.DoubleSide,
        });
        const ring = new THREE.Mesh(new THREE.RingGeometry(1.4, 1.9, 24), ringMat);
        ring.rotation.x = -Math.PI / 2;
        ring.position.y = 0.25;
        g.add(ring);

        g.position.set(x, y, z);
        discoveredGroup.add(g);
        entry = { g, marker, beaconMat, ring, ringMat, expired };
        discoveredMeshes.set(id, entry);
      } else if (entry.expired !== expired) {
        entry.expired = expired;
        entry.beaconMat.color.setHex(expired ? 0x64748b : 0x22c55e);
        entry.beaconMat.emissive.setHex(expired ? 0x334155 : 0x16a34a);
        entry.ringMat.color.setHex(expired ? 0x64748b : 0x22c55e);
      }
    });

    for (const [id, entry] of discoveredMeshes.entries()) {
      if (!keepIds.has(id)) {
        discoveredGroup.remove(entry.g);
        entry.beaconMat.dispose();
        entry.ringMat.dispose();
        discoveredMeshes.delete(id);
      }
    }
  }

  function syncThermalContacts(contacts) {
    thermalContactsGroup.visible = isThermalMode;
    if (!isThermalMode) return;
    const list = contacts || [];
    while (thermalContactMeshes.length < list.length) {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(1.05, 10, 10),
        new THREE.MeshBasicMaterial({ color: 0xfef08a })
      );
      const halo = new THREE.Mesh(
        new THREE.RingGeometry(1.5, 2.2, 20),
        new THREE.MeshBasicMaterial({ color: 0xfef9c3, transparent: true, opacity: 0.85, side: THREE.DoubleSide })
      );
      halo.rotation.x = -Math.PI / 2;
      halo.position.y = -0.8;
      m.add(halo);
      thermalContactsGroup.add(m);
      thermalContactMeshes.push(m);
    }
    thermalContactMeshes.forEach((m, idx) => {
      if (idx < list.length) {
        const c = list[idx];
        const x = c.pos[0];
        const z = c.pos[2];
        m.visible = true;
        m.position.set(x, getTerrainHeight(x, z) + 1.1, z);
        m.material.color.setHex(c.expired ? 0x64748b : (c.detected ? 0x4ade80 : 0xfef08a));
      } else {
        m.visible = false;
      }
    });
  }

  function syncFromWorld(world) {
    if (!world) return;
    state.groundTruthHazards = world.ground_truth_hazards || {};
    state.sectorData = world.sectors || {};
    rebuildHazardEmitters();

    // Update sector overlays
    Object.entries(sectorOverlays).forEach(([sid, ov]) => {
      const s = state.sectorData[sid] || {};
      const gtHazard = state.groundTruthHazards[sid] || 'clear';
      const showCov = state.showCoverageOverlay;

      if (isThermalMode) {
        if (gtHazard === 'fire') {
          ov.tileMat.color.setHex(0xf97316);
          ov.tileMat.opacity = 0.58;
          ov.borderMat.color.setHex(0xfef08a);
          ov.borderMat.opacity = 0.85;
        } else if (gtHazard === 'smoke') {
          ov.tileMat.color.setHex(0x9a3412);
          ov.tileMat.opacity = 0.34;
          ov.borderMat.color.setHex(0xf97316);
          ov.borderMat.opacity = 0.45;
        } else {
          ov.tileMat.opacity = 0.0;
          ov.borderMat.color.setHex(0x1e40af);
          ov.borderMat.opacity = 0.25;
        }
        return;
      }

      if (gtHazard === 'fire') {
        ov.tileMat.color.setHex(s.thermal_scanned ? 0x991b1b : 0x450a0a);
        ov.tileMat.opacity = 0.48;
        ov.borderMat.color.setHex(0xef4444);
        ov.borderMat.opacity = 0.78;
      } else if (gtHazard === 'smoke') {
        ov.tileMat.color.setHex(s.thermal_scanned ? 0x78350f : 0x451a03);
        ov.tileMat.opacity = 0.28;
        ov.borderMat.color.setHex(0xf59e0b);
        ov.borderMat.opacity = 0.5;
      } else if (s.thermal_scanned && showCov) {
        ov.tileMat.color.setHex(0x14b8a6);
        ov.tileMat.opacity = 0.2;
        ov.borderMat.color.setHex(0x22c55e);
        ov.borderMat.opacity = 0.45;
      } else if (s.discovered && showCov) {
        ov.tileMat.color.setHex(0x38bdf8);
        ov.tileMat.opacity = 0.06;
        ov.borderMat.color.setHex(0x475569);
        ov.borderMat.opacity = 0.24;
      } else {
        ov.tileMat.opacity = 0.0;
        ov.borderMat.color.setHex(0x334155);
        ov.borderMat.opacity = showCov ? 0.14 : 0.04;
      }
    });

    syncDiscoveredSurvivors(world.discovered_survivor_details);
    syncThermalContacts(world.thermal_contacts);
  }

  function setThermalMode(enabled) {
    isThermalMode = !!enabled;
    const colAttr = terrainGeo.attributes.color;
    colAttr.array.set(isThermalMode ? thermalTerrainColors : baseColors);
    colAttr.needsUpdate = true;

    pondMesh.material.color.setHex(isThermalMode ? 0x091534 : 0x1d4e6b);
    smokeMat.color.setHex(isThermalMode ? 0xfb923c : 0x889097);
    smokeMat.opacity = isThermalMode ? 0.32 : 0.17;
    thermalContactsGroup.visible = isThermalMode;
    discoveredGroup.visible = !isThermalMode;
    updateVegetationAppearance();
    if (state.world) syncFromWorld(state.world);
  }

  function update(elapsed) {
    const windAngle = ((state.wind?.angle_deg ?? 45) * Math.PI) / 180;
    const windSpeed = state.wind?.speed_kmh ?? 32;
    const wx = Math.sin(windAngle);
    const wz = -Math.cos(windAngle);
    const windDrift = (windSpeed / 20) * 6.5;

    const tmpCol = new THREE.Color();

    // Update Flames
    for (let i = 0; i < flameSpecs.length; i++) {
      const f = flameSpecs[i];
      const pulse = 0.75 + 0.35 * Math.sin(elapsed * f.speed + f.phase);
      const swayX = Math.sin(elapsed * 3.1 + f.phase) * 0.25 + wx * 0.35;
      const swayZ = Math.cos(elapsed * 2.7 + f.phase) * 0.25 + wz * 0.35;
      dummy.position.set(f.x + swayX, f.y + 1.4 * f.scale * pulse, f.z + swayZ);
      dummy.rotation.set(swayZ * 0.25, f.phase, -swayX * 0.25);
      dummy.scale.set(f.scale * 0.82, f.scale * pulse * 1.15, f.scale * 0.82);
      dummy.updateMatrix();
      flameInst.setMatrixAt(i, dummy.matrix);

      if (isThermalMode) {
        tmpCol.setHSL(0.14, 1.0, 0.72 + 0.22 * pulse * 0.5);
      } else {
        tmpCol.setHSL(0.018 + f.warmth * 0.085, 0.98, 0.48 + 0.14 * pulse * 0.5);
      }
      flameInst.setColorAt(i, tmpCol);
    }
    if (flameSpecs.length > 0) {
      flameInst.instanceMatrix.needsUpdate = true;
      if (flameInst.instanceColor) flameInst.instanceColor.needsUpdate = true;
    }

    // Update Embers
    for (let i = 0; i < emberSpecs.length; i++) {
      const e = emberSpecs[i];
      const cycle = ((elapsed * e.speed * 0.35 + e.phase) % 10) / 10;
      const py = e.y + cycle * 11.0;
      const px = e.x + wx * cycle * windDrift * 0.7 + Math.sin(elapsed * 3 + e.phase) * 0.6;
      const pz = e.z + wz * cycle * windDrift * 0.7 + Math.cos(elapsed * 2.5 + e.phase) * 0.6;
      const s = (1 - cycle) * 1.1;
      dummy.position.set(px, py, pz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.setScalar(Math.max(0.05, s));
      dummy.updateMatrix();
      emberInst.setMatrixAt(i, dummy.matrix);
    }
    if (emberSpecs.length > 0) {
      emberInst.instanceMatrix.needsUpdate = true;
    }

    // Update Wind-Responsive Smoke
    for (let i = 0; i < smokeSpecs.length; i++) {
      const sm = smokeSpecs[i];
      const life = (sm.phase + elapsed * sm.speed) % 1.0;
      const rise = life * (sm.isFireSrc ? 16.0 : 11.0);
      const px = sm.x + wx * life * windDrift + Math.sin(elapsed * 0.9 + sm.phase * 10) * 1.1;
      const pz = sm.z + wz * life * windDrift + Math.cos(elapsed * 0.8 + sm.phase * 10) * 1.1;
      const sc = sm.scale * (0.6 + life * 1.6);
      dummy.position.set(px, sm.y + rise, pz);
      dummy.rotation.set(life * 1.2, sm.phase * 6, 0);
      dummy.scale.set(sc * (1 + life * 0.45), sc * (0.9 - life * 0.4), sc);
      dummy.updateMatrix();
      smokeInst.setMatrixAt(i, dummy.matrix);
    }
    if (smokeSpecs.length > 0) {
      smokeInst.instanceMatrix.needsUpdate = true;
    }

    // Pulse discovered survivor beacons
    let idx = 0;
    for (const entry of discoveredMeshes.values()) {
      const t = elapsed * 2.5 + idx;
      entry.marker.rotation.y = elapsed * 1.6;
      entry.marker.position.y = 1.5 + Math.sin(t) * 0.25;
      const rScale = 1 + 0.22 * Math.sin(t * 1.4);
      entry.ring.scale.set(rScale, rScale, 1);
      idx++;
    }
  }

  updateVegetationAppearance();

  return {
    syncFromWorld,
    setThermalMode,
    update,
    dispose: () => {
      grainTex.dispose();
      terrainGeo.dispose();
      terrainMat.dispose();
      tileGeo.dispose();
      borderGeo.dispose();
      flameGeo.dispose();
      flameMat.dispose();
      emberGeo.dispose();
      emberMat.dispose();
      smokeGeo.dispose();
      smokeMat.dispose();
      trunkGeo.dispose();
      pineLowerGeo.dispose();
      pineUpperGeo.dispose();
      broadleafGeo.dispose();
      rockGeo.dispose();
      trunkMat.dispose();
      canopyMat.dispose();
      rockMat.dispose();
      scene.remove(envGroup);
    },
  };
}
