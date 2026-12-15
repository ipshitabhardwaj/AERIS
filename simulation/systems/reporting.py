"""
Structured Operational Mission Report Generator (JSON, CSV, Printable HTML) for AERIS 2.0.
Uses strictly recorded mission state and explicitly states research/simulation limitations.
"""

from __future__ import annotations

import csv
import datetime
import html
import io
from typing import Any, Dict

from simulation.systems import geospatial

DISCLAIMER = "Research and training simulation. Not a validated live emergency response system. Physical rescue/evacuation is not modelled."


def build_report_payload(world: Dict[str, Any]) -> Dict[str, Any]:
    geo = world.get("geospatial") or {}
    scenario = geospatial.get_scenario(geo.get("scenario_id", "")) or {}
    sectors = world.get("sectors") or {}
    unsearched = sorted([sid for sid, s in sectors.items() if not s.get("thermal_scanned")])
    incidents = world.get("incidents") or []
    commander = world.get("commander") or {}
    m = world.get("metrics") or {}
    ai = world.get("ai_status") or {}

    return {
        "report_generated_at": datetime.datetime.utcnow().isoformat(timespec="seconds") + "Z",
        "disclaimer": DISCLAIMER,
        "mission_id": world.get("mission_id"),
        "mission_status": world.get("mission_status"),
        "mission_objective": world.get("mission_goal"),
        "deployment_strategy": world.get("strategy_mode", "adaptive"),
        "scenario": {
            "id": geo.get("scenario_id"),
            "region_name": geo.get("region_name"),
            "designation": geo.get("designation"),
            "bbox": geo.get("bbox"),
            "dimensions_km": geo.get("dimensions"),
            "sources": scenario.get("sources", []),
            "retrieval_date": scenario.get("retrieval_date"),
        },
        "configuration": {
            "total_drones": m.get("total_drones", 0),
            "active_drones": m.get("active_drones", 0),
            "total_scannable_sectors": world.get("total_scannable_sectors", 100),
            "time_limit_seconds": world.get("time_limit_seconds", 0),
            "wind": world.get("wind"),
            "ai_provider": ai.get("provider"),
            "ai_model": ai.get("model"),
        },
        "results": {
            "elapsed_seconds": world.get("elapsed_seconds", 0),
            "coverage_pct": world.get("coverage_pct", 0),
            "discovery_pct": world.get("discovery_pct", 0),
            "thermal_scanned": world.get("thermal_scanned", 0),
            "potential_survivors_detected": world.get("found_survivors", 0),
            "simulated_total_survivors": world.get("total_survivors", 0),
            "unsearched_sector_count": len(unsearched),
            "unsearched_sectors": unsearched,
            "drone_failures": m.get("drone_failures", 0),
            "reassigned_tasks": m.get("reassigned_tasks", 0),
            "total_distance_travelled": m.get("total_distance_travelled", 0),
            "total_energy_consumed": m.get("total_energy_consumed", 0),
            "fleet_avg_battery": m.get("fleet_avg_battery", 0),
            "time_to_first_survivor": m.get("time_to_first_survivor"),
        },
        "fleet_summary": list((world.get("drones") or {}).values()),
        "incidents": incidents,
        "timeline_events": world.get("timeline_events") or [],
        "ai_commander": {
            "assessment": commander.get("assessment"),
            "immediate_concerns": commander.get("immediate_concerns", []),
            "recommendations": commander.get("recommendations", []),
            "uncertainties": commander.get("uncertainties", []),
        },
        "assumptions": [
            "Simplified 2D/constant-altitude kinematic motion and linear distance+hazard battery drain.",
            "Thermal detection occurs only within simulated sector thermal scan radius during scan completion.",
            "3D terrain relief and access trails are schematic representations.",
        ],
        "known_limitations": scenario.get("limitations", []) + [
            "Physical casualty extraction, medical triage, and real-world radio interference are outside simulation scope."
        ],
    }


def render_report_csv(world: Dict[str, Any]) -> str:
    payload = build_report_payload(world)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["AERIS Operational Mission Report", payload["disclaimer"]])
    writer.writerow(["Mission ID", payload["mission_id"], "Region", payload["scenario"]["region_name"]])
    writer.writerow(["Status", payload["mission_status"], "Objective", payload["mission_objective"]])
    writer.writerow(["Coverage %", payload["results"]["coverage_pct"], "Potential Survivors Detected", payload["results"]["potential_survivors_detected"]])
    writer.writerow(["Fleet battery used (pp)", payload["results"]["total_energy_consumed"]])
    writer.writerow(["Elapsed (s)", payload["results"]["elapsed_seconds"], "Distance (u)", payload["results"]["total_distance_travelled"]])
    writer.writerow([])
    writer.writerow([
        "Incident ID",
        "Detecting Drone",
        "Elapsed (s)",
        "Sector",
        "Sim X",
        "Sim Z",
        "Lat",
        "Lon",
        "Priority",
        "Workflow Status",
        "Acknowledged",
        "Sensor Confidence (Sim Model)",
        "Notes",
    ])
    for inc in payload["incidents"]:
        sim_c = inc.get("sim_coordinates") or [0, 0, 0]
        geo_c = inc.get("geo_coordinates") or {}
        notes_txt = " | ".join(n.get("text", "") for n in (inc.get("notes") or []))
        writer.writerow([
            inc.get("incident_id"),
            inc.get("detecting_drone_label"),
            inc.get("detected_at_elapsed"),
            inc.get("sector_id"),
            sim_c[0],
            sim_c[2],
            geo_c.get("lat"),
            geo_c.get("lon"),
            inc.get("priority"),
            inc.get("workflow_status"),
            inc.get("acknowledged"),
            inc.get("sensor_confidence"),
            notes_txt,
        ])
    return buf.getvalue()


def render_report_html(world: Dict[str, Any]) -> str:
    p = build_report_payload(world)
    esc = html.escape
    res = p["results"]
    sc = p["scenario"]
    inc_rows = "".join(
        f"<tr><td>{esc(str(i['incident_id']))}</td><td>{esc(str(i['detecting_drone_label']))}</td>"
        f"<td>{esc(str(i['sector_id']))}</td><td>{esc(str(i['geo_coordinates']['lat']))}, {esc(str(i['geo_coordinates']['lon']))}</td>"
        f"<td>{esc(str(i['priority']))}</td><td>{esc(str(i['workflow_status']))}</td>"
        f"<td>{esc('Yes' if i['acknowledged'] else 'No')}</td></tr>"
        for i in p["incidents"]
    ) or "<tr><td colspan='7'>No simulated thermal survivor contacts recorded.</td></tr>"

    fleet_rows = "".join(
        f"<tr><td>{esc(str(d.get('display_id')))}</td><td>{esc(str(d.get('operational_status')))}</td>"
        f"<td>{esc(str(d.get('battery')))}%</td><td>{esc(str(d.get('completed_scans', 0)))}</td>"
        f"<td>{esc(str(d.get('distance_travelled', 0)))} u</td><td>{esc(str(d.get('survivors_located', 0)))}</td></tr>"
        for d in p["fleet_summary"]
    )

    tl_rows = "".join(
        f"<li><strong>T+{int(e.get('mission_time', 0))}s</strong> [{esc(str(e.get('category', '')).upper())}] {esc(str(e.get('message', '')))}</li>"
        for e in p["timeline_events"][-25:]
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<link rel="icon" href="/ui/assets/icons/quadcopter.svg">
<title>AERIS Mission Report — {esc(str(p['mission_id']))}</title>
<style>
  body {{ font-family: 'Segoe UI', system-ui, sans-serif; color: #0f172a; margin: 32px; line-height: 1.45; }}
  .banner {{ background: #fef3c7; border: 1px solid #d97706; padding: 10px 14px; font-weight: 600; margin-bottom: 20px; }}
  h1 {{ margin: 0 0 4px 0; font-size: 22px; }}
  .sub {{ color: #475569; font-size: 13px; margin-bottom: 18px; }}
  .grid {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }}
  .box {{ border: 1px solid #cbd5e1; padding: 10px; border-radius: 4px; }}
  .box span {{ display: block; font-size: 11px; color: #64748b; text-transform: uppercase; }}
  .box b {{ font-size: 16px; }}
  table {{ width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 12px; }}
  th, td {{ border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }}
  th {{ background: #f1f5f9; }}
  h2 {{ font-size: 15px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; margin-top: 20px; }}
  ul {{ font-size: 12px; padding-left: 18px; }}
  @media print {{ .no-print {{ display: none; }} }}
</style>
</head>
<body>
  <div class="banner">{esc(p['disclaimer'])}</div>
  <button class="no-print" onclick="window.print()" style="float:right;padding:6px 12px;cursor:pointer;">Print / Save PDF</button>
  <h1>AERIS Operational Mission Report</h1>
  <div class="sub">Mission ID: <b>{esc(str(p['mission_id']))}</b> | Region: <b>{esc(str(sc['region_name']))}</b> | Designation: {esc(str(sc['designation']))}</div>

  <div class="grid">
    <div class="box"><span>Status</span><b>{esc(str(p['mission_status']).upper())}</b></div>
    <div class="box"><span>Thermal Coverage</span><b>{res['coverage_pct']}% ({res['thermal_scanned']}/100)</b></div>
    <div class="box"><span>Potential Survivors Detected</span><b>{res['potential_survivors_detected']}/{res['simulated_total_survivors']}</b></div>
    <div class="box"><span>Elapsed Time</span><b>{res['elapsed_seconds']}s</b></div>
  </div>

  <h2>Incident Records (Simulated Thermal Detections)</h2>
  <table>
    <thead><tr><th>ID</th><th>Drone</th><th>Sector</th><th>Geo (Lat, Lon)</th><th>Priority</th><th>Workflow</th><th>Acknowledged</th></tr></thead>
    <tbody>{inc_rows}</tbody>
  </table>

  <h2>Fleet Telemetry Summary</h2>
  <table>
    <thead><tr><th>Aircraft</th><th>Final Status</th><th>Battery</th><th>Completed Scans</th><th>Distance</th><th>Detections</th></tr></thead>
    <tbody>{fleet_rows}</tbody>
  </table>

  <h2>AI Mission Commander Assessment</h2>
  <p style="font-size:13px;">{esc(str(p['ai_commander'].get('assessment') or 'N/A'))}</p>
  <ul>{"".join(f"<li>{esc(str(u))}</li>" for u in p['ai_commander'].get('uncertainties', []))}</ul>

  <h2>Key Mission Timeline Events</h2>
  <ul>{tl_rows}</ul>

  <h2>Sources, Assumptions &amp; Limitations</h2>
  <ul>{"".join(f"<li>{esc(str(s))}</li>" for s in sc.get('sources', []) + p['assumptions'] + p['known_limitations'])}</ul>
</body>
</html>"""
