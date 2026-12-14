import { droneIndexFromId, fleetColor, formatDroneId, formatDuration } from './utils.js';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function initLogs(state) {
  let lastTimelineSignature = '';
  let lastTechSignature = '';

  function render() {
    const container = document.getElementById('activity-feed');
    if (!container) return;

    const filterDrone = state.droneFilterId;
    if (state.logTab === 'technical') {
      const items = (state.technicalLogs || []).slice(-60).reverse();
      const sig = `tech:${items.map((x) => x.id).join(',')}`;
      if (sig === lastTechSignature) return;
      lastTechSignature = sig;

      if (!items.length) {
        container.innerHTML = '<div class="empty-feed">No MCP or AI planner dispatches recorded yet.</div>';
        return;
      }

      container.innerHTML = items
        .map((entry) => {
          const srcClass = entry.source === 'ai' ? 'tag-ai' : 'tag-mcp';
          const srcLabel = (entry.source || 'SYS').toUpperCase();
          const tStr = new Date((entry.ts || 0) * 1000).toLocaleTimeString([], { hour12: false });
          return `
            <div class="feed-item tech-item">
              <div class="feed-meta">
                <span class="feed-time">${tStr}</span>
                <span class="feed-tag ${srcClass}">${srcLabel}</span>
                <span class="feed-tool">${escapeHtml(entry.tool)}</span>
              </div>
              <div class="feed-msg">${escapeHtml(entry.summary)}</div>
            </div>`;
        })
        .join('');
      return;
    }

    let events = state.timelineEvents || [];
    if (filterDrone) {
      events = events.filter((e) => !e.drone_id || e.drone_id === filterDrone);
    }
    const recent = events.slice(-60).reverse();
    const sig = `tl:${filterDrone || 'all'}:${recent.map((x) => x.id).join(',')}`;
    if (sig === lastTimelineSignature) return;
    lastTimelineSignature = sig;

    if (!recent.length) {
      container.innerHTML = '<div class="empty-feed">Awaiting mission events...</div>';
      return;
    }

    container.innerHTML = recent
      .map((evt) => {
        const sev = evt.severity || 'info';
        const cat = (evt.category || 'mission').toUpperCase();
        const tStr = `T+${formatDuration(evt.mission_time || 0)}`;
        const droneBadge = evt.drone_id
          ? `<span class="feed-drone" style="color:${fleetColor(droneIndexFromId(evt.drone_id))}">${escapeHtml(evt.drone_label || formatDroneId(evt.drone_id))}</span>`
          : '';
        return `
          <div class="feed-item sev-${sev}">
            <div class="feed-meta">
              <span class="feed-time">${tStr}</span>
              <span class="feed-cat cat-${evt.category || 'mission'}">${cat}</span>
              ${droneBadge}
            </div>
            <div class="feed-msg">${escapeHtml(evt.message)}</div>
          </div>`;
      })
      .join('');
  }

  return {
    renderLogs: render,
    invalidateLogs: () => {
      lastTimelineSignature = '';
      lastTechSignature = '';
      render();
    },
  };
}
