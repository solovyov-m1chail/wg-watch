// Файл: /opt/wg-watch/web/static/js/api.js
// Сетевой слой дашборда wg-watch: GET/POST с таймаутами и CSRF-токеном
// (X-CSRF-Token, автоматическое извлечение из ответов), обработка 401 с перенаправлением
// на вход (с пометкой «сессия истекла») и подавлением этого редиректа при намеренном
// выходе. Основной поток данных (state + events) идёт через SSE (/api/stream),
// этот модуль — для действий пользователя (создание/удаление клиентов, очистка журнала,
// скачивание логов и конфигов, peer-лента, история трафика, logout).

// ═══════════════════════════════════════════════════════════════════════
// 1. НАСТРОЙКИ И АДРЕСА
// ═══════════════════════════════════════════════════════════════════════

// ─── Таймауты ─────────────────────────────────────────────────────────
const FETCH_TIMEOUT_MS = 8000;
const POST_TIMEOUT_MS  = 40000;

// ─── Адреса API ───────────────────────────────────────────────────────
// Все пути относительные: страница открыта с <base href="/wg-watch/">.
const URL_SIGN            = 'api/sign';
const URL_STREAM          = 'api/stream';  // SSE-поток (используется напрямую в app.js через EventSource).
const URL_STATE           = 'api/state';
const URL_EVENTS          = 'api/events';
const URL_EVENTS_DOWNLOAD = 'api/events/download';
const URL_EVENTS_CLEAR    = 'api/events/clear';
const URL_TRAFFIC         = 'api/traffic';
const URL_CLIENTS_CREATE  = 'api/clients/create';
const URL_CLIENTS_DELETE  = 'api/clients/delete';
const URL_LOGIN           = 'login';
const URL_LOGOUT          = 'logout';
const URL_LOGIN_EXPIRED   = 'login?expired=1';

let loggingOut = false;

function redirectToLogin() {
  if (loggingOut) return;
  location.replace(URL_LOGIN_EXPIRED);
}

function urlClientConfig(name) {
  return `api/clients/${encodeURIComponent(name)}/config`;
}

// ═══════════════════════════════════════════════════════════════════════
// 2. CSRF-ТОКЕН
// ═══════════════════════════════════════════════════════════════════════

let csrfToken = null;

// Токен приходит в заголовке X-CSRF-Token любого ответа сервера;
// если его ещё нет — делаем лёгкий GET и забираем токен оттуда.
async function ensureCsrf() {
  if (csrfToken) return;
  try { await apiFetch(URL_SIGN); } catch (e) { /* Бэкенд сообщит ошибкой при самом POST. */ }
}

// ═══════════════════════════════════════════════════════════════════════
// 3. БАЗОВЫЕ ЗАПРОСЫ
// ═══════════════════════════════════════════════════════════════════════

// ─── apiFetch (GET) ───────────────────────────────────────────────────
export async function apiFetch(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      cache: 'no-store', credentials: 'same-origin', signal: ctrl.signal
    });

    const token = r.headers.get('X-CSRF-Token');
    if (token) csrfToken = token;

    if (r.status === 401) {
      redirectToLogin();
      throw new Error('unauthorized');
    }

    if (!r.ok) throw new Error(url + ' ' + r.status);

    // Безопасный разбор JSON: пустое тело (204) или не-JSON не валят запрос.
    const text = await r.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  } finally {
    clearTimeout(timer);
  }
}

// ─── apiPost ──────────────────────────────────────────────────────────
async function apiPost(url, body) {
  await ensureCsrf();

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
  try {
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken || ''
      }
    };
    if (body !== undefined) init.body = JSON.stringify(body);

    const res = await fetch(url, init);

    const token = res.headers.get('X-CSRF-Token');
    if (token) csrfToken = token;

    if (res.status === 401) {
      redirectToLogin();
      throw new Error('unauthorized');
    }

    let data = null;
    try { data = await res.json(); } catch (e) { /* Ответ не JSON. */ }

    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 4. СОБЫТИЯ
// ═══════════════════════════════════════════════════════════════════════

// ─── fetchEvents ──────────────────────────────────────────────────────
// peerScope=true — лента выбранного клиента (SSE отдаёт только общую).
export async function fetchEvents(peerScope) {
  try {
    const data = await apiFetch(URL_EVENTS + (peerScope ? '?scope=peer' : ''));
    return (data && data.events) || [];
  } catch (e) {
    return null;
  }
}

// ─── clearEvents ──────────────────────────────────────────────────────
export function clearEvents() {
  return apiPost(URL_EVENTS_CLEAR);
}

// ─── downloadEvents ───────────────────────────────────────────────────
export async function downloadEvents() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(URL_EVENTS_DOWNLOAD, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: ctrl.signal,
    });
    if (res.status === 401) {
      redirectToLogin();
      return { ok: false, error: 'unauthorized' };
    }
    let bodyError = null;
    if (!res.ok) {
      try { const d = await res.json(); if (d && d.error) bodyError = d.error; } catch (e) { /* не JSON */ }
    }
    if (res.status === 404) {
      return { ok: false, empty: true };
    }
    if (res.status === 429) {
      return { ok: false, error: 'too_many_requests' };
    }
    if (!res.ok) {
      return { ok: false, error: bodyError || 'read_failed' };
    }
    const blob = await res.blob();
    if (blob.size === 0) return { ok: false, empty: true };
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = 'wg-watch-events.log';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: 'manager_unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 5. ТРАФИК
// ═══════════════════════════════════════════════════════════════════════

// ─── fetchTrafficHistory ──────────────────────────────────────────────
// Длинная история трафика пира: массив точек [время_в_секундах, rx, tx].
export async function fetchTrafficHistory(pubkey) {
  try {
    const data = await apiFetch(URL_TRAFFIC + '?pk=' + encodeURIComponent(pubkey));
    const raw = Array.isArray(data) ? data : (data && data.samples);
    return Array.isArray(raw) ? raw : null;
  } catch (e) {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 6. КЛИЕНТЫ
// ═══════════════════════════════════════════════════════════════════════

export function createClient(name) {
  return apiPost(URL_CLIENTS_CREATE, { name });
}

export function deleteClient(name) {
  return apiPost(URL_CLIENTS_DELETE, { name });
}

// ─── downloadClientConfig ─────────────────────────────────────────────
export async function downloadClientConfig(name) {
  const url = urlClientConfig(name);
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
    });

    if (res.status === 401) {
      redirectToLogin();
      return { ok: false, status: 401, data: { error: 'unauthorized' } };
    }

    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch (e) { /* не JSON */ }
      return { ok: false, status: res.status, data };
    }

    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    let filename = `${name}.conf`;
    const m = cd.match(/filename="?([^";]+)"?/i);
    if (m) filename = m[1];

    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

    return { ok: true, status: res.status, data: null };
  } catch (e) {
    return { ok: false, status: 0, data: { error: 'manager_unreachable' } };
  }
}

// ─── getClientConfigText ──────────────────────────────────────────────
// Возвращает ЧИСТЫЙ текст .conf для генерации QR в браузере.
export async function getClientConfigText(name) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(urlClientConfig(name), {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: ctrl.signal,
    });

    if (res.status === 401) {
      redirectToLogin();
      return { ok: false, error: 'unauthorized' };
    }

    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch (e) {}
      return { ok: false, status: res.status, data };
    }

    const text = await res.text();
    return { ok: true, data: text };

  } catch (e) {
    return { ok: false, status: 0, data: { error: 'manager_unreachable' } };
  } finally {
    clearTimeout(timer);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 7. СЕССИЯ
// ═══════════════════════════════════════════════════════════════════════

export function logout() {
  loggingOut = true;
  location.replace(URL_LOGOUT);
}
