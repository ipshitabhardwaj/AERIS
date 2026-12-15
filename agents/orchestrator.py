"""
AERIS Orchestrator: pull world via MCP, run optional AI planning (Gemini / Ollama / Anthropic)
with strict world-state validation and deterministic heuristic fallback, and dispatch swarm targets.
"""

from __future__ import annotations
import argparse
import json
import logging
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

import anyio
import httpx

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mcp_system.mcp_server import mcp
from simulation.config.settings import settings
from simulation.engine_singleton import engine

LOG_PATH = Path(
    os.getenv(
        "ORCHESTRATOR_LOG",
        ROOT / "logs" / "orchestrator.log",
    )
).resolve()
LOG_PATH.parent.mkdir(parents=True, exist_ok=True)

logger = logging.getLogger("orchestrator")
if not logger.handlers:
    logger.setLevel(logging.DEBUG)
    fh = logging.FileHandler(LOG_PATH, encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    logger.addHandler(fh)
    logger.propagate = False

ACTIVE_STATUSES = {"active", "moving", "scanning", "idle"}
DEFAULT_INTERVAL = float(os.getenv("ORCHESTRATOR_INTERVAL", "0.3"))
IDLE_INTERVAL = float(os.getenv("ORCHESTRATOR_IDLE_INTERVAL", "2.0"))
MIN_LLM_INTERVAL = float(os.getenv("ORCHESTRATOR_MIN_LLM_INTERVAL", "15.0"))
AI_TIMEOUT_SEC = float(os.getenv("AI_TIMEOUT_SEC", "22.0"))

_pending_llm_thread: Optional[threading.Thread] = None
_pending_llm_result: Dict[str, Any] = {}

VALID_PROVIDERS = {"auto", "ollama", "gemini", "anthropic", "heuristic"}
_requested_provider = os.getenv("AI_PROVIDER", "auto").strip().lower()
if _requested_provider not in VALID_PROVIDERS:
    _requested_provider = "auto"

_ollama_cache = {"ts": 0.0, "available": False, "models": []}


def get_requested_provider() -> str:
    return _requested_provider


def set_requested_provider(provider: str) -> str:
    global _requested_provider
    p = (provider or "auto").strip().lower()
    if p not in VALID_PROVIDERS:
        raise ValueError(f"Unsupported AI provider: {provider}")
    _requested_provider = p
    engine.set_ai_status(requested_provider=p)
    return _requested_provider


def _check_ollama_available(force: bool = False) -> tuple[bool, list[str]]:
    now = time.monotonic()
    if not force and (now - _ollama_cache["ts"] < 15.0):
        return _ollama_cache["available"], _ollama_cache["models"]
    host = os.getenv("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
    try:
        with httpx.Client(timeout=1.5) as client:
            resp = client.get(f"{host}/api/tags")
            if resp.status_code == 200:
                data = resp.json()
                models = [m.get("name", "") for m in (data.get("models") or []) if m.get("name")]
                _ollama_cache.update({"ts": now, "available": True, "models": models})
                return True, models
    except Exception:
        pass
    _ollama_cache.update({"ts": now, "available": False, "models": []})
    return False, []


_exhibition_mode = False


def set_exhibition_mode(enabled: bool):
    global _exhibition_mode
    _exhibition_mode = bool(enabled)


def get_provider_capabilities() -> dict:
    ollama_ok, ollama_models = _check_ollama_available()
    ollama_model = os.getenv("OLLAMA_MODEL", "phi4-mini:latest")
    if ollama_models and ollama_model not in ollama_models:
        if "phi4-mini:latest" in ollama_models:
            ollama_model = "phi4-mini:latest"
        else:
            ollama_model = ollama_models[0]
    gemini_configured = bool(os.getenv("GEMINI_API_KEY"))
    anthropic_configured = bool(os.getenv("ANTHROPIC_API_KEY"))
    return {
        "requested_provider": _requested_provider,
        "ollama_available": ollama_ok,
        "ollama_model": ollama_model,
        "ollama_models": ollama_models,
        "gemini_configured": gemini_configured,
        "gemini_live_verified": False if not gemini_configured else None,
        "gemini_note": "Implemented; configure GEMINI_API_KEY for live cloud inference (not live-verified offline)." if not gemini_configured else "Configured via GEMINI_API_KEY",
        "gemini_model": os.getenv("GEMINI_MODEL", "gemini-2.5-flash"),
        "anthropic_configured": anthropic_configured,
        "ai_status": engine.get_ai_status(),
    }


def _resolve_provider() -> tuple[str, str]:
    """Return (provider_id, model_name) according to requested mode and availability."""
    req = _requested_provider
    if req == "heuristic":
        return "heuristic", "deterministic"

    gemini_key = os.getenv("GEMINI_API_KEY")
    gemini_model = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
    anthropic_key = os.getenv("ANTHROPIC_API_KEY")
    anthropic_model = os.getenv("ANTHROPIC_MODEL", "ilmu-glm-5.1")
    ollama_ok, ollama_models = _check_ollama_available()
    ollama_model = os.getenv("OLLAMA_MODEL", "phi4-mini:latest")
    if ollama_models and ollama_model not in ollama_models:
        ollama_model = "phi4-mini:latest" if "phi4-mini:latest" in ollama_models else ollama_models[0]

    if req == "gemini":
        return ("gemini", gemini_model) if gemini_key else ("heuristic", "deterministic")
    if req == "ollama":
        return ("ollama", ollama_model) if ollama_ok else ("heuristic", "deterministic")
    if req == "anthropic":
        return ("anthropic", anthropic_model) if anthropic_key else ("heuristic", "deterministic")

    # Auto priority: Gemini (if API key configured) -> Ollama (if running locally) -> Anthropic -> Heuristic
    if gemini_key:
        return "gemini", gemini_model
    if ollama_ok:
        return "ollama", ollama_model
    if anthropic_key:
        return "anthropic", anthropic_model
    return "heuristic", "deterministic"


# 1) Pull world state using MCP tool
async def _call_mcp(tool: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    resp = await mcp.call_tool(tool, args or {})
    if isinstance(resp, dict):
        return resp
    if isinstance(resp, Sequence):
        for block in resp:
            text = getattr(block, "text", None)
            if text:
                try:
                    return json.loads(text)
                except json.JSONDecodeError:
                    continue
    raise RuntimeError(f"MCP tool '{tool}' returned no JSON content")


async def _fetch_world_state():
    return await _call_mcp("get_world_state")


def pull_world() -> Dict[str, Any]:
    world = anyio.run(_fetch_world_state)
    logger.debug(
        "World pulled: sectors=%s survivors=%s drones=%s",
        len(world.get("sectors") or {}),
        len(world.get("discovered_survivors") or []),
        len(world.get("drones") or {}),
    )
    return world


def _anthropic_client():
    api_key = os.getenv("ANTHROPIC_API_KEY")
    if not api_key:
        return None
    try:
        import anthropic
        return anthropic.Anthropic(api_key=api_key, base_url="https://api.ilmu.ai/anthropic")
    except Exception as exc:
        logger.warning("Anthropic client unavailable: %s", exc)
        return None


def build_prompt(world: Dict[str, Any]) -> str:
    drones = world.get("drones", {})
    sectors = world.get("sectors", {})
    coverage = world.get("coverage_pct", 0)
    found = world.get("found_survivors", 0)
    total = world.get("total_survivors", 0)
    wind = (world.get("wind") or {}).get("description", "")

    known_hazards = [
        f"- {sid}: hazard={s.get('hazard')} thermal_scanned={s.get('thermal_scanned')} assigned={s.get('assigned_to')}"
        for sid, s in sectors.items()
        if s.get("discovered") and s.get("hazard") in ("fire", "smoke") and not s.get("thermal_scanned")
    ][:18]

    unscanned_count = sum(1 for s in sectors.values() if not s.get("thermal_scanned"))
    fleet_lines = [
        f"- {did}: battery={d.get('battery')}% status={d.get('operational_status') or d.get('status')} target={d.get('target_sector')}"
        for did, d in drones.items()
    ]
    return f"""You are the high-level mission planner for AERIS (Autonomous Emergency Response Intelligence System).
Respond ONLY with valid JSON (no prose, no markdown fences) containing keys:
- "mode": "rescue" or "coverage"
- "strategy": concise 1-sentence tactical summary (max 120 chars)
- "priorities": array of up to 6 priority tokens from: "hazard:fire", "hazard:smoke", "hazard:unknown", "sector:<SID>", "area:<SID>", "mode:rescue", "mode:coverage"
- "constraints": {{"battery_recall_threshold": number between 10 and 30}}

Current telemetry:
Coverage: {coverage}% ({unscanned_count} unscanned sectors remaining)
Survivors located: {found}/{total}
Wind: {wind}
Discovered Unscanned Hazards ({len(known_hazards)} shown):
{os.linesep.join(known_hazards) or '- none discovered yet'}
Fleet:
{os.linesep.join(fleet_lines) or '- none'}
Rules: Only reference real sector IDs listed above or standard hazard tokens. Never invent survivor locations or battery values."""


def _extract_json_text(raw: str) -> Optional[Dict[str, Any]]:
    content = (raw or "").strip()
    if content.startswith("```"):
        lines = content.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        content = "\n".join(lines).strip()
    start = content.find("{")
    end = content.rfind("}")
    if start != -1 and end != -1 and end > start:
        content = content[start : end + 1]
    return json.loads(content)


def _invoke_ollama(prompt: str, model: str) -> Optional[Dict[str, Any]]:
    host = os.getenv("OLLAMA_HOST", "http://localhost:11434").rstrip("/")
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        "format": "json",
        "keep_alive": "15m",
        "options": {"temperature": 0.2, "num_predict": 160},
    }
    try:
        with httpx.Client(timeout=AI_TIMEOUT_SEC) as client:
            resp = client.post(f"{host}/api/chat", json=payload)
            resp.raise_for_status()
            data = resp.json()
            text = (data.get("message") or {}).get("content", "")
            return _extract_json_text(text)
    except Exception as exc:
        logger.warning("Ollama inference failed (%s): %s", model, exc)
        return None


def _invoke_gemini(prompt: str, model: str) -> Optional[Dict[str, Any]]:
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        return None
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.2,
            "maxOutputTokens": 512,
            "responseMimeType": "application/json",
        },
    }
    try:
        with httpx.Client(timeout=AI_TIMEOUT_SEC) as client:
            resp = client.post(url, params={"key": api_key}, json=payload)
            resp.raise_for_status()
            data = resp.json()
            candidates = data.get("candidates") or []
            if not candidates:
                return None
            parts = (candidates[0].get("content") or {}).get("parts") or []
            text = "".join(p.get("text", "") for p in parts)
            return _extract_json_text(text)
    except Exception as exc:
        logger.warning("Gemini inference failed (%s): %s", model, exc)
        return None


def invoke_llm(world: Dict[str, Any], client=None, prompt: Optional[str] = None, provider: str = "auto", model: str = "") -> Optional[Dict[str, Any]]:
    prompt = prompt or build_prompt(world)
    if provider == "ollama":
        return _invoke_ollama(prompt, model or os.getenv("OLLAMA_MODEL", "phi4-mini:latest"))
    if provider == "gemini":
        return _invoke_gemini(prompt, model or os.getenv("GEMINI_MODEL", "gemini-2.5-flash"))
    if provider == "anthropic" and client:
        try:
            m = model or os.getenv("ANTHROPIC_MODEL", "ilmu-glm-5.1")
            resp = client.messages.create(
                model=m,
                max_tokens=1024,
                messages=[{"role": "user", "content": prompt}],
            )
            text = (resp.content[0].text or "").strip()
            return _extract_json_text(text)
        except Exception as exc:
            logger.warning("Anthropic call failed: %s", exc)
            return None
    return None


def parse_llm_result(plan_raw: Optional[Dict[str, Any]], world: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    """Validate and normalize AI JSON against real world state and safety bounds."""
    if not isinstance(plan_raw, dict):
        return None

    mode = str(plan_raw.get("mode") or "rescue").strip().lower()
    if mode not in ("rescue", "coverage", "rescue_focus"):
        mode = "rescue"

    strategy = str(plan_raw.get("strategy") or "AI hazard-prioritized search").strip()[:160]
    sectors_map = (world or {}).get("sectors") or {}

    raw_prios = plan_raw.get("priorities") or plan_raw.get("actions") or []
    if not isinstance(raw_prios, list):
        raw_prios = []

    validated_prios: list[str] = []
    for item in raw_prios[:8]:
        token = str(item.get("directive") if isinstance(item, dict) else item).strip()
        lower = token.lower()
        if lower in ("hazards", "hazard", "fire", "smoke", "unknown", "rescue", "coverage", "hazard:fire", "hazard:smoke", "hazard:unknown", "mode:rescue", "mode:coverage"):
            validated_prios.append(token)
        elif lower.startswith("sector:") or lower.startswith("area:"):
            sid = token.split(":", 1)[1].split(",", 1)[0].strip()
            if not sectors_map or sid in sectors_map:
                validated_prios.append(token)
            else:
                logger.info("Stripped hallucinated sector directive from AI output: %s", token)

    if not validated_prios:
        validated_prios = ["hazard:fire", "hazard:smoke"]

    raw_constraints = plan_raw.get("constraints") if isinstance(plan_raw.get("constraints"), dict) else {}
    constraints: Dict[str, Any] = {}
    if "battery_recall_threshold" in raw_constraints:
        try:
            thr = float(raw_constraints["battery_recall_threshold"])
            constraints["battery_recall_threshold"] = max(float(settings.safety_margin), min(35.0, thr))
        except Exception:
            pass

    return {
        "mode": mode,
        "strategy": strategy,
        "priorities": validated_prios[:6],
        "constraints": constraints,
    }


def build_heuristic_plan(world: Dict[str, Any]) -> Dict[str, Any]:
    """Deterministic fallback planner (explicitly never labeled as LLM)."""
    sectors = world.get("sectors") or {}
    known_fires = [sid for sid, s in sectors.items() if s.get("discovered") and s.get("hazard") == "fire" and not s.get("thermal_scanned")]
    known_smokes = [sid for sid, s in sectors.items() if s.get("discovered") and s.get("hazard") == "smoke" and not s.get("thermal_scanned")]
    if known_fires:
        strategy = f"Heuristic: prioritize {len(known_fires)} active fire sector(s), then smoke boundaries"
        prios = ["hazard:fire", "hazard:smoke", "mode:rescue"]
        mode = "rescue"
    elif known_smokes:
        strategy = f"Heuristic: inspect {len(known_smokes)} smoke sector(s) and expand perimeter"
        prios = ["hazard:smoke", "hazard:unknown", "mode:rescue"]
        mode = "rescue"
    else:
        strategy = "Heuristic: wide sector sweep across unscanned terrain"
        prios = ["hazard:unknown", "mode:coverage"]
        mode = "coverage"

    return {
        "mode": mode,
        "strategy": strategy,
        "priorities": prios,
        "constraints": {"battery_recall_threshold": float(settings.safety_margin)},
        "llm_used": False,
        "provider": "heuristic",
        "llm_model": "deterministic",
        "llm_reason": "deterministic_heuristic",
    }


def push_plan(plan: Dict[str, Any]):
    try:
        anyio.run(lambda: mcp.call_tool("set_plan", {"plan": plan}))
        logger.info("Plan pushed to MCP: provider=%s strategy=%s", plan.get("provider"), plan.get("strategy"))
    except Exception as exc:
        logger.warning("Failed to push plan: %s", exc)


def _waiting_drones(world: Dict[str, Any]) -> list[str]:
    drones = world.get("drones") or {}
    waiting: list[str] = []
    for did, d in drones.items():
        status = (d or {}).get("status")
        target = (d or {}).get("target_sector")
        if status in {"scanning", "charging", "recharging", "offline", "dead"}:
            continue
        if target:
            continue
        waiting.append(did)
    return waiting


def push_assignments(world: Dict[str, Any]):
    try:
        waiting = _waiting_drones(world)
        if not waiting:
            return
        res = anyio.run(lambda: mcp.call_tool("assign_targets", {"waiting": waiting}))
        logger.debug("assign_targets invoked waiting=%s result=%s", waiting, res)
    except Exception as exc:
        logger.warning("assign_targets failed: %s", exc)


def detect_crucial_change(world: Dict[str, Any], prev: Dict[str, Any]):
    """Compare discovered world state to previous snapshot to decide if planner should re-evaluate."""
    sectors = world.get("sectors") or {}
    hazard_ids = {
        sid
        for sid, s in sectors.items()
        if s.get("discovered") and s.get("hazard") in ("fire", "smoke")
    }
    unscanned_hazards = {
        sid
        for sid, s in sectors.items()
        if s.get("discovered") and s.get("hazard") in ("fire", "smoke") and not s.get("thermal_scanned")
    }
    survivors = {tuple(s) if isinstance(s, (list, tuple)) else tuple(s.values()) for s in (world.get("discovered_survivors") or [])}
    drones = world.get("drones") or {}
    activity = {did: (d.get("status") in ACTIVE_STATUSES) for did, d in drones.items()}
    inactive_drop = (
        any(prev["activity"].get(did, True) and not activity.get(did, False) for did in activity)
        if prev["activity"] is not None
        else True
    )
    change = (
        prev["hazards"] is None
        or hazard_ids != prev["hazards"]
        or unscanned_hazards != prev["unscanned"]
        or survivors != prev["survivors"]
        or inactive_drop
    )
    snapshot = {
        "hazards": hazard_ids,
        "unscanned": unscanned_hazards,
        "survivors": survivors,
        "activity": activity,
    }
    return change, snapshot, inactive_drop


def orchestrate(loop: bool = True, interval: float = DEFAULT_INTERVAL, max_steps: int | None = None) -> Dict[str, Any]:
    anthropic_client = _anthropic_client()
    wait_for_active = os.getenv("ORCHESTRATOR_WAIT_FOR_ACTIVE", "true").lower() not in ("0", "false", "no")
    last_llm_ts = 0.0

    last_plan: Dict[str, Any] = {
        "mode": "idle",
        "strategy": "Waiting for mission start",
        "priorities": [],
        "constraints": {},
        "llm_used": False,
        "provider": "heuristic",
        "llm_model": "deterministic",
        "llm_reason": "initial_default",
    }
    plan_context = None
    last_plan_sent = None
    snapshot_prev = {"hazards": None, "unscanned": None, "survivors": None, "activity": None}
    failure_streak = 0
    steps = 0
    latest = None

    while True:
        try:
            world = pull_world()
            failure_streak = 0
        except Exception as exc:
            failure_streak += 1
            logger.error("World fetch failed (streak=%s): %s", failure_streak, exc)
            if failure_streak >= 3:
                raise
            time.sleep(interval)
            continue

        status = world.get("mission_status")
        if world.get("paused"):
            engine.set_ai_status(requested_provider=_requested_provider, last_decision="Paused by operator")
            if not loop:
                break
            time.sleep(IDLE_INTERVAL)
            continue

        if wait_for_active and status != "active":
            snapshot_prev = {"hazards": None, "unscanned": None, "survivors": None, "activity": None}
            last_llm_ts = 0.0
            prov_id, prov_model = _resolve_provider()
            engine.set_ai_status(
                provider=prov_id,
                requested_provider=_requested_provider,
                model=prov_model,
                last_decision="Standby — awaiting mission start",
                fallback_active=(_requested_provider not in ("auto", "heuristic") and prov_id == "heuristic"),
            )
            if not loop:
                break
            time.sleep(IDLE_INTERVAL)
            continue

        global _pending_llm_thread, _pending_llm_result
        from agents import commander
        prov_id, prov_model = _resolve_provider()
        context = (world.get("mission_epoch"), _requested_provider, prov_id, prov_model)
        if context != plan_context:
            # A plan from a previous sortie or provider must never be reused.
            plan_context = context
            last_plan = {"mode": "idle"}
            last_plan_sent = None
            last_llm_ts = 0.0
            snapshot_prev = dict.fromkeys(snapshot_prev)
        crucial_change, snapshot_prev, _inactive_drop = detect_crucial_change(world, snapshot_prev)
        now = time.monotonic()
        llm_window_ok = (now - last_llm_ts) >= MIN_LLM_INTERVAL

        plan: Optional[Dict[str, Any]] = None

        # Collect completed non-blocking AI thread if ready
        if _pending_llm_thread is not None and not _pending_llm_thread.is_alive():
            _pending_llm_thread = None
            res = dict(_pending_llm_result)
            _pending_llm_result = {}
            latency_ms = int((now - res.get("started_at", now)) * 1000)

            # Stale-response rejection if mission epoch changed while model was running
            if res.get("context") != context:
                rejected = int(engine.commander_state.get("stale_responses_rejected", 0)) + 1
                engine.set_commander_state({"stale_responses_rejected": rejected})
                engine.record_technical("ai", "stale_reject", "Mission or planner changed during inference")
            else:
                raw = res.get("raw")
                parsed = parse_llm_result(raw, world) if raw else None

                f_prov = res.get("provider", prov_id)
                f_model = res.get("model", prov_model)
                if parsed:
                    plan = parsed
                    plan["llm_used"] = True
                    plan["provider"] = f_prov
                    plan["llm_model"] = f_model
                    plan["llm_reason"] = f"{f_prov}_inference"
                    engine.set_ai_status(
                        provider=f_prov,
                        requested_provider=_requested_provider,
                        model=f_model,
                        last_decision=plan["strategy"],
                        last_latency_ms=latency_ms,
                        fallback_active=False,
                    )
                    engine.record_technical(
                        "ai",
                        f"{f_prov}:{f_model}",
                        f"{plan['strategy']} | priorities={plan['priorities']}",
                        {"latency_ms": latency_ms, "mode": plan["mode"], "constraints": plan["constraints"]},
                    )
                    engine.record_timeline(
                        f"AI Planner ({f_prov} · {f_model}): {plan['strategy']}",
                        category="ai",
                        severity="info",
                    )
                else:
                    plan = build_heuristic_plan(world)
                    plan["llm_reason"] = f"{f_prov}_fallback_to_heuristic"
                    engine.set_ai_status(
                        provider="heuristic",
                        requested_provider=_requested_provider,
                        model="deterministic",
                        last_decision=plan["strategy"],
                        last_latency_ms=latency_ms,
                        fallback_active=True,
                    )
                    engine.record_technical(
                        "ai",
                        "heuristic_fallback",
                        f"{f_prov} timed out/invalid; using deterministic heuristic",
                        {"latency_ms": latency_ms},
                    )

        # Launch non-blocking daemon AI inference when warranted (never stalls assignment loop)
        if prov_id in ("ollama", "gemini", "anthropic") and crucial_change and llm_window_ok and _pending_llm_thread is None:
            last_llm_ts = now
            prompt_text = build_prompt(world)

            def _worker(p_text=prompt_text, p_id=prov_id, p_m=prov_model, t0=now, ctx=context, snapshot=world):
                raw_out = None
                try:
                    raw_out = invoke_llm(snapshot, anthropic_client, p_text, p_id, p_m)
                except Exception as exc:
                    logger.warning("Background AI task error: %s", exc)
                _pending_llm_result.update({"raw": raw_out, "provider": p_id, "model": p_m, "started_at": t0, "context": ctx})

            _pending_llm_thread = threading.Thread(target=_worker, name="aeris-ai-worker", daemon=True)
            _pending_llm_thread.start()

        if plan is None:
            if prov_id == "heuristic" or last_plan.get("mode") == "idle":
                plan = build_heuristic_plan(world)
                engine.set_ai_status(
                    provider="heuristic",
                    requested_provider=_requested_provider,
                    model="deterministic",
                    last_decision=plan["strategy"],
                    fallback_active=(_requested_provider not in ("auto", "heuristic") and prov_id == "heuristic"),
                )
            else:
                plan = last_plan

        if engine.mission_epoch != context[0] or _requested_provider != context[1]:
            continue
        if plan != last_plan_sent:
            push_plan(plan)
            last_plan_sent = dict(plan)

        # Event-driven Commander evaluation (updates grounded assessment & pending/auto recommendations)
        last_cmd_eval = (world.get("commander") or {}).get("last_evaluated_at") or 0.0
        if crucial_change or (time.time() - last_cmd_eval) >= 2.5:
            cmd_update = commander.build_commander_assessment(
                world,
                llm_plan=plan,
                exhibition_mode=_exhibition_mode,
            )
            engine.set_commander_state(cmd_update)

        push_assignments(world)
        last_plan = plan
        latest = {"world": world, "plan": plan}

        steps += 1
        if max_steps is not None and steps >= max_steps:
            break
        if not loop:
            break

        time.sleep(interval)

    return latest or {}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the AERIS orchestrator.")
    parser.add_argument("--once", action="store_true", help="Run a single step and exit.")
    parser.add_argument("--interval", type=float, default=DEFAULT_INTERVAL)
    parser.add_argument("--max-steps", type=int, default=None)
    args = parser.parse_args()
    result = orchestrate(loop=not args.once, interval=args.interval, max_steps=args.max_steps)
    print(json.dumps(result.get("plan", {}), indent=2))
