# AERIS 2.0 — Demonstration Guide & Operations Runbook

> [!IMPORTANT]
> **Research & Training Prototype Only:** AERIS 2.0 is a research, planning, and exhibition simulator. It is **not** a certified or validated live emergency response system. Historical wildfire metadata (Uttarakhand / Nainital, April 2024) provides real geographical context; simulated fires, UAV flights, thermal contacts, and battery curves are synthetic training overlays.

---

## 1. Project Purpose

**AERIS (Autonomous Emergency Response Intelligence System)** demonstrates how an autonomous multi-UAV fleet can support post-disaster wildfire reconnaissance by combining:
1. **Real Geographical Context (Offline-First GIS):** NASA SRTM / Mapzen 30 m terrain elevation relief & 50 m / 200 m topographic contours combined with bundled OpenStreetMap vector geometry for Nainital, Uttarakhand.
2. **Deterministic Multi-Drone Coordination:** Hazard-prioritized sector scoring (`fire > smoke > unknown`), battery round-trip reserve enforcement (`RTB`), duplicate assignment locking, and automatic task reassignment when an aircraft goes offline.
3. **Hybrid AI Planning & Supervision:** Local Ollama (`phi4-mini:latest`), optional cloud Gemini, and deterministic heuristic fallback operating non-blockingly over MCP (`FastMCP < 2.0`) tools.
4. **Controlled Scientific Benchmarking:** Paired, seeded simulation experiments comparing **Fixed Sector Allocation (Strategy A)** against **Adaptive Autonomous Coordination (Strategy B)**.

---

## 2. Required Dependencies & Environment

- **OS / Hardware:** Windows 10/11 (tested on Intel integrated graphics, 16 GB RAM).
- **Python Environment:** Local virtual environment `.venv` using [requirements.txt](file:///c:/Users/Ipshita/OneDrive/Desktop/SkyRescueAI/requirements.txt):
  - `fastapi>=0.115.0`, `uvicorn>=0.30.0`, `httpx>=0.27.0`, `anyio>=4.0.0`, `websockets>=12.0`
  - `mcp>=1.20.0,<2.0.0` (must remain `<2.0.0` for `FastMCP` compatibility), `fastmcp>=2.0.0`
  - `anthropic>=0.40.0`
- **Local AI (Optional, Offline-Capable):** Ollama installed locally with `phi4-mini:latest` pulled (`ollama list`).
- **Offline UI Assets:** Zero external CDN requirements for normal operation (local Leaflet, Three.js r170, SVG icons, SRTM relief WebP, contour PNG, and Nainital OSM GeoJSON). External connectivity is only used if the operator switches the map selector to **Street Map** or configures `GEMINI_API_KEY`.

---

## 3. Exact Startup Commands

### Option A — Windows Batch Script (Recommended for Exhibition)
Double-click `start_aeris.bat` in the repository root or run from Command Prompt / PowerShell:
```powershell
.\start_aeris.bat
```

### Option B — Direct PowerShell Command
```powershell
.\.venv\Scripts\python.exe scripts\run_unified.py --api-port 8010 --mcp-port 8002
```

### Offline Startup Instructions (No Internet Required)
1. Ensure Ollama is running locally (`ollama serve` if not already a background service) so `http://localhost:11434` serves `phi4-mini:latest`.
   - If Ollama is not running, AERIS automatically falls back to deterministic heuristic planning with zero errors.
2. Optionally set provider explicitly before launch:
   ```powershell
   $env:AI_PROVIDER = "auto"          # auto | ollama | gemini | heuristic
   $env:OLLAMA_MODEL = "phi4-mini:latest"
   ```
3. Keep the GIS basemap on **Terrain** (default) or **Tactical** — both render 100% offline.

### Demonstration URLs
- **Interactive Operations UI:** `http://localhost:8010/ui/simulation.html`
- **Unattended Exhibition Mode:** `http://localhost:8010/ui/simulation.html?exhibition=1`

---

## 4. Recommended Reproducible Configuration

Use these settings for predictable, repeatable live walkthroughs:
- **Scenario:** `Uttarakhand Wildfire Crisis — Nainital Sector (April 2024)`
- **Mission Box:** Default Nainital bounding box `[29.372, 79.420]` to `[29.416, 79.488]` (`32.34 km²`, `6.6 × 4.9 km`)
- **Fleet Size:** `5` UAVs
- **Simulated Survivors:** `6`
- **Strategy:** `Adaptive Autonomous Swarm`
- **Objective:** `Maximize Search Coverage (100%)`
- **Hazard Intensity:** `Medium`
- **Deterministic Seed:** `2024`
- **Recommended Graphics Quality:** `Balanced` (use `Low GPU` if battery-saving throttles Intel integrated graphics)

---

## 5. Three-Minute Demonstration Walkthrough (HOD Review)

1. **0:00–0:35 — 1. Intelligence Workspace:**
   - Show the **Terrain** basemap (SRTM elevation hillshade + real OpenStreetMap Naini Lake and roads) and switch briefly to **Tactical** (dark contour overlay). Point out the explicit separation in the collapsible **Legend** between **Real Geo (OSM / SRTM)** and **Simulated Ops (Synthetic)**.
   - Drag/inspect the cyan Search Area bounding box, then click **Plan this search →**.
2. **0:35–1:05 — 2. Planning Workspace:**
   - Enter deterministic seed **`2024`**. Point out the deterministic pre-deployment feasibility box (search area, workload, battery feasibility) and AI Mission Commander pre-plan. Click **Launch Mission**.
3. **1:05–2:00 — 3. Live Operations & Failure Recovery:**
   - Click **Split (GIS + 3D)** so the rotating quadcopters, fading flight trails, and 3D scene run side by side.
   - Wait ~10–15 s for coverage to pass ~15% and for **Ollama · phi4-mini:latest** to appear in the top bar and AI Mission Commander card.
   - Trigger disruptions from **Left Dock → Fleet Management / Scenario Injections**:
     1. Click **Sim Fail** on an active moving drone (e.g., `D-04`): watch the drone turn grey/red `Offline`, release its assigned sector, and see another drone dynamically pick up that unfinished sector (**Task reassigned** card in AI Commander + Activity Timeline).
     2. Click **Low Bat** on another drone: watch its amber `RTB` indicator activate as it returns to the `BASE` helipad to recharge.
     3. Click **+ Fire Hazard** to introduce a new simulated fire cell and trigger priority updates.
   - Briefly click a drone card or press `[V]` to show **Thermal IR** (explicitly labeled *Simulated thermal sensor*).
4. **2:00–2:30 — 4. Response Coordination:**
   - Open **4. Coordination** (note the incident badge count). Click `INC-001`, show coordinates + deterministic priority breakdown, click **Acknowledge Detection**, and click **Inspect Ground Route (Dijkstra)** to plot the schematic hazard-aware road corridor on the GIS map. Mention export buttons (**JSON / CSV / Report**).
5. **2:30–3:00 — 5. Analytics & Unattended Exhibition Mode:**
   - Open **5. Analytics** showing Fixed vs. Adaptive benchmark comparisons and recorded Mission Replay slider.
   - Optionally click **Exhibition** in the top bar (or press `[E]`) to show unattended event-driven exhibition mode, then press `[E]` / **Exit [E]** and **Reset Mission** before handing over.

---

## 6. How AI, MCP, and Deterministic Algorithms Work Together

| Layer | Responsibility | Authoritative? |
|---|---|---|
| **Deterministic Engine** (`simulation_engine.py`, `swarm_system.py`) | Kinematics, 10 Hz physics tick, battery drain & recharge, sector scans, thermal survivor detection, duplicate-assignment locks, RTB safety reserve (`safety_margin`), failure release & reassignment. | **Yes (Authoritative)** |
| **MCP Bridge** (`mcp_server.py`, port `8002`) | Exposes world snapshots (`get_world_state`), strategy storage (`set_plan`), dispatch (`assign_targets`), and recall (`recall_drone`) to the orchestrator over `FastMCP < 2.0`. | Tool transport |
| **Local AI Planner** (`orchestrator.py` + Ollama `phi4-mini:latest`) | Event-driven (~15 s cooldown) high-level priority guidance (`mode`, hazard/sector priority tokens, recalled threshold within bounds). Runs asynchronously in a background daemon thread with `22 s` timeout and mission-epoch validation so stale responses are rejected and UI/simulation never freezes. | **Advisory / Priority Influence Only** (engine validates every sector ID and enforces safety) |
| **Rule-Based Fallback & Commander** (`commander.py`) | Generates immediate deterministic recommendations when Ollama/Gemini is disabled, timed out, or offline, and triggers high-impact recall proposals requiring operator approval (unless safe auto-execution in Exhibition Mode). Never labeled as LLM output. | Deterministic rules |

---

## 7. Verified Paired Experimental Results (20 Trials)

Executed on isolated `SimulationEngine` instances (`trials = 20`, `base_seed = 2024`..`2043`, `5 UAVs`, `6 survivors`, `100%` starting battery, `220s` sim time limit, scheduled `drone_1` failure @ `35s`, scheduled new fire @ `55s`, `uttarakhand_nainital_2024`, wall runtime `13.8s`):

| Metric | Strategy A — Fixed Sector Allocation | Strategy B — Adaptive Autonomous Coordination |
|---|---:|---:|
| **Mission Completion Rate** | `0.0%` | `95.0%` |
| **Mean Search Coverage** | `71.4% (±0.50)` | `99.95% (±0.22)` |
| **Mean Survivors Detected** | `3.5 / 6` | `6.0 / 6` |
| **Mean Time to 1st Detection** | `40.35 s` | `26.48 s` |
| **Mean Time to Final Detection** | `—` *(never reached 6/6)* | `164.45 s` |
| **Mean Distance Travelled** | `8024.28 u` | `6386.86 u` |
| **Mean Fleet Energy Consumed** | `616.42 pp` | `505.36 pp` |
| **Mean Unfinished Sectors** | `28.6` | `0.05` |
| **Mean Reassigned Tasks** | `0.0` | `1.0` |

> **Important Unit & Energy Notes:**
> - **Energy (`pp`):** Cumulative battery **percentage points** summed across all 5 aircraft over the trial, including mid-mission RTB recharge cycles — therefore values above `100 pp` are expected.
> - **Distance (`u`) & Duration (`s`):** Measured on the abstract `200 × 200` simulation coordinate grid under accelerated kinematic speeds (`12 u/s`), **not** physical multi-kilometer UAV flight range or real-world endurance over steep Himalayan terrain.

---

## 8. Known Limitations

1. **Simulated Kinematics & Endurance:** Drone speed (`12 u/s`), 10×10 grid sweeps, and battery consumption are simplified research approximations; a 5-UAV fleet cannot physically sweep `32.34 km²` of mountain terrain in ~3 minutes.
2. **Schematic 3D & Ground Routing:** The 3D Digital Twin renders procedural terrain/forest approximations, and Dijkstra ground routing uses simplified reference road corridors (passability and real slope/traffic closures are not modelled).
3. **Detection Only (No Evacuation):** Incident records track thermal detection and operator acknowledgement workflows; physical casualty extraction is not simulated.
4. **Cold-Start Ollama Latency:** The first `phi4-mini:latest` query on CPU/integrated-GPU laptops takes ~9–15 seconds while loading into RAM (`keep_alive: 15m` keeps subsequent queries warm). If a response exceeds 22 seconds or Ollama is stopped, the system falls back automatically to deterministic heuristics.
5. **Upstream Licensing:** Derived from `coderJT/SkyRescueAI`, which has no explicit license file; keep local for academic exhibition/demonstration and do not redistribute publicly.

---

## 9. Troubleshooting

- **Port `8010` already in use:** Run `netstat -ano | findstr :8010` to check if an earlier AERIS instance is already running, or open `http://localhost:8010/ui/simulation.html` directly.
- **AI Badge shows `Heuristic Fallback` or `Heuristic (Deterministic)`:** Check that Ollama is running (`ollama list` should include `phi4-mini:latest`), and verify `AI Provider` in **Settings** or **2. Planning** is `Auto` or `Ollama`.
- **Map stays on Street Map error when offline:** Click **Terrain** or **Tactical** in the map's top-right basemap bar.
- **Sluggish 3D FPS on battery power:** Switch quality dropdown in **3. Live Ops** toolbar from `Balanced` to `Low GPU` or use **GIS Map** view mode.
