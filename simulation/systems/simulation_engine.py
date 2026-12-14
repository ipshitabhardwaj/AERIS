"""
Simulation Engine - Forest Wildfire Search & Rescue (AERIS Core)
Implements a thread-safe singleton pattern so REST API, MCP tools, and UI share the same authoritative state.
Manages a sector grid, fire zones, smoke, wind, survivors, and autonomous drone kinematics & energy.
"""

import datetime
import math
import random
import threading
import time
import traceback
from pathlib import Path

from simulation.config.settings import settings
from simulation.entities.drone import Drone
from simulation.systems import drone_system, geospatial, hazard_system, survivor_system, swarm_system
from simulation.utils.logger import clear_drone_logs, log_event

_LOG_DIR = Path(__file__).resolve().parent.parent.parent / "logs"
_LOG_DIR.mkdir(parents=True, exist_ok=True)


class SimulationEngine:
    """
    Singleton simulation engine that manages drones, survivors, sectors,
    and environmental hazards (fire, smoke, wind).
    """

    _instance = None

    def __new__(cls, isolated: bool = False):
        if isolated:
            obj = super().__new__(cls)
            obj._initialized = False
            return obj
        if cls._instance is None:
            cls._instance = super().__new__(cls)
            cls._instance._initialized = False
        return cls._instance

    def __init__(self, isolated: bool = False):
        if self._initialized:
            return

        self._initialized = True
        self._isolated = isolated
        self._lock = threading.RLock()

        self.start_time = time.time()
        self.mission_elapsed = 0.0
        self.last_drain_time = time.time()
        self.last_wind_update = time.time()
        self.mission_log = []

        self.paused = False
        self.pause_start_time = 0.0
        self.total_paused_duration = 0.0

        self.drones = {}
        self.drone_last_sector = {}
        self.drone_last_charge_ts = {}
        self.drone_last_telemetry_ts = {}

        self.grid_size = settings.grid_size
        self.sector_cols = settings.sector_cols
        self.sector_rows = settings.sector_rows
        self.sector_width = self.grid_size / self.sector_cols
        self.sector_height = self.grid_size / self.sector_rows
        self.sectors = {}
        self.mission_status = "waiting"  # waiting | active | success | failure | timeout
        self.mission_goal = settings.mission_goal
        self.mission_id = f"AERIS-{datetime.datetime.utcnow().strftime('%Y%m%d-%H%M%S')}"
        self.mission_epoch = 1
        self.mission_seed = None
        self.time_limit_seconds = 0
        self.initial_battery = 100.0
        self.strategy_mode = "adaptive"

        # Geospatial context
        default_sc = geospatial.get_scenario("uttarakhand_nainital_2024") or (geospatial.load_scenarios()[0] if geospatial.load_scenarios() else {})
        self.scenario_id = default_sc.get("id", "uttarakhand_nainital_2024")
        self.scenario_designation = default_sc.get("designation", "historical_context_with_synthetic_simulation")
        self.scenario_region_name = default_sc.get("region_name", "Nainital & Kumaon Pine Belt, Uttarakhand, India")
        self.mission_bbox = dict(default_sc.get("default_bbox") or {"south": 29.372, "west": 79.420, "north": 29.416, "east": 79.488})

        self.fire_sector_ids = set()
        self.smoke_sector_ids = set()
        self.fire_multipliers = {}
        self.discovered_sector_ids = set()

        # Incidents, replay, commander, timelines, technical logs, metrics
        self._event_counter = 0
        self._tech_counter = 0
        self._incident_counter = 0
        self.incidents = []
        self.replay_frames = []
        self._last_replay_t = -10.0
        self.commander_state = {
            "assessment": "System in standby. Select scenario region and configure mission parameters.",
            "immediate_concerns": [],
            "recommendations": [],
            "priority_regions": [],
            "fleet_concerns": [],
            "uncertainties": ["Terrain hazards outside base perimeter are unverified until UAV reconnaissance."],
            "stale_responses_rejected": 0,
            "last_evaluated_at": None,
        }
        self.timeline_events = []
        self.technical_logs = []
        self._pending_reassignment_sectors = {}  # sector_id -> previous_drone_id
        self._ai_status = {
            "provider": "heuristic",
            "requested_provider": "auto",
            "model": "deterministic",
            "last_decision": "Standby — awaiting mission start",
            "last_latency_ms": None,
            "fallback_active": False,
        }

        self.metrics = {
            "drone_failures": 0,
            "completed_assignments": 0,
            "time_to_first_survivor": None,
            "redundant_search_attempts": 0,
            "reassigned_tasks": 0,
            "completed_missions": 0,
        }

        self._init_sectors()

        self.survivors = survivor_system.generate_survivors(self)
        self.discovered_survivors = []
        self.discovered_survivor_details = []

        self.smoke_multiplier = settings.smoke_multiplier
        self.wind = {
            "angle_deg": settings.wind_angle_deg,
            "speed_kmh": settings.wind_speed_kmh,
            "description": settings.wind_desc,
            "battery_multiplier_against": 1.3,
        }

        self.hazard_redirects = []
        self.hazard_redirect_counter = 0

        # Background authoritative tick loop (skipped for isolated headless experiment runners)
        self._sim_thread = None
        self._stop_event = threading.Event()
        if not self._isolated:
            self._start_sim_loop()

    def _init_sectors(self):
        self.sectors = {}
        for row in range(self.sector_rows):
            for col in range(self.sector_cols):
                sector_id = f"S{row}_{col}"
                cx = col * self.sector_width + self.sector_width / 2
                cy = row * self.sector_height + self.sector_height / 2
                self.sectors[sector_id] = {
                    "id": sector_id,
                    "row": row,
                    "col": col,
                    "center": (cx, cy),
                    "true_hazard": "clear",
                    "hazard": "unknown",
                    "discovered": False,
                    "scanned": False,
                    "thermal_scanned": False,
                    "assigned_to": None,
                    "status": "unscanned",
                    "survivors_found": [],
                }

    def _start_sim_loop(self):
        if self._sim_thread and self._sim_thread.is_alive():
            return

        def _loop():
            last_t = time.monotonic()
            while not self._stop_event.is_set():
                time.sleep(0.1)
                now = time.monotonic()
                dt = min(0.5, max(0.0, now - last_t))
                last_t = now
                try:
                    self.step(dt)
                except Exception:
                    try:
                        with open(_LOG_DIR / "engine_error.log", "a", encoding="utf-8") as f:
                            f.write(f"\n--- ERROR IN sim_loop ({time.ctime()}) ---\n")
                            traceback.print_exc(file=f)
                    except Exception:
                        pass

        self._sim_thread = threading.Thread(target=_loop, name="aeris-sim-loop", daemon=True)
        self._sim_thread.start()

    def _drone_label(self, drone_id: str | None) -> str | None:
        if not drone_id:
            return None
        d = self.drones.get(drone_id)
        if d:
            return d.display_id
        if drone_id.startswith("drone_"):
            suffix = drone_id.split("_", 1)[1]
            if suffix.isdigit():
                return f"D-{int(suffix):02d}"
        return drone_id.upper()

    def record_timeline(
        self,
        message: str,
        *,
        category: str = "mission",
        severity: str = "info",
        drone_id: str | None = None,
        decision: dict | None = None,
    ):
        with self._lock:
            self._event_counter += 1
            evt = {
                "id": self._event_counter,
                "ts": time.time(),
                "mission_time": int(self.mission_elapsed),
                "drone_id": drone_id,
                "drone_label": self._drone_label(drone_id),
                "category": category,
                "severity": severity,
                "message": message,
            }
            if decision:
                evt["decision"] = decision
            self.timeline_events.append(evt)
            if len(self.timeline_events) > 200:
                self.timeline_events = self.timeline_events[-200:]

    def record_technical(self, source: str, tool: str, summary: str, details=None):
        with self._lock:
            self._tech_counter += 1
            entry = {
                "id": self._tech_counter,
                "ts": time.time(),
                "source": source,
                "tool": tool,
                "summary": summary,
                "details": details,
            }
            self.technical_logs.append(entry)
            if len(self.technical_logs) > 200:
                self.technical_logs = self.technical_logs[-200:]

    def set_ai_status(self, **kwargs):
        with self._lock:
            self._ai_status.update(kwargs)

    def get_ai_status(self) -> dict:
        with self._lock:
            return dict(self._ai_status)

    def _get_true_hazard_at(self, x, z):
        sid = self._get_sector_at(x, z)
        return self.sectors[sid]["true_hazard"]

    def _clear_mcp_state(self):
        try:
            import mcp_system.mcp_server as mcp_srv
            mcp_srv.latest_plan = None
            mcp_srv.latest_assignments.clear()
            mcp_srv.drone_priorities.clear()
            mcp_srv._hazard_redirect_cooldown.clear()
            mcp_srv._hazard_target_prio.clear()
        except Exception:
            pass

    def set_geospatial_context(self, scenario_id: str = None, bbox: dict = None) -> dict:
        """Update active geospatial scenario and mission bounding box before deployment."""
        with self._lock:
            if scenario_id:
                sc = geospatial.get_scenario(scenario_id)
                if not sc:
                    return {"error": f"Scenario {scenario_id} not found"}
                self.scenario_id = sc["id"]
                self.scenario_designation = sc.get("designation", "synthetic_training_scenario")
                self.scenario_region_name = sc.get("region_name", sc.get("name", sc["id"]))
                if not bbox:
                    self.mission_bbox = dict(sc.get("default_bbox") or self.mission_bbox)
            if bbox and all(k in bbox for k in ("south", "west", "north", "east")):
                s = float(bbox["south"])
                n = float(bbox["north"])
                w = float(bbox["west"])
                e = float(bbox["east"])
                if n > s and e > w:
                    self.mission_bbox = {"south": round(s, 6), "west": round(w, 6), "north": round(n, 6), "east": round(e, 6)}
            return {
                "status": "ok",
                "scenario_id": self.scenario_id,
                "scenario_designation": self.scenario_designation,
                "region_name": self.scenario_region_name,
                "bbox": dict(self.mission_bbox),
                "dimensions": geospatial.bbox_dimensions_km(self.mission_bbox),
            }

    def _seed_hazards_from_scenario(self, intensity: str = "medium"):
        """Seed synthetic hazard sectors aligned to the scenario's documented high-risk zones."""
        sc = geospatial.get_scenario(self.scenario_id)
        profile = (sc or {}).get("synthetic_fire_profile") or []
        if not profile:
            hazard_system.generate_hazards(self)
            return

        self.fire_sector_ids = set()
        self.smoke_sector_ids = set()
        self.fire_multipliers = {}
        self.discovered_sector_ids = set()
        for s in self.sectors.values():
            s["true_hazard"] = "clear"
            s["hazard"] = "unknown"
            s["discovered"] = False
            s["scanned"] = False
            s["thermal_scanned"] = False
            s["assigned_to"] = None
            s["survivors_found"] = []

        spread = 1 if intensity == "high" else 0
        for zone in profile:
            sx, sz = geospatial.latlon_to_sim(zone["lat"], zone["lon"], self.mission_bbox, self.grid_size)
            sid = self._get_sector_at(sx, sz)
            sec = self.sectors.get(sid)
            if not sec:
                continue
            r0, c0 = sec["row"], sec["col"]
            for dr in range(-spread, spread + 1):
                for dc in range(-spread, spread + 1):
                    if dr == 0 or dc == 0 or intensity == "high":
                        nr, nc = r0 + dr, c0 + dc
                        if 0 <= nr < self.sector_rows and 0 <= nc < self.sector_cols and not (nr <= 1 and nc <= 1):
                            fsid = f"S{nr}_{nc}"
                            self.fire_sector_ids.add(fsid)
                            self.fire_multipliers[fsid] = 2.0
                            self.sectors[fsid]["true_hazard"] = "fire"

        # Add 1-2 stochastic secondary flare clusters when intensity != low
        if intensity in ("medium", "high"):
            extra = 2 if intensity == "medium" else 4
            candidates = [
                (r, c)
                for r in range(self.sector_rows)
                for c in range(self.sector_cols)
                if not (r <= 2 and c <= 2) and f"S{r}_{c}" not in self.fire_sector_ids
            ]
            for r, c in random.sample(candidates, min(extra, len(candidates))):
                fsid = f"S{r}_{c}"
                self.fire_sector_ids.add(fsid)
                self.fire_multipliers[fsid] = 2.0
                self.sectors[fsid]["true_hazard"] = "fire"

        # Derive smoke perimeter around active fire sectors
        for sid in list(self.fire_sector_ids):
            row, col = map(int, sid[1:].split("_"))
            for dr, dc in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
                nr, nc = row + dr, col + dc
                if 0 <= nr < self.sector_rows and 0 <= nc < self.sector_cols:
                    adj_id = f"S{nr}_{nc}"
                    if adj_id not in self.fire_sector_ids:
                        self.smoke_sector_ids.add(adj_id)
                        self.sectors[adj_id]["true_hazard"] = "smoke"

    def reset_mission(self):
        """Reset mission timer, fleet, incidents, replay, survivors, hazards, and sector states cleanly."""
        with self._lock:
            self.mission_epoch += 1
            self.mission_id = f"AERIS-{datetime.datetime.utcnow().strftime('%Y%m%d-%H%M%S')}"
            self.start_time = time.time()
            self.mission_elapsed = 0.0
            self.last_drain_time = time.time()
            self.discovered_survivors = []
            self.discovered_survivor_details = []
            self.incidents = []
            self._incident_counter = 0
            self.replay_frames = []
            self._last_replay_t = -10.0
            self.mission_log = []
            self.timeline_events = []
            self.technical_logs = []
            self.hazard_redirects = []
            self.hazard_redirect_counter = 0
            self._pending_reassignment_sectors = {}
            self.commander_state = {
                "assessment": "Mission reset to standby. Configure parameters or launch autonomous search.",
                "immediate_concerns": [],
                "recommendations": [],
                "priority_regions": [],
                "fleet_concerns": [],
                "uncertainties": ["Terrain hazards outside base perimeter are unverified until UAV reconnaissance."],
                "stale_responses_rejected": self.commander_state.get("stale_responses_rejected", 0),
                "last_evaluated_at": None,
            }

            self.drones.clear()
            self.drone_last_sector.clear()
            self.drone_last_charge_ts.clear()
            self.drone_last_telemetry_ts.clear()
            if not self._isolated:
                clear_drone_logs()
                self._clear_mcp_state()

            completed_missions = self.metrics.get("completed_missions", 0)
            self.metrics = {
                "drone_failures": 0,
                "completed_assignments": 0,
                "time_to_first_survivor": None,
                "time_to_final_survivor": None,
                "redundant_search_attempts": 0,
                "reassigned_tasks": 0,
                "completed_missions": completed_missions,
            }

            self._init_sectors()
            self._seed_hazards_from_scenario("medium")
            self.survivors = survivor_system.generate_survivors(self)

            self.mission_status = "waiting"
            self.paused = False
            self.pause_start_time = 0.0
            self.total_paused_duration = 0.0

            if not self._isolated:
                log_event("Mission Reset: Hazards and survivors re-randomized.", mission_log=self.mission_log)
            self.record_timeline("Mission reset — awaiting deployment.", category="mission", severity="info")

            return {
                "status": "success",
                "message": "Mission state fully reset and waiting for start.",
                "world": self.get_world_state(),
            }

    def start_mission(
        self,
        survivor_count: int = None,
        active_drones: int = None,
        goal: str = None,
        *,
        scenario_id: str = None,
        bbox: dict = None,
        seed: int = None,
        initial_battery: float = 100.0,
        time_limit_seconds: int = 0,
        strategy_mode: str = "adaptive",
        hazard_intensity: str = "medium",
        use_scenario_profile: bool = True,
        wind_speed_kmh: float = None,
        wind_angle_deg: float = None,
    ):
        """Start a new mission with synchronized geospatial context, fleet, hazards, and survivors."""
        with self._lock:
            if scenario_id or bbox:
                self.set_geospatial_context(scenario_id, bbox)

            if seed is not None:
                self.mission_seed = int(seed)
                random.seed(self.mission_seed)
            else:
                self.mission_seed = None

            count = 5 if active_drones is None else max(1, min(8, int(active_drones)))
            if goal in ("scanAll", "findAll", "riskPriority", "timeBudget"):
                self.mission_goal = goal
                settings.mission_goal = goal

            self.initial_battery = max(25.0, min(100.0, float(initial_battery or 100.0)))
            self.time_limit_seconds = max(0, int(time_limit_seconds or 0))
            self.strategy_mode = strategy_mode if strategy_mode in ("adaptive", "fixed") else "adaptive"

            if wind_speed_kmh is not None or wind_angle_deg is not None:
                self.set_wind(speed_kmh=wind_speed_kmh, angle_deg=wind_angle_deg)

            self.mission_epoch += 1
            self.mission_id = f"AERIS-{datetime.datetime.utcnow().strftime('%Y%m%d-%H%M%S')}"
            self.mission_status = "active"
            self.start_time = time.time()
            self.mission_elapsed = 0.0
            self.last_drain_time = time.time()
            self.paused = False
            self.pause_start_time = 0.0
            self.total_paused_duration = 0.0

            self.drones.clear()
            self.drone_last_sector.clear()
            self.drone_last_charge_ts.clear()
            self.drone_last_telemetry_ts.clear()
            self.hazard_redirects = []
            self.hazard_redirect_counter = 0
            self._pending_reassignment_sectors = {}
            self.incidents = []
            self._incident_counter = 0
            self.replay_frames = []
            self._last_replay_t = -10.0
            self.commander_state = {
                "assessment": f"Active sortie in {self.scenario_region_name}. Observing initial fleet deployment.",
                "immediate_concerns": [],
                "recommendations": [],
                "priority_regions": [],
                "fleet_concerns": [],
                "uncertainties": ["Unscanned sectors outside initial base corridor."],
                "stale_responses_rejected": self.commander_state.get("stale_responses_rejected", 0),
                "last_evaluated_at": time.time(),
            }
            if not self._isolated:
                clear_drone_logs()
                self._clear_mcp_state()

            completed_missions = self.metrics.get("completed_missions", 0)
            self.metrics = {
                "drone_failures": 0,
                "completed_assignments": 0,
                "time_to_first_survivor": None,
                "time_to_final_survivor": None,
                "redundant_search_attempts": 0,
                "reassigned_tasks": 0,
                "completed_missions": completed_missions,
            }

            self._init_sectors()
            if use_scenario_profile:
                self._seed_hazards_from_scenario(hazard_intensity or "medium")
            else:
                hazard_system.generate_hazards(self)
            self.survivors = survivor_system.generate_survivors(self, survivor_count)

            self.discovered_survivors = []
            self.discovered_survivor_details = []
            self.mission_log = []
            self.timeline_events = []
            self.technical_logs = []

            for i in range(count):
                did = f"drone_{i + 1}"
                self.add_drone(did)
                self.drones[did].battery_remaining = self.initial_battery

            base_sid = self._get_sector_at(settings.base_x, settings.base_z)
            if base_sid in self.sectors:
                self.sectors[base_sid]["discovered"] = True
                self.sectors[base_sid]["hazard"] = self.sectors[base_sid]["true_hazard"]

            self._record_replay_frame(force=True)
            if not self._isolated:
                log_event(f"Mission Started with {len(self.survivors)} survivors!", mission_log=self.mission_log)
            self.record_timeline(
                f"Mission {self.mission_id} started — {count} aircraft deployed in {self.scenario_region_name} ({self.mission_goal}).",
                category="mission",
                severity="success",
            )

            return {
                "status": "success",
                "mission_id": self.mission_id,
                "message": "Mission started.",
                "survivor_count": len(self.survivors),
                "active_drones": len(self.drones),
                "world": self.get_world_state(),
            }

    def _get_sector_at(self, x, z):
        col = max(0, min(int(x / self.sector_width), self.sector_cols - 1))
        row = max(0, min(int(z / self.sector_height), self.sector_rows - 1))
        return f"S{row}_{col}"

    def _sector_line(self, a_sid: str | None, b_sid: str) -> list[str]:
        if not b_sid:
            return []
        if not a_sid or a_sid not in self.sectors:
            return [b_sid]
        a = self.sectors[a_sid]
        b = self.sectors[b_sid]
        ar, ac = a.get("row"), a.get("col")
        br, bc = b.get("row"), b.get("col")
        if None in (ar, ac, br, bc):
            return [b_sid]
        dr = br - ar
        dc = bc - ac
        steps = max(abs(dr), abs(dc)) or 1
        path = []
        for i in range(steps + 1):
            t = i / steps
            r = round(ar + dr * t)
            c = round(ac + dc * t)
            sid = f"S{r}_{c}"
            if sid not in path:
                path.append(sid)
        return path

    def get_sector_at(self, x, z):
        return self._get_sector_at(x, z)

    def _battery_multiplier_at(self, x, z):
        sid = self._get_sector_at(x, z)
        return drone_system.hazard_multiplier_for_sector(
            sid,
            fire_multipliers=self.fire_multipliers,
            smoke_sectors=self.smoke_sector_ids,
            smoke_multiplier=self.smoke_multiplier,
        )

    def _discover_neighbors(self, drone_id: str, center_sid: str, x: float, z: float):
        center = self.sectors.get(center_sid)
        if not center:
            return
        c_row, c_col = center.get("row"), center.get("col")
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                nr, nc = c_row + dr, c_col + dc
                if 0 <= nr < self.sector_rows and 0 <= nc < self.sector_cols:
                    sid = f"S{nr}_{nc}"
                    sector = self.sectors.get(sid)
                    if not sector:
                        continue
                    was_discovered = sector.get("discovered")
                    old_hazard = sector.get("hazard")
                    sector["discovered"] = True
                    sector["hazard"] = sector["true_hazard"]
                    self.discovered_sector_ids.add(sid)
                    new_hazard = sector.get("hazard")
                    if new_hazard in ("fire", "smoke") and (not was_discovered or new_hazard != old_hazard):
                        label = self._drone_label(drone_id)
                        self.record_timeline(
                            f"{label} detected {new_hazard} hazard in {sid}.",
                            category="hazard",
                            severity="critical" if new_hazard == "fire" else "warning",
                            drone_id=drone_id,
                        )
                        log_event(
                            f"detected hazard passively sector={sid} hazard={new_hazard} position=({x:.1f},5.0,{z:.1f})",
                            drone_id=drone_id,
                            mission_log=self.mission_log,
                        )

    def _nearby_known_hazards(self, sector_id: str) -> list[dict]:
        sec = self.sectors.get(sector_id)
        if not sec:
            return []
        r0, c0 = sec["row"], sec["col"]
        found = []
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                nr, nc = r0 + dr, c0 + dc
                if 0 <= nr < self.sector_rows and 0 <= nc < self.sector_cols:
                    sid = f"S{nr}_{nc}"
                    s = self.sectors.get(sid, {})
                    hz = s.get("hazard") if s.get("discovered") else None
                    if hz in ("fire", "smoke"):
                        found.append({"sector_id": sid, "hazard": hz, "adjacent": (dr != 0 or dc != 0)})
        return found

    def _compute_incident_priority(self, sector_id: str, nearby_hazards: list[dict], elapsed_sec: float) -> tuple[str, int, list[str]]:
        """Deterministic transparent priority scoring from documented operational factors."""
        score = 30
        factors = []
        direct_fire = any(h["sector_id"] == sector_id and h["hazard"] == "fire" for h in nearby_hazards)
        adj_fire = any(h["hazard"] == "fire" for h in nearby_hazards)
        has_smoke = any(h["hazard"] == "smoke" for h in nearby_hazards)
        if direct_fire:
            score += 45
            factors.append("Active fire inside detection sector (+45)")
        elif adj_fire:
            score += 30
            factors.append("Active fire in adjacent sector (+30)")
        elif has_smoke:
            score += 15
            factors.append("Smoke zone proximity (+15)")
        else:
            factors.append("No immediate fire/smoke hazard nearby (+0)")

        if elapsed_sec >= 90:
            score += 15
            factors.append("Extended exposure window >=90s (+15)")
        elif elapsed_sec >= 45:
            score += 8
            factors.append("Moderate exposure window >=45s (+8)")

        sec = self.sectors.get(sector_id, {})
        if sec.get("row", 0) >= 6 or sec.get("col", 0) >= 6:
            score += 10
            factors.append("Remote ridge/far-sector access distance (+10)")

        if score >= 70:
            level = "CRITICAL"
        elif score >= 50:
            level = "HIGH"
        elif score >= 35:
            level = "MEDIUM"
        else:
            level = "LOW"
        return level, score, factors

    def _detect_survivors_in_sector(self, sector_id: str, drone_id: str | None = None):
        detected = []
        for s_data in self.survivors:
            if s_data.get("expired"):
                continue
            sx, sy, sz = s_data["pos"]
            if self._get_sector_at(sx, sz) == sector_id:
                detected.append(s_data["pos"])
        for pos in detected:
            if pos not in self.discovered_survivors:
                self.discovered_survivors.append(pos)
                lat, lon = geospatial.sim_to_latlon(pos[0], pos[2], self.mission_bbox, self.grid_size)
                self.discovered_survivor_details.append({
                    "id": f"SURV-{len(self.discovered_survivors):02d}",
                    "pos": list(pos),
                    "geo": {"lat": lat, "lon": lon},
                    "sector_id": sector_id,
                    "detected_by": drone_id,
                    "detected_by_label": self._drone_label(drone_id),
                    "detected_at": round(self.mission_elapsed, 1),
                    "expired": False,
                })
                if self.metrics["time_to_first_survivor"] is None:
                    self.metrics["time_to_first_survivor"] = round(self.mission_elapsed, 1)
                if len(self.discovered_survivors) >= len(self.survivors):
                    self.metrics["time_to_final_survivor"] = round(self.mission_elapsed, 1)
                if drone_id and drone_id in self.drones:
                    self.drones[drone_id].survivors_located += 1
                if sector_id in self.sectors:
                    self.sectors[sector_id]["survivors_found"].append(list(pos))

                # Create structured incident record (deduplicated by survivor coordinates)
                if not any(tuple(inc["sim_coordinates"]) == tuple(pos) for inc in self.incidents):
                    self._incident_counter += 1
                    nearby_hz = self._nearby_known_hazards(sector_id)
                    prio_level, prio_score, prio_factors = self._compute_incident_priority(
                        sector_id, nearby_hz, self.mission_elapsed
                    )
                    sec_hz = self.sectors.get(sector_id, {}).get("hazard")
                    sensor_conf = 0.58 if sec_hz == "fire" else (0.71 if sec_hz == "smoke" else 0.84)
                    inc = {
                        "incident_id": f"INC-{self._incident_counter:03d}",
                        "mission_id": self.mission_id,
                        "detecting_drone": drone_id,
                        "detecting_drone_label": self._drone_label(drone_id),
                        "detected_at_elapsed": round(self.mission_elapsed, 1),
                        "detected_at_iso": datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z",
                        "sector_id": sector_id,
                        "sim_coordinates": [round(float(v), 2) for v in pos],
                        "geo_coordinates": {"lat": lat, "lon": lon},
                        "nearby_hazards": nearby_hz,
                        "sensor_confidence": sensor_conf,
                        "sensor_model_note": "Deterministic simulated thermal model (clear=0.84, smoke=0.71, fire_clutter=0.58)",
                        "detection_status": "confirmed_simulated_contact",
                        "workflow_status": "awaiting_review",
                        "acknowledged": False,
                        "acknowledged_by": None,
                        "acknowledged_at": None,
                        "priority": prio_level,
                        "priority_score": prio_score,
                        "priority_factors": prio_factors,
                        "notes": [],
                        "disclaimer": "Simulated thermal detection only — physical rescue/evacuation is not modelled.",
                    }
                    self.incidents.append(inc)

                label = self._drone_label(drone_id) or "Fleet"
                self.record_timeline(
                    f"Potential survivor detected by {label} in {sector_id} — incident {self.incidents[-1]['incident_id']} logged.",
                    category="survivor",
                    severity="success",
                    drone_id=drone_id,
                )
                if not self._isolated:
                    log_event(
                        f"🔥 NEW SURVIVOR FOUND by {drone_id or 'swarm'} in {sector_id} at {pos}!",
                        drone_id=drone_id,
                        mission_log=self.mission_log,
                    )
        return detected

    def update_incident(self, incident_id: str, *, workflow_status: str = None, acknowledged: bool = None, operator_note: str = None, operator_name: str = "Operator") -> dict:
        valid_statuses = {
            "detected",
            "awaiting_review",
            "acknowledged",
            "ground_team_recommended",
            "investigation_recorded",
            "closed",
            "unresolved",
        }
        with self._lock:
            inc = next((i for i in self.incidents if i["incident_id"] == incident_id), None)
            if not inc:
                return {"error": f"Incident {incident_id} not found"}
            if workflow_status:
                if workflow_status not in valid_statuses:
                    return {"error": f"Invalid workflow_status: {workflow_status}"}
                inc["workflow_status"] = workflow_status
                if workflow_status in ("acknowledged", "ground_team_recommended", "investigation_recorded", "closed"):
                    inc["acknowledged"] = True
                    inc["acknowledged_by"] = inc["acknowledged_by"] or operator_name
                    inc["acknowledged_at"] = inc["acknowledged_at"] or (datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z")
            if acknowledged is True:
                inc["acknowledged"] = True
                inc["acknowledged_by"] = operator_name
                inc["acknowledged_at"] = datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z"
                if inc["workflow_status"] in ("detected", "awaiting_review"):
                    inc["workflow_status"] = "acknowledged"
            if operator_note and operator_note.strip():
                inc["notes"].append({
                    "ts": datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z",
                    "author": operator_name,
                    "text": operator_note.strip()[:500],
                })
            self.record_timeline(
                f"Incident {incident_id} updated ({inc['workflow_status']}) by {operator_name}.",
                category="incident",
                severity="info",
            )
            return {"status": "ok", "incident": dict(inc)}

    def _record_replay_frame(self, force: bool = False):
        if not force and (self.mission_elapsed - self._last_replay_t) < 2.0:
            return
        if len(self.replay_frames) >= 300:
            return
        self._last_replay_t = self.mission_elapsed
        scannable = max(1, len(self.sectors))
        thermal_scanned_count = sum(1 for s in self.sectors.values() if s.get("thermal_scanned", False))
        self.replay_frames.append({
            "t": round(self.mission_elapsed, 1),
            "coverage_pct": int((thermal_scanned_count / scannable) * 100),
            "found_survivors": len(self.discovered_survivors),
            "incident_count": len(self.incidents),
            "fire_sectors": sorted(self.fire_sector_ids),
            "drones": {
                did: {
                    "x": round(d.coordinates[0], 1),
                    "z": round(d.coordinates[2], 1),
                    "battery": round(d.battery_remaining, 1),
                    "status": d.status,
                    "target_sector": d.target_sector,
                }
                for did, d in self.drones.items()
            },
        })

    def set_commander_state(self, commander_payload: dict):
        with self._lock:
            self.commander_state.update(commander_payload)

    def _release_unfinished_sectors(self, drone_id: str, *, record_for_reassignment: bool = False):
        released = []
        for sid, s in self.sectors.items():
            if s.get("assigned_to") == drone_id and not s.get("thermal_scanned"):
                s["assigned_to"] = None
                if s.get("status") == "assigned":
                    s["status"] = "unscanned"
                released.append(sid)
                if record_for_reassignment:
                    self._pending_reassignment_sectors[sid] = drone_id
        return released

    def _handle_drone_offline(self, drone: Drone, reason: str):
        already_offline = drone.status == "offline"
        drone.failure_reason = reason
        drone.set_status("offline")
        drone.target_sector = None
        drone.current_reason = None
        drone.scanning_pending = False
        drone.scan_started_at = None
        drone.scan_sector_id = None
        drone.scan_elapsed = 0.0
        released = self._release_unfinished_sectors(drone.id, record_for_reassignment=True)
        if not already_offline:
            self.metrics["drone_failures"] += 1
            rel_txt = f" — released {', '.join(released)} for reassignment" if released else ""
            reason_txt = "battery depleted" if reason == "battery_depleted" else "simulated failure"
            self.record_timeline(
                f"{drone.display_id} went offline ({reason_txt}){rel_txt}.",
                category="fleet",
                severity="critical",
                drone_id=drone.id,
            )
            log_event(
                f"⚠️ {drone.id} OFFLINE ({reason}){rel_txt}",
                drone_id=drone.id,
                mission_log=self.mission_log,
            )

    def _swarm_on_arrival(self, drone: Drone, sector_id: str | None):
        """Notify swarm to decide next action for this arrived drone."""
        try:
            try:
                import mcp_system.mcp_server as mcp_srv
                plan = mcp_srv.latest_plan
            except Exception:
                plan = None
            world = {
                "sectors": self.sectors,
                "drones": {did: d.to_dict() for did, d in self.drones.items()},
                "grid_size": self.grid_size,
            }
            drone_list = list(self.drones.values())
            if self.strategy_mode == "fixed":
                actions = swarm_system.fixed_step(drone_list, world, waiting={drone.id})
            else:
                actions = swarm_system.swarm_step(
                    drone_list,
                    world,
                    plan,
                    None,
                    waiting={drone.id},
                )
            if not actions:
                return
            idx = drone_list.index(drone)
            if idx >= len(actions):
                return
            act = actions[idx]
            if not act or act.get("action") == "noop":
                return
            if act.get("action") == "move":
                tx, _, tz = act.get("target", (None, None, None))
                if tx is not None and tz is not None:
                    sid = act.get("sector") or self._get_sector_at(tx, tz)
                    self.set_drone_target(drone.id, sid, act.get("reason", "swarm_step"))
            elif act.get("action") == "return":
                self.set_drone_target(drone.id, "__RECALL__", act.get("reason", "swarm_return"))
        except Exception:
            pass

    def _begin_thermal_scan(self, drone: Drone, sector_id: str) -> dict:
        if sector_id not in self.sectors:
            return {"error": f"Sector {sector_id} not found"}
        sector = self.sectors[sector_id]
        if sector.get("thermal_scanned"):
            self.metrics["redundant_search_attempts"] += 1
            return {"error": f"Sector {sector_id} already thermal scanned"}
        if sector.get("assigned_to") and sector.get("assigned_to") != drone.id:
            return {"error": f"Sector {sector_id} already assigned to {sector.get('assigned_to')}"}
        if getattr(drone, "force_recall_requested", False) or drone.target_sector == "__RECALL__":
            return {"status": "interrupted", "reason": "force_recall"}

        cx, cz = sector["center"]
        dist = math.hypot(drone.coordinates[0] - cx, drone.coordinates[2] - cz)
        if dist > settings.thermal_scan_radius:
            return {
                "error": f"Drone {drone.id} too far from {sector_id} ({dist:.1f}u > {settings.thermal_scan_radius}u)",
                "distance": round(dist, 1),
            }

        sector["assigned_to"] = drone.id
        sector["status"] = "scanning"
        sector["discovered"] = True
        sector["hazard"] = sector["true_hazard"]
        drone.scanning_pending = True
        drone.scan_sector_id = sector_id
        drone.scan_started_at = time.time()
        drone.scan_elapsed = 0.0
        drone.scan_duration = float(settings.thermal_scan_duration)
        drone.set_status("scanning")
        self.record_timeline(
            f"{drone.display_id} started thermal scan of {sector_id}.",
            category="scan",
            severity="info",
            drone_id=drone.id,
        )
        return {"status": "scanning", "drone": drone.id, "sector": sector_id}

    def _complete_thermal_scan(self, drone: Drone) -> dict:
        current_sid = drone.scan_sector_id or self._get_sector_at(drone.coordinates[0], drone.coordinates[2])
        if drone.status == "offline":
            drone.scanning_pending = False
            drone.scan_sector_id = None
            drone.scan_started_at = None
            return {"status": "offline"}

        if getattr(drone, "force_recall_requested", False) or drone.target_sector == "__RECALL__":
            drone.scanning_pending = False
            drone.scan_sector_id = None
            drone.scan_started_at = None
            drone.scan_elapsed = 0.0
            if current_sid in self.sectors and not self.sectors[current_sid].get("thermal_scanned"):
                self.sectors[current_sid]["assigned_to"] = None
                self.sectors[current_sid]["status"] = "unscanned"
            drone.set_status("moving")
            return {"status": "interrupted", "reason": "force_recall", "drone": drone.id, "sector": current_sid}

        multiplier = self._battery_multiplier_at(drone.coordinates[0], drone.coordinates[2])
        scan_cost = drone_system.scan_drain(settings, multiplier)
        drone.drain_battery(scan_cost)

        if drone.status == "offline":
            self._handle_drone_offline(drone, "battery_depleted")
            return {"status": "offline", "sector": current_sid}

        detected = self._detect_survivors_in_sector(current_sid, drone_id=drone.id)

        if current_sid in self.sectors:
            sec = self.sectors[current_sid]
            sec["thermal_scanned"] = True
            sec["scanned"] = True
            sec["discovered"] = True
            sec["hazard"] = sec["true_hazard"]
            sec["assigned_to"] = drone.id
            sec["status"] = "scanned"
            self.discovered_sector_ids.add(current_sid)

        drone.completed_scans += 1
        self.metrics["completed_assignments"] += 1
        drone.scanning_pending = False
        drone.scan_sector_id = None
        drone.scan_started_at = None
        drone.scan_elapsed = 0.0
        drone.target_sector = None
        drone.current_reason = None
        drone.set_status("idle")

        self.record_timeline(
            f"{drone.display_id} completed thermal scan of {current_sid}"
            + (f" ({len(detected)} survivor(s) detected)." if detected else " (no survivors detected)."),
            category="scan",
            severity="success" if detected else "info",
            drone_id=drone.id,
        )
        log_event(
            f"SCAN_DONE {drone.id} sector={current_sid} detected={len(detected)} battery={drone.battery_remaining:.1f}%",
            drone_id=drone.id,
            mission_log=self.mission_log,
        )

        self._swarm_on_arrival(drone, current_sid)

        return {
            "drone": drone.id,
            "position": list(drone.coordinates),
            "sector": current_sid,
            "detected_count": len(detected),
            "detected": [list(s) for s in detected],
            "battery_after": round(drone.battery_remaining, 1),
        }

    def _auto_step_drone(self, drone: Drone, dt: float):
        """Advance drone kinematics, energy, discovery, scanning, and charging deterministically."""
        if dt <= 0:
            return

        if drone.status == "offline":
            self._release_unfinished_sectors(drone.id, record_for_reassignment=False)
            return

        if drone.status == "charging":
            drone.charge(dt * settings.recharge_rate_per_sec)
            drone.move_to(*drone.base_coordinates)
            if drone.battery_remaining >= 100.0:
                drone.set_status("idle")
                drone.target_sector = None
                drone.current_reason = None
                drone.force_recall_requested = False
                self.record_timeline(
                    f"{drone.display_id} fully charged (100%) and ready for assignment.",
                    category="battery",
                    severity="success",
                    drone_id=drone.id,
                )
                log_event(f"{drone.id} fully charged, ready for assignment.", drone_id=drone.id, mission_log=self.mission_log)
                self._swarm_on_arrival(drone, None)
            return

        if drone.status == "scanning":
            drone.scan_elapsed += dt
            if drone.scan_elapsed >= drone.scan_duration:
                self._complete_thermal_scan(drone)
            return

        target = drone.target_sector
        if not target:
            return

        if target == "__RECALL__":
            dest_x, dest_y, dest_z = drone.base_coordinates
        elif target in self.sectors:
            cx, cz = self.sectors[target]["center"]
            dest_x, dest_y, dest_z = cx, drone.coordinates[1], cz
        else:
            drone.target_sector = None
            return

        # Dynamic safety reserve check
        reserve = settings.safety_margin
        if target != "__RECALL__":
            to_base_dist = math.hypot(drone.coordinates[0] - settings.base_x, drone.coordinates[2] - settings.base_z)
            rtb_needed = to_base_dist * settings.drain_per_unit * 1.2 + reserve * 0.6
            if drone.battery_remaining <= max(reserve, rtb_needed):
                self._release_unfinished_sectors(drone.id, record_for_reassignment=False)
                drone.target_sector = "__RECALL__"
                drone.current_reason = "low_battery_rtb"
                dest_x, dest_y, dest_z = drone.base_coordinates
                target = "__RECALL__"
                self.record_timeline(
                    f"{drone.display_id} returning to base due to low battery ({drone.battery_remaining:.0f}%).",
                    category="battery",
                    severity="warning",
                    drone_id=drone.id,
                )

        ox, oy, oz = drone.coordinates
        dx, dy, dz = dest_x - ox, dest_y - oy, dest_z - oz
        dist = math.sqrt(dx * dx + dy * dy + dz * dz)
        if dist < 1e-4:
            arrived = True
            nx, ny, nz = ox, oy, oz
        else:
            max_step = settings.autopilot_speed * dt
            if dist <= max_step:
                nx, ny, nz = dest_x, dest_y, dest_z
                arrived = True
            else:
                scale = max_step / dist
                nx = ox + dx * scale
                ny = oy + dy * scale
                nz = oz + dz * scale
                arrived = False

        if (nx, ny, nz) != (ox, oy, oz):
            hazard_mult = self._battery_multiplier_at(ox, oz)
            wind_mult = hazard_system.wind_multiplier((ox, oy, oz), (nx, ny, nz), self.wind)
            cost = drone_system.move_drain((ox, oy, oz), (nx, ny, nz), settings, hazard_mult * wind_mult)
            drone.move_to(nx, ny, nz)
            drone.drain_battery(cost)
            if drone.status == "offline":
                self._handle_drone_offline(drone, "battery_depleted")
                return

        # Passive 3x3 discovery & fly-over scan along crossed sectors
        last_sid = self.drone_last_sector.get(drone.id)
        current_sid = self._get_sector_at(nx, nz)
        self.drone_last_sector[drone.id] = current_sid
        if last_sid != current_sid or last_sid is None:
            self._discover_neighbors(drone.id, current_sid, nx, nz)
            for sid in self._sector_line(last_sid, current_sid):
                if sid in self.sectors:
                    self.scan_sector(drone.id, sid, auto=True)

        if arrived:
            if target == "__RECALL__":
                self._release_unfinished_sectors(drone.id, record_for_reassignment=False)
                drone.move_to(*drone.base_coordinates)
                drone.set_status("charging")
                self.drone_last_charge_ts[drone.id] = time.time()
                drone.target_sector = None
                drone.current_reason = None
                drone.force_recall_requested = False
                self.record_timeline(
                    f"{drone.display_id} returned to base and started charging ({drone.battery_remaining:.0f}%).",
                    category="battery",
                    severity="info",
                    drone_id=drone.id,
                )
                log_event(f"{drone.id} returned to base for charging.", drone_id=drone.id, mission_log=self.mission_log)
            else:
                drone.target_sector = None
                drone.current_reason = None
                if current_sid and self.sectors.get(current_sid, {}).get("thermal_scanned"):
                    self.metrics["redundant_search_attempts"] += 1
                    drone.set_status("idle")
                    self._swarm_on_arrival(drone, current_sid)
                else:
                    self._begin_thermal_scan(drone, current_sid)
        else:
            drone.set_status("moving")

    def step(self, dt: float):
        """Advance simulation deterministically by dt seconds (called by background loop or tests)."""
        with self._lock:
            if self.mission_status != "active" or self.paused or dt <= 0:
                return
            effective_dt = min(1.0, dt * max(0.1, float(getattr(settings, "speed_multiplier", 1.0))))
            self.mission_elapsed += effective_dt

            now = time.time()
            if now - self.last_wind_update >= 1.5:
                hazard_system.update_wind(self)
                self.last_wind_update = now

            drone_system.idle_drain(self.drones, effective_dt)
            for drone in list(self.drones.values()):
                if drone.status == "offline" and drone.failure_reason == "battery_depleted":
                    self._handle_drone_offline(drone, "battery_depleted")
                else:
                    self._auto_step_drone(drone, effective_dt)

            survivor_system.mark_expired_survivors(self, elapsed_seconds=self.mission_elapsed)
            # Sync expiry onto discovered_survivor_details
            expired_pos = {tuple(s["pos"]) for s in self.survivors if s.get("expired")}
            for item in self.discovered_survivor_details:
                if tuple(item["pos"]) in expired_pos:
                    item["expired"] = True

            scannable = len(self.sectors)
            thermal_scanned_count = sum(1 for s in self.sectors.values() if s.get("thermal_scanned", False))
            all_offline = bool(self.drones) and all(d.status == "offline" for d in self.drones.values())
            timed_out = self.time_limit_seconds > 0 and self.mission_elapsed >= self.time_limit_seconds

            if all_offline:
                self.mission_status = "failure"
                self.metrics["completed_missions"] += 1
                self.record_timeline("Mission failed: all aircraft are offline.", category="mission", severity="critical")
                if not self._isolated:
                    log_event("Mission Failed: All drones offline.", mission_log=self.mission_log)
            elif timed_out:
                self.mission_status = "timeout"
                self.metrics["completed_missions"] += 1
                self.record_timeline(
                    f"Mission time limit ({self.time_limit_seconds}s) reached — {thermal_scanned_count}/{scannable} sectors scanned.",
                    category="mission",
                    severity="warning",
                )
            elif self.mission_goal == "findAll":
                living = [s for s in self.survivors if not s.get("expired")]
                found_set = {tuple(p) for p in self.discovered_survivors}
                all_living_found = bool(self.survivors) and all(tuple(s["pos"]) in found_set for s in living)
                if all_living_found or (scannable > 0 and thermal_scanned_count >= scannable):
                    self.mission_status = "success"
                    self.metrics["completed_missions"] += 1
                    self.record_timeline(
                        f"Mission complete: {len(self.discovered_survivors)}/{len(self.survivors)} survivors located, {thermal_scanned_count}/{scannable} sectors scanned.",
                        category="mission",
                        severity="success",
                    )
                    if not self._isolated:
                        log_event("Mission Complete: Find-all objective satisfied.", mission_log=self.mission_log)
            else:
                if scannable > 0 and thermal_scanned_count >= scannable:
                    self.mission_status = "success"
                    self.metrics["completed_missions"] += 1
                    self.record_timeline(
                        f"Mission complete: all {scannable} sectors thermally scanned ({len(self.discovered_survivors)}/{len(self.survivors)} survivors located).",
                        category="mission",
                        severity="success",
                    )
                    if not self._isolated:
                        log_event(f"Mission Complete: All {scannable} sectors thermal scanned.", mission_log=self.mission_log)

            self._record_replay_frame(force=self.mission_status != "active")

    def log(self, message: str, level: str = "info", drone_id: str | None = None):
        try:
            log_event(message, level=level, drone_id=drone_id, mission_log=self.mission_log)
        except Exception:
            pass

    def _record_hazard_redirect(self, drone_id: str, sector_id: str, reason: str | None = None):
        try:
            if sector_id not in self.sectors:
                return
            self.hazard_redirect_counter += 1
            cx, cz = self.sectors[sector_id].get("center", (None, None))
            evt = {
                "event_id": self.hazard_redirect_counter,
                "drone_id": drone_id,
                "sector_id": sector_id,
                "reason": reason or "hazard_redirect",
                "center": (cx, settings.base_y, cz),
                "ts": time.time(),
            }
            self.hazard_redirects.append(evt)
            now = time.time()
            self.hazard_redirects = [e for e in self.hazard_redirects if now - e.get("ts", now) <= 5][-50:]
            log_event(
                f"HAZARD REDIRECT sector={sector_id} reason={reason or 'hazard_redirect'}",
                drone_id=drone_id,
                mission_log=self.mission_log,
            )
        except Exception:
            pass

    def update_drone_telemetry(
        self,
        drone_id: str,
        battery: float,
        x: float,
        y: float,
        z: float,
        status: str,
        clear_target: bool = False,
    ) -> dict:
        """Accept external telemetry updates safely without overriding active scans or offline faults."""
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]
            if drone.status == "offline":
                return {"status": "offline", "battery": round(drone.battery_remaining, 1)}
            self.drone_last_telemetry_ts[drone_id] = time.time()
            if battery is not None:
                drone.battery_remaining = max(0.0, min(100.0, float(battery)))
            if None not in (x, y, z):
                drone.move_to(float(x), float(y), float(z))
            if status and drone.status not in ("scanning", "charging"):
                drone.set_status(status)
            if clear_target:
                self._release_unfinished_sectors(drone_id, record_for_reassignment=False)
                drone.target_sector = None
            return {"status": "success", "drone": drone.to_dict()}

    def list_drones(self):
        with self._lock:
            return list(self.drones.keys())

    def add_drone(self, drone_id: str = None, x: float = None, z: float = None) -> dict:
        with self._lock:
            if not drone_id:
                existing_nums = [
                    int(d.split("_")[1])
                    for d in self.drones.keys()
                    if d.startswith("drone_") and d.split("_")[1].isdigit()
                ]
                next_num = max(existing_nums, default=0) + 1
                drone_id = f"drone_{next_num}"

            if drone_id in self.drones:
                return {"error": f"Drone {drone_id} already exists"}

            idx = len(self.drones)
            bx = settings.base_x if x is None else float(x)
            bz = settings.base_z if z is None else float(z)
            # Arrange drones neatly on helipads around base
            pad_offsets = [(0, 0), (5, 0), (0, 5), (5, 5), (10, 0), (10, 5), (0, 10), (5, 10)]
            ox, oz = pad_offsets[idx % len(pad_offsets)]
            px = bx + ox
            pz = bz + oz

            new_drone = Drone(drone_id, 100.0, "idle", (px, settings.base_y, pz))
            new_drone.base_coordinates = (px, settings.base_y, pz)
            self.drones[drone_id] = new_drone
            self.drone_last_sector[drone_id] = None

            log_event(
                f"🚁 NEW DRONE ADDED: {drone_id} at ({px:.1f}, {settings.base_y}, {pz:.1f}) with 100% battery",
                mission_log=self.mission_log,
            )

            return {
                "status": "success",
                "drone_id": drone_id,
                "battery": 100,
                "position": [px, settings.base_y, pz],
                "fleet_size": len(self.drones),
            }

    def get_fleet_status(self):
        with self._lock:
            res = {}
            for did, d in self.drones.items():
                th = None
                if d.target_sector and d.target_sector in self.sectors:
                    sec = self.sectors[d.target_sector]
                    th = sec.get("hazard") if sec.get("discovered") else None
                res[did] = d.to_dict(target_hazard=th)
                lat, lon = geospatial.sim_to_latlon(d.coordinates[0], d.coordinates[2], self.mission_bbox, self.grid_size)
                res[did]["geo"] = {"lat": lat, "lon": lon}
            return res

    def get_drone_status(self, drone_id):
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            d = self.drones[drone_id]
            th = None
            if d.target_sector and d.target_sector in self.sectors:
                sec = self.sectors[d.target_sector]
                th = sec.get("hazard") if sec.get("discovered") else None
            return d.to_dict(target_hazard=th)

    def set_drone_target(self, drone_id, sector_id, reason=None):
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]

            if drone.status == "offline":
                return {"error": f"Drone {drone_id} is offline"}

            if drone.status == "scanning" or drone.scanning_pending:
                if sector_id != "__RECALL__":
                    return {"error": f"Drone {drone_id} is scanning; target change deferred"}

            # Release previous UNFINISHED assignment only (never reset thermal_scanned!)
            if drone.target_sector and drone.target_sector in self.sectors:
                old_s = self.sectors[drone.target_sector]
                if old_s.get("assigned_to") == drone_id and not old_s.get("thermal_scanned"):
                    old_s["assigned_to"] = None
                    if old_s.get("status") == "assigned":
                        old_s["status"] = "unscanned"

            if sector_id == "__RECALL__":
                drone.force_recall_requested = True
                self._release_unfinished_sectors(drone_id, record_for_reassignment=False)
                drone.target_sector = "__RECALL__"
                drone.current_reason = reason or "battery_recall"
                if drone.status not in ("offline", "charging"):
                    drone.set_status("moving")
                self.record_timeline(
                    f"{drone.display_id} returning to base ({drone.current_reason.replace('_', ' ')}).",
                    category="battery",
                    severity="warning",
                    drone_id=drone_id,
                )
                log_event(f"STATE: {drone_id} target set to __RECALL__", drone_id=drone_id, mission_log=self.mission_log)
                return {"status": "success", "drone_id": drone_id, "target": "__RECALL__"}

            if sector_id not in self.sectors:
                drone.target_sector = None
                return {"error": f"Sector {sector_id} not found"}

            drone.force_recall_requested = False
            target_sector = self.sectors[sector_id]

            if target_sector.get("thermal_scanned"):
                self.metrics["redundant_search_attempts"] += 1
                return {"error": f"Sector {sector_id} already completed", "status": "skipped", "sector_id": sector_id}

            assigned_to = target_sector.get("assigned_to")
            if assigned_to and assigned_to != drone_id:
                return {
                    "error": f"Sector {sector_id} already assigned to {assigned_to}",
                    "status": "busy",
                    "sector_id": sector_id,
                    "assigned_to": assigned_to,
                }

            if drone.target_sector == sector_id and target_sector.get("assigned_to") == drone_id:
                return {"status": "noop", "drone_id": drone_id, "target": sector_id}

            # Feasibility check (apply hazard multiplier over hazard zone, not entire transit)
            center = target_sector["center"]
            known_hz = target_sector.get("hazard") if target_sector.get("discovered") else "unknown"
            hazard_mult = 2.0 if known_hz == "fire" else (self.smoke_multiplier if known_hz == "smoke" else 1.0)
            to_target = math.hypot(center[0] - drone.coordinates[0], center[1] - drone.coordinates[2])
            to_base = math.hypot(center[0] - settings.base_x, center[1] - settings.base_z)
            move_cost = (to_target + to_base) * settings.drain_per_unit * 1.15
            hazard_extra = (self.sector_width * 1.5) * settings.drain_per_unit * max(0.0, hazard_mult - 1.0)
            scan_cost = drone_system.scan_drain(settings, hazard_mult)
            round_trip_cost = move_cost + hazard_extra + scan_cost + settings.safety_margin
            if drone.battery_remaining < round_trip_cost:
                drone.target_sector = "__RECALL__"
                drone.current_reason = "battery_recall"
                if drone.status not in ("offline", "charging"):
                    drone.set_status("moving")
                self.record_timeline(
                    f"{drone.display_id} recalled to base (battery {drone.battery_remaining:.0f}% below round-trip requirement).",
                    category="battery",
                    severity="warning",
                    drone_id=drone_id,
                )
                return {"status": "recall", "drone_id": drone_id, "target": "__RECALL__", "reason": "battery_recall"}

            target_sector["assigned_to"] = drone_id
            target_sector["status"] = "assigned"
            drone.target_lock_until = time.time() + (2.0 if (reason and "smoke" in str(reason).lower()) else 4.0)
            drone.target_sector = sector_id
            drone.current_reason = reason
            if drone.status not in ("offline", "charging", "scanning"):
                drone.set_status("moving")

            decision = {
                "sector": sector_id, "observed": f"{known_hz or 'unknown'} hazard status, {drone.battery_remaining:.0f}% battery",
                "reason": reason, "source": "Deterministic coordination",
            }
            # Check if this was a reassigned task from an offline drone
            if sector_id in self._pending_reassignment_sectors:
                prev_did = self._pending_reassignment_sectors.pop(sector_id)
                self.metrics["reassigned_tasks"] += 1
                self.record_timeline(
                    f"Coordinator reassigned unfinished {sector_id} from {self._drone_label(prev_did)} to {drone.display_id}.",
                    category="reassignment",
                    severity="info",
                    drone_id=drone_id, decision=decision,
                )
            else:
                hz = target_sector.get("hazard") if target_sector.get("discovered") else None
                hz_txt = f" ({hz})" if hz in ("fire", "smoke") else ""
                self.record_timeline(
                    f"{drone.display_id} assigned to {sector_id}{hz_txt}.",
                    category="assignment",
                    severity="info",
                    drone_id=drone_id, decision=decision,
                )

            log_event(
                f"target set sector={sector_id} reason={reason} battery={drone.battery_remaining:.2f}",
                drone_id=drone_id,
                mission_log=self.mission_log,
            )
            return {"status": "success", "drone_id": drone_id, "target": sector_id}

    def introduce_fire(self, sector_id: str = None) -> dict:
        """Scenario control: introduce a new active fire hazard into a non-base sector."""
        with self._lock:
            if not sector_id:
                candidates = [
                    sid
                    for sid, s in self.sectors.items()
                    if sid not in self.fire_sector_ids
                    and not (s["row"] <= 1 and s["col"] <= 1)
                    and not s.get("thermal_scanned")
                ]
                if not candidates:
                    candidates = [
                        sid
                        for sid, s in self.sectors.items()
                        if sid not in self.fire_sector_ids and not (s["row"] <= 1 and s["col"] <= 1)
                    ]
                if not candidates:
                    return {"error": "No eligible sector available for new fire hazard"}
                sector_id = random.choice(candidates)

            if sector_id not in self.sectors:
                return {"error": f"Sector {sector_id} not found"}

            sec = self.sectors[sector_id]
            self.fire_sector_ids.add(sector_id)
            self.smoke_sector_ids.discard(sector_id)
            self.fire_multipliers[sector_id] = 2.0
            sec["true_hazard"] = "fire"
            sec["hazard"] = "fire"
            sec["discovered"] = True
            self.discovered_sector_ids.add(sector_id)
            # Re-open sector if it was previously scanned as clear so fleet re-checks new fire
            if sec.get("thermal_scanned"):
                sec["thermal_scanned"] = False
                sec["scanned"] = False
                sec["assigned_to"] = None
                sec["status"] = "unscanned"

            r, c = sec["row"], sec["col"]
            for dr, dc in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
                nr, nc = r + dr, c + dc
                if 0 <= nr < self.sector_rows and 0 <= nc < self.sector_cols:
                    adj = f"S{nr}_{nc}"
                    if adj not in self.fire_sector_ids:
                        self.smoke_sector_ids.add(adj)
                        self.sectors[adj]["true_hazard"] = "smoke"
                        if self.sectors[adj].get("discovered"):
                            self.sectors[adj]["hazard"] = "smoke"

            # Reconsider affected drone assignments (e.g. if assigned drone lacks battery for 3x fire hazard)
            reconsidered = []
            for d in self.drones.values():
                if d.target_sector == sector_id and d.status != "offline":
                    cx, cz = sec["center"]
                    to_t = math.hypot(cx - d.coordinates[0], cz - d.coordinates[2])
                    to_b = math.hypot(cx - settings.base_x, cz - settings.base_z)
                    need = (to_t + to_b) * settings.drain_per_unit * 3.0 * 1.2 + settings.scan_cost * 3.0 + settings.safety_margin
                    if d.battery_remaining < need:
                        self.set_drone_target(d.id, "__RECALL__", "hazard_changed_low_battery")
                        reconsidered.append(d.id)

            self.record_timeline(
                f"New fire outbreak reported in {sector_id} — swarm priorities updated.",
                category="hazard",
                severity="critical",
            )
            log_event(f"🔥 SCENARIO: New fire hazard introduced in {sector_id}", mission_log=self.mission_log)
            return {"status": "success", "sector_id": sector_id, "reconsidered": reconsidered}

    def simulate_drone_failure(self, drone_id: str, reason: str = "simulated_failure") -> dict:
        """Scenario control: take a drone offline and release unfinished sector assignments."""
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]
            if drone.status == "offline":
                return {"status": "already_offline", "drone_id": drone_id}
            self._handle_drone_offline(drone, reason)
            return {"status": "success", "drone_id": drone_id, "operational_status": "Offline"}

    def set_wind(self, speed_kmh: float = None, delta_kmh: float = None, angle_deg: float = None) -> dict:
        """Scenario control: adjust wind speed/angle and recalculate description."""
        with self._lock:
            cur = float(self.wind.get("speed_kmh", settings.wind_speed_kmh))
            if speed_kmh is not None:
                new_speed = float(speed_kmh)
            elif delta_kmh is not None:
                new_speed = cur + float(delta_kmh)
            else:
                new_speed = cur + 12.0
            new_speed = max(5.0, min(80.0, new_speed))
            self.wind["speed_kmh"] = round(new_speed, 1)
            settings.wind_speed_kmh = self.wind["speed_kmh"]

            if angle_deg is not None:
                self.wind["angle_deg"] = float(angle_deg) % 360.0
                settings.wind_angle_deg = self.wind["angle_deg"]

            angle = self.wind["angle_deg"]
            dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
            dir_idx = int((angle + 22.5) / 45) % 8
            self.wind["description"] = f"Wind blowing {self.wind['speed_kmh']:.1f} km/h towards {dirs[dir_idx]} ({angle:.0f}°)"
            self.record_timeline(
                f"Wind intensity updated to {self.wind['speed_kmh']:.0f} km/h {dirs[dir_idx]}.",
                category="hazard",
                severity="warning" if new_speed >= 45 else "info",
            )
            return {"status": "success", "wind": dict(self.wind)}

    def trigger_low_battery(self, drone_id: str, battery: float = 14.0) -> dict:
        """Scenario control: drop battery on a selected active drone to trigger autonomous RTB."""
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]
            if drone.status == "offline":
                return {"error": f"Drone {drone_id} is offline"}
            target_bat = max(2.0, min(100.0, float(battery)))
            drone.battery_remaining = min(drone.battery_remaining, target_bat)
            self.record_timeline(
                f"Low battery alert on {drone.display_id} ({drone.battery_remaining:.0f}%) — autonomous RTB check triggered.",
                category="battery",
                severity="warning",
                drone_id=drone_id,
            )
            if drone.battery_remaining <= settings.safety_margin + 5.0 and drone.status != "charging":
                self.set_drone_target(drone_id, "__RECALL__", "low_battery_alert")
            return {"status": "success", "drone_id": drone_id, "battery": round(drone.battery_remaining, 1)}

    def get_mission_summary(self) -> dict:
        """Return concise mission metrics summary for MCP & API consumers."""
        with self._lock:
            scannable = len(self.sectors)
            thermal_scanned = sum(1 for s in self.sectors.values() if s.get("thermal_scanned", False))
            discovered = sum(1 for s in self.sectors.values() if s.get("discovered"))
            active_drones = sum(1 for d in self.drones.values() if d.status != "offline")
            return {
                "mission_status": self.mission_status,
                "mission_goal": self.mission_goal,
                "elapsed_seconds": int(self.mission_elapsed),
                "active_drones": active_drones,
                "total_drones": len(self.drones),
                "coverage_pct": int((thermal_scanned / scannable) * 100) if scannable > 0 else 0,
                "discovery_pct": int((discovered / scannable) * 100) if scannable > 0 else 0,
                "thermal_scanned": thermal_scanned,
                "total_scannable_sectors": scannable,
                "found_survivors": len(self.discovered_survivors),
                "total_survivors": len(self.survivors),
                "metrics": dict(self.metrics),
            }

    def get_world_state(self):
        """Return authoritative world snapshot for API, UI, and MCP tools."""
        with self._lock:
            scannable = len(self.sectors)
            scanned = sum(1 for s in self.sectors.values() if s["scanned"])
            found = len(self.discovered_survivors)
            total_needed = len(self.survivors)
            discovered = sum(1 for s in self.sectors.values() if s.get("discovered"))
            thermal_scanned_count = sum(1 for s in self.sectors.values() if s.get("thermal_scanned", False))

            drones_state = self.get_fleet_status()
            active_drones = [d for d in self.drones.values() if d.status != "offline"]
            avg_bat = round(sum(d.battery_remaining for d in active_drones) / len(active_drones), 1) if active_drones else 0.0
            min_bat = round(min(d.battery_remaining for d in active_drones), 1) if active_drones else 0.0

            ground_truth_hazards = {sid: "fire" for sid in self.fire_sector_ids}
            ground_truth_hazards.update({sid: "smoke" for sid in self.smoke_sector_ids if sid not in ground_truth_hazards})

            # Thermal contacts: only survivors within active drone thermal sensor range OR already discovered
            thermal_range = settings.thermal_scan_radius * 2.2
            discovered_set = {tuple(p) for p in self.discovered_survivors}
            thermal_contacts = []
            for s in self.survivors:
                pos = tuple(s["pos"])
                is_disc = pos in discovered_set
                nearest_did = None
                in_range = False
                for did, d in self.drones.items():
                    if d.status == "offline":
                        continue
                    dist = math.hypot(pos[0] - d.coordinates[0], pos[2] - d.coordinates[2])
                    if dist <= thermal_range:
                        in_range = True
                        nearest_did = did
                        break
                if in_range or is_disc:
                    thermal_contacts.append({
                        "pos": list(pos),
                        "detected": is_disc,
                        "expired": bool(s.get("expired")),
                        "in_sensor_range": in_range,
                        "drone_id": nearest_did,
                    })

            now = time.time()
            redirects = [e for e in self.hazard_redirects if now - e.get("ts", now) <= 5]
            self.hazard_redirects = redirects

            return {
                "mission_id": self.mission_id,
                "mission_epoch": self.mission_epoch,
                "mission_status": self.mission_status,
                "mission_goal": self.mission_goal,
                "strategy_mode": self.strategy_mode,
                "time_limit_seconds": self.time_limit_seconds,
                "mission_complete": self.mission_status in ("success", "failure", "timeout"),
                "paused": self.paused,
                "grid_size": self.grid_size,
                "geospatial": {
                    "scenario_id": self.scenario_id,
                    "designation": self.scenario_designation,
                    "region_name": self.scenario_region_name,
                    "bbox": dict(self.mission_bbox),
                    "dimensions": geospatial.bbox_dimensions_km(self.mission_bbox),
                    "base_geo": {
                        "lat": geospatial.sim_to_latlon(settings.base_x, settings.base_z, self.mission_bbox, self.grid_size)[0],
                        "lon": geospatial.sim_to_latlon(settings.base_x, settings.base_z, self.mission_bbox, self.grid_size)[1],
                    },
                },
                "found_survivors": found,
                "total_survivors": total_needed,
                "expired_survivors_count": sum(1 for s in self.survivors if s.get("expired")),
                "sectors_scanned": scanned,
                "total_scannable_sectors": scannable,
                "sectors_discovered": discovered,
                "discovery_pct": int((discovered / scannable) * 100) if scannable > 0 else 0,
                "coverage_pct": int((thermal_scanned_count / scannable) * 100) if scannable > 0 else 0,
                "thermal_scanned": thermal_scanned_count,
                "drones": drones_state,
                "sectors": self.sectors,
                "discovered_survivors": self.discovered_survivors,
                "discovered_survivor_details": self.discovered_survivor_details,
                "incidents": list(self.incidents),
                "commander": dict(self.commander_state),
                "replay_frame_count": len(self.replay_frames),
                "thermal_contacts": thermal_contacts,
                "wind": self.wind,
                "ground_truth_hazards": ground_truth_hazards,
                "hazard_redirects": redirects,
                "mission_log": self.mission_log[-30:],
                "timeline_events": self.timeline_events[-80:],
                "technical_logs": self.technical_logs[-80:],
                "ai_status": dict(self._ai_status),
                "metrics": {
                    "active_drones": len(active_drones),
                    "total_drones": len(self.drones),
                    "fleet_avg_battery": avg_bat,
                    "fleet_min_battery": min_bat,
                    "drone_failures": self.metrics["drone_failures"],
                    "completed_assignments": self.metrics["completed_assignments"],
                    "time_to_first_survivor": self.metrics["time_to_first_survivor"],
                    "time_to_final_survivor": self.metrics.get("time_to_final_survivor"),
                    "redundant_search_attempts": self.metrics["redundant_search_attempts"],
                    "reassigned_tasks": self.metrics["reassigned_tasks"],
                    "completed_missions": self.metrics["completed_missions"],
                    "total_distance_travelled": round(sum(d.distance_travelled for d in self.drones.values()), 1),
                    "total_energy_consumed": round(sum(d.energy_consumed for d in self.drones.values()), 1),
                },
                "elapsed_seconds": int(self.mission_elapsed),
            }

    def move_to(self, drone_id, x, y, z):
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]
            if drone.status == "offline":
                return {"error": f"Drone {drone_id} is offline"}

            dest_sector = self._get_sector_at(x, z)
            if dest_sector not in self.sectors:
                return {"error": f"Destination sector {dest_sector} not found"}

            old_coords = drone.coordinates
            hazard_mult = self._battery_multiplier_at(old_coords[0], old_coords[2])
            wind_mult = hazard_system.wind_multiplier(old_coords, (x, y, z), self.wind)
            total_mult = hazard_mult * wind_mult

            drone.move_to(x, y, z)
            cost = drone_system.move_drain(old_coords, (x, y, z), settings, total_mult)
            drone.drain_battery(cost)
            if drone.status == "offline":
                self._handle_drone_offline(drone, "battery_depleted")

            log_event(
                f"move to=({x:.1f},{y:.1f},{z:.1f}) from={old_coords} battery={drone.battery_remaining:.2f} mult={total_mult:.2f}",
                drone_id=drone_id,
                mission_log=self.mission_log,
            )
            return drone.to_dict()

    def thermal_scan(self, drone_id, sector_id=None):
        """Perform thermal scan (non-blocking lock: waits for scan duration cleanly)."""
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            drone = self.drones[drone_id]
            target_sid = sector_id if (sector_id and sector_id in self.sectors) else self._get_sector_at(drone.coordinates[0], drone.coordinates[2])
            res = self._begin_thermal_scan(drone, target_sid)
            if res.get("status") != "scanning":
                return res

        # Wait outside lock until background step completes the scan (or timeout)
        deadline = time.time() + float(settings.thermal_scan_duration) + 1.5
        while time.time() < deadline:
            with self._lock:
                d = self.drones.get(drone_id)
                sec = self.sectors.get(target_sid, {})
                if not d or d.status != "scanning" or sec.get("thermal_scanned"):
                    return {
                        "drone": drone_id,
                        "sector": target_sid,
                        "thermal_scanned": sec.get("thermal_scanned", False),
                        "battery_after": round(d.battery_remaining, 1) if d else 0.0,
                    }
            time.sleep(0.1)

        with self._lock:
            d = self.drones.get(drone_id)
            if d and d.status == "scanning":
                return self._complete_thermal_scan(d)
            return {"drone": drone_id, "sector": target_sid}

    def recall_for_charging(self, drone_id):
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            res = self.set_drone_target(drone_id, "__RECALL__", reason="manual_recall")
            log_event(f"{drone_id} recall requested.", drone_id=drone_id, mission_log=self.mission_log)
            return res

    def scan_sector(self, drone_id, sector_id, *, auto: bool = False):
        with self._lock:
            if drone_id not in self.drones:
                return {"error": f"Drone {drone_id} not found"}
            if sector_id not in self.sectors:
                return {"error": f"Sector {sector_id} not found"}

            drone = self.drones[drone_id]
            sector = self.sectors[sector_id]
            cx, cz = sector["center"]
            dist = math.hypot(drone.coordinates[0] - cx, drone.coordinates[2] - cz)
            if not auto and dist > settings.sector_scan_radius:
                return {"error": "too_far", "distance": dist, "required": settings.sector_scan_radius}

            if auto and sector.get("scanned"):
                return {
                    "status": "skipped",
                    "already_scanned": True,
                    "sector": sector_id,
                    "hazard": sector.get("hazard"),
                    "hazard_detected": False,
                    "distance": dist,
                    "auto": True,
                }

            sector["scanned"] = True
            sector["discovered"] = True
            sector["hazard"] = sector.get("true_hazard")
            self.discovered_sector_ids.add(sector_id)
            # Only clear assigned_to if it was NOT already actively assigned to another drone or thermally scanned
            if not sector.get("thermal_scanned") and sector.get("status") != "assigned":
                sector["assigned_to"] = None
            hazard = sector["hazard"]

            log_event(
                f"scan_sector sector={sector_id} hazard={hazard} auto={auto} dist={dist:.2f}",
                drone_id=drone_id,
                mission_log=self.mission_log,
            )
            return {
                "drone": drone_id,
                "sector": sector_id,
                "hazard": hazard,
                "hazard_detected": hazard in ("fire", "smoke"),
                "distance": dist,
                "auto": auto,
            }

    def toggle_pause(self, paused: bool = None):
        with self._lock:
            now = time.time()
            if paused is not None:
                if paused == self.paused:
                    return {"status": "no_change", "paused": self.paused}
                self.paused = bool(paused)
            else:
                self.paused = not self.paused

            if self.paused:
                self.pause_start_time = now
                self.record_timeline("Simulation paused by operator.", category="mission", severity="info")
                log_event("⏸ Simulation Paused", mission_log=self.mission_log)
            else:
                if self.pause_start_time > 0:
                    self.total_paused_duration += now - self.pause_start_time
                self.record_timeline("Simulation resumed.", category="mission", severity="info")
                log_event("▶ Simulation Resumed", mission_log=self.mission_log)

            return {"status": "success", "paused": self.paused}
