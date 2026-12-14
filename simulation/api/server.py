"""FastAPI bridge exposing the AERIS 2.0 simulation engine, geospatial context, incidents, AI commander, experiments, and reports."""

import asyncio
import json
from pathlib import Path
from typing import List

from fastapi import FastAPI, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from simulation.config.settings import settings
from simulation.engine_singleton import engine
from simulation.systems import experiments, geospatial, reporting

app = FastAPI(title="AERIS 2.0 — Disaster Intelligence & Autonomous Response Platform", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

UI_ROOT = Path(__file__).resolve().parent.parent / "ui"
if UI_ROOT.exists():
    app.mount("/ui", StaticFiles(directory=UI_ROOT, html=True), name="ui")


@app.get("/")
def root_redirect():
    return RedirectResponse("/ui/simulation.html")


@app.get("/settings")
def get_settings():
    return settings.__dict__


@app.post("/settings")
def update_settings(payload: dict):
    allowed = {
        "drain_per_unit": (float, 0.01, 1.0),
        "scan_cost": (float, 0.05, 10.0),
        "safety_margin": (float, 2.0, 40.0),
        "wind_speed_kmh": (float, 5.0, 80.0),
        "wind_angle_deg": (float, 0.0, 360.0),
        "autopilot_speed": (float, 4.0, 35.0),
        "speed_multiplier": (float, 0.25, 4.0),
        "thermal_scan_duration": (float, 0.5, 10.0),
    }
    changes = {}
    for key, (caster, lo, hi) in allowed.items():
        if key in payload and payload[key] is not None:
            try:
                val = max(lo, min(hi, caster(payload[key])))
                setattr(settings, key, val)
                changes[key] = val
            except Exception:
                continue

    if "wind_speed_kmh" in changes or "wind_angle_deg" in changes:
        engine.set_wind(
            speed_kmh=changes.get("wind_speed_kmh", settings.wind_speed_kmh),
            angle_deg=changes.get("wind_angle_deg", settings.wind_angle_deg),
        )

    return {"status": "ok", "updated": changes, "settings": settings.__dict__}


@app.get("/state")
def get_state():
    return engine.get_world_state()


@app.get("/drones")
def get_drones():
    return engine.get_fleet_status()


# ─── GEOSPATIAL ENDPOINTS ───
@app.get("/geospatial/scenarios")
def list_scenarios():
    return {"scenarios": geospatial.load_scenarios()}


@app.post("/geospatial/context")
def set_geospatial_context(payload: dict):
    payload = payload or {}
    return engine.set_geospatial_context(payload.get("scenario_id"), payload.get("bbox"))


@app.post("/geospatial/route")
def route_to_incident(payload: dict):
    payload = payload or {}
    if "lat" not in payload or "lon" not in payload:
        return {"error": "lat and lon required"}
    return geospatial.compute_ground_route(
        payload.get("scenario_id") or engine.scenario_id,
        float(payload["lat"]),
        float(payload["lon"]),
        bbox=engine.mission_bbox,
        sectors=engine.sectors,
        grid_size=engine.grid_size,
    )


# ─── MISSION COMMANDS ───
@app.post("/commands/toggle_pause")
def cmd_pause(payload: dict = None):
    paused = None if not payload else payload.get("paused")
    return engine.toggle_pause(paused)


@app.post("/commands/reset")
def cmd_reset():
    return engine.reset_mission()


@app.post("/commands/start")
def cmd_start(payload: dict = None):
    payload = payload or {}
    return engine.start_mission(
        survivor_count=payload.get("survivor_count"),
        active_drones=payload.get("active_drones"),
        goal=payload.get("goal"),
        scenario_id=payload.get("scenario_id"),
        bbox=payload.get("bbox"),
        seed=payload.get("seed"),
        initial_battery=payload.get("initial_battery", 100.0),
        time_limit_seconds=payload.get("time_limit_seconds", 0),
        strategy_mode=payload.get("strategy_mode", "adaptive"),
        hazard_intensity=payload.get("hazard_intensity", "medium"),
        use_scenario_profile=payload.get("use_scenario_profile", True),
        wind_speed_kmh=payload.get("wind_speed_kmh"),
        wind_angle_deg=payload.get("wind_angle_deg"),
    )


@app.post("/commands/thermal_scan")
def cmd_thermal_scan(payload: dict):
    did = payload.get("drone_id")
    sid = payload.get("sector_id")
    return engine.thermal_scan(did, sid)


@app.post("/commands/recall")
def cmd_recall(payload: dict):
    if not payload or not payload.get("drone_id"):
        return {"error": "missing drone_id"}
    return engine.set_drone_target(payload["drone_id"], "__RECALL__", "ui_manual_recall")


@app.post("/commands/introduce_fire")
def cmd_introduce_fire(payload: dict = None):
    payload = payload or {}
    return engine.introduce_fire(payload.get("sector_id"))


@app.post("/commands/simulate_failure")
def cmd_simulate_failure(payload: dict):
    if not payload or not payload.get("drone_id"):
        return {"error": "missing drone_id"}
    return engine.simulate_drone_failure(payload["drone_id"], payload.get("reason", "simulated_failure"))


@app.post("/commands/set_wind")
def cmd_set_wind(payload: dict = None):
    payload = payload or {}
    return engine.set_wind(
        speed_kmh=payload.get("speed_kmh"),
        delta_kmh=payload.get("delta_kmh"),
        angle_deg=payload.get("angle_deg"),
    )


@app.post("/commands/trigger_low_battery")
def cmd_trigger_low_battery(payload: dict):
    if not payload or not payload.get("drone_id"):
        return {"error": "missing drone_id"}
    return engine.trigger_low_battery(payload["drone_id"], payload.get("battery", 14.0))


@app.post("/commands/exhibition")
def cmd_exhibition(payload: dict = None):
    from agents import orchestrator
    enabled = bool((payload or {}).get("enabled", False))
    orchestrator.set_exhibition_mode(enabled)
    return {"status": "ok", "exhibition_mode": enabled}


# ─── AI PROVIDER & COMMANDER ───
@app.get("/ai/status")
def get_ai_status():
    from agents import orchestrator
    return orchestrator.get_provider_capabilities()


@app.post("/commands/ai_provider")
def set_ai_provider(payload: dict):
    from agents import orchestrator
    if not payload or not payload.get("provider"):
        return {"error": "missing provider"}
    try:
        chosen = orchestrator.set_requested_provider(payload["provider"])
        return {"status": "ok", "requested_provider": chosen, **orchestrator.get_provider_capabilities()}
    except ValueError as exc:
        return {"error": str(exc)}


@app.post("/commander/preplan")
def commander_preplan(payload: dict = None):
    from agents import commander
    return commander.recommend_initial_deployment(payload or {})


@app.post("/commander/recommendations/{rec_id}/approve")
def approve_recommendation(rec_id: str):
    from agents import commander
    return commander.resolve_recommendation(rec_id, "approve")


@app.post("/commander/recommendations/{rec_id}/dismiss")
def dismiss_recommendation(rec_id: str):
    from agents import commander
    return commander.resolve_recommendation(rec_id, "dismiss")


# ─── INCIDENTS & RESPONSE COORDINATION ───
@app.get("/incidents")
def list_incidents():
    with engine._lock:
        return {"incidents": list(engine.incidents)}


@app.post("/incidents/{incident_id}/update")
def update_incident(incident_id: str, payload: dict):
    payload = payload or {}
    return engine.update_incident(
        incident_id,
        workflow_status=payload.get("workflow_status"),
        acknowledged=payload.get("acknowledged"),
        operator_note=payload.get("note"),
        operator_name=payload.get("operator", "Operator"),
    )


# ─── STRATEGY COMPARISON EXPERIMENTS ───
@app.post("/experiments/run")
def run_experiment(payload: dict = None):
    return experiments.start_experiment_async(payload or {})


@app.get("/experiments/status")
def experiment_status():
    return experiments.get_experiment_status()


# ─── MISSION REPLAY & REPORTS ───
@app.get("/replay")
def get_replay():
    with engine._lock:
        return {
            "mission_id": engine.mission_id,
            "frames": list(engine.replay_frames),
            "timeline_events": list(engine.timeline_events),
        }


@app.get("/report/json")
def export_report_json():
    payload = reporting.build_report_payload(engine.get_world_state())
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f'attachment; filename="{payload["mission_id"]}_report.json"'},
    )


@app.get("/report/csv")
def export_report_csv():
    world = engine.get_world_state()
    csv_text = reporting.render_report_csv(world)
    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{world["mission_id"]}_incidents.csv"'},
    )


@app.get("/report/html")
def export_report_html():
    world = engine.get_world_state()
    html_text = reporting.render_report_html(world)
    return HTMLResponse(content=html_text)


@app.post("/telemetry")
def report_telemetry(payload: dict):
    if not payload:
        return {"error": "missing payload"}
    return engine.update_drone_telemetry(
        payload.get("drone_id"),
        payload.get("battery"),
        payload.get("x"),
        payload.get("y"),
        payload.get("z"),
        payload.get("status"),
        payload.get("clear_target", False),
    )


class ConnectionManager:
    def __init__(self):
        self.active: List[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active.append(websocket)

    def disconnect(self, websocket: WebSocket):
        if websocket in self.active:
            self.active.remove(websocket)


manager = ConnectionManager()


@app.websocket("/stream")
async def stream_state(ws: WebSocket):
    await manager.connect(ws)
    try:
        while True:
            payload = json.dumps(engine.get_world_state())
            await ws.send_text(payload)
            await asyncio.sleep(0.15)
    except WebSocketDisconnect:
        manager.disconnect(ws)
    except Exception:
        manager.disconnect(ws)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("simulation.api.server:app", host="0.0.0.0", port=8010, reload=False)
