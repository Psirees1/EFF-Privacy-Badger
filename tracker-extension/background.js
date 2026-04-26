// background.js — service worker
// Intercepts network requests, checks blocklist, stores per-tab AND persists daily history

let blocklist = {};
let tabData = {};   // tabId -> { trackers: [], seen: Set, site: string }

// ── Helpers ───────────────────────────────────────────────────────────────────

async function loadBlocklist() {
  const url = chrome.runtime.getURL('data/blocklist.json');
  const res = await fetch(url);
  blocklist = await res.json();
  console.log(`[PB Live] Blocklist loaded: ${Object.keys(blocklist).length} entries`);
}

loadBlocklist().catch(err => console.error('[PB Live] Failed to load blocklist:', err));

function getBaseDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function matchBlocklist(hostname) {
  if (!hostname) return null;
  if (blocklist[hostname]) return { domain: hostname, ...blocklist[hostname] };
  const parts = hostname.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join('.');
    if (blocklist[candidate]) return { domain: candidate, ...blocklist[candidate] };
  }
  return null;
}

function todayKey() {
  return 'day_' + new Date().toISOString().slice(0, 10); // e.g. day_2026-04-26
}

function monthKey() {
  return 'month_' + new Date().toISOString().slice(0, 7); // e.g. month_2026-04
}

// ── Persistent storage ────────────────────────────────────────────────────────
// Storage schema per day key:
// {
//   date: "2026-04-26",
//   total: 42,
//   blocked: 30,
//   cookieblocked: 12,
//   trackers: { "doubleclick.net": { count, action, sites: ["nytimes.com",...] } },
//   sites: { "nytimes.com": { trackerCount, trackers: ["doubleclick.net",...] } }
// }

async function persistTracker(entry, siteDomain) {
  const key = todayKey();
  const result = await chrome.storage.local.get([key]);
  const day = result[key] || {
    date: new Date().toISOString().slice(0, 10),
    total: 0,
    blocked: 0,
    cookieblocked: 0,
    trackers: {},
    sites: {},
  };

  // Update tracker record
  if (!day.trackers[entry.domain]) {
    day.trackers[entry.domain] = { count: 0, action: entry.action, sites: [] };
  }
  day.trackers[entry.domain].count++;
  if (siteDomain && !day.trackers[entry.domain].sites.includes(siteDomain)) {
    day.trackers[entry.domain].sites.push(siteDomain);
  }

  // Update site record
  if (siteDomain) {
    if (!day.sites[siteDomain]) {
      day.sites[siteDomain] = { trackerCount: 0, trackers: [] };
    }
    if (!day.sites[siteDomain].trackers.includes(entry.domain)) {
      day.sites[siteDomain].trackers.push(entry.domain);
      day.sites[siteDomain].trackerCount++;
    }
  }

  // Update totals
  day.total++;
  if (entry.action === 'block') day.blocked++;
  else if (entry.action === 'cookieblock') day.cookieblocked++;

  await chrome.storage.local.set({ [key]: day });
}

// ── Web request listener ──────────────────────────────────────────────────────

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const { tabId, url, initiator, type } = details;
    if (tabId < 0) return;
    if (type === 'main_frame') return;

    const requestHost = getBaseDomain(url);
    const pageHost = initiator ? getBaseDomain(initiator) : null;

    if (requestHost && pageHost && requestHost === pageHost) return;
    if (requestHost && pageHost && requestHost.endsWith('.' + pageHost)) return;
    if (requestHost && pageHost && pageHost.endsWith('.' + requestHost)) return;

    const match = matchBlocklist(requestHost);
    if (!match) return;

    if (!tabData[tabId]) {
      tabData[tabId] = { trackers: [], seen: new Set(), site: pageHost };
    }

    const key = match.domain;
    if (tabData[tabId].seen.has(key)) return;
    tabData[tabId].seen.add(key);

    const entry = {
      domain: match.domain,
      requestUrl: url,
      action: match.action,
      dnt: match.dnt || false,
      type,
      timestamp: Date.now(),
    };

    tabData[tabId].trackers.push(entry);

    // Persist to daily storage
    persistTracker(entry, pageHost).catch(() => {});

    // Update badge
    const count = tabData[tabId].trackers.length;
    chrome.action.setBadgeText({ text: String(count), tabId }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({
      color: count > 10 ? '#e05252' : count > 5 ? '#f5a623' : '#52b0e0',
      tabId,
    }).catch(() => {});

    // Notify popup / content script
    chrome.runtime.sendMessage({ type: 'NEW_TRACKER', tabId, entry, total: count })
      .catch(() => {});
  },
  { urls: ['<all_urls>'] }
);

// ── Tab lifecycle ─────────────────────────────────────────────────────────────

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    tabData[tabId] = { trackers: [], seen: new Set(), site: getBaseDomain(changeInfo.url) };
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  delete tabData[tabId];
});

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'GET_TAB_DATA') {
    const data = tabData[msg.tabId] || { trackers: [] };
    sendResponse({ trackers: data.trackers, total: data.trackers.length });
    return true;
  }

  if (msg.type === 'GET_DAILY_REPORT') {
    // Returns last N days of data
    const days = msg.days || 30;
    const keys = [];
    for (let i = 0; i < days; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      keys.push('day_' + d.toISOString().slice(0, 10));
    }
    chrome.storage.local.get(keys, (result) => {
      sendResponse({ data: result, keys });
    });
    return true;
  }

  if (msg.type === 'GET_TODAY') {
    chrome.storage.local.get([todayKey()], (result) => {
      sendResponse({ data: result[todayKey()] || null });
    });
    return true;
  }

  if (msg.type === 'CLEAR_HISTORY') {
    chrome.storage.local.clear(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'GET_SITE_HISTORY') {
    const siteDomain = msg.domain;
    const keys = [];
    for (let i = 0; i < 90; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      keys.push('day_' + d.toISOString().slice(0, 10));
    }
    chrome.storage.local.get(keys, (result) => {
      const history = { totalDays: 0, trackers: {}, days: [] };
      for (const key of keys) {
        const day = result[key];
        if (!day || !day.sites || !day.sites[siteDomain]) continue;
        const siteDay = day.sites[siteDomain];
        history.days.push({ date: day.date, trackerCount: siteDay.trackerCount, trackers: siteDay.trackers });
        history.totalDays++;
        for (const td of siteDay.trackers) {
          if (!history.trackers[td]) {
            history.trackers[td] = { count: 0, action: day.trackers[td]?.action || 'unknown' };
          }
          history.trackers[td].count++;
        }
      }
      sendResponse({ history });
    });
    return true;
  }

  return true;
});
