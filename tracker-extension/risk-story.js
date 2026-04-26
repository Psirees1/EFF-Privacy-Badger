// risk-story.js — narrative tracker story page

const FLASK_BASE = 'http://localhost:5001';

let stories    = {};  // tracker-stories.json
let sitemap    = {};  // sitemap.json — local EFF tracker relationships
let siteDomain = '';  // hoisted so all render fns can read it

// ── Story lookup ──────────────────────────────────────────────────────────────
function findStory(domain) {
  if (typeof domain !== 'string') return null;
  const d = domain.toLowerCase();
  let best = null, bestLen = 0;
  for (const key of Object.keys(stories)) {
    if (d.includes(key) && key.length > bestLen) { best = key; bestLen = key.length; }
  }
  return best ? stories[best] : null;
}

// ── Data fetching ─────────────────────────────────────────────────────────────

async function fetchApiData(domain) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${FLASK_BASE}/api/site/${encodeURIComponent(domain)}`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

async function fetchApiStats() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${FLASK_BASE}/api/stats`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

function fetchPersonalData(domain) {
  return new Promise(resolve => {
    const empty = { totalDays: 0, trackers: {}, days: [] };
    chrome.runtime.sendMessage({ type: 'GET_SITE_HISTORY', domain }, (res) => {
      if (chrome.runtime.lastError) { resolve(empty); return; }
      resolve(res?.history || empty);
    });
  });
}

// Fetch live trackers detected in the current tab this session
function fetchTabData(tabId) {
  return new Promise(resolve => {
    if (!tabId) { resolve([]); return; }
    chrome.runtime.sendMessage({ type: 'GET_TAB_DATA', tabId }, (res) => {
      if (chrome.runtime.lastError) { resolve([]); return; }
      resolve(res?.trackers || []);
    });
  });
}

async function loadStories() {
  try {
    const res = await fetch(chrome.runtime.getURL('data/tracker-stories.json'));
    return await res.json();
  } catch { return {}; }
}

async function loadSitemap() {
  try {
    const res = await fetch(chrome.runtime.getURL('data/sitemap.json'));
    return await res.json();
  } catch { return {}; }
}

// ── Merge all data sources ────────────────────────────────────────────────────
// Priority (highest → lowest): EFF DB  >  personal history  >  live session  >  sitemap
function mergeTrackers(apiData, personalData, tabTrackers, sitemapTrackers) {
  const map = {};

  // Source 1: EFF SQLite scan database
  if (apiData?.found && apiData.trackers) {
    for (const t of apiData.trackers) {
      map[t.base] = {
        domain: t.base,
        seenInScans: t.seen_in_scans,
        totalScans: apiData.total_scans,
        types: t.types,
        firstSeen: t.first_seen ? t.first_seen.slice(0, 10) : null,
        lastSeen:  t.last_seen  ? t.last_seen.slice(0, 10)  : null,
        personalAction: null,
        personalCount: 0,
        liveDetected: false,
        source: 'eff',
      };
    }
  }

  // Source 2: user's stored browsing history (days of extension use)
  for (const [domain, info] of Object.entries(personalData.trackers || {})) {
    if (map[domain]) {
      map[domain].personalAction = info.action;
      map[domain].personalCount  = info.count;
      map[domain].source = 'both';
    } else {
      map[domain] = {
        domain, seenInScans: null, totalScans: null, types: null,
        firstSeen: null, lastSeen: null,
        personalAction: info.action, personalCount: info.count,
        liveDetected: false, source: 'personal',
      };
    }
  }

  // Source 3: trackers detected live in the current tab session
  for (const t of tabTrackers) {
    if (map[t.domain]) {
      map[t.domain].liveDetected = true;
      if (!map[t.domain].personalAction) map[t.domain].personalAction = t.action;
      if (map[t.domain].source === 'eff') map[t.domain].source = 'both';
    } else {
      map[t.domain] = {
        domain: t.domain, seenInScans: null, totalScans: null,
        types: t.type || null, firstSeen: null, lastSeen: null,
        personalAction: t.action, personalCount: 0,
        liveDetected: true, source: 'live',
      };
    }
  }

  // Source 4: EFF sitemap — static known tracker relationships (fallback)
  for (const t of sitemapTrackers) {
    if (!map[t.domain]) {
      map[t.domain] = {
        domain: t.domain, seenInScans: null, totalScans: null, types: null,
        firstSeen: null, lastSeen: null,
        personalAction: t.action, personalCount: 0,
        liveDetected: false, source: 'sitemap',
      };
    } else if (!map[t.domain].personalAction) {
      map[t.domain].personalAction = t.action;
    }
  }

  return Object.values(map);
}

// ── Global impact counter ─────────────────────────────────────────────────────
// Source: tracker-stories.json cites Google processes 40,000 tracking req/sec
// = 2,400,000 unique user-profile exposures per minute from Google alone.
// Total RTB ecosystem (TTD: 12M bid req/sec, Meta, Amazon…) is ~200× higher,
// but we show the conservative, directly-cited Google figure.
const GOOGLE_TRACK_PER_SEC  = 40000;
const RTB_TOTAL_PER_SEC     = 8300000; // ~500M/min across all exchanges (industry estimate)

function startGlobalCounter() {
  const el = document.getElementById('globalImpactStrip');
  if (!el) return;

  const pageOpenTime = Date.now();

  el.innerHTML = `
    <div class="gi-strip">
      <div class="gi-eyebrow">⚡ Global tracking happening right now — while you read this</div>
      <div class="gi-counter-wrap">
        <div class="gi-number" id="giNumber">0</div>
        <div class="gi-unit">people's data<br>exposed since you opened this page</div>
      </div>
      <div class="gi-sub">
        <strong>2,400,000+ per minute</strong> from Google's network alone —
        your browsing profile is auctioned to advertisers in under 100ms per page load.
      </div>
      <div class="gi-rate-row">
        <div class="gi-rate-pill">Google: <span>40,000/sec</span></div>
        <div class="gi-rate-pill">RTB total: <span>~8.3M/sec</span></div>
        <div class="gi-rate-pill">Per page load: <span>~747 companies receive your profile</span></div>
      </div>
    </div>`;

  const numEl = document.getElementById('giNumber');
  if (!numEl) return;

  function tick() {
    const elapsed = (Date.now() - pageOpenTime) / 1000;
    const count   = Math.floor(elapsed * GOOGLE_TRACK_PER_SEC);
    numEl.textContent = count.toLocaleString();
  }

  tick();
  setInterval(tick, 100); // refresh 10× per second — smooth but cheap
}

// ── Render helpers ────────────────────────────────────────────────────────────

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

function severityLabel(s) {
  return { critical: '⚠️ Critical', high: '🔴 High Risk', medium: '🟡 Medium', low: '🟢 Low' }[s] || '⬜ Unknown';
}

function actionLabel(action) {
  if (action === 'block')       return '<span class="action-badge-card block" title="EFF Privacy Badger classifies this as a tracker that should be fully blocked">EFF: Block</span>';
  if (action === 'cookieblock') return '<span class="action-badge-card cookieblock" title="EFF Privacy Badger classifies this as a tracker whose cookies should be stripped">EFF: Cookie-Strip</span>';
  return '';
}

function genericStory(domain) {
  const d = domain.toLowerCase();
  if (d.includes('analytics') || d.includes('metric') || d.includes('stat') || d.includes('insight')) {
    return 'This analytics domain records your activity — pages visited, time on page, and interactions — and reports it to a third-party provider you did not choose. That data leaves this site and enters someone else\'s system.';
  }
  if (d.includes('pixel') || d.includes('tag') || d.includes('beacon') || d.includes('track')) {
    return 'This tracking pixel fires invisibly when you load the page, logging your visit and device details to a remote server. Even if you never clicked anything, your presence was recorded.';
  }
  if (d.includes('ad') || d.includes('ads') || d.includes('adserv') || d.includes('click') || d.includes('rtb') || d.includes('bid')) {
    return 'This advertising domain loads to participate in a real-time bidding auction. In the 100 milliseconds it takes the page to load, your behavioral profile is broadcast to hundreds of ad buyers. Even bidders who lose the auction receive your data.';
  }
  if (d.includes('cdn') || d.includes('sync') || d.includes('match')) {
    return 'This domain performs cross-site identity syncing — sharing user identifiers between advertising platforms so that different ad networks can recognize you as the same person across unrelated websites.';
  }
  return 'This domain was flagged by Privacy Badger for cross-site tracking behavior: it was observed loading silently on multiple unrelated websites, which is the primary signal that a domain is tracking users across the web rather than serving content.';
}

function renderHero(domain, apiData, personalData, dbStats, tabTrackers) {
  const effCount      = apiData?.found ? apiData.trackers.length : 0;
  const personalCount = Object.keys(personalData.trackers || {}).length;
  const liveCount     = tabTrackers.length;
  const displayCount  = effCount || personalCount || liveCount || '?';
  const totalScans    = apiData?.total_scans || 0;
  const dbTotal       = dbStats?.total_scans || null;

  document.getElementById('navSite').textContent = domain;
  document.getElementById('heroSection').innerHTML = `
    <div class="hero-label">Privacy Report</div>
    <div class="hero-title">When you visited <span>${domain}</span>…</div>
    <div class="hero-sub">Here is who was watching, what they collected, and where your data went.</div>
    <div class="hero-stats">
      <div class="hero-stat red">
        <div class="stat-val">${displayCount}</div>
        <div class="stat-label">Trackers Found</div>
        <div class="stat-sub">${effCount ? 'from EFF scan database' : liveCount ? 'detected this session' : 'in extension history'}</div>
      </div>
      <div class="hero-stat blue">
        <div class="stat-val">${totalScans > 0 ? totalScans.toLocaleString() : (liveCount || personalData.totalDays || 0)}</div>
        <div class="stat-label">${totalScans > 0 ? 'EFF Scans' : liveCount ? 'Live Detections' : 'Days Visited'}</div>
        <div class="stat-sub">${totalScans > 0 ? 'this site scanned' : 'tracked by extension'}</div>
      </div>
      <div class="hero-stat green">
        <div class="stat-val">${dbTotal ? dbTotal.toLocaleString() : '—'}</div>
        <div class="stat-label">Total DB Scans</div>
        <div class="stat-sub">in EFF database</div>
      </div>
    </div>`;
}

function renderDbBanner(apiData, dbStats) {
  const el = document.getElementById('dbBanner');
  if (!dbStats) {
    el.innerHTML = `<div class="db-banner disconnected">
      ⚠️ <strong>EFF database offline.</strong> Showing extension history and local tracker data only. Start Flask at <code>localhost:5001</code> for full scan history.
    </div>`;
  } else if (!apiData?.found) {
    el.innerHTML = `<div class="db-banner not-found">
      ℹ️ <strong>${apiData?.domain || 'This site'} not in EFF scan corpus.</strong>
      EFF's ${dbStats?.total_sites?.toLocaleString() || ''} scanned sites don't include this domain. Showing extension data.
    </div>`;
  } else {
    el.innerHTML = `<div class="db-banner connected">
      ✓ <strong>EFF database connected</strong> — ${dbStats.total_scans?.toLocaleString()} scans across ${dbStats.total_sites?.toLocaleString()} sites, ${dbStats.date_from} to ${dbStats.date_to}.
    </div>`;
  }
}

function renderTrackerCard(tracker, story) {
  const sev     = story?.severity || 'medium';
  const company = story?.company  || '';
  const parent  = story?.parent   || '';

  const collectsHtml = story?.collects?.length
    ? `<div class="card-section-label">📋 What it captures from you</div>
       <div class="collects-list">${story.collects.map(c => `<span class="collect-chip">${c}</span>`).join('')}</div>`
    : '';

  const soldToHtml = story?.sold_to?.length
    ? `<div class="card-section-label">💰 Your data is sold to</div>
       <div class="sold-to-list">${story.sold_to.map(s => `<span class="sold-chip">${s}</span>`).join('')}</div>`
    : '';

  const realHarmHtml = story?.real_harm
    ? `<div class="real-harm-box"><strong>⚠️ Real-world impact:</strong> ${story.real_harm}</div>`
    : '';

  const scaleHtml = story?.scale
    ? `<div class="card-section-label">📡 Scale</div><div style="font-size:12px;color:var(--muted)">${story.scale}</div>`
    : '';

  const dbStatsHtml = (tracker.seenInScans != null || tracker.firstSeen || tracker.types)
    ? `<div class="db-stats-row">
        ${tracker.seenInScans != null ? `<div class="db-stat"><strong>${tracker.seenInScans.toLocaleString()}</strong>/${tracker.totalScans?.toLocaleString()} scans</div>` : ''}
        ${tracker.firstSeen ? `<div class="db-stat"><strong>First seen</strong> ${tracker.firstSeen}</div>` : ''}
        ${tracker.lastSeen  ? `<div class="db-stat"><strong>Last seen</strong>  ${tracker.lastSeen}</div>`  : ''}
        ${tracker.types     ? `<div class="db-stat"><strong>Type</strong> ${tracker.types}</div>` : ''}
       </div>`
    : '';

  const storyText = story?.story
    ? `<div class="card-story">${story.story}</div>`
    : `<div class="generic-story">${genericStory(tracker.domain)}</div>`;

  const personalBadge = tracker.personalAction ? actionLabel(tracker.personalAction) : '';

  const livePill = tracker.liveDetected ? `<span class="type-badge live">🔴 Live</span>` : '';
  const sourcePill = tracker.source === 'both'     ? `<span class="type-badge">EFF + Extension</span>`
                   : tracker.source === 'eff'      ? `<span class="type-badge">EFF Database</span>`
                   : tracker.source === 'personal' ? `<span class="type-badge">Extension History</span>`
                   : tracker.source === 'sitemap'  ? `<span class="type-badge">EFF Sitemap</span>`
                   : ''; // 'live' already shown via livePill

  return `
    <div class="tracker-card">
      <div class="card-header">
        <div class="severity-bar ${sev}"></div>
        <div class="card-header-info">
          <div class="card-domain">${tracker.domain}</div>
          <div class="card-company">${company}${parent && parent !== company ? ` · ${parent}` : ''}</div>
        </div>
        <div class="card-badges">
          <span class="severity-badge ${sev}">${severityLabel(sev)}</span>
          ${story?.type ? `<span class="type-badge">${story.type}</span>` : ''}
          ${livePill}
          ${sourcePill}
          ${personalBadge}
        </div>
      </div>
      <div class="card-body">
        ${story?.tagline ? `<div class="card-tagline">"${story.tagline}"</div>` : ''}
        ${storyText}
        ${collectsHtml}
        ${soldToHtml}
        ${realHarmHtml}
        ${scaleHtml}
        ${dbStatsHtml}
      </div>
    </div>`;
}

function renderTrackerCards(trackers) {
  const sectionTitle = document.getElementById('trackersSectionTitle');
  const container    = document.getElementById('trackerCards');

  if (trackers.length === 0) {
    sectionTitle.textContent = 'No Trackers Found';
    container.innerHTML = `
      <div class="no-data">
        <div class="icon">🟢</div>
        <h3>No trackers detected for this site</h3>
        <p>This site was not found in EFF's tracker database or the extension's local sitemap, and no trackers were detected in the current session.<br><br>This site may be genuinely privacy-respecting, or it may not yet be in Privacy Badger's dataset.</p>
      </div>`;
    return;
  }

  trackers.sort((a, b) => {
    const sa = findStory(a.domain);
    const sb = findStory(b.domain);
    // live-detected trackers bubble to top within their severity group
    const oa = sa ? (SEVERITY_ORDER[sa.severity] ?? 4) : (a.liveDetected ? 2.5 : 5);
    const ob = sb ? (SEVERITY_ORDER[sb.severity] ?? 4) : (b.liveDetected ? 2.5 : 5);
    if (oa !== ob) return oa - ob;
    // secondary: EFF scan count, then live, then anything
    if (b.seenInScans !== a.seenInScans) return (b.seenInScans || 0) - (a.seenInScans || 0);
    if (a.liveDetected !== b.liveDetected) return a.liveDetected ? -1 : 1;
    return 0;
  });

  sectionTitle.textContent = `${trackers.length} Tracker${trackers.length !== 1 ? 's' : ''} Found on ${siteDomain}`;
  container.innerHTML = trackers.map(t => renderTrackerCard(t, findStory(t.domain))).join('');
}

function renderChart(apiData) {
  const section = document.getElementById('chartSection');
  if (!apiData?.found || !apiData.monthly?.length) return;

  section.style.display = 'block';
  document.getElementById('chartSub').textContent =
    `Unique trackers per month across ${apiData.total_scans.toLocaleString()} EFF scans of ${apiData.domain}`;

  const ctx = document.getElementById('trendChart').getContext('2d');
  new Chart(ctx, {
    type: 'bar',
    data: {
      labels: apiData.monthly.map(m => m.month),
      datasets: [
        {
          label: 'Unique Trackers',
          data: apiData.monthly.map(m => m.tracker_count),
          backgroundColor: 'rgba(224,82,82,0.6)',
          borderColor: '#e05252',
          borderWidth: 1,
          yAxisID: 'y',
        },
        {
          label: 'Scans That Month',
          data: apiData.monthly.map(m => m.scan_count),
          type: 'line',
          borderColor: '#52b0e0',
          backgroundColor: 'rgba(82,176,224,0.1)',
          borderWidth: 2,
          pointRadius: 2,
          tension: 0.3,
          fill: false,
          yAxisID: 'y2',
        },
      ],
    },
    options: {
      responsive: true,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#8b949e', font: { size: 11 } } },
        tooltip: { backgroundColor: '#161b22', borderColor: '#30363d', borderWidth: 1, titleColor: '#e6edf3', bodyColor: '#8b949e' },
      },
      scales: {
        x:  { ticks: { color: '#8b949e', maxRotation: 45, font: { size: 10 } }, grid: { color: 'rgba(48,54,61,0.5)' } },
        y:  { ticks: { color: '#e05252', font: { size: 10 } }, grid: { color: 'rgba(48,54,61,0.3)' }, title: { display: true, text: 'Trackers', color: '#e05252', font: { size: 10 } } },
        y2: { position: 'right', ticks: { color: '#52b0e0', font: { size: 10 } }, grid: { display: false }, title: { display: true, text: 'Scans', color: '#52b0e0', font: { size: 10 } } },
      },
    },
  });
}

function renderSummary(trackers, personalData) {
  const blocked      = trackers.filter(t => t.personalAction === 'block').length;
  const cookieBlocked = trackers.filter(t => t.personalAction === 'cookieblock').length;
  const liveCount    = trackers.filter(t => t.liveDetected).length;

  if (!blocked && !cookieBlocked && !liveCount) return;

  document.getElementById('summarySection').innerHTML = `
    <div class="section-title">What Privacy Badger Did For You</div>
    <div class="summary-grid">
      <div class="sum-card">
        <div class="sum-val" style="color:var(--red)">${blocked}</div>
        <div class="sum-label">Fully Blocked</div>
      </div>
      <div class="sum-card">
        <div class="sum-val" style="color:var(--yellow)">${cookieBlocked}</div>
        <div class="sum-label">Cookie-Blocked</div>
      </div>
      <div class="sum-card">
        <div class="sum-val" style="color:var(--green)">${liveCount || personalData.totalDays || 0}</div>
        <div class="sum-label">${liveCount ? 'Live This Session' : 'Days Visited'}</div>
      </div>
    </div>`;
}

// ── Init ──────────────────────────────────────────────────────────────────────

async function init() {
  const params  = new URLSearchParams(location.search);
  siteDomain    = params.get('site') || 'unknown';
  const tabId   = parseInt(params.get('tabId') || '0', 10);
  document.title = `Tracking Story — ${siteDomain}`;

  const progress = document.getElementById('loadProgress');
  progress.textContent = 'Loading tracker intelligence…';

  // Load local assets in parallel (fast, no network)
  [stories, sitemap] = await Promise.all([loadStories(), loadSitemap()]);

  // Sitemap lookup — try exact domain and www. variant
  const sitemapTrackers = sitemap[siteDomain] || sitemap['www.' + siteDomain] || [];

  progress.textContent = 'Querying EFF scan database…';

  // All remote/async data fetches in parallel
  const [apiData, dbStats, personalData, tabTrackers] = await Promise.all([
    fetchApiData(siteDomain),
    fetchApiStats(),
    fetchPersonalData(siteDomain),
    fetchTabData(tabId),
  ]);

  progress.textContent = 'Building your story…';

  const trackers = mergeTrackers(apiData, personalData, tabTrackers, sitemapTrackers);

  renderHero(siteDomain, apiData, personalData, dbStats, tabTrackers);
  renderDbBanner(apiData, dbStats);
  renderTrackerCards(trackers);
  renderChart(apiData);
  renderSummary(trackers, personalData);

  document.getElementById('loading').style.display = 'none';
  document.getElementById('content').style.display = 'block';

  startGlobalCounter();
}

init();
