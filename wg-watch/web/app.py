#!/usr/bin/env python3
# Файл: /opt/wg-watch/web/app.py
# Бэкенд веб-дашборда wg-watch: API состояния и истории трафика,
# управление клиентами через Go-агент wg-watch-manager (список, создание,
# удаление, скачивание .conf), журнал событий (чтение, скачивание, очистка),
# healthcheck, аутентификация по сессии с per-session TTL («запомнить меня»),
# CSRF-токен и проверка Origin/Referer, rate-limit логина и действий
# (в памяти процесса или в Redis при заданном REDIS_URL), проверка Host
# по ALLOWED_HOSTS, заголовки безопасности и отдача статики с белым списком
# расширений для неавторизованных (PUBLIC_STATIC_EXT).
# Real-time обновление дашборда через Server-Sent Events (/api/stream):
# фоновый поток опрашивает Go-демон с настраиваемым интервалом (SSE_POLL_INTERVAL),
# кеширует состояние и рассылает его всем подключённым клиентам.
# Свой лог (LOG_FILE) веб ротирует сам в .gz (LOG_MAX_BYTES, LOG_BACKUP_COUNT,
# LOG_MAX_AGE_DAYS); сторонний logrotate не нужен.
# Конфиг-ошибки (отсутствие обязательной переменной, невалидное значение)
# завершают процесс с кодом 78 (EX_CONFIG), чтобы systemd не рестартовал
# сервис в цикле благодаря RestartPreventExitStatus=78 в unit-файле.
# При запуске под gunicorn с --preload и --workers > 1 модульный код
# выполняется в мастере до fork(), поэтому Redis-клиент и janitor логов
# инициализируются лениво в каждом воркере (проверка os.getpid()).

# ─── Библиотеки ────────────────────────────────────────────────────────
import atexit
import gzip
import hmac
import json
import logging
import math
import os
import re
import secrets
import shutil
import signal
import sys
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from functools import wraps
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import urlencode, urlsplit
import requests
from flask import (Flask, Response, abort, jsonify, make_response, redirect,
                   request, render_template, send_from_directory, session)
from flask.sessions import SecureCookieSessionInterface
from werkzeug.middleware.proxy_fix import ProxyFix

# ═══════════════════════════════════════════════════════════════════════
# 1. ЛОГИРОВАНИЕ
# ═══════════════════════════════════════════════════════════════════════

# ─── Логгер ───────────────────────────────────────────────────────────
logger                = logging.getLogger("wg-watch-web")
logger.setLevel(logging.INFO)
_log_fmt              = logging.Formatter(
    "[%(asctime)s] [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)

# ─── Сырые значения из env ────────────────────────────────────────────
_LOG_FILE_RAW         = os.environ.get("LOG_FILE", "/opt/wg-watch/logs/wg-watch-web.log")
_LOG_MAX_BYTES_RAW    = os.environ.get("LOG_MAX_BYTES", "5000000")
_LOG_BACKUP_COUNT_RAW = os.environ.get("LOG_BACKUP_COUNT", "3")
_LOG_MAX_AGE_DAYS_RAW = os.environ.get("LOG_MAX_AGE_DAYS", "30")

# ─── Хелпер для stderr в том же формате ───────────────────────────────
def _stderr(level: str, msg: str) -> None:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] [{level}] {msg}", file=sys.stderr)

# ─── Валидация ────────────────────────────────────────────────────────
try:
    _LOG_MAX_BYTES    = int(_LOG_MAX_BYTES_RAW)
except ValueError:
    _stderr("ERROR", f"LOG_MAX_BYTES must be an integer, got {_LOG_MAX_BYTES_RAW!r}")
    raise SystemExit(78)
try:
    _LOG_BACKUP_COUNT = int(_LOG_BACKUP_COUNT_RAW)
except ValueError:
    _stderr("ERROR", f"LOG_BACKUP_COUNT must be an integer, got {_LOG_BACKUP_COUNT_RAW!r}")
    raise SystemExit(78)
if _LOG_MAX_BYTES < 1024:
    _stderr("ERROR", f"LOG_MAX_BYTES must be >= 1024, got {_LOG_MAX_BYTES}")
    raise SystemExit(78)
if _LOG_BACKUP_COUNT < 0:
    _stderr("ERROR", f"LOG_BACKUP_COUNT must be >= 0, got {_LOG_BACKUP_COUNT}")
    raise SystemExit(78)

try:
    _LOG_MAX_AGE_DAYS = int(_LOG_MAX_AGE_DAYS_RAW)
except ValueError:
    _stderr("ERROR", f"LOG_MAX_AGE_DAYS must be an integer, got {_LOG_MAX_AGE_DAYS_RAW!r}")
    raise SystemExit(78)
if _LOG_MAX_AGE_DAYS < 0:
    _stderr("ERROR", f"LOG_MAX_AGE_DAYS must be >= 0, got {_LOG_MAX_AGE_DAYS}")
    raise SystemExit(78)

# ─── Ротация в .gz ────────────────────────────────────────────────────
class GzipRotatingFileHandler(RotatingFileHandler):
    # RotatingFileHandler с архивами <файл>.N.gz и удалением старых.
    # Сначала сжимает лог во временный файл и только потом сдвигает архивы:
    # при ошибке (например, кончилось место) лог и архивы остаются на месте.

    RETRY_SECONDS = 60
    PRUNE_SECONDS = 3600

    def __init__(self, filename: str, max_bytes: int, backup_count: int, max_age_days: int) -> None:
        super().__init__(filename, maxBytes=max_bytes, backupCount=backup_count, encoding="utf-8")
        self.max_age = max_age_days * 86400
        self._retry_after = 0.0
        self.prune()

    def _archive(self, n: int) -> str:
        return f"{self.baseFilename}.{n}.gz"

    def shouldRollover(self, record: logging.LogRecord) -> bool:
        if self.backupCount <= 0 or time.monotonic() < self._retry_after:
            return False
        return bool(super().shouldRollover(record))

    def doRollover(self) -> None:
        if self.stream:
            self.stream.close()
            self.stream = None
        tmp = self.baseFilename + ".gz.tmp"
        try:
            with open(self.baseFilename, "rb") as src, gzip.open(tmp, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.chmod(tmp, 0o640)
            shutil.copystat(self.baseFilename, tmp)
            for n in range(self.backupCount - 1, 0, -1):
                if os.path.exists(self._archive(n)):
                    os.replace(self._archive(n), self._archive(n + 1))
            os.replace(tmp, self._archive(1))
            os.remove(self.baseFilename)
        except OSError as e:
            self._retry_after = time.monotonic() + self.RETRY_SECONDS
            _stderr("WARNING", f"log rotation failed for {self.baseFilename}: {e}")
            try:
                os.remove(tmp)
            except OSError:
                pass
        # Открываем заново: новый файл после ротации или прежний после ошибки.
        self.stream = self._open()
        self.prune()

    def prune(self) -> None:
        # Удаляет лишние (номер больше backupCount) и слишком старые архивы.
        base = Path(self.baseFilename)
        prefix = base.name + "."
        try:
            for p in base.parent.iterdir():
                num = p.name[len(prefix):-3]
                if not (p.name.startswith(prefix) and p.name.endswith(".gz") and num.isdigit()):
                    continue
                too_old = self.max_age > 0 and time.time() - p.lstat().st_mtime > self.max_age
                if int(num) > self.backupCount or too_old:
                    p.unlink()
        except OSError as e:
            _stderr("WARNING", f"cannot prune old logs: {e}")

    def start_janitor(self) -> None:
        # Чистит архивы раз в час, даже если в лог никто не пишет.
        # При --preload тред, запущенный в мастере, умирает при fork();
        # поэтому start_janitor() вызывается лениво из воркера (см. _ensure_log_janitor).
        def loop() -> None:
            while True:
                time.sleep(self.PRUNE_SECONDS)
                with self.lock:
                    self.prune()
        threading.Thread(target=loop, name="log-janitor", daemon=True).start()

# ─── Обработчик ───────────────────────────────────────────────────────
try:
    Path(_LOG_FILE_RAW).parent.mkdir(parents=True, exist_ok=True)
    handler           = GzipRotatingFileHandler(
        _LOG_FILE_RAW, _LOG_MAX_BYTES, _LOG_BACKUP_COUNT, _LOG_MAX_AGE_DAYS,
    )
    handler.setFormatter(_log_fmt)
    logger.addHandler(handler)
except OSError as _e:
    _h                = logging.StreamHandler()
    _h.setFormatter(_log_fmt)
    logger.addHandler(_h)
    logger.warning("cannot use log file %s (%s), logging to stderr", _LOG_FILE_RAW, _e)

# ─── Экспорт ──────────────────────────────────────────────────────────
LOG_FILE              = _LOG_FILE_RAW
LOG_MAX_BYTES         = _LOG_MAX_BYTES
LOG_BACKUP_COUNT      = _LOG_BACKUP_COUNT
LOG_MAX_AGE_DAYS      = _LOG_MAX_AGE_DAYS

# ─── Janitor: ленивый запуск в каждом воркере ─────────────────────────
# При --preload хендлер создаётся в мастере, а тред janitor умирает
# при fork(). Запускаем его заново в каждом воркере по PID.
_janitor_pid          = None

def _ensure_log_janitor() -> None:
    global _janitor_pid
    if _janitor_pid == os.getpid():
        return
    if isinstance(handler, GzipRotatingFileHandler):
        handler.start_janitor()
    _janitor_pid = os.getpid()

# ═══════════════════════════════════════════════════════════════════════
# 2. ХЕЛПЕРЫ ЧТЕНИЯ ENV
# ═══════════════════════════════════════════════════════════════════════

# ─── Общие ────────────────────────────────────────────────────────────
_DEFAULTS_USED        = []

def _env_missing(name: str, default: object) -> None:
    _DEFAULTS_USED.append((name, default))
    logger.warning("env %s is not set, using default %r", name, default)

# ─── Числа ────────────────────────────────────────────────────────────
def _env_int(name: str, default: int, minimum: int = 0) -> int:
    raw = os.environ.get(name)
    if raw is None:
        _env_missing(name, default)
        raw = str(default)
    try:
        val = int(raw)
    except ValueError:
        _stderr("ERROR", f"{name} must be an integer, got {raw!r}")
        raise SystemExit(78)
    if val < minimum:
        _stderr("ERROR", f"{name} must be >= {minimum}, got {val}")
        raise SystemExit(78)
    return val

def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    raw = os.environ.get(name)
    if raw is None:
        _env_missing(name, default)
        raw = str(default)
    try:
        val = float(raw)
    except ValueError:
        _stderr("ERROR", f"{name} must be a number, got {raw!r}")
        raise SystemExit(78)
    if val < minimum:
        _stderr("ERROR", f"{name} must be >= {minimum}, got {val}")
        raise SystemExit(78)
    return val

# ─── Bool и список ────────────────────────────────────────────────────
def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        _env_missing(name, default)
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off", "")

def _env_list(name: str, default: str) -> list:
    raw = os.environ.get(name)
    if raw is None:
        _env_missing(name, default)
        raw = default
    return [x.strip() for x in raw.split(",") if x.strip()]

# ─── Строки ───────────────────────────────────────────────────────────
def _env_str(name: str, default: str) -> str:
    raw = os.environ.get(name)
    if raw is None:
        _env_missing(name, default)
        return default
    return raw

# ─── Обязательные ─────────────────────────────────────────────────────
def _require_env(name: str) -> str:
    raw = os.environ.get(name)
    if raw is None:
        logger.critical("startup refused: env %s is required but not set", name)
        _stderr("CRITICAL", f"env {name} is required but not set")
        raise SystemExit(78)
    return raw

# ═══════════════════════════════════════════════════════════════════════
# 3. КОНФИГУРАЦИЯ
# ═══════════════════════════════════════════════════════════════════════

# ─── Тест подключения к сервисам ──────────────────────────────────────
STARTUP_TOKEN_CHECK       = _env_bool("STARTUP_TOKEN_CHECK", True)
STARTUP_TOKEN_TIMEOUT     = _env_float("STARTUP_TOKEN_TIMEOUT", 5.0, 0.1)
STARTUP_TOKEN_RETRIES     = _env_int("STARTUP_TOKEN_RETRIES", 3, 1)
STARTUP_TOKEN_RETRY_DELAY = _env_float("STARTUP_TOKEN_RETRY_DELAY", 1.0, 0.0)

# ─── Сеть и интерфейс ─────────────────────────────────────────────────
WG_IFACE             = _env_str("WG_IFACE", "wg0")
HOST                 = _env_str("HOST", "127.0.0.1")
PORT                 = _env_int("PORT", 8080, 1)
if PORT > 65535:
    _stderr("ERROR", f"PORT out of range: {PORT}")
    raise SystemExit(78)

# ─── События ──────────────────────────────────────────────────────────
EVENTS_LIMIT         = _env_int("EVENTS_LIMIT", 200, 1)
EVENTS_LIMIT_PEER    = _env_int("EVENTS_LIMIT_PEER", 500, 1)
EVENTS_LIMIT_MAX     = _env_int("EVENTS_LIMIT_MAX", 2000, 1)
EVENTS_DOWNLOAD_TIMEOUT = _env_float("EVENTS_DOWNLOAD_TIMEOUT", 15.0, 0.5)

# ─── Аутентификация ───────────────────────────────────────────────────
WEB_USER             = _require_env("WEB_USER")
WEB_PASSWORD         = _require_env("WEB_PASSWORD")
WEB_SECRET_KEY       = _require_env("WEB_SECRET_KEY")
WEB_PASSWORD_MIN_LEN = _env_int("WEB_PASSWORD_MIN_LEN", 0, 0)
WEB_SESSION_TTL      = _env_int("WEB_SESSION_TTL", 43200, 1)
WEB_REMEMBER_TTL     = _env_int("WEB_REMEMBER_TTL", 604800, 1)
SECRET_KEY_WARN_LEN  = _env_int("SECRET_KEY_WARN_LEN", 32, 1)
SECRET_KEY_MIN_LEN   = _env_int("SECRET_KEY_MIN_LEN", 16, 1)
TOKEN_MIN_LEN        = _env_int("TOKEN_MIN_LEN", 32, 16)

# ─── Cookies и CSRF ───────────────────────────────────────────────────
CSRF_COOKIE_SECURE   = _env_bool("CSRF_COOKIE_SECURE", True)
CSRF_COOKIE_SAMESITE = _env_str("CSRF_COOKIE_SAMESITE", "Strict")
if CSRF_COOKIE_SAMESITE not in ("Strict", "Lax", "None"):
    _stderr("ERROR",
            f"CSRF_COOKIE_SAMESITE must be Strict/Lax/None, got {CSRF_COOKIE_SAMESITE!r}")
    raise SystemExit(78)
if CSRF_COOKIE_SAMESITE == "None" and not CSRF_COOKIE_SECURE:
    _stderr("ERROR", "CSRF_COOKIE_SAMESITE=None requires CSRF_COOKIE_SECURE=True")
    raise SystemExit(78)

SESSION_COOKIE_HTTPONLY = _env_bool("SESSION_COOKIE_HTTPONLY", True)

# ─── Host и Origin ────────────────────────────────────────────────────
ALLOWED_HOSTS        = {h.lower() for h in _env_list("ALLOWED_HOSTS", "")}
CSRF_TRUSTED_ORIGINS = {o.rstrip("/").lower()
                        for o in _env_list("CSRF_TRUSTED_ORIGINS", "")}

X_FRAME_OPTIONS      = _env_str("X_FRAME_OPTIONS", "SAMEORIGIN").strip().upper()
if X_FRAME_OPTIONS not in ("DENY", "SAMEORIGIN"):
    _stderr("ERROR",
            f"X_FRAME_OPTIONS must be DENY or SAMEORIGIN, got {X_FRAME_OPTIONS!r}")
    raise SystemExit(78)

# ─── Лимиты запросов ──────────────────────────────────────────────────
MAX_CONTENT_LENGTH   = _env_int("MAX_CONTENT_LENGTH", 16 * 1024, 1)
NEXT_MAX_LEN         = _env_int("NEXT_MAX_LEN", 512, 16)

# ─── Rate-limit: логин ────────────────────────────────────────────────
LOGIN_MAX_FAILS      = _env_int("LOGIN_MAX_FAILS", 3, 1)
LOGIN_FAIL_WINDOW    = _env_int("LOGIN_FAIL_WINDOW", 300, 1)
LOGIN_BAN_SECONDS    = _env_int("LOGIN_BAN_SECONDS", 180, 1)
LOGIN_MAX_TRACKED    = _env_int("LOGIN_MAX_TRACKED", 10000, 100)

# ─── Rate-limit: create/delete ────────────────────────────────────────
ACTION_MAX_REQUESTS  = _env_int("ACTION_MAX_REQUESTS", 5, 1)
ACTION_WINDOW        = _env_int("ACTION_WINDOW", 60, 1)

# ─── Redis (необязательно): общие счётчики rate-limit для нескольких воркеров ──
# REDIS_URL пуст — счётчики в памяти процесса (как раньше). Примеры:
# redis://127.0.0.1:6379/0,redis://:пароль@127.0.0.1:6379/0,unix:///var/run/redis/redis.sock?db=0
REDIS_URL            = _env_str("REDIS_URL", "").strip()
REDIS_PREFIX         = _env_str("REDIS_PREFIX", "wg-watch:")
REDIS_TIMEOUT        = _env_float("REDIS_TIMEOUT", 1.0, 0.1)
if REDIS_URL and not REDIS_URL.startswith(("redis://", "rediss://", "unix://")):
    logger.error("REDIS_URL must start with redis://, rediss:// or unix://")
    raise SystemExit(78)

# ─── URL_PREFIX ───────────────────────────────────────────────────────
URL_PREFIX           = _env_str("URL_PREFIX", "").rstrip("/")
if URL_PREFIX and not URL_PREFIX.startswith("/"):
    URL_PREFIX = "/" + URL_PREFIX

# ─── Upstream: Go-демон статистики ────────────────────────────────────
DAEMON_HOST          = _env_str("DAEMON_HOST", "127.0.0.1")
DAEMON_PORT          = _env_int("DAEMON_PORT", 18082, 1)
DAEMON_TIMEOUT       = _env_float("DAEMON_TIMEOUT", 2.0, 0.1)
DAEMON_TOKEN         = _require_env("DAEMON_TOKEN")

# ─── Upstream: Go-агент управления клиентами ──────────────────────────
MANAGER_HOST         = _env_str("MANAGER_HOST", "127.0.0.1")
MANAGER_PORT         = _env_int("MANAGER_PORT", 18083, 1)
MANAGER_TIMEOUT      = _env_float("MANAGER_TIMEOUT", 35.0, 0.1)
MANAGER_TOKEN        = _require_env("MANAGER_TOKEN")

# ─── Клиенты ──────────────────────────────────────────────────────────
CLIENT_NAME_MAX      = _env_int("CLIENT_NAME_MAX", 64, 1)
CLIENT_NAME_RE       = re.compile(rf"[A-Za-z0-9._-]{{1,{CLIENT_NAME_MAX}}}")

# ─── Прочее ───────────────────────────────────────────────────────────
PROXY_FIX_COUNT      = _env_int("PROXY_FIX_COUNT", 1, 0)
FLASK_DEBUG          = _env_bool("FLASK_DEBUG", False)

# .json намеренно НЕ включён: static/config.json не должен отдаваться без логина.
PUBLIC_STATIC_EXT    = {
    e.lower() for e in _env_list(
        "PUBLIC_STATIC_EXT",
        ".css,.js,.png,.jpg,.jpeg,.gif,.svg,.webp,.ico,"
        ".woff,.woff2,.ttf,.webmanifest",
    )
}

# ─── Пост-проверки ────────────────────────────────────────────────────
if len(WEB_SECRET_KEY) < SECRET_KEY_WARN_LEN:
    logger.warning("WEB_SECRET_KEY is shorter than %d characters", SECRET_KEY_WARN_LEN)
if HOST not in ("127.0.0.1", "localhost", "::1"):
    logger.warning(
        "HOST=%s is not loopback: ProxyFix trusts X-Forwarded-* headers, "
        "so the app must only be reachable through the reverse proxy", HOST)
if not ALLOWED_HOSTS:
    logger.warning("ALLOWED_HOSTS is empty: Host header check is disabled")
if not CSRF_TRUSTED_ORIGINS:
    logger.warning(
        "CSRF_TRUSTED_ORIGINS is empty: Origin/Referer check for "
        "state-changing requests is disabled (only the CSRF token is checked)")
if not PUBLIC_STATIC_EXT:
    logger.warning(
        "PUBLIC_STATIC_EXT is empty: no static files will be public — "
        "the login page CSS/JS will not load without authentication")

def _fatal(msg: str):
    logger.critical("startup refused: %s", msg)
    _stderr("CRITICAL", msg)
    raise SystemExit(78)

if len(DAEMON_TOKEN) < TOKEN_MIN_LEN:
    _fatal(f"DAEMON_TOKEN is too short (min {TOKEN_MIN_LEN} chars)")
if len(MANAGER_TOKEN) < TOKEN_MIN_LEN:
    _fatal(f"MANAGER_TOKEN is too short (min {TOKEN_MIN_LEN} chars)")
if len(WEB_SECRET_KEY) < SECRET_KEY_MIN_LEN:
    _fatal(f"WEB_SECRET_KEY is too short (min {SECRET_KEY_MIN_LEN} chars)")
if WEB_PASSWORD_MIN_LEN > 0 and len(WEB_PASSWORD) < WEB_PASSWORD_MIN_LEN:
    _fatal(f"WEB_PASSWORD must be at least {WEB_PASSWORD_MIN_LEN} characters")

STATIC_DIR            = Path(__file__).parent / "static"

# ═══════════════════════════════════════════════════════════════════════
# 4. НАСТРОЙКА FLASK-ПРИЛОЖЕНИЯ
# ═══════════════════════════════════════════════════════════════════════

# ─── Приложение и конфиг ──────────────────────────────────────────────
app                   = Flask(__name__, static_folder=None)
app.secret_key        = WEB_SECRET_KEY

app.config.update(
    SESSION_COOKIE_NAME="wg_watch_session",
    SESSION_COOKIE_SECURE=CSRF_COOKIE_SECURE,
    SESSION_COOKIE_HTTPONLY=SESSION_COOKIE_HTTPONLY,
    SESSION_COOKIE_SAMESITE=CSRF_COOKIE_SAMESITE,
    # Cookie живёт максимум из двух сроков; реальный срок сессии проверяется на сервере (session["ttl"]).
    PERMANENT_SESSION_LIFETIME=timedelta(seconds=max(WEB_SESSION_TTL, WEB_REMEMBER_TTL)),
    MAX_CONTENT_LENGTH=MAX_CONTENT_LENGTH,
)

# ─── Срок cookie берётся из самой сессии ──────────────────────────────
# Без галочки cookie живёт WEB_SESSION_TTL, с галочкой «запомнить меня» WEB_REMEMBER_TTL.
# Стандартный Flask ставит всем permanent-сессиям один общий срок, поэтому переопределяем расчёт Expires.
class _TtlSessionInterface(SecureCookieSessionInterface):
    def get_expiration_time(self, app, session):
        if session.permanent:
            ttl = session.get("ttl")
            if isinstance(ttl, (int, float)) and not isinstance(ttl, bool) and ttl > 0:
                ttl = min(ttl, max(WEB_SESSION_TTL, WEB_REMEMBER_TTL))
                return datetime.now(timezone.utc) + timedelta(seconds=ttl)
        return super().get_expiration_time(app, session)

app.session_interface = _TtlSessionInterface()

# ─── ProxyFix ─────────────────────────────────────────────────────────
if PROXY_FIX_COUNT > 0:
    app.wsgi_app = ProxyFix(
        app.wsgi_app,
        x_for=PROXY_FIX_COUNT,
        x_proto=PROXY_FIX_COUNT,
        x_host=PROXY_FIX_COUNT,
        x_prefix=PROXY_FIX_COUNT,
    )

app.config["APPLICATION_ROOT"] = URL_PREFIX or "/"
app.config["SESSION_COOKIE_PATH"] = URL_PREFIX or "/"

# ─── Хелперы ──────────────────────────────────────────────────────────
_AUTH_FP              = hmac.new(
                            WEB_SECRET_KEY.encode(),
                            (WEB_USER + "\0" + WEB_PASSWORD).encode(),
                            "sha256",
                        ).hexdigest()[:32]

def _s(value, limit: int = 64) -> str:
    return ascii(str(value)[:limit])

def _app_url(path: str = "/") -> str:
    return f"{URL_PREFIX}{path}"

# ═══════════════════════════════════════════════════════════════════════
# 5. ПРОВЕРКА HOST
# ═══════════════════════════════════════════════════════════════════════

@app.before_request
def _enforce_allowed_host():
    if not ALLOWED_HOSTS:
        return
    host = (request.host or "").split(":", 1)[0].strip().lower()
    if host and host not in ALLOWED_HOSTS:
        logger.warning(
            "rejected host=%r path=%s ip=%s",
            _s(host, 128), _s(request.path), _s(request.remote_addr),
        )
        abort(400, description="Bad Host header")

# ═══════════════════════════════════════════════════════════════════════
# 6. АУТЕНТИФИКАЦИЯ И CSRF
# ═══════════════════════════════════════════════════════════════════════

# ─── Проверка логина и пароля ─────────────────────────────────────────
def check_credentials(user: str, password: str) -> bool:
    u_ok = hmac.compare_digest(user.encode(), WEB_USER.encode())
    p_ok = hmac.compare_digest(password.encode(), WEB_PASSWORD.encode())
    return u_ok and p_ok

# ─── Состояние сессии ─────────────────────────────────────────────────
def _session_state() -> str:
    if not session.get("authenticated"):
        return "none"
    fp = session.get("fp", "")
    if not isinstance(fp, str) or not hmac.compare_digest(fp.encode(), _AUTH_FP.encode()):
        return "none"
    ts = session.get("login_ts", 0)
    ttl = session.get("ttl", WEB_SESSION_TTL)
    if (not isinstance(ts, (int, float)) or isinstance(ttl, bool)
            or not isinstance(ttl, (int, float))):
        return "expired"
    ttl = min(max(ttl, 1), max(WEB_SESSION_TTL, WEB_REMEMBER_TTL))
    if time.time() - ts > ttl:
        return "expired"
    return "ok"

# ─── Безопасный ?next= ────────────────────────────────────────────────
def _safe_next(raw) -> str:
    if not raw or len(raw) > NEXT_MAX_LEN:
        return "/"
    if any(ord(c) < 32 or ord(c) == 127 or c == "\\" for c in raw):
        return "/"
    if URL_PREFIX and (raw == URL_PREFIX or raw.startswith(URL_PREFIX + "/")):
        raw = raw[len(URL_PREFIX):] or "/"
    parts = urlsplit(raw)
    if parts.scheme or parts.netloc:
        return "/"
    if not raw.startswith("/") or raw.startswith("//"):
        return "/"
    return raw

# ─── CSRF-токен ───────────────────────────────────────────────────────
def _ensure_csrf() -> str:
    tok = session.get("csrf")
    if not tok:
        tok = secrets.token_urlsafe(32)
        session["csrf"] = tok
    return tok

@app.after_request
def _expose_csrf(resp):
    if _session_state() == "ok":
        resp.headers["X-CSRF-Token"] = _ensure_csrf()
    return resp

# ─── Проверка Origin/Referer ──────────────────────────────────────────
def _origin_of(url: str) -> str:
    parts = urlsplit(url)
    if not parts.scheme or not parts.netloc:
        return ""
    return f"{parts.scheme}://{parts.netloc}".lower()

def _check_trusted_origin() -> bool:
    if not CSRF_TRUSTED_ORIGINS:
        return True

    origin = request.headers.get("Origin")
    if origin:
        return _origin_of(origin) in CSRF_TRUSTED_ORIGINS

    referer = request.headers.get("Referer")
    if referer:
        ref_origin = _origin_of(referer)
        if ref_origin:
            return ref_origin in CSRF_TRUSTED_ORIGINS

    # Ни Origin, ни Referer не пришли (старый клиент, privacy-расширение, curl).
    # Пропускаем, но логируем: иначе такие запросы неотличимы от атаки без Referer.
    logger.info(
        "no Origin/Referer on state-changing request path=%s ip=%s",
        _s(request.path), _s(request.remote_addr),
    )
    return True

# ─── Декоратор csrf_protect ───────────────────────────────────────────
def csrf_protect(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if request.method in ("POST", "PUT", "PATCH", "DELETE"):
            tok = session.get("csrf", "")
            got = request.headers.get("X-CSRF-Token", "")
            if not tok or not hmac.compare_digest(tok.encode(), got.encode()):
                logger.warning("csrf failed path=%s ip=%s",
                               _s(request.path), _s(request.remote_addr))
                return jsonify({"ok": False, "error": "csrf_failed",
                                "message": "Invalid CSRF token"}), 403
            if not _check_trusted_origin():
                logger.warning(
                    "rejected origin path=%s ip=%s origin=%r referer=%r",
                    _s(request.path), _s(request.remote_addr),
                    _s(request.headers.get("Origin", ""), 128),
                    _s(request.headers.get("Referer", ""), 128),
                )
                return jsonify({
                    "ok": False, "error": "origin_not_allowed",
                    "message": "Origin not trusted",
                }), 403
        return f(*args, **kwargs)
    return wrapper

# ─── Декоратор login_required ─────────────────────────────────────────
def _login_redirect(expired: bool = False):
    target = _app_url("/login")
    query = {}
    if request.path not in ("/", ""):
        query["next"] = request.path
    if expired:
        # Страница входа покажет «Сессия истекла».
        query["expired"] = "1"
    if query:
        target += "?" + urlencode(query)
    return redirect(target)

def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        is_api = request.path.startswith("/api/")
        state = _session_state()
        if state != "ok":
            if state == "expired":
                session.clear()
            if is_api:
                if state == "expired":
                    logger.warning("expired session path=%s ip=%s",
                                   _s(request.path), _s(request.remote_addr))
                    return jsonify({"error": "session expired"}), 401
                logger.warning("unauthorized api access path=%s ip=%s",
                               _s(request.path), _s(request.remote_addr))
                return jsonify({"error": "unauthorized"}), 401
            return _login_redirect(expired=(state == "expired"))
        return f(*args, **kwargs)
    return wrapper

# ─── Логин и логаут ───────────────────────────────────────────────────
@app.route("/login", methods=["GET", "POST"])
def login():
    error = ""

    if request.method == "GET" and _session_state() == "ok":
        return redirect(_app_url("/"))

    # Сюда присылают, когда сессия истекла (сервер или фронт добавляют ?expired=1).
    if request.method == "GET" and request.args.get("expired") == "1":
        error = "error_session_expired"

    if request.method == "POST":
        ban_left = _login_ban_left()
        if ban_left > 0:
            logger.warning("login banned ip=%s seconds_left=%d", _client_ip(), ban_left)
            return _too_many(ban_left)

        user = request.form.get("user", "")
        password = request.form.get("password", "")

        if check_credentials(user, password):
            _reset_login_fails()
            session.clear()
            session["authenticated"] = True
            session["user"] = user
            session["fp"] = _AUTH_FP
            session["login_ts"] = time.time()

            remember = request.form.get("remember") == "1"
            # Срок жизни именно этой сессии: 12 часов или «запомнить меня» (7 дней).
            session["ttl"] = WEB_REMEMBER_TTL if remember else WEB_SESSION_TTL
            session.permanent = True
            logger.info("login ok user=%s ip=%s remember=%s", _s(user), _s(request.remote_addr), remember)
            return redirect(_app_url(_safe_next(request.args.get("next"))))

        ban_left = _register_login_fail()
        logger.warning("login failed user=%s ip=%s ban_left=%d", _s(user), _client_ip(), ban_left)
        if ban_left > 0:
            return _too_many(ban_left)
        error = "error_invalid_credentials"

    # remember_days не может быть 0 при WEB_REMEMBER_TTL < 86400 — иначе в шаблоне «0 дней».
    remember_days = max(1, WEB_REMEMBER_TTL // 86400)
    return render_template("login.html", error=error, ban_seconds=0, remember_days=remember_days)

@app.route("/logout", methods=["GET", "POST"])
def logout():
    session.clear()
    return redirect(_app_url("/login"))

# ─── Заголовки безопасности ───────────────────────────────────────────
@app.after_request
def _security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "same-origin")
    resp.headers.setdefault("X-Frame-Options", X_FRAME_OPTIONS)
    resp.headers.setdefault(
        "Content-Security-Policy",
        "frame-ancestors 'self'" if X_FRAME_OPTIONS == "SAMEORIGIN"
        else "frame-ancestors 'none'",
    )
    if request.path.startswith("/api/") or request.path in ("/", "/login", "/logout"):
        resp.headers["Cache-Control"] = "no-store"
    return resp

# ═══════════════════════════════════════════════════════════════════════
# 7. ОГРАНИЧЕНИЕ ЧАСТОТЫ
# ═══════════════════════════════════════════════════════════════════════

# ─── Структуры ────────────────────────────────────────────────────────
_login_failures       = defaultdict(deque)
_login_bans           = {}
_action_reqs          = defaultdict(deque)
_rate_lock            = threading.Lock()
_last_gc              = 0.0

# ─── IP клиента ───────────────────────────────────────────────────────
def _client_ip() -> str:
    return request.remote_addr or "unknown"

# ─── Очистка окон ─────────────────────────────────────────────────────
def _prune_old(ip: str, now: float) -> None:
    cutoff = now - LOGIN_FAIL_WINDOW
    dq = _login_failures[ip]
    while dq and dq[0] < cutoff:
        dq.popleft()

def _prune_actions(ip: str, now: float) -> None:
    cutoff = now - ACTION_WINDOW
    dq = _action_reqs[ip]
    while dq and dq[0] < cutoff:
        dq.popleft()

def _prune_stale(now: float) -> None:
    # Чистит пустые/устаревшие записи и истёкшие баны.
    # Это не строгий LRU: при переполнении LOGIN_MAX_TRACKED словарь
    # может временно вырасти, но пустые ключи убираются при каждом вызове.
    global _last_gc
    over = len(_login_failures) > LOGIN_MAX_TRACKED or len(_action_reqs) > LOGIN_MAX_TRACKED
    if not over and now - _last_gc < 60:
        return
    _last_gc = now

    for ip in [ip for ip, until in _login_bans.items() if until <= now]:
        _login_bans.pop(ip, None)

    max_window = max(LOGIN_FAIL_WINDOW, ACTION_WINDOW)
    for d in (_login_failures, _action_reqs):
        for ip in [k for k in d if k not in _login_bans and (not d[k] or d[k][-1] < now - max_window)]:
            d.pop(ip, None)

# ─── Проверка лимита действий ─────────────────────────────────────────
def _mem_check_rate_limit() -> bool:
    ip = _client_ip()
    now = time.time()
    with _rate_lock:
        _prune_actions(ip, now)
        _prune_stale(now)

        dq = _action_reqs[ip]
        if len(dq) >= ACTION_MAX_REQUESTS:
            return False

        dq.append(now)
        return True

# ─── Бан и неудачные логины ───────────────────────────────────────────
def _mem_login_ban_left() -> int:
    ip = _client_ip()
    now = time.time()
    with _rate_lock:
        until = _login_bans.get(ip)
        if until is None:
            return 0
        left = int(until - now)
        if left <= 0:
            _login_bans.pop(ip, None)
            _login_failures.pop(ip, None)
            return 0
        return left

def _mem_register_login_fail() -> int:
    ip = _client_ip()
    now = time.time()
    with _rate_lock:
        dq = _login_failures[ip]
        dq.append(now)
        _prune_old(ip, now)
        _prune_stale(now)

        if len(dq) >= LOGIN_MAX_FAILS:
            _login_bans[ip] = now + LOGIN_BAN_SECONDS
            dq.clear()
            return LOGIN_BAN_SECONDS
        return 0

def _mem_reset_login_fails() -> None:
    ip = _client_ip()
    with _rate_lock:
        _login_failures.pop(ip, None)
        _login_bans.pop(ip, None)

# ─── Redis-бэкенд ─────────────────────────────────────────────────────
# Все воркеры видят одни и те же счётчики. Если Redis недоступен, лимиты временно считаются в памяти
# процесса (запросы не блокируются и не пропускаются без ограничений), а в лог раз в минуту пишется предупреждение.
_redis = None
_redis_scripts = {}
_redis_warned_at = 0.0
_redis_retry_at = 0.0
REDIS_RETRY_INTERVAL = 60.0

# Скрипты выполняются в Redis атомарно: проверка и запись счётчика не могут перемешаться между воркерами.
_LUA_ACTION = """
local key, now, window, max, member = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
if redis.call('ZCARD', key) >= max then return 0 end
redis.call('ZADD', key, now, member)
redis.call('EXPIRE', key, window + 5)
return 1
"""
_LUA_FAIL = """
local fkey, bkey = KEYS[1], KEYS[2]
local now, window, max, ban, member = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), ARGV[5]
redis.call('ZREMRANGEBYSCORE', fkey, 0, now - window)
redis.call('ZADD', fkey, now, member)
redis.call('EXPIRE', fkey, window + 5)
if redis.call('ZCARD', fkey) >= max then
  redis.call('SET', bkey, '1', 'EX', ban)
  redis.call('DEL', fkey)
  return ban
end
return 0
"""

def _redis_target() -> str:
    # Адрес без пароля — для лога.
    u = urlsplit(REDIS_URL)
    if u.scheme == "unix":
        return "unix:" + u.path
    return f"{u.scheme}://{u.hostname}:{u.port or 6379}{u.path or ''}"

def _redis_init() -> None:
    global _redis
    if not REDIS_URL:
        return
    try:
        import redis
    except ImportError:
        logger.error("REDIS_URL is set but the 'redis' package is not installed: pip install redis")
        raise SystemExit(78)
    try:
        _redis = redis.Redis.from_url(
            REDIS_URL, socket_timeout=REDIS_TIMEOUT, socket_connect_timeout=REDIS_TIMEOUT,
            decode_responses=True, health_check_interval=30)
    except ValueError as e:
        logger.error("invalid REDIS_URL: %s", e)
        raise SystemExit(78)
    _redis_scripts["action"] = _redis.register_script(_LUA_ACTION)
    _redis_scripts["fail"] = _redis.register_script(_LUA_FAIL)
    try:
        _redis.ping()
        logger.info("rate-limit backend: redis %s", _redis_target())
    except Exception as e:
        logger.warning("Redis is unavailable at start (%s); in-memory rate-limit is used until it is back",
                       e.__class__.__name__)

# ─── Ленивая инициализация Redis в каждом воркере ─────────────────────
# redis-py не безопасен после fork(): соединение с сокетом, открытое в
# мастере, нельзя использовать в воркере. При --preload _redis_init()
# на уровне модуля выполнится в мастере — поэтому пересоздаём клиент
# в каждом воркере по PID.
_redis_pid = None

def _ensure_redis_for_worker() -> None:
    global _redis_pid
    if _redis_pid == os.getpid():
        return
    _redis_init()
    _redis_pid = os.getpid()

def _redis_log_down(exc: Exception) -> None:
    # Регистрировать сбой Redis не чаще одного раза в минуту.
    global _redis_warned_at
    now = time.time()
    if now - _redis_warned_at < 60:
        return
    _redis_warned_at = now
    logger.warning("Redis is down (%s: %s); falling back to in-memory backend",
                   exc.__class__.__name__, exc)

def _redis_try_reconnect() -> None:
    # Попытаться восстановить работу Redis не более одного раза за REDIS_RETRY_INTERVAL.
    global _redis, _redis_retry_at, _redis_warned_at
    if not REDIS_URL:
        return
    now = time.time()
    if now - _redis_retry_at < REDIS_RETRY_INTERVAL:
        return
    _redis_retry_at = now
    try:
        import redis as _redis_mod
        _redis = _redis_mod.Redis.from_url(
            REDIS_URL, socket_timeout=REDIS_TIMEOUT,
            socket_connect_timeout=REDIS_TIMEOUT,
            decode_responses=True,
            health_check_interval=30,
        )
        _redis_scripts["action"] = _redis.register_script(_LUA_ACTION)
        _redis_scripts["fail"] = _redis.register_script(_LUA_FAIL)
        _redis.ping()
        logger.info("Redis is back: redis backend in use (%s)", _redis_target())
    except Exception as e:
        _redis = None
        if time.time() - _redis_warned_at >= 60:
            _redis_warned_at = time.time()
            logger.warning("Redis is still unavailable (%s: %s); in-memory backend in use",
                           e.__class__.__name__, e)

def _redis_failed(exc: Exception) -> None:
    # Ограничение скорости: то же лимитированное логирование, что и в SSE.
    _redis_log_down(exc)

def _rk(kind: str, ip: str) -> str:
    return f"{REDIS_PREFIX}{kind}:{ip}"

# ─── Публичные функции лимитов ────────────────────────────────────────
def _check_rate_limit() -> bool:
    if _redis is not None:
        try:
            now = time.time()
            ok = _redis_scripts["action"](
                keys=[_rk("act", _client_ip())],
                args=[now, ACTION_WINDOW, ACTION_MAX_REQUESTS, f"{now}:{secrets.token_hex(4)}"])
            return bool(ok)
        except Exception as e:
            _redis_failed(e)
    return _mem_check_rate_limit()

def _login_ban_left() -> int:
    if _redis is not None:
        try:
            pttl = _redis.pttl(_rk("ban", _client_ip()))
            return int(math.ceil(pttl / 1000)) if pttl and pttl > 0 else 0
        except Exception as e:
            _redis_failed(e)
    return _mem_login_ban_left()

def _register_login_fail() -> int:
    if _redis is not None:
        try:
            ip, now = _client_ip(), time.time()
            return int(_redis_scripts["fail"](
                keys=[_rk("fail", ip), _rk("ban", ip)],
                args=[now, LOGIN_FAIL_WINDOW, LOGIN_MAX_FAILS, LOGIN_BAN_SECONDS,
                      f"{now}:{secrets.token_hex(4)}"]))
        except Exception as e:
            _redis_failed(e)
    return _mem_register_login_fail()

def _reset_login_fails() -> None:
    if _redis is not None:
        try:
            ip = _client_ip()
            _redis.delete(_rk("fail", ip), _rk("ban", ip))
        except Exception as e:
            _redis_failed(e)
    _mem_reset_login_fails()

# ─── Слишком много запросов ───────────────────────────────────────────
def _too_many(ban_left: int):
    resp = make_response(render_template(
        "login.html",
        error="error_too_many_attempts",
        ban_seconds=ban_left,
        remember_days=max(1, WEB_REMEMBER_TTL // 86400),
    ), 429)
    resp.headers["Retry-After"] = str(ban_left)
    return resp

# ═══════════════════════════════════════════════════════════════════════
# 8. REAL-TIME: ФОНОВЫЙ ОПРОС ДЕМОНА И SSE-ПОТОК
# ═══════════════════════════════════════════════════════════════════════

# ─── Интервал опроса демона (секунды) ─────────────────────────────────
SSE_POLL_INTERVAL = _env_float("SSE_POLL_INTERVAL", 1.0, 0.1)

# ─── Ключи Redis для SSE-кеша ─────────────────────────────────────────
# Вынесены в env, чтобы можно было менять префикс без правки кода
# (например, при нескольких инстансах wg-watch на одном Redis).
SSE_REDIS_STATE_KEY = _env_str("SSE_REDIS_STATE_KEY", "wg-watch:sse:state")
SSE_REDIS_EVENTS_KEY = _env_str("SSE_REDIS_EVENTS_KEY", "wg-watch:sse:events")

# ─── TTL записей в Redis (секунды) ────────────────────────────────────
# 0 = автовычисление (SSE_POLL_INTERVAL * 3 + 5). Явное значение полезно,
# если нужно пережить длительный сбой поллера без потери кеша.
_SSE_REDIS_TTL_RAW = _env_int("SSE_REDIS_TTL", 0, 0)
_SSE_TTL = (
    _SSE_REDIS_TTL_RAW
    if _SSE_REDIS_TTL_RAW > 0
    else int(SSE_POLL_INTERVAL * 3) + 5
)

# ─── Антиспам и backoff при недоступности демона ──────────────────────
_DAEMON_DOWN_REMIND_INTERVAL = 300.0
_DAEMON_BACKOFF_MAX = max(
    SSE_POLL_INTERVAL,
    min(15.0, max(_SSE_TTL - 2.0, SSE_POLL_INTERVAL)),
)

# ─── Флаг graceful shutdown для SSE ──────────────────────────────────
_sse_shutdown = False

def _set_sse_shutdown(signum, frame):
    # Обработчик сигнала: помечает SSE для закрытия.
    global _sse_shutdown
    logger.info("SSE shutdown signal received (signal %d)", signum)
    _sse_shutdown = True

try:
    signal.signal(signal.SIGTERM, _set_sse_shutdown)
    signal.signal(signal.SIGINT, _set_sse_shutdown)
except (ValueError, OSError):
    pass

# ─── Кеш состояния для SSE ────────────────────────────────────────────
_dashboard_lock = threading.Lock()
_in_memory_cache = {"state": None, "events": []}

def _down_state() -> dict:
    return {
        "uptime": None,
        "peers": [],
        "iface": {},
        "_daemon_alive": False,
    }

def _get_redis_for_sse():
    # Возвращает клиент Redis, если он доступен, в противном случае — None.
    # Не делаем ping() на каждый вызов: redis-py уже проверяет соединение
    # через health_check_interval=30, а лишний round-trip на каждый
    # SSE-тик (1/с × воркеры × 2 операции) — заметная нагрузка.
    global _redis
    if _redis is not None:
        return _redis
    if REDIS_URL:
        _redis_try_reconnect()
        if _redis is not None:
            return _redis
    return None

# ─── Throttle для warning'ов SSE-кеша ────────────────────────────────
_sse_redis_warned_at = 0.0

def _sse_redis_warn(exc: Exception, op: str) -> None:
    global _sse_redis_warned_at
    now = time.time()
    if now - _sse_redis_warned_at < 60:
        return
    _sse_redis_warned_at = now
    logger.warning("Redis SSE %s failed (%s: %s), using in-memory cache",
                   op, exc.__class__.__name__, exc)

def _sse_write_cache(state, events):
    # Записывает состояние в Redis или in-memory кеш.
    r = _get_redis_for_sse()
    if r is not None:
        try:
            pipe = r.pipeline()
            pipe.set(SSE_REDIS_STATE_KEY, json.dumps(state), ex=_SSE_TTL)
            pipe.set(SSE_REDIS_EVENTS_KEY, json.dumps(events), ex=_SSE_TTL)
            pipe.execute()
            return
        except Exception as e:
            _sse_redis_warn(e, "write")
    with _dashboard_lock:
        _in_memory_cache["state"] = state
        _in_memory_cache["events"] = events

def _sse_read_cache():
    # Читает состояние из Redis или in-memory кеша.
    r = _get_redis_for_sse()
    if r is not None:
        try:
            pipe = r.pipeline()
            pipe.get(SSE_REDIS_STATE_KEY)
            pipe.get(SSE_REDIS_EVENTS_KEY)
            raw_state, raw_events = pipe.execute()
            if raw_state is not None:
                state = json.loads(raw_state)
                events = json.loads(raw_events) if raw_events else []
                return state, events
        except Exception as e:
            _sse_redis_warn(e, "read")
    with _dashboard_lock:
        return _in_memory_cache["state"], _in_memory_cache["events"]

def _background_dashboard_poller() -> None:
    # Фоновый поток: опрашивает Go-демон и обновляет кеш для SSE-клиентов.
    # Работает на протяжении всего жизненного цикла приложения. При каждом
    # успешном ответе демона записывает state в кеш с флагом _daemon_alive=True.
    # При ошибке (сеть, таймаут, не-200) — записывает заглушку с
    # _daemon_alive=False, чтобы фронт показал баннер недоступности,
    # логирует смену состояния без спама и плавно увеличивает паузу.
    logger.info(
        "dashboard poller started: target=http://%s:%s interval=%.1fs ttl=%ds",
        DAEMON_HOST, DAEMON_PORT, SSE_POLL_INTERVAL, _SSE_TTL,
    )

    daemon_down = False
    last_down_log = 0.0
    sleep_for = SSE_POLL_INTERVAL

    def _interruptible_sleep(seconds: float) -> None:
        # Спим короткими шагами, чтобы быстро выйти по _sse_shutdown.
        deadline = time.monotonic() + seconds
        while not _sse_shutdown:
            left = deadline - time.monotonic()
            if left <= 0:
                return
            time.sleep(min(0.5, left))

    def _mark_down(reason: str) -> None:
        nonlocal daemon_down, last_down_log, sleep_for
        now = time.monotonic()
        if not daemon_down:
            logger.error("daemon unreachable during poll: %s", reason)
            daemon_down = True
            last_down_log = now
        elif now - last_down_log >= _DAEMON_DOWN_REMIND_INTERVAL:
            logger.warning("daemon is still unreachable: %s", reason)
            last_down_log = now

        _, cached_events = _sse_read_cache()
        _sse_write_cache(_down_state(), cached_events)
        sleep_for = min(sleep_for * 2, _DAEMON_BACKOFF_MAX)

    while not _sse_shutdown:
        try:
            r_state = requests.get(
                f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/state",
                headers=_daemon_headers(),
                timeout=DAEMON_TIMEOUT,
            )

            if r_state.status_code != 200:
                _mark_down(f"HTTP {r_state.status_code} for /api/state")
                _interruptible_sleep(sleep_for)
                continue

            state_data = r_state.json()
            state_data["_daemon_alive"] = True

            r_events = requests.get(
                f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/events",
                params={"limit": EVENTS_LIMIT},
                headers=_daemon_headers(),
                timeout=DAEMON_TIMEOUT,
            )

            if r_events.status_code == 200:
                events_data = r_events.json().get("events", [])
            else:
                events_data = []

            _sse_write_cache(state_data, events_data)

            if daemon_down:
                logger.info("daemon reconnected on http://%s:%s", DAEMON_HOST, DAEMON_PORT)
                daemon_down = False
            sleep_for = SSE_POLL_INTERVAL

        except requests.RequestException as e:
            _mark_down(str(e))
        except Exception as e:
            logger.error("unexpected poller error: %s", e)
            sleep_for = min(sleep_for * 2, _DAEMON_BACKOFF_MAX)

        _interruptible_sleep(sleep_for)

    logger.info("dashboard poller stopped (shutdown)")

_poller_started = False
_poller_lock = threading.Lock()

@app.before_request
def _ensure_poller():
    # Поллер должен жить в воркере gunicorn, а не в мастере:
    # при --preload модульный код выполняется до fork(), и тред там умирает.
    global _poller_started
    if not _poller_started:
        with _poller_lock:
            if not _poller_started:
                threading.Thread(
                    target=_background_dashboard_poller,
                    name="dashboard-poller",
                    daemon=True,
                ).start()
                _poller_started = True

# ─── Ленивая инициализация инфраструктуры воркера ─────────────────────
# Объединено в один before_request: Redis (после fork), janitor логов
# (тред умирает при fork), поллер SSE. Все три проверяют PID, так что
# повторные вызовы в одном воркере дешёвые.
@app.before_request
def _ensure_worker_infra():
    _ensure_redis_for_worker()
    _ensure_log_janitor()
    _ensure_poller()

# ─── SSE-эндпоинт ─────────────────────────────────────────────────────
@app.get("/api/stream")
@login_required
def api_stream():
    # Server-Sent Events: стримит кешированное состояние всем клиентам.
    # Каждый клиент получает одно долгое HTTP-соединение, по которому
    # сервер отправляет JSON-пакеты с интервалом SSE_POLL_INTERVAL.
    # Пользователь и лимиты добавляются к state на уровне Flask,
    # так как фоновый поток о них не знает.
    # При graceful shutdown (SIGTERM) генератор выходит из цикла,
    # соединение закрывается, EventSource автоматически переподключается.
    current_user = session.get("user")

    def generate():
        while not _sse_shutdown:
            state, events = _sse_read_cache()

            if state is not None:
                payload = {
                    "state": {
                        **state,
                        "user": current_user,
                        "limits": {"client_name_max": CLIENT_NAME_MAX},
                    },
                    "events": events,
                }
            else:
                payload = {
                    "state": {
                        "uptime": None,
                        "peers": [],
                        "iface": {},
                        "user": current_user,
                        "limits": {"client_name_max": CLIENT_NAME_MAX},
                    },
                    "events": [],
                }

            yield f"data: {json.dumps(payload)}\n\n"
            time.sleep(SSE_POLL_INTERVAL)

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )

# ═══════════════════════════════════════════════════════════════════════
# 9. ЧТЕНИЕ ЛОГОВ (ЧЕРЕЗ API ДЕМОНА)
# ═══════════════════════════════════════════════════════════════════════

# events.log Flask не читает: журнал принадлежит root и отдаётся демоном через /api/events.

# ═══════════════════════════════════════════════════════════════════════
# 10. УПРАВЛЕНИЕ КЛИЕНТАМИ (ЧЕРЕЗ GO-АГЕНТ WG-WATCH-MANAGER)
# ═══════════════════════════════════════════════════════════════════════

# ─── Заголовки к Go-сервисам ──────────────────────────────────────────
def _daemon_headers() -> dict:
    return {"X-Daemon-Token": DAEMON_TOKEN}

def _manager_headers() -> dict:
    return {"X-Manager-Token": MANAGER_TOKEN}

# ─── Валидация имени клиента ──────────────────────────────────────────
def _valid_client_name(name) -> bool:
    if not isinstance(name, str):
        return False
    if not CLIENT_NAME_RE.fullmatch(name):
        return False
    if name in (".", ".."):
        return False
    if name.startswith(".") or name.startswith("-"):
        return False
    return True

# ─── Ответ для браузера ───────────────────────────────────────────────
# Из ответа менеджера отдаём только безопасные поля (без путей к файлам и сырого текста).
_PUBLIC_RESULT_KEYS = ("ok", "error", "message", "name", "ip")

def _public_result(result: dict) -> dict:
    return {k: result[k] for k in _PUBLIC_RESULT_KEYS if k in result}

# ─── Соответствие имени скрипта и endpoint менеджера ──────────────────
# Словарь вместо подстрочного сравнения: "create" in script_name
# срабатывал бы на любое имя, содержащее подстроку.
_CLIENT_SCRIPTS = {
    "create-client.sh":            "/api/create",
    "delete-client.sh":            "/api/delete",
    "download-client-config.sh":   "/api/config",
}

# ─── Вызов Go-агента ──────────────────────────────────────────────────
def _run_client_script(script_name: str, name: str, ip: str | None = None,
                       client_ip: str = "unknown") -> tuple[int, dict]:
    endpoint = _CLIENT_SCRIPTS.get(script_name)
    if not endpoint:
        logger.error("unknown client script requested: %s", script_name)
        return 500, {"ok": False, "error": "unknown_script"}

    url = f"http://{MANAGER_HOST}:{MANAGER_PORT}{endpoint}"

    try:
        if "download" in script_name:
            r = requests.get(url, params={"name": name},
                             headers=_manager_headers(), timeout=MANAGER_TIMEOUT)
        else:
            payload = {"name": name}
            if ip:
                payload["ip"] = ip
            r = requests.post(url, json=payload,
                              headers=_manager_headers(), timeout=MANAGER_TIMEOUT)

        if r.status_code == 401:
            logger.error(
                "CRITICAL: Manager rejected token! Check MANAGER_TOKEN in env files. (endpoint=%s ip=%s)",
                _s(endpoint), _s(client_ip),
            )
            return 500, {"ok": False, "error": "manager_unreachable"}

        try:
            result = r.json()
        except ValueError:
            logger.error("manager returned non-JSON: %s", _s(r.text[:200]))
            result = {
                "ok": False,
                "error": "bad_response",
                "raw": r.text[:200],
            }

        return r.status_code, result

    except requests.RequestException as e:
        logger.error("manager API unreachable: %s", e)
        return 500, {"ok": False, "error": "manager_unreachable"}

# ═══════════════════════════════════════════════════════════════════════
# 11. МАРШРУТЫ API
# ═══════════════════════════════════════════════════════════════════════

# ─── Состояние ────────────────────────────────────────────────────────
@app.get("/api/state")
@login_required
def api_state():
    try:
        r = requests.get(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/state",
                         headers=_daemon_headers(), timeout=DAEMON_TIMEOUT)
        if r.status_code == 401:
            logger.error("CRITICAL: Daemon rejected token! Check DAEMON_TOKEN in env files.")
            raise ValueError("unauthorized")
        r.raise_for_status()
        data = r.json()
        data["user"] = session.get("user")
        data["limits"] = {"client_name_max": CLIENT_NAME_MAX}
        return jsonify(data)
    except Exception as e:
        logger.error("failed to reach stats daemon: %s", e)
        # Возвращаем 200 с полем error: фронт показывает баннер недоступности,
        # а не считает это фатальной ошибкой API.
        return jsonify({
            "error": "stats daemon unreachable",
            "peers": [],
            "iface": {},
            "traffic": {},
            "uptime": None,
            "user": session.get("user"),
            "limits": {"client_name_max": CLIENT_NAME_MAX},
        }), 200

# ─── События ──────────────────────────────────────────────────────────
# Журнал читает только демон (events.log принадлежит root:root); Flask получает события по его API.
@app.get("/api/events")
@login_required
def api_events():
    # Размер ленты задаёт сервер: EVENTS_LIMIT — общая лента, EVENTS_LIMIT_PEER (scope=peer) — лента выбранного клиента.
    # Явный ?limit= по-прежнему принимается; в любом случае потолок — EVENTS_LIMIT_MAX.
    default = EVENTS_LIMIT_PEER if request.args.get("scope") == "peer" else EVENTS_LIMIT
    try:
        limit = int(request.args.get("limit", default))
    except (ValueError, TypeError):
        limit = default
    limit = max(1, min(limit, EVENTS_LIMIT_MAX))
    try:
        r = requests.get(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/events",
                         params={"limit": limit}, headers=_daemon_headers(),
                         timeout=DAEMON_TIMEOUT)
        if r.status_code == 401:
            logger.error("CRITICAL: Daemon rejected token on /api/events! Check DAEMON_TOKEN in env files.")
            return jsonify({"error": "daemon_unauthorized"}), 500
        r.raise_for_status()
        events = r.json().get("events", [])
        return jsonify({"events": events if isinstance(events, list) else []})
    except Exception as e:
        logger.error("failed to get events from daemon: %s", e)
        return jsonify({"error": "stats daemon unreachable"}), 502

# ─── Скачивание событий ───────────────────────────────────────────────
@app.get("/api/events/download")
@login_required
def api_events_download():
    if not _check_rate_limit():
        resp = jsonify({"ok": False, "error": "too_many_requests",
                        "message": "Rate limit exceeded"})
        resp.headers["Retry-After"] = str(ACTION_WINDOW)
        return resp, 429
    try:
        r = requests.get(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/events/download",
            headers=_daemon_headers(), timeout=(DAEMON_TIMEOUT, EVENTS_DOWNLOAD_TIMEOUT))
        if r.status_code == 401:
            logger.error("CRITICAL: Daemon rejected token on /api/events/download! Check DAEMON_TOKEN in env files.")
            return jsonify({"error": "daemon_unauthorized"}), 500
        if r.status_code == 404:
            return jsonify({"error": "no_events_file"}), 404
        if r.status_code >= 400:
            return Response(
                r.content,
                status=r.status_code,
                mimetype=r.headers.get('Content-Type', 'application/json'),
                headers={"Cache-Control": "no-store"},
            )
    except requests.RequestException as e:
        logger.error("failed to download events from daemon: %s", e)
        return jsonify({"error": "stats daemon unreachable"}), 502
    logger.info("events log downloaded: ip=%s", _s(request.remote_addr))
    return Response(
        r.content,
        mimetype="application/x-ndjson",
        headers={"Content-Disposition": 'attachment; filename="wg-watch-events.log"'},
    )

# ─── Очистка событий ──────────────────────────────────────────────────
@app.post("/api/events/clear")
@login_required
@csrf_protect
def api_events_clear():
    try:
        r = requests.post(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/events/clear",
                          headers=_daemon_headers(), timeout=DAEMON_TIMEOUT)

        if r.status_code == 401:
            logger.error("CRITICAL: Daemon rejected token during clear events!")
            return jsonify({"ok": False, "error": "daemon_unauthorized"}), 500

        r.raise_for_status()

        logger.info("events log cleared by user=%s ip=%s",
                    _s(session.get("user")), _s(request.remote_addr))
        return jsonify({"ok": True})

    except requests.RequestException as e:
        logger.error("failed to reach daemon for clearing events: %s", e)
        return jsonify({"ok": False, "error": "daemon_unreachable"}), 500

# ─── История трафика пира ─────────────────────────────────────────────
@app.get("/api/traffic")
@login_required
def api_traffic():
    pk = request.args.get("pk", "")
    if not re.fullmatch(r"[A-Za-z0-9+/]{43}=", pk):
        return jsonify({"error": "invalid_pk"}), 400
    try:
        r = requests.get(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/traffic",
                         params={"pk": pk}, headers=_daemon_headers(),
                         timeout=DAEMON_TIMEOUT)
        if r.status_code == 401:
            logger.error("CRITICAL: Daemon rejected token on /api/traffic! Check DAEMON_TOKEN in env files.")
            return jsonify({"error": "daemon_unauthorized"}), 500
        if r.status_code == 404:
            return jsonify({"error": "not_found"}), 404
        r.raise_for_status()
        return jsonify(r.json())
    except Exception as e:
        logger.error("failed to get traffic history from daemon: %s", e)
        return jsonify({"error": "stats daemon unreachable"}), 502

# ─── Конфиг клиента ───────────────────────────────────────────────────
@app.get("/api/clients/<name>/config")
@login_required
def api_client_config(name):
    if not _valid_client_name(name):
        abort(400)

    status, result = _run_client_script(
        "download-client-config.sh", name,
        client_ip=request.remote_addr,
    )

    if status != 200 or not result.get("ok"):
        error_msg = result.get("error", "not_found")
        if error_msg == "client_not_found":
            return jsonify({"error": "config not found"}), 404
        return jsonify({"error": error_msg}), status

    content = result.get("content", "")

    if not content:
        return jsonify({"error": "empty config"}), 404

    logger.info("client config downloaded: name=%s ip=%s",
                _s(name), _s(request.remote_addr))

    return make_response(
        content,
        200,
        {
            "Content-Type": "text/plain",
            "Content-Disposition": f"attachment; filename=wg-{name}.conf",
        },
    )

# ─── Создание клиента ─────────────────────────────────────────────────
@app.post("/api/clients/create")
@login_required
@csrf_protect
def api_clients_create():
    if not _check_rate_limit():
        resp = jsonify({"ok": False, "error": "too_many_requests",
                        "message": "Rate limit exceeded"})
        resp.headers["Retry-After"] = str(ACTION_WINDOW)
        return resp, 429

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        data = {}
    raw_name = data.get("name", "")
    name = raw_name.strip() if isinstance(raw_name, str) else ""

    if not _valid_client_name(name):
        return jsonify({"ok": False, "error": "invalid_name",
                        "message": "Invalid client name"}), 400

    logger.info("api create client: name=%s ip=%s",
                _s(name), _s(request.remote_addr))
    status, result = _run_client_script(
        "create-client.sh", name,
        client_ip=request.remote_addr,
    )

    if status == 200 and result.get("ok"):
        logger.info("client created: %s", _s(name))
    else:
        logger.warning("client creation failed: %s status=%d err=%s",
                       _s(name), status, result.get("error"))

    return jsonify(_public_result(result)), status

# ─── Удаление клиента ─────────────────────────────────────────────────
@app.post("/api/clients/delete")
@login_required
@csrf_protect
def api_clients_delete():
    if not _check_rate_limit():
        resp = jsonify({"ok": False, "error": "too_many_requests",
                        "message": "Rate limit exceeded"})
        resp.headers["Retry-After"] = str(ACTION_WINDOW)
        return resp, 429

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        data = {}
    raw_name = data.get("name", "")
    name = raw_name.strip() if isinstance(raw_name, str) else ""

    if not _valid_client_name(name):
        return jsonify({"ok": False, "error": "invalid_name",
                        "message": "Invalid client name"}), 400

    logger.info("api delete client: name=%s ip=%s",
                _s(name), _s(request.remote_addr))
    status, result = _run_client_script(
        "delete-client.sh", name,
        client_ip=request.remote_addr,
    )

    if status == 200 and result.get("ok"):
        logger.info("client deleted: %s", _s(name))
    else:
        logger.warning("client deletion failed: %s status=%d err=%s",
                       _s(name), status, result.get("error"))

    return jsonify(_public_result(result)), status

# ─── Healthcheck ──────────────────────────────────────────────────────
_health_warned_at = 0.0

@app.get("/check")
def healthz():
    global _health_warned_at
    problems = []

    try:
        r = requests.get(f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/state",
                         headers=_daemon_headers(), timeout=DAEMON_TIMEOUT)
        if r.status_code == 401:
            problems.append({"service": "stats_daemon", "error": "Unauthorized (token mismatch)"})
        else:
            r.raise_for_status()
    except Exception as e:
        problems.append({"service": "stats_daemon", "error": str(e)})

    try:
        r = requests.get(f"http://{MANAGER_HOST}:{MANAGER_PORT}/api/config?name=ping",
                         headers=_manager_headers(), timeout=DAEMON_TIMEOUT)
        if r.status_code == 401:
            problems.append({"service": "manager", "error": "Unauthorized (token mismatch)"})
        elif r.status_code not in (200, 400, 404):
            problems.append({
                "service": "manager",
                "error": f"unexpected status {r.status_code}",
            })
    except Exception as e:
        problems.append({"service": "manager", "error": str(e)})

    if not problems:
        return jsonify({"status": "ok"})

    # Мониторинг дёргает /check часто — throttle'им warning раз в минуту,
    # чтобы не забивать лог при лежащем демоне/менеджере.
    now = time.time()
    if now - _health_warned_at >= 60:
        _health_warned_at = now
        logger.warning("healthcheck problems: %s", problems)
    if _session_state() != "ok":
        # Без входа не раскрываем адреса и тексты внутренних ошибок.
        return jsonify({"status": "error"}), 503
    return jsonify({"status": "error", "problems": problems}), 503

# Лёгкая проверка сессии: если дошли до тела — кука валидна.
@app.get("/api/sign")
@login_required
def api_sign():
    return jsonify({
        "verified": True,
        "user": session.get("user"),
        "server_time": time.time(),
    })

# ═══════════════════════════════════════════════════════════════════════
# 12. ПРОВЕРКА ТОКЕНОВ ПРИ СТАРТЕ
# ═══════════════════════════════════════════════════════════════════════

def _startup_check_token(service: str, url: str, headers: dict,
                         ok_statuses: tuple[int, ...] = (200,)) -> None:
    last_err = None
    for attempt in range(1, STARTUP_TOKEN_RETRIES + 1):
        try:
            r = requests.get(url, headers=headers, timeout=STARTUP_TOKEN_TIMEOUT)
        except requests.RequestException as e:
            last_err = f"{e.__class__.__name__}: {e}"
            logger.warning("startup check %s attempt %d/%d: %s",
                           service, attempt, STARTUP_TOKEN_RETRIES, last_err)
            if attempt < STARTUP_TOKEN_RETRIES:
                time.sleep(STARTUP_TOKEN_RETRY_DELAY)
            continue

        if r.status_code in (401, 403):
            _fatal(
                f"{service} rejected token (HTTP {r.status_code}) at {url}: "
                f"check {'DAEMON_TOKEN' if service == 'daemon' else 'MANAGER_TOKEN'} "
                f"in env files and in the service's own config"
            )

        if r.status_code in ok_statuses:
            logger.info("startup check %s: OK (HTTP %d)", service, r.status_code)
            return

        last_err = f"unexpected HTTP {r.status_code}"
        logger.warning("startup check %s attempt %d/%d: %s",
                       service, attempt, STARTUP_TOKEN_RETRIES, last_err)
        if attempt < STARTUP_TOKEN_RETRIES:
            time.sleep(STARTUP_TOKEN_RETRY_DELAY)

    _fatal(f"{service} is not reachable at {url} after "
           f"{STARTUP_TOKEN_RETRIES} attempts: {last_err}")

def _startup_check_tokens() -> None:
    if not STARTUP_TOKEN_CHECK:
        logger.warning("STARTUP_TOKEN_CHECK=False: skipping token check at startup")
        return

    _startup_check_token(
        "daemon",
        f"http://{DAEMON_HOST}:{DAEMON_PORT}/api/ping",
        _daemon_headers(),
        ok_statuses=(200,),
    )
    _startup_check_token(
        "manager",
        f"http://{MANAGER_HOST}:{MANAGER_PORT}/api/ping",
        _manager_headers(),
        ok_statuses=(200,),
    )

_startup_check_tokens()

# ═══════════════════════════════════════════════════════════════════════
# 13. СТАТИЧЕСКИЕ ФАЙЛЫ
# ═══════════════════════════════════════════════════════════════════════

# ─── Главная ──────────────────────────────────────────────────────────
@app.get("/")
@login_required
def index():
    return send_from_directory(STATIC_DIR, "index.html")

# ─── Статика ──────────────────────────────────────────────────────────
@app.get("/<path:path>")
def static_files(path):
    if any(part.startswith(".") for part in path.split("/")):
        abort(404)
    if (_session_state() != "ok"
            and Path(path).suffix.lower() not in PUBLIC_STATIC_EXT):
        abort(404)
    return send_from_directory(STATIC_DIR, path)

# ═══════════════════════════════════════════════════════════════════════
# 14. ЗАПУСК / ОСТАНОВКА
# ═══════════════════════════════════════════════════════════════════════

# ─── Старт ────────────────────────────────────────────────────────────
_START_TS             = time.time()
_start_logged         = False
_stop_logged          = False

def _log_startup_once():
    global _start_logged
    if _start_logged:
        return
    _start_logged = True
    logger.info(
        "wg-watch web started: pid=%d ppid=%d host=%s port=%s iface=%s prefix=%r "
        "frame_options=%s csrf_secure=%s csrf_samesite=%s proxy_fix=%d",
        os.getpid(), os.getppid(), HOST, PORT, WG_IFACE, URL_PREFIX,
        X_FRAME_OPTIONS, CSRF_COOKIE_SECURE, CSRF_COOKIE_SAMESITE, PROXY_FIX_COUNT,
    )
    if _DEFAULTS_USED:
        logger.warning(
            "env defaults used (%d): %s",
            len(_DEFAULTS_USED),
            ", ".join(f"{n}={v!r}" for n, v in _DEFAULTS_USED),
        )

# ─── Остановка ────────────────────────────────────────────────────────
def _log_shutdown(reason: str):
    global _stop_logged
    if _stop_logged:
        return
    _stop_logged = True
    logger.info(
        "wg-watch web stopping: reason=%s pid=%d uptime=%.1fs",
        reason, os.getpid(), time.time() - _START_TS,
    )

atexit.register(lambda: _log_shutdown("atexit"))

_log_startup_once()

# ─── Точка входа ──────────────────────────────────────────────────────
if __name__ == "__main__":
    app.run(host=HOST, port=PORT, debug=FLASK_DEBUG)
