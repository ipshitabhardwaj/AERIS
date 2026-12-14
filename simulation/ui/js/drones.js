import * as THREE from 'three';

let _sharedGeo = null;
function getSharedGeos() {
  if (_sharedGeo) return _sharedGeo;
  _sharedGeo = {
    chassis: new THREE.BoxGeometry(1.35, 0.42, 2.35),
    noseCone: new THREE.ConeGeometry(0.62, 0.75, 6),
    canopy: new THREE.SphereGeometry(1, 12, 6).scale(0.66, 0.25, 0.92),
    stripe: new THREE.BoxGeometry(1.42, 0.12, 1.65),
    gpsStem: new THREE.CylinderGeometry(0.06, 0.06, 0.25, 8),
    gpsPuck: new THREE.CylinderGeometry(0.24, 0.26, 0.1, 12),
    arm: new THREE.BoxGeometry(0.18, 0.12, 2.25),
    motor: new THREE.CylinderGeometry(0.24, 0.26, 0.26, 12),
    propBlade: new THREE.BoxGeometry(1.62, 0.03, 0.16),
    propHub: new THREE.CylinderGeometry(0.09, 0.11, 0.1, 10),
    rotorDisc: new THREE.RingGeometry(0.2, 0.82, 20),
    skidRail: new THREE.CylinderGeometry(0.05, 0.05, 2.05, 8),
    skidStrut: new THREE.CylinderGeometry(0.04, 0.04, 0.72, 6),
    gimbalMount: new THREE.CylinderGeometry(0.14, 0.16, 0.16, 10),
    gimbalBall: new THREE.SphereGeometry(0.25, 12, 10),
    lensRing: new THREE.CylinderGeometry(0.12, 0.12, 0.12, 12),
    led: new THREE.SphereGeometry(0.095, 8, 8),
    scanCone: new THREE.ConeGeometry(11.5, 12.0, 24, 1, true),
    scanRing: new THREE.RingGeometry(0.65, 0.88, 28),
  };
  return _sharedGeo;
}

export function buildDroneVisual({ colorHex, scanRadius, pos, flyHeight, scene }) {
  const g = getSharedGeos();
  const root = new THREE.Group();
  const bodyPivot = new THREE.Group();
  root.add(bodyPivot);

  const fleetColor = new THREE.Color(colorHex || '#22b8cf');

  const hullMat = new THREE.MeshStandardMaterial({ color: 0xd3dee6, roughness: 0.52, metalness: 0.24 });
  const carbonMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.5, metalness: 0.35 });
  const accentMat = new THREE.MeshStandardMaterial({
    color: fleetColor,
    emissive: fleetColor,
    emissiveIntensity: 0.28,
    roughness: 0.35,
    metalness: 0.3,
  });
  const propMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.3, metalness: 0.6 });
  const discMat = new THREE.MeshBasicMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.18,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const lensMat = new THREE.MeshStandardMaterial({
    color: 0x0ea5e9,
    emissive: 0x0284c7,
    emissiveIntensity: 0.4,
    roughness: 0.15,
    metalness: 0.8,
  });

  // Central fuselage + aerodynamic nose fairing + battery canopy + fleet accent stripe + GPS dome
  const chassis = new THREE.Mesh(g.chassis, hullMat);
  chassis.castShadow = true;
  bodyPivot.add(chassis);

  const nose = new THREE.Mesh(g.noseCone, accentMat);
  nose.rotation.x = Math.PI / 2;
  nose.scale.set(1.0, 1.0, 0.45);
  nose.position.set(0, 0.04, 1.38);
  bodyPivot.add(nose);

  const canopy = new THREE.Mesh(g.canopy, carbonMat);
  canopy.position.set(0, 0.3, -0.05);
  canopy.castShadow = true;
  bodyPivot.add(canopy);

  const stripe = new THREE.Mesh(g.stripe, accentMat);
  stripe.position.set(0, 0.08, -0.02);
  bodyPivot.add(stripe);

  const gpsStem = new THREE.Mesh(g.gpsStem, carbonMat);
  gpsStem.position.set(0, 0.52, -0.45);
  bodyPivot.add(gpsStem);

  const gpsPuck = new THREE.Mesh(g.gpsPuck, hullMat);
  gpsPuck.position.set(0, 0.66, -0.45);
  bodyPivot.add(gpsPuck);

  // Dual skid landing gear
  for (const side of [-1, 1]) {
    const rail = new THREE.Mesh(g.skidRail, carbonMat);
    rail.rotation.x = Math.PI / 2;
    rail.position.set(side * 0.65, -0.66, 0);
    bodyPivot.add(rail);

    for (const zOff of [-0.48, 0.48]) {
      const strut = new THREE.Mesh(g.skidStrut, carbonMat);
      strut.position.set(side * 0.54, -0.38, zOff);
      strut.rotation.z = side * 0.25;
      bodyPivot.add(strut);
    }
  }

  // Gimballed EO/IR camera module at nose (+Z forward)
  const gimbalMount = new THREE.Mesh(g.gimbalMount, carbonMat);
  gimbalMount.position.set(0, -0.26, 0.72);
  bodyPivot.add(gimbalMount);

  const gimbalBall = new THREE.Mesh(g.gimbalBall, hullMat);
  gimbalBall.position.set(0, -0.42, 0.78);
  bodyPivot.add(gimbalBall);

  const lensRing = new THREE.Mesh(g.lensRing, lensMat);
  lensRing.rotation.x = Math.PI / 2;
  lensRing.position.set(0, -0.43, 0.96);
  bodyPivot.add(lensRing);

  // X-frame arms, motor housings, spinning propellers, rotor discs, navigation LEDs
  const rotors = [];
  const rotorDiscs = [];
  const motorMeshes = [];
  const armAngles = [Math.PI * 0.25, -Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75];
  const armDist = 1.65;

  armAngles.forEach((ang, idx) => {
    const arm = new THREE.Mesh(g.arm, carbonMat);
    arm.rotation.y = ang;
    arm.position.set(Math.sin(ang) * (armDist * 0.45), 0.05, Math.cos(ang) * (armDist * 0.45));
    arm.castShadow = true;
    bodyPivot.add(arm);

    const mx = Math.sin(ang) * armDist;
    const mz = Math.cos(ang) * armDist;

    const motor = new THREE.Mesh(g.motor, hullMat);
    motor.position.set(mx, 0.14, mz);
    motor.castShadow = true;
    bodyPivot.add(motor);
    motorMeshes.push(motor);

    const rotorGroup = new THREE.Group();
    rotorGroup.position.set(mx, 0.3, mz);
    const blade = new THREE.Mesh(g.propBlade, propMat);
    const hub = new THREE.Mesh(g.propHub, accentMat);
    rotorGroup.add(blade);
    rotorGroup.add(hub);
    bodyPivot.add(rotorGroup);
    rotors.push(rotorGroup);

    const disc = new THREE.Mesh(g.rotorDisc, discMat);
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(mx, 0.3, mz);
    bodyPivot.add(disc);
    rotorDiscs.push(disc);

    // Port (left, x<0) red nav light; Starboard (right, x>0) green nav light
    const isStarboard = mx > 0;
    const navColor = isStarboard ? 0x22c55e : 0xef4444;
    const navLed = new THREE.Mesh(
      g.led,
      new THREE.MeshBasicMaterial({ color: navColor })
    );
    navLed.position.set(mx * 0.92, -0.02, mz * 0.92);
    bodyPivot.add(navLed);
  });

  // Tail operational status strobe
  const strobeMat = new THREE.MeshBasicMaterial({ color: fleetColor });
  const strobe = new THREE.Mesh(g.led, strobeMat);
  strobe.position.set(0, 0.32, -1.06);
  bodyPivot.add(strobe);

  // Downward thermal scan cone (visible only while actively scanning)
  const scanConeMat = new THREE.MeshBasicMaterial({
    color: 0x22b8cf,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const scanCone = new THREE.Mesh(g.scanCone, scanConeMat);
  scanCone.position.set(0, -6.0, 0);
  scanCone.visible = false;
  root.add(scanCone);

  // Subtle footprint ring on ground level relative to drone
  const footprintRadius = Math.min(scanRadius || 12, 16);
  const footprintMat = new THREE.MeshBasicMaterial({
    color: fleetColor,
    transparent: true,
    opacity: 0.22,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const footprintRing = new THREE.Mesh(g.scanRing, footprintMat);
  footprintRing.scale.setScalar(footprintRadius);
  footprintRing.rotation.x = -Math.PI / 2;
  scene.add(footprintRing);

  const sx = pos ? pos[0] : 5;
  const sy = flyHeight ?? 12.5;
  const sz = pos ? pos[2] : 5;
  root.position.set(sx, sy, sz);
  footprintRing.position.set(sx, 0.25, sz);
  scene.add(root);

  function setThermalMode(enabled) {
    if (enabled) {
      hullMat.color.setHex(0x1d4ed8);
      hullMat.emissive.setHex(0x1e40af);
      hullMat.emissiveIntensity = 0.55;
      accentMat.color.setHex(0xf97316);
      accentMat.emissive.setHex(0xfb923c);
      accentMat.emissiveIntensity = 0.9;
    } else {
      hullMat.color.setHex(0x1e293b);
      hullMat.emissive.setHex(0x000000);
      hullMat.emissiveIntensity = 0.0;
      accentMat.color.copy(fleetColor);
      accentMat.emissive.copy(fleetColor);
      accentMat.emissiveIntensity = 0.28;
    }
  }

  function dispose() {
    scene.remove(root);
    scene.remove(footprintRing);
    hullMat.dispose();
    carbonMat.dispose();
    accentMat.dispose();
    propMat.dispose();
    discMat.dispose();
    lensMat.dispose();
    strobeMat.dispose();
    scanConeMat.dispose();
    footprintMat.dispose();
    root.traverse((obj) => {
      if (obj.material && obj.material !== hullMat && obj.material !== carbonMat && obj.material !== accentMat && obj.material !== propMat && obj.material !== discMat && obj.material !== lensMat && obj.material !== strobeMat && obj.material !== scanConeMat && obj.material !== footprintMat) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
  }

  return {
    root,
    bodyPivot,
    rotors,
    rotorDiscs,
    strobeMat,
    scanCone,
    footprintRing,
    footprintMat,
    setThermalMode,
    dispose,
  };
}
