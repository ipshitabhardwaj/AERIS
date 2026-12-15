@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [AERIS] Virtual environment not found at .venv\Scripts\python.exe
    echo Create it and run: python -m pip install -r requirements.txt
    pause
    exit /b 1
)

if "%AI_PROVIDER%"=="" set AI_PROVIDER=auto
if "%OLLAMA_HOST%"=="" set OLLAMA_HOST=http://localhost:11434
if "%OLLAMA_MODEL%"=="" set OLLAMA_MODEL=phi4-mini:latest

echo ============================================================
echo   AERIS 2.0 - Disaster Intelligence ^& Autonomous Response
echo   Research ^& Training Prototype (Use on a trusted network)
echo ============================================================
echo   UI URL:         http://localhost:8010/ui/simulation.html
echo   Exhibition URL: http://localhost:8010/ui/simulation.html?exhibition=1
echo   AI Provider:    %AI_PROVIDER% (Ollama model: %OLLAMA_MODEL%)
echo ============================================================
echo.

".venv\Scripts\python.exe" scripts\run_unified.py --api-port 8010 --mcp-port 8002
endlocal
