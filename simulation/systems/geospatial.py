"""
Geospatial context, coordinate projection (Lat/Lon <-> Simulation Grid),
and schematic Dijkstra ground-route calculation for AERIS 2.0.
"""

from __future__ import annotations

import heapq
import json
import math
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_DATA_PATH = Path(__file__).resolve().parent.parent / "data" / "scenarios.json"


def load_scenarios() -> List[Dict[str, Any]]:
    with open(_DATA_PATH, "r", encoding="utf-8") as f:
        return json.load(f).get("scenarios", [])


def get_scenario(scenario_id: str) -> Optional[Dict[str, Any]]:
    for s in load_scenarios():
        if s.get("id") == scenario_id:
            return s
    return None


def bbox_dimensions_km(bbox: Dict[str, float]) -> Dict[str, float]:
    south = float(bbox["south"])
    north = float(bbox["north"])
    west = float(bbox["west"])
    east = float(bbox["east"])
    mid_lat = math.radians((south + north) / 2.0)
    height_km = max(0.01, abs(north - south) * 111.32)
    width_km = max(0.01, abs(east - west) * 111.32 * max(0.1, math.cos(mid_lat)))
    return {
        "width_km": round(width_km, 2),
        "height_km": round(height_km, 2),
        "area_km2": round(width_km * height_km, 2),
    }


def latlon_to_sim(lat: float, lon: float, bbox: Dict[str, float], grid_size: float = 200.0) -> Tuple[float, float]:
    """
    Equirectangular local projection from WGS84 lat/lon into [0, grid_size] x [0, grid_size].
    West -> x=0, East -> x=grid_size; North -> z=0, South -> z=grid_size.
    """
    south = float(bbox["south"])
    north = float(bbox["north"])
    west = float(bbox["west"])
    east = float(bbox["east"])
    dx = max(1e-6, east - west)
    dz = max(1e-6, north - south)
    x = ((float(lon) - west) / dx) * grid_size
    z = ((north - float(lat)) / dz) * grid_size
    x = max(0.0, min(grid_size - 0.01, x))
    z = max(0.0, min(grid_size - 0.01, z))
    return (round(x, 2), round(z, 2))


def sim_to_latlon(x: float, z: float, bbox: Dict[str, float], grid_size: float = 200.0) -> Tuple[float, float]:
    """Inverse local equirectangular projection from simulation (x, z) to WGS84 (lat, lon)."""
    south = float(bbox["south"])
    north = float(bbox["north"])
    west = float(bbox["west"])
    east = float(bbox["east"])
    lon = west + (float(x) / grid_size) * (east - west)
    lat = north - (float(z) / grid_size) * (north - south)
    return (round(lat, 6), round(lon, 6))


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def compute_ground_route(
    scenario_id: str,
    target_lat: float,
    target_lon: float,
    *,
    bbox: Dict[str, float],
    sectors: Dict[str, Any],
    grid_size: float = 200.0,
) -> Dict[str, Any]:
    """
    Compute a schematic Dijkstra route over the scenario's mapped road/trail segments
    from the staging base to the nearest road node to target_lat/target_lon,
    penalizing segments passing through known fire or smoke sectors.
    """
    scenario = get_scenario(scenario_id)
    if not scenario or not scenario.get("roads"):
        return {"available": False, "reason": "No mapped road graph available for scenario."}

    nodes: List[Tuple[float, float]] = []
    node_idx: Dict[Tuple[float, float], int] = {}

    def _get_node(pt: Tuple[float, float]) -> int:
        key = (round(pt[0], 5), round(pt[1], 5))
        if key not in node_idx:
            node_idx[key] = len(nodes)
            nodes.append(key)
        return node_idx[key]

    adj: Dict[int, List[Tuple[int, float, float, str]]] = {}

    def _sector_hazard_at(lat: float, lon: float) -> str:
        sx, sz = latlon_to_sim(lat, lon, bbox, grid_size)
        cols = 10
        rows = 10
        col = max(0, min(cols - 1, int(sx / (grid_size / cols))))
        row = max(0, min(rows - 1, int(sz / (grid_size / rows))))
        sid = f"S{row}_{col}"
        sec = sectors.get(sid, {})
        if sec.get("discovered"):
            return sec.get("hazard") or "clear"
        return "unknown"

    for road in scenario.get("roads", []):
        pts = road.get("points") or []
        kind = road.get("kind", "road")
        for i in range(len(pts) - 1):
            a = _get_node((pts[i][0], pts[i][1]))
            b = _get_node((pts[i + 1][0], pts[i + 1][1]))
            dist_km = haversine_km(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])
            mid_lat = (pts[i][0] + pts[i + 1][0]) / 2.0
            mid_lon = (pts[i][1] + pts[i + 1][1]) / 2.0
            hz = _sector_hazard_at(mid_lat, mid_lon)
            penalty = 1.0
            if hz == "fire":
                penalty = 8.0
            elif hz == "smoke":
                penalty = 2.5
            elif kind == "forest_trail":
                penalty = 1.35
            cost = dist_km * penalty
            adj.setdefault(a, []).append((b, cost, dist_km, hz))
            adj.setdefault(b, []).append((a, cost, dist_km, hz))

    if not nodes:
        return {"available": False, "reason": "Road graph is empty."}

    base_lat, base_lon = scenario.get("base_coordinates", [target_lat, target_lon])
    start_id = min(range(len(nodes)), key=lambda i: haversine_km(base_lat, base_lon, nodes[i][0], nodes[i][1]))
    goal_id = min(range(len(nodes)), key=lambda i: haversine_km(target_lat, target_lon, nodes[i][0], nodes[i][1]))

    pq: List[Tuple[float, int]] = [(0.0, start_id)]
    dist_map = {start_id: 0.0}
    raw_km = {start_id: 0.0}
    prev: Dict[int, Optional[int]] = {start_id: None}
    hazards_crossed: Dict[int, List[str]] = {start_id: []}

    while pq:
        cur_cost, u = heapq.heappop(pq)
        if u == goal_id:
            break
        if cur_cost > dist_map.get(u, float("inf")):
            continue
        for v, w_cost, d_km, hz in adj.get(u, []):
            nc = cur_cost + w_cost
            if nc < dist_map.get(v, float("inf")):
                dist_map[v] = nc
                raw_km[v] = raw_km[u] + d_km
                prev[v] = u
                hazards_crossed[v] = hazards_crossed[u] + ([hz] if hz in ("fire", "smoke") else [])
                heapq.heappush(pq, (nc, v))

    if goal_id not in prev:
        return {"available": False, "reason": "No connected mapped route from staging base to incident."}

    path_ids = []
    cur: Optional[int] = goal_id
    while cur is not None:
        path_ids.append(cur)
        cur = prev[cur]
    path_ids.reverse()

    route_points = [[nodes[i][0], nodes[i][1]] for i in path_ids]
    trailhead_gap_km = haversine_km(nodes[goal_id][0], nodes[goal_id][1], target_lat, target_lon)
    crossed = sorted(set(hazards_crossed.get(goal_id, [])))

    return {
        "available": True,
        "scenario_id": scenario_id,
        "origin_name": scenario.get("base_name", "Staging Base"),
        "route_points": route_points,
        "road_distance_km": round(raw_km[goal_id], 2),
        "off_road_approach_km": round(trailhead_gap_km, 2),
        "known_hazards_on_route": crossed,
        "advisory": (
            f"Caution: route passes near known {', '.join(crossed)} zone(s)."
            if crossed
            else "Mapped corridor clear of currently known hazards (ground conditions not verified)."
        ),
        "limitation": "Schematic Dijkstra route over simplified reference corridors; does not guarantee real-world road passability.",
    }
