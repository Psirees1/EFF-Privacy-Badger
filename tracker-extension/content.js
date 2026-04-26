// content.js — injects a live tracker counter overlay on every page

(function () {
  if (document.getElementById('pb-live-overlay')) return;

  const overlay = document.createElement('div');
  overlay.id = 'pb-live-overlay';
  overlay.style.cssText = `
    position: fixed;
    bottom: 16px;
    right: 16px;
    z-index: 2147483647;
    background: rgba(13,17,23,0.95);
    border: 1px solid #30363d;
    border-radius: 10px;
    padding: 10px 14px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 12px;
    color: #e6edf3;
    display: flex;
    align-items: center;
    gap: 10px;
    backdrop-filter: blur(8px);
    box-shadow: 0 4px 20px rgba(0,0,0,0.5);
    cursor: pointer;
    transition: opacity 0.2s;
    min-width: 180px;
    user-select: none;
  `;

  overlay.innerHTML = `
    <span style="font-size:18px">🦡</span>
    <div>
      <div style="font-weight:700;font-size:12px" id="pb-count-text">Watching for trackers…</div>
      <div style="font-size:10px;color:#8b949e;margin-top:1px">EFF Privacy Badger Live</div>
    </div>
    <div id="pb-count-badge" style="
      background:rgba(82,176,224,0.2);
      color:#52b0e0;
      border:1px solid rgba(82,176,224,0.3);
      border-radius:12px;
      padding:2px 8px;
      font-size:11px;
      font-weight:700;
      min-width:24px;
      text-align:center;
    ">0</div>
  `;

  // Dismiss on click
  let dismissed = false;
  overlay.addEventListener('click', () => {
    dismissed = true;
    overlay.style.opacity = '0';
    setTimeout(() => overlay.remove(), 200);
  });

  document.documentElement.appendChild(overlay);

  // Listen for tracker count updates from background
  chrome.runtime.onMessage.addListener((msg) => {
    if (dismissed) return;
    if (msg.type === 'NEW_TRACKER') {
      const total = msg.total;
      const badge = document.getElementById('pb-count-badge');
      const text = document.getElementById('pb-count-text');
      if (!badge || !text) return;

      badge.textContent = total;

      if (msg.entry.action === 'block') {
        text.textContent = `🔴 ${msg.entry.domain}`;
        badge.style.background = 'rgba(224,82,82,0.2)';
        badge.style.color = '#e05252';
        badge.style.borderColor = 'rgba(224,82,82,0.3)';
      } else {
        text.textContent = `🟡 ${msg.entry.domain}`;
        badge.style.background = 'rgba(245,166,35,0.15)';
        badge.style.color = '#f5a623';
        badge.style.borderColor = 'rgba(245,166,35,0.3)';
      }

      // Auto-hide after 3s if no new trackers
      clearTimeout(overlay._hideTimer);
      overlay._hideTimer = setTimeout(() => {
        if (!dismissed) {
          text.textContent = `${total} tracker${total !== 1 ? 's' : ''} flagged`;
          badge.style.background = total > 5
            ? 'rgba(224,82,82,0.2)' : 'rgba(82,176,224,0.2)';
          badge.style.color = total > 5 ? '#e05252' : '#52b0e0';
          badge.style.borderColor = total > 5
            ? 'rgba(224,82,82,0.3)' : 'rgba(82,176,224,0.3)';
        }
      }, 3000);
    }
  });
})();
