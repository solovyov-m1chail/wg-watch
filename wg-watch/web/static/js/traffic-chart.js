// Файл: /opt/wg-watch/web/static/js/traffic-chart.js
// Графики трафика для wg-watch.
// Включает спарклайны в карточках пиров и детальный график истории.
// Особенности:
// 1. Адаптивная производительность (автоопределение мощности устройства).
// 2. Корректная отрисовка разрывов (простоев) без перемычек линий.
// 3. Оптимизация памяти и CPU (downsampling с защитой границ сегментов).
// 4. Синхронизация настроек глубины истории с сервером.

// ═══════════════════════════════════════════════════════════════════════
// 1. ЗАВИСИМОСТИ (заполняются в initCharts из app.js)
// ═══════════════════════════════════════════════════════════════════════

const deps = {
  t: (k) => k,
  tFormat: (k, p) => k,
  humanBytes: (v) => String(v),
  humanDuration: (v) => String(v),
  escapeHtml: (s) => String(s),
  niceCeil: (v) => v,
  fmtRate: null,
  fmtClock: null,
  currentLang: 'ru',
  fetchTrafficHistory: async () => null,
  getLastState: () => null,
};

let depsReady = false;

// ═══════════════════════════════════════════════════════════════════════
// 2. КОНСТАНТЫ И ПАРАМЕТРЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── Детектор мощности устройства ────────────────────────────────────
// Определяем класс оборудования один раз при загрузке модуля.
// cores <= 2 считаем слабым ПК, cores >= 4 — нормальным.
const HW_CORES = navigator.hardwareConcurrency || 4;
const IS_LOW_END_DEVICE = HW_CORES <= 2;

// ─── Спарклайны ──────────────────────────────────────────────────────
// На слабых устройствах уменьшаем окно просмотра, чтобы меньше точек держать в памяти.
let SPARK_WINDOW_MS          = IS_LOW_END_DEVICE ? 60000 : 120000;
const SPARK_MIN_SCALE        = 2000;
const SPARK_W                = 100;
const SPARK_H                = 24;
const SPARK_PAD              = 2;
const SPARK_NOISE_BPS        = 1024;
let SPARK_NO_DATA_TIMEOUT_MS = IS_LOW_END_DEVICE ? 30000 : 60000;
const trafficHistory         = new Map();

// ─── Большой график ──────────────────────────────────────────────────
let clockOffsetMs         = 0;
let lastDaemonUptime      = null;
let HISTORY_PROBE_MS      = 10 * 1000;
const historyProbe        = new Map();
let bigChartOpening       = false;
let bigChartPk            = null;
let bigChartIsRx          = null;
let chartMetrics          = { h: 0, padLeft: 92, padBottom: 40, padTop: 20, padL: 30, padR: 36, chartW: 0, chartH: 0, plotW: 0 };
const BIG_CHART_Y_SCALE   = 'sqrt';
const BIG_CHART_Y_POWER   = 0.3;
const BIG_CHART_LOG_FLOOR = 100;

// ─── Параметры сглаживания и прореживания ────────────────────────────
// На слабых ПК отключаем кривые Безье (дорого считать) и увеличиваем шаг биннинга.
const USE_SMOOTHING         = !IS_LOW_END_DEVICE;
const BIG_CHART_SMOOTH_PX   = IS_LOW_END_DEVICE ? 5 : 2; // Минимальный шаг для объединения точек.
const MAX_POINTS_TO_DRAW    = IS_LOW_END_DEVICE ? 800 : 2000; // Жесткий лимит на количество сегментов пути.
const BIG_CHART_PX_PER_MIN  = 50;
const BIG_CHART_PX_MAX      = 120;
const BIG_CHART_TARGET_W    = 6000;
const BIG_CHART_BREAK_MS    = 2 * 60 * 1000;
const BIG_CHART_BREAK_PX    = 110;
const BIG_CHART_PAD_MS      = 60 * 1000;
const BIG_CHART_ACTIVE_BPS  = 512;
const BIG_CHART_BIN_JUMP_PX = 5;
let bigChartModel           = null;
let bigChartScroll          = null;
let bigChartInner           = null;
let bigChartSvg             = null;
let bigChartPxLast          = 0;
let bigChartStickEnd        = false;
let bigChartTouching        = false;
let bigChartDrag            = null;

// Глубина истории: на слабых ПК держим меньше данных в RAM.
let BIG_CHART_MAX_MS        = IS_LOW_END_DEVICE ? (2 * 60 * 60 * 1000) : (6 * 60 * 60 * 1000);

// ─── Авто-обновление большого графика ────────────────────────────────
// Внутренний таймер модуля: раз в этот интервал перерисовывает открытый
// график, читая свежие данные из trafficHistory. Работает независимо от
// того, как часто app.js вызывает updateBigChart().
// На слабых устройствах обновляемся реже, чтобы дать CPU передохнуть.
const BIG_CHART_UPDATE_INTERVAL_MS = IS_LOW_END_DEVICE ? 2000 : 1000;
let bigChartLastUpdate = 0;
let bigChartAutoTimer  = null;

// Элементы модалки большого графика (находятся в DOM на уровне модуля, как в старом app.js).
let bigChartModal      = null;
let bigChartContainer  = null;
let bigChartTitle      = null;

// ═══════════════════════════════════════════════════════════════════════
// 3. ВРЕМЯ И ДАТА СЕРВЕРА
// ═══════════════════════════════════════════════════════════════════════

// ─── Текущее время по часам сервера ──────────────────────────────────
function nowMs() {
  return Date.now() + clockOffsetMs;
}

function serverNowMs() {
  return nowMs();
}

// ─── Поправка часов по server_time ───────────────────────────────────
function updateClockOffset(serverTime) {
  const st = serverTime ? Date.parse(serverTime) : NaN;
  if (!Number.isFinite(st)) return;
  const off = st + 500 - Date.now();
  if (!clockOffsetMs || Math.abs(off - clockOffsetMs) > 5000) clockOffsetMs = off;
  else clockOffsetMs += (off - clockOffsetMs) * 0.2;
}

// ─── Формат даты для заголовка графика ───────────────────────────────
// DD.MM.YYYY HH:MM:SS — чтобы период читался однозначно, с годом.
function fmtHeaderDate(ms) {
  const d = new Date(ms);
  const dd   = String(d.getDate()).padStart(2, '0');
  const mo   = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh   = String(d.getHours()).padStart(2, '0');
  const mm   = String(d.getMinutes()).padStart(2, '0');
  const ss   = String(d.getSeconds()).padStart(2, '0');
  return `${dd}.${mo}.${yyyy} (${hh}:${mm}:${ss})`;
}

// ─── Обновление заголовка с периодом и профилем ──────────────────────
function updateBigChartTitle() {
  if (!bigChartPk || !bigChartTitle) return;

  const state = deps.getLastState();
  const peer = state?.peers?.find(p => p.pubkey === bigChartPk);
  const displayName = peer ? (peer.name || bigChartPk.slice(0, 8)) : bigChartPk.slice(0, 8);

  const h = trafficHistory.get(bigChartPk);
  const all = h?.all || [];

  // ОПРЕДЕЛЯЕМ КЛАСС ЦВЕТА ПО МОЩНОСТИ УСТРОЙСТВА (а не по RX/TX)
  // high -> зеленый (success), low -> красный (danger)
  const profileClass = IS_LOW_END_DEVICE ? 'chart-profile-low' : 'chart-profile-high';

  // Получаем локализованные значения профиля.
  const profileText = IS_LOW_END_DEVICE
    ? deps.t('profileLow')   // "НИЗКИЙ" / "LOW"
    : deps.t('profileHigh'); // "ВЫСОКИЙ" / "HIGH"

  const labelPrefix = deps.t('profileLabel'); // "Профиль" / "Profile"

  // Формируем основную часть заголовка (Тип трафика + Имя).
  let htmlContent = `
    <div class="chart-title-main">
      ${bigChartIsRx ? deps.t('bigChartRxTitle') : deps.t('bigChartTxTitle')}:
      <span class="chart-peer-name">${deps.escapeHtml(displayName)}</span>
    </div>
  `;

  // Добавляем профиль (с цветным бейджем).
  // Используем profileClass вместо colorClass
  htmlContent += `
    <div class="chart-meta-row">
      <span class="chart-meta-label">${labelPrefix}:</span>
      <span class="chart-profile-badge ${profileClass}">${profileText}</span>
    </div>
  `;

  // Добавляем период, если есть данные.
  if (all.length >= 2) {
    const t0 = all[0].t;
    const t1 = all[all.length - 1].t;
    htmlContent += `
      <div class="chart-meta-row">
        <span class="chart-meta-label">${deps.t('period')}:</span>
        <span>${fmtHeaderDate(t0)} - ${fmtHeaderDate(t1)}</span>
      </div>
    `;
  }

  const hours = Math.floor(BIG_CHART_MAX_MS / (1000 * 60 * 60));
  const mins = Math.floor((BIG_CHART_MAX_MS % (1000 * 60 * 60)) / (1000 * 60));
  const sec = Math.floor((BIG_CHART_MAX_MS % (1000 * 60)) / 1000);
  let storageStr = '';
  if (hours > 0) storageStr += `${hours}${deps.t('hrShort')}`;
  if (mins > 0) storageStr += ` ${mins}${deps.t('minShort')}`;
  if (sec > 0)  storageStr += ` ${sec}${deps.t('secShort')}`;

  if (storageStr.trim()) {
     htmlContent += `
      <div class="chart-meta-row chart-storage-info">
        <span class="chart-meta-label">${deps.t('historyStorage')}:</span>
        <span>${storageStr.trim()}</span>
      </div>
    `;
  }

  bigChartTitle.innerHTML = htmlContent;
}

// ═══════════════════════════════════════════════════════════════════════
// 4. ТРАФИК: РАЗБОР И ХРАНЕНИЕ
// ═══════════════════════════════════════════════════════════════════════

// ─── Безопасное значение скорости ────────────────────────────────────
function safeRate(v) {
  v = Number(v);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// ─── Сколько истории держать в памяти для пира ───────────────────────
function bigKeepMs(pk) {
  return pk === bigChartPk ? BIG_CHART_MAX_MS * 2 : BIG_CHART_MAX_MS;
}

// ─── Разбор трафика, пришедшего с сервера ────────────────────────────
function applyServerTraffic(state) {
  const now = nowMs();
  const cutoff = now - SPARK_WINDOW_MS;
  const incoming = (state && state.traffic) || {};
  const alive = new Set(Object.keys(incoming));

  for (const [pk, samples] of Object.entries(incoming)) {
    if (!Array.isArray(samples)) continue;
    const h = trafficHistory.get(pk) || { samples: [], all: [] };

    // Парсим только если есть новые данные или массив пуст.
    // На слабых ПК стараемся избегать лишних sort(), если порядок уже сохранен сервером.
    const parsed = samples
      .map(s => Array.isArray(s) && s.length >= 3
        ? { t: Number(s[0]) * 1000, rx: safeRate(s[1]), tx: safeRate(s[2]) }
        : null)
      .filter(s => s && Number.isFinite(s.t));

    // Сортировка нужна только если мы не уверены в порядке.
    // Обычно SSE приходит хронологически, но для безопасности оставляем,
    // однако на слабых устройствах можно попробовать оптимизировать проверку.
    let sorted = true;
    for (let i = 1; i < parsed.length; i++) {
      if (parsed[i].t < parsed[i - 1].t) { sorted = false; break; }
    }
    if (!sorted) parsed.sort((a, b) => a.t - b.t);

    // Короткое окно — для спарклайнов.
    h.samples = parsed.filter(s => s.t >= cutoff);

    // Длинная история — для большого графика: дописываем только новые точки.
    const all = h.all || [];
    let lastT = all.length ? all[all.length - 1].t : 0;
    for (const s of parsed) {
      if (s.t > lastT) { all.push(s); lastT = s.t; }
    }
    const bigCutoff = now - bigKeepMs(pk);
    let drop = 0;
    while (drop < all.length && all[drop].t < bigCutoff) drop++;
    if (drop) all.splice(0, drop);
    h.all = all;

    trafficHistory.set(pk, h);
  }

  // Пиры без свежих точек: короткий ряд усыхает, длинную историю храним, пока не устареет.
  const existing = new Set(((state && state.peers) || []).map(p => p.pubkey));
  for (const pk of Array.from(trafficHistory.keys())) {
    if (alive.has(pk)) continue;
    const h = trafficHistory.get(pk);
    if (!h || !existing.has(pk)) {
      trafficHistory.delete(pk);
      continue;
    }
    h.samples = (h.samples || []).filter(s => s.t >= cutoff);
    const keepCutoff = now - bigKeepMs(pk);
    h.all = (h.all || []).filter(s => s.t >= keepCutoff);
    if (!h.all.length) trafficHistory.delete(pk);
  }

  // Сохраняем флаг наличия длинной истории из SSE (history_available).
  // Это позволяет фронту знать, есть ли история, без загрузки точек.
  if (state && state.history_available) {
    for (const [pk, hasHistory] of Object.entries(state.history_available)) {
      const h = trafficHistory.get(pk) || { samples: [], all: [], _hasHistory: false };
      h._hasHistory = !!hasHistory;
      trafficHistory.set(pk, h);
    }
  }
}

// ─── Сброс истории при перезапуске демона ────────────────────────────
function resetChartsOnDaemonRestart() {
  trafficHistory.clear();
  historyProbe.clear();
  lastDaemonUptime = null;
}

// ─── Фоновая проверка истории на сервере ─────────────────────────────
function probeHistory(state) {
  const now = Date.now();
  const present = new Set(((state && state.peers) || []).map(p => p.pubkey));
  for (const pk of Array.from(historyProbe.keys())) if (!present.has(pk)) historyProbe.delete(pk);

  for (const p of ((state && state.peers) || [])) {
    const h = trafficHistory.get(p.pubkey);
    if (h && (h.all || []).length >= 2) continue;
    const last = historyProbe.get(p.pubkey) || 0;
    if (now - last < HISTORY_PROBE_MS) continue;
    historyProbe.set(p.pubkey, now);
    loadBigChartHistory(p.pubkey);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 5. СПАРКЛАЙНЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── Заглушка мини-графика ───────────────────────────────────────────
function emptySparkHtml(pk) {
  const h = trafficHistory.get(pk);
  // Приоритет: если есть реальные точки — показываем "Показать историю".
  // Иначе — используем флаг из SSE (history_available).
  const hasHistory = (h && (h.all || []).length >= 2) || (h && h._hasHistory);
  const cls = hasHistory ? 'sparkline-container sparkline-empty has-history' : 'sparkline-container sparkline-empty';
  const text = hasHistory ? deps.t('showHistory') : deps.t('noData');
  return `<div class="${cls}"><span>${deps.escapeHtml(text)}</span></div>`;
}

// ─── Ряд для спарклайна ──────────────────────────────────────────────
function sparkSeries(s, key, end) {
  const dts = [];
  for (let i = 0; i < s.length - 1; i++) {
    const dt = s[i + 1].t - s[i].t;
    if (dt > 0 && dt <= 10000) dts.push(dt);
  }
  dts.sort((a, b) => a - b);
  const med = dts.length ? dts[dts.length >> 1] : 2000;
  const step = Math.min(Math.max(med, 1000), 5000);
  const gap = step * 3;
  const t0 = end - SPARK_WINDOW_MS;
  const val = (x) => (x[key] >= SPARK_NOISE_BPS ? x[key] : 0);

  const out = [];
  if (s[0].t - t0 > gap) {
    out.push({ t: t0, v: 0 });
    out.push({ t: s[0].t - step, v: 0 });
  }
  for (let i = 0; i < s.length; i++) {
    out.push({ t: s[i].t, v: val(s[i]) });
    const next = s[i + 1];
    if (next && next.t - s[i].t > gap) {
      out.push({ t: s[i].t + step, v: 0 });
      out.push({ t: next.t - step, v: 0 });
    }
  }
  const last = s[s.length - 1];
  if (end - last.t > gap) {
    out.push({ t: last.t + step, v: 0 });
    out.push({ t: end, v: 0 });
  }
  return out;
}

// ─── Мини-график в карточке пира ─────────────────────────────────────
function renderSparkline(pk, isRx, isOnline) {
  const key = isRx ? 'rx' : 'tx';
  const h = trafficHistory.get(pk);
  const s = h ? h.samples : [];

  // Быстрая проверка на наличие значимых данных.
  let peak = 0;
  let lastSignificantT = 0;
  for (let i = 0; i < s.length; i++) {
    const v = s[i][key];
    if (v >= SPARK_NOISE_BPS) {
      if (v > peak) peak = v;
      lastSignificantT = s[i].t;
    }
  }

  const now = nowMs();
  if (s.length < 2 || peak === 0 || (now - lastSignificantT) > SPARK_NO_DATA_TIMEOUT_MS) {
    return '';
  }

  const base = SPARK_H - SPARK_PAD;
  const end = now;
  const scale = deps.niceCeil(Math.max(peak, SPARK_MIN_SCALE));

  // Генерируем строку points напрямую, избегая создания промежуточных объектов где возможно.
  const ptsArr = sparkSeries(s, key, end);
  const ptsStr = ptsArr.map(x => {
    const px = Math.min(Math.max(SPARK_W - ((end - x.t) / SPARK_WINDOW_MS) * SPARK_W, 0), SPARK_W);
    const py = base - (x.v / scale) * (SPARK_H - 2 * SPARK_PAD);
    return `${px.toFixed(1)},${py.toFixed(1)}`;
  }).join(' ');

  const fillPts = `${ptsStr} ${SPARK_W},${base} 0,${base}`;
  const fillClass = isRx ? 'rx-fill' : 'tx-fill';
  const fill = `<polygon class="${fillClass}" points="${fillPts}"/>`;

  const cls = isRx
    ? (isOnline ? 'rx-line' : 'rx-line spark-stale')
    : (isOnline ? 'tx-line' : 'tx-line spark-stale');
  const line = `<polyline class="${cls}" points="${ptsStr}"/>`;
  const tip = `${isRx ? deps.t('rxTitle') : deps.t('txTitle')} ·` +
    deps.tFormat('sparkTitle', { SEC: SPARK_WINDOW_MS / 1000, PEAK: deps.humanBytes(peak) });
  const sparkHash = cls + '|' + ptsStr;
  return ` <div class="sparkline-container" title="${deps.escapeHtml(tip)}" data-spark-hash="${sparkHash}">
 <svg viewBox="0 0 ${SPARK_W} ${SPARK_H}" preserveAspectRatio="none" aria-hidden="true">
 <line class="spark-base" x1="0" y1="${base}" x2="${SPARK_W}" y2="${base}"/>
 ${fill}
 ${line}
 </svg>
</div>`;
}

// ─── Обновление контейнера спарклайна in-place ───────────────────────
function setSparkHtml(container, html) {
  if (container.__sparkHtml === html) return;
  container.__sparkHtml = html;
  const oldPoly = container.querySelector('polyline');
  if (oldPoly && html.includes('<polyline')) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const newBox  = tpl.content.firstElementChild;
    const newPoly = tpl.content.querySelector('polyline');
    const oldBox  = container.firstElementChild;
    if (newBox && newPoly && oldBox &&
      oldBox.className === newBox.className &&
      oldPoly.getAttribute('class') === newPoly.getAttribute('class')) {

      oldPoly.setAttribute('points', newPoly.getAttribute('points') || '');

      const oldFill = container.querySelector('polygon');
      const newFill = tpl.content.querySelector('polygon');
      if (oldFill && newFill) {
        oldFill.setAttribute('points', newFill.getAttribute('points') || '');
      }

      const tip = newBox.getAttribute('title');
      if (tip) oldBox.setAttribute('data-title', tip);
      return;
    }
  }
  container.innerHTML = html;
}

// ═══════════════════════════════════════════════════════════════════════
// 6. БОЛЬШОЙ ГРАФИК: ФОРМАТТЕРЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── Формат скорости для осей ────────────────────────────────────────
function fmtRate(v) {
  v = Number(v) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  const num = (i === 0 || v >= 100) ? Math.round(v) : v.toFixed(1);
  return `${num} ${u[i]}/s`;
}

// ─── Формат времени для оси X ────────────────────────────────────────
function fmtClock(ms, withSeconds) {
  const opts = { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' };
  if (withSeconds) opts.second = '2-digit';
  return new Date(ms).toLocaleTimeString(deps.currentLang === 'ru' ? 'ru-RU' : 'en-GB', opts);
}

// ═══════════════════════════════════════════════════════════════════════
// 7. БОЛЬШОЙ ГРАФИК: ОСЬ ВРЕМЕНИ
// ═══════════════════════════════════════════════════════════════════════

// ─── Данные большого графика ─────────────────────────────────────────
function getBigChartData() {
  const h = trafficHistory.get(bigChartPk);
  const samples = h ? (h.all && h.all.length ? h.all : h.samples) : [];
  if (!samples || samples.length < 2) return null;
  const key = bigChartIsRx ? 'rx' : 'tx';
  const axis = buildBigAxis(samples, key, serverNowMs());
  return { samples, key, ...axis };
}

// ─── Ось времени и ряд для рисования ─────────────────────────────────
function buildBigAxis(samples, key, nowMs) {
  const dts = [];
  for (let i = 0; i < samples.length - 1; i++) {
    const dt = samples[i + 1].t - samples[i].t;
    if (dt > 0 && dt <= 10000) dts.push(dt);
  }
  dts.sort((a, b) => a - b);
  const med = dts.length ? dts[dts.length >> 1] : 2000;
  const step = Math.min(Math.max(med, 1000), 5000);
  const gap = step * 3;

  const endT = Math.max(samples[samples.length - 1].t, nowMs);
  const PAD = BIG_CHART_PAD_MS;

  const act = [];
  for (const s of samples) {
    if (s[key] >= BIG_CHART_ACTIVE_BPS) act.push(s);
  }

  const segs = [];
  if (!act.length) {
    segs.push({ type: 'active', t0: Math.max(samples[0].t, endT - 30 * 60000), t1: endT });
  } else {
    let segStart = Math.max(samples[0].t, act[0].t - PAD);
    let prev = act[0];
    for (let i = 1; i < act.length; i++) {
      const b = act[i];
      if (b.t - prev.t > BIG_CHART_BREAK_MS) {
        segs.push({ type: 'active', t0: segStart, t1: prev.t + PAD });
        segs.push({ type: 'break',  t0: prev.t + PAD, t1: b.t - PAD });
        segStart = b.t - PAD;
      }
      prev = b;
    }
    if (endT - prev.t > BIG_CHART_BREAK_MS) {
      segs.push({ type: 'active', t0: segStart, t1: prev.t + PAD });
      segs.push({ type: 'break',  t0: prev.t + PAD, t1: endT });
    } else {
      segs.push({ type: 'active', t0: segStart, t1: endT });
    }
  }

  const series = [];
  let si = 0;
  for (const seg of segs) {
    if (seg.type !== 'active') continue;
    while (si < samples.length && samples[si].t < seg.t0) si++;
    const pts = [];
    while (si < samples.length && samples[si].t <= seg.t1) { pts.push(samples[si]); si++; }

    if (!pts.length || pts[0].t - seg.t0 > step) series.push({ t: seg.t0, v: 0 });
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      series.push({ t: p.t, v: p[key] });
      const next = pts[k + 1];
      if (next && next.t - p.t > gap) {
        series.push({ t: p.t + step, v: 0 });
        series.push({ t: next.t - step, v: 0 });
      }
    }
    if (!pts.length || seg.t1 - pts[pts.length - 1].t > gap) series.push({ t: seg.t1, v: 0 });
  }

  return { segs, series, step, minTime: segs[0].t0, maxTime: segs[segs.length - 1].t1 };
}

// ─── Время → координата X ────────────────────────────────────────────
function bigChartTToX(t, segs) {
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (t <= s.t1 || i === segs.length - 1) {
      const tt = Math.min(Math.max(t, s.t0), s.t1);
      const span = s.t1 - s.t0;
      return span > 0 ? s.x0 + ((tt - s.t0) / span) * (s.x1 - s.x0) : s.x0;
    }
  }
  return 0;
}

// ═══════════════════════════════════════════════════════════════════════
// 8. БОЛЬШОЙ ГРАФИК: ОТКРЫТИЕ И ЗАГРУЗКА ИСТОРИИ
// ═══════════════════════════════════════════════════════════════════════

// ─── Загрузка длинной истории с сервера ──────────────────────────────
async function loadBigChartHistory(pubkey) {
  try {
    const raw = await deps.fetchTrafficHistory(pubkey);
    if (!Array.isArray(raw)) return false;

    const server = [];
    for (const r of raw) {
      if (!Array.isArray(r) || r.length < 3) continue;
      const tt = Number(r[0]) * 1000;
      if (!Number.isFinite(tt)) continue;
      server.push({ t: tt, rx: safeRate(r[1]), tx: safeRate(r[2]) });
    }
    server.sort((a, b) => a.t - b.t);

    const cutoff = nowMs() - BIG_CHART_MAX_MS;
    const fresh = server.filter(s => s.t >= cutoff);

    let h = trafficHistory.get(pubkey);

    if (!fresh.length) {
      if (h) trafficHistory.delete(pubkey);
      return true;
    }

    if (!h) {
      h = { samples: [], all: [] };
      trafficHistory.set(pubkey, h);
    }

    const lastServerT = fresh[fresh.length - 1].t;
    const newer = (h.all || []).filter(s => s.t > lastServerT);
    h.all = fresh.concat(newer);

    if (bigChartPk === pubkey) updateBigChart(true);
    return true;
  } catch (e) {
    return false;
  }
}

// ─── Открытие большого графика ───────────────────────────────────────
async function openBigChart(pubkey, isRx) {
  if (bigChartOpening) return { ok: false, error: 'busy' };
  bigChartOpening = true;
  try {
    const state = deps.getLastState();
    const peer = state?.peers?.find(p => p.pubkey === pubkey);
    const displayName = peer ? (peer.name || pubkey.slice(0, 8)) : pubkey.slice(0, 8);

    const countPoints = () => {
      const h = trafficHistory.get(pubkey);
      return h ? Math.max((h.all || []).length, (h.samples || []).length) : 0;
    };

    await loadBigChartHistory(pubkey);

    if (countPoints() < 2) {
      return { ok: false, error: 'no_data', name: displayName };
    }

    bigChartPk = pubkey;
    bigChartIsRx = isRx;

    updateBigChartTitle();

    if (bigChartModal) bigChartModal.classList.add('visible');

    createBigChartSkeleton();
    updateBigChart(true);  // force: первая отрисовка без троттлинга.

    return { ok: true, name: displayName };
  } finally {
    bigChartOpening = false;
  }
}

// ─── Закрытие большого графика ───────────────────────────────────────
function closeBigChart() {
  bigChartPk = null;
  bigChartIsRx = null;
  if (bigChartScroll) bigChartScroll.scrollLeft = 0;
}

function isBigChartOpen() {
  return !!(bigChartPk && bigChartModal && bigChartModal.classList.contains('visible'));
}

// ═══════════════════════════════════════════════════════════════════════
// 9. БОЛЬШОЙ ГРАФИК: КАРКАС
// ═══════════════════════════════════════════════════════════════════════

function createBigChartSkeleton() {
  if (!bigChartContainer) return;

  const padLeft   = (bigChartContainer.clientWidth || window.innerWidth) < 520 ? 72 : 92;
  const padTop    = 20;
  const padBottom = 40;
  const padL      = 30;
  const padR      = 36;

  bigChartContainer.innerHTML = `
    <div class="chart-peak-label" id="bigChartPeakLabel"></div>
    <svg class="chart-yaxis" id="chartYAxis" width="${padLeft}"><g id="chartYLabels"></g></svg>
    <div class="chart-scroll" id="bigChartScroll">
      <div class="chart-inner" id="bigChartInner">
        <svg id="bigChartSvg">
          <g id="chartGrid"></g>
          <g id="chartXLabels"></g>
          <line id="chartCrossV" class="chart-cross" x1="0" y1="0" x2="0" y2="0" />
          <line id="chartCrossH" class="chart-cross" x1="0" y1="0" x2="0" y2="0" />
          <path id="bigChartArea" class="chart-area ${bigChartIsRx ? 'rx' : 'tx'}" />
          <path id="bigChartLine" class="chart-line ${bigChartIsRx ? 'rx' : 'tx'}" fill="none" />
          <g id="chartPeaks"></g>
          <rect id="bigChartHover" fill="transparent" />
        </svg>
        <div class="chart-tooltip" id="bigChartTooltip"></div>
      </div>
    </div>
  `;

  bigChartScroll  = document.getElementById('bigChartScroll');
  bigChartInner   = document.getElementById('bigChartInner');
  bigChartSvg     = document.getElementById('bigChartSvg');
  const yAxis     = document.getElementById('chartYAxis');
  const hoverRect = document.getElementById('bigChartHover');
  const tooltip   = document.getElementById('bigChartTooltip');

  bigChartScroll.style.left = `${padLeft}px`;

  const h = bigChartScroll.clientHeight || 360;
  yAxis.setAttribute('height', h);
  bigChartSvg.setAttribute('height', h);
  bigChartInner.style.height = `${h}px`;

  chartMetrics = {
    h, padLeft, padTop, padBottom, padL, padR,
    chartH: h - padTop - padBottom,
    plotW: 0, chartW: 0
  };

  bigChartStickEnd = true;
  bigChartPxLast = 0;
  bigChartModel = null;

  const hint = deps.t('bigChartHint');
  const hintEl = document.getElementById('bigChartHint');
  if (hintEl) hintEl.textContent = (hint && hint !== 'bigChartHint') ? hint : '';

  // ─── Подсказка при наведении ───────────────────────────────────────
  const showTip = (clientX) => {
    const M = bigChartModel;
    if (!bigChartPk || bigChartDrag || !M) return;

    const m = chartMetrics;
    const rect = bigChartSvg.getBoundingClientRect();
    const mouseX = clientX - rect.left;
    const seg = M.segs.find(sg => mouseX >= sg.x0 && mouseX <= sg.x1);
    if (!seg) {
      tooltip.classList.remove('visible');
      const cv = document.getElementById('chartCrossV');
      const ch = document.getElementById('chartCrossH');
      if (cv) cv.classList.remove('visible');
      if (ch) ch.classList.remove('visible');
      return;
    }

    const bottom = m.padTop + m.chartH;
    let px = mouseX;
    let py;

    if (seg.type === 'break') {
      const dur = deps.humanDuration(Math.round((seg.t1 - seg.t0) / 1000));
      tooltip.innerHTML = `
        <div class="time">${deps.escapeHtml(deps.t('chartIdle'))}</div>
        <span>${deps.escapeHtml(dur)}</span>
      `;
      py = bottom - 8;
    } else {
      const d = M.d;
      const span = seg.x1 - seg.x0;
      const targetTime = seg.t0 + (span > 0 ? ((mouseX - seg.x0) / span) : 0) * (seg.t1 - seg.t0);

      let lo = 0, hi = d.series.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (d.series[mid].t < targetTime) lo = mid; else hi = mid;
      }
      const closest = Math.abs(d.series[lo].t - targetTime) <= Math.abs(d.series[hi].t - targetTime)
        ? d.series[lo] : d.series[hi];

      let shownT = closest.t;
      let shownV = closest.v;
      if (Math.abs(closest.t - targetTime) > d.step * 3) {
        shownT = targetTime;
        shownV = 0;
      }

      tooltip.innerHTML = `
        <div class="time">${fmtClock(shownT, true)}</div>
        <span class="${bigChartIsRx ? 'rx-val' : 'tx-val'}">${fmtRate(shownV)}</span>
      `;

      px = bigChartTToX(shownT, M.segs);
      py = bottom - bigChartYFrac(shownV, m.maxVal || 1) * m.chartH;
    }

    const tipH = tooltip.offsetHeight || 56;
    const tipW = tooltip.offsetWidth || 90;
    tooltip.classList.toggle('below', py - tipH - 14 < 0);

    const half = tipW / 2 + 4;
    const vis0 = bigChartScroll.scrollLeft;
    const vis1 = vis0 + bigChartScroll.clientWidth;
    const left = Math.min(Math.max(px, vis0 + half), vis1 - half);

    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${py}px`;
    tooltip.classList.add('visible');

    // ─── Перекрестие ──────────────────────────────────────────────
    const crossV = document.getElementById('chartCrossV');
    const crossH = document.getElementById('chartCrossH');
    if (crossV && crossH) {
      crossV.setAttribute('x1', px);
      crossV.setAttribute('x2', px);
      crossV.setAttribute('y1', m.padTop);
      crossV.setAttribute('y2', m.padTop + m.chartH);
      crossH.setAttribute('x1', m.padL);
      crossH.setAttribute('x2', m.padL + (bigChartModel?.contentW || 0));
      crossH.setAttribute('y1', py);
      crossH.setAttribute('y2', py);
      crossV.classList.add('visible');
      crossH.classList.add('visible');
    }
  };

  hoverRect.addEventListener('mousemove', (e) => showTip(e.clientX));

  // ─── Тач ───────────────────────────────────────────────────────────
  let tipTimer = null, touchX0 = 0, touchMoved = false, touchEndTimer = null;
  hoverRect.addEventListener('touchstart', (e) => {
    const t0 = e.touches[0];
    if (!t0) return;
    clearTimeout(tipTimer); clearTimeout(touchEndTimer);
    bigChartTouching = true;
    touchX0 = t0.clientX; touchMoved = false;
    showTip(t0.clientX);
  }, { passive: true });
  hoverRect.addEventListener('touchmove', (e) => {
    const t0 = e.touches[0];
    if (t0 && Math.abs(t0.clientX - touchX0) > 6) {
      touchMoved = true;
      tooltip.classList.remove('visible');
    }
  }, { passive: true });
  const onTouchEnd = () => {
    clearTimeout(tipTimer);
    if (touchMoved) tooltip.classList.remove('visible');
    else tipTimer = setTimeout(() => tooltip.classList.remove('visible'), 2500);
    touchEndTimer = setTimeout(() => { bigChartTouching = false; }, 1000);
  };
  hoverRect.addEventListener('touchend', onTouchEnd, { passive: true });
  hoverRect.addEventListener('touchcancel', onTouchEnd, { passive: true });

  hoverRect.addEventListener('mouseleave', () => {
    tooltip.classList.remove('visible');
    const cv = document.getElementById('chartCrossV');
    const ch = document.getElementById('chartCrossH');
    if (cv) cv.classList.remove('visible');
    if (ch) ch.classList.remove('visible');
  });

  // ─── Драг мышью ────────────────────────────────────────────────────
  hoverRect.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    bigChartDrag = { x: e.clientX, left: bigChartScroll.scrollLeft };
    bigChartScroll.classList.add('dragging');
    tooltip.classList.remove('visible');
    e.preventDefault();
  });

  // ─── Прокрутка (Оптимизировано через RAF и Passive) ────────────────
  let scrollRafPending = false;
  bigChartScroll.addEventListener('scroll', () => {
    if (scrollRafPending) return;
    scrollRafPending = true;
    requestAnimationFrame(() => {
      scrollRafPending = false;
      if (bigChartModel) drawBigChart();
    });
  }, { passive: true });

  bigChartScroll.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      bigChartScroll.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });
}

// ═══════════════════════════════════════════════════════════════════════
// 10. БОЛЬШОЙ ГРАФИК: ОТРИСОВКА
// ═══════════════════════════════════════════════════════════════════════

// ─── Усреднение точек по полосам ─────────────────────────────────────
function binPoints(pts, binPx) {
  if (!binPx || pts.length < 3) return pts;
  const out = [];
  let idx = null, n = 0, sx = 0, sy = 0, minY = Infinity, maxY = -Infinity, first = null, last = null;

  const flush = () => {
    if (n === 0) return;
    if (maxY - minY > BIG_CHART_BIN_JUMP_PX) {
      out.push(first, last);
    } else {
      out.push([sx / n, sy / n]);
    }
  };

  for (const p of pts) {
    const b = Math.floor(p[0] / binPx);
    if (b !== idx) {
      flush();
      idx = b; n = 0; sx = sy = 0; minY = Infinity; maxY = -Infinity; first = p;
    }
    sx += p[0]; sy += p[1]; n++;
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
    last = p;
  }
  flush();
  return out;
}

// ─── Плавная кривая через точки ──────────────────────────────────────
function smoothPath(pts) {
  const n = pts.length;
  if (n < 2) return '';

  const f = (v) => v.toFixed(1);
  if (n === 2) return `M${f(pts[0][0])},${f(pts[0][1])}L${f(pts[1][0])},${f(pts[1][1])}`;

  const dx = [], m = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1][0] - pts[i][0];
    m[i] = dx[i] > 0 ? (pts[i + 1][1] - pts[i][1]) / dx[i] : 0;
  }
  const tg = new Array(n);
  tg[0] = m[0];
  tg[n - 1] = 0;
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) {
      tg[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tg[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]);
    }
  }

  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${f(pts[i][0] + h)},${f(pts[i][1] + tg[i] * h)} ` +
         `${f(pts[i + 1][0] - h)},${f(pts[i + 1][1] - tg[i + 1] * h)} ` +
         `${f(pts[i + 1][0])},${f(pts[i + 1][1])}`;
  }
  return d;
}

// ─── Быстрая линейная сборка пути (для слабых устройств) ─────────────
function linearPath(pts) {
  if (pts.length < 2) return '';
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for(let i=1; i<pts.length; i++) {
      d += `L${pts[i][0].toFixed(1)},${pts[i][1].toFixed(1)}`;
  }
  return d;
}

// ─── Шаг сетки по времени ────────────────────────────────────────────
function pickTimeStepMs(pxPerMin) {
  const steps = [5, 10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
  for (const s of steps) {
    if ((s / 60) * pxPerMin >= 80) return s * 1000;
  }
  return 86400 * 1000;
}

// ─── Масштаб и ширина большого графика ───────────────────────────────
function computeBigLayout(segs, visibleW, padL, padR, lockedPx) {
  let activeMs = 0, breaks = 0;
  for (const sg of segs) {
    if (sg.type === 'break') breaks++;
    else activeMs += sg.t1 - sg.t0;
  }
  const minutes = Math.max(activeMs / 60000, 1 / 60);
  const breaksW = breaks * BIG_CHART_BREAK_PX;
  const wantPx = lockedPx > 0
    ? lockedPx
    : Math.min(Math.max(BIG_CHART_TARGET_W / minutes, BIG_CHART_PX_PER_MIN), BIG_CHART_PX_MAX);
  const contentW = Math.max(breaksW + minutes * wantPx, visibleW - padL - padR);
  return { minutes, breaksW, contentW, pxPerMin: (contentW - breaksW) / minutes };
}

// ─── Обновление размеров и перерисовка ───────────────────────────────
function updateBigChart(force = false) {
  if (!bigChartPk || !bigChartScroll || !bigChartSvg) return;

  const now = Date.now();
  if (!force && now - bigChartLastUpdate < BIG_CHART_UPDATE_INTERVAL_MS) return;
  bigChartLastUpdate = now;

  updateBigChartTitle();
  const d = getBigChartData();
  if (!d || d.series.length < 2) return;

  const m = chartMetrics;
  const wasAtEnd = bigChartScroll.scrollLeft + bigChartScroll.clientWidth >= bigChartScroll.scrollWidth - 8;

  const segs = d.segs.map(sg => Object.assign({}, sg));

  const live = bigChartStickEnd || wasAtEnd;
  const L = computeBigLayout(segs, bigChartScroll.clientWidth, m.padL, m.padR, live ? 0 : bigChartPxLast);
  if (live) bigChartPxLast = L.pxPerMin;
  const { contentW, pxPerMin } = L;
  const plotW = Math.ceil(contentW + m.padL + m.padR);

  let x = m.padL;
  for (const sg of segs) {
    const w = sg.type === 'break' ? BIG_CHART_BREAK_PX : ((sg.t1 - sg.t0) / 60000) * pxPerMin;
    sg.x0 = x;
    sg.x1 = x + w;
    x += w;
  }

  const sx = new Float64Array(d.series.length);
  let gi = 0;
  for (let i = 0; i < d.series.length; i++) {
    const t = d.series[i].t;
    while (gi < segs.length - 1 && t > segs[gi].t1) gi++;
    const sg = segs[gi];
    const tt = Math.min(Math.max(t, sg.t0), sg.t1);
    const span = sg.t1 - sg.t0;
    sx[i] = span > 0 ? sg.x0 + ((tt - sg.t0) / span) * (sg.x1 - sg.x0) : sg.x0;
  }

  let peakAll = 0;
  for (const s of d.series) if (s.v > peakAll) peakAll = s.v;

  let peakIdx = -1, peakVal = 0;
  for (let i = 0; i < d.series.length; i++) {
    if (d.series[i].v > peakVal) { peakVal = d.series[i].v; peakIdx = i; }
  }
  const peak = peakIdx >= 0
    ? { idx: peakIdx, t: d.series[peakIdx].t, v: peakVal }
    : null;

  bigChartModel = { d, segs, sx, plotW, contentW, pxPerMin, peakAll, peak };
  m.plotW = plotW;
  m.chartW = contentW;

  const peakLabel = document.getElementById('bigChartPeakLabel');
  if (peakLabel) {
    peakLabel.classList.toggle('rx', !!bigChartIsRx);
    peakLabel.classList.toggle('tx', !bigChartIsRx);
    if (peak) {
      const dt = new Date(peak.t);
      const p2 = (x) => String(x).padStart(2, '0');
      peakLabel.textContent =
        `${deps.t('peak')}: ${fmtRate(peak.v)} (${p2(dt.getHours())}:${p2(dt.getMinutes())}:${p2(dt.getSeconds())})`;
      peakLabel.style.display = '';
    } else {
      peakLabel.style.display = 'none';
    }
  }

  bigChartInner.style.width = `${plotW}px`;
  bigChartSvg.setAttribute('width', plotW);
  bigChartSvg.setAttribute('viewBox', `0 0 ${plotW} ${m.h}`);

  const hoverRect = document.getElementById('bigChartHover');
  if (hoverRect) {
    hoverRect.setAttribute('x', m.padL);
    hoverRect.setAttribute('y', m.padTop);
    hoverRect.setAttribute('width', contentW);
    hoverRect.setAttribute('height', m.chartH);
  }

  if (bigChartStickEnd || (wasAtEnd && !bigChartDrag && !bigChartTouching)) {
    bigChartScroll.scrollLeft = bigChartScroll.scrollWidth;
    bigChartStickEnd = false;
  }

  drawBigChart();
}

// ─── Значение → доля высоты ──────────────────────────────────────────
function bigChartYFrac(v, maxVal) {
  if (!(maxVal > 0)) return 0;
  const p = BIG_CHART_Y_POWER || 1;
  return Math.min(Math.pow(Math.max(v, 0) / maxVal, p), 1.05);
}

// ─── Отрисовка большого графика ──────────────────────────────────────
function drawBigChart() {
  const M = bigChartModel;
  if (!bigChartPk || !bigChartScroll || !bigChartSvg || !M) return;

  const m = chartMetrics;
  const { d, segs, sx, contentW, pxPerMin } = M;
  const bottom = m.padTop + m.chartH;

  let maxVal = deps.niceCeil(Math.max(M.peakAll * 1.05, 1024));
  if (!Number.isFinite(maxVal) || maxVal <= 0) maxVal = 1024;
  m.maxVal = maxVal;

  // ─── Сборка сырых точек с сохранением метаданных сегмента ──────────
  const pxPtsRaw = [];

  for (let i = 0; i < sx.length; i++) {
    const t = d.series[i].t;
    const v = d.series[i].v;

    // Определяем индекс активного сегмента для этой точки.
    let segIdx = -1;
    for (let s = 0; s < segs.length; s++) {
      if (segs[s].type === 'active' && t >= segs[s].t0 && t <= segs[s].t1) {
        segIdx = s;
        break;
      }
    }

    // Если точка вне активных зон (в простое) — пропускаем её для рисования линии.
    if (segIdx === -1) continue;

    const py = bottom - bigChartYFrac(v, maxVal) * m.chartH;
    if (!Number.isFinite(sx[i]) || !Number.isFinite(py)) continue;

    // Проверяем, является ли точка граничной (первая/последняя в своем сегменте).
    // Это критично для защиты от обрезания при даунсемплинге.
    let isBoundary = false;

    // Начало сегмента?
    if (i === 0) {
      isBoundary = true;
    } else {
      // Смотрим на предыдущую точку.
      let prevSegIdx = -1;
      const prevT = d.series[i-1].t;
      for (let s = 0; s < segs.length; s++) {
        if (segs[s].type === 'active' && prevT >= segs[s].t0 && prevT <= segs[s].t1) {
          prevSegIdx = s;
          break;
        }
      }
      if (prevSegIdx !== segIdx) isBoundary = true;
    }

    // Конец сегмента?
    if (i === sx.length - 1) {
      isBoundary = true;
    } else {
      // Смотрим на следующую точку.
      let nextSegIdx = -1;
      const nextT = d.series[i+1].t;
      for (let s = 0; s < segs.length; s++) {
        if (segs[s].type === 'active' && nextT >= segs[s].t0 && nextT <= segs[s].t1) {
          nextSegIdx = s;
          break;
        }
      }
      if (nextSegIdx !== segIdx) isBoundary = true;
    }

    pxPtsRaw.push({
      x: sx[i],
      y: py,
      t: t,
      segId: segIdx,
      forceKeep: isBoundary
    });
  }

  // ─── Принудительное прореживание (Downsampling) с защитой границ ───
  let pxPts = [];

  if (pxPtsRaw.length > MAX_POINTS_TO_DRAW) {
    const step = Math.ceil(pxPtsRaw.length / MAX_POINTS_TO_DRAW);

    for (let i = 0; i < pxPtsRaw.length; i++) {
      const pt = pxPtsRaw[i];

      // Оставляем точку, если она попадает в выборку ИЛИ это обязательная граница.
      if (i % step === 0 || pt.forceKeep) {
        pxPts.push(pt);
      }
    }
  } else {
    pxPts = pxPtsRaw;
  }

  const lineEl = document.getElementById('bigChartLine');
  const areaEl = document.getElementById('bigChartArea');

  if (lineEl) {
    // Группируем точки по сегментам перед построением путей.
    const segmentsToDraw = [];
    let currentGroup = [];
    let lastSegId = -1;

    for (const pt of pxPts) {
      if (pt.segId !== lastSegId) {
        if (currentGroup.length > 0) {
          segmentsToDraw.push(currentGroup);
        }
        currentGroup = [pt];
        lastSegId = pt.segId;
      } else {
        currentGroup.push(pt);
      }
    }
    if (currentGroup.length > 0) {
      segmentsToDraw.push(currentGroup);
    }

    let fullPathD = '';
    let fullAreaD = '';

    // Строим путь для каждого отдельного сегмента.
    for (const group of segmentsToDraw) {
      if (group.length < 2) continue;

      // Извлекаем координаты для биннинга.
      const coords = group.map(p => [p.x, p.y]);

      // Применяем усреднение только внутри сегмента.
      const binnedCoords = binPoints(coords, BIG_CHART_SMOOTH_PX);

      if (binnedCoords.length < 2) continue;

      // Генерируем SVG path string.
      const pathStr = USE_SMOOTHING ? smoothPath(binnedCoords) : linearPath(binnedCoords);
      if (!pathStr) continue;

      // Добавляем линию (пробел гарантирует новый sub-path с командой M).
      fullPathD += (fullPathD ? ' ' : '') + pathStr;

      // Добавляем область заполнения.
      const firstPt = binnedCoords[0];
      const lastPt = binnedCoords[binnedCoords.length - 1];
      const xa = firstPt[0].toFixed(1);
      const xb = lastPt[0].toFixed(1);
      const areaStr = `${pathStr}L${xb},${bottom}L${xa},${bottom}Z`;
      fullAreaD += (fullAreaD ? ' ' : '') + areaStr;
    }

    lineEl.setAttribute('d', fullPathD);
    if (areaEl) areaEl.setAttribute('d', fullAreaD);
  }

  // ─── Сетка и оси ───────────────────────────────────────────────────
  let gridHtml = '';
  for (let i = 0; i <= 4; i++) {
    const y = m.padTop + (i / 4) * m.chartH;
    gridHtml += `<line class="chart-grid-line" x1="${m.padL}" y1="${y}" x2="${m.padL + contentW}" y2="${y}" />`;
  }

  const stepMs = pickTimeStepMs(pxPerMin);
  const withSec = stepMs < 60000;
  const tzShift = -new Date(d.minTime).getTimezoneOffset() * 60000;
  let xHtml = '';
  for (const sg of segs) {
    const w = sg.x1 - sg.x0;
    if (sg.type === 'break') {
      const cx = (sg.x0 + sg.x1) / 2;
      const dur = deps.humanDuration(Math.round((sg.t1 - sg.t0) / 1000));
      gridHtml += `<rect class="chart-break-bg" x="${sg.x0}" y="${m.padTop}" width="${w}" height="${m.chartH}" />`;
      gridHtml += `<line class="chart-break-line" x1="${sg.x0}" y1="${m.padTop}" x2="${sg.x0}" y2="${bottom}" />`;
      gridHtml += `<line class="chart-break-line" x1="${sg.x1}" y1="${m.padTop}" x2="${sg.x1}" y2="${bottom}" />`;
      xHtml += `<text class="chart-break-text" x="${cx}" y="${m.padTop + m.chartH * 0.35}" text-anchor="middle">${deps.escapeHtml(deps.t('chartIdle'))}</text>`;
      xHtml += `<text class="chart-break-text" x="${cx}" y="${m.padTop + m.chartH * 0.35 + 16}" text-anchor="middle">${deps.escapeHtml(dur)}</text>`;
      continue;
    }
    const span = sg.t1 - sg.t0;
    if (span <= 0) continue;
    const first = Math.ceil((sg.t0 + tzShift) / stepMs) * stepMs - tzShift;
    for (let tk = first; tk <= sg.t1; tk += stepMs) {
      const x = sg.x0 + ((tk - sg.t0) / span) * w;
      gridHtml += `<line class="chart-grid-line" x1="${x}" y1="${m.padTop}" x2="${x}" y2="${bottom}" />`;
      xHtml += `<text class="chart-axis-text" x="${x}" y="${m.h - m.padBottom + 22}" text-anchor="middle">${fmtClock(tk, withSec)}</text>`;
    }
  }
  const gridEl = document.getElementById('chartGrid');
  const xLabelsEl = document.getElementById('chartXLabels');
  if (gridEl) gridEl.innerHTML = gridHtml;
  if (xLabelsEl) xLabelsEl.innerHTML = xHtml;

  // ─── Пик ───────────────────────────────────────────────────────────
  let peakHtml = '';
  const pk = M.peak;
  if (pk) {
    const px = sx[pk.idx];
    const py = bottom - bigChartYFrac(pk.v, maxVal) * m.chartH;
    const label = `${deps.t('peak')}: ${fmtRate(pk.v)}`;
    peakHtml =
      `<circle class="chart-peak-dot" cx="${px}" cy="${py}" r="3.5" />` +
      `<text class="chart-peak-text" x="${px}" y="${py - 10}" text-anchor="middle">${label}</text>`;
  }
  const peaksEl = document.getElementById('chartPeaks');
  if (peaksEl) {
    peaksEl.classList.toggle('rx', !!bigChartIsRx);
    peaksEl.classList.toggle('tx', !bigChartIsRx);
    peaksEl.innerHTML = peakHtml;
  }

  const p = BIG_CHART_Y_POWER || 1;
  let yHtml = '';
  for (let i = 0; i <= 4; i++) {
    const y = m.padTop + (i / 4) * m.chartH;
    const val = maxVal * Math.pow(1 - i / 4, 1 / p);
    yHtml += `<text class="chart-axis-text" x="${m.padLeft - 10}" y="${y + 4}" text-anchor="end">${fmtRate(val)}</text>`;
  }
  const yLabelsEl = document.getElementById('chartYLabels');
  if (yLabelsEl) yLabelsEl.innerHTML = yHtml;
}

// ═══════════════════════════════════════════════════════════════════════
// 11. ГЛОБАЛЬНЫЕ ОБРАБОТЧИКИ (драг / resize / закрытие)
// ═══════════════════════════════════════════════════════════════════════

window.addEventListener('mousemove', (e) => {
  if (!bigChartDrag || !bigChartScroll) return;
  bigChartScroll.scrollLeft = bigChartDrag.left - (e.clientX - bigChartDrag.x);
});
window.addEventListener('mouseup', () => {
  if (!bigChartDrag) return;
  bigChartDrag = null;
  if (bigChartScroll) bigChartScroll.classList.remove('dragging');
});
window.addEventListener('blur', () => {
  if (!bigChartDrag) return;
  bigChartDrag = null;
  if (bigChartScroll) bigChartScroll.classList.remove('dragging');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden || !bigChartDrag) return;
  bigChartDrag = null;
  if (bigChartScroll) bigChartScroll.classList.remove('dragging');
});

let resizeTimer = null, lastResizeW = window.innerWidth, lastResizeH = window.innerHeight;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const w = window.innerWidth, h = window.innerHeight;
    const changed = w !== lastResizeW || Math.abs(h - lastResizeH) > 120;
    if (!changed) return;
    lastResizeW = w; lastResizeH = h;
    if (bigChartPk && bigChartModal && bigChartModal.classList.contains('visible')) {
      createBigChartSkeleton();
      updateBigChart(true);
    }
  }, 150);
});

// ═══════════════════════════════════════════════════════════════════════
// 12. ИНИЦИАЛИЗАЦИЯ
// ═══════════════════════════════════════════════════════════════════════

// ─── Точка связывания с app.js ───────────────────────────────────────
// Вызывается ОДИН РАЗ после загрузки DOM (и после того, как app.js получил
// первый state, если нужно). Всё, что нужно графикам, передаётся сюда.
function initCharts(options) {
  if (options) {
    if (options.t) deps.t = options.t;
    if (options.tFormat) deps.tFormat = options.tFormat;
    if (options.humanBytes) deps.humanBytes = options.humanBytes;
    if (options.humanDuration) deps.humanDuration = options.humanDuration;
    if (options.escapeHtml) deps.escapeHtml = options.escapeHtml;
    if (options.niceCeil) deps.niceCeil = options.niceCeil;
    if (options.currentLang != null) deps.currentLang = options.currentLang;
    if (options.fetchTrafficHistory) deps.fetchTrafficHistory = options.fetchTrafficHistory;
    if (options.getLastState) deps.getLastState = options.getLastState;
    if (options.SPARK_WINDOW_MS != null) SPARK_WINDOW_MS = options.SPARK_WINDOW_MS;
    if (options.SPARK_NO_DATA_TIMEOUT_MS != null) SPARK_NO_DATA_TIMEOUT_MS = options.SPARK_NO_DATA_TIMEOUT_MS;
    if (options.BIG_CHART_MAX_MS != null) BIG_CHART_MAX_MS = options.BIG_CHART_MAX_MS;
    if (options.HISTORY_PROBE_MS != null) HISTORY_PROBE_MS = options.HISTORY_PROBE_MS;
  }

  bigChartModal     = document.getElementById('bigChartModal');
  bigChartContainer = document.getElementById('bigChartContainer');
  bigChartTitle     = document.getElementById('bigChartTitle');

  const closeBtn = document.getElementById('bigChartClose');
  if (closeBtn) closeBtn.addEventListener('click', () => {
    if (bigChartModal) {
      bigChartModal.classList.remove('visible');
      closeBigChart();
    }
  });


  // Внутренний таймер авто-обновления.
  if (bigChartAutoTimer) clearInterval(bigChartAutoTimer);
  bigChartAutoTimer = setInterval(() => {
    if (isBigChartOpen()) {
      updateBigChart(true);  // force — перерисовать без троттлинга.
    }
  }, BIG_CHART_UPDATE_INTERVAL_MS);

  depsReady = true;
}

// ─── Применение настроек, пришедших с сервера в state ────────────────
function applyServerChartConfig(state) {
  const win = Number(state.traffic_window);
  if (Number.isFinite(win) && win > 0) SPARK_WINDOW_MS = win * 1000;

  const tmo = Number(state.traffic_timeout);
  if (Number.isFinite(tmo) && tmo > 0) SPARK_NO_DATA_TIMEOUT_MS = tmo * 1000;

  const hist = Number(state.traffic_history);
  if (Number.isFinite(hist) && hist > 0) {
    const newMaxMs = hist * 1000;

    if (newMaxMs !== BIG_CHART_MAX_MS) {

      BIG_CHART_MAX_MS = newMaxMs;

      // Если график открыт, принудительно перезагружаем данные под новое окно
      if (bigChartPk && bigChartModal && bigChartModal.classList.contains('visible')) {
        loadBigChartHistory(bigChartPk).then(() => {
          updateBigChart(true);
        });
      }
    }
    // Если значение то же самое — просто выходим, никаких действий и логов!
  }
}

// ─── Смена языка: перерисовать открытый график ───────────────────────
function refreshBigChartOnLang(lang) {
  deps.currentLang = lang;
  if (bigChartPk && bigChartModal && bigChartModal.classList.contains('visible')) {
    updateBigChartTitle();
    createBigChartSkeleton();
    updateBigChart(true);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 13. ЭКСПОРТ
// ═══════════════════════════════════════════════════════════════════════

export {
  initCharts,
  applyServerChartConfig,
  applyServerTraffic,
  probeHistory,
  resetChartsOnDaemonRestart,
  renderSparkline,
  emptySparkHtml,
  setSparkHtml,
  openBigChart,
  updateBigChart,
  loadBigChartHistory,
  closeBigChart,
  isBigChartOpen,
  refreshBigChartOnLang,
  getTrafficHistory,
  updateClockOffset,
  getBigChartState,
};

// ─── Доступ к внутреннему состоянию (для отладки/тестов) ─────────────
function getTrafficHistory() {
  return trafficHistory;
}

function getBigChartState() {
  return { bigChartPk, bigChartIsRx, clockOffsetMs, lastDaemonUptime };
}
