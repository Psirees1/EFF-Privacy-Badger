// history-check.js — loads browsing history, cross-references blocklist + sitemap, renders audit

let blocklist = {};
let sitemap   = {};
let trackerStories = {};  // from tracker-stories.json
let allResults = [];      // all analysed domains
let filtered   = [];      // after filter + search
let currentFilter = 'all';
let currentSort   = 'risk';
let currentPage   = 1;
const PER_PAGE    = 50;
let whoRendered = false;     // lazy render guard
let protectRendered = false; // lazy render guard
let doneActions = new Set(); // persisted in chrome.storage.local

// ── Risk levels ───────────────────────────────────────────────────────────────
// danger  = you directly visited a known tracker domain
// warning = site has 3+ known block-level trackers embedded
// caution = site has 1-2 trackers or only cookieblock-level
// safe    = no known trackers found

const RISK_ORDER = { danger: 0, warning: 1, caution: 2, safe: 3 };

// ── Known company names ───────────────────────────────────────────────────────
const COMPANY_MAP = {
  'doubleclick':        'Google Ads',
  'google-analytics':   'Google Analytics',
  'googlesyndication':  'Google Ads',
  'googletagmanager':   'Google Tag Manager',
  'googleadservices':   'Google Ads',
  'facebook':           'Meta/Facebook',
  'fbcdn':              'Meta/Facebook',
  'amazon-adsystem':    'Amazon Ads',
  'adobe':              'Adobe Analytics',
  'omtrdc':             'Adobe Analytics',
  'demdex':             'Adobe Audience',
  'scorecardresearch':  'Nielsen',
  'criteo':             'Criteo',
  'taboola':            'Taboola',
  'outbrain':           'Outbrain',
  'pubmatic':           'PubMatic',
  'rubiconproject':     'Rubicon/Magnite',
  'appnexus':           'Xandr/AppNexus',
  'thetradedesk':       'The Trade Desk',
  'adsrvr':             'The Trade Desk',
  'quantserve':         'Quantcast',
  'yandex':             'Yandex',
  'tiktok':             'TikTok',
  'twitter':            'X/Twitter',
  'twimg':              'X/Twitter',
  'microsoft':          'Microsoft',
  'oracleinfinity':     'Oracle',
};

function getCompany(domain) {
  const d = domain.toLowerCase();
  for (const [key, name] of Object.entries(COMPANY_MAP)) {
    if (d.includes(key)) return name;
  }
  return null;
}

// ── Reason builder ────────────────────────────────────────────────────────────
function buildReason(result) {
  switch (result.risk) {
    case 'danger':
      return `<strong>⚠️ You visited this domain directly.</strong> This domain is classified as a tracker — it exists to follow users across websites, not serve content. It was seen loading silently on multiple unrelated sites before you visited it. Visiting it directly may have set tracking cookies or triggered fingerprinting.`;

    case 'warning': {
      const companies = [...new Set(
        result.trackers.filter(t => t.action === 'block').map(t => getCompany(t.domain)).filter(Boolean)
      )].slice(0, 4).join(', ');
      const count = result.trackers.filter(t => t.action === 'block').length;
      return `<strong>${count} tracking ${count === 1 ? 'script' : 'scripts'} detected on this site.</strong> ${companies ? `Operated by: ${companies}.` : ''} These load silently when you visit and report your activity back to ad networks. They can record what articles you read, what you click, and build a profile of your interests.`;
    }

    case 'caution': {
      const all = result.trackers.length;
      const cookie = result.trackers.filter(t => t.action === 'cookieblock').length;
      if (cookie > 0) {
        return `<strong>${all} third-party ${all === 1 ? 'domain' : 'domains'} found, including ${cookie} cookie-level tracker${cookie > 1 ? 's' : ''}.</strong> Cookie-level trackers are partially limited by Privacy Badger — their cookies are stripped but the request still fires, so they can log your IP and visit timestamp.`;
      }
      return `<strong>${all} third-party ${all === 1 ? 'tracker' : 'trackers'} found with limited impact.</strong> These have low-severity tracking behaviour but are still third-party domains loading on this site without your explicit consent.`;
    }

    case 'safe':
      return `<strong>✅ No known trackers found.</strong> This site was not found in Privacy Badger's tracker database. It may still use first-party analytics, but no cross-site tracking domains were detected here.`;
  }
}

// ── Analyse a single domain ───────────────────────────────────────────────────
function analyseDomain(domain, visitCount) {
  const clean = domain.replace(/^www\./, '');

  // Check 1: is this domain itself a tracker?
  if (blocklist[clean]) {
    const action = blocklist[clean].action;
    if (action === 'block' || action === 'cookieblock') {
      return {
        domain,
        risk: 'danger',
        trackers: [],
        ownAction: action,
        visitCount,
        reason: null,
      };
    }
  }

  // Check 2: does the sitemap know what trackers load on this site?
  const known = sitemap[clean] || sitemap['www.' + clean] || [];
  const trackers = known.filter(t => t.action === 'block' || t.action === 'cookieblock');

  if (trackers.length === 0) {
    return { domain, risk: 'safe', trackers: [], visitCount, reason: null };
  }

  const blockCount  = trackers.filter(t => t.action === 'block').length;
  const risk = blockCount >= 3 ? 'warning' : 'caution';

  return { domain, risk, trackers, visitCount, reason: null };
}

// ── Load data & history ───────────────────────────────────────────────────────
async function loadData() {
  setProgress('Loading tracker blocklist…');
  const [blRes, smRes, stRes] = await Promise.all([
    fetch(chrome.runtime.getURL('data/blocklist.json')),
    fetch(chrome.runtime.getURL('data/sitemap.json')),
    fetch(chrome.runtime.getURL('data/tracker-stories.json')),
  ]);
  blocklist      = await blRes.json();
  sitemap        = await smRes.json();
  trackerStories = await stRes.json();

  setProgress('Reading your browsing history…');
  const historyItems = await chrome.history.search({
    text: '',
    startTime: 0,
    maxResults: 100000,
  });

  setProgress(`Analysing ${historyItems.length.toLocaleString()} history entries…`);

  // Aggregate visit counts per domain
  const domainVisits = {};
  for (const item of historyItems) {
    try {
      const host = new URL(item.url).hostname.replace(/^www\./, '');
      if (!host || host.includes(' ') || host.length < 3) continue;
      if (!domainVisits[host]) domainVisits[host] = 0;
      domainVisits[host] += item.visitCount || 1;
    } catch { /* skip malformed URLs */ }
  }

  setProgress(`Cross-referencing ${Object.keys(domainVisits).length.toLocaleString()} unique domains…`);

  // Analyse each unique domain
  allResults = Object.entries(domainVisits)
    .map(([domain, visits]) => analyseDomain(domain, visits))
    .filter(r => r !== null);

  renderResults();
}

// ── Render ────────────────────────────────────────────────────────────────────
function renderResults() {
  document.getElementById('loadingState').style.display  = 'none';
  document.getElementById('resultsSection').style.display = 'block';
  document.getElementById('filterBar').style.display      = 'flex';
  document.getElementById('viewToggle').style.display     = 'flex';

  applyFilterSort();
  renderSummary();
  renderFilterCounts();
  renderTable();
}

function applyFilterSort() {
  const search = document.getElementById('searchInput').value.toLowerCase();

  filtered = allResults.filter(r => {
    if (currentFilter !== 'all' && r.risk !== currentFilter) return false;
    if (search && !r.domain.includes(search)) return false;
    return true;
  });

  filtered.sort((a, b) => {
    switch (currentSort) {
      case 'risk':     return RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || b.visitCount - a.visitCount;
      case 'visits':   return b.visitCount - a.visitCount;
      case 'trackers': return b.trackers.length - a.trackers.length;
      case 'alpha':    return a.domain.localeCompare(b.domain);
    }
  });

  currentPage = 1;
  renderTable();
  renderPagination();
}

function renderSummary() {
  const counts = { danger: 0, warning: 0, caution: 0, safe: 0 };
  for (const r of allResults) counts[r.risk]++;

  const total = allResults.length;
  const maxVisits = Math.max(...allResults.map(r => r.visitCount));

  document.getElementById('summaryRow').innerHTML = `
    <div class="summary-card" data-filter="all">
      <div class="sc-val blue">${total.toLocaleString()}</div>
      <div class="sc-label">Total Sites Visited</div>
      <div class="sc-sub">All time</div>
    </div>
    <div class="summary-card" data-filter="danger">
      <div class="sc-val red">${counts.danger.toLocaleString()}</div>
      <div class="sc-label">🔴 Direct Trackers</div>
      <div class="sc-sub">You visited tracker domains</div>
    </div>
    <div class="summary-card" data-filter="warning">
      <div class="sc-val yellow">${counts.warning.toLocaleString()}</div>
      <div class="sc-label">🟡 High Risk Sites</div>
      <div class="sc-sub">3+ trackers embedded</div>
    </div>
    <div class="summary-card" data-filter="caution">
      <div class="sc-val orange">${counts.caution.toLocaleString()}</div>
      <div class="sc-label">🟠 Caution</div>
      <div class="sc-sub">1–2 trackers embedded</div>
    </div>
    <div class="summary-card" data-filter="safe">
      <div class="sc-val green">${counts.safe.toLocaleString()}</div>
      <div class="sc-label">🟢 Safe</div>
      <div class="sc-sub">No known trackers</div>
    </div>
  `;

  // Summary card click = filter
  document.querySelectorAll('.summary-card').forEach(card => {
    card.addEventListener('click', () => {
      currentFilter = card.dataset.filter;
      applyFilterSort();
      renderFilterCounts();
      document.querySelectorAll('.summary-card').forEach(c => {
        c.className = 'summary-card';
        if (c.dataset.filter === currentFilter) c.classList.add('selected-' + currentFilter);
      });
    });
  });
}

function renderFilterCounts() {
  const counts = { all: allResults.length, danger: 0, warning: 0, caution: 0, safe: 0 };
  for (const r of allResults) counts[r.risk]++;

  document.getElementById('cnt-all').textContent     = counts.all;
  document.getElementById('cnt-danger').textContent  = counts.danger;
  document.getElementById('cnt-warning').textContent = counts.warning;
  document.getElementById('cnt-caution').textContent = counts.caution;
  document.getElementById('cnt-safe').textContent    = counts.safe;
}

function renderTable() {
  const start = (currentPage - 1) * PER_PAGE;
  const page  = filtered.slice(start, start + PER_PAGE);
  const maxVisits = Math.max(...filtered.map(r => r.visitCount), 1);
  const tbody = document.getElementById('resultsBody');

  if (page.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:40px;color:var(--muted)">No matching sites found.</td></tr>`;
    return;
  }

  tbody.innerHTML = page.map(r => {
    const reason = buildReason(r);
    const visitPct = (r.visitCount / maxVisits) * 100;

    // tracker chips
    const chips = r.trackers.slice(0, 6).map(t =>
      `<span class="warn-chip ${t.action}" title="${t.action}">${t.domain}</span>`
    ).join('') + (r.trackers.length > 6 ? `<span class="warn-chip">+${r.trackers.length - 6} more</span>` : '');

    // direct tracker badge
    const ownActionChip = r.ownAction
      ? `<div style="margin-top:6px"><span class="warn-chip ${r.ownAction}">This domain → ${r.ownAction}</span></div>`
      : '';

    return `
      <tr>
        <td class="domain-cell">
          ${r.domain}
          <div class="domain-sub">${r.risk === 'danger' ? '⚠️ This IS a tracker domain' : r.trackers.length > 0 ? `${r.trackers.length} tracker${r.trackers.length > 1 ? 's' : ''} found` : 'Clean'}</div>
        </td>
        <td><span class="risk-badge ${r.risk}">${riskLabel(r.risk)}</span></td>
        <td>
          <div class="reason-text">${reason}</div>
          ${ownActionChip}
        </td>
        <td>
          <div class="warn-list">${chips || '<span style="color:var(--muted);font-size:11px">None detected</span>'}</div>
        </td>
        <td>
          <div class="visit-count">${r.visitCount.toLocaleString()} visit${r.visitCount > 1 ? 's' : ''}</div>
          <div class="visit-bar"><div class="visit-bar-fill" style="width:${visitPct.toFixed(0)}%"></div></div>
        </td>
      </tr>`;
  }).join('');

  renderPagination();
}

function riskLabel(risk) {
  return { danger: '🔴 Direct Tracker', warning: '🟡 High Risk', caution: '🟠 Caution', safe: '🟢 Safe' }[risk];
}

function renderPagination() {
  const total = filtered.length;
  const pages = Math.ceil(total / PER_PAGE);
  const el = document.getElementById('pagination');

  if (pages <= 1) { el.innerHTML = `<span>${total} sites</span>`; return; }

  el.innerHTML = `
    <button class="page-btn" id="prevBtn" ${currentPage === 1 ? 'disabled' : ''}>← Prev</button>
    <span class="page-info">Page ${currentPage} of ${pages} &nbsp;·&nbsp; ${total.toLocaleString()} sites</span>
    <button class="page-btn" id="nextBtn" ${currentPage >= pages ? 'disabled' : ''}>Next →</button>
  `;

  document.getElementById('prevBtn')?.addEventListener('click', () => { currentPage--; renderTable(); window.scrollTo(0, 0); });
  document.getElementById('nextBtn')?.addEventListener('click', () => { currentPage++; renderTable(); window.scrollTo(0, 0); });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function setProgress(msg) {
  document.getElementById('loadingProgress').textContent = msg;
}

// ── Who Has My Data ───────────────────────────────────────────────────────────

function findStoryForDomain(domain) {
  if (typeof domain !== 'string') return null;
  const d = domain.toLowerCase();
  let best = null, bestLen = 0;
  for (const key of Object.keys(trackerStories)) {
    if (d.includes(key) && key.length > bestLen) { best = key; bestLen = key.length; }
  }
  return best ? trackerStories[best] : null;
}

const SEVERITY_ORDER_WH = { critical: 0, high: 1, medium: 2, low: 3 };

function buildCompanyMap() {
  const companies = {};

  function touch(trackerDomain, action, visitedSite, visitCount) {
    const story = findStoryForDomain(trackerDomain);
    const key   = story?.company || trackerDomain;
    if (!companies[key]) {
      companies[key] = {
        company: key,
        parent:  story?.parent || '',
        severity: story?.severity || 'medium',
        story,
        trackerDomains: new Set(),
        affectedSites: new Set(),
        totalVisits: 0,
      };
    }
    companies[key].trackerDomains.add(trackerDomain);
    companies[key].affectedSites.add(visitedSite);
    companies[key].totalVisits += visitCount;
    // upgrade severity if a worse tracker found under same company
    const cur = SEVERITY_ORDER_WH[companies[key].severity] ?? 4;
    const new_ = SEVERITY_ORDER_WH[story?.severity] ?? 4;
    if (new_ < cur) {
      companies[key].severity = story.severity;
      companies[key].story    = story;
    }
  }

  for (const result of allResults) {
    if (result.risk === 'danger' && result.ownAction) {
      touch(result.domain, result.ownAction, result.domain, result.visitCount);
    }
    for (const tracker of (result.trackers || [])) {
      touch(tracker.domain, tracker.action, result.domain, result.visitCount);
    }
  }

  return Object.values(companies)
    .map(c => ({ ...c, trackerDomains: [...c.trackerDomains], affectedSites: [...c.affectedSites] }))
    .sort((a, b) => {
      const sa = SEVERITY_ORDER_WH[a.severity] ?? 4;
      const sb = SEVERITY_ORDER_WH[b.severity] ?? 4;
      return sa !== sb ? sa - sb : b.affectedSites.length - a.affectedSites.length;
    });
}

function whSevLabel(sev) {
  return { critical: '⚠️ Critical Risk', high: '🔴 High Risk', medium: '🟡 Medium Risk', low: '🟢 Low Risk' }[sev] || '⬜ Unknown';
}

function renderCompanyCard(c) {
  const s = c.story;
  const sev = c.severity;

  const collectsHtml = s?.collects?.length
    ? s.collects.map(x => `<span class="wh-chip">${x}</span>`).join('')
    : '<span style="color:var(--muted);font-size:12px">Behavioral and browsing data</span>';

  const soldHtml = s?.sold_to?.length
    ? s.sold_to.map(x => `<span class="wh-chip sold">${x}</span>`).join('')
    : '';

  const domainsHtml = c.trackerDomains.slice(0, 6)
    .map(d => `<span class="wh-chip domain">${d}</span>`).join('')
    + (c.trackerDomains.length > 6
      ? `<span class="wh-chip" style="color:var(--muted)">+${c.trackerDomains.length - 6} more</span>` : '');

  return `
    <div class="wh-card">
      <div class="wh-card-header">
        <div class="wh-sev-bar ${sev}"></div>
        <div class="wh-card-title">
          <div class="wh-company-name">${c.company}</div>
          <div class="wh-company-parent">${c.parent}</div>
        </div>
        <div class="wh-card-stats">
          <div class="wh-stat">
            <div class="wh-stat-val red">${c.affectedSites.length.toLocaleString()}</div>
            <div class="wh-stat-label">of your sites</div>
          </div>
          <div class="wh-stat">
            <div class="wh-stat-val blue">${c.totalVisits.toLocaleString()}</div>
            <div class="wh-stat-label">total visits</div>
          </div>
        </div>
        <span class="wh-sev-badge ${sev}">${whSevLabel(sev)}</span>
      </div>
      <div class="wh-card-body">
        ${s?.tagline ? `<div class="wh-tagline">"${s.tagline}"</div>` : ''}
        ${s?.story   ? `<div class="wh-story">${s.story}</div>` : ''}

        <div class="wh-section-label">📋 What they captured from your browsing</div>
        <div class="wh-chips">${collectsHtml}</div>

        ${soldHtml ? `<div class="wh-section-label">💰 Who bought this data</div>
        <div class="wh-chips">${soldHtml}</div>` : ''}

        ${s?.real_harm ? `<div class="wh-harm-box"><strong>⚠️ Documented real-world harm:</strong> ${s.real_harm}</div>` : ''}
        ${s?.scale    ? `<div class="wh-scale">📡 ${s.scale}</div>` : ''}

        <div class="wh-section-label">🔍 Tracker domains found on your visited sites</div>
        <div class="wh-chips">${domainsHtml}</div>
      </div>
    </div>`;
}

function renderWhoHasMyData() {
  if (whoRendered) return;
  whoRendered = true;

  const companies = buildCompanyMap();
  const container = document.getElementById('whoContent');

  if (companies.length === 0) {
    container.innerHTML = `<div class="wh-summary"><p>No tracker companies identified in your browsing history.</p></div>`;
    return;
  }

  const totalSites    = allResults.length;
  const criticalCount = companies.filter(c => c.severity === 'critical').length;
  const highCount     = companies.filter(c => c.severity === 'high').length;
  const totalVisited  = companies.reduce((sum, c) => sum + c.affectedSites.length, 0);

  container.innerHTML = `
    <div class="wh-summary">
      <div class="wh-headline">
        Your browsing history touched <strong>${companies.length} tracker companies</strong>
        across <strong>${totalSites.toLocaleString()}</strong> sites you visited.
        ${criticalCount > 0
          ? `<span class="wh-critical-note">&nbsp;${criticalCount} of them are classified critical-risk — they sell your data to insurers, political campaigns, and data brokers.</span>`
          : ''}
        ${highCount > 0 ? `&nbsp;<strong style="color:var(--yellow)">${highCount} high-risk</strong> companies also have your data.` : ''}
      </div>
    </div>
    ${companies.map(renderCompanyCard).join('')}`;
}

// ── Protect Me — data ────────────────────────────────────────────────────────

const PROTECT_ACTIONS = {
  'Google': [
    { id:'google_ad_settings', title:'Turn Off Ad Personalization', desc:'Stops Google from targeting ads based on your search history, YouTube activity, and browsing across 2M+ websites. Works across all Google products.', url:'https://adssettings.google.com', urlLabel:'Open Ad Settings', effort:'easy', impact:'Stops targeted ads across the Google network' },
    { id:'google_activity_controls', title:'Pause Web & App Activity', desc:'Stops Google from saving your searches and sites you visit to your account, limiting cross-device profile building.', url:'https://myaccount.google.com/activitycontrols', urlLabel:'Open Activity Controls', effort:'easy', impact:'Prevents cross-device behavioral profiling' },
    { id:'google_delete_history', title:'Delete Existing Google Activity Data', desc:"Clear the behavioral profile Google has already built. Set auto-delete to 3 months so data doesn't accumulate indefinitely.", url:'https://myaccount.google.com/delete-google-data', urlLabel:'Delete My Activity', effort:'easy', impact:'Wipes your existing Google surveillance data' },
    { id:'google_privacy_sandbox', title:'Disable Chrome Topics API', desc:"Chrome's built-in tracking system sends your interest topics to advertisers. Disable it in Chrome's ad privacy settings.", url:'chrome://settings/adPrivacy', urlLabel:'Open Chrome Ad Privacy', effort:'easy', impact:'Stops Chrome-native interest-based tracking' },
  ],
  'Google Analytics': [
    { id:'ga_opt_out', title:'Install Google Analytics Opt-Out Extension', desc:'Google offers an official browser extension that prevents GA from reporting your visits on the 28M+ sites using it.', url:'https://tools.google.com/dlpage/gaoptout', urlLabel:'Get Opt-Out Extension', effort:'easy', impact:'Blocks analytics tracking on 28M+ sites' },
    { id:'ga_activity_controls', title:'Pause Web & App Activity in Google Account', desc:'Stops Google from linking Analytics data to your identity across sites and devices.', url:'https://myaccount.google.com/activitycontrols', urlLabel:'Open Activity Controls', effort:'easy', impact:'Reduces cross-device linkage of analytics data' },
  ],
  'Google AdSense': [
    { id:'adsense_opt_out', title:'Turn Off Ad Personalization', desc:'AdSense runs the auctions that place ads across most of the web. Disabling ad personalization stops your behavioral profile from driving those auctions.', url:'https://adssettings.google.com', urlLabel:'Open Ad Settings', effort:'easy', impact:'Stops behavioral targeting in web-wide auctions' },
  ],
  'Google Tag Manager': [
    { id:'gtm_ad_settings', title:'Turn Off Ad Personalization (neutralizes most GTM payloads)', desc:'GTM is a container that loads other trackers silently. Disabling Google ad personalization removes the most impactful trackers it delivers.', url:'https://adssettings.google.com', urlLabel:'Open Ad Settings', effort:'easy', impact:'Neutralizes the key trackers loaded via GTM' },
  ],
  'Meta': [
    { id:'meta_off_platform', title:'Clear & Disable Off-Facebook Activity', desc:'Meta receives data from thousands of websites you visit. This setting disconnects that tracking from your account and blocks future collection.', url:'https://www.facebook.com/off_facebook_activity', urlLabel:'Open Off-Facebook Activity', effort:'easy', impact:'Severs web browsing from your Meta identity' },
    { id:'meta_ad_prefs', title:'Turn Off Interest-Based Ad Targeting', desc:'Stops Meta from using data collected on partner websites to target you with ads on Facebook and Instagram.', url:'https://www.facebook.com/adpreferences/ad_settings', urlLabel:'Open Ad Preferences', effort:'easy', impact:'Reduces personalized ads on Meta platforms' },
    { id:'meta_sensitive_categories', title:'Remove Sensitive Ad Categories', desc:"Meta infers health conditions, political views, and financial status. Review and restrict the 'Categories used to reach you' in Ad Preferences.", url:'https://www.facebook.com/adpreferences/audience_based_advertising', urlLabel:'Open Audience Settings', effort:'medium', impact:'Removes sensitive profile inferences' },
    { id:'meta_data_download', title:'Download & Review Your Meta Data', desc:'Download everything Meta has on you. EU and California residents can follow up with a formal deletion request.', url:'https://www.facebook.com/dyi', urlLabel:'Download My Data', effort:'medium', impact:'Audit and reduce your data footprint' },
  ],
  'Meta CDN': [
    { id:'metacdn_off_platform', title:'Disable Off-Facebook Activity', desc:'Facebook Like buttons and social widgets on third-party sites track your visits back to Meta even when you never click them. Disable off-platform tracking.', url:'https://www.facebook.com/off_facebook_activity', urlLabel:'Open Off-Facebook Activity', effort:'easy', impact:'Stops social widget tracking on external sites' },
  ],
  'Amazon Advertising': [
    { id:'amazon_ad_prefs', title:'Opt Out of Amazon Personalized Ads', desc:'Amazon tracks shopping behavior off Amazon.com via its publisher network. This opt-out stops them using your data to target you on other websites.', url:'https://www.amazon.com/adprefs', urlLabel:'Amazon Ad Preferences', effort:'easy', impact:'Removes Amazon shopping data from ad bidding' },
    { id:'amazon_alexa', title:'Review Alexa Voice History', desc:'If you use Amazon Echo devices, review and delete voice recordings being used to build advertising profiles.', url:'https://www.amazon.com/alexa-privacy/apd/activity', urlLabel:'Review Voice History', effort:'medium', impact:'Prevents voice data from entering ad profiles' },
  ],
  'Criteo': [
    { id:'criteo_opt_out', title:'Opt Out of Criteo Retargeting', desc:'Criteo is the company that follows you with the exact product you viewed for weeks. Their opt-out permanently removes you from retargeting campaigns.', url:'https://www.criteo.com/privacy/disable-criteo-services-on-internet-browsers/', urlLabel:'Opt Out of Criteo', effort:'easy', impact:'Stops shopping retargeting ads everywhere you go' },
  ],
  'Comscore': [
    { id:'comscore_opt_out', title:'Opt Out of Comscore Digital Measurement', desc:'Comscore (Scorecard Research) measures web audiences and sells that data to media buyers. Opt out to remove yourself from their tracking panels.', url:'https://www.scorecardresearch.com/preferences.aspx', urlLabel:'Comscore Opt-Out', effort:'easy', impact:'Removes you from audience measurement panels' },
  ],
  'The Trade Desk': [
    { id:'ttd_opt_out', title:'Opt Out of The Trade Desk', desc:'The Trade Desk buys your profile from hundreds of data brokers and bids on ads across every major exchange. Opting out removes your profile from their system.', url:'https://www.thetradedesk.com/us/privacy', urlLabel:'The Trade Desk Opt-Out', effort:'easy', impact:'Removes profile from large-scale ad buying' },
    { id:'ttd_nai', title:'Opt Out via NAI Tool (covers TTD + 100 others)', desc:'Use the centralized NAI opt-out to submit a browser-level preference to The Trade Desk and 100+ other ad networks simultaneously.', url:'https://optout.networkadvertising.org', urlLabel:'NAI Opt-Out Tool', effort:'easy', impact:'100+ ad network opt-outs in one step' },
  ],
  'Adobe Analytics': [
    { id:'adobe_opt_out', title:'Opt Out of Adobe Analytics & Experience Cloud', desc:'Adobe Analytics tracks detailed behavior on Fortune 100 company sites (banks, hospitals, airlines). This opt-out covers both Analytics and Audience Manager.', url:'https://www.adobe.com/privacy/opt-out.html', urlLabel:'Adobe Privacy Opt-Out', effort:'easy', impact:'Stops enterprise behavioral tracking by Adobe' },
  ],
  'Adobe Audience Manager': [
    { id:'adobe_aam_opt_out', title:'Opt Out of Adobe Audience Manager (Demdex)', desc:'Adobe Audience Manager pools data from hospitals, banks, and retailers into a single profile then sells access to advertisers. Remove yourself from their segment marketplace.', url:'https://www.adobe.com/privacy/opt-out.html', urlLabel:'Adobe Privacy Opt-Out', effort:'easy', impact:'Removes you from cross-industry audience segments' },
  ],
  'Quantcast': [
    { id:'quantcast_opt_out', title:'Opt Out of Quantcast Audience Measurement', desc:'Quantcast builds demographic audience profiles sold to publishers and advertisers — and also runs the cookie consent banners you see everywhere.', url:'https://www.quantcast.com/opt-out/', urlLabel:'Quantcast Opt-Out', effort:'easy', impact:'Removes demographic profile from ad targeting' },
  ],
  'Taboola': [
    { id:'taboola_opt_out', title:'Opt Out of Taboola Content Recommendations', desc:'Taboola tracks your reading behavior to serve paid "recommended stories" widgets. Opting out stops their behavioral profile of your interests.', url:'https://www.taboola.com/privacy-policy#optout', urlLabel:'Taboola Opt-Out', effort:'easy', impact:'Stops reading-habit based content targeting' },
  ],
  'Outbrain': [
    { id:'outbrain_opt_out', title:'Opt Out of Outbrain Content Recommendations', desc:'Outbrain tracks article-reading behavior across major news publishers to optimize which paid content to show you next.', url:'https://my.outbrain.com/recommendations-settings/privacy', urlLabel:'Outbrain Privacy Settings', effort:'easy', impact:'Stops publisher-side behavioral tracking' },
  ],
  'PubMatic': [
    { id:'pubmatic_nai', title:'Opt Out via NAI (Ad Exchange Opt-Out)', desc:'PubMatic broadcasts your behavioral profile to hundreds of competing advertisers simultaneously — even losing bidders keep your data. NAI opt-out covers PubMatic and 100+ exchanges.', url:'https://optout.networkadvertising.org', urlLabel:'NAI Opt-Out Tool', effort:'easy', impact:'Removes you from real-time bidding auctions' },
  ],
  'Magnite': [
    { id:'magnite_nai', title:'Opt Out via NAI (Ad Exchange Opt-Out)', desc:"Magnite is one of the largest programmatic ad exchanges, now extending into connected TV tracking. NAI opt-out covers Magnite and 100+ exchanges at once.", url:'https://optout.networkadvertising.org', urlLabel:'NAI Opt-Out Tool', effort:'easy', impact:'Removes you from web and CTV ad bidding' },
  ],
  'Xandr (Microsoft)': [
    { id:'xandr_opt_out', title:'Opt Out of Xandr/Microsoft Programmatic Ads', desc:'Xandr enriches web behavioral data with LinkedIn professional profiles and Windows telemetry for unusually precise targeting. Opt out via Microsoft privacy settings.', url:'https://account.microsoft.com/privacy/ad-settings', urlLabel:'Microsoft Ad Privacy Settings', effort:'easy', impact:'Stops Microsoft-enriched cross-site profiling' },
  ],
  'X (Twitter)': [
    { id:'twitter_personalization', title:'Turn Off Personalization on X', desc:"X collects data from off-platform websites via its ad pixel even if you don't have an account. Turn off personalized ads in X account settings.", url:'https://twitter.com/settings/account/personalization', urlLabel:'X Personalization Settings', effort:'easy', impact:'Stops cross-web tracking via X pixel' },
    { id:'twitter_partner_sharing', title:'Disable X Data Sharing with Business Partners', desc:"Disable 'Allow additional information sharing with business partners' to prevent your data from being sold to X's ad network partners.", url:'https://twitter.com/settings/privacy_and_safety', urlLabel:'X Privacy Settings', effort:'easy', impact:'Stops data from flowing to X ad partners' },
  ],
  'TikTok': [
    { id:'tiktok_personalized_ads', title:'Turn Off Personalized Ads in TikTok', desc:"In TikTok: Settings → Privacy → Ads → turn off 'Personalized ads'. Stops TikTok from using off-app tracking data from partner websites for targeting.", url:'https://www.tiktok.com/setting', urlLabel:'Open TikTok Settings', effort:'easy', impact:'Stops off-app data from reaching TikTok ads' },
    { id:'tiktok_daa', title:'Submit Browser Opt-Out via DAA', desc:'TikTok participates in the Digital Advertising Alliance opt-out program. Sets a browser-level preference TikTok must honor for online behavioral advertising.', url:'https://optout.aboutads.info', urlLabel:'DAA Opt-Out Tool', effort:'easy', impact:'Browser-level advertising opt-out for TikTok' },
  ],
  'Yandex': [
    { id:'yandex_nai', title:'Opt Out via NAI Industry Tool', desc:'The NAI opt-out includes Yandex. Use it to submit a browser-level opt-out to Yandex and 100+ ad networks at once.', url:'https://optout.networkadvertising.org', urlLabel:'NAI Opt-Out Tool', effort:'easy', impact:'Industry opt-out including Yandex' },
    { id:'yandex_site_data', title:'Block Yandex Site Data in Chrome', desc:"Given Yandex's session-recording capabilities and Russian surveillance laws, consider blocking yandex.com and mc.yandex.ru in Chrome's site data settings.", url:'chrome://settings/content/siteData', urlLabel:'Manage Chrome Site Data', effort:'medium', impact:'Stops all Yandex tracking and session recording' },
  ],
};

const UNIVERSAL_ACTIONS = [
  { id:'uni_3rd_party_cookies', title:'Block Third-Party Cookies in Chrome', desc:'Third-party cookies are the most common cross-site tracking mechanism. Blocking them in Chrome settings backs up what Privacy Badger already does.', url:'chrome://settings/cookies', urlLabel:'Open Cookie Settings', effort:'easy', impact:'Blocks the primary cross-site tracking mechanism' },
  { id:'uni_dns', title:'Enable DNS-over-HTTPS', desc:'Your ISP can see every domain you visit even with HTTPS. DNS-over-HTTPS encrypts your DNS queries, hiding browsing from your internet provider.', url:'chrome://settings/security', urlLabel:'Open Chrome Security Settings', effort:'easy', impact:'Hides visited domains from your ISP' },
  { id:'uni_nai', title:'Bulk Opt-Out via NAI (100+ ad networks)', desc:'The Network Advertising Initiative lets you opt out of behavioral advertising from 100+ member companies in a single step — covering most of the RTB ecosystem.', url:'https://optout.networkadvertising.org', urlLabel:'NAI Opt-Out Tool', effort:'easy', impact:'100+ ad networks opted out at once' },
  { id:'uni_daa', title:'Bulk Opt-Out via DAA (mobile + web)', desc:'The Digital Advertising Alliance opt-out covers both web and mobile app advertising. Use alongside NAI for maximum coverage.', url:'https://optout.aboutads.info', urlLabel:'DAA Opt-Out Tool', effort:'easy', impact:'Covers mobile and web advertising opt-outs' },
  { id:'uni_email_alias', title:'Use Email Aliases for Online Accounts', desc:'Your email is the primary key data brokers use to link your identity across sites after cookie deletion. Aliases (SimpleLogin, Apple Hide My Email) break this link.', url:'https://simplelogin.io', urlLabel:'Try SimpleLogin (free)', effort:'medium', impact:'Severs cross-broker identity matching' },
];

// ── Protect Me — storage helpers ─────────────────────────────────────────────

async function loadDoneActions() {
  try {
    const result = await chrome.storage.local.get(['protect_done']);
    doneActions = new Set(result.protect_done || []);
  } catch {
    doneActions = new Set();
  }
}

function saveDoneActions() {
  chrome.storage.local.set({ protect_done: [...doneActions] }).catch(() => {});
}

function getAllProtectActionIds() {
  const companies = buildCompanyMap();
  const ids = [];
  for (const c of companies) {
    for (const a of (PROTECT_ACTIONS[c.company] || [])) ids.push(a.id);
  }
  for (const a of UNIVERSAL_ACTIONS) ids.push(a.id);
  return [...new Set(ids)];
}

function updateProtectScore() {
  const allIds = getAllProtectActionIds();
  const doneCount = allIds.filter(id => doneActions.has(id)).length;
  const pct = allIds.length > 0 ? Math.round((doneCount / allIds.length) * 100) : 0;
  const scoreClass = pct >= 70 ? 'high' : pct >= 40 ? 'mid' : 'low';
  const circle = document.querySelector('.pm-score-circle');
  if (circle) { circle.textContent = pct + '%'; circle.className = 'pm-score-circle ' + scoreClass; }
  const fill = document.querySelector('.pm-bar-fill');
  if (fill) fill.style.width = pct + '%';
  const sub = document.querySelector('.pm-score-sub');
  if (sub) sub.textContent = `${doneCount} of ${allIds.length} privacy actions completed`;
}

function toggleAction(actionId) {
  if (doneActions.has(actionId)) doneActions.delete(actionId);
  else doneActions.add(actionId);
  saveDoneActions();
  const isDone = doneActions.has(actionId);
  const el = document.querySelector(`.pm-action[data-action-id="${actionId}"]`);
  if (el) {
    el.classList.toggle('done', isDone);
    const btn = el.querySelector('.pm-toggle-btn');
    if (btn) { btn.textContent = isDone ? '✅ Done' : 'Mark Done'; btn.classList.toggle('done', isDone); }
    const check = el.querySelector('.pm-check');
    if (check) check.textContent = isDone ? '✅' : '⬜';
  }
  updateProtectScore();
}

// ── Protect Me — render ───────────────────────────────────────────────────────

function renderActionItem(action) {
  const isDone = doneActions.has(action.id);
  const effortLabel = { easy: 'Easy', medium: '5 min', hard: 'Advanced' }[action.effort] || 'Easy';
  return `
    <div class="pm-action${isDone ? ' done' : ''}" data-action-id="${action.id}">
      <div class="pm-check">${isDone ? '✅' : '⬜'}</div>
      <div class="pm-action-body">
        <div class="pm-action-title">${action.title}</div>
        <div class="pm-action-desc">${action.desc}</div>
        <div class="pm-action-meta">
          <span class="pm-effort ${action.effort || 'easy'}">${effortLabel}</span>
          <span class="pm-impact">${action.impact}</span>
          ${action.url ? `<a class="pm-open-link" href="${action.url}" target="_blank" rel="noopener">${action.urlLabel || 'Open Settings'}</a>` : ''}
        </div>
      </div>
      <button class="pm-toggle-btn${isDone ? ' done' : ''}" data-action-id="${action.id}">${isDone ? '✅ Done' : 'Mark Done'}</button>
    </div>`;
}

function renderProtectCompanyCard(c, actions) {
  return `
    <div class="pm-company-card">
      <div class="pm-company-header">
        <div class="pm-sev-bar ${c.severity}"></div>
        <div>
          <div class="pm-company-name">${c.company}</div>
          <div class="pm-company-sub">${c.parent ? c.parent + ' · ' : ''}Found on ${c.affectedSites.length} of your sites</div>
        </div>
        <span class="pm-sev-badge ${c.severity}">${whSevLabel(c.severity)}</span>
      </div>
      ${actions.map(renderActionItem).join('')}
    </div>`;
}

async function renderProtectMe() {
  if (protectRendered) { updateProtectScore(); return; }
  protectRendered = true;
  await loadDoneActions();

  const companies = buildCompanyMap().filter(c => PROTECT_ACTIONS[c.company]);
  const allIds = getAllProtectActionIds();
  const doneCount = allIds.filter(id => doneActions.has(id)).length;
  const pct = allIds.length > 0 ? Math.round((doneCount / allIds.length) * 100) : 0;
  const scoreClass = pct >= 70 ? 'high' : pct >= 40 ? 'mid' : 'low';
  const scoreMsg = pct >= 70 ? 'Strong protection in place' : pct >= 40 ? 'Good progress — keep going' : 'Action needed — start here';

  const container = document.getElementById('protectContent');
  container.innerHTML = `
    <div class="pm-score-header">
      <div class="pm-score-circle ${scoreClass}">${pct}%</div>
      <div class="pm-score-info">
        <div class="pm-score-title">${scoreMsg}</div>
        <div class="pm-score-sub">${doneCount} of ${allIds.length} privacy actions completed</div>
        <div class="pm-bar-bg"><div class="pm-bar-fill" style="width:${pct}%"></div></div>
      </div>
    </div>
    ${companies.map(c => renderProtectCompanyCard(c, PROTECT_ACTIONS[c.company])).join('')}
    <div class="pm-universal-card">
      <div class="pm-universal-header">🌐 Universal Browser Protections</div>
      <div class="pm-universal-sub">These apply to all trackers regardless of which companies you encountered — do these first.</div>
      ${UNIVERSAL_ACTIONS.map(renderActionItem).join('')}
    </div>`;

  container.querySelectorAll('.pm-toggle-btn').forEach(btn => {
    btn.addEventListener('click', () => toggleAction(btn.dataset.actionId));
  });

  container.querySelectorAll('.pm-open-link').forEach(a => {
    a.addEventListener('click', e => {
      const href = a.getAttribute('href');
      if (href && href.startsWith('chrome://')) {
        e.preventDefault();
        chrome.tabs.create({ url: href });
      }
    });
  });
}

// ── View toggle ───────────────────────────────────────────────────────────────
document.getElementById('viewToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('.view-btn');
  if (!btn) return;
  document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');

  const view = btn.dataset.view;

  document.getElementById('resultsSection').style.display  = view === 'audit'   ? 'block' : 'none';
  document.getElementById('filterBar').style.display       = view === 'audit'   ? 'flex'  : 'none';
  document.getElementById('searchInput').style.display     = view === 'audit'   ? ''      : 'none';
  document.getElementById('whoSection').style.display      = view === 'who'     ? 'block' : 'none';
  document.getElementById('protectSection').style.display  = view === 'protect' ? 'block' : 'none';

  if (view === 'who')     renderWhoHasMyData();
  if (view === 'protect') renderProtectMe().catch(() => {});
});

// ── Event listeners ───────────────────────────────────────────────────────────
document.getElementById('searchInput').addEventListener('input', () => applyFilterSort());

document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentFilter = btn.dataset.filter;
    applyFilterSort();
  });
});

document.getElementById('sortSelect').addEventListener('change', (e) => {
  currentSort = e.target.value;
  applyFilterSort();
});

// ── Init ──────────────────────────────────────────────────────────────────────
loadData().catch(err => {
  document.getElementById('loadingState').innerHTML = `
    <div style="text-align:center;padding:60px;color:var(--red)">
      <div style="font-size:32px;margin-bottom:12px">⚠️</div>
      <div style="font-size:16px;font-weight:600;margin-bottom:8px">Could not load history</div>
      <div style="font-size:13px;color:var(--muted)">${err.message}</div>
      <div style="font-size:12px;color:var(--muted);margin-top:8px">Make sure the extension has the "history" permission granted.</div>
    </div>`;
});
