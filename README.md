# AERIS — Autonomous Emergency Response Intelligence System

Built on top of the [SkyRescueAI](https://github.com/coderJT/SkyRescueAI) multi-drone search-and-rescue simulator (FastAPI, FastMCP, Python simulation core, and Three.js 3D operations client).

> [!WARNING]
> **Upstream License Notice:** The upstream `coderJT/SkyRescueAI` repository does not include a `LICENSE` file. Modification and redistribution permissions are therefore absent by default. Keep this modified build local for exhibition/demonstration use only and do not publish or redistribute it without permission from the upstream authors.

---

## Windows Quick Start (Exhibition Setup)

Activate or invoke the project virtual environment directly:

```powershell
# Start unified API + UI (port 8010) + MCP server (port 8002) + Orchestrator
.\.venv\Scripts\python.exe scripts\run_unified.py --api-port 8010 --mcp-port 8002
```

Open in Chrome / Edge:
- **Standard Operations UI:** `http://localhost:8010/ui/simulation.html`
- **Auto-start Exhibition Mode:** `http://localhost:8010/ui/simulation.html?exhibition=1`

*(Note: Legacy README references to `./scripts/run_unified.sh` and port `8000`/`8001` are obsolete; `scripts/run_unified.py` is the unified Python entry point.)*

---

## AI Provider Configuration

Set environment variables before launching `run_unified.py` (never commit API keys):

```powershell
# Optional: Gemini cloud planning
$env:GEMINI_API_KEY = "your-gemini-key"
$env:GEMINI_MODEL = "gemini-2.5-flash"

# Optional: Local Ollama inference (offline-capable)
$env:OLLAMA_HOST = "http://localhost:11434"
$env:OLLAMA_MODEL = "phi4-mini:latest"

# Provider selection: auto | ollama | gemini | anthropic | heuristic
$env:AI_PROVIDER = "auto"
```

- **Auto mode** checks `GEMINI_API_KEY` -> running local **Ollama** (`phi4-mini:latest`) -> `ANTHROPIC_API_KEY` -> **Deterministic Heuristic**.
- All AI inference runs asynchronously with strict timeouts and world-state validation; the deterministic Python `SimulationEngine` remains authoritative for kinematics, battery consumption, sensor scans, and mission state.

---

## System Architecture

- **Simulation Engine** (`simulation/systems/simulation_engine.py`): Authoritative thread-safe 10 Hz simulation loop managing sectors, hazards, survivors, drone kinematics, non-blocking thermal scans, battery drain/charging, metrics, and scenario events.
- **Swarm Controller** (`simulation/systems/swarm_system.py`): Hazard-weighted scoring (`fire > smoke > unknown`), battery round-trip feasibility checks, duplicate assignment suppression, and automatic reassignment on drone failure.
- **Orchestrator** (`agents/orchestrator.py`): Polls MCP world state, invokes optional AI planner (Gemini / Ollama / Heuristic), validates directives against real sector IDs, and dispatches targets.
- **MCP Server** (`mcp_system/mcp_server.py`): Exposes simulation controls over `FastMCP` (`mcp>=1.20.0,<2.0.0`) on port `8002`.
- **FastAPI + WebSocket Bridge** (`simulation/api/server.py`): Serves REST endpoints, `/stream` WebSocket updates, and static UI assets from `simulation/ui/` on port `8010`.
- **3D Client** (`simulation/ui/`): Offline-capable Three.js r170 mission control interface with instanced forest terrain, emergency base & landing pads, procedural quadcopters, wind-responsive fire/smoke, 5 camera modes (including Simulated Thermal view), and unattended Exhibition Mode.

---

## Credits & Third-Party Attribution

- **Original Project:** [coderJT/SkyRescueAI](https://github.com/coderJT/SkyRescueAI)
- **Three.js (v0.170.0):** Vendored locally under `simulation/ui/vendor/three/` — MIT License (`simulation/ui/vendor/three/LICENSE`).
- All 3D terrain, emergency base, buildings, quadcopters, and particle effects are procedurally generated in Three.js with no external runtime CDN dependencies.
