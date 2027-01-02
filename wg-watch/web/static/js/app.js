// Файл: /opt/wg-watch/web/static/js/app.js
// Логика дашборда wg-watch: тема (авто/светлая/тёмная с реакцией на системную),
// рендер статистики, баннера демона, карточек пиров и ленты событий,
// SSE real-time обновление, кастомные тултипы, копирование в буфер,
// модалки (создание, удаление, очистка журнала), фильтры и сортировка, переключение языка.
// Графики (спарклайны и большой график трафика) вынесены в ./traffic-chart.js.
// QR Коды (генерация qr-кодов клиентов) вынесены в ./qrcode.min.js.
// Зависит от ./i18n-index.js, ./utils.js, ./api.js и ./traffic-chart.js;
// точка входа — init() в конце файла, тултипы инициализируются на уровне модуля.

import {
  t, tFormat, translateError, applyStaticI18n,
  detectLang, setLang, safeGetItem, safeSetItem,
  currentLang
} from './i18n-index.js';

import {
  humanBytes, humanDuration, fmtTime, fmtDateTime,
  escapeHtml, niceCeil, setHtml
} from './utils.js';

import {
  apiFetch, fetchEvents, fetchTrafficHistory,
  createClient, deleteClient, clearEvents,
  downloadEvents, downloadClientConfig, logout,
  getClientConfigText
} from './api.js';

import {
  initCharts, applyServerChartConfig, applyServerTraffic, probeHistory,
  resetChartsOnDaemonRestart, renderSparkline, emptySparkHtml, setSparkHtml,
  openBigChart, updateBigChart, closeBigChart, isBigChartOpen,
  refreshBigChartOnLang, updateClockOffset, getTrafficHistory
} from './traffic-chart.js';

// ═══════════════════════════════════════════════════════════════════════
// 1. НАСТРОЙКИ
// ═══════════════════════════════════════════════════════════════════════

const CLOCK_MS                         = 1000;
const TIMEOUT_SEC                      = 180;
const PEER_STALE_SEC                   = 3600;
const SPARK_WINDOW_MS_DEFAULT          = 120000;
const SPARK_NO_DATA_TIMEOUT_MS_DEFAULT = 60000;
const BIG_CHART_MAX_MS_DEFAULT         = 6 * 60 * 60 * 1000;
const HISTORY_PROBE_MS_DEFAULT         = 10 * 1000;

// ═══════════════════════════════════════════════════════════════════════
// 2. ТЕМА
// ═══════════════════════════════════════════════════════════════════════

const mq = window.matchMedia("(prefers-color-scheme: light)");
let themePref = "auto";

function effectiveTheme(pref) {
  return pref === "auto" ? (mq.matches ? "light" : "dark") : pref;
}

function applyTheme(pref) {
  if (pref !== "light" && pref !== "dark") pref = "auto";
  themePref = pref;

  const root = document.documentElement;
  const next = effectiveTheme(pref);
  if (root.getAttribute("data-theme") !== next) {
    root.classList.add("theme-switching");
    root.setAttribute("data-theme", next);
    void root.offsetWidth;
    requestAnimationFrame(() => root.classList.remove("theme-switching"));
  }

  document.querySelectorAll("#themeToggle button").forEach(b => {
    const on = b.dataset.theme === pref;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });

  safeSetItem("wgwatch.theme", pref);
}

function onSystemThemeChange() {
  if (themePref === "auto") applyTheme("auto");
}
if (mq.addEventListener) mq.addEventListener("change", onSystemThemeChange);
else if (mq.addListener) mq.addListener(onSystemThemeChange);

// ═══════════════════════════════════════════════════════════════════════
// 3. TOAST
// ═══════════════════════════════════════════════════════════════════════

function showToast(message, type = 'success') {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  if (container.children.length >= 3) {
    container.children[0].remove();
  }

  const el = document.createElement('div');
  el.className = `toast ${type}`;

  const iconId = type === 'success' ? 'icon-toast-success' : 'icon-toast-error';
  const icon = `<svg class="icon"><use href="icons/sprite.svg#${iconId}"></use></svg>`;

  el.innerHTML = icon + `<span>${escapeHtml(message)}</span>`;
  container.appendChild(el);

  setTimeout(() => {
    if (!el.parentNode) return;
    el.classList.add('hiding');
    el.addEventListener('transitionend', () => el.remove(), { once: true });
    setTimeout(() => { if (el.parentNode) el.remove(); }, 300);
  }, 4000);
}

// ═══════════════════════════════════════════════════════════════════════
// 4. БУФЕР ОБМЕНА
// ═══════════════════════════════════════════════════════════════════════

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* Молча игнорируем. */ }
    document.body.removeChild(ta);
    ok ? resolve() : reject(new Error('copy failed'));
  });
}

// ═══════════════════════════════════════════════════════════════════════
// 5. QR-CODE
// ═══════════════════════════════════════════════════════════════════════

let qrLibraryLoaded = false;
let qrLoadPromise   = null;
let currentQrClientName = null;

function loadQRLibrary() {
  if (qrLibraryLoaded) return Promise.resolve();
  if (qrLoadPromise)   return qrLoadPromise;

  qrLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'js/qrcode.min.js';

    script.onload = () => {
      if (typeof window.QRCode !== 'undefined') {
        qrLibraryLoaded = true;
        resolve();
      } else {
        reject(new Error('QR library loaded but QRCode is not defined'));
      }
    };

    script.onerror = () => {
      qrLoadPromise = null;
      reject(new Error('Failed to load QR library'));
    };

    document.head.appendChild(script);
  });

  return qrLoadPromise;
}

async function generateQR(clientName) {
  const container = document.getElementById('qr-container');
  if (!container) return;

  if (currentQrClientName === clientName && container.querySelector('canvas')) return;

  while (container.firstChild) container.removeChild(container.firstChild);

  container.innerHTML = '<div class="qr-loading"></div>';
  currentQrClientName = null;

  try {
    await loadQRLibrary();

    const result = await getClientConfigText(clientName);

    while (container.firstChild) container.removeChild(container.firstChild);

    if (!result.ok) {
      const d = result.data || {};
      const localized = translateError(d.error);
      container.innerHTML = `<p class="error">${localized !== d.error ? localized : t('errInternal')}</p>`;
      return;
    }

    new QRCode(container, {
      text: result.data,
      width: 256,
      height: 256,
      colorDark: '#000000',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M
    });

    const img = container.querySelector('img');
    if (img) img.remove();

    currentQrClientName = clientName;

  } catch (err) {
    while (container.firstChild) container.removeChild(container.firstChild);
    container.innerHTML = `<p class="error">${escapeHtml(err.message || t('errInternal'))}</p>`;
  }
}

async function openQRModal(clientName) {
  const modal = document.getElementById('qr-modal');
  if (!modal) return;

  const titleEl = document.getElementById('qr-title');
  const warnEl  = document.getElementById('qr-warning-text');
  const hintEl  = document.getElementById('qr-hint');

  if (titleEl) titleEl.textContent = tFormat('scanToConnect', { NAME: clientName });
  if (warnEl)  warnEl.textContent  = t('qrWarning');
  if (hintEl)  hintEl.textContent  = t('qrHint');

  openModal(modal);
  await generateQR(clientName);
}

function initQRModalHandlers() {
  const modal = document.getElementById('qr-modal');
  if (!modal) return;

  const closeBtn = modal.querySelector('.modal-close');
  if (closeBtn) {
    closeBtn.onclick = () => {
      currentQrClientName = null; // Сброс кеширования.
      closeModal(modal);
    };
  }

  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      currentQrClientName = null; // Сброс кеширования.
      closeModal(modal);
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════
// 6. СОСТОЯНИЕ
// ═══════════════════════════════════════════════════════════════════════

let filter             = 'all';
let lastState          = null;
let lastEvents         = [];
let lastRenderedEventTs = 0;
let selectedPeer       = null;
let eventsSort         = 'new';
let selectedPk         = null;
let clientToDelete     = null;
let modalReturnFocus   = null;
let peerSearchQuery    = '';
let eventSearchQuery   = '';
let daemonDownNotified = false;
let lastDaemonUptime   = null;
let deletedPeers       = new Set();
let clientNameMax      = 64;

const EVENT_TYPES = ['online', 'offline', 'roam', 'error', 'client_created', 'client_deleted'];

const highlightRegexCache = new Map();
function getHighlightRegex(query) {
  let re = highlightRegexCache.get(query);
  if (!re) {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(${escaped})`, 'gi');
    highlightRegexCache.set(query, re);
  }
  return re;
}

function highlightText(text, query) {
  if (!query || !text) return escapeHtml(String(text));
  const regex = getHighlightRegex(query);
  const qLower = query.toLowerCase();
  return String(text).split(regex).map(part =>
    part.toLowerCase() === qLower
      ? `<span class="search-highlight">${escapeHtml(part)}</span>`
      : escapeHtml(part)
  ).join('');
}

// ═══════════════════════════════════════════════════════════════════════
// 7. СТАТУС ПИРА
// ═══════════════════════════════════════════════════════════════════════

function peerTimeoutSec() {
  const v = Number(lastState && lastState.peer_timeout);
  return Number.isFinite(v) && v > 0 ? v : TIMEOUT_SEC;
}
function staleTimeoutSec() {
  const v = Number(lastState && lastState.stale_timeout);
  return Number.isFinite(v) && v > 0 ? v : PEER_STALE_SEC;
}
function isPeerOnline(p) {
  if (p && typeof p.online === 'boolean') return p.online;
  return !!p && p.handshake_age != null && p.handshake_age <= peerTimeoutSec();
}

// ═══════════════════════════════════════════════════════════════════════
// 8. РЕНДЕР: СТАТИСТИКА
// ═══════════════════════════════════════════════════════════════════════

function renderStats(state) {
  const peers = state?.peers || [];
  const online = peers.filter(isPeerOnline).length;
  const offline = peers.length - online;
  const totalRx = peers.reduce((s, p) => s + (Number(p.rx) || 0), 0);
  const totalTx = peers.reduce((s, p) => s + (Number(p.tx) || 0), 0);
  const up = state?.uptime;

  const statsEl = document.getElementById('stats');
  if (!statsEl) return;

  if (!statsEl.querySelector('.stat')) {
    setHtml(statsEl, `
      <div class="stat"><div class="label">${t('peers')}</div><div class="value" id="stat-peers">0</div></div>
      <div class="stat"><div class="label">${t('online')}</div><div class="value green" id="stat-online">0</div></div>
      <div class="stat"><div class="label">${t('offline')}</div><div class="value red" id="stat-offline">0</div></div>
      <div class="stat"><div class="label">${t('totalRxTx')}</div><div class="value blue" id="stat-traffic" style="font-size:16px;">0 / 0</div></div>
      <div class="stat"><div class="label">${t('uptime')}</div><div class="value" id="stat-uptime" style="font-size:16px;">-</div></div>
    `);
  }

  document.getElementById('stat-peers').textContent = peers.length;
  document.getElementById('stat-online').textContent = online;
  document.getElementById('stat-offline').textContent = offline;
  document.getElementById('stat-traffic').textContent = `${humanBytes(totalRx)} / ${humanBytes(totalTx)}`;
  document.getElementById('stat-uptime').textContent = up != null ? humanDuration(up) : t('dash');
}

// ═══════════════════════════════════════════════════════════════════════
// 9. РЕНДЕР: БАННЕР ДЕМОНА
// ═══════════════════════════════════════════════════════════════════════

let daemonBannerDown = null;

function renderDaemonBanner(state) {
  const el = document.getElementById('daemonBanner');
  if (!el) return;

  const down = !state || state.uptime === null || state.uptime === undefined;

  if (daemonBannerDown === down) return;
  daemonBannerDown = down;

  el.classList.toggle('visible', down);
  document.body.classList.toggle('daemon-down', down);
}

// ═══════════════════════════════════════════════════════════════════════
// 10. РЕНДЕР: КАРТОЧКИ ПИРОВ
// ═══════════════════════════════════════════════════════════════════════

function renderPeers(state) {
  let peers = state?.peers || [];

  if (deletedPeers.size > 0) {
    peers = peers.filter(p => {
      const key = String(p.name || p.pubkey || '');
      return !deletedPeers.has(key);
    });
  }

  let filtered = filter === 'all' ? peers
                : filter === 'online' ? peers.filter(isPeerOnline)
                : peers.filter(p => !isPeerOnline(p));

  if (peerSearchQuery) {
  const q = peerSearchQuery.toLowerCase();
  const searchPubkey = q.length >= 8;
  filtered = filtered.filter(p => {
    const name = (p.name || '').toLowerCase();
    const pubkey = (p.pubkey || '').toLowerCase();
    const endpoint = (p.endpoint || '').toLowerCase();
    const ips = (p.allowed_ips || '').toLowerCase();
    return name.includes(q)
        || endpoint.includes(q)
        || ips.includes(q)
        || (searchPubkey && pubkey.includes(q));
  });
}

  const sortedPeers = [...filtered].sort((a, b) => {
    const aOnline = isPeerOnline(a);
    const bOnline = isPeerOnline(b);
    if (aOnline && !bOnline) return -1;
    if (!aOnline && bOnline) return 1;
    return (a.name || "").localeCompare(b.name || "");
  });

  const enriched = sortedPeers.map(p => ({ ...p, online: isPeerOnline(p) }));

  if (selectedPeer !== null) {
    const stillExists = enriched.some(p => String(p.name || p.pubkey || '') === selectedPeer);
    if (!stillExists) {
      selectedPeer = null;
      selectedPk = null;
    }
  }

  const container = document.getElementById('peers');
  if (!container) return;

  if (enriched.length === 0) {
    let emptyText = t('noPeers');

    if (peerSearchQuery) {
      emptyText = tFormat('noPeersFound', { QUERY: peerSearchQuery });
    }

    const emptyHtml = `<div class="empty">${escapeHtml(emptyText)}</div>`;

    if (container.__html !== emptyHtml) {
      container.innerHTML = emptyHtml;
      container.__html = emptyHtml;
    }
    return;
  } else {
    delete container.__html;
    const emptyEl = container.querySelector('.empty');
    if (emptyEl) emptyEl.remove();
  }

  const existingCards = new Map();
  container.querySelectorAll('.peer').forEach(card => {
    existingCards.set(card.dataset.peerKey, card);
  });

  const newOrderKeys = [];

  enriched.forEach(p => {
    const peerKey = String(p.name || p.pubkey || '');
    newOrderKeys.push(peerKey);

    const rxv = Number(p.rx) || 0;
    const txv = Number(p.tx) || 0;
    const total = (rxv + txv) || 1;
    const rxPct = (rxv / total * 100).toFixed(1);
    const txPct = (txv / total * 100).toFixed(1);

    const stale = p.handshake_age == null || p.handshake_age > staleTimeoutSec();
    const hs = stale
      ? t('dash')
      : `${humanDuration(p.handshake_age)} ${t('agoSuffix')}`;

    const known = p.name && p.name !== p.pubkey;
    const rawName = known ? String(p.name) : (p.pubkey || '').slice(0, 12) + '…';

    const displayName = peerSearchQuery
        ? highlightText(rawName, peerSearchQuery)
        : escapeHtml(rawName);

    const isSelected = (selectedPeer !== null && peerKey === selectedPeer);

    let card = existingCards.get(peerKey);

    if (!card) {
      card = document.createElement('div');
      card.className = `peer ${p.online ? '' : 'offline'} ${isSelected ? 'selected' : ''}`;
      card.dataset.peerKey = peerKey;
      card.dataset.peerPk = p.pubkey || '';
      card.setAttribute('role', 'group');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-pressed', String(isSelected));

      card.innerHTML = `
        <div class="top">
          <span class="name"><span class="name-text">${displayName}</span><span class="hint" data-pubkey="${escapeHtml(p.pubkey || '')}" title="${t('copyPubkey')}" aria-label="${t('copyPubkey')}"><svg class="icon"><use href="icons/sprite.svg#icon-copy"></use></svg></span></span>
          <button class="btn-icon btn-download" type="button" title="${t('downloadConfig')}"><svg class="icon"><use href="icons/sprite.svg#icon-download"></use></svg></button>
          <button class="btn-icon btn-qr" type="button" title="${t('showQRCode')}"><svg class="icon"><use href="icons/sprite.svg#icon-qr"></use></svg></button>
          <button class="btn-icon btn-delete" type="button" title="${t('delete')}"><svg class="icon"><use href="icons/sprite.svg#icon-trash"></use></svg></button>
          <span class="status ${p.online ? 'online' : 'offline'}"></span>
        </div>
        <div class="row"><span>${t('endpoint')}</span><span class="val-endpoint"></span></div>
        <div class="row"><span>${t('allowedIPs')}</span><span class="val-allowedips"></span></div>
        <div class="row"><span>${t('handshake')}</span><span class="val-handshake"></span></div>
        <div class="bar-row">
          <span class="val-rx" title="${t('rxTitle')}">
            <svg class="icon-arrow down" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>
            <span class="rx-text"></span>
          </span>
          <span class="label">${t('rxTx')}</span>
          <span class="val-tx" title="${t('txTitle')}">
            <svg class="icon-arrow up" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
            <span class="tx-text"></span>
          </span>
        </div>
        <div class="bar"><div class="rx"></div><div class="tx"></div></div>
        <div style="display:flex; gap:10px; margin-top:8px;">
          <div style="flex:1" class="spark-rx"></div>
          <div style="flex:1" class="spark-tx"></div>
        </div>
      `;
      container.appendChild(card);
    } else {
        const nameTextEl = card.querySelector('.name-text');
        if (nameTextEl) nameTextEl.innerHTML = displayName;
    }

    const isOffline = !p.online;
    if (card.classList.contains('offline') !== isOffline) {
      card.classList.toggle('offline', isOffline);
    }
    if (card.classList.contains('selected') !== isSelected) {
      card.classList.toggle('selected', isSelected);
    }
    card.setAttribute('aria-pressed', String(isSelected));

    const statusEl = card.querySelector('.status');
    statusEl.className = `status ${p.online ? 'online' : 'offline'}`;
    statusEl.textContent = p.online ? t('statusOnline') : t('statusOffline');

    const dash = t('dash');
    const rawEndpoint = (stale ? '' : p.endpoint) || dash;
    card.querySelector('.val-endpoint').innerHTML = peerSearchQuery && p.endpoint
    ? highlightText(p.endpoint, peerSearchQuery)
    : escapeHtml(rawEndpoint);
    card.querySelector('.val-endpoint').removeAttribute('title');

    card.querySelector('.val-allowedips').innerHTML = peerSearchQuery && p.allowed_ips
    ? highlightText(p.allowed_ips, peerSearchQuery)
    : escapeHtml(p.allowed_ips || '');
    card.querySelector('.val-allowedips').removeAttribute('title');

    const handshakeEl = card.querySelector('.val-handshake');
    if (handshakeEl) handshakeEl.textContent = hs;

    card.querySelector('.rx-text').textContent = humanBytes(rxv);
    card.querySelector('.tx-text').textContent = humanBytes(txv);

    const barEl = card.querySelector('.bar');
    const barTitle = tFormat('barTitle', { RX: humanBytes(rxv), TX: humanBytes(txv) });
    barEl.title = barTitle;
    barEl.querySelector('.rx').style.width = `${rxPct}%`;
    barEl.querySelector('.tx').style.width = `${txPct}%`;

    const sparkRxContainer = card.querySelector('.spark-rx');
    const sparkTxContainer = card.querySelector('.spark-tx');

    const onSparkClick = (isRx) => async (e) => {
      e.stopPropagation();
      const res = await openBigChart(p.pubkey, isRx);
      if (!res.ok && res.error === 'no_data') {
        showToast(tFormat('noChartDataFor', { NAME: res.name }), 'error');
      }
    };
    sparkRxContainer.onclick = onSparkClick(true);
    sparkTxContainer.onclick = onSparkClick(false);

    const newSparkRx = renderSparkline(p.pubkey, true, p.online);
    const newSparkTx = renderSparkline(p.pubkey, false, p.online);

    const rxHtml = newSparkRx || emptySparkHtml(p.pubkey);
    const txHtml = newSparkTx || emptySparkHtml(p.pubkey);

    setSparkHtml(sparkRxContainer, rxHtml);
    setSparkHtml(sparkTxContainer, txHtml);
  });

  existingCards.forEach((card, key) => {
    if (!newOrderKeys.includes(key)) {
      card.remove();
    }
  });

  let cursor = container.firstElementChild;
  newOrderKeys.forEach(key => {
    const card = container.querySelector(`.peer[data-peer-key="${CSS.escape(key)}"]`);
    if (!card) return;
    if (card === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      container.insertBefore(card, cursor);
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════
// 11. РЕНДЕР: ЛЕНТА СОБЫТИЙ
// ═══════════════════════════════════════════════════════════════════════

function localizeEventMessage(e) {
  const kind = e.kind || '';

  if (kind === 'connected') return tFormat('evConnected', { EP: e.endpoint || '' });
  if (kind === 'session') {
    const dur = humanDuration(Number(e.extra) || 0);
    if (e.srx !== undefined || e.stx !== undefined) {
      return tFormat('evSessionTraffic', { DUR: dur, RX: humanBytes(Number(e.srx) || 0), TX: humanBytes(Number(e.stx) || 0) });
    }
    return tFormat('evSession', { DUR: dur });
  }
  if (kind === 'roam')      return tFormat('evRoam',      { FROM: e.extra || '', TO: e.endpoint || '' });
  if (kind === 'wg_failed') return tFormat('evWgFailed',  { TEXT: e.extra || '' });
  if (kind === 'wg_recovered') return t('evWgRecovered');
  if (kind === 'client_created') return t('evClientCreated');
  if (kind === 'client_deleted') return t('evClientDeleted');
  if (kind === 'silent')    return t('evSilentOffline');

  const msg = e.msg || '';
  let m;
  if ((m = msg.match(/^connected from (.+)$/))) return tFormat('evConnected', { EP: m[1] });
  if ((m = msg.match(/^session (.+?)(?: rx .+)?$/))) return tFormat('evSession', { DUR: m[1] });
  if ((m = msg.match(/^(\S+) -> (\S+)$/)))      return tFormat('evRoam',      { FROM: m[1], TO: m[2] });
  if ((m = msg.match(/^wg show failed: (.+)$/))) return tFormat('evWgFailed', { TEXT: m[1] });
  if (msg === 'wg_show_recovered') return t('evWgRecovered');
  return tFormat('evUnknown', { MSG: msg });
}

function eventTs(e) {
  if (typeof e.ts === 'number') return e.ts;
  if (typeof e.ts === 'string') {
    const n = Number(e.ts);
    if (Number.isFinite(n)) return n;
    const d = Date.parse(e.ts);
    return Number.isFinite(d) ? d : 0;
  }
  return 0;
}

function renderEventsFeed() {
  const el = document.getElementById('events');
  const title = document.getElementById('eventsTitle');
  const clear = document.getElementById('eventsClear');
  const count = document.getElementById('eventsCount');
  if (!el || !title || !clear || !count) return;

  if (selectedPeer) {
    const label = selectedPeer.length > 30 ? selectedPeer.slice(0, 12) + '…' : selectedPeer;
    title.textContent = `${t('events')} — ${label}`;
    title.classList.add('filtered');
    clear.classList.add('visible');
  } else {
    title.textContent = t('events');
    title.classList.remove('filtered');
    clear.classList.remove('visible');
  }

  let list = lastEvents;
  if (selectedPeer) {
    list = list.filter(e =>
      (selectedPk && e.pk === selectedPk) ||
      String(e.name || e.pk || '') === selectedPeer);
  }

  if (eventSearchQuery) {
    const q = eventSearchQuery.toLowerCase();
    list = list.filter(e => {
      const name = (e.name || '').toLowerCase();
      const pk = (e.pk || '').toLowerCase();
      const msg = localizeEventMessage(e).toLowerCase();
      const dateStr = fmtDateTime(e.ts).toLowerCase();
      return name.includes(q) || pk.includes(q) || msg.includes(q) || dateStr.includes(q);
    });
  }

  const sorted = (() => {
    const copy = [...list];
    switch (eventsSort) {
      case 'old':  return copy.reverse();
      case 'type': return copy.sort((a, b) => (a.type || '').localeCompare(b.type || ''));
      case 'name': return copy.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      case 'new':
      default:     return copy;
    }
  })();

  count.textContent = `${sorted.length}`;

  if (!sorted.length) {
    let emptyText = selectedPeer ? t('noEventsForPeer') : t('noEvents');

    if (eventSearchQuery) {
      emptyText = tFormat('noEventsFound', { QUERY: eventSearchQuery });
    }

    const emptyHtml = `<div class="empty">${escapeHtml(emptyText)}</div>`;

    if (el.__lastHtml !== emptyHtml) {
      el.__lastHtml = emptyHtml;
      setHtml(el, emptyHtml);
    }
    return;
  } else {
    delete el.__lastHtml;
  }

  const icons = {
    online:         '<svg class="icon"><use href="icons/sprite.svg#icon-online"></use></svg>',
    offline:        '<svg class="icon"><use href="icons/sprite.svg#icon-offline"></use></svg>',
    roam:           '<svg class="icon"><use href="icons/sprite.svg#icon-roam"></use></svg>',
    error:          '<svg class="icon"><use href="icons/sprite.svg#icon-error"></use></svg>',
    client_created: '<svg class="icon"><use href="icons/sprite.svg#icon-created"></use></svg>',
    client_deleted: '<svg class="icon"><use href="icons/sprite.svg#icon-trash"></use></svg>'
  };
  const iconFallback = '<span style="color:var(--muted)">•</span>';

  const newestTs = sorted.reduce((m, e) => Math.max(m, eventTs(e)), 0);
  const isFirstRender = lastRenderedEventTs === 0;
  const shouldAnimate = !isFirstRender
    && eventsSort === 'new'
    && !selectedPeer
    && !eventSearchQuery;

  const html = sorted.map(e => {
    let cls = '';
    if (e.kind === 'client_created') cls = 'client_created';
    else if (e.kind === 'client_deleted') cls = 'client_deleted';
    else if (e.kind === 'silent') cls = 'error';
    else if (EVENT_TYPES.includes(e.type)) cls = e.type;

    const icon = icons[cls] || (e.kind && icons[e.kind]) || iconFallback;
    let typeText = e.type || '';
    if (typeText === 'online') typeText = t('evTypeOnline');
    else if (typeText === 'offline') typeText = t('evTypeOffline');
    else if (typeText === 'roam') typeText = t('evTypeRoam');
    else if (typeText === 'client') typeText = t('evTypeClient');
    else if (typeText === 'error') typeText = t('evTypeError');

    const ts = eventTs(e);
    const isNew = shouldAnimate && ts > lastRenderedEventTs;

    return `
  <div class="event ${cls} ${isNew ? 'event-new' : ''}">
  <span class="ts">${highlightText(fmtDateTime(e.ts), eventSearchQuery)}</span>
  <span class="icon">${icon}</span>
  <span class="type">${escapeHtml(typeText)}</span>
  <span class="msg">
      <b>${highlightText(e.name || e.pk || '', eventSearchQuery)}</b> —
      ${highlightText(localizeEventMessage(e), eventSearchQuery)}
  </span>
</div>`;
  }).join('');

  if (el.__lastHtml !== html) {
    el.__lastHtml = html;
    setHtml(el, html);
  }

  if (newestTs > lastRenderedEventTs) lastRenderedEventTs = newestTs;
}

// ═══════════════════════════════════════════════════════════════════════
// 12. REAL-TIME (SSE)
// ═══════════════════════════════════════════════════════════════════════

let eventSource = null;
let sseReconnectTimer = null;
let sseReconnectDelay = 2000;
let sseConnecting = false;

// Базовый URL из <base href> (например, "/wg-watch/").
function getBaseUrl() {
  const base = document.querySelector('base');
  return base ? base.href : '/';
}

function setDaemonStatus(isError) {
  const status = document.getElementById('daemonStatus');
  if (!status) return;

  const key = isError ? 'daemonStatusOffline' : 'daemonStatusOnline';
  status.dataset.i18n = key;
  status.textContent = t(key);
  // Используем те же классы online/offline, что и у статусов пиров.
  status.classList.toggle('online', !isError);
  status.classList.toggle('offline', isError);
}

function closeSSE() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (eventSource) {
    try { eventSource.close(); } catch (e) { /* ignore */ }
    eventSource = null;
  }
  sseConnecting = false;
}

function scheduleSSEReconnect() {
  if (sseReconnectTimer) return;
  const delay = sseReconnectDelay;
  sseReconnectDelay = Math.min(sseReconnectDelay * 1.5, 30000); // До 30 сек.
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    connectSSE();
  }, delay);
}

function connectSSE() {
  if (sseConnecting) return;
  sseConnecting = true;

  const streamUrl = getBaseUrl() + 'api/stream';
  console.log('[SSE] Connecting to:', streamUrl);

  try {
    eventSource = new EventSource(streamUrl);
  } catch (err) {
    console.error('[SSE] EventSource create failed:', err);
    sseConnecting = false;
    scheduleSSEReconnect();
    return;
  }

  eventSource.onopen = () => {
    console.log('[SSE] Connected');
    sseConnecting = false;
    sseReconnectDelay = 2000;
  };

  eventSource.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      const state = payload.state;

      // Проверяем флаг _daemon_alive от Flask
      const isDaemonDown = !state || state._daemon_alive === false || !state.iface || !state.iface.public_key || !!state.error;

      if (!isDaemonDown) {
        daemonDownNotified = false;
        lastState = state;

        const cmax = Number(lastState && lastState.limits && lastState.limits.client_name_max);
        if (Number.isFinite(cmax) && cmax > 0 && cmax !== clientNameMax) {
          clientNameMax = cmax;
          updateNameCounter();
        }

        updateClockOffset(lastState.server_time);

        const upNow = Number(lastState.uptime);
        if (Number.isFinite(upNow)) {
          if (lastDaemonUptime !== null && upNow < lastDaemonUptime) {
            resetChartsOnDaemonRestart();
          }
          lastDaemonUptime = upNow;
        }

        applyServerChartConfig(lastState);
        applyServerTraffic(lastState);

        renderStats(lastState);
        renderPeers(lastState);
        renderDaemonBanner(lastState);

        if (isBigChartOpen()) updateBigChart();

        setDaemonStatus(false);

        // Информация о WireGuard-интерфейсе.
        const pubkey = (state.iface && state.iface.public_key) || '';
        const port   = (state.iface && state.iface.listen_port) || '?';
        const hostKeyEl  = document.getElementById('hostPublicKey');
        const hostPortEl = document.getElementById('hostPort');

        if (hostKeyEl) {
          hostKeyEl.textContent = pubkey || '—';
          hostKeyEl.removeAttribute('data-title');
          hostKeyEl.removeAttribute('title');
        }

        if (hostPortEl) {
          hostPortEl.textContent = port;
        }

        const userEl = document.getElementById('userInfo');
        if (userEl) {
          userEl.textContent = state.user || '—';
        }

      } else {
        setDaemonStatus(true);

        // Сбрасываем информацию о WireGuard-интерфейсе.
        const hostKeyEl  = document.getElementById('hostPublicKey');
        const hostPortEl = document.getElementById('hostPort');

        if (hostKeyEl) {
          hostKeyEl.textContent = '—';
          hostKeyEl.removeAttribute('data-title');
        }

        if (hostPortEl) {
          hostPortEl.textContent = '—';
        }

        const userEl = document.getElementById('userInfo');
        if (userEl) {
          userEl.textContent = '—';
        }

        renderDaemonBanner({ uptime: null });
        renderStats({ peers: [] });

        const container = document.getElementById('peers');
        if (container) container.innerHTML = '';

        lastEvents = [];
        renderEventsFeed();

        if (!daemonDownNotified) {
          daemonDownNotified = true;
          showToast(t('daemonDownShort') || 'Daemon unavailable', 'error');
        }
      }

      if (payload.events !== undefined && !isDaemonDown) {
        lastEvents = payload.events;
        renderEventsFeed();
      }

    } catch (err) {
      console.error('[SSE] Parse error:', err);
    }
  };

  eventSource.onerror = (err) => {
    console.warn('[SSE] Connection error, will reconnect:', err);
    closeSSE();
    setDaemonStatus(true);
    checkSession();
    scheduleSSEReconnect();
  };
}

function initRealtime() {
  if (window.EventSource) {
    connectSSE();
  } else {
    console.error('[SSE] EventSource not supported by this browser.');
  }
}

// ─── Проверка сессии ─────────────────────────────────────────────────
// /api/sign под @login_required: если кука живая — вернёт 200 с verified:true,
// если мёртвая — 401, и apiFetch сам редиректит на логин.
let sessionCheckTimer = null;
let sessionValidated = false;
const SESSION_CHECK_INTERVAL_MS = 60000; // 1 Минута.

async function checkSession() {
  try {
    const data = await apiFetch('api/sign');
    if (data && data.verified) {
      sessionValidated = true;
    }
  } catch (e) {
    // 401 → apiFetch уже ушёл на login?expired=1
    // сеть/таймаут → молча пропускаем.
  }
}

function startSessionCheck() {
  if (sessionCheckTimer) clearInterval(sessionCheckTimer);
  sessionCheckTimer = setInterval(() => {
    if (sessionValidated && !document.hidden) checkSession();
  }, SESSION_CHECK_INTERVAL_MS);
}

function tickClock() {
  const el = document.getElementById('clock');
  if (el) el.textContent = fmtTime(new Date());
}

// ═══════════════════════════════════════════════════════════════════════
// 13. ЯЗЫК
// ═══════════════════════════════════════════════════════════════════════

function applyLang(lang) {
  setLang(lang);

  document.querySelectorAll("#langToggle button").forEach(b => {
    const on = b.dataset.lang === lang;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });

  document.title = t('title');
  applyStaticI18n();

  if (lastState) {
    const statsEl = document.getElementById('stats');
    if (statsEl) {
      statsEl.innerHTML = '';
      statsEl.__html = '';
    }
    renderStats(lastState);

    const peersContainer = document.getElementById('peers');
    if (peersContainer) {
      peersContainer.innerHTML = '';
      peersContainer.__html = '';
    }
    renderPeers(lastState);
  }

  renderEventsFeed();
  refreshBigChartOnLang(lang);
}

// ═══════════════════════════════════════════════════════════════════════
// 14. МОДАЛКИ
// ═══════════════════════════════════════════════════════════════════════

const createModal       = document.getElementById('createModal');
const deleteModal       = document.getElementById('deleteModal');
const clearEventsModal  = document.getElementById('clearEventsModal');
const bigChartModal     = document.getElementById('bigChartModal');
const newClientName     = document.getElementById('newClientName');
const btnConfirmCreate  = document.getElementById('btnConfirmCreate');
const btnConfirmDelete  = document.getElementById('btnConfirmDelete');
const deleteClientName  = document.getElementById('deleteClientName');

function openModal(el) {
  if (!el) return;
  modalReturnFocus = document.activeElement;
  el.classList.add('visible');
}

function closeModal(el) {
  if (!el || !el.classList.contains('visible')) return;
  el.classList.remove('visible');

  if (el === bigChartModal) closeBigChart();

  if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') {
    modalReturnFocus.focus();
  }
  modalReturnFocus = null;
}

document.getElementById('btnCreateClient').addEventListener('click', () => {
  newClientName.value = '';
  updateNameCounter();
  openModal(createModal);
  setTimeout(() => newClientName.focus(), 50);
});

document.querySelectorAll('.modal-btn.cancel').forEach(btn => {
  btn.addEventListener('click', () => {
    closeModal(btn.closest('.modal-overlay'));
  });
});

[createModal, deleteModal, clearEventsModal, bigChartModal].forEach(modal => {
  if (!modal) return;
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal(modal);
  });
});

document.querySelectorAll('select').forEach(select => {
  select.addEventListener('change', function () {
    this.blur();
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal(createModal);
    closeModal(deleteModal);
    closeModal(clearEventsModal);
    closeModal(bigChartModal);
  }
});

btnConfirmCreate.addEventListener('click', async () => {
  const name = newClientName.value.trim();
  if (!name) {
    showToast(t('errEmptyName'), 'error');
    return;
  }
  if (name.length > clientNameMax) {
    showToast(tFormat('errNameTooLong', { MAX: clientNameMax }), 'error');
    updateNameCounter();
    return;
  }
  btnConfirmCreate.disabled = true;
  btnConfirmCreate.textContent = '...';

  try {
    const { ok, data } = await createClient(name);

    if (ok && data && data.ok) {
      closeModal(createModal);
      showToast(tFormat('clientCreated', { NAME: name }), 'success');
      // Данные обновятся через SSE автоматически
    } else {
      const d = data || {};
      const localized = translateError(d.error);
      let msg;
      if (localized !== d.error) {
        msg = localized;
      } else if (d.message && d.message !== d.error) {
        msg = d.message;
      } else {
        msg = t('errInternal');
      }
      showToast(msg, 'error');
    }
  } catch (err) {
    showToast(t('createError') + ': ' + err.message, 'error');
  } finally {
    btnConfirmCreate.disabled = false;
    btnConfirmCreate.textContent = t('create');
  }
});

btnConfirmDelete.addEventListener('click', async () => {
  if (!clientToDelete) return;
  const nameToDelete = clientToDelete;

  btnConfirmDelete.disabled = true;
  btnConfirmDelete.textContent = '...';

  try {
    const { ok, data } = await deleteClient(nameToDelete);

    if (ok && data && data.ok) {
      closeModal(deleteModal);
      showToast(tFormat('clientDeleted', { NAME: nameToDelete }), 'success');

      let deletedPk = null;
      if (lastState && lastState.peers) {
        const peer = lastState.peers.find(p => p.name === nameToDelete || p.pubkey === nameToDelete);
        if (peer && peer.pubkey) deletedPk = peer.pubkey;
      }

      deletedPeers.add(nameToDelete);
      if (deletedPk) deletedPeers.add(deletedPk);

      if (lastState && lastState.peers) {
        lastState.peers = lastState.peers.filter(p =>
          p.name !== nameToDelete && p.pubkey !== nameToDelete
        );
        renderStats(lastState);
        renderPeers(lastState);
      }

      setTimeout(() => {
        deletedPeers.delete(nameToDelete);
        if (deletedPk) deletedPeers.delete(deletedPk);
      }, 5000);
    } else {
      const d = data || {};
      const localized = translateError(d.error);
      const msg = (localized !== d.error) ? localized : (d.message || localized);
      showToast(msg, 'error');
    }
  } catch (err) {
    showToast(t('deleteError') + ': ' + err.message, 'error');
  } finally {
    btnConfirmDelete.disabled = false;
    btnConfirmDelete.textContent = t('delete');
  }
});

newClientName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnConfirmCreate.click();
});

function updateNameCounter() {
  const counter = document.getElementById('nameCounter');
  if (!counter) return;
  const len = (newClientName.value || '').length;
  counter.textContent = `${len}/${clientNameMax}`;
  counter.classList.toggle('over', len > clientNameMax);
}
newClientName.addEventListener('input', updateNameCounter);

// ═══════════════════════════════════════════════════════════════════════
// 15. ОБРАБОТЧИКИ UI
// ═══════════════════════════════════════════════════════════════════════

document.getElementById('tabs').addEventListener('click', e => {
  const tb = e.target.closest('.tab');
  if (!tb) return;

  document.querySelectorAll('.tab').forEach(x => {
    x.classList.toggle('active', x === tb);
    x.setAttribute('aria-pressed', String(x === tb));
  });

  filter = tb.dataset.filter;
  if (lastState) renderPeers(lastState);
});

document.getElementById('themeToggle').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  applyTheme(b.dataset.theme);
});

document.getElementById('langToggle').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  applyLang(b.dataset.lang);
});

const downloadBtn = document.getElementById('downloadBtn');
if (downloadBtn) {
  const downloadLogs = async () => {
    if (downloadBtn.disabled) return;
    downloadBtn.disabled = true;
    try {
      const res = await downloadEvents();
      if (res.ok) {
        showToast(t('eventsDownloaded'), 'success');
      } else if (res.empty) {
        showToast(t('eventsLogEmpty'), 'error');
      } else if (res.error === 'too_many_requests') {
        showToast(t('errTooManyRequests'), 'error');
      } else {
        const localized = translateError(res.error);
        showToast(localized !== res.error ? localized : t('downloadError'), 'error');
      }
    } catch (err) {
      showToast(t('downloadError'), 'error');
    } finally {
      downloadBtn.disabled = false;
    }
  };
  downloadBtn.addEventListener('click', downloadLogs);
  downloadBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      downloadLogs();
    }
  });
}

const logoutBtn = document.getElementById('logoutLink');
if (logoutBtn) {
  logoutBtn.addEventListener('click', () => { logout(); });
  logoutBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); logout(); }
  });
}

document.getElementById('peers').addEventListener('click', e => {
  const btnHint = e.target.closest('.hint');
  if (btnHint) {
    e.stopPropagation();
    const pubkey = btnHint.dataset.pubkey;
    if (pubkey) {
      copyText(pubkey).then(() => {
        const card = btnHint.closest('.peer');
        const peerName = card ? card.dataset.peerKey : 'client';
        showToast(tFormat('pubkeyCopied', { NAME: peerName }), 'success');
        if (btnHint._hideTimer) clearTimeout(btnHint._hideTimer);
        if (!btnHint.dataset.originalHtml) {
          btnHint.dataset.originalHtml = btnHint.innerHTML;
        }
        btnHint.innerHTML = '<svg class="icon"><use href="icons/sprite.svg#icon-created"></use></svg>';
        btnHint._hideTimer = setTimeout(() => {
          if (btnHint.isConnected && btnHint.dataset.originalHtml) {
            btnHint.innerHTML = btnHint.dataset.originalHtml;
            delete btnHint.dataset.originalHtml;
          }
          btnHint._hideTimer = null;
        }, 2000);
      }).catch(err => {
        const m = t('copyError');
        showToast(m && m !== 'copyError' ? m : 'Copy failed', 'error');
      });
    }
    return;
  }

  const btnDl = e.target.closest('.btn-download');
  if (btnDl) {
    e.stopPropagation();
    const card = btnDl.closest('.peer');
    if (!card) return;
    const name = card.dataset.peerKey;
    if (name) {
      (async () => {
        try {
          const { ok, data } = await downloadClientConfig(name);
          if (ok) {
            showToast(tFormat('configDownloaded', { NAME: name }), 'success');
            return;
          }
          const d = data || {};
          const localized = translateError(d.error);
          const msg = (localized !== d.error) ? localized : (d.message || localized);
          showToast(msg, 'error');
        } catch (err) {
          showToast(t('errManagerUnreachable'), 'error');
        }
      })();
    }
    return;
  }

  const btnQr = e.target.closest('.btn-qr');
  if (btnQr) {
    e.stopPropagation();
    const card = btnQr.closest('.peer');
    if (!card) return;
    const name = card.dataset.peerKey;
    if (name) openQRModal(name);
    return;
  }

  const btnDel = e.target.closest('.btn-delete');
  if (btnDel) {
    e.stopPropagation();
    const card = btnDel.closest('.peer');
    if (!card) return;
    clientToDelete = card.dataset.peerKey;
    const nameEl = card.querySelector('.name');
    const displayName = nameEl ? nameEl.textContent : (clientToDelete || '');
    if (deleteClientName) deleteClientName.textContent = tFormat('deleteClientBody', { NAME: displayName });
    openModal(deleteModal);
    return;
  }

  const card = e.target.closest('.peer');
  if (!card) return;
  const key = card.dataset.peerKey || '';
  if (!key) return;
  selectedPeer = (selectedPeer === key) ? null : key;
  selectedPk = selectedPeer === null ? null : (card.dataset.peerPk || null);
  if (lastState) renderPeers(lastState);
  renderEventsFeed();
});

document.getElementById('eventsSort').addEventListener('change', e => {
  eventsSort = e.target.value;
  renderEventsFeed();
  e.target.blur();
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target;
  if (!el || !el.classList || !(el.classList.contains('peer') || el.classList.contains('tab'))) return;
  e.preventDefault();
  el.click();
});

const eventsTruncate        = document.getElementById('eventsTruncate');
const btnConfirmClearEvents = document.getElementById('btnConfirmClearEvents');

const peerSearchInput = document.getElementById('peerSearchInput');
if (peerSearchInput) {
    peerSearchInput.addEventListener('input', (e) => {
        peerSearchQuery = e.target.value.trim();
        if (lastState) renderPeers(lastState);
    });
}

const eventSearchInput = document.getElementById('eventSearchInput');
if (eventSearchInput) {
  eventSearchInput.addEventListener('input', (e) => {
    eventSearchQuery = e.target.value.trim();
    renderEventsFeed();
  });
}

document.getElementById('eventsClear').addEventListener('click', () => {
  selectedPeer = null;
  selectedPk = null;
  peerSearchQuery = '';
  eventSearchQuery = '';
  if (peerSearchInput) peerSearchInput.value = '';
  if (eventSearchInput) eventSearchInput.value = '';
  if (lastState) renderPeers(lastState);
  renderEventsFeed();
});

if (eventsTruncate) {
  eventsTruncate.addEventListener('click', (e) => {
    openModal(clearEventsModal);
    e.currentTarget.blur();
  });
}

if (btnConfirmClearEvents) {
  btnConfirmClearEvents.addEventListener('click', async () => {
    btnConfirmClearEvents.disabled = true;
    btnConfirmClearEvents.textContent = '...';

    try {
      const { ok } = await clearEvents();

      if (ok) {
        closeModal(clearEventsModal);
        showToast(t('eventsCleared'), 'success');
      } else {
        showToast(t('clearEventsError'), 'error');
      }
    } catch (err) {
      showToast(t('clearEventsError'), 'error');
    } finally {
      btnConfirmClearEvents.disabled = false;
      btnConfirmClearEvents.textContent = t('clearEventsBtn');
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════
// 16. ТУЛТИПЫ
// ═══════════════════════════════════════════════════════════════════════

(function initTooltips() {
  const tooltip = document.createElement('div');
  tooltip.className = 'custom-tooltip';
  document.body.appendChild(tooltip);

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes' && mutation.attributeName === 'title') {
        const el = mutation.target;
        if (el.hasAttribute('title')) {
          const text = el.getAttribute('title');
          if (text) el.setAttribute('data-title', text);
          el.removeAttribute('title');
        }
      } else if (mutation.type === 'childList') {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) {
            if (node.hasAttribute('title')) {
              const text = node.getAttribute('title');
              if (text) node.setAttribute('data-title', text);
              node.removeAttribute('title');
            }
            node.querySelectorAll('[title]').forEach(child => {
              const text = child.getAttribute('title');
              if (text) child.setAttribute('data-title', text);
              child.removeAttribute('title');
            });
          }
        }
      }
    }
  });

  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['title'],
    childList: true,
    subtree: true
  });

  function show(e) {
    const el = e.target.closest('[title], [data-title]');

    if (el && (el.closest('#qr-modal') || el.closest('#qr-container'))) {
      tooltip.classList.remove('visible');
      return;
    }

    if (!el) {
      tooltip.classList.remove('visible');
      return;
    }

    let text = el.getAttribute('title') || el.getAttribute('data-title');
    if (!text) {
      tooltip.classList.remove('visible');
      return;
    }

    if (el.hasAttribute('title')) {
      el.setAttribute('data-title', text);
      el.removeAttribute('title');
    }

    tooltip.textContent = text.replace(/\s*\n\s*/g, '  ·  ');

    const rect = el.getBoundingClientRect();
    tooltip.style.opacity = '0';
    tooltip.classList.add('visible');

    const tRect = tooltip.getBoundingClientRect();
    let top = rect.top - tRect.height - 8;
    let left = rect.left + (rect.width / 2) - (tRect.width / 2);

    if (top < 8) top = rect.bottom + 8;
    if (top + tRect.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - tRect.height - 8);
    if (left < 8) left = 8;
    if (left + tRect.width > window.innerWidth - 8) {
      left = window.innerWidth - tRect.width - 8;
    }

    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
    tooltip.style.opacity = '';
  }

  function hide() {
    tooltip.classList.remove('visible');
  }

  document.addEventListener('mouseover', show);
  document.addEventListener('mouseout', hide);
  document.addEventListener('scroll', hide, { passive: true });
  document.addEventListener('mousedown', hide);

  document.addEventListener('touchstart', (e) => {
    show(e);
    setTimeout(hide, 1500);
  }, { passive: true });
})();

// ═══════════════════════════════════════════════════════════════════════
// 17. ТОЧКА ВХОДА
// ═══════════════════════════════════════════════════════════════════════

(function init() {
  applyTheme(safeGetItem("wgwatch.theme") || "auto");

  initCharts({
    t, tFormat,
    humanBytes, humanDuration, escapeHtml, niceCeil,
    currentLang,
    fetchTrafficHistory,
    getLastState: () => lastState,
    SPARK_WINDOW_MS: SPARK_WINDOW_MS_DEFAULT,
    SPARK_NO_DATA_TIMEOUT_MS: SPARK_NO_DATA_TIMEOUT_MS_DEFAULT,
    BIG_CHART_MAX_MS: BIG_CHART_MAX_MS_DEFAULT,
    HISTORY_PROBE_MS: HISTORY_PROBE_MS_DEFAULT,
  });

  applyLang(detectLang());
  initQRModalHandlers();

  tickClock();
  setInterval(tickClock, CLOCK_MS);

  // Инициализируем SSE.
  initRealtime();
  // Редкая проверка сессии: ловит очистку/истечение куки и редиректит на логин.
  startSessionCheck();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkSession(); // вернулись на вкладку — проверить сразу.
  });
})();
