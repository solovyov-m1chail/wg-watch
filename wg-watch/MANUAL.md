# wg-watch — установка

Здесь путь от чистого сервера до работающего дашборда. Идите по шагам сверху вниз и выполняйте команды от `root`.

Проверено на Debian 12 (Bookworm). Репозиторий: <https://github.com/solovyov-m1chail/wg-watch>

> [!CAUTION]
> Аудита безопасности не было. Не выставляйте дашборд в открытый интернет. Программа предоставляется «как есть», см. [`LICENSE`](../LICENSE).

## Содержание

- [0. Что нужно заранее](#0-что-нужно-заранее)
- [1. Скачать проект](#1-скачать-проект)
- [2. Пользователь и каталоги](#2-пользователь-и-каталоги)
- [3. Собрать Go-сервисы](#3-собрать-go-сервисы)
- [4. Python-окружение](#4-python-окружение)
- [5. WireGuard, если его ещё нет](#5-wireguard-если-его-ещё-нет)
- [6. Заполнить конфиги](#6-заполнить-конфиги)
- [7. Права на конфиги](#7-права-на-конфиги)
- [8. Резервная копия WireGuard](#8-резервная-копия-wireguard)
- [9. Юниты systemd](#9-юниты-systemd)
- [10. Reverse proxy (nginx)](#10-reverse-proxy-nginx)
- [11. Запуск и проверка](#11-запуск-и-проверка)
- [12. Если что-то не работает](#12-если-что-то-не-работает)
- [13. Эксплуатация](#13-эксплуатация)
- [14. Ограничения](#14-ограничения)
- [15. SSE и ограничения при fork-воркерах](#15-sse-и-ограничения-при-fork-воркерах)

## 0. Что нужно заранее

- Linux с systemd.
- WireGuard: команды `wg`, `wg-quick`; интерфейс управляется как `wg-quick@<интерфейс>` (например `wg-quick@wg0`).
- Go (версия — в `go.mod`) — для сборки daemon и manager.
- Python 3 (проверялось на 3.13) + модуль `venv` (на Debian/Ubuntu пакет `python3-venv` или `python3.X-venv`).
- Утилиты: `flock`, `awk`, `timeout`, `logger` (util-linux / coreutils), `hostname`, `date`.
- **iptables** (или `nftables` с совместимым слоем) — необходим для правил NAT в WireGuard.
- Для почты: команда `mail` (GNU Mailutils) + MTA (например postfix).
- Reverse proxy для HTTPS (пример для nginx — в разделе 10).
- `openssl` (для генерации токенов).

Проверить наличие критических утилит:

```bash
command -v go python3 systemctl flock awk timeout wg wg-quick openssl git sudo curl
```

Если какой-то команды нет — установите соответствующий пакет в соответствии с вашим дистрибутивом.
Например, установка самых необходимых пакетов:

```bash
apt install git sudo curl
```

> *Если WireGuard не установлен. (см. раздел 5).*

### Установка Go (если не установлен)
Если команда `go version` выдаёт «command not found» — Go отсутствует. Установите одним из способов ниже.

Вариант 1 — из репозитория (быстро):

```bash
apt update
apt install golang-go
```

Минус: в Debian/Ubuntu stable версия может быть ниже требуемой в `go.mod`. Если `go build` жалуется на версию — используйте вариант 2.

Вариант 2 — с официального сайта (рекомендуется):

```bash
curl -LO https://go.dev/dl/go1.27.5.linux-amd64.tar.gz
rm -rf /usr/local/go
tar -C /usr/local -xzf go1.27.5.linux-amd64.tar.gz
echo 'export PATH=$PATH:/usr/local/go/bin' > /etc/profile.d/go.sh
source /etc/profile.d/go.sh
```

Для другой архитектуры (arm64 и т. д.) возьмите нужный архив со страницы go.dev — URL меняется на соответствующий (например, `go1.27.5.linux-arm64.tar.gz`).

Проверка после установки:

```bash
go version
# Ожидается: go1.27.x или новее
```

## 1. Скачать проект

Пути в проекте зашиты на `/opt/wg-watch`.

```bash
mkdir -p /opt/wg-watch
```

Скопируйте туда содержимое каталога `wg-watch/` из репозитория (то есть чтобы получилось `/opt/wg-watch/src`, `/opt/wg-watch/web`, `/opt/wg-watch/conf`, `/opt/wg-watch/systemd` и т.д.).

Если клонируете репозиторий:

```bash
git clone https://github.com/solovyov-m1chail/wg-watch.git /tmp/wg-watch-src
cp -a /tmp/wg-watch-src/wg-watch/. /opt/wg-watch/
chmod +x /opt/wg-watch/scripts/create-client.sh
chmod +x /opt/wg-watch/scripts/delete-client.sh
chmod +x /opt/wg-watch/scripts/download-client-config.sh
```

Проверьте, что появились:

```
/opt/wg-watch/src/daemon
/opt/wg-watch/src/manager
/opt/wg-watch/web
/opt/wg-watch/conf
/opt/wg-watch/systemd
/opt/wg-watch/scripts
/opt/wg-watch/lib
/opt/wg-watch/bin
/opt/wg-watch/requirements.txt
/opt/wg-watch/MANUAL.md
```

## 2. Пользователь и каталоги

Веб-сервис работает от непривилегированного пользователя `wg-watch`.
Демон и менеджер работают от `root`.

Создать пользователя:

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin wg-watch
```

> Путь к `nologin` зависит от дистрибутива; проверьте: `command -v nologin`.

Создать каталоги `logs/` и `pids/` (в репозитории их нет):

```bash
mkdir -p /opt/wg-watch/logs /opt/wg-watch/pids
chown wg-watch:wg-watch /opt/wg-watch/logs /opt/wg-watch/pids
chmod 750 /opt/wg-watch/logs /opt/wg-watch/pids
```

Создать каталог `data/` (для `traffic-history.json`):

```bash
mkdir -p /opt/wg-watch/data
chown root:root /opt/wg-watch/data
chmod 700 /opt/wg-watch/data
```

## 3. Собрать Go-сервисы

```bash
cd /opt/wg-watch/src/daemon && chmod +x build.sh && ./build.sh
cd /opt/wg-watch/src/manager && chmod +x build.sh && ./build.sh
```

Бинарники появятся в `/opt/wg-watch/bin/`:

```
wg-watch-daemon
wg-watch-manager
```

Права:

```bash
chown root:root /opt/wg-watch/bin/*
chmod 750 /opt/wg-watch/bin/*
```

## 4. Python-окружение

Для работы веб-интерфейса требуется виртуальное окружение Python.

**Важно:** В некоторых дистрибутивах (Debian/Ubuntu) модуль `venv` не входит в базовый пакет python3 и требует отдельной установки.

Если при создании venv вы видите ошибку:
> *The virtual environment was not created successfully because ensurepip is not available... You may need to use sudo with that command. After installing the python3-venv package...*

Установите пакет `python3-venv` (или версии вашего python, например `python3.11-venv`):

```bash
apt update
apt install python3-venv
```

После установки создайте окружение:

```bash
cd /opt/wg-watch
python3 -m venv venv
./venv/bin/pip install -r requirements.txt
```

> Важно: venv создавать на самом сервере, не копировать с другой машины.

Проверьте, что пользователь `wg-watch` может читать venv:

```bash
sudo -u wg-watch test -r /opt/wg-watch/venv/bin/python && echo OK
```

Если venv лежит не в `/opt/wg-watch/venv` — поправьте `ExecStart` в `/opt/wg-watch/systemd/wg-watch-web.service`.

## 5. WireGuard, если его ещё нет

Уже настроен? Переходите к разделу 6. Если нет, хватит интерфейса, ключей и NAT.

**1. Установить WireGuard и iptables:**

```bash
apt update
apt install wireguard iptables
```

Пакет `wireguard` подтянет `wg` и `wg-quick`. Пакет `iptables` необходим, так как скрипты `wg-quick` используют его для настройки маршрутизации (NAT). Без него запуск интерфейса завершится ошибкой `iptables: command not found`.

**2. Включить IP forwarding** (без этого клиенты не выйдут в интернет):

```bash
echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/99-wireguard.conf
sysctl -p /etc/sysctl.d/99-wireguard.conf
```

Проверка: `sysctl net.ipv4.ip_forward` должен вернуть `1`.

**3. Создать каталог и ключи сервера:**

```bash
mkdir -p /etc/wireguard
chmod 700 /etc/wireguard
cd /etc/wireguard
umask 077
wg genkey | tee priv.key | wg pubkey > pub.key
```

`priv.key` — приватный ключ сервера, `pub.key` — публичный.

**4. Создать серверный конфиг** `/etc/wireguard/<iface>.conf` (имя интерфейса — ваше, например `wg0`):

```ini
[Interface]
PrivateKey = <содержимое priv.key>
Address = 10.10.10.1/24
ListenPort = 51820

PostUp = iptables -A FORWARD -i %i -j ACCEPT; iptables -t nat -A POSTROUTING -o <ваш-внешний-интерфейс> -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -t nat -D POSTROUTING -o <ваш-внешний-интерфейс> -j MASQUERADE
```

Замените `<ваш-внешний-интерфейс>` на реальный (узнать: `ip route ls default` — имя после `dev`, например `eth0` или `ens18`). `Address` — подсеть туннеля; `10.10.10.1/24` — пример, можно любую `/24`.

**5. Запустить и включить автозапуск:**

```bash
systemctl enable --now wg-quick@<iface>
```

Проверка: `wg show` должен показать интерфейс и `listening port: 51820`.

**6. Проверить, что wg-watch видит интерфейс:**

```bash
wg show <iface>
```

Если интерфейс поднят и `wg show` работает — wg-watch сможет его опрашивать. Дальше заполняйте `wg-clients.env` под эту схему (раздел 6.4).

> **Важно:** 
> 1. `PostUp`/`PostDown` с `MASQUERADE` нужны только если клиенты должны выходить в интернет через сервер. Если достаточно доступа только к VPN-подсети — эти строки можно опустить, но тогда `ALLOWED_IPS` в `wg-clients.env` должен быть только `10.10.10.0/24` (или ваша подсеть), а не `0.0.0.0/0`.
> 2. Папка `/etc/wireguard/clients` для хранения конфигов клиентов **создастся автоматически** скриптами `create-client.sh` при первом добавлении клиента. Вам не нужно создавать её вручную.

## 6. Заполнить конфиги

В `/opt/wg-watch/conf/` лежат образцы `*.env.example`.
Скопируйте каждый под именем без суффикса `.example`:

```bash
cd /opt/wg-watch/conf
for f in *.env.example; do cp "$f" "${f%.example}"; done
cp policy.conf.example policy.conf    # только если нужны политики
```

Токены генерируйте командой:

```bash
openssl rand -base64 32     # для DAEMON_TOKEN в wg-watch-daemon.env
openssl rand -base64 32     # для MANAGER_TOKEN в wg-watch-manager.env
openssl rand -hex 32        # для WEB_SECRET_KEY в wg-watch-web.env
```

### 6.1. `wg-watch-daemon.env`

**Обязательные (без них демон не стартует):**

```
WG_IFACE
MAIL_TO, MAIL_FROM, MAIL_ENABLED
INTERVAL, PEER_TIMEOUT, OBSERVE_WINDOW, OFFLINE_CONFIRM,
COOLDOWN, SAME_ENDPOINT_COOLDOWN
PID_DIR, CLIENTS_DIR, LOG_DIR, LOG_FILE, EVENTS_FILE
EVENTS_RETENTION_DAYS, EVENTS_TRIM_INTERVAL,
TRAFFIC_WINDOW, TRAFFIC_TIMEOUT,
EVENTS_MAX_LINES, EVENTS_KEEP_LINES, MAIL_QUEUE_SIZE
DAEMON_TOKEN
```

**Необязательные (есть дефолты в коде):**

```
STALE_TIMEOUT (3600, минимум 60)
TRAFFIC_HISTORY (TRAFFIC_WINDOW, максимум 604800)
TRAFFIC_FILE (пусто — история не сохраняется)
TRAFFIC_SAVE_INTERVAL (300, минимум 30)
MAIL_RETRIES (10, минимум 1)
MAIL_RETRY_DELAY (5, минимум 1)
MAIL_RETRY_MAX_DELAY (60, минимум 1)
POLICY_FILE (пусто — политики выключены)
POLICY_LOG_FILE (пусто — события политик в общий лог)
TOKEN_MIN_LEN (32, минимум 16)
DAEMON_HOST (127.0.0.1)
DAEMON_PORT (18082)
MAIL_SMTP_PORT (25)
LOG_MAX_BYTES (5000000, 0 — выключить, иначе минимум 1024)
LOG_BACKUP_COUNT (5, минимум 1)
LOG_MAX_AGE_DAYS (30, 0 — не удалять по возрасту)
```

Обязательно заполнить:

| Переменная | Что указать |
|---|---|
| `WG_IFACE` | имя вашего WireGuard-интерфейса (например `wg0`) |
| `DAEMON_TOKEN` | `openssl rand -base64 32`; **должен совпадать** с `DAEMON_TOKEN` в `wg-watch-web.env` |
| `MAIL_TO`, `MAIL_FROM`, `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT` | если почта не нужна — `MAIL_ENABLED=false` |
| `POLICY_FILE` | `/opt/wg-watch/conf/policy.conf`; если политики не нужны — можно оставить, файла просто не будет |

Проверить/подогнать под себя (дефолты рабочие — трогайте только если понимаете, что делаете):

**Мониторинг (секунды):**

| Переменная | Что значит | В примере | Когда менять |
|---|---|---|---|
| `INTERVAL` | как часто опрашивать ядро | `2` | уменьшить/увеличить, если много/мало пиров |
| `PEER_TIMEOUT` | насколько старым может быть handshake у онлайн-клиента | `200` | если клиенты редко шлют keepalive |
| `OBSERVE_WINDOW` | за это время должны меняться счётчики трафика | `60` | обычно не трогать |
| `OFFLINE_CONFIRM` | сколько секунд оффлайн должен подтвердиться | `60` | чтобы не было «дребезга» |
| `COOLDOWN` | переподключение раньше этого срока не даёт уведомления | `60` | если почта слишком частая |
| `SAME_ENDPOINT_COOLDOWN` | то же для переподключения с того же адреса | `300` | обычно не трогать |
| `STALE_TIMEOUT` | после этого дашборд прячет адрес и активность (минимум 60) | `3600` | обычно не трогать |

**Графики трафика:**

| Переменная | Что значит | В примере | Когда менять |
|---|---|---|---|
| `TRAFFIC_WINDOW` | короткое окно для спарклайнов (сек) | `300` | больше/меньше по вкусу |
| `TRAFFIC_TIMEOUT` | передаётся дашборду вместе с данными графиков (сек) | `60` | обычно не трогать |
| `TRAFFIC_HISTORY` | длина длинной истории (сек), **не больше `604800` (7 суток)** | `86400` | если нужна история длиннее/короче |
| `TRAFFIC_FILE` | файл, куда сохраняется история | `/opt/wg-watch/data/traffic-history.json` | если меняете путь `data/` |
| `TRAFFIC_SAVE_INTERVAL` | как часто сохранять историю (сек) | `900` | чтобы реже/чаще писать на диск |

**Журнал событий (`events.log`):**

| Переменная | Что значит | В примере | Когда менять |
|---|---|---|---|
| `EVENTS_RETENTION_DAYS` | сколько дней хранить события | `15` | если нужна история дольше |
| `EVENTS_TRIM_INTERVAL` | как часто обрезать журнал (сек) | `3600` | обычно не трогать |
| `EVENTS_MAX_LINES` | порог строк, после которого запускается обрезка | `400` | если журнал растёт слишком быстро |
| `EVENTS_KEEP_LINES` | сколько строк оставить после обрезки; **должно быть меньше `EVENTS_MAX_LINES` и `>= EVENTS_LIMIT` / `EVENTS_LIMIT_PEER` из `web.env`** | `300` | только вместе с `EVENTS_MAX_LINES` |

> **Важно: `EVENTS_KEEP_LINES` vs лимиты интерфейса.**
> `EVENTS_KEEP_LINES` в `wg-watch-daemon.env` должен быть `>= EVENTS_LIMIT` и `>= EVENTS_LIMIT_PEER` из `wg-watch-web.env`. Если он меньше — лента событий в интерфейсе будет короче, чем ожидает UI (часть событий не показывается). Это не ошибка старта, но неочевидный эффект.
>
> Если сомневаетесь — оставьте значения как в `*.example`. Ломают чаще всего два места: `TRAFFIC_HISTORY` > 604800 и `EVENTS_KEEP_LINES` >= `EVENTS_MAX_LINES` (или меньше лимитов интерфейса).

Пути (обычно менять не нужно):

```
PID_DIR=/opt/wg-watch/pids
LOG_DIR=/opt/wg-watch/logs
LOG_FILE=/opt/wg-watch/logs/wg-watch-daemon.log
EVENTS_FILE=/opt/wg-watch/logs/events.log
CLIENTS_DIR=/etc/wireguard/clients
TRAFFIC_FILE=/opt/wg-watch/data/traffic-history.json
```

**Ротация логов демона** (действует и на `policy.log`):

| Переменная | По умолчанию | Что значит |
|---|---|---|
| `LOG_MAX_BYTES` | `5000000` | размер, после которого лог сжимается в `.gz`; `0` выключает |
| `LOG_BACKUP_COUNT` | `5` | сколько архивов хранить |
| `LOG_MAX_AGE_DAYS` | `30` | через сколько дней удалять архив; `0` не удалять |

### 6.2. `wg-watch-manager.env`

Обязательно заполнить:

| Переменная | Что указать |
|---|---|
| `MANAGER_TOKEN` | `openssl rand -base64 32` **должен совпадать** с `MANAGER_TOKEN` в `wg-watch-web.env` |

Проверить/подогнать:

| Переменная | Значение |
|---|---|
| `CLIENT_NAME_MAX` | `64` **должен совпадать** в `wg-watch-web.env`,`wg-watch-manager.env`,`wg-clients.env` |
| `CLIENT_SCRIPT_TIMEOUT` | `30` **должен быть меньше** `MANAGER_TIMEOUT` в `wg-watch-web.env` |

Пути:

```
MANAGER_LOG=/opt/wg-watch/logs/wg-watch-manager.log
CLIENT_SCRIPTS_DIR=/opt/wg-watch/scripts
PID_DIR=/opt/wg-watch/pids
MANAGER_HOST=127.0.0.1
MANAGER_PORT=18083
```

Для ротации лога менеджера есть те же `LOG_MAX_BYTES`, `LOG_BACKUP_COUNT`, `LOG_MAX_AGE_DAYS`.

### 6.3. `wg-watch-web.env`

Обязательно заполнить:

| Переменная | Что указать |
|---|---|
| `DAEMON_TOKEN` | тот же, что в `wg-watch-daemon.env` |
| `MANAGER_TOKEN` | тот же, что в `wg-watch-manager.env` |
| `WEB_SECRET_KEY` | `openssl rand -hex 32` |
| `WEB_USER` | `admin` (или свой логин) |
| `WEB_PASSWORD` | ваш пароль, минимум 10 символов |
| `WG_IFACE` | `wg0` (заменить `CHANGE_ME`) |
| `ALLOWED_HOSTS` | `127.0.0.1,localhost,<ваш домен или IP>`; если список пуст — проверка Host отключена (не рекомендуется) |
| `CSRF_TRUSTED_ORIGINS` | `https://<ваш домен>,http://<ваш IP>:6060` (со схемой, через запятую) |
| `URL_PREFIX` | `/wg-watch`; **должен совпадать** с путём на reverse proxy и с `<base href>` в `web/static/index.html` и `web/templates/login.html` |
| `CLIENT_NAME_MAX` | `64` **должен совпадать** в `wg-watch-web.env`,`wg-watch-manager.env`,`wg-clients.env` |

Проверить/подогнать:

```
EVENTS_LIMIT, EVENTS_LIMIT_PEER, EVENTS_LIMIT_MAX
DAEMON_TIMEOUT=2.0
MANAGER_TIMEOUT=35.0             # больше CLIENT_SCRIPT_TIMEOUT
CLIENT_NAME_MAX=64               # совпадает с менеджером и библиотекой скриптов
CSRF_COOKIE_SECURE=1             # См. важное примечание ниже!
CSRF_COOKIE_SAMESITE=Strict
SESSION_COOKIE_HTTPONLY=1
LOGIN_MAX_FAILS, LOGIN_FAIL_WINDOW, LOGIN_BAN_SECONDS
ACTION_MAX_REQUESTS, ACTION_WINDOW
REDIS_URL=redis://127.0.0.1:6379/0
    # Необязательно. Нужен только если хотите хранить счётчики rate-limit
    # в Redis (общие для нескольких воркеров) или запускаете веб с workers > 1.
    # При workers=1 (как в wg-watch-web.service) можно оставить пустым —
    # счётчики и SSE-кеш будут в памяти процесса.
LOG_FILE=/opt/wg-watch/logs/wg-watch-web.log
LOG_MAX_BYTES=5000000            # минимум 1024
LOG_BACKUP_COUNT=3               # 0 выключает ротацию
LOG_MAX_AGE_DAYS=30
HOST=127.0.0.1
PORT=6060

# SSE / фоновый поллер
SSE_POLL_INTERVAL=1.0            # интервал опроса демона фоновым потоком
SSE_REDIS_STATE_KEY=wg-watch:sse:state
SSE_REDIS_EVENTS_KEY=wg-watch:sse:events
SSE_REDIS_TTL=0                  # 0 = автовычисление (SSE_POLL_INTERVAL*3+5)
STARTUP_TOKEN_CHECK=1
STARTUP_TOKEN_TIMEOUT=5.0
STARTUP_TOKEN_RETRIES=3
STARTUP_TOKEN_RETRY_DELAY=1.0
PROXY_FIX_COUNT=1
```

> **Важно про `CSRF_COOKIE_SECURE`:**
> - Установите значение `1`, если доступ к дашборду осуществляется **только через HTTPS** (reverse proxy с SSL).
> - Установите значение `0`, если вы тестируете установку по **HTTP** (без шифрования) или если reverse proxy пока не настроен на HTTPS.
> - **Симптом ошибки:** Если стоит `1`, а вы заходите по HTTP, браузер не примет cookie безопасности, и вас будет постоянно перекидывать на страницу авторизации даже после правильного ввода логина/пароля.

> **SSE и Redis:** `SSE_REDIS_TTL=0` означает автовычисление
> (`SSE_POLL_INTERVAL * 3 + 5`). Явное значение полезно, если нужно
> пережить длительный сбой поллера без потери кеша. При `workers > 1`
> Redis обязателен — см. раздел 15.

### 6.4. `wg-clients.env`

Обязательно заполнить под свою схему WireGuard:

| Переменная | Что указать |
|---|---|
| `SERVER_CONFIG` | `/etc/wireguard/wg0.conf` |
| `CLIENTS_DIR` | `/etc/wireguard/clients` |
| `SERVER_PUBLIC_KEY_FILE` | `/etc/wireguard/<ваш-файл-публичного-ключа>` |
| `WG_IFACE` | `wg0` |
| `EVENTS_FILE` | `/opt/wg-watch/logs/events.log`; **должен совпадать** с `EVENTS_FILE` в `wg-watch-daemon.env` |
| `DNS` | `10.10.10.1` |
| `ALLOWED_IPS` | `10.10.10.0/24,192.168.0.200/32` |
| `SERVER_ENDPOINT` | `vpn.example.org:51820` |
| `CLIENT_SUBNET_PREFIX` | `10.10.10` |
| `CLIENT_IP_MIN` | `2` |
| `CLIENT_IP_MAX` | `254` |
| `CLIENT_NAME_MAX` | `64` **должен совпадать** в `wg-watch-web.env`,`wg-watch-manager.env`,`wg-clients.env` |
| `SERVER_IP_LAST_OCTET` | `1` |
| `CLIENT_MAIL_ENABLED` | `NO` (при `YES` письмо содержит `.conf` с приватным ключом; принимает **только** `YES` / `NO`) |
| `CLIENT_MAIL_TO`, `CLIENT_MAIL_FROM`, `CLIENT_MAIL_SMTP_HOST`, `CLIENT_MAIL_SMTP_PORT` | параметры почты |

> Важно: значения по умолчанию в примере взяты из чужой установки. Всегда задавайте свои `DNS`, `ALLOWED_IPS`, `SERVER_ENDPOINT` и пути.

### 6.5. `policy.conf` (необязательно)

Если политики не нужны — файл можно не создавать (или не указывать `POLICY_FILE` в `wg-watch-daemon.env`).
Если нужны — скопируйте `policy.conf.example` в `policy.conf` и заполните:

```ini
[minecraft]
peers = 10.10.10.5
online_to_run_command  = systemctl start minecraft
offline_to_run_command = systemctl stop minecraft
online_skip_if = systemctl is-active --quiet minecraft
offline_only_if_online_ran = yes
offline_delay = 120
command_timeout = 30
enabled = yes
```

Файл **должен** принадлежать `root` и не быть доступным на запись группе/всем, иначе демон его не загрузит (см. раздел 7).

| Ключ | Что это |
|---|---|
| `peers` | IP, имена или публичные ключи через запятую |
| `online_to_run_command`, `offline_to_run_command` | команды; нужна хотя бы одна |
| `online_skip_if` | если команда вернула 0, запуск пропускается |
| `offline_only_if_online_ran` | выключать только то, что включил демон; по умолчанию `yes` |
| `offline_delay` | пауза перед выключением, секунды |
| `command_timeout` | предел работы команды, по умолчанию 120 секунд |
| `enabled` | `yes` или `no` |

**Журнал политик (`policy.log`)**

Куда демон пишет, что делали политики. Настраивается в `wg-watch-daemon.env`:

```bash
POLICY_FILE=/opt/wg-watch/conf/policy.conf
POLICY_LOG_FILE=/opt/wg-watch/logs/policy.log
```

- Если `POLICY_LOG_FILE` задан, события политик идут в этот файл, а не в общий лог демона.
- Если он пустой, они пишутся в `wg-watch-daemon.log` с пометкой `POLICY:`.
- Ошибки загрузки самого `policy.conf` ищите в `wg-watch-daemon.log`.
- Файл появляется при первом событии. Ротируется так же, как лог демона (`LOG_*`): `policy.log.1.gz`, `policy.log.2.gz` и так далее.
- В нём видно, кто подключился или отключился, какая команда запущена или пропущена и с каким кодом она завершилась.

```bash
tail -f /opt/wg-watch/logs/policy.log
zcat /opt/wg-watch/logs/policy.log.1.gz    # предыдущий архив
```

> **⚠️ Важно!!!**
> Команды из `online_to_run_command` / `offline_to_run_command` выполняются от `root` (внутри песочницы systemd-юнита демона). Команда вроде `rm -rf` там действительно опасна. Доверяйте файлу `policy.conf` как root-скрипту: только `root:root`, только `600`, никаких посторонних с правом записи.
> Если политики не нужны — не создавайте файл (или не указывайте `POLICY_FILE` в `wg-watch-daemon.env`).

### 6.6. Значения, которые должны совпадать между файлами

| Переменная | Где должна совпадать |
|---|---|
| `DAEMON_TOKEN` | `wg-watch-daemon.env` и `wg-watch-web.env` |
| `MANAGER_TOKEN` | `wg-watch-manager.env` и `wg-watch-web.env` |
| `CLIENT_NAME_MAX` | `wg-watch-manager.env` и `wg-watch-web.env` и `wg-clients.env` |
| `CLIENT_SCRIPT_TIMEOUT` (менеджер) | меньше `MANAGER_TIMEOUT` (веб) |
| `EVENTS_FILE` | `wg-watch-daemon.env` и `wg-clients.env` |
| `URL_PREFIX` | с путём на прокси и `<base href>` в HTML |

При неверной конфигурации сервисы не запускаются и завершаются с кодом `78` (`EX_CONFIG`).

## 7. Права на конфиги

```bash
chown root:root /opt/wg-watch/conf/*.env
chmod 600 /opt/wg-watch/conf/*.env
```

Если создан `policy.conf`:

```bash
chown root:root /opt/wg-watch/conf/policy.conf
chmod 600 /opt/wg-watch/conf/policy.conf
```

> Демон не загрузит `policy.conf`, если он не `root` или доступен на запись группе/всем.

## 8. Резервная копия WireGuard

Сделайте копию **до** того, как пробовать управление клиентами:

```bash
cp -a /etc/wireguard /etc/wireguard.bak.$(date +%F)
```

Скрипты переписывают серверный конфиг и **не откатывают** изменения при ошибке. Скрипты не делают резервную копию сами.

## 9. Юниты systemd

Юниты запускаются в песочнице и требуют, чтобы перечисленные в них пути уже существовали, иначе сервис не стартует (`status=226/NAMESPACE`). На свежей установке создайте каталог клиентов заранее:

```bash
mkdir -p /etc/wireguard/clients
chmod 700 /etc/wireguard/clients
```

Если вы не используете политики и не создавали `policy.conf`, в `wg-watch-daemon.service` поставьте перед его путём в `ReadOnlyPaths=` дефис: `-/opt/wg-watch/conf/policy.conf`.

Копируем файлы сервисов в систему и перечитываем конфигурацию systemd:

```bash
cp /opt/wg-watch/systemd/*.service /etc/systemd/system/
chown root:root /etc/systemd/system/wg-watch-*.service
chmod 644 /etc/systemd/system/wg-watch-*.service
systemctl daemon-reload
```

Сервисы (пока **не** запускайте — сначала раздел 10 и проверьте конфиги):

```
wg-watch-daemon.service
wg-watch-manager.service
wg-watch-web.service
```

## 10. Reverse proxy (nginx)

> **Это только скелет.** Готового «безопасного» конфига здесь нет: Не выставляйте дашборд в открытый интернет «как есть» — только за reverse proxy с ограничением по IP.

Поправьте адрес upstream, подключение заголовков безопасности и CSP.

```nginx
# Wg-watch dashboard.
location /wg-watch/ {
    proxy_pass http://127.0.0.1:6060/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Должно совпадать с URL_PREFIX в wg-watch-web.env.
    proxy_set_header X-Forwarded-Prefix /wg-watch;
    proxy_connect_timeout 5s;
    # Больше MANAGER_TIMEOUT (35 с), иначе оборвёт создание клиента.
    proxy_read_timeout 30s;
    proxy_send_timeout 30s;
    proxy_buffering off;
}

# Отдельно для частых API: тот же прокси, но без access_log
# и с длинным таймаутом для SSE-потока.
# rewrite срезает /wg-watch/ (proxy_pass здесь без URI).
location ~ ^/wg-watch/api/(sign|traffic|stream) {
    rewrite ^/wg-watch/(.*)$ /$1 break;
    proxy_pass http://127.0.0.1:6060;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Должно совпадать с URL_PREFIX в wg-watch-web.env.
    proxy_set_header X-Forwarded-Prefix /wg-watch;
    # Для SSE: сбрасываем Connection, чтобы nginx не рвал долгое соединение.
    proxy_set_header Connection "";
    proxy_connect_timeout 5s;
    # SSE-поток живёт долго — 1 час.
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
    proxy_buffering off;
    # Отключаем access_log: эти API опрашиваются постоянно,
    # иначе лог быстро забьёт диск.
    access_log off;
}
```

`URL_PREFIX` в `wg-watch-web.env` должен совпадать с путём на прокси и с `<base href>` в `web/static/index.html` и `web/templates/login.html`.

> **Важно про SSE (`/api/stream`):**
> - `proxy_read_timeout 1h` — соединение SSE долгое; без этого nginx оборвёт поток через 30 с.
> - `proxy_set_header Connection ""` — обязательно, иначе nginx может закрыть keep-alive.
> - `proxy_buffering off` — иначе события будут копиться в буфере и приходить пачками.
> - `X-Accel-Buffering: no` Flask уже отдаёт сам, но `proxy_buffering off` всё равно нужен.

> Если в логе веб-части видите:
> `ALLOWED_HOSTS is empty: Host header check is disabled` —
> значит `ALLOWED_HOSTS` пуст. Впишите свой домен/IP.
>
> Если видите:
> `CSRF_TRUSTED_ORIGINS is empty: Origin/Referer check ... disabled` —
> значит `CSRF_TRUSTED_ORIGINS` пуст. Впишите `https://<домен>` (со схемой).
>
> Если в строке `wg-watch web started` видите `iface=CHANGE_ME` —
> значит в `wg-watch-web.env` не заменён `WG_IFACE`.

## 11. Запуск и проверка

```bash
systemctl enable --now wg-watch-daemon wg-watch-manager wg-watch-web
```

### ⚠️ Важная проверка после запуска

Сразу после запуска проверьте статус сервисов на наличие ошибок конфигурации systemd:

```bash
systemctl status wg-watch-daemon wg-watch-manager wg-watch-web
```

**Если вы видите предупреждение:**
> `Failed to add dependency on wg-quick@****CHANGE_ME!***.service, ignoring: Invalid argument`

Это значит, что в файле `/etc/systemd/system/wg-watch-daemon.service` нужно заменить заглушку `****CHANGE_ME!***` на реальное имя вашего WireGuard-интерфейса (например, `wg0`).

**Как исправить:**
1. Отредактируйте файл: `nano /etc/systemd/system/wg-watch-daemon.service`
2. Найдите строки `After=` и `Wants=`.
3. Замените `****CHANGE_ME!***` на имя вашего интерфейса (например, `wg-quick@wg0.service`).
4. Примените изменения:
   ```bash
   systemctl daemon-reload
   systemctl restart wg-watch-daemon
   ```

Если в статусе нет ошибок и видно `Active: active (running)`, можно переходить к проверке работоспособности.

### Проверка здоровья

```bash
curl -s http://127.0.0.1:18082/healthz   # демон
curl -s http://127.0.0.1:18083/healthz   # менеджер
curl -s http://127.0.0.1:6060/check      # веб + связь с демоном/менеджером
```

Ожидаемые ответы (у всех трёх — `{"status":"ok"}`):

| Команда | Порт | Ожидаемый ответ |
|---|---|---|
| `curl -s http://127.0.0.1:18082/healthz` | 18082 | `{"status":"ok"}` |
| `curl -s http://127.0.0.1:18083/healthz` | 18083 | `{"status":"ok"}` |
| `curl -s http://127.0.0.1:6060/check` | 6060 | `{"status":"ok"}` |

Пример вывода:

```
[root@SRV-Depo ~]# curl -s http://127.0.0.1:18082/healthz
{"status":"ok"}
[root@SRV-Depo ~]# curl -s http://127.0.0.1:18083/healthz
{"status":"ok"}
[root@SRV-Depo ~]# curl -s http://127.0.0.1:6060/check
{"status":"ok"}
```

### Что означают ответы healthz

| Команда | 200 + `{"status":"ok"}` | 503 + `{"status":"degraded","error":"wg_poll_failed"}` |
|---|---|---|
| `curl -s http://127.0.0.1:18082/healthz` | демон жив, WireGuard опрашивается | демон жив, но последний опрос WireGuard не удался (нет интерфейса/модуля/прав) |
| `curl -s http://127.0.0.1:18083/healthz` | менеджер жив | — (менеджер всегда отдаёт `{"status":"ok"}`, если процесс жив) |
| `curl -s http://127.0.0.1:6060/check` | веб жив и видит демон + менеджер | — (веб отдаёт свой статус; если демон/менеджер недоступны, смотрите лог веба) |

Если демон отвечает 503 `wg_poll_failed` — проверьте `WG_IFACE` и что интерфейс поднят (`wg show`).

## 12. Если что-то не работает

Начните с состояния сервисов и журналов:

```bash
systemctl status wg-watch-daemon wg-watch-manager wg-watch-web
journalctl -u wg-watch-daemon -n 50 --no-pager
journalctl -u wg-watch-web -n 50 --no-pager
tail -n 50 /opt/wg-watch/logs/wg-watch-manager.log
```

> Менеджер пишет свои сообщения в файл, а не в journald, поэтому его лог смотрим через `tail`.

**Частые случаи:**

| Что видите | Что делать |
|---|---|
| `Connection refused` | сервис не запущен, смотрите `systemctl status` и `journalctl` |
| код выхода `78` | ошибка в конфиге: проверьте `conf/*.env` (раздел 6) и права (раздел 7) |
| `status=226/NAMESPACE` | нет файла или каталога из юнита (раздел 9) |
| `Failed to add dependency ... CHANGE_ME` | впишите свой интерфейс в `After=` юнита демона, затем `systemctl daemon-reload` |
| демон отвечает `503 wg_poll_failed` | проверьте `WG_IFACE` и что интерфейс поднят (`wg show`) |
| `/check` не `ok`, а демон и менеджер `ok` | не совпадают токены, `DAEMON_HOST/PORT` или `MANAGER_HOST/PORT` |
| пира нет в дашборде | нет файла `<CLIENTS_DIR>/<имя>/public.key` с его ключом |
| `ALLOWED_HOSTS is empty` в веб-логе | заполните `ALLOWED_HOSTS` |
| `CSRF_TRUSTED_ORIGINS is empty` в веб-логе | заполните `CSRF_TRUSTED_ORIGINS` |
| SSE-поток рвётся через ~30 с | увеличьте `proxy_read_timeout` для `/wg-watch/api/stream` (см. раздел 10) |
| События приходят пачками, а не сразу | проверьте `proxy_buffering off` и `X-Accel-Buffering: no` |
| Состояние «мигает» при `workers > 1` | включите Redis (`REDIS_URL`) или запустите веб с `workers=1` (раздел 15) |
| Демон получает N запросов/с вместо 1 | фоновый поллер стартует в каждом воркере — см. раздел 15 |

### Что проверить после запуска

Откройте дашборд по адресу `/wg-watch/` на вашем прокси и убедитесь, что:

- видны пиры, их статус online/offline и графики;
- создаётся тестовый клиент (если нужен менеджер);
- приходит почта (если включена);
- в `/opt/wg-watch/logs/` нет ошибок конфигурации;
- если включены политики, в `policy.log` появляются записи после подключения клиента.

## 13. Эксплуатация

Логи: `/opt/wg-watch/logs/`
(`wg-watch-daemon.log`, `wg-watch-manager.log`, `wg-watch-web.log`, `events.log`, `policy.log`)

### Ротация логов

| Журнал | Кто ротирует | Настройки |
|---|---|---|
| `wg-watch-daemon.log`, `policy.log` | сам демон, в `.gz` | `LOG_*` в `wg-watch-daemon.env` |
| `wg-watch-manager.log` | сам менеджер, в `.gz` | `LOG_*` в `wg-watch-manager.env` |
| `wg-watch-web.log` | сама веб-часть, в `.gz` | `LOG_*` в `wg-watch-web.env` |
| `events.log` | демон обрезает по строкам и возрасту, без архивов | `EVENTS_*` в `wg-watch-daemon.env` |

Архивы называются `<файл>.1.gz` (самый новый), `.2.gz` и так далее; читать их можно через `zcat` или `zless`. Пути `LOG_FILE`, `POLICY_LOG_FILE` и `MANAGER_LOG` не должны быть симлинками.

`logrotate` для этих файлов не нужен.

Переменные `LOG_*` необязательны: без них действуют значения по умолчанию.

Статус: `systemctl status wg-watch-daemon` (и `-manager`, `-web`)

Коды выхода сервисов: `0` — норма, `1` — ошибка, `78` — ошибка конфигурации.

> **SSE-поток:** каждый открытый дашборд держит одно долгое HTTP-соединение
> к `/wg-watch/api/stream`. При `SIGTERM` веб-часть закрывает генераторы,
> `EventSource` на клиенте переподключается автоматически. Если в логе
> nginx видите обрывы `upstream timed out` на `/api/stream` — увеличьте
> `proxy_read_timeout` (раздел 10).

CLI-скрипты (от `root`, `--json` для машинного вывода):

### Коды выхода скриптов:

```bash
scripts/create-client.sh          --name NAME [--ip IP] [--json]
scripts/delete-client.sh          --name NAME [--json]
scripts/download-client-config.sh --name NAME [--json]
scripts/create-client.sh --list [--json]
```

Таблица кодов выхода:
| Код | Значение |
|---|---|
| `0` | успех |
| `2` | недопустимое имя или IP |
| `3` | клиент не найден (или уже существует при создании) |
| `4` | нет свободного IP или IP занят |
| `5` | не удалась перезагрузка WireGuard (изменения уже записаны) |
| `64` | неверные аргументы |
| `1` | прочие ошибки |

Политики: `conf/policy.conf`; перечитать без перезапуска:

```bash
kill -HUP $(cat /opt/wg-watch/pids/daemon.pid)
```

## 14. Ограничения

- Нет отката: если после изменения серверного конфига не удалась перезагрузка WireGuard, изменения остаются на диске.
- Скрипты не делают резервную копию серверного конфига.
- В дашборде можно создавать и удалять клиентов, но не редактировать.
- Один аккаунт для входа, без 2FA, без ролей.
- Только IPv4-подсеть `/24` для клиентов. IPv6 не поддерживается.
- Проверялось только на Linux + systemd + `wg-quick` + Python 3.13.
- Аудит безопасности не проводился. Не выставляйте в открытый интернет «как есть»; только за reverse proxy с ограничением по IP и 2FA.
- SSE-кеш при `workers > 1` без Redis не консистентен между воркерами;
  фоновый поллер запускается в каждом воркере (см. раздел 15).

## 15. SSE и ограничения при fork-воркерах

Веб-часть отдаёт состояние через **Server-Sent Events** (`/api/stream`).
Фоновый поток (`_background_dashboard_poller`) раз в `SSE_POLL_INTERVAL`
секунд опрашивает демон и кладёт снимок состояния в кеш (Redis, если
доступен, иначе in-memory). SSE-клиенты читают этот кеш.

**Ограничения при fork-воркерах (gunicorn/uwsgi с `workers > 1`):**

- Фоновый поллер стартует **в каждом воркере** — это `N` параллельных
  опросов демона вместо одного. При `workers=4` и `SSE_POLL_INTERVAL=1.0`
  демон получает 4 запроса/с вместо 1.
- In-memory кеш (`_in_memory_cache`) **не разделяется между воркерами**.
  Если Redis недоступен, SSE-клиент, попавший на воркер A, увидит только
  состояние, которое записал поллер воркера A. Состояние может «мигать»
  при переподключении.
- `_sse_shutdown` — глобальная переменная процесса; при `SIGTERM` каждый
  воркер завершает свой поллер и свои SSE-генераторы независимо.
- При `workers > 1` **обязательно** используйте Redis (`REDIS_URL`),
  иначе кеш не консистентен между воркерами.

> **Рекомендация:** запускайте веб-часть с **одним воркером**
> (`workers=1`, `threads=N`) — так и сделано в `wg-watch-web.service`.
> В этом режиме **Redis не нужен**: счётчики rate-limit и SSE-кеш живут
> в памяти процесса. Redis включайте только если сознательно поднимаете
> `workers > 1` (тогда он обязателен, иначе кеш не консистентен между
> воркерами, а фоновый поллер стартует в каждом воркере).

**Проверка, что SSE работает:**

```bash
# Должен прийти первый пакет data: {...} и соединение не закрываться.
curl -N -H "Cookie: session=<ваша-сессия>" \
    http://127.0.0.1:6060/wg-watch/api/stream
```

Если поток сразу закрывается — смотрите лог веба и таймауты nginx
(раздел 10). Если события приходят с задержкой — проверьте
`proxy_buffering off` и `X-Accel-Buffering: no`.

**Диагностика поллера:**

- В логе веба при старте: `dashboard poller started: target=... interval=... ttl=...`.
- При остановке: `dashboard poller stopped (shutdown)`.
- При недоступности демона: `daemon unreachable during poll: ...` —
  дашборд покажет баннер недоступности (`_daemon_alive: false`).
- При `SIGTERM` в логе: `SSE shutdown signal received (signal 15)`.
```
- При `SIGTERM` в логе: `SSE shutdown signal received (signal 15)`.
