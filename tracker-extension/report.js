// report.js — loads stored history and renders daily/monthly reports

const COLORS = {
  red:    '#e05252',
  yellow: '#f5a623',
  blue:   '#52b0e0',
  green:  '#52e07c',
  purple: '#a371f7',
  muted:  'rgba(139,148,158,0.4)',
};

Chart.defaults.color = '#8b949e';
Chart.defaults.borderColor = '#30363d';

let allDayData   = {};  // { "day_2026-04-26": { ... } }
let currentRange = 7;
let charts       = {};

// ── Data loading ──────────────────────────────────────────────────────────────

function buildDayKeys(days) {
  const keys = [];
  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    keys.push('day_' + d.toISOString().slice(0, 10));
  }
  return keys;
}

function loadHistory(days, cb) {
  const keys = buildDayKeys(days);
  chrome.storage.local.get(keys, (result) => {
    allDayData = result;
    cb(keys.map(k => result[k]).filter(Boolean));
  });
}

// ── Aggregation helpers ───────────────────────────────────────────────────────

function aggregateDays(dayDataArr) {
  const total = dayDataArr.reduce((s, d) => s + (d.total || 0), 0);
  const blocked = dayDataArr.reduce((s, d) => s + (d.blocked || 0), 0);
  const cookieblocked = dayDataArr.reduce((s, d) => s + (d.cookieblocked || 0), 0);

  const allTrackers = {};
  const allSites = {};

  for (const day of dayDataArr) {
    for (const [domain, info] of Object.entries(day.trackers || {})) {
      if (!allTrackers[domain]) allTrackers[domain] = { count: 0, action: info.action, sites: new Set() };
      allTrackers[domain].count += info.count;
      (info.sites || []).forEach(s => allTrackers[domain].sites.add(s));
    }
    for (const [site, info] of Object.entries(day.sites || {})) {
      if (!allSites[site]) allSites[site] = { trackerCount: 0, trackers: new Set() };
      (info.trackers || []).forEach(t => allSites[site].trackers.add(t));
      allSites[site].trackerCount = allSites[site].trackers.size;
    }
  }

  return {
    total, blocked, cookieblocked,
    uniqueTrackers: Object.keys(allTrackers).length,
    uniqueSites: Object.keys(allSites).length,
    trackers: allTrackers,
    sites: allSites,
  };
}

// ── Chart helpers ─────────────────────────────────────────────────────────────

function destroyChart(id) {
  if (charts[id]) { charts[id].destroy(); delete charts[id]; }
}

function shortDate(dateStr) {
  // "2026-04-26" -> "Apr 26"
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// ── Daily page ────────────────────────────────────────────────────────────────

function renderDaily(days) {
  loadHistory(days, (dayDataArr) => {
    if (dayDataArr.length === 0) { showEmpty('page-daily'); return; }

    const agg = aggregateDays(dayDataArr);

    // KPIs
    document.getElementById('kpi-total').textContent   = agg.total.toLocaleString();
    document.getElementById('kpi-blocked').textContent  = agg.blocked.toLocaleString();
    document.getElementById('kpi-cookie').textContent   = agg.cookieblocked.toLocaleString();
    document.getElementById('kpi-unique').textContent   = agg.uniqueTrackers.toLocaleString();
    document.getElementById('kpi-sites').textContent    = agg.uniqueSites.toLocaleString();

    // Build ordered date array (oldest -> newest)
    const orderedKeys = buildDayKeys(days).reverse();
    const labels = orderedKeys.map(k => shortDate(k.replace('day_', '')));
    const blockedArr      = orderedKeys.map(k => (allDayData[k] || {}).blocked || 0);
    const cookieArr       = orderedKeys.map(k => (allDayData[k] || {}).cookieblocked || 0);

    // Daily stacked bar
    destroyChart('dailyChart');
    charts.dailyChart = new Chart(document.getElementById('dailyChart'), {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: 'Blocked', data: blockedArr, backgroundColor: COLORS.red, borderRadius: 3, stack: 'a' },
          { label: 'Cookie-Blocked', data: cookieArr, backgroundColor: COLORS.yellow, borderRadius: 3, stack: 'a' },
        ]
      },
      options: {
        responsive: true,
        plugins: {
          legend: { position: 'top', labels: { usePointStyle: true, pointStyleWidth: 8 } },
          tooltip: { mode: 'index' }
        },
        scales: {
          x: { grid: { display: false }, stacked: true },
          y: { grid: { color: '#30363d' }, stacked: true, beginAtZero: true }
        }
      }
    });

    // Action donut
    destroyChart('actionDonut');
    charts.actionDonut = new Chart(document.getElementById('actionDonut'), {
      type: 'doughnut',
      data: {
        labels: ['Blocked', 'Cookie-Blocked'],
        datasets: [{
          data: [agg.blocked, agg.cookieblocked],
          backgroundColor: [COLORS.red, COLORS.yellow],
          borderWidth: 2, borderColor: '#161b22',
        }]
      },
      options: {
        responsive: true, cutout: '65%',
        plugins: {
          legend: { position: 'bottom', labels: { usePointStyle: true } },
          tooltip: { callbacks: { label: ctx => ` ${ctx.raw} trackers` } }
        }
      }
    });

    // Busiest days bar
    const totalArr = orderedKeys.map(k => (allDayData[k] || {}).total || 0);
    const maxVal = Math.max(...totalArr);
    destroyChart('busiestBar');
    charts.busiestBar = new Chart(document.getElementById('busiestBar'), {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: 'Total trackers',
          data: totalArr,
          backgroundColor: totalArr.map(v => v === maxVal && maxVal > 0 ? COLORS.red : COLORS.blue),
          borderRadius: 4,
        }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false } },
          y: { grid: { color: '#30363d' }, beginAtZero: true }
        }
      }
    });
  });
}

// ── Monthly page ──────────────────────────────────────────────────────────────

function renderMonthly() {
  loadHistory(90, (dayDataArr) => {
    if (dayDataArr.length === 0) { showEmpty('page-monthly'); return; }

    // Group by month
    const months = {};
    for (const day of dayDataArr) {
      const m = day.date.slice(0, 7); // "2026-04"
      if (!months[m]) months[m] = { total: 0, blocked: 0, cookieblocked: 0, trackers: new Set(), sites: new Set() };
      months[m].total       += day.total || 0;
      months[m].blocked     += day.blocked || 0;
      months[m].cookieblocked += day.cookieblocked || 0;
      Object.keys(day.trackers || {}).forEach(t => months[m].trackers.add(t));
      Object.keys(day.sites    || {}).forEach(s => months[m].sites.add(s));
    }

    const sortedMonths = Object.keys(months).sort();
    const labels = sortedMonths.map(m => {
      const [y, mo] = m.split('-');
      return new Date(+y, +mo - 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    });

    // Monthly total chart
    destroyChart('monthlyChart');
    charts.monthlyChart = new Chart(document.getElementById('monthlyChart'), {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: 'Trackers flagged',
          data: sortedMonths.map(m => months[m].total),
          backgroundColor: COLORS.blue,
          borderRadius: 5,
        }]
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false } },
          y: { grid: { color: '#30363d' }, beginAtZero: true }
        }
      }
    });

    // Insights
    const latestMonth = sortedMonths[sortedMonths.length - 1];
    const prevMonth   = sortedMonths[sortedMonths.length - 2];
    const latest = months[latestMonth] || {};
    const prev   = months[prevMonth]   || {};
    const trend  = prev.total > 0
      ? Math.round(((latest.total - prev.total) / prev.total) * 100)
      : null;

    const insightsEl = document.getElementById('monthly-insights');
    insightsEl.innerHTML = `
      <div class="insight">
        <div class="insight-icon">📅</div>
        <div class="insight-title">This Month</div>
        <div class="insight-val" style="color:var(--red)">${(latest.total || 0).toLocaleString()}</div>
        <div class="insight-desc">trackers flagged so far</div>
      </div>
      <div class="insight">
        <div class="insight-icon">${trend !== null ? (trend > 0 ? '📈' : '📉') : '➖'}</div>
        <div class="insight-title">vs Last Month</div>
        <div class="insight-val" style="color:${trend > 0 ? 'var(--red)' : 'var(--green)'}">${trend !== null ? (trend > 0 ? '+' : '') + trend + '%' : 'N/A'}</div>
        <div class="insight-desc">${trend > 0 ? 'more trackers than last month' : trend < 0 ? 'fewer trackers than last month' : 'no previous data'}</div>
      </div>
      <div class="insight">
        <div class="insight-icon">🌐</div>
        <div class="insight-title">Sites Tracked On</div>
        <div class="insight-val" style="color:var(--blue)">${(latest.sites ? latest.sites.size : 0).toLocaleString()}</div>
        <div class="insight-desc">unique websites this month</div>
      </div>
    `;

    // Month compare chart
    destroyChart('monthCompareChart');
    charts.monthCompareChart = new Chart(document.getElementById('monthCompareChart'), {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: 'Blocked',       data: sortedMonths.map(m => months[m].blocked),       backgroundColor: COLORS.red,    borderRadius: 3, stack: 'a' },
          { label: 'Cookie-Blocked', data: sortedMonths.map(m => months[m].cookieblocked), backgroundColor: COLORS.yellow, borderRadius: 3, stack: 'a' },
        ]
      },
      options: {
        responsive: true,
        plugins: {
          legend: { position: 'top', labels: { usePointStyle: true, pointStyleWidth: 8 } },
          tooltip: { mode: 'index' }
        },
        scales: {
          x: { grid: { display: false }, stacked: true },
          y: { grid: { color: '#30363d' }, stacked: true, beginAtZero: true }
        }
      }
    });
  });
}

// ── Top Trackers page ─────────────────────────────────────────────────────────

function renderTopTrackers() {
  loadHistory(90, (dayDataArr) => {
    const tbody = document.getElementById('trackerTable');
    if (dayDataArr.length === 0) { tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:32px">No data yet. Browse some websites first.</td></tr>'; return; }

    const agg = aggregateDays(dayDataArr);
    const sorted = Object.entries(agg.trackers)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 50);

    const maxCount = sorted[0]?.[1]?.count || 1;

    tbody.innerHTML = sorted.map(([domain, info], i) => {
      const sites = [...info.sites].slice(0, 3).join(', ') + (info.sites.size > 3 ? ` +${info.sites.size - 3} more` : '');
      const pct = (info.count / maxCount) * 100;
      const color = info.action === 'block' ? COLORS.red : COLORS.yellow;
      return `
        <tr>
          <td style="color:var(--muted);width:32px">${i + 1}</td>
          <td style="font-family:'SF Mono',monospace;font-size:12px;color:#52b0e0">${domain}</td>
          <td>
            <div class="bar-wrap">
              <div class="bar-bg"><div class="bar-fill" style="width:${pct.toFixed(0)}%;background:${color}"></div></div>
              <strong>${info.count}</strong>
            </div>
          </td>
          <td style="font-size:11px;color:var(--muted)">${sites || '—'}</td>
          <td><span class="pill ${info.action}">${info.action === 'block' ? 'Blocked' : 'Cookie'}</span></td>
        </tr>`;
    }).join('');
  });
}

// ── Worst Sites page ──────────────────────────────────────────────────────────

function renderWorstSites() {
  loadHistory(90, (dayDataArr) => {
    const tbody = document.getElementById('sitesTable');
    if (dayDataArr.length === 0) { tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:32px">No data yet. Browse some websites first.</td></tr>'; return; }

    const agg = aggregateDays(dayDataArr);
    const sorted = Object.entries(agg.sites)
      .sort((a, b) => b[1].trackerCount - a[1].trackerCount)
      .slice(0, 50);

    const maxCount = sorted[0]?.[1]?.trackerCount || 1;

    tbody.innerHTML = sorted.map(([site, info], i) => {
      const trackers = [...info.trackers].slice(0, 3).join(', ') + (info.trackers.size > 3 ? ` +${info.trackers.size - 3}` : '');
      const pct = (info.trackerCount / maxCount) * 100;
      const color = info.trackerCount > 5 ? COLORS.red : info.trackerCount > 2 ? COLORS.yellow : COLORS.blue;
      return `
        <tr>
          <td style="color:var(--muted);width:32px">${i + 1}</td>
          <td style="font-weight:600">${site}</td>
          <td><strong style="color:${color}">${info.trackerCount}</strong></td>
          <td style="font-size:11px;color:var(--muted);font-family:monospace">${trackers || '—'}</td>
          <td>
            <div class="bar-bg" style="width:80px"><div class="bar-fill" style="width:${pct.toFixed(0)}%;background:${color}"></div></div>
          </td>
        </tr>`;
    }).join('');
  });
}

// ── Empty state ───────────────────────────────────────────────────────────────

function showEmpty(pageId) {
  const page = document.getElementById(pageId);
  page.innerHTML = `
    <div class="empty-state">
      <div class="icon">🦡</div>
      <h2>No tracking data yet</h2>
      <p>Browse some websites with this extension active.<br>Your daily and monthly reports will appear here automatically.</p>
    </div>`;
}

// ── Navigation ────────────────────────────────────────────────────────────────

const pageRenderers = {
  daily:    () => renderDaily(currentRange),
  monthly:  renderMonthly,
  trackers: renderTopTrackers,
  sites:    renderWorstSites,
};

document.querySelectorAll('.nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    const pageId = tab.dataset.page;
    document.getElementById('page-' + pageId).classList.add('active');
    pageRenderers[pageId]?.();
  });
});

document.querySelectorAll('.range-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentRange = parseInt(btn.dataset.days);
    renderDaily(currentRange);
  });
});

document.getElementById('clearBtn').addEventListener('click', () => {
  if (confirm('Clear all tracking history? This cannot be undone.')) {
    chrome.storage.local.clear(() => {
      renderDaily(currentRange);
    });
  }
});

// ── Init ──────────────────────────────────────────────────────────────────────
renderDaily(currentRange);
