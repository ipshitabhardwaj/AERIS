"""
Controlled Strategy Comparison Runner for AERIS 2.0.
Executes paired headless trials using isolated SimulationEngine instances so Strategy A (Fixed Allocation)
and Strategy B (Adaptive Autonomous Coordination) face identical initial conditions, seeds, and disruptions.
"""

from __future__ import annotations

import datetime
import math
import statistics
import threading
import time
from typing import Any, Dict, List, Optional

from simulation.systems import swarm_system
from simulation.systems.simulation_engine import SimulationEngine

_exp_lock = threading.RLock()
_exp_state: Dict[str, Any] = {
    "running": False,
    "progress": 0,
    "total_runs": 0,
    "error": None,
    "latest_result": None,
}


def _run_single_trial(
    strategy: str,
    *,
    seed: int,
    scenario_id: str,
    active_drones: int,
    survivor_count: int,
    initial_battery: float,
    time_limit_seconds: int,
    hazard_intensity: str,
    failure_at_sec: Optional[int],
    new_fire_at_sec: Optional[int],
) -> Dict[str, Any]:
    eng = SimulationEngine(isolated=True)
    eng.start_mission(
        survivor_count=survivor_count,
        active_drones=active_drones,
        goal="scanAll",
        scenario_id=scenario_id,
        seed=seed,
        initial_battery=initial_battery,
        time_limit_seconds=time_limit_seconds,
        strategy_mode="fixed" if strategy == "fixed" else "adaptive",
        hazard_intensity=hazard_intensity,
        use_scenario_profile=True,
    )

    dt = 0.25
    max_sim_sec = max(60, int(time_limit_seconds or 360))
    failure_done = False
    fire_done = False

    def _dispatch_waiting():
        world = {
            "sectors": eng.sectors,
            "drones": {did: d.to_dict() for did, d in eng.drones.items()},
            "grid_size": eng.grid_size,
        }
        drone_list = list(eng.drones.values())
        waiting = {
            d.id
            for d in drone_list
            if d.status not in ("scanning", "charging", "offline") and not d.target_sector
        }
        if not waiting:
            return
        if strategy == "fixed":
            actions = swarm_system.fixed_step(drone_list, world, waiting=waiting)
        else:
            plan = {"mode": "rescue", "priorities": ["hazard:fire", "hazard:smoke"], "constraints": {}}
            actions = swarm_system.swarm_step(drone_list, world, plan, None, waiting=waiting)

        for idx, d in enumerate(drone_list):
            if d.id not in waiting or idx >= len(actions):
                continue
            act = actions[idx]
            if not act or act.get("action") == "noop":
                continue
            if act.get("action") == "return":
                eng.set_drone_target(d.id, "__RECALL__", act.get("reason", "rtb"))
            elif act.get("action") == "move":
                tx, _, tz = act.get("target", (None, None, None))
                if tx is not None and tz is not None:
                    sid = act.get("sector") or eng._get_sector_at(tx, tz)
                    eng.set_drone_target(d.id, sid, act.get("reason", strategy))

    steps = 0
    while eng.mission_status == "active" and eng.mission_elapsed < max_sim_sec:
        if steps % 2 == 0:
            _dispatch_waiting()
        eng.step(dt)

        if failure_at_sec and not failure_done and eng.mission_elapsed >= failure_at_sec:
            failure_done = True
            eng.simulate_drone_failure("drone_1", reason="scheduled_experiment_failure")

        if new_fire_at_sec and not fire_done and eng.mission_elapsed >= new_fire_at_sec:
            fire_done = True
            # Deterministic sector selection based on seed
            cand = f"S{(seed % 6) + 3}_{((seed * 3) % 6) + 3}"
            eng.introduce_fire(cand)

        steps += 1
        # Safety check: if fixed strategy has all remaining live drones idle with no own sectors left
        if strategy == "fixed" and steps % 12 == 0:
            live = [d for d in eng.drones.values() if d.status != "offline"]
            if live and all(d.status == "idle" and not d.target_sector for d in live):
                # No more assigned sectors reachable/remaining for live drones
                break

    world = eng.get_world_state()
    m = world["metrics"]
    unfinished = sum(1 for s in eng.sectors.values() if not s.get("thermal_scanned"))
    return {
        "strategy": strategy,
        "seed": seed,
        "mission_status": world["mission_status"],
        "completed": world["mission_status"] == "success",
        "elapsed_seconds": world["elapsed_seconds"],
        "survivors_detected": world["found_survivors"],
        "total_survivors": world["total_survivors"],
        "time_to_first_detection": m["time_to_first_survivor"],
        "time_to_final_detection": m["time_to_final_survivor"],
        "coverage_pct": world["coverage_pct"],
        "total_distance_travelled": m["total_distance_travelled"],
        "total_energy_consumed": m["total_energy_consumed"],
        "redundant_scans": m["redundant_search_attempts"],
        "drone_failures": m["drone_failures"],
        "reassigned_tasks": m["reassigned_tasks"],
        "unfinished_sectors": unfinished,
    }


def _aggregate(trials: List[Dict[str, Any]]) -> Dict[str, Any]:
    if not trials:
        return {}

    def _mean(vals):
        clean = [v for v in vals if v is not None]
        return round(statistics.mean(clean), 2) if clean else None

    def _std(vals):
        clean = [v for v in vals if v is not None]
        return round(statistics.stdev(clean), 2) if len(clean) >= 2 else 0.0

    return {
        "trial_count": len(trials),
        "completion_rate_pct": round(100.0 * sum(1 for t in trials if t["completed"]) / len(trials), 1),
        "mean_survivors_detected": _mean([t["survivors_detected"] for t in trials]),
        "mean_coverage_pct": _mean([t["coverage_pct"] for t in trials]),
        "std_coverage_pct": _std([t["coverage_pct"] for t in trials]),
        "mean_time_to_first_detection": _mean([t["time_to_first_detection"] for t in trials]),
        "mean_time_to_final_detection": _mean([t["time_to_final_detection"] for t in trials]),
        "mean_elapsed_seconds": _mean([t["elapsed_seconds"] for t in trials]),
        "mean_distance_travelled": _mean([t["total_distance_travelled"] for t in trials]),
        "mean_energy_consumed": _mean([t["total_energy_consumed"] for t in trials]),
        "mean_redundant_scans": _mean([t["redundant_scans"] for t in trials]),
        "mean_unfinished_sectors": _mean([t["unfinished_sectors"] for t in trials]),
        "mean_reassigned_tasks": _mean([t["reassigned_tasks"] for t in trials]),
    }


def run_paired_experiment_sync(config: Dict[str, Any]) -> Dict[str, Any]:
    num_trials = max(1, min(25, int(config.get("trials", 3))))
    base_seed = int(config.get("base_seed", 2024))
    scenario_id = config.get("scenario_id", "uttarakhand_nainital_2024")
    active_drones = max(2, min(8, int(config.get("active_drones", 5))))
    survivor_count = max(2, min(12, int(config.get("survivor_count", 6))))
    initial_battery = max(40.0, min(100.0, float(config.get("initial_battery", 100.0))))
    time_limit_seconds = max(60, min(600, int(config.get("time_limit_seconds", 240))))
    hazard_intensity = config.get("hazard_intensity", "medium")
    failure_at_sec = config.get("failure_at_sec", 35)
    new_fire_at_sec = config.get("new_fire_at_sec", 55)

    strategies = ["fixed", "adaptive_heuristic"]
    total_runs = num_trials * len(strategies)
    with _exp_lock:
        _exp_state["total_runs"] = total_runs
        _exp_state["progress"] = 0

    all_trials: Dict[str, List[Dict[str, Any]]] = {s: [] for s in strategies}
    t0 = time.monotonic()

    for i in range(num_trials):
        seed = base_seed + i
        for strat in strategies:
            res = _run_single_trial(
                strat,
                seed=seed,
                scenario_id=scenario_id,
                active_drones=active_drones,
                survivor_count=survivor_count,
                initial_battery=initial_battery,
                time_limit_seconds=time_limit_seconds,
                hazard_intensity=hazard_intensity,
                failure_at_sec=failure_at_sec,
                new_fire_at_sec=new_fire_at_sec,
            )
            all_trials[strat].append(res)
            with _exp_lock:
                _exp_state["progress"] += 1

    result = {
        "experiment_id": f"EXP-{datetime.datetime.utcnow().strftime('%Y%m%d-%H%M%S')}",
        "ran_at_iso": datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z",
        "wall_duration_sec": round(time.monotonic() - t0, 2),
        "configuration": {
            "trials": num_trials,
            "base_seed": base_seed,
            "scenario_id": scenario_id,
            "active_drones": active_drones,
            "survivor_count": survivor_count,
            "initial_battery": initial_battery,
            "time_limit_seconds": time_limit_seconds,
            "hazard_intensity": hazard_intensity,
            "scheduled_drone_failure_sec": failure_at_sec,
            "scheduled_new_fire_sec": new_fire_at_sec,
        },
        "strategies": {
            "fixed": {
                "label": "Strategy A — Fixed Sector Allocation",
                "description": "Deterministic static row-major sector partition; no cross-drone task reassignment after failure; identical battery/RTB limits.",
                "aggregate": _aggregate(all_trials["fixed"]),
                "trials": all_trials["fixed"],
            },
            "adaptive_heuristic": {
                "label": "Strategy B — Adaptive Autonomous Coordination",
                "description": "Dynamic hazard-weighted scoring, battery-feasible assignment, duplicate prevention, and failure reassignment.",
                "aggregate": _aggregate(all_trials["adaptive_heuristic"]),
                "trials": all_trials["adaptive_heuristic"],
            },
        },
        "limitations": [
            "Experiments execute on deterministic isolated SimulationEngine instances without external wind turbulence beyond engine jitter.",
            "Results reflect the configured synthetic hazard/survivor model and simplified UAV energy model, not physical field trials.",
            "Strategy B runs deterministic heuristic coordination here so paired seeds remain strictly reproducible offline.",
        ],
    }

    with _exp_lock:
        _exp_state["latest_result"] = result
        _exp_state["running"] = False
    return result


def start_experiment_async(config: Dict[str, Any]) -> Dict[str, Any]:
    with _exp_lock:
        if _exp_state["running"]:
            return {"status": "already_running", "progress": _exp_state["progress"], "total_runs": _exp_state["total_runs"]}
        _exp_state["running"] = True
        _exp_state["error"] = None
        _exp_state["progress"] = 0
        _exp_state["total_runs"] = int(config.get("trials", 3)) * 2

    def _worker():
        try:
            run_paired_experiment_sync(config)
        except Exception as exc:
            with _exp_lock:
                _exp_state["error"] = str(exc)
                _exp_state["running"] = False

    threading.Thread(target=_worker, name="aeris-experiment-runner", daemon=True).start()
    return {"status": "started", "total_runs": _exp_state["total_runs"]}


def get_experiment_status() -> Dict[str, Any]:
    with _exp_lock:
        return {
            "running": _exp_state["running"],
            "progress": _exp_state["progress"],
            "total_runs": _exp_state["total_runs"],
            "error": _exp_state["error"],
            "latest_result": _exp_state["latest_result"],
        }
