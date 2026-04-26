// popup.js — handles live tracker display in the extension popup

let currentFilter = 'all';
let allTrackers = [];
let currentTabId = null;

const COMPANY_MAP = {
  'doubleclick': 'Google',
  'google-analytics': 'Google',
  'googlesyndication': 'Google',
  'googletagmanager': 'Google',
  'googleadservices': 'Google',
  'facebook': 'Meta',
  'fbcdn': 'Meta',
  'amazon-adsystem': 'Amazon',
  'adobe': 'Adobe',
  'adobedc': 'Adobe',
  'omtrdc': 'Adobe',
  'demdex': 'Adobe',
  'twitter': 'X/Twitter',
  'twimg': 'X/Twitter',
  'scorecardresearch': 'Nielsen',
  'criteo': 'Criteo',
  'taboola': 'Taboola',
  'outbrain': 'Outbrain',
  'pubmatic': 'PubMatic',
  'rubiconproject': 'Rubicon',
  'openx': 'OpenX',
  'appnexus': 'Xandr',
  'yandex': 'Yandex',
  'baidu': 'Baidu',
  'tiktok': 'TikTok',
  'bytedance': 'ByteDance',
  'quantserve': 'Quantcast',
  'adsrvr': 'The Trade Desk',
  'thetradedesk': 'The Trade Desk',
};

const REQUEST_TYPE_LABEL = {
  'script': 'JS Script',
  'image': 'Tracking Pixel',
  'xmlhttprequest': 'XHR Request',
  'sub_frame': 'iFrame',
  'stylesheet': 'CSS',
  'font': 'Font',
  'media': 'Media',
  'websocket': 'WebSocket',
  'other': 'Request',
};

function getCompany(domain) {
  const d = domain.toLowerCase();
  for (const [key, company] of Object.entries(COMPANY_MAP)) {
    if (d.includes(key)) return company;
  }
  return null;
}

function getTypeLabel(type) {
  return REQUEST_TYPE_LABEL[type] || 'Request';
}

function timeAgo(ts) {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  return `${Math.floor(diff / 60)}m ago`;
}

function renderTrackers() {
  const list = document.getElementById('trackerList');
  const filtered = currentFilter === 'all'
    ? allTrackers
    : allTrackers.filter(t => t.action === currentFilter);

  if (filtered.length === 0) {
    list.innerHTML = `
      <div class="empty">
        <div class="empty-icon">${currentFilter === 'all' ? '🦡' : currentFilter === 'block' ? '🔴' : '🟡'}</div>
        <div class="empty-title">${currentFilter === 'all' ? 'Watching for trackers…' : 'None in this category'}</div>
        <div class="empty-sub">${currentFilter === 'all' ? 'Browse any website and trackers<br>will appear here in real time.' : 'Switch to "All" to see all flagged domains.'}</div>
      </div>`;
    return;
  }

  // show most recent first
  const sorted = [...filtered].reverse();
  list.innerHTML = sorted.map(t => {
    const company = getCompany(t.domain);
    const typeLabel = getTypeLabel(t.type);
    const dntBadge = t.dnt ? '<span class="dnt-badge">DNT</span>' : '';
    return `
      <div class="tracker-item">
        <div class="action-dot ${t.action}"></div>
        <div class="tracker-info">
          <div class="tracker-domain">${t.domain}${dntBadge}</div>
          <div class="tracker-meta">${company ? company + ' · ' : ''}${typeLabel} · ${timeAgo(t.timestamp)}</div>
        </div>
        <div class="action-badge ${t.action}" title="${t.action === 'block' ? 'EFF classifies this as block-worthy — detected, not blocked by this extension' : 'EFF classifies this as cookie-strip level'}">${t.action === 'block' ? 'EFF: Block' : 'EFF: Cookie'}</div>
      </div>`;
  }).join('');
}

function updateCounts() {
  const blocked = allTrackers.filter(t => t.action === 'block').length;
  const cookie = allTrackers.filter(t => t.action === 'cookieblock').length;
  document.getElementById('countBlocked').textContent = blocked;
  document.getElementById('countCookie').textContent = cookie;
  document.getElementById('countTotal').textContent = allTrackers.length;
}

// Init: get current tab info and existing tracker data
async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  currentTabId = tab.id;

  // display site name
  try {
    const url = new URL(tab.url);
    document.getElementById('siteName').textContent = url.hostname.replace(/^www\./, '');
  } catch {
    document.getElementById('siteName').textContent = 'Unknown site';
  }

  // fetch existing tracker data for this tab
  chrome.runtime.sendMessage({ type: 'GET_TAB_DATA', tabId: currentTabId }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.trackers) {
      allTrackers = res.trackers;
      updateCounts();
      renderTrackers();
    }
  });
}

// Listen for new trackers from background
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'NEW_TRACKER' && msg.tabId === currentTabId) {
    // check not already in list
    if (!allTrackers.find(t => t.domain === msg.entry.domain)) {
      allTrackers.push(msg.entry);
      updateCounts();
      renderTrackers();
    }
  }
});

// Filter tabs
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    currentFilter = tab.dataset.filter;
    renderTrackers();
  });
});

init();

// Navigation links
document.getElementById('reportLink').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('report.html') });
});

document.getElementById('historyLink').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('history-check.html') });
});

document.getElementById('storyLink').addEventListener('click', (e) => {
  e.preventDefault();
  const site = document.getElementById('siteName').textContent;
  const param = (site && site !== 'Loading…' && site !== 'Unknown site')
    ? `?site=${encodeURIComponent(site)}&tabId=${currentTabId}` : '';
  chrome.tabs.create({ url: chrome.runtime.getURL('risk-story.html') + param });
});
