"""
Swarm decision helper: given world + drones + plan, return best actions.

Requirements implemented:
1) Accept inputs from orchestrator (world, plan, priorities).
2) Battery-feasible check that accounts for hazard drain and return-to-base.
3) Prevent assigning multiple drones to the same target sector.
4) Hazard-weighted sector scoring (fire > smoke > unknown).
5) Patrol spread when no hazard targets.
6) Immediate scan if currently in a hazard sector.
7) Return per-drone actions (1:1 aligned with drones list) to MCP caller.
"""

from __future__ import annotations
import logging
import math
import random
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from collections import defaultdict

from simulation.config.settings import settings

Action = Dict[str, Any]
Sector = Dict[str, Any]

logger = logging.getLogger(__name__)
if not logger.handlers:
    LOG_PATH = Path(__file__).resolve().parent.parent.parent / "logs" / "swarm_system.log"
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    fh = logging.FileHandler(LOG_PATH, encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    logger.setLevel(logging.DEBUG)
    logger.addHandler(fh)
    logger.propagate = False

_drone_loggers: Dict[str, logging.Logger] = {}


def _drone_logger(drone_id: str) -> logging.Logger:
    """Return a per-drone logger writing to logs/drone_<id>.log."""
    if not drone_id.startswith("drone_"):
        drone_id = f"drone_{drone_id}"
    if drone_id in _drone_loggers:
        return _drone_loggers[drone_id]
    lg = logging.getLogger(f"drone.{drone_id}")
    if not lg.handlers:
        path = Path(__file__).resolve().parent.parent.parent / "logs" / f"drone_{drone_id}.log"
        path.parent.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(path, encoding="utf-8")
        fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        lg.setLevel(logging.INFO)
        lg.addHandler(fh)
        lg.propagate = False
    _drone_loggers[drone_id] = lg
    return lg


FIRE_MULT = 2.0
SMOKE_MULT = getattr(settings, "smoke_multiplier", 1.4)
DEFAULT_MULT = 1.0


def _sector_at(world: Dict[str, Any], x: float, z: float) -> Tuple[Optional[str], Optional[Sector]]:
    """Map world (x,z) to sector id and data."""
    sectors = world.get("sectors", {})
    if not sectors:
        return None, None
    try:
        rows = max(s["row"] for s in sectors.values()) + 1
        cols = max(s["col"] for s in sectors.values()) + 1
        grid_size = int(world.get("grid_size", 200))
        cell_w = grid_size / cols
        cell_h = grid_size / rows
        col = max(0, min(int(x / cell_w), cols - 1))
        row = max(0, min(int(z / cell_h), rows - 1))
        sid = f"S{row}_{col}"
        return sid, sectors.get(sid)
    except Exception:
        sid, data = min(
            sectors.items(),
            key=lambda kv: math.hypot(kv[1]["center"][0] - x, kv[1]["center"][1] - z),
        )
        return sid, data


def _dist2d(a, b):
    return math.hypot(a[0] - b[0], a[2] - b[2])


def _hazard_weight(h: Optional[str]) -> int:
    if h == "fire":
        return 3
    if h == "smoke":
        return 2
    return 1


def _hazard_mult(h: Optional[str]) -> float:
    if h == "fire":
        return FIRE_MULT
    if h == "smoke":
        return SMOKE_MULT
    return DEFAULT_MULT


def _battery_feasible(drone, target: Sector, world: Dict[str, Any], constraints: Dict[str, Any]) -> bool:
    """Check if drone can reach target sector, scan, and return to base with margin."""
    hx, hz = target["center"]
    bx, bz = settings.base_x, settings.base_z
    to_target = _dist2d((hx, 0, hz), drone.coordinates)
    to_base = math.hypot(hx - bx, hz - bz)
    hazard = target.get("hazard")
    if hazard in (None, "unknown") and target.get("discovered"):
        hazard = target.get("true_hazard")
    mult = _hazard_mult(hazard)
    path_mult = 1.15
    move_cost = (to_target + to_base) * settings.drain_per_unit * path_mult
    hazard_extra = 30.0 * settings.drain_per_unit * max(0.0, mult - 1.0)
    scan_cost = settings.scan_cost * mult
    reserve = constraints.get("battery_recall_threshold") or settings.safety_margin
    needed = move_cost + hazard_extra + scan_cost + float(reserve)
    return drone.battery_remaining >= needed


def _patrol_target(
    drone_idx: int,
    total: int,
    world: Dict[str, Any],
    anchor: Optional[Tuple[float, float, float]] = None,
    avoid_sid: Optional[str] = None,
    assigned_ids: Optional[set[str]] = None,
    drone_coords: Optional[Tuple[float, float, float]] = None,
) -> Tuple[float, float, float]:
    """Pick an unscanned, unassigned sector, spreading drones across the map."""
    grid = int(world.get("grid_size", 200))
    sectors = world.get("sectors", {})
    taken = assigned_ids or set()
    attempts = 0
    last = (grid / 2, float(settings.base_y), grid / 2)

    while attempts < 8:
        if anchor:
            ax, _, az = anchor
            jitter = grid * 0.12
            x = max(5, min(grid - 5, ax + random.uniform(-jitter, jitter)))
            z = max(5, min(grid - 5, az + random.uniform(-jitter, jitter)))
        else:
            angle = (2 * math.pi * drone_idx / max(total, 1)) + random.uniform(-0.45, 0.45)
            center_x = grid / 2
            center_z = grid / 2
            radius = grid * (0.25 + 0.22 * random.random())
            x = max(5, min(grid - 5, center_x + radius * math.cos(angle)))
            z = max(5, min(grid - 5, center_z + radius * math.sin(angle)))
        last = (x, float(settings.base_y), z)
        sid, sec = _sector_at(world, x, z)
        if not sid or not sec:
            attempts += 1
            continue
        if avoid_sid and sid == avoid_sid:
            attempts += 1
            continue
        if sec.get("thermal_scanned") or sec.get("assigned_to") or sid in taken:
            attempts += 1
            continue
        cx, cz = sec.get("center", (x, z))
        return (cx, float(settings.base_y), cz)

    unscanned = [
        (sid, s)
        for sid, s in sectors.items()
        if not s.get("thermal_scanned") and not s.get("assigned_to") and sid != avoid_sid and sid not in taken
    ]
    if unscanned:
        if drone_coords:
            unscanned.sort(
                key=lambda kv: math.hypot(kv[1]["center"][0] - drone_coords[0], kv[1]["center"][1] - drone_coords[2])
            )
            pick = unscanned[min(drone_idx % min(3, len(unscanned)), len(unscanned) - 1)]
        else:
            pick = unscanned[drone_idx % len(unscanned)]
        cx, cz = pick[1].get("center", (grid / 2, grid / 2))
        return (cx, float(settings.base_y), cz)
    return last


def _sector_neighbors(world: Dict[str, Any], sid: str, radius: int) -> List[Tuple[str, int]]:
    """Return (sector_id, grid_distance) within radius of sid (inclusive)."""
    sectors = world.get("sectors") or {}
    if sid not in sectors:
        return []
    target = sectors[sid]
    tr, tc = target.get("row"), target.get("col")
    if tr is None or tc is None:
        return []
    res: List[Tuple[str, int]] = []
    for other_id, s in sectors.items():
        r, c = s.get("row"), s.get("col")
        if r is None or c is None:
            continue
        dist = max(abs(r - tr), abs(c - tc))
        if dist <= radius:
            res.append((other_id, dist))
    return res


def parse_priorities(priorities: Optional[List[Any]], world: Dict[str, Any], plan_mode_hint: Optional[str] = None):
    """Translate plan priorities into scoring bonuses and patrol anchors."""
    hazards = defaultdict(float)
    sectors = defaultdict(float)
    patrol_anchor: Optional[Tuple[float, float, float]] = None
    plan_mode: Optional[str] = plan_mode_hint.lower() if isinstance(plan_mode_hint, str) else None

    items = priorities or []
    total = len(items)
    sectors_map = world.get("sectors") or {}
    base_bonus = 6

    def record_anchor(candidate_sid: str, weight: float):
        nonlocal patrol_anchor
        if candidate_sid not in sectors_map:
            return
        current = sectors.get(candidate_sid, 0)
        if (not patrol_anchor) or weight >= current:
            cx, cz = sectors_map[candidate_sid].get("center", (None, None))
            if cx is not None and cz is not None:
                patrol_anchor = (cx, float(settings.base_y), cz)

    for idx, raw in enumerate(items):
        weight = base_bonus + 2 * (total - idx - 1)
        directive = raw.get("directive") if isinstance(raw, dict) else raw
        if not isinstance(directive, str):
            continue
        value = directive.strip()
        lower = value.lower()

        if lower.startswith("hazard:"):
            h = lower.split(":", 1)[1]
            if h in ("fire", "smoke", "unknown"):
                hazards[h] += weight
        elif lower.startswith("sector:"):
            sid = value.split(":", 1)[1].strip()
            if sid in sectors_map:
                sectors[sid] += weight
                record_anchor(sid, weight)
        elif lower.startswith("area:"):
            payload = value.split(":", 1)[1]
            parts = [p.strip() for p in payload.split(",") if p.strip()]
            if not parts:
                continue
            sid = parts[0]
            if sid not in sectors_map:
                continue
            try:
                radius = next((int(p.split("=", 1)[1]) for p in parts[1:] if p.startswith("radius")), 1)
            except Exception:
                radius = 1
            for neighbor_id, dist in _sector_neighbors(world, sid, max(radius, 0)):
                decay = dist + 1
                sectors[neighbor_id] += weight / decay
            record_anchor(sid, weight)
        elif lower.startswith("mode:"):
            mode_val = lower.split(":", 1)[1]
            if mode_val in ("coverage", "rescue"):
                plan_mode = mode_val
        elif lower in ("coverage",):
            plan_mode = "coverage"
        elif lower in ("rescue", "survivor", "survivors"):
            plan_mode = "rescue"
        elif lower in ("hazard", "hazards"):
            for h in ("fire", "smoke", "unknown"):
                hazards[h] += weight
        elif lower in ("fire", "smoke", "unknown"):
            hazards[lower] += weight

    if not patrol_anchor and sectors:
        sid = max(sectors.items(), key=lambda kv: kv[1])[0]
        cx, cz = sectors_map.get(sid, {}).get("center", (None, None))
        if cx is not None and cz is not None:
            patrol_anchor = (cx, float(settings.base_y), cz)

    return {
        "hazard_bonus": dict(hazards),
        "sector_bonus": dict(sectors),
        "patrol_anchor": patrol_anchor,
        "plan_mode": plan_mode,
    }


def _respond_if_on_hazard(drone, world: Dict[str, Any]) -> Optional[Action]:
    """If drone stands in a discovered hazard sector not yet thermally scanned and unassigned, scan immediately."""
    if getattr(drone, "status", None) in ("scanning", "charging", "offline"):
        return None
    if getattr(drone, "scanning_pending", False):
        return None
    if getattr(drone, "target_sector", None) == "__RECALL__":
        return None
    sid, sector = _sector_at(world, drone.coordinates[0], drone.coordinates[2])
    if not sector or sector.get("thermal_scanned"):
        return None
    owner = sector.get("assigned_to")
    if owner and owner != drone.id:
        return None
    haz = sector.get("hazard")
    if haz in ("fire", "smoke") and sector.get("discovered"):
        cx, cz = sector.get("center", (None, None))
        if cx is None or cz is None:
            return None
        return {
            "action": "move",
            "target": (cx, float(settings.base_y), cz),
            "sector": sid,
            "reason": f"On {haz} sector {sid}; scan immediately",
            "force": True,
        }
    return None


def _score_sector(
    drone,
    sector: Sector,
    *,
    hazard_bias: float = 0.0,
    sector_bonus: float = 0.0,
    hazard_bonus: float = 0.0,
) -> float:
    """Higher is better; weight hazard first, then proximity."""
    hazard = sector.get("hazard") or "unknown"
    base = (_hazard_weight(hazard) + hazard_bias) * 10
    dist_penalty = _dist2d((sector["center"][0], 0, sector["center"][1]), drone.coordinates) * 0.1
    scanned_penalty = 50 if sector.get("thermal_scanned") else 0
    return base + hazard_bonus + sector_bonus - dist_penalty - scanned_penalty


def receive_inputs(world: Dict[str, Any], plan: Optional[Dict[str, Any]], priorities: Optional[Dict[str, str]]):
    """Normalize inputs from orchestrator; return known hazards list and constraints."""
    sectors = world.get("sectors") or {}

    def _known_hazard(sector: Sector) -> bool:
        hazard = sector.get("hazard")
        true_hazard = sector.get("true_hazard")
        discovered = sector.get("discovered")
        if hazard == "unknown":
            return False
        if hazard in ("fire", "smoke"):
            return True
        if discovered and true_hazard in ("fire", "smoke"):
            return True
        return False

    hazards = [s for s in sectors.values() if _known_hazard(s)]
    constraints = (plan or {}).get("constraints") or {}
    prios = priorities or {}
    already_assigned = {
        sid
        for sid, s in sectors.items()
        if s.get("assigned_to") and not s.get("thermal_scanned")
    }
    return hazards, constraints, prios, already_assigned


def swarm_step(
    drones: List[Any],
    world: Dict[str, Any],
    plan: Dict[str, Any] | None = None,
    priorities: Dict[str, str] | None = None,
    waiting: Optional[set[str]] = None,
) -> List[Action]:
    """
    Entry point used by MCP assign_targets and engine arrival hooks.
    Always returns exactly one action dict per drone in `drones`.
    """
    hazards, constraints, _prios, already_assigned = receive_inputs(world, plan, priorities)
    directives = parse_priorities((plan or {}).get("priorities"), world, (plan or {}).get("mode"))
    hazard_bonus_map = directives["hazard_bonus"]
    sector_bonus_map = directives["sector_bonus"]
    patrol_anchor = directives["patrol_anchor"]
    plan_mode = directives["plan_mode"]
    hazard_bias = 3 if plan_mode == "rescue" or hazard_bonus_map else 0

    hazard_pool = [
        h for h in hazards
        if not h.get("thermal_scanned") and not h.get("assigned_to")
    ]

    sectors_map = world.get("sectors") or {}
    assigned_ids: set[str] = set()
    actions: List[Action] = []

    for idx, drone in enumerate(drones):
        did_raw = getattr(drone, "id", None)
        did = did_raw if did_raw else f"drone_{idx + 1}"
        status = getattr(drone, "status", "idle")
        current_target = getattr(drone, "target_sector", None)
        allow_assign = (waiting is None) or (did in waiting)

        if status in ("offline", "charging", "scanning") or getattr(drone, "scanning_pending", False):
            actions.append({"action": "noop", "reason": f"drone {status}"})
            continue

        # 2) Battery-feasible check + return
        reserve = float(constraints.get("battery_recall_threshold") or settings.safety_margin)
        if drone.battery_remaining <= reserve:
            if current_target != "__RECALL__" and allow_assign:
                actions.append({
                    "action": "return",
                    "target": (settings.base_x, settings.base_y, settings.base_z),
                    "reason": "Battery reserve reached",
                })
                _drone_logger(did).info("return_to_base battery=%.2f reserve=%.2f", drone.battery_remaining, reserve)
            else:
                actions.append({"action": "noop", "reason": "recall already active"})
            continue

        # 6) Immediate scan if standing on discovered unscanned hazard
        scan_action = _respond_if_on_hazard(drone, world)
        if scan_action and allow_assign:
            target_sid = scan_action.get("sector")
            if current_target == target_sid:
                actions.append({"action": "noop", "reason": "holding hazard scan target"})
            elif target_sid and target_sid not in assigned_ids:
                assigned_ids.add(target_sid)
                actions.append(scan_action)
                _drone_logger(did).info(
                    "hold_scan sector=%s reason=%s",
                    target_sid,
                    scan_action.get("reason"),
                )
            else:
                actions.append({"action": "noop", "reason": "hazard already claimed"})
            continue

        if not allow_assign:
            actions.append({"action": "noop", "reason": "not waiting"})
            continue

        # 4) Hazard scoring and assignment (plan-aware)
        scored_targets = sorted(
            (
                (
                    s,
                    _score_sector(
                        drone,
                        s,
                        hazard_bias=hazard_bias,
                        sector_bonus=sector_bonus_map.get(s["id"], 0),
                        hazard_bonus=hazard_bonus_map.get((s.get("hazard") or "unknown").lower(), 0),
                    ),
                )
                for s in hazard_pool
                if s["id"] not in assigned_ids
                and s["id"] not in already_assigned
                and _battery_feasible(drone, s, world, constraints)
            ),
            key=lambda t: t[1],
            reverse=True,
        )

        if scored_targets:
            best_sector, score = scored_targets[0]
            if current_target == best_sector["id"]:
                actions.append({"action": "noop", "reason": "retaining target"})
                continue
            assigned_ids.add(best_sector["id"])
            cx, cz = best_sector["center"]
            reason = f"Hazard response {best_sector['id']} score={round(score, 2)}"
            actions.append({"action": "move", "target": (cx, settings.base_y, cz), "sector": best_sector["id"], "reason": reason})
            logger.info("assignment move hazard: drone=%s sector=%s score=%.2f", did, best_sector["id"], score)
            _drone_logger(did).info("move hazard sector=%s score=%.2f reason=%s", best_sector["id"], score, reason)
            continue

        # 4b) Plan sector_bonus targets (e.g. AI prioritized sector or area even before hazard discovery)
        prioritized_unscanned = sorted(
            (
                (
                    s,
                    _score_sector(
                        drone,
                        s,
                        hazard_bias=hazard_bias,
                        sector_bonus=sector_bonus_map.get(s["id"], 0),
                        hazard_bonus=0.0,
                    ),
                )
                for sid, s in sectors_map.items()
                if sector_bonus_map.get(sid, 0) > 0
                and not s.get("thermal_scanned")
                and sid not in assigned_ids
                and sid not in already_assigned
                and _battery_feasible(drone, s, world, constraints)
            ),
            key=lambda t: t[1],
            reverse=True,
        )
        if prioritized_unscanned:
            best_sector, score = prioritized_unscanned[0]
            assigned_ids.add(best_sector["id"])
            cx, cz = best_sector["center"]
            reason = f"Priority search {best_sector['id']}"
            actions.append({"action": "move", "target": (cx, settings.base_y, cz), "sector": best_sector["id"], "reason": reason})
            _drone_logger(did).info("move priority sector=%s score=%.2f", best_sector["id"], score)
            continue

        # 5) Patrol/discover spread across unscanned sectors
        anchor = patrol_anchor if (plan_mode == "coverage" and patrol_anchor and not hazards) else None
        target = _patrol_target(
            idx,
            len(drones),
            world,
            anchor=anchor,
            assigned_ids=assigned_ids,
            drone_coords=drone.coordinates,
        )
        sid, sector = _sector_at(world, target[0], target[2])

        # Ensure chosen sector isn't already scanned/assigned/claimed or infeasible
        if (
            not sector
            or sector.get("thermal_scanned")
            or sector.get("assigned_to")
            or sid in assigned_ids
            or not _battery_feasible(drone, sector, world, constraints)
        ):
            unscanned = [
                (usid, s)
                for usid, s in sectors_map.items()
                if not s.get("thermal_scanned")
                and not s.get("assigned_to")
                and usid not in assigned_ids
                and _battery_feasible(drone, s, world, constraints)
            ]
            if unscanned:
                unscanned.sort(key=lambda kv: _dist2d((kv[1]["center"][0], 0, kv[1]["center"][1]), drone.coordinates))
                sid, sector = unscanned[0]
                target = (sector["center"][0], settings.base_y, sector["center"][1])
            else:
                # Check if there are still unscanned sectors that require recharging first
                any_remaining = any(not s.get("thermal_scanned") for s in sectors_map.values())
                bx, _, bz = drone.base_coordinates
                at_base = math.hypot(drone.coordinates[0] - bx, drone.coordinates[2] - bz) < 8.0
                if any_remaining and not at_base:
                    actions.append({
                        "action": "return",
                        "target": (settings.base_x, settings.base_y, settings.base_z),
                        "reason": "Returning to recharge for distant sectors",
                    })
                elif any_remaining and at_base and drone.battery_remaining < 99.0:
                    actions.append({
                        "action": "return",
                        "target": (settings.base_x, settings.base_y, settings.base_z),
                        "reason": "Recharging before distant sectors",
                    })
                else:
                    actions.append({"action": "noop", "reason": "No reachable unscanned sectors"})
                continue

        if sid:
            assigned_ids.add(sid)
        actions.append({"action": "move", "target": target, "sector": sid, "reason": "Sector search sweep"})
        logger.info("assignment move patrol: drone=%s sector=%s target=%s", did, sid, target)
        _drone_logger(did).info("move patrol sector=%s target=%s", sid, target)

    return actions


def fixed_step(
    drones: List[Any],
    world: Dict[str, Any],
    waiting: Optional[set[str]] = None,
) -> List[Action]:
    """
    Strategy A (Baseline Fixed Sector Allocation):
    - Deterministic row-major partition across initial fleet index (no hazard prioritization).
    - No cross-drone task reassignment when another drone fails.
    - Same battery feasibility & RTB reserve constraints as Strategy B.
    """
    sectors_map = world.get("sectors") or {}
    sorted_sids = sorted(
        sectors_map.keys(),
        key=lambda s: (sectors_map[s].get("row", 0), sectors_map[s].get("col", 0)),
    )
    total_drones = max(1, len(drones))
    reserve = float(settings.safety_margin)
    actions: List[Action] = []

    for idx, drone in enumerate(drones):
        did = getattr(drone, "id", f"drone_{idx + 1}")
        status = getattr(drone, "status", "idle")
        current_target = getattr(drone, "target_sector", None)
        allow_assign = (waiting is None) or (did in waiting)

        if status in ("offline", "charging", "scanning") or getattr(drone, "scanning_pending", False):
            actions.append({"action": "noop", "reason": f"drone {status}"})
            continue

        if drone.battery_remaining <= reserve:
            if current_target != "__RECALL__" and allow_assign:
                actions.append({
                    "action": "return",
                    "target": (settings.base_x, settings.base_y, settings.base_z),
                    "reason": "Fixed baseline RTB reserve",
                })
            else:
                actions.append({"action": "noop", "reason": "recall active"})
            continue

        if not allow_assign:
            actions.append({"action": "noop", "reason": "not waiting"})
            continue

        # Static partition: drone idx owns sectors where index % total_drones == idx
        own_unscanned = [
            sectors_map[sid]
            for s_i, sid in enumerate(sorted_sids)
            if (s_i % total_drones) == idx
            and not sectors_map[sid].get("thermal_scanned")
            and not sectors_map[sid].get("assigned_to")
        ]
        if not own_unscanned:
            actions.append({"action": "noop", "reason": "Fixed allocation complete"})
            continue

        next_sec = own_unscanned[0]
        if not _battery_feasible(drone, next_sec, world, {}):
            bx, _, bz = drone.base_coordinates
            at_base = math.hypot(drone.coordinates[0] - bx, drone.coordinates[2] - bz) < 8.0
            if not at_base:
                actions.append({
                    "action": "return",
                    "target": (settings.base_x, settings.base_y, settings.base_z),
                    "reason": "Insufficient battery for next fixed sector",
                })
            else:
                actions.append({"action": "noop", "reason": "Charging for next fixed sector"})
            continue

        cx, cz = next_sec["center"]
        actions.append({
            "action": "move",
            "target": (cx, settings.base_y, cz),
            "sector": next_sec["id"],
            "reason": f"Fixed allocation {next_sec['id']}",
        })

    return actions
