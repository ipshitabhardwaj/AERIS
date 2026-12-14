// Centralised AERIS 2.0 UI state container

export function initState(settings) {
  const GRID = settings.grid_size ?? 200;
  const SECTORS = settings.sector_rows ?? 10;
  const CELL = GRID / SECTORS;
  const SCAN_RADIUS = settings.sector_scan_radius ?? 30.0;

  return {
    SETTINGS: settings,
    GRID,
    SECTORS,
    CELL,
    SCAN_RADIUS,
    BASE: { x: settings.base_x ?? 5, z: settings.base_z ?? 5 },

    // Navigation & view mode
    activeWorkspace: 'intelligence', // 'intelligence' | 'planning' | 'operations' | 'coordination' | 'analytics'
    liveViewMode: 'map',           // 'split' | 'map' | 'sim3d'

    // Display & camera preferences
    qualityPreset: localStorage.getItem('AERIS_QUALITY') || 'balanced',
    lightingMode: localStorage.getItem('AERIS_LIGHTING') || 'day',
    cameraMode: 'overview',
    activeDroneIdx: 0,
    showCoverageOverlay: true,
    showScanFootprints: true,
    exhibitionMode: false,

    // Geospatial & Planning state
    scenarios: [],
    selectedScenarioId: 'uttarakhand_nainital_2024',
    selectedBbox: { south: 29.372, west: 79.420, north: 29.416, east: 79.488 },
    preplanData: null,

    // Live server-synced world state
    world: null,
    missionId: 'AERIS-STANDBY',
    missionStatus: 'waiting',
    paused: false,
    wind: { angle_deg: settings.wind_angle_deg ?? 45, speed_kmh: settings.wind_speed_kmh ?? 32, description: '' },
    aiStatus: {
      provider: 'heuristic',
      requested_provider: 'auto',
      model: 'deterministic',
      last_decision: 'Standby',
      last_latency_ms: null,
      fallback_active: false,
    },
    aiCapabilities: null,
    commander: {
      assessment: 'Standby',
      immediate_concerns: [],
      recommendations: [],
      priority_regions: [],
      fleet_concerns: [],
      uncertainties: [],
    },

    metrics: {
      coverage_pct: 0,
      discovery_pct: 0,
      sectors_scanned: 0,
      sectors_discovered: 0,
      sectors_total: SECTORS * SECTORS,
      thermal_scanned: 0,
      survivors_found: 0,
      total_survivors: 0,
      elapsed: 0,
      active_drones: 0,
      total_drones: 0,
      fleet_avg_battery: 0,
      fleet_min_battery: 0,
      drone_failures: 0,
      completed_assignments: 0,
      time_to_first_survivor: null,
      time_to_final_survivor: null,
      redundant_search_attempts: 0,
      reassigned_tasks: 0,
      total_distance_travelled: 0,
      total_energy_consumed: 0,
    },

    fleetVisuals: {},
    droneOrder: [],
    discoveredSurvivors: [],
    incidents: [],
    selectedIncidentId: null,
    activeRoute: null,
    thermalContacts: [],
    sectorData: {},
    groundTruthHazards: {},
    timelineEvents: [],
    technicalLogs: [],
    logTab: 'timeline',
    timelineSearch: '',
    droneFilterId: null,

    // Analytics & Replay
    experimentStatus: null,
    replayData: null,
    replayIndex: 0,
  };
}
