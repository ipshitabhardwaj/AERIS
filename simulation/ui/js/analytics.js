import { formatDuration } from './utils.js';

function escapeHtml(txt) {
  return String(txt ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function initAnalytics(state, { onRunExperiment, onRefreshReplay }) {
  function drawComparisonChart(res) {
    const a = res.strategies.fixed.aggregate;
    const b = res.strategies.adaptive_heuristic.aggregate;
    const metrics = [
      ['Coverage','mean_coverage_pct','%',100],
      ['Completion','completion_rate_pct','%',100],
      ['Survivors detected','mean_survivors_detected','',res.configuration.survivor_count],
      ['First detection','mean_time_to_first_detection',' s',0,true],
      ['Distance','mean_distance_travelled',' u',0,true],
      ['Fleet battery used','mean_energy_consumed',' pp',0,true],
    ];
    document.getElementById('exp-chart').innerHTML = metrics.map(([title,key,unit,limit,lower]) => {
      const x = a[key], y = b[key];
      const max = Math.max(limit || 0,x || 0,y || 0,1);
      const gain = x == null || y == null ? null : Number(((y-x)*(lower ? -1 : 1)).toFixed(2));
      const bar = (name,v) => `<div><span>${name}</span><i><em style="width:${100*(v ?? 0)/max}%"></em></i>
        <strong>${v == null ? '—' : v+unit}</strong></div>`;
      return `<section><header>${title}<b class="${gain < 0 ? 'loss' : ''}">${gain == null ? 'No comparison' :
        gain === 0 ? 'No change' : Math.abs(gain)+(unit === '%' ? ' pp' : unit)+
          (lower ? (gain > 0 ? ' less' : ' more') : (gain > 0 ? ' more' : ' less'))}</b></header>
        ${bar('Fixed',x)}${bar('Adaptive',y)}
        <footer>0 <span>${max}${unit}</span></footer></section>`;
    }).join('');
  }

  function renderExperimentResults() {
    const exp = state.experimentStatus;
    const statusEl = document.getElementById('exp-status-text');
    const summaryEl = document.getElementById('exp-aggregate-table');
    const trialsEl = document.getElementById('exp-trials-table');
    const limEl = document.getElementById('exp-limitations');
    if (!statusEl || !summaryEl) return;

    document.getElementById('btn-run-experiment').disabled = !!exp?.running;
    if (!exp) {
      statusEl.textContent = 'Select the seed and number of pairs to begin.';
      return;
    }

    if (exp.running || exp.error || !exp.latest_result) {
      document.getElementById('exp-chart').replaceChildren();
      summaryEl.replaceChildren();
      limEl?.replaceChildren();
      trialsEl?.replaceChildren();
    }
    if (exp.running) {
      statusEl.textContent = `Running paired trials... (${exp.progress}/${exp.total_runs} runs completed)`;
      return;
    }

    if (exp.error) {
      statusEl.textContent = `Experiment error: ${exp.error}`;
      return;
    }

    const res = exp.latest_result;
    if (!res) {
      statusEl.textContent = 'Run paired trials to compare identical starting conditions and disruptions.';
      return;
    }

    const cfg = res.configuration;
    const failure = cfg.scheduled_drone_failure_sec ? cfg.scheduled_drone_failure_sec + ' s' : 'off';
    statusEl.textContent = `${cfg.trials} ${cfg.trials === 1 ? 'pair' : 'pairs'} · seed ${cfg.base_seed} · ${cfg.active_drones} aircraft · ${cfg.time_limit_seconds} s limit · failure ${failure} · new fire ${cfg.scheduled_new_fire_sec ?? 'off'}${cfg.scheduled_new_fire_sec ? ' s' : ''}`;
    drawComparisonChart(res);

    const a = res.strategies.fixed.aggregate;
    const b = res.strategies.adaptive_heuristic.aggregate;
    const rows = [
      ['Completion Rate (%)', `${a.completion_rate_pct}%`, `${b.completion_rate_pct}%`],
      ['Mean Search Coverage (%)', `${a.mean_coverage_pct}% (±${a.std_coverage_pct})`, `${b.mean_coverage_pct}% (±${b.std_coverage_pct})`],
      ['Mean Survivors Detected', a.mean_survivors_detected, b.mean_survivors_detected],
      ['Time to 1st Detection (s)', a.mean_time_to_first_detection ?? '—', b.mean_time_to_first_detection ?? '—'],
      ['Time to Final Detection (s)', a.mean_time_to_final_detection ?? '—', b.mean_time_to_final_detection ?? '—'],
      ['Mean Distance Travelled (u)', a.mean_distance_travelled, b.mean_distance_travelled],
      ['Mean fleet energy (battery pp)', a.mean_energy_consumed, b.mean_energy_consumed],
      ['Mean Redundant Scans', a.mean_redundant_scans, b.mean_redundant_scans],
      ['Mean Unfinished Sectors', a.mean_unfinished_sectors, b.mean_unfinished_sectors],
      ['Mean Reassigned Tasks', a.mean_reassigned_tasks, b.mean_reassigned_tasks],
    ];
    summaryEl.innerHTML = `
      <table class="data-table">
        <thead><tr><th>Metric</th><th>Strategy A (Fixed)</th><th>Strategy B (Adaptive)</th></tr></thead>
        <tbody>${rows.map(([k, va, vb]) => `<tr><td>${k}</td><td>${va}</td><td><b>${vb}</b></td></tr>`).join('')}</tbody>
      </table>`;

    const allTrials = [
      ...res.strategies.fixed.trials,
      ...res.strategies.adaptive_heuristic.trials,
    ].sort((left,right) => left.seed - right.seed);
    if (trialsEl) {
      trialsEl.innerHTML = `
        <table class="data-table">
          <thead><tr><th>Strategy</th><th>Seed</th><th>Status</th><th>Cov %</th><th>Surv</th><th>First (s)</th><th>Dist (u)</th><th>Battery (pp)</th><th>Reassigned</th></tr></thead>
          <tbody>${allTrials
            .map(
              (t) => `<tr>
                <td>${t.strategy === 'fixed' ? 'Fixed (A)' : 'Adaptive (B)'}</td>
                <td>${t.seed}</td>
                <td>${escapeHtml(t.mission_status)}</td>
                <td>${t.coverage_pct}%</td>
                <td>${t.survivors_detected}/${t.total_survivors}</td>
                <td>${t.time_to_first_detection ?? '—'}</td>
                <td>${t.total_distance_travelled}</td>
                <td>${t.total_energy_consumed} pp</td>
                <td>${t.reassigned_tasks}</td>
              </tr>`
            )
            .join('')}</tbody>
        </table>`;
    }

    if (limEl) {
      limEl.innerHTML = (res.limitations || []).map((l) => `<li>${escapeHtml(l)}</li>`).join('');
    }
  }

  function renderReplay() {
    const data = state.replayData;
    const slider = document.getElementById('replay-slider');
    const infoEl = document.getElementById('replay-frame-info');
    const canvas = document.getElementById('replay-canvas');
    const logEl = document.getElementById('replay-events-list');
    if (!slider || !canvas || !infoEl) return;

    const frames = data?.frames || [];
    slider.disabled = !frames.length;
    if (!frames.length) {
      canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);
      if (logEl) logEl.replaceChildren();
      slider.value = '0';
      infoEl.textContent = 'No mission replay frames recorded yet. Launch a mission to record trajectories.';
      return;
    }

    slider.max = String(Math.max(0, frames.length - 1));
    const idx = Math.min(frames.length - 1, Math.max(0, state.replayIndex || 0));
    slider.value = String(idx);
    const f = frames[idx];

    infoEl.textContent = `T+${formatDuration(f.t)} | Coverage: ${f.coverage_pct}% | Detected: ${f.found_survivors} | Incidents: ${f.incident_count}`;

    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d141d';
    ctx.fillRect(0, 0, W, H);

    // Draw recorded fire sectors
    const cellW = W / 10;
    const cellH = H / 10;
    ctx.strokeStyle = 'rgba(148,163,184,0.12)';
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 10; c++) {
        const sid = `S${r}_${c}`;
        if ((f.fire_sectors || []).includes(sid)) {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.28)';
          ctx.fillRect(c * cellW, r * cellH, cellW, cellH);
        }
        ctx.strokeRect(c * cellW, r * cellH, cellW, cellH);
      }
    }

    // Draw recorded drones at timestamp f.t
    Object.entries(f.drones || {}).forEach(([did, d]) => {
      const dx = (d.x / 200) * W;
      const dy = (d.z / 200) * H;
      ctx.beginPath();
      ctx.arc(dx, dy, 5, 0, Math.PI * 2);
      ctx.fillStyle = d.status === 'offline' ? '#ef4444' : '#22b8cf';
      ctx.fill();
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '9px monospace';
      ctx.fillText(did.replace('drone_', 'D'), dx + 7, dy + 3);
    });

    if (logEl) {
      const search = (state.timelineSearch || '').toLowerCase();
      const evts = (data.timeline_events || []).filter((e) => !search || e.message.toLowerCase().includes(search) || (e.category || '').includes(search));
      logEl.innerHTML = evts
        .slice(-40)
        .reverse()
        .map((e) => `<div class="replay-evt"><b>T+${formatDuration(e.mission_time)}</b> [${escapeHtml((e.category || '').toUpperCase())}] ${escapeHtml(e.message)}</div>`)
        .join('') || '<div class="empty-feed">No matching events.</div>';
    }
  }

  document.getElementById('btn-run-experiment')?.addEventListener('click', () => {
    for (const input of document.querySelectorAll('.exp-controls input')) {
      input.required = true;
      if (!input.reportValidity()) return;
    }
    const trials = parseInt(document.getElementById('exp-trials')?.value || '3', 10);
    const seed = parseInt(document.getElementById('exp-seed')?.value || '2024', 10);
    const drones = parseInt(document.getElementById('exp-drones')?.value || '5', 10);
    const failSec = parseInt(document.getElementById('exp-fail-sec')?.value || '35', 10);
    onRunExperiment?.({
      trials,
      base_seed: seed,
      active_drones: drones,
      survivor_count: 6,
      time_limit_seconds: 220,
      failure_at_sec: failSec > 0 ? failSec : null,
      new_fire_at_sec: 55,
      scenario_id: state.selectedScenarioId,
    });
  });

  document.getElementById('replay-slider')?.addEventListener('input', (e) => {
    state.replayIndex = parseInt(e.target.value, 10) || 0;
    renderReplay();
  });

  document.getElementById('btn-refresh-replay')?.addEventListener('click', () => onRefreshReplay?.());
  document.getElementById('inp-replay-search')?.addEventListener('input', (e) => {
    state.timelineSearch = e.target.value || '';
    renderReplay();
  });

  return {
    renderAnalytics: () => {
      renderExperimentResults();
      renderReplay();
    },
  };
}
