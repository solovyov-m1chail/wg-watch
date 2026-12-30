# Настройки wg-watch

Это справочник по файлам из `conf/`.

- [0. Быстрая проверка](#0-быстрая-проверка)
- [1. Подготовка файлов](#1-подготовка-файлов)
- [2. wg-watch-daemon.env](#2-wg-watch-daemonenv)
- [3. wg-watch-manager.env](#3-wg-watch-managerenv)
- [4. wg-watch-web.env](#4-wg-watch-webenv)
- [5. wg-clients.env](#5-wg-clientsenv)
- [6. policy.conf и policy.log](#6-policyconf-и-policylog)
- [7. Что должно совпадать](#7-что-должно-совпадать)
- [8. Проверка по логам после запуска](#8-проверка-по-логам-после-запуска)

Все файлы должны быть `root:root 600`. После изменения перезапустите нужный сервис. Если в конфиге ошибка, сервис не запустится и вернёт код `78`.

## 0. Быстрая проверка

```bash
# 1. Не осталось ли CHANGE_ME
grep -rn 'CHANGE_ME' /opt/wg-watch/conf/

# 2. Токены совпадают (каждая строка должна встречаться 2 раза)
grep -h -E '^(DAEMON_TOKEN|MANAGER_TOKEN)=' /opt/wg-watch/conf/*.env \
  | sort | uniq -c

# 3. Права на файлы
stat -c '%U:%G %a %n' /opt/wg-watch/conf/*.env

# 4. Пустые ALLOWED_HOSTS / CSRF_TRUSTED_ORIGINS
grep -E '^(ALLOWED_HOSTS|CSRF_TRUSTED_ORIGINS)=$' /opt/wg-watch/conf/wg-watch-web.env
```

Если что-то не так — смотрите раздел 7 ([«Что должно совпадать»](#7-что-должно-совпадать)).

## 1. Подготовка файлов

Скопируйте каждый `*.env.example` под именем без `.example`:

```bash
cd /opt/wg-watch/conf
for f in *.env.example; do cp "$f" "${f%.example}"; done
cp policy.conf.example policy.conf    # только если нужны политики
```

> Права на файлы конфигурации выставляются одним блоком в [`MANUAL.md`](../MANUAL.md), раздел 7.
> Если ставите конфиги отдельно от MANUAL — выполните:
>
> ```bash
> chown root:root /opt/wg-watch/conf/*.env
> chmod 600 /opt/wg-watch/conf/*.env
> chown root:root /opt/wg-watch/conf/policy.conf
> chmod 600 /opt/wg-watch/conf/policy.conf
> ```

> **Кто и откуда читает env:**
>
> - `wg-watch-daemon` — systemd (`EnvironmentFile=...`), от `root`.
> - `wg-watch-manager` — **сам** читает `/opt/wg-watch/conf/wg-watch-manager.env` (`loadEnvFile`), путь зашит; уже заданные в окружении переменные не перезаписываются.
> - `wg-watch-web` — systemd (`EnvironmentFile=...`), от `wg-watch`.
>
> Поэтому `conf/*.env` должны быть `root:root 600`.

## 2. `wg-watch-daemon.env`

**Кто читает:** `wg-watch-daemon` (работает от `root`).

**За что отвечает:**

- мониторинг WireGuard (`WG_IFACE`, `INTERVAL`, `PEER_TIMEOUT` и др.);
- журнал событий (`EVENTS_FILE`, `EVENTS_MAX_LINES`, `EVENTS_KEEP_LINES`, `EVENTS_RETENTION_DAYS`);
- история трафика (`TRAFFIC_*`, `TRAFFIC_FILE`);
- почта об онлайн/оффлайн (`MAIL_*`);
- политики (`POLICY_FILE`, `POLICY_LOG_FILE`);
- локальный HTTP API (`DAEMON_HOST`, `DAEMON_PORT`);
- общий секрет с веб-частью (`DAEMON_TOKEN`);
- ротация логов демона и политик (`LOG_*`).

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

**Что обязательно проверить:**

| Переменная | Что должно быть | Если не так |
|---|---|---|
| `WG_IFACE` | имя вашего интерфейса (`wg0` и т.д.) | демон опрашивает не тот интерфейс, пиры не видны |
| `DAEMON_TOKEN` | тот же, что в `wg-watch-web.env` | веб не сможет опрашивать демон: `/api/state` вернёт 401 |
| `MAIL_ENABLED` | `false`, если почта не нужна | при `YES` без `mail` в `PATH` — код 78 |
| `EVENTS_KEEP_LINES` | `>= EVENTS_LIMIT` и `EVENTS_LIMIT_PEER` из `web.env` | лента короче, чем ожидает интерфейс |

**Проверить/подогнать под себя** (дефолты рабочие — трогайте только если понимаете, что делаете):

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

> Если сомневаетесь — оставьте значения как в `*.example`. Ломают чаще всего два места: `TRAFFIC_HISTORY` > 604800 и `EVENTS_KEEP_LINES` >= `EVENTS_MAX_LINES` (или меньше лимитов интерфейса).

**Ротация логов** (`wg-watch-daemon.log` и `policy.log`):

| Переменная | По умолчанию | Что значит |
|---|---|---|
| `LOG_MAX_BYTES` | `5000000` | размер, после которого лог сжимается в `.gz`; `0` выключает, иначе от 1024 |
| `LOG_BACKUP_COUNT` | `5` | сколько архивов хранить, минимум 1 |
| `LOG_MAX_AGE_DAYS` | `30` | через сколько дней удалять архив; `0` не удалять |

## 3. `wg-watch-manager.env`

**Кто читает:** `wg-watch-manager` (работает от `root`; **сам** читает этот файл, путь зашит).

**За что отвечает:**

- локальный HTTP API менеджера (`MANAGER_HOST`, `MANAGER_PORT`);
- ограничения на имя клиента (`CLIENT_NAME_MAX`);
- таймаут запуска скриптов (`CLIENT_SCRIPT_TIMEOUT`);
- общий секрет с веб-частью (`MANAGER_TOKEN`);
- пути (`PID_DIR`, `MANAGER_LOG`, `CLIENT_SCRIPTS_DIR`);
- ротация своего лога (`LOG_MAX_BYTES`, `LOG_BACKUP_COUNT`, `LOG_MAX_AGE_DAYS`; значения те же, что у демона).

**Что обязательно проверить:**

| Переменная | Что должно быть | Если не так |
|---|---|---|
| `MANAGER_TOKEN` | тот же, что в `wg-watch-web.env` | создание/удаление/скачивание конфига вернёт 401 от менеджера |
| `CLIENT_NAME_MAX` | тот же, что в `wg-watch-web.env` и `wg-clients.env` (`64`) | интерфейс может отправить имя длиннее/короче, чем примет менеджер; `invalid_name` на валидном для UI имени |
| `CLIENT_SCRIPT_TIMEOUT` | `< MANAGER_TIMEOUT` из `web.env` | Flask оборвёт запрос раньше, чем скрипт закончит → в UI ошибка, а клиент может остаться наполовину созданным |

> Менеджер читает env сам и **не перезаписывает** уже заданные переменные окружения. Если хотите переопределить что-то через systemd — задайте переменную в юните, она имеет приоритет.

## 4. `wg-watch-web.env`

**Кто читает:** `wg-watch-web` (Flask, работает от пользователя `wg-watch`).

**За что отвечает:**

- вход, сессии, CSRF, rate-limit (`WEB_USER`, `WEB_PASSWORD`, `WEB_SECRET_KEY`, `LOGIN_*`, `ACTION_*`);
- связь с демоном и менеджером (`DAEMON_*`, `MANAGER_*`);
- прокси и заголовки (`ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`, `CSRF_COOKIE_SECURE`, `URL_PREFIX`);
- лимиты интерфейса (`EVENTS_LIMIT`, `EVENTS_LIMIT_PEER`, `EVENTS_LIMIT_MAX`);
- слушающий адрес (`HOST`, `PORT`);
- Redis для rate-limit и SSE-кеша (`REDIS_URL`);
- SSE: фоновый поллер и кеш (`SSE_POLL_INTERVAL`, `SSE_REDIS_*`);
- проверка токенов при старте (`STARTUP_TOKEN_*`);
- прокси-заголовки (`PROXY_FIX_COUNT`).

**Что обязательно проверить:**

| Переменная | Что должно быть | Если не так |
|---|---|---|
| `DAEMON_TOKEN` | из `wg-watch-daemon.env` | веб не сможет опрашивать демон: `/api/state` вернёт 401 |
| `MANAGER_TOKEN` | из `wg-watch-manager.env` | создание/удаление/скачивание конфига вернёт 401 |
| `WEB_SECRET_KEY` | вывод `openssl rand -hex 32` | сессии/CSRF могут работать нестабильно |
| `WEB_PASSWORD` | `>= 10` символов | вход не примет пароль |
| `WG_IFACE` | имя интерфейса (заменить `CHANGE_ME` на `wg0`) | в логе `iface=CHANGE_ME`, демон опрашивает не тот интерфейс |
| `ALLOWED_HOSTS` | `127.0.0.1,localhost,<ваш домен/IP>`; пусто — проверка Host отключена (WARNING) | Host header check отключён |
| `CSRF_TRUSTED_ORIGINS` | `https://<ваш домен>,http://<ваш IP>:6060` (со схемой, через запятую); пусто — проверка Origin/Referer отключена (WARNING) | Origin/Referer check отключён |
| `URL_PREFIX` | `/wg-watch` (совпадает с путём на прокси и `<base href>`) | статика и API грузятся по неверному пути, дашборд «пустой» или 404 |
| `CSRF_COOKIE_SECURE` | `1`, если снаружи HTTPS-прокси, иначе `0` для HTTP | CSRF-cookie не отправляется / отправляется по HTTP |
| `CLIENT_NAME_MAX` | `64` (как в `wg-watch-manager.env` и `wg-clients.env`) | см. раздел 3 |
| `MANAGER_TIMEOUT` | `> CLIENT_SCRIPT_TIMEOUT` | Flask оборвёт запрос раньше, чем скрипт закончит |

**Лимиты интерфейса (связаны с `EVENTS_KEEP_LINES` в `daemon.env`):**

| Переменная | Что значит | Дефолт |
|---|---|---|
| `EVENTS_LIMIT` | сколько событий показывает интерфейс | `300` |
| `EVENTS_LIMIT_PEER` | сколько событий по одному пиру | `300` |
| `EVENTS_LIMIT_MAX` | жёсткий потолок | `300` |

**SSE и фоновый поллер:**

| Переменная | Дефолт | Что значит |
|---|---|---|
| `SSE_POLL_INTERVAL` | `1.0` | как часто фоновый поток опрашивает демон (сек) |
| `SSE_REDIS_STATE_KEY` | `wg-watch:sse:state` | ключ Redis для снимка состояния |
| `SSE_REDIS_EVENTS_KEY` | `wg-watch:sse:events` | ключ Redis для событий |
| `SSE_REDIS_TTL` | `0` | TTL записей в Redis; `0` = автовычисление (`SSE_POLL_INTERVAL * 3 + 5`) |
| `STARTUP_TOKEN_CHECK` | `1` | проверять токены при старте (`1`) или нет (`0`) |
| `STARTUP_TOKEN_TIMEOUT` | `5.0` | таймаут одного запроса при проверке токенов (сек) |
| `STARTUP_TOKEN_RETRIES` | `3` | сколько попыток подключения перед ошибкой |
| `STARTUP_TOKEN_RETRY_DELAY` | `1.0` | пауза между попытками (сек) |
| `PROXY_FIX_COUNT` | `1` | сколько доверенных прокси перед приложением (для `X-Forwarded-*`) |

> **SSE и Redis:** Redis для SSE **не обязателен**. При `workers=1`
> (как в `wg-watch-web.service`) кеш и счётчики rate-limit живут в памяти
> процесса, `REDIS_URL` можно оставить пустым. Redis нужен только если
> вы поднимаете `workers > 1` (gunicorn/uwsgi): тогда без него in-memory
> кеш не разделяется между воркерами, а фоновый поллер стартует в каждом
> воркере (N параллельных опросов демона). Подробнее — в
> [`MANUAL.md`](../MANUAL.md), раздел 15.

> `EVENTS_KEEP_LINES` в `wg-watch-daemon.env` должен быть `>= EVENTS_LIMIT`
> и `>= EVENTS_LIMIT_PEER`, иначе лента будет короче, чем ожидает интерфейс.
> Если в `wg-watch-web.log` видите:
> `ALLOWED_HOSTS is empty: Host header check is disabled` или
> `CSRF_TRUSTED_ORIGINS is empty: ... disabled` — значит, соответствующая
> переменная не заполнена. Заполните её и перезапустите `wg-watch-web`.
>
> **Важно про `CSRF_COOKIE_SECURE`:**
> - Установите значение `1`, если доступ к дашборду осуществляется **только через HTTPS** (reverse proxy с SSL).
> - Установите значение `0`, если вы тестируете установку по **HTTP** (без шифрования) или если reverse proxy пока не настроен на HTTPS.
> - **Симптом ошибки:** Если стоит `1`, а вы заходите по HTTP, браузер не примет cookie безопасности, и вас будет постоянно перекидывать на страницу авторизации даже после правильного ввода логина/пароля.

**Веб-лог:**

| Переменная | По умолчанию | Что значит |
|---|---|---|
| `LOG_FILE` | `/opt/wg-watch/logs/wg-watch-web.log` | куда писать |
| `LOG_MAX_BYTES` | `5000000` | размер для сжатия в `.gz`, минимум 1024 |
| `LOG_BACKUP_COUNT` | `3` | сколько архивов хранить; `0` выключает ротацию |
| `LOG_MAX_AGE_DAYS` | `30` | через сколько дней удалять архив; `0` не удалять |

## 5. `wg-clients.env`

**Кто читает:** bash-скрипты в `/opt/wg-watch/scripts/` (запускаются от `root`).

**За что отвечает:**

- пути к серверному конфигу и клиентским файлам;
- схема подсети клиентов (`CLIENT_SUBNET_PREFIX`, `CLIENT_IP_MIN/MAX`, `SERVER_IP_LAST_OCTET`);
- параметры клиентского VPN (`DNS`, `ALLOWED_IPS`, `SERVER_ENDPOINT`);
- почта при создании клиента (`CLIENT_MAIL_*`);
- файл событий (`EVENTS_FILE`).

**Что обязательно проверить:**

| Переменная | Что должно быть | Если не так |
|---|---|---|
| `SERVER_CONFIG` | путь к вашему серверному конфигу | скрипты не найдут конфиг |
| `SERVER_PUBLIC_KEY_FILE` | файл публичного ключа сервера | клиентский конфиг соберётся с неверным ключом |
| `DNS`, `ALLOWED_IPS`, `SERVER_ENDPOINT` | заменить на свои | клиенты создадутся с чужими DNS/AllowedIPs/endpoint |
| `EVENTS_FILE` | тот же, что в `wg-watch-daemon.env` | события от скриптов пишутся в один файл, демон читает другой → в ленте их не видно |
| `CLIENT_MAIL_ENABLED` | `NO`, если не хотите отправлять `.conf` с приватным ключом по почте (принимает **только** `YES` / `NO`) | письмо с приватным ключом уйдёт по почте |
| `CLIENT_NAME_MAX` | `64` (как в `wg-watch-manager.env` и `wg-watch-web.env`) | см. раздел 3 |

## 6. `policy.conf` и `policy.log`

**Кто читает:** `wg-watch-daemon` (по `POLICY_FILE` из `daemon.env`).

**За что отвечает:** запуск команд при подключении/отключении пиров.

> **⚠️ Важно!!!**
> Команды из `online_to_run_command` / `offline_to_run_command` выполняются от `root` (внутри песочницы systemd-юнита демона). Команда вроде `rm -rf` там действительно опасна. Доверяйте файлу `policy.conf` как root-скрипту: только `root:root`, только `600`, никаких посторонних с правом записи.
> Если политики не нужны — не создавайте файл (или не указывайте `POLICY_FILE` в `wg-watch-daemon.env`).

**Пример:**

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

| Ключ | Что это |
|---|---|
| `peers` | IP, имена или публичные ключи через запятую |
| `online_to_run_command`, `offline_to_run_command` | команды; нужна хотя бы одна |
| `online_skip_if` | если команда вернула 0, запуск пропускается |
| `offline_only_if_online_ran` | выключать только то, что включил демон; по умолчанию `yes` |
| `offline_delay` | пауза перед выключением, секунды |
| `command_timeout` | предел работы команды, по умолчанию 120 секунд |
| `enabled` | `yes` или `no` |

**Требования:**

- файл должен принадлежать `root` и быть недоступен на запись группе и всем (`chown root:root && chmod 600`);
- без `POLICY_FILE` в `daemon.env` функция выключена;
- перечитать без перезапуска:

```bash
kill -HUP $(cat /opt/wg-watch/pids/daemon.pid)
```

> Если в `wg-watch-daemon.log` есть
> `POLICY: WARN: .../policy.conf: file is group/world-writable` —
> права на файл неверные (или владелец не root). Демон такой файл
> **не загрузит**. Исправьте: `chown root:root` и `chmod 600`.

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

## 7. Что должно совпадать

| Что | Где | Если не совпадает |
|---|---|---|
| `DAEMON_TOKEN` | `daemon.env` = `web.env` | `/api/state` вернёт 401, в логе демона `AUTH: rejected ...` |
| `MANAGER_TOKEN` | `manager.env` = `web.env` | создание/удаление/скачивание конфига вернёт 401 от менеджера |
| `CLIENT_NAME_MAX` | `wg-watch-web.env` = `wg-watch-manager.env` = `wg-clients.env` | `invalid_name` на валидном для UI имени |
| `CLIENT_SCRIPT_TIMEOUT` | `< MANAGER_TIMEOUT` (`manager.env` / `web.env`) | Flask оборвёт запрос раньше, чем скрипт закончит |
| `EVENTS_FILE` | `daemon.env` = `wg-clients.env` | события от скриптов не видны в ленте |
| `EVENTS_KEEP_LINES` | `>= EVENTS_LIMIT` и `EVENTS_LIMIT_PEER` (`web.env`) | лента короче, чем ожидает интерфейс |
| `URL_PREFIX` | путь на прокси = `<base href>` в HTML | статика и API грузятся по неверному пути, 404 |
| `WG_IFACE` | `daemon.env`, `wg-clients.env`, `web.env` | демон опрашивает не тот интерфейс, пиры не видны |
| `POLICY_FILE` | `root:root 600` | демон не загрузит политики, `POLICY: WARN: ... file is group/world-writable` |
| `SSE_POLL_INTERVAL` | `web.env` | фоновый поллер опрашивает демон слишком часто/редко |
| `REDIS_URL` | `web.env` (при `workers > 1`) | кеш SSE не консистентен между воркерами; поллер стартует в каждом воркере |
| `PROXY_FIX_COUNT` | `web.env` = числу прокси перед приложением | неверный `X-Forwarded-For`/`Proto`, ломается `CSRF_TRUSTED_ORIGINS` |

При неверной конфигурации сервисы не запускаются и завершаются с кодом `78` (`EX_CONFIG`).

## 8. Проверка по логам после запуска

```bash
# Должно быть пусто (нет WARNING про ALLOWED_HOSTS / CSRF_TRUSTED_ORIGINS):
grep -E 'ALLOWED_HOSTS is empty|CSRF_TRUSTED_ORIGINS is empty' \
  /opt/wg-watch/logs/wg-watch-web.log

# Должно быть пусто (нет WARNING про policy.conf):
grep 'policy.conf: file is group/world-writable' \
  /opt/wg-watch/logs/wg-watch-daemon.log

# В строке "wg-watch web started" не должно быть iface=CHANGE_ME:
grep 'wg-watch web started' /opt/wg-watch/logs/wg-watch-web.log

# SSE: поллер должен стартовать (и остановиться при SIGTERM):
grep -E 'dashboard poller (started|stopped)' \
  /opt/wg-watch/logs/wg-watch-web.log

# SSE: если демон недоступен, в логе будет:
grep 'daemon unreachable during poll' \
  /opt/wg-watch/logs/wg-watch-web.log
```

> Если в логе веба при старте видите
> `dashboard poller started: target=... interval=... ttl=...` —
> фоновый поллер запущен. Если при `SIGTERM` нет
> `dashboard poller stopped (shutdown)` — проверьте, что процесс
> завершается корректно (не `SIGKILL`).
>
> Если в логе nginx видите `upstream timed out` на `/api/stream` —
> увеличьте `proxy_read_timeout` (см. [`MANUAL.md`](../MANUAL.md), раздел 10).
```
> Если в логе nginx видите `upstream timed out` на `/api/stream` —
> увеличьте `proxy_read_timeout` (см. [`MANUAL.md`](../MANUAL.md), раздел 10).
