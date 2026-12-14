import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const LIGHTING_PRESETS = {
  day: {
    sky: 0xb5cede,
    fog: 0xc1d2da,
    fogDensity: 0.0017,
    ambientColor: 0xdbeafe,
    ambientIntensity: 0.52,
    hemiSky: 0xbad6f0,
    hemiGround: 0x4b533b,
    hemiIntensity: 0.58,
    sunColor: 0xfff3d6,
    sunIntensity: 1.84,
    sunPos: [145, 110, -85],
  },
  dusk: {
    sky: 0x263244,
    fog: 0x2d3748,
    fogDensity: 0.0028,
    ambientColor: 0x93a8c4,
    ambientIntensity: 0.48,
    hemiSky: 0x7a96b8,
    hemiGround: 0x2b241d,
    hemiIntensity: 0.42,
    sunColor: 0xffb36b,
    sunIntensity: 1.25,
    sunPos: [165, 78, -95],
  },
  night: {
    sky: 0x0c131d,
    fog: 0x0f1722,
    fogDensity: 0.0032,
    ambientColor: 0x475569,
    ambientIntensity: 0.42,
    hemiSky: 0x334155,
    hemiGround: 0x111827,
    hemiIntensity: 0.35,
    sunColor: 0x93c5fd,
    sunIntensity: 0.78,
    sunPos: [95, 130, -80],
  },
};

export function buildScene(state) {
  const { GRID } = state;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(LIGHTING_PRESETS.day.sky);
  scene.fog = new THREE.FogExp2(LIGHTING_PRESETS.day.fog, LIGHTING_PRESETS.day.fogDensity);

  const renderer = new THREE.WebGLRenderer({
    antialias: state.qualityPreset !== 'low',
    powerPreference: 'default',
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  document.body.appendChild(renderer.domElement);

  const cam = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.25, 900);
  cam.position.set(105, 118, -32);

  const controls = new OrbitControls(cam, renderer.domElement);
  controls.target.set(GRID / 2, 2, GRID / 2);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.maxPolarAngle = Math.PI / 2.08;
  controls.minDistance = 8;
  controls.maxDistance = 380;

  // Lighting rig
  const ambientLight = new THREE.AmbientLight(0xdbeafe, 0.72);
  scene.add(ambientLight);

  const hemiLight = new THREE.HemisphereLight(0xbad6f0, 0x4b533b, 0.58);
  scene.add(hemiLight);

  const sun = new THREE.DirectionalLight(0xfff3d6, 1.55);
  sun.position.set(140, 165, -70);
  sun.castShadow = true;
  sun.shadow.camera.near = 20;
  sun.shadow.camera.far = 420;
  sun.shadow.camera.left = -135;
  sun.shadow.camera.right = 135;
  sun.shadow.camera.top = 135;
  sun.shadow.camera.bottom = -135;
  sun.shadow.bias = -0.0005;
  sun.target.position.set(GRID / 2, 0, GRID / 2);
  scene.add(sun);
  scene.add(sun.target);

  let thermalSceneActive = false;

  function applyQuality(preset) {
    state.qualityPreset = preset;
    localStorage.setItem('AERIS_QUALITY', preset);
    const dpr = window.devicePixelRatio || 1;
    if (preset === 'low') {
      renderer.setPixelRatio(Math.min(dpr, 1.0));
      renderer.shadowMap.enabled = false;
      sun.castShadow = false;
    } else if (preset === 'balanced') {
      renderer.setPixelRatio(Math.min(dpr, 1.25));
      renderer.shadowMap.enabled = true;
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    } else {
      renderer.setPixelRatio(Math.min(dpr, 1.6));
      renderer.shadowMap.enabled = true;
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    }
    renderer.shadowMap.needsUpdate = true;
  }

  function applyLighting(mode) {
    state.lightingMode = mode;
    localStorage.setItem('AERIS_LIGHTING', mode);
    if (thermalSceneActive) return;

    const p = LIGHTING_PRESETS[mode] || LIGHTING_PRESETS.day;
    scene.background.setHex(p.sky);
    scene.fog.color.setHex(p.fog);
    scene.fog.density = p.fogDensity;
    ambientLight.color.setHex(p.ambientColor);
    ambientLight.intensity = p.ambientIntensity;
    hemiLight.color.setHex(p.hemiSky);
    hemiLight.groundColor.setHex(p.hemiGround);
    hemiLight.intensity = p.hemiIntensity;
    sun.color.setHex(p.sunColor);
    sun.intensity = p.sunIntensity;
    sun.position.set(...p.sunPos);
  }

  function setThermalScene(enabled) {
    thermalSceneActive = !!enabled;
    if (thermalSceneActive) {
      scene.background.setHex(0x060a14);
      scene.fog.color.setHex(0x060a14);
      scene.fog.density = 0.0024;
      ambientLight.color.setHex(0x1e293b);
      ambientLight.intensity = 0.45;
      hemiLight.color.setHex(0x1d3557);
      hemiLight.groundColor.setHex(0x090d16);
      hemiLight.intensity = 0.35;
      sun.color.setHex(0x3b82f6);
      sun.intensity = 0.4;
    } else {
      applyLighting(state.lightingMode || 'day');
    }
  }

  applyQuality(state.qualityPreset || 'balanced');
  applyLighting(state.lightingMode || 'day');

  function onResize() {
    cam.aspect = window.innerWidth / window.innerHeight;
    cam.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }
  window.addEventListener('resize', onResize);

  return {
    scene,
    renderer,
    cam,
    controls,
    applyQuality,
    applyLighting,
    setThermalScene,
    dispose: () => {
      window.removeEventListener('resize', onResize);
      controls.dispose();
      renderer.dispose();
    },
  };
}
