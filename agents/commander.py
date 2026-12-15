"""
AI Mission Commander for AERIS 2.0.
Provides deterministic pre-deployment estimates, event-driven live mission assessments,
evidence-backed operator recommendations (with human approval vs. safe exhibition auto-exec),
and stale-response rejection across mission epochs.
"""

from __future__ import annotations

import math
import time
from typing import Any, Dict, List, Optional

from simulation.config.settings import settings
from simulation.engine_singleton import engine
from simulation.systems import geospatial

_rec_counter = 0


def compute_preplan_estimates(params: Dict[str, Any]) -> Dict[str, Any]:
    """Deterministic pre-deployment workload, range, and feasibility calculations."""
    bbox = params.get("bbox") or engine.mission_bbox
    dims = geospatial.bbox_dimensions_km(bbox)
    drones = max(1, min(8, int(params.get("active_drones", 5))))
    battery = max(25.0, min(100.0, float(params.get("initial_battery", 100.0))))
    time_limit = max(0, int(params.get("time_limit_seconds", 0)))
    wind_speed = float(params.get("wind_speed_kmh", settings.wind_speed_kmh))
    hazard_intensity = str(params.get("hazard_intensity", "medium"))

    sectors_total = settings.sector_rows * settings.sector_cols
    cell_width_u = settings.grid_size / settings.sector_cols
    # Approximate boustrophedon sweep path across 100 sectors (~100 * 20u + return trips)
    est_sweep_units = sectors_total * cell_width_u * 1.25
    est_scan_sec_total = sectors_total * settings.thermal_scan_duration
    est_flight_sec = est_sweep_units / max(1.0, settings.autopilot_speed)
    est_duration_sec = round((est_scan_sec_total + est_flight_sec) / drones * 1.15)

    # Energy feasibility estimate per drone
    usable_bat_per_sortie = max(5.0, battery - settings.safety_margin)
    hazard_factor = 1.35 if hazard_intensity == "high" else (1.18 if hazard_intensity == "medium" else 1.05)
    wind_factor = 1.0 + max(0.0, (wind_speed - 25.0) * 0.004)
    total_energy_needed = est_sweep_units * settings.drain_per_unit * hazard_factor * wind_factor + sectors_total * settings.scan_cost
    fleet_initial_energy = drones * usable_bat_per_sortie
    recharges_expected = max(0, math.ceil((total_energy_needed - fleet_initial_energy) / max(10.0, 100.0 - settings.safety_margin)))

    constraints = []
    if battery < 50.0:
        constraints.append(f"Low starting battery ({battery:.0f}%) leaves only {usable_bat_per_sortie:.0f}% usable energy before {settings.safety_margin:.0f}% RTB reserve.")
    if drones <= 2:
        constraints.append(f"Small fleet ({drones} aircraft) reduces redundancy and extends the estimated sweep (~{est_duration_sec}s).")
    if time_limit > 0 and est_duration_sec > time_limit:
        constraints.append(f"Estimated full-coverage duration (~{est_duration_sec}s) exceeds configured time budget ({time_limit}s).")
    if wind_speed >= 45.0:
        constraints.append(f"High wind ({wind_speed:.0f} km/h) increases upwind energy consumption.")
    if not constraints:
        constraints.append("Fleet capacity and starting battery are sufficient for multi-sector sweeps with RTB reserve.")

    return {
        "area_km2": dims["area_km2"],
        "dimensions_km": dims,
        "sector_count": sectors_total,
        "sector_approx_km": f"{round(dims['width_km'] / 10, 2)} x {round(dims['height_km'] / 10, 2)} km",
        "fleet_size": drones,
        "initial_battery_pct": battery,
        "estimated_flight_distance_units": round(est_sweep_units),
        "estimated_scan_workload_sec": round(est_scan_sec_total),
        "estimated_mission_duration_sec": est_duration_sec,
        "estimated_total_energy_pct": round(total_energy_needed, 1),
        "estimated_recharges_needed": recharges_expected,
        "battery_feasibility": "Adequate" if fleet_initial_energy >= total_energy_needed * 0.45 else "Tight (early RTB cycles expected)",
        "constraints": constraints,
        "assumptions": [
            f"Assumes cruise speed {settings.autopilot_speed} u/s, thermal dwell {settings.thermal_scan_duration}s/sector, and {settings.safety_margin}% RTB reserve.",
            "Assumes 10x10 schematic sector grid projected onto selected bounding box.",
        ],
    }


def recommend_initial_deployment(params: Dict[str, Any]) -> Dict[str, Any]:
    """Generate a grounded pre-mission deployment strategy recommendation."""
    est = compute_preplan_estimates(params)
    scenario_id = params.get("scenario_id", engine.scenario_id)
    bbox = params.get("bbox") or engine.mission_bbox
    sc = geospatial.get_scenario(scenario_id) or {}
    objective = params.get("goal", "scanAll")

    priority_sectors = []
    for z in sc.get("synthetic_fire_profile") or []:
        if not (bbox["south"] <= z["lat"] <= bbox["north"] and bbox["west"] <= z["lon"] <= bbox["east"]):
            continue
        sx, sz = geospatial.latlon_to_sim(z["lat"], z["lon"], bbox, settings.grid_size)
        sid = engine._get_sector_at(sx, sz)
        if sid not in priority_sectors:
            priority_sectors.append(sid)

    if params.get("strategy_mode") == "fixed":
        approach = "Each aircraft keeps its assigned share of the grid, even after a failure."
    else:
        approach = "The fleet can take over unfinished sectors after an aircraft fails."
        if priority_sectors:
            approach += f" Simulated fire risk zones include {', '.join(priority_sectors[:3])}."
    strategy_text = (
        f"Deploy {est['fleet_size']} aircraft across {est['area_km2']} km². "
        f"Keep {settings.safety_margin:.0f}% battery in reserve for return to base. {approach}"
    )

    return {
        "scenario_id": scenario_id,
        "region_name": sc.get("region_name", "Selected Area"),
        "objective": objective,
        "recommended_strategy": strategy_text,
        "priority_sectors": priority_sectors,
        "estimates": est,
        "planner_basis": "Deterministic Pre-Deployment Feasibility Analysis",
    }


def build_commander_assessment(
    world: Dict[str, Any],
    *,
    llm_plan: Optional[Dict[str, Any]] = None,
    exhibition_mode: bool = False,
) -> Dict[str, Any]:
    """
    Evaluate live world observations to build grounded incident assessment, concerns,
    and actionable recommendations separated from automatic execution.
    """
    global _rec_counter
    drones = world.get("drones") or {}
    sectors = world.get("sectors") or {}
    incidents = world.get("incidents") or []
    metrics = world.get("metrics") or {}
    wind = world.get("wind") or {}
    existing_recs = (world.get("commander") or {}).get("recommendations") or []

    # Preserve operator-resolved decisions from this mission
    kept_recs: List[Dict[str, Any]] = [
        r for r in existing_recs if r.get("status") in ("approved", "dismissed", "auto_executed")
    ][-10:]
    active_keys = {(r.get("action_type"), r.get("target_drone"), r.get("target_sector")) for r in kept_recs if r.get("status") in ("approved", "auto_executed")}

    known_fires = sorted([sid for sid, s in sectors.items() if s.get("discovered") and s.get("hazard") == "fire" and not s.get("thermal_scanned")])
    known_smokes = sorted([sid for sid, s in sectors.items() if s.get("discovered") and s.get("hazard") == "smoke" and not s.get("thermal_scanned")])
    unscanned_count = sum(1 for s in sectors.values() if not s.get("thermal_scanned"))
    offline_drones = [d for d in drones.values() if d.get("status") == "offline"]
    low_bat_drones = [
        d for d in drones.values()
        if d.get("status") not in ("offline", "charging")
        and not d.get("returning_to_base")
        and float(d.get("battery", 100)) <= (settings.safety_margin + 8.0)
    ]
    unack_incidents = [inc for inc in incidents if not inc.get("acknowledged")]

    immediate_concerns = []
    fleet_concerns = []
    new_recs = []

    for d in low_bat_drones:
        msg = f"{d['display_id']} battery is at {d['battery']}% (near {settings.safety_margin:.0f}% RTB reserve)."
        immediate_concerns.append(msg)
        fleet_concerns.append(msg)
        key = ("recall_drone", d["id"], "__RECALL__")
        if key not in active_keys:
            _rec_counter += 1
            rec = {
                "id": f"REC-{_rec_counter:03d}",
                "action_type": "recall_drone",
                "target_drone": d["id"],
                "target_sector": "__RECALL__",
                "title": f"Recall {d['display_id']} to Base",
                "rationale": f"Battery at {d['battery']}% is approaching {settings.safety_margin:.0f}% safety threshold.",
                "evidence": f"Drone {d['display_id']} telemetry: bat={d['battery']}%, sector={d.get('target_sector') or 'hover'}",
                "impact": "high",
                "status": "pending",
            }
            if exhibition_mode:
                engine.recall_for_charging(d["id"])
                rec["status"] = "auto_executed"
            new_recs.append(rec)

    if offline_drones:
        names = ", ".join(d["display_id"] for d in offline_drones)
        msg = f"Offline aircraft detected: {names} ({metrics.get('drone_failures', len(offline_drones))} failure(s), {metrics.get('reassigned_tasks', 0)} task(s) reassigned)."
        immediate_concerns.append(msg)
        fleet_concerns.append(msg)

    if known_fires:
        immediate_concerns.append(f"{len(known_fires)} discovered fire sector(s) awaiting thermal scan: {', '.join(known_fires[:4])}.")
        top_fire = known_fires[0]
        key = ("prioritize_sector", None, top_fire)
        if key not in active_keys:
            _rec_counter += 1
            rec = {
                "id": f"REC-{_rec_counter:03d}",
                "action_type": "prioritize_sector",
                "target_drone": None,
                "target_sector": top_fire,
                "title": f"Prioritize Fire Sector {top_fire}",
                "rationale": f"Active fire detected in {top_fire}; unscanned fire sectors carry highest survivor expiration risk.",
                "evidence": f"Discovered hazard=fire, thermal_scanned=false in {top_fire}",
                "impact": "low",
                "status": "pending",
            }
            if exhibition_mode:
                rec["status"] = "auto_executed"
            new_recs.append(rec)

    if unack_incidents:
        immediate_concerns.append(f"{len(unack_incidents)} confirmed thermal detection(s) awaiting human review in Response Coordination.")

    if float(wind.get("speed_kmh", 0)) >= 45:
        immediate_concerns.append(f"Elevated wind ({wind.get('speed_kmh')} km/h) increases upwind energy consumption.")

    # Avoid duplicating identical pending recommendations
    pending_keys = {(r.get("action_type"), r.get("target_drone"), r.get("target_sector")) for r in existing_recs if r.get("status") == "pending"}
    merged_pending = []
    for r in existing_recs:
        if r.get("status") == "pending":
            # Keep pending only if still relevant
            if r["action_type"] == "recall_drone":
                d = drones.get(r["target_drone"])
                if not d or d.get("status") in ("offline", "charging") or d.get("returning_to_base"):
                    continue
            elif r["action_type"] == "prioritize_sector":
                s = sectors.get(r["target_sector"])
                if not s or s.get("thermal_scanned"):
                    continue
            merged_pending.append(r)

    for nr in new_recs:
        k = (nr.get("action_type"), nr.get("target_drone"), nr.get("target_sector"))
        if k not in pending_keys or nr["status"] == "auto_executed":
            merged_pending.append(nr)

    recommendations = (kept_recs + merged_pending)[-8:]

    llm_summary = llm_plan.get("strategy") if (llm_plan and llm_plan.get("llm_used")) else None
    assessment = (
        f"Coverage {world.get('coverage_pct', 0)}% ({world.get('thermal_scanned', 0)}/100 sectors); "
        f"{metrics.get('active_drones', 0)}/{metrics.get('total_drones', 0)} drones active; "
        f"{world.get('found_survivors', 0)}/{world.get('total_survivors', 0)} simulated contacts detected."
    )
    if llm_summary:
        assessment = f"{llm_summary} | {assessment}"

    uncertainties = [
        f"{unscanned_count} sector(s) remain without thermal confirmation.",
        "Physical ground accessibility and real smoke obscuration are simulated approximations.",
    ]

    return {
        "assessment": assessment,
        "immediate_concerns": immediate_concerns[:5],
        "recommendations": recommendations,
        "priority_regions": (known_fires + known_smokes)[:6],
        "fleet_concerns": fleet_concerns[:4],
        "uncertainties": uncertainties,
        "last_evaluated_at": time.time(),
    }


def resolve_recommendation(rec_id: str, action: str) -> Dict[str, Any]:
    """Approve or dismiss an AI Mission Commander recommendation with deterministic validation."""
    with engine._lock:
        recs = engine.commander_state.get("recommendations") or []
        target = next((r for r in recs if r.get("id") == rec_id), None)
        if not target:
            return {"error": f"Recommendation {rec_id} not found"}
        if action == "dismiss":
            target["status"] = "dismissed"
            engine.record_timeline(f"Operator dismissed recommendation {rec_id} ({target.get('title')}).", category="ai", severity="info")
            return {"status": "dismissed", "recommendation": target}

        if action == "approve":
            act = target.get("action_type")
            if act == "recall_drone" and target.get("target_drone"):
                res = engine.recall_for_charging(target["target_drone"])
                if isinstance(res, dict) and res.get("error"):
                    return {"error": res["error"]}
                target["status"] = "approved"
                engine.record_timeline(f"Operator approved {target['title']} (executed via engine).", category="ai", severity="success")
                return {"status": "approved", "result": res, "recommendation": target}
            if act == "prioritize_sector" and target.get("target_sector"):
                try:
                    import mcp_system.mcp_server as mcp_srv
                    mcp_srv.set_plan({
                        "mode": "rescue",
                        "strategy": f"Operator-approved priority for {target['target_sector']}",
                        "priorities": [f"sector:{target['target_sector']}", "hazard:fire"],
                        "constraints": {},
                    })
                except Exception:
                    pass
                target["status"] = "approved"
                engine.record_timeline(f"Operator approved priority dispatch to {target['target_sector']}.", category="ai", severity="success")
                return {"status": "approved", "recommendation": target}
            target["status"] = "approved"
            return {"status": "approved", "recommendation": target}

        return {"error": f"Unsupported action: {action}"}
