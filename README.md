# AERIS 2.0 — Autonomous Emergency Response Intelligence System

AERIS is a research and training simulator for multi-drone wildfire reconnaissance. It is designed for classroom demonstrations and controlled experiments. **Do not use it to dispatch aircraft, locate real casualties or direct ground crews.**

A fixed search plan is easy to explain until an aircraft goes offline. Who covers its unfinished sectors? How much time and battery does that cost? AERIS lets an operator interrupt a simulated search, follow individual assignments and compare the outcome against a fixed allocation under matched conditions.

![AERIS Live Operations showing the Nainital search grid, aircraft tracks and simulated thermal contacts](docs/screenshots/aeris-operations.png)

## Run on Windows

From the project directory in PowerShell, use Python 3.10 and a WebGL-capable browser. For a fresh environment, run these commands once with internet access.

```powershell
py -3.10 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

Start the API, browser client, planner and MCP server together.

```powershell
.\.venv\Scripts\python.exe scripts\run_unified.py --api-port 8010 --mcp-port 8002
```

[`start_aeris.bat`](start_aeris.bat) runs the same launcher using the project environment. Open [AERIS](http://localhost:8010/ui/simulation.html) in Chrome or Edge. The MCP endpoint is [http://localhost:8002/mcp](http://localhost:8002/mcp). Use Ctrl+C in the launcher terminal to stop the process.

Both services bind to all interfaces. Use a trusted, isolated network and keep the ports private. Browser tabs share one live mission. Use a single operator tab during a presentation.

## Follow a search

| Workspace | Operator workflow |
| --- | --- |
| Disaster Intelligence | Select the Nainital case or synthetic drill. Drag the centre pin to move the search boundary. Check the legend and data sources before planning. |
| Mission Planning | Choose aircraft, starting battery, weather, objective, allocation and optional seed. Review the rule-based workload estimate and select **Deploy fleet**. |
| Live Operations | Follow the map, select an aircraft or open Split, 3D or thermal view. Fail an aircraft with an assigned sector and follow the release and reassignment events. |
| Response Coordination | Select a simulated contact, review its priority factors, acknowledge it and inspect a schematic ground route. Export the mission JSON, incident CSV or printable report. |
| Mission Analytics | Inspect recorded frames or run paired trials. The comparison belongs to the experiment. The report buttons export the live mission. |

### Exhibition mode

Start from standby with [Exhibition Mode](http://localhost:8010/ui/simulation.html?exhibition=1) or press **E**. Keep the tab open and in the foreground. The presentation introduces the scenario and objective, deploys five aircraft, follows the search, injects a failure after 20% coverage when an assigned aircraft is available, checks recovery, reviews contacts and displays the comparison. It resets the mission and starts another cycle. Press **E** again to return to manual control.

The automatic comparison normally uses two pairs. For the benchmark below, run the separate 20-pair protocol. On a laptop, use GIS Map or select **Low GPU** to disable 3D shadows.

## Geography and simulation

The April 2024 Uttarakhand wildfires provide the historical context. The Nainital map combines locally stored SRTM relief and contours with a later OpenStreetMap extract. These layers do not reconstruct road conditions or the fire perimeter in April 2024.

- **Terrain** uses local hillshade. **Tactical** uses local contour imagery and a grid. Both work offline with the bundled Nainital vectors. **Street Map** requests online tiles.
- The default search box spans 29.372–29.416° N and 79.420–79.488° E. A 10 × 10 sector grid maps the 200 × 200 simulation units into that box. Moving outside the bundled extent reduces map detail.
- Fires, smoke, aircraft, battery use, thermal detections and response records are simulated. The 3D terrain is procedural. Ground routing uses Dijkstra’s algorithm on a schematic corridor graph, without verified access or passability. The staging marker is the ground route origin. Aircraft recharge at the simulated fleet base.

## How the system fits together

```mermaid
flowchart LR
    UI["Browser · Leaflet and Three.js"] -->|REST commands| API["FastAPI"]
    API -->|WebSocket /stream| UI
    API <-->|state and controls| Engine["Shared SimulationEngine"]
    API -->|paired trials| Tests["Isolated simulation engines"]
    Planner["Python orchestrator"] <-->|in-process tool calls| MCP["FastMCP tools"]
    MCP <-->|world, plan and assignments| Engine
    Planner <-->|optional inference| Model["Ollama / Gemini / Anthropic"]
    MCP --> Rules["Deterministic swarm rules"]
    Rules -->|targets| Engine
    Tests -->|fixed or adaptive| Rules
```

The engine advances aircraft, battery, hazards and scans about ten times per second. FastAPI serves the client and streams snapshots. The orchestrator calls the same MCP tools exposed by the streamable HTTP server. It reads the world, stores a plan and dispatches waiting aircraft. The live engine and API share [one engine instance](simulation/engine_singleton.py).

**Planning and assignment have different jobs.** A model can propose a mode, priorities and a bounded battery threshold. The planner checks sector references and rejects stale replies. A deterministic plan covers unavailable models and failed requests. The commander also generates rule-based recommendations for operator review. Look for the time-stamped model proposal to confirm a model response.

The adaptive coordinator scores unfinished sectors using hazard information and battery feasibility, avoids duplicate claims and releases unfinished work from offline aircraft. A released sector can be claimed by another aircraft. Fixed allocation retains the original partition. The engine records the resulting events and creates incidents from simulated thermal contacts.

### Optional planners

Set environment variables in the same PowerShell session before starting the launcher. For local inference, install Ollama, start its service and download the model once.

```powershell
ollama pull phi4-mini:latest
$env:OLLAMA_HOST = "http://localhost:11434"
$env:OLLAMA_MODEL = "phi4-mini:latest"
$env:AI_PROVIDER = "ollama"
```

- `heuristic` runs without a model service. `ollama` uses the local model. The default Ollama request timeout is 22 seconds, configurable with `AI_TIMEOUT_SEC`.
- `gemini` uses a privately configured `GEMINI_API_KEY` and optional `GEMINI_MODEL`. Cloud inference requires network access.
- `auto` checks configured Gemini, available Ollama, configured Anthropic and finally deterministic rules. For an offline presentation, explicitly select Ollama or deterministic rules. Keep credentials out of source files and screenshots.

## Controlled comparison

The [recorded benchmark](DEMO_GUIDE.md) comprises **20 matched seed pairs, 40 simulated runs**. It measures deterministic coordination under disruption. No LLM is called in the trials, and no physical aircraft were flown.

| Metric | Fixed allocation | Adaptive coordination |
| --- | ---: | ---: |
| Mission completion | 0% | 95% |
| Average search coverage | 71.4% | 99.95% |
| Average survivors detected | 3.5/6 | 6/6 |
| Mean first detection time | 40.35 s | 26.48 s |
| Distance travelled | 8024.28 u | 6386.86 u |
| Cumulative battery consumption | 616.42 pp | 505.36 pp |

To reproduce the protocol, start with default simulation settings at **1×** and the Nainital scenario. In Analytics, enter **20** trials, base seed **2024**, **5** aircraft and failure at **35 s**. Each strategy receives seeds 2024–2043, six survivors, full batteries, medium hazard intensity, the same scheduled D-01 failure and a new fire at 55 s. The scan-all objective has a 220 s limit. Run separately from a live search. The live speed multiplier and simulation settings are shared with the trial engines.

Completion requires scanning every sector. Finding all six contacts can therefore coincide with an incomplete search. First-detection means exclude runs without a detection. Distance is summed across the fleet in grid units (`u`). Battery use sums percentage points drained across all aircraft, including flights after recharging, so the total can exceed 100 pp. Durations are simulation seconds.

![AERIS Analytics showing an interactive paired comparison with separate scales and per-trial results](docs/screenshots/aeris-analytics.png)

## Code and data

| Path | Contents |
| --- | --- |
| [scripts/run_unified.py](scripts/run_unified.py) | Python entry point, Uvicorn servers and orchestrator thread |
| [agents/](agents/) | Provider selection, HTTP model clients, plan validation, workload estimates and recommendations |
| [mcp_system/](mcp_system/) | FastMCP tool definitions and dispatch |
| [simulation/api/](simulation/api/) | FastAPI commands, WebSocket stream and report endpoints |
| [simulation/systems/](simulation/systems/) | Engine, swarm rules, sensors, hazards, geospatial projection, routing, reporting and experiments |
| [simulation/data/](simulation/data/) | Scenario definitions, historical context and limitations |
| [simulation/ui/](simulation/ui/) | HTML, CSS, JavaScript modules, Leaflet, Three.js, local map assets and SVG symbols |

## Limits and next steps

The flight and battery models simplify elevation, wind and endurance. Thermal contacts come from simulated sensor rules. The workflow ends at detection and operator review. Useful next steps include calibrating the energy model against measured flights, validating terrain-aware routes against independent access data and testing more disruption schedules.

## Origins and attribution

AERIS extends [coderJT/SkyRescueAI](https://github.com/coderJT/SkyRescueAI), the original multi-drone search-and-rescue simulator. Its Python simulation, FastAPI/MCP integration and Three.js client form the foundation. AERIS adds the five-workspace workflow, Nainital GIS context, hybrid planning and commander explanations, incident review, replay, paired experiments and exhibition sequence.

The upstream repository has no explicit license. Keep this modified build local. Do not publish or redistribute it without permission from the upstream authors.

- [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) © OpenStreetMap contributors, ODbL 1.0. The [local extract](simulation/ui/assets/geo/nainital-osm.geojson) records its source and retrieval date.
- Elevation relief and contours derive from NASA SRTM via [Mapzen Terrarium](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).
- Local browser libraries retain their own notices for [Leaflet](simulation/ui/vendor/leaflet/LICENSE) and [Three.js](simulation/ui/vendor/three/LICENSE).
