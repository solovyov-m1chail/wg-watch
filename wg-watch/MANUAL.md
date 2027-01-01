# wg-watch — ручная установка и эксплуатация

Эта инструкция описывает ручную установку `wg-watch` на Linux-сервер с systemd: от подготовки системы до запуска трёх служб и проверки работоспособности.

Ручная установка подходит для серверов с уже настроенным WireGuard, нестандартными параметрами VPN и случаев, когда требуется контролировать каждый этап установки.

Все команды выполняются от `root`, если явно не указано другое.

Репозиторий: https://github.com/solovyov-m1chail/wg-watch

> [!CAUTION]
> Независимый аудит безопасности проекта не проводился. Не публикуйте административную панель непосредственно в открытом интернете. Используйте HTTPS, reverse proxy и ограничение доступа по IP.
>
> Программа предоставляется «как есть», без гарантий.

---

## Содержание

- [0. Требования](#0-требования)
- [1. Скачать проект](#1-скачать-проект)
- [2. Подготовить WireGuard](#2-подготовить-wireguard)
- [3. Создать пользователя и каталоги](#3-создать-пользователя-и-каталоги)
- [4. Собрать Go-службы и подготовить Python](#4-собрать-go-службы-и-подготовить-python)
- [5. Настроить конфигурационные файлы](#5-настроить-конфигурационные-файлы)
- [6. Настроить политики](#6-настроить-политики)
- [7. Настроить права доступа](#7-настроить-права-доступа)
- [8. Создать резервную копию WireGuard](#8-создать-резервную-копию-wireguard)
- [9. Настроить systemd](#9-настроить-systemd)
- [10. Настроить nginx](#10-настроить-nginx)
- [11. Запустить и проверить службы](#11-запустить-и-проверить-службы)
- [12. Диагностика неисправностей](#12-диагностика-неисправностей)
- [13. Эксплуатация и обслуживание](#13-эксплуатация-и-обслуживание)
- [14. Работа с SSE, Gunicorn и Redis](#14-работа-с-sse-gunicorn-и-redis)
- [15. Ограничения проекта](#15-ограничения-проекта)

---

## 0. Требования

### Системные требования

- Linux с systemd.
- WireGuard и `wg-quick`.
- Работающий WireGuard-интерфейс либо возможность создать новый.
- Go версии **1.26.0 или новее**.
- Python 3 с поддержкой `venv` (проект проверялся с Python 3.13).
- Bash.
- nginx или другой reverse proxy для внешнего доступа.
- Доступ к интернету для загрузки зависимостей.

Примеры команд установки ниже рассчитаны на Debian и Ubuntu.

### Необходимые пакеты

```bash
apt update

apt install -y \
    git \
    curl \
    ca-certificates \
    openssl \
    python3 \
    python3-venv \
    wireguard-tools \
    iptables \
    iproute2 \
    procps \
    util-linux \
    gawk
```

Для nginx, если он ещё не установлен:

```bash
apt install -y nginx
```

Для отправки электронной почты:

```bash
apt install -y mailutils
```

Также понадобится работающий MTA или доступный SMTP-сервер.

### Проверка необходимых утилит

```bash
command -v go
command -v python3
command -v systemctl
command -v wg
command -v wg-quick
command -v iptables
command -v awk
command -v flock
command -v timeout
command -v logger
command -v openssl
command -v git
command -v curl
```

Если какой-либо команды нет, установите соответствующий пакет.

### Установка Go

Для сборки демона требуется Go не ниже 1.26.0. В текущем установщике проекта используется Go 1.27.5.

Рекомендуется использовать ту же версию.

Проверить установленную версию:

```bash
go version
```

Если Go отсутствует или его версия ниже необходимой, установите его с официального сайта.

Для Debian/Ubuntu на архитектуре amd64 или arm64:

```bash
GO_VERSION=1.27.5
GO_ARCH=$(dpkg --print-architecture)

case "$GO_ARCH" in
    amd64|arm64) ;;
    *) echo "Установите Go вручную для архитектуры $GO_ARCH"; exit 1 ;;
esac

GO_TGZ="go${GO_VERSION}.linux-${GO_ARCH}.tar.gz"

curl -fL "https://go.dev/dl/${GO_TGZ}" -o "/tmp/${GO_TGZ}"

CHECKSUM=$(curl -fsSL "https://dl.google.com/go/${GO_TGZ}.sha256")

echo "${CHECKSUM}  /tmp/${GO_TGZ}" | sha256sum -c -

rm -rf /usr/local/go

tar -C /usr/local -xzf "/tmp/${GO_TGZ}"

rm -f "/tmp/${GO_TGZ}"

echo 'export PATH=$PATH:/usr/local/go/bin' > /etc/profile.d/go.sh

export PATH=$PATH:/usr/local/go/bin
```

Проверить:

```bash
go version
```

Ожидается версия Go 1.26.0 или новее.

---

## 1. Скачать проект

Пути проекта рассчитаны на размещение в:

```text
/opt/wg-watch/
```

Клонируем репозиторий во временный каталог:

```bash
git clone https://github.com/solovyov-m1chail/wg-watch.git /tmp/wg-watch-src
```

Создаём каталог приложения и копируем содержимое `wg-watch/`:

```bash
mkdir -p /opt/wg-watch

cp -a /tmp/wg-watch-src/wg-watch/. /opt/wg-watch/

rm -rf /tmp/wg-watch-src
```

Устанавливаем права выполнения для shell-скриптов:

```bash
chmod +x /opt/wg-watch/scripts/*.sh
chmod +x /opt/wg-watch/src/daemon/build.sh
chmod +x /opt/wg-watch/src/manager/build.sh
```

Проверяем структуру:

```text
/opt/wg-watch/
├── src/
│   ├── daemon/
│   └── manager/
├── bin/
├── web/
│   ├── app.py
│   ├── gunicorn.conf.py
│   ├── static/
│   └── templates/
├── conf/
│   ├── wg-watch-daemon.env.example
│   ├── wg-watch-manager.env.example
│   ├── wg-watch-web.env.example
│   ├── wg-clients.env.example
│   └── policy.conf.example
├── systemd/
│   ├── wg-watch-daemon.service
│   ├── wg-watch-manager.service
│   └── wg-watch-web.service
├── scripts/
│   ├── create-client.sh
│   ├── delete-client.sh
│   └── download-client-config.sh
├── lib/
│   └── wg-clients.sh
├── requirements.txt
└── MANUAL.md
```

В дальнейшем все пути в инструкции предполагают, что проект расположен именно в `/opt/wg-watch`.

---

## 2. Подготовить WireGuard

Если WireGuard уже установлен и настроен, не создавайте новый интерфейс и не перезаписывайте существующую конфигурацию.

Убедитесь, что интерфейс работает:

```bash
wg show
```

Проверьте конфигурацию:

```bash
ls -l /etc/wireguard/
```

Например:

```text
/etc/wireguard/wg0.conf
```

Имя интерфейса в дальнейшем используется во всех конфигурационных файлах `wg-watch`.

### Если WireGuard ещё не установлен

Установите необходимые пакеты:

```bash
apt update
apt install -y wireguard-tools iptables
```

Создайте каталог:

```bash
mkdir -p /etc/wireguard
chmod 700 /etc/wireguard
```

Для примера будем использовать:

| Параметр | Значение |
|---|---|
| Интерфейс | `wg0` |
| IP сервера внутри VPN | `10.10.10.1` |
| Подсеть VPN | `10.10.10.0/24` |
| Порт WireGuard | `51820/UDP` |
| IP первого клиента | `10.10.10.2` |

Это пример. Используйте собственную подсеть и порт, если они уже заняты или не подходят для вашей сети.

### Генерация ключей сервера

```bash
cd /etc/wireguard

umask 077

wg genkey | tee server-private.key | wg pubkey > server-public.key
```

Получены:

- `server-private.key` — приватный ключ сервера.
- `server-public.key` — публичный ключ сервера.

Приватный ключ никому не передавайте.

### Создание конфигурации сервера

Создайте:

```bash
nano /etc/wireguard/wg0.conf
```

Пример:

```ini
[Interface]
PrivateKey = ВСТАВИТЬ_ПРИВАТНЫЙ_КЛЮЧ_СЕРВЕРА
Address = 10.10.10.1/24
ListenPort = 51820

PostUp = iptables -A FORWARD -i %i -j ACCEPT; iptables -t nat -A POSTROUTING -o ens18 -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -t nat -D POSTROUTING -o ens18 -j MASQUERADE
```

Замените:

- Приватный ключ на содержимое `server-private.key`.
- `ens18` на имя своего внешнего сетевого интерфейса.

Узнать внешний интерфейс:

```bash
ip route ls default
```

Если VPN-клиенты должны выходить в интернет через сервер, необходимо включить IP forwarding:

```bash
echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/99-wg-watch-manual.conf

sysctl -p /etc/sysctl.d/99-wg-watch-manual.conf
```

Проверка:

```bash
sysctl net.ipv4.ip_forward
```

Ожидается:

```text
net.ipv4.ip_forward = 1
```

Правила NAT в `PostUp` и `PostDown` нужны для соответствующего сценария маршрутизации. При использовании существующего firewall адаптируйте их к своим правилам, не копируйте вслепую.

### Запуск WireGuard

```bash
systemctl enable --now wg-quick@wg0
```

Проверка:

```bash
wg show wg0
```

Убедитесь, что интерфейс поднялся и прослушивает указанный порт.

### Подготовка публичного ключа для wg-watch

Скриптам управления клиентами необходим файл с публичным ключом сервера.

Создайте его:

```bash
wg show wg0 public-key > /etc/wireguard/wg-watch-server.pub

chmod 644 /etc/wireguard/wg-watch-server.pub
```

Проверка:

```bash
cat /etc/wireguard/wg-watch-server.pub
```

Этот путь далее будет указан в `wg-clients.env`.

> Если используете уже настроенный WireGuard, выполните только получение публичного ключа и сохраните его в отдельный файл. Существующую конфигурацию сервера не изменяйте на этапе установки wg-watch.

---

## 3. Создать пользователя и каталоги

Веб-сервис работает от непривилегированного пользователя `wg-watch`.

Демон мониторинга и менеджер клиентов работают от `root`.

### Создание пользователя

```bash
useradd --system --no-create-home --shell "$(command -v nologin)" wg-watch
```

Если пользователь уже существует, повторно создавать его не нужно.

Проверка:

```bash
id wg-watch
```

### Создание каталогов

```bash
mkdir -p /opt/wg-watch/logs
mkdir -p /opt/wg-watch/pids
mkdir -p /opt/wg-watch/data
mkdir -p /opt/wg-watch/bin

mkdir -p /etc/wireguard/clients
```

### Права на каталоги

```bash
chown wg-watch:wg-watch /opt/wg-watch/logs
chown wg-watch:wg-watch /opt/wg-watch/pids

chmod 750 /opt/wg-watch/logs
chmod 750 /opt/wg-watch/pids

chown root:root /opt/wg-watch/data
chmod 700 /opt/wg-watch/data

chown root:root /etc/wireguard/clients
chmod 700 /etc/wireguard/clients
```

Назначение каталогов:

| Каталог | Назначение |
|---|---|
| `/opt/wg-watch/logs` | Логи приложения и журнал событий. |
| `/opt/wg-watch/pids` | PID-файлы и блокировки. |
| `/opt/wg-watch/data` | История трафика. |
| `/opt/wg-watch/bin` | Скомпилированные Go-бинарники. |
| `/etc/wireguard/clients` | Ключи и конфигурации клиентов. |

---

## 4. Собрать Go-службы и подготовить Python

### Сборка демона мониторинга

```bash
cd /opt/wg-watch/src/daemon

./build.sh
```

Скрипт предложит подтвердить сборку:

```text
You want to build and install wg-watch-daemon? (Y/n)
```

Введите `Y` или нажмите Enter.

Во время сборки выполняются:

1. Проверка форматирования Go через `gofmt`.
2. Статический анализ `go vet`.
3. Компиляция бинарника.
4. Установка владельца и прав доступа.

### Сборка менеджера клиентов

```bash
cd /opt/wg-watch/src/manager

./build.sh
```

Также подтвердите сборку.

### Результат

В каталоге должны появиться два бинарника:

```text
/opt/wg-watch/bin/wg-watch-daemon
/opt/wg-watch/bin/wg-watch-manager
```

Проверка:

```bash
ls -lh /opt/wg-watch/bin/
```

Установка прав:

```bash
chown root:root /opt/wg-watch/bin/*
chmod 750 /opt/wg-watch/bin/*
```

### Подготовка Python-окружения

Перейдите в каталог приложения:

```bash
cd /opt/wg-watch
```

Создайте виртуальное окружение:

```bash
python3 -m venv venv
```

Установите зависимости:

```bash
./venv/bin/pip install -r requirements.txt
```

Если при создании окружения возникает ошибка `ensurepip is not available`, установите:

```bash
apt install -y python3-venv
```

На некоторых системах может понадобиться пакет версии Python, например `python3.11-venv`.

После установки пакета повторите создание окружения.

Проверка:

```bash
./venv/bin/python --version

./venv/bin/pip list
```

Пользователь веб-службы должен иметь возможность читать Python-окружение:

```bash
runuser -u wg-watch -- test -r /opt/wg-watch/venv/bin/python && echo OK
```

Ожидается:

```text
OK
```

> Виртуальное окружение создавайте непосредственно на целевом сервере. Не переносите готовый `venv` с другой машины.

---

## 5. Настроить конфигурационные файлы

Основные конфигурационные файлы находятся в:

```text
/opt/wg-watch/conf/
```

В репозитории поставляются шаблоны с суффиксом `.env.example`.

### Создание рабочих конфигураций

```bash
cd /opt/wg-watch/conf

for f in *.env.example; do
    cp "$f" "${f%.example}"
done
```

После выполнения появятся:

```text
wg-watch-daemon.env
wg-watch-manager.env
wg-watch-web.env
wg-clients.env
```

Файл `policy.conf` создаётся отдельно, если необходимо использовать политики.

### Генерация секретов

Для демона:

```bash
openssl rand -base64 32
```

Для менеджера:

```bash
openssl rand -base64 32
```

Для веб-сервиса:

```bash
openssl rand -hex 32
```

Сгенерированные значения необходимо сохранить и внести в соответствующие конфигурационные файлы.

Не используйте один секрет для всех служб.

### 5.1. wg-watch-daemon.env

Файл:

```text
/opt/wg-watch/conf/wg-watch-daemon.env
```

Отвечает за мониторинг WireGuard, журнал событий, историю трафика, почтовые уведомления, политики и HTTP API демона.

Откройте:

```bash
nano /opt/wg-watch/conf/wg-watch-daemon.env
```

Обязательно проверьте:

```ini
# WireGuard
WG_IFACE=wg0

# Почта
MAIL_ENABLED=false
MAIL_TO="admin@example.org"
MAIL_FROM="wg-watch@example.org"

# HTTP API
DAEMON_HOST=127.0.0.1
DAEMON_PORT=18082

# Авторизация
DAEMON_TOKEN=ВСТАВИТЬ_СГЕНЕРИРОВАННЫЙ_ТОКЕН

# Каталоги и файлы
PID_DIR=/opt/wg-watch/pids
CLIENTS_DIR=/etc/wireguard/clients
LOG_DIR=/opt/wg-watch/logs
LOG_FILE=/opt/wg-watch/logs/wg-watch-daemon.log
EVENTS_FILE=/opt/wg-watch/logs/events.log

# История трафика
TRAFFIC_FILE=/opt/wg-watch/data/traffic-history.json
```

Если почтовые уведомления не нужны, оставьте:

```ini
MAIL_ENABLED=false
```

Если нужны, настройте:

```ini
MAIL_ENABLED=true
MAIL_TO=admin@example.org
MAIL_FROM=wg-watch@example.org
MAIL_SMTP_HOST=127.0.0.1
MAIL_SMTP_PORT=25
```

Дополнительные параметры мониторинга:

```ini
INTERVAL=2
PEER_TIMEOUT=200
OBSERVE_WINDOW=60
OFFLINE_CONFIRM=60
COOLDOWN=60
SAME_ENDPOINT_COOLDOWN=300
STALE_TIMEOUT=3600
```

Все значения указаны в секундах.

Настройки истории трафика:

```ini
TRAFFIC_WINDOW=300
TRAFFIC_TIMEOUT=60
TRAFFIC_HISTORY=86400
TRAFFIC_SAVE_INTERVAL=900
```

`TRAFFIC_HISTORY` ограничен значением `604800` секунд, то есть 7 сутками.

Настройки журнала событий:

```ini
EVENTS_RETENTION_DAYS=15
EVENTS_TRIM_INTERVAL=3600
EVENTS_MAX_LINES=400
EVENTS_KEEP_LINES=300
```

**Важное замечание:**

`EVENTS_KEEP_LINES` должен быть не меньше `EVENTS_LIMIT` и `EVENTS_LIMIT_PEER` из `wg-watch-web.env`, но одновременно меньше `EVENTS_MAX_LINES`.

Настройки ротации логов из текущего шаблона:

```ini
LOG_MAX_BYTES=5000000
LOG_BACKUP_COUNT=3
LOG_MAX_AGE_DAYS=7
```

Настройки по умолчанию из кода могут отличаться от значений в шаблоне. При установке ориентируйтесь на реальные значения рабочих конфигурационных файлов.

### 5.2. wg-watch-manager.env

Файл:

```text
/opt/wg-watch/conf/wg-watch-manager.env
```

Отвечает за работу менеджера клиентов.

Откройте:

```bash
nano /opt/wg-watch/conf/wg-watch-manager.env
```

Основные параметры:

```ini
MANAGER_HOST=127.0.0.1
MANAGER_PORT=18083

MANAGER_TOKEN=ВСТАВИТЬ_СГЕНЕРИРОВАННЫЙ_ТОКЕН

CLIENT_NAME_MAX=64
CLIENT_SCRIPT_TIMEOUT=30

PID_DIR=/opt/wg-watch/pids
MANAGER_LOG=/opt/wg-watch/logs/wg-watch-manager.log
CLIENT_SCRIPTS_DIR=/opt/wg-watch/scripts
```

`MANAGER_TOKEN` должен совпадать с параметром `MANAGER_TOKEN` в `wg-watch-web.env`.

`CLIENT_NAME_MAX` должен совпадать во всех трёх файлах:

- `wg-watch-manager.env`
- `wg-watch-web.env`
- `wg-clients.env`

`CLIENT_SCRIPT_TIMEOUT` должен быть меньше `MANAGER_TIMEOUT` в веб-конфигурации.

Пример текущих значений:

```ini
CLIENT_SCRIPT_TIMEOUT=30
```

```ini
MANAGER_TIMEOUT=35.0
```

### 5.3. wg-watch-web.env

Файл:

```text
/opt/wg-watch/conf/wg-watch-web.env
```

Отвечает за веб-интерфейс, авторизацию, сессии, CSRF, ограничения запросов, связь с Go-службами и SSE.

Откройте:

```bash
nano /opt/wg-watch/conf/wg-watch-web.env
```

Основные параметры:

```ini
# Авторизация
WEB_USER=admin
WEB_PASSWORD=ВАШ_НАДЕЖНЫЙ_ПАРОЛЬ
WEB_SECRET_KEY=ВСТАВИТЬ_СГЕНЕРИРОВАННЫЙ_СЕКРЕТ

# Связь с Go-демоном
DAEMON_HOST=127.0.0.1
DAEMON_PORT=18082
DAEMON_TIMEOUT=2.0
DAEMON_TOKEN=ТОТ_ЖЕ_ТОКЕН_ЧТО_В_ДЕМОНЕ

# Связь с менеджером
MANAGER_HOST=127.0.0.1
MANAGER_PORT=18083
MANAGER_TIMEOUT=35.0
MANAGER_TOKEN=ТОТ_ЖЕ_ТОКЕН_ЧТО_В_МЕНЕДЖЕРЕ

# WireGuard
WG_IFACE=wg0
CLIENT_NAME_MAX=64
```

Пароль должен содержать не менее 10 символов при стандартном значении `WEB_PASSWORD_MIN_LEN=10`.

### Разрешённые хосты

```ini
ALLOWED_HOSTS=vpn.example.org,localhost,127.0.0.1
```

Укажите реальный домен или IP, через который открывается дашборд.

Здесь не нужно указывать `https://`.

Пустой `ALLOWED_HOSTS` отключает проверку Host, поэтому оставлять его пустым не рекомендуется.

### CSRF и HTTPS

Для HTTPS:

```ini
CSRF_TRUSTED_ORIGINS=https://vpn.example.org
CSRF_COOKIE_SECURE=1
```

Для локального тестирования без HTTPS:

```ini
CSRF_TRUSTED_ORIGINS=http://127.0.0.1:6060
CSRF_COOKIE_SECURE=0
```

`CSRF_TRUSTED_ORIGINS` должен содержать схему `http://` или `https://`.

**Важно:** если `CSRF_COOKIE_SECURE=1`, а вы заходите по обычному HTTP, браузер не примет защищённую cookie. Это может привести к постоянному возврату на страницу авторизации.

В рабочей установке с HTTPS обязательно используйте `CSRF_COOKIE_SECURE=1`.

Другие настройки безопасности:

```ini
CSRF_COOKIE_SAMESITE=Strict
SESSION_COOKIE_HTTPONLY=1
PROXY_FIX_COUNT=1
```

### URL_PREFIX

```ini
URL_PREFIX=/wg-watch
```

Это путь, по которому открывается веб-интерфейс.

Он должен совпадать с путём в nginx и значением `<base href>` в:

```text
/opt/wg-watch/web/static/index.html
/opt/wg-watch/web/templates/login.html
```

Если меняете префикс, проверьте все три места.

### Ограничения запросов

Пример:

```ini
LOGIN_MAX_FAILS=3
LOGIN_FAIL_WINDOW=300
LOGIN_BAN_SECONDS=180

ACTION_MAX_REQUESTS=5
ACTION_WINDOW=60
```

Эти параметры отвечают за ограничение количества попыток авторизации и операций управления клиентами.

### SSE

```ini
SSE_POLL_INTERVAL=1.0

SSE_REDIS_STATE_KEY=wg-watch:sse:state
SSE_REDIS_EVENTS_KEY=wg-watch:sse:events
SSE_REDIS_TTL=0
```

`SSE_POLL_INTERVAL` определяет, как часто фоновый поток получает состояние от демона.

`SSE_REDIS_TTL=0` означает автоматическое вычисление времени жизни кеша.

### Redis

```ini
REDIS_URL=
```

Для штатного запуска с одним worker Redis не обязателен.

В шаблоне `wg-watch-web.env.example` может быть указан адрес Redis. Если Redis не установлен и используется стандартная конфигурация с одним worker, очистите значение `REDIS_URL`, как показано выше.

Если планируете запускать несколько workers, потребуется работающий Redis. Подробнее — раздел 14.

### Параметры запуска веб-сервиса и Gunicorn

Параметры запуска задаются в `wg-watch-web.env` и передаются веб-службе через `EnvironmentFile` в systemd unit.

Рекомендуемые значения для стандартной установки:

```ini
HOST=127.0.0.1
PORT=6060

WEB_WORKERS=1
WEB_THREADS=4

FLASK_DEBUG=0
```

| Переменная | Назначение | Рекомендуемое значение |
|---|---|---:|
| `HOST` | Адрес, на котором Gunicorn принимает соединения. | `127.0.0.1` |
| `PORT` | Порт веб-приложения. | `6060` |
| `WEB_WORKERS` | Количество процессов Gunicorn. | `1` |
| `WEB_THREADS` | Количество потоков на один worker. | `4` |
| `FLASK_DEBUG` | Режим отладки Flask. | `0` |

Текущий `wg-watch-web.service` использует эти значения непосредственно в `ExecStart`:

```ini
EnvironmentFile=/opt/wg-watch/conf/wg-watch-web.env
ExecStart=/opt/wg-watch/venv/bin/gunicorn \
    --config /opt/wg-watch/web/gunicorn.conf.py \
    --bind ${HOST}:${PORT} \
    --workers ${WEB_WORKERS} \
    --threads ${WEB_THREADS} \
    --preload \
    --access-logfile /dev/null \
    --error-logfile - \
    --log-level warning \
    app:app
```

Таким образом, менять `WEB_WORKERS` и `WEB_THREADS` можно в `.env` без редактирования systemd unit. После изменения параметров перезапустите веб-службу:

```bash
systemctl restart wg-watch-web
```

Файл `web/gunicorn.conf.py` содержит обработчики завершения worker. Они устанавливают флаг остановки фонового SSE-поллера при завершении worker, чтобы приложение могло корректно завершить фоновую работу.

**Рекомендация:** для обычной установки используйте один worker и четыре threads. Каждый worker запускает собственный фоновый поток опроса Go-демона. Увеличение числа workers увеличивает количество таких опросчиков и нагрузку на демон.

При использовании нескольких workers дополнительно настройте Redis для общего кеша SSE и общих счётчиков ограничений запросов. Подробнее — раздел 14.

### 5.4. wg-clients.env

Файл:

```text
/opt/wg-watch/conf/wg-clients.env
```

Этот файл используется shell-скриптами управления клиентами.

Откройте:

```bash
nano /opt/wg-watch/conf/wg-clients.env
```

Основные настройки:

```ini
# Пути
SERVER_CONFIG="/etc/wireguard/wg0.conf"
CLIENTS_DIR="/etc/wireguard/clients"
SERVER_PUBLIC_KEY_FILE="/etc/wireguard/wg-watch-server.pub"
WG_IFACE="wg0"

LOCK_FILE="/opt/wg-watch/pids/clients.lock"
EVENTS_FILE="/opt/wg-watch/logs/events.log"

# Клиентская конфигурация
DNS="10.10.10.1"
ALLOWED_IPS="10.10.10.0/24"
SERVER_ENDPOINT="vpn.example.org:51820"

# Подсеть клиентов
CLIENT_SUBNET_PREFIX=10.10.10
CLIENT_IP_MIN=2
CLIENT_IP_MAX=254
SERVER_IP_LAST_OCTET=1

# Ограничение имени клиента
CLIENT_NAME_MAX=64

# Отправка конфигурации клиента по почте
CLIENT_MAIL_ENABLED="NO"
CLIENT_MAIL_TO="admin@example.org"
CLIENT_MAIL_FROM="wg-watch@example.org"
CLIENT_MAIL_SMTP_HOST="127.0.0.1"
CLIENT_MAIL_SMTP_PORT="25"
```

Все значения необходимо адаптировать под собственную конфигурацию WireGuard.

**Важно:** в шаблоне `wg-clients.env.example` может быть указан другой пример пути к публичному ключу сервера. Для этой инструкции используйте путь, созданный в разделе 2:

```ini
SERVER_PUBLIC_KEY_FILE="/etc/wireguard/wg-watch-server.pub"
```

Значение должно указывать на существующий файл с публичным ключом именно этого WireGuard-интерфейса.

**Пояснения:**

| Переменная | Назначение |
|---|---|
| `SERVER_CONFIG` | Серверный файл конфигурации WireGuard. |
| `CLIENTS_DIR` | Каталог клиентских ключей и конфигураций. |
| `SERVER_PUBLIC_KEY_FILE` | Файл публичного ключа сервера. |
| `WG_IFACE` | Имя WireGuard-интерфейса. |
| `EVENTS_FILE` | Файл регистрации событий. |
| `DNS` | DNS-сервер клиента. |
| `ALLOWED_IPS` | Сети, маршрутизируемые через VPN-клиент. |
| `SERVER_ENDPOINT` | Внешний адрес сервера и UDP-порт WireGuard. |
| `CLIENT_SUBNET_PREFIX` | Первые три октета IPv4-подсети клиентов. |
| `CLIENT_IP_MIN` | Минимальный номер IP клиента. |
| `CLIENT_IP_MAX` | Максимальный номер IP клиента. |
| `SERVER_IP_LAST_OCTET` | Последний октет IP-адреса сервера. |

Пример:

```ini
CLIENT_SUBNET_PREFIX=10.10.10
CLIENT_IP_MIN=2
CLIENT_IP_MAX=254
SERVER_IP_LAST_OCTET=1
```

В этом случае сервер имеет адрес `10.10.10.1`, а клиентам назначаются свободные адреса начиная с `10.10.10.2`.

### Отправка конфигурации клиента по почте

```ini
CLIENT_MAIL_ENABLED="NO"
```

Возможные значения:

- `YES`
- `NO`

При включении функции письмо будет содержать готовую конфигурацию `.conf`.

**Внимание:** в конфигурации находится приватный ключ клиента и preshared key. Не включайте отправку через незащищённую почтовую инфраструктуру.

---

## 6. Настроить политики

Функция политик необязательная.

Файл:

```text
/opt/wg-watch/conf/policy.conf
```

Если политики нужны, скопируйте образец:

```bash
cd /opt/wg-watch/conf

cp policy.conf.example policy.conf
```

Пример:

```ini
[minecraft]
peers = 10.10.10.5
online_to_run_command = systemctl start minecraft
offline_to_run_command = systemctl stop minecraft
online_skip_if = systemctl is-active --quiet minecraft
offline_only_if_online_ran = yes
offline_delay = 120
command_timeout = 30
enabled = yes
```

### Назначение параметров

| Параметр | Назначение |
|---|---|
| `peers` | IP-адреса, имена или публичные ключи клиентов, разделённые запятыми. |
| `online_to_run_command` | Команда при подключении клиента. |
| `offline_to_run_command` | Команда при отключении клиента. |
| `online_skip_if` | Условие, при котором запуск команды пропускается. |
| `offline_only_if_online_ran` | Выполнять выключение только если демон ранее запустил сервис. |
| `offline_delay` | Задержка перед выключением. |
| `command_timeout` | Максимальное время выполнения команды. |
| `enabled` | Включение или отключение политики. |

Команды выполняются от `root` внутри ограниченного systemd-окружения демона.

> [!CAUTION]
>**Важное предупреждение о безопасности!**
>Все команды, указанные в `policy.conf`, запускаются от имени пользователя `root` с привилегиями суперпользователя.
>Это означает, что пользовательская политика может выполнять практически любые системные команды, в том числе:
>```bash
>rm -rf /some/path
>```

Если политики не нужны:

- Не создавайте `policy.conf`.
- Укажите `POLICY_FILE=` в `wg-watch-daemon.env`.
- Сделайте путь к этому необязательному файлу необязательным и в systemd, как описано в разделе 9.

### Журнал политик

Настраивается в `wg-watch-daemon.env`:

```ini
POLICY_FILE=/opt/wg-watch/conf/policy.conf
POLICY_LOG_FILE=/opt/wg-watch/logs/policy.log
```

Если `POLICY_LOG_FILE` не задан, события политик записываются в общий журнал демона с пометкой `POLICY:`.

Просмотр:

```bash
tail -f /opt/wg-watch/logs/policy.log
```

Просмотр предыдущего архива:

```bash
zcat /opt/wg-watch/logs/policy.log.1.gz
```

---

## 7. Настроить права доступа

Все конфигурационные файлы должны принадлежать `root`.

Выполните:

```bash
chown root:root /opt/wg-watch/conf/*.env

chmod 600 /opt/wg-watch/conf/*.env
```

Если используется `policy.conf`:

```bash
chown root:root /opt/wg-watch/conf/policy.conf

chmod 600 /opt/wg-watch/conf/policy.conf
```

Проверка:

```bash
stat -c '%U:%G %a %n' /opt/wg-watch/conf/*.env
```

Ожидаемый результат:

```text
root:root 600
```

Проверить отсутствие незаменённых секретов и заглушек:

```bash
grep -rn 'CHANGE_ME' /opt/wg-watch/conf/
```

Команда не должна находить незаменённые значения.

Проверить токены:

```bash
grep -h -E '^(DAEMON_TOKEN|MANAGER_TOKEN)=' \
    /opt/wg-watch/conf/*.env
```

Каждый токен должен присутствовать в двух файлах и совпадать в них.

---

## 8. Создать резервную копию WireGuard

Перед первым использованием управления клиентами обязательно создайте резервную копию.

```bash
cp -a /etc/wireguard /etc/wireguard.bak.$(date +%F)
```

Проверьте наличие копии:

```bash
ls -ld /etc/wireguard.bak.*
```

**Важно!**

Скрипты создания и удаления клиентов изменяют серверный конфигурационный файл WireGuard.

При ошибке применения изменений полноценный автоматический откат не выполняется.

Скрипты не создают собственную резервную копию конфигурации перед каждой операцией.

Поэтому резервная копия должна существовать до начала работы с клиентами.

---

## 9. Настроить systemd

В репозитории находятся три файла systemd:

```text
/opt/wg-watch/systemd/
├── wg-watch-daemon.service
├── wg-watch-manager.service
└── wg-watch-web.service
```

### Важные требования к каталогам

Systemd-службы используют файловую изоляцию и ограничения доступа.

До запуска должны существовать все каталоги и файлы, указанные в `ReadOnlyPaths` и `ReadWritePaths`.

В частности, необходим:

```bash
mkdir -p /etc/wireguard/clients
chmod 700 /etc/wireguard/clients
```

Должны существовать:

```text
/opt/wg-watch/logs
/opt/wg-watch/pids
/opt/wg-watch/data
/opt/wg-watch/bin
/opt/wg-watch/conf
/opt/wg-watch/scripts
/opt/wg-watch/lib
/opt/wg-watch/web
```

### Особенность wg-watch-daemon.service

В текущем файле проекта строка зависимости содержит интерфейс `wg0`:

```ini
After=network-online.target wg-quick@wg0.service
```

Если ваш WireGuard-интерфейс называется иначе, например `wg1`, обязательно замените `wg0` на `wg1`.

Это касается именно настройки порядка запуска службы.

Интерфейс WireGuard должен быть отдельно включён в автозапуск:

```bash
systemctl enable --now wg-quick@wg1
```

Здесь `wg1` замените на своё имя интерфейса.

**Важно для ручной установки:** изменение `WG_IFACE` в `.env` само по себе не меняет зависимость systemd. Если в вашем `wg-watch-daemon.service` указано:

```ini
After=network-online.target wg-quick@wg0.service
```

а интерфейс называется, например, `wg1`, замените `wg0` на `wg1` непосредственно в unit-файле. После этого выполните `systemctl daemon-reload`. Проверьте содержимое именно той версии unit-файла, которую устанавливаете.

### Особенности wg-watch-web.service

Веб-служба использует файл `/opt/wg-watch/conf/wg-watch-web.env` через `EnvironmentFile`. В актуальном варианте unit параметры Gunicorn читаются из этого файла:

```ini
--config /opt/wg-watch/web/gunicorn.conf.py
--bind ${HOST}:${PORT}
--workers ${WEB_WORKERS}
--threads ${WEB_THREADS}
--preload
```

Поэтому `HOST`, `PORT`, `WEB_WORKERS` и `WEB_THREADS` должны быть заданы в `wg-watch-web.env`. Файл `gunicorn.conf.py` должен присутствовать в `/opt/wg-watch/web/` и быть доступен для чтения пользователю `wg-watch`.

Для стандартной установки рекомендуется `WEB_WORKERS=1` и `WEB_THREADS=4`. Изменение этих параметров не требует редактирования unit-файла: достаточно изменить `.env` и перезапустить `wg-watch-web`.

### Необязательный policy.conf

В `wg-watch-daemon.service` есть путь:

```ini
ReadOnlyPaths=/etc/wireguard/clients /opt/wg-watch/conf/wg-watch-daemon.env /opt/wg-watch/conf/policy.conf
```

Если вы используете политики, создайте `policy.conf` и оставьте путь без изменений.

Если политики не используются и файла нет, добавьте дефис перед путём к нему:

```ini
ReadOnlyPaths=/etc/wireguard/clients /opt/wg-watch/conf/wg-watch-daemon.env -/opt/wg-watch/conf/policy.conf
```

Префикс `-` сообщает systemd, что отсутствие данного пути допустимо.

Без этого служба может завершиться с ошибкой:

```text
status=226/NAMESPACE
```

### Установка systemd-файлов

Скопируйте все три unit-файла:

```bash
install -m 644 /opt/wg-watch/systemd/*.service /etc/systemd/system/
```

Убедитесь, что в `wg-watch-daemon.service` указано правильное имя WireGuard-интерфейса.

При необходимости отредактируйте:

```bash
nano /etc/systemd/system/wg-watch-daemon.service
```

Проверьте также пути в строках `EnvironmentFile`, `ExecStart`, `ReadOnlyPaths` и `ReadWritePaths`. Для актуального `wg-watch-web.service` обязательно должен существовать `/opt/wg-watch/web/gunicorn.conf.py`.

Перечитайте конфигурацию systemd:

```bash
systemctl daemon-reload
```

Имена служб:

```text
wg-watch-daemon.service
wg-watch-manager.service
wg-watch-web.service
```

Пока не запускайте их, сначала закончите настройку nginx и проверьте конфигурационные файлы.

---

## 10. Настроить nginx

Веб-сервис Flask слушает:

```text
127.0.0.1:6060
```

Для внешнего доступа рекомендуется использовать nginx.

Пример ниже — блоки `location`, которые необходимо добавить в существующий HTTPS `server` для вашего домена.

Пример предполагает:

```ini
URL_PREFIX=/wg-watch
```

### Конфигурация nginx

```nginx
# wg-watch без завершающего слеша
location = /wg-watch {
    return 301 /wg-watch/;
}

# Часто используемые API и SSE
location ~ ^/wg-watch/api/(sign|traffic|stream) {
    rewrite ^/wg-watch/(.*)$ /$1 break;

    proxy_pass http://127.0.0.1:6060;

    proxy_http_version 1.1;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /wg-watch;

    proxy_set_header Connection "";

    proxy_connect_timeout 5s;

    proxy_read_timeout 1h;
    proxy_send_timeout 1h;

    proxy_buffering off;

    access_log off;
}

# Основная часть веб-интерфейса
location /wg-watch/ {

    proxy_pass http://127.0.0.1:6060/;

    proxy_http_version 1.1;

    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /wg-watch;

    proxy_connect_timeout 5s;

    proxy_read_timeout 60s;
    proxy_send_timeout 60s;

    proxy_buffering off;
}
```

### Важные пояснения

1. `proxy_pass` с завершающим `/` в основном блоке удаляет префикс `/wg-watch/` перед передачей запроса Flask.
2. `X-Forwarded-Prefix` должен совпадать с `URL_PREFIX`.
3. Для SSE нужен длительный `proxy_read_timeout`.
4. `proxy_buffering off` необходим, чтобы события SSE передавались сразу, а не накапливались в буфере.
5. `Connection ""` используется для длительного SSE-соединения.
6. Для основного блока установлен таймаут 60 секунд, превышающий стандартный `MANAGER_TIMEOUT=35.0`. Это позволяет не обрывать операции управления клиентами раньше времени.
7. Для часто вызываемых API отключён access_log, чтобы не создавать чрезмерную нагрузку на журнал nginx.

### HTTPS и ограничение доступа

Пример не заменяет настройку TLS.

Внешний HTTPS, SSL-сертификаты и ограничения доступа необходимо настроить в существующем серверном блоке nginx.

Настоятельно рекомендуется ограничить доступ к `/wg-watch/` по доверенным IP-адресам либо через VPN.

Не открывайте административную панель всему интернету.

### Проверка nginx

```bash
nginx -t
```

Если проверка прошла успешно:

```bash
systemctl enable --now nginx

systemctl reload nginx
```

---

## 11. Запустить и проверить службы

Перед запуском проверьте, что:

- WireGuard-интерфейс работает.
- Все четыре `.env` созданы и заполнены.
- `DAEMON_TOKEN` совпадает в двух файлах.
- `MANAGER_TOKEN` совпадает в двух файлах.
- `CLIENT_NAME_MAX` совпадает в трёх файлах.
- `WG_IFACE` в конфигурациях указывает на правильный интерфейс.
- Созданы необходимые каталоги.
- Права доступа выставлены корректно.
- Systemd-файлы содержат правильные пути и зависимости.

### Запуск WireGuard

```bash
systemctl enable --now wg-quick@wg0
```

Замените `wg0` на имя своего интерфейса.

### Запуск служб wg-watch

```bash
systemctl enable --now \
    wg-watch-daemon \
    wg-watch-manager \
    wg-watch-web
```

### Проверка статуса

```bash
systemctl status wg-watch-daemon

systemctl status wg-watch-manager

systemctl status wg-watch-web
```

Все три службы должны иметь состояние:

```text
Active: active (running)
```

### Проверка HTTP API

Демон:

```bash
curl -fsS --max-time 3 http://127.0.0.1:18082/healthz
```

Менеджер:

```bash
curl -fsS --max-time 3 http://127.0.0.1:18083/healthz
```

Веб-сервис:

```bash
curl -fsS --max-time 3 http://127.0.0.1:6060/check
```

Ожидаемый ответ:

```json
{"status":"ok"}
```

### Что означают ответы

| Проверка | Успех | Возможная ошибка |
|---|---|---|
| Демон `18082/healthz` | `200`, `status: ok` | `503`, `wg_poll_failed` |
| Менеджер `18083/healthz` | `200`, `status: ok` | Недоступность процесса |
| Веб `6060/check` | `200`, `status: ok` | Ошибка запуска или связи с другими службами |

`wg_poll_failed` означает, что демон работает, но последний опрос WireGuard завершился ошибкой.

В таком случае проверьте:

```bash
wg show
```

И правильность `WG_IFACE` в `wg-watch-daemon.env`.

### Проверка веб-интерфейса

Откройте в браузере:

```text
https://vpn.example.org/wg-watch/
```

Проверьте:

- Страница авторизации открывается.
- Вход по заданному логину и паролю работает.
- Отображаются VPN-клиенты.
- Отображается корректный статус online/offline.
- Обновляется статистика.
- Работает график трафика.
- Работает журнал событий.
- Работает создание и удаление тестового клиента, если управление клиентами используется.
- Нет ошибок в логах.

---

## 12. Диагностика неисправностей

### Сначала проверяем службы

```bash
systemctl status wg-watch-daemon wg-watch-manager wg-watch-web
```

Журнал демона:

```bash
journalctl -u wg-watch-daemon -n 100 --no-pager
```

Журнал менеджера:

```bash
journalctl -u wg-watch-manager -n 100 --no-pager
```

Файловый лог менеджера:

```bash
tail -n 100 /opt/wg-watch/logs/wg-watch-manager.log
```

Журнал веб-сервиса:

```bash
journalctl -u wg-watch-web -n 100 --no-pager
```

Файловый лог веб-сервиса:

```bash
tail -n 100 /opt/wg-watch/logs/wg-watch-web.log
```

### Частые ошибки

| Ошибка | Причина и решение |
|---|---|
| `Connection refused` | Служба не запущена либо указан неправильный адрес или порт. |
| Код выхода `78` | Ошибка конфигурации. Проверьте `.env`, значения переменных и права доступа. |
| `status=226/NAMESPACE` | Не существует файл или каталог, указанный в systemd unit. |
| `Failed to add dependency` | Неправильно указано имя WireGuard-интерфейса в `After=`. |
| `wg_poll_failed` | Демон не может опросить WireGuard. Проверьте `WG_IFACE` и состояние интерфейса. |
| `/check` не отвечает `ok` | Проверьте токены, адреса и порты Go-служб. |
| Клиент отсутствует в дашборде | Проверьте наличие файла `public.key` в каталоге клиента. |
| `ALLOWED_HOSTS is empty` | Не настроены разрешённые Host. |
| `CSRF_TRUSTED_ORIGINS is empty` | Не настроены доверенные Origin. |
| После входа постоянно открывается авторизация | Проверьте `CSRF_COOKIE_SECURE`, HTTPS и настройки cookie. |
| SSE отключается примерно через 30 секунд | Увеличьте `proxy_read_timeout` для соответствующего API-блока nginx. |
| События приходят пачками | Проверьте `proxy_buffering off`. |
| Состояние клиентов мигает при нескольких workers | Проверьте Redis и настройки Gunicorn. |
| Демон получает больше запросов, чем ожидалось | Фоновый SSE-поллер запускается в каждом worker. |

### Веб не видит демон

Проверьте:

```ini
DAEMON_HOST=127.0.0.1
DAEMON_PORT=18082
```

И совпадение `DAEMON_TOKEN`.

### Веб не видит менеджер

Проверьте:

```ini
MANAGER_HOST=127.0.0.1
MANAGER_PORT=18083
```

И совпадение `MANAGER_TOKEN`.

### Не отображается клиент

Проверьте каталог:

```bash
ls -la /etc/wireguard/clients/
```

Для конкретного клиента:

```bash
ls -la /etc/wireguard/clients/ИМЯ_КЛИЕНТА/
```

В каталоге должен существовать файл:

```text
public.key
```

Проверьте, что публичный ключ клиента присутствует в конфигурации WireGuard.

### После изменения конфигурации

Перезапускайте только нужную службу.

Например, после изменения `wg-watch-daemon.env`:

```bash
systemctl restart wg-watch-daemon
```

После изменения `wg-watch-manager.env`:

```bash
systemctl restart wg-watch-manager
```

После изменения `wg-watch-web.env`:

```bash
systemctl restart wg-watch-web
```

После изменения systemd unit:

```bash
systemctl daemon-reload

systemctl restart wg-watch-daemon wg-watch-manager wg-watch-web
```

---

## 13. Эксплуатация и обслуживание

### Каталог логов

```text
/opt/wg-watch/logs/
```

Основные файлы:

| Файл | Назначение |
|---|---|
| `wg-watch-daemon.log` | Лог демона мониторинга. |
| `wg-watch-manager.log` | Лог менеджера клиентов. |
| `wg-watch-web.log` | Лог веб-сервиса. |
| `events.log` | Журнал событий WireGuard и операций с клиентами. |
| `policy.log` | Журнал выполнения политик, если настроен отдельно. |

### Ротация логов

Ротация выполняется непосредственно соответствующими компонентами проекта.

| Файл | Кто выполняет ротацию |
|---|---|
| `wg-watch-daemon.log` | Демон. |
| `policy.log` | Демон. |
| `wg-watch-manager.log` | Менеджер. |
| `wg-watch-web.log` | Веб-сервис. |
| `events.log` | Демон ограничивает количество и возраст записей. |

Архивы логов сжимаются в `.gz`.

Пример:

```text
wg-watch-daemon.log
wg-watch-daemon.log.1.gz
wg-watch-daemon.log.2.gz
```

Просмотр архива:

```bash
zcat /opt/wg-watch/logs/wg-watch-daemon.log.1.gz
```

Для просмотра:

```bash
zless /opt/wg-watch/logs/wg-watch-daemon.log.1.gz
```

Отдельный `logrotate` для перечисленных логов не требуется.

Пути файлов логов должны быть обычными файлами, а не символическими ссылками.

### Контроль состояния служб

```bash
systemctl status wg-watch-daemon
systemctl status wg-watch-manager
systemctl status wg-watch-web
```

Перезапуск всех служб:

```bash
systemctl restart wg-watch-daemon wg-watch-manager wg-watch-web
```

Остановка:

```bash
systemctl stop wg-watch-web
systemctl stop wg-watch-manager
systemctl stop wg-watch-daemon
```

### История трафика

Файл истории:

```text
/opt/wg-watch/data/traffic-history.json
```

Хранение и сохранение истории регулируются параметрами:

```ini
TRAFFIC_HISTORY=86400
TRAFFIC_SAVE_INTERVAL=900
```

Максимальная длительность истории — 7 суток.

Не удаляйте файл истории, если хотите сохранить накопленные данные.

### Работа с клиентами через CLI

Все скрипты расположены в:

```text
/opt/wg-watch/scripts/
```

Выполнять операции следует от `root`.

#### Список клиентов

```bash
cd /opt/wg-watch

scripts/create-client.sh --list
```

Также поддерживаются:

```bash
scripts/delete-client.sh --list

scripts/download-client-config.sh --list
```

#### Создание клиента

```bash
scripts/create-client.sh --name ivanov
```

Создание с указанием IP:

```bash
scripts/create-client.sh --name ivanov --ip 10.10.10.50
```

Формирование JSON:

```bash
scripts/create-client.sh --name ivanov --json
```

#### Удаление клиента

```bash
scripts/delete-client.sh --name ivanov
```

#### Получение конфигурации клиента

```bash
scripts/download-client-config.sh --name ivanov
```

Сохранить конфигурацию в файл:

```bash
umask 077

scripts/download-client-config.sh --name ivanov > /root/ivanov.conf

chmod 600 /root/ivanov.conf
```

**Важно:** файл содержит приватные ключи клиента. Храните его в защищённом месте.

#### Коды возврата скриптов

| Код | Значение |
|---|---|
| `0` | Успешное выполнение. |
| `1` | Прочая внутренняя ошибка. |
| `2` | Недопустимое имя или IP. |
| `3` | Клиент уже существует или не найден — зависит от операции. |
| `4` | Нет свободного IP или IP уже занят — создание клиента. |
| `5` | Ошибка применения изменений WireGuard. |
| `64` | Неверные аргументы командной строки. |

При коде `5` изменения серверного конфигурационного файла уже могут быть записаны, несмотря на то что перезагрузка WireGuard не завершилась успешно.

После такой ошибки проверьте:

```bash
wg show

cat /etc/wireguard/wg0.conf
```

Не повторяйте операцию вслепую.

### Перезагрузка политик без перезапуска демона

После изменения `policy.conf` можно отправить демону сигнал `SIGHUP`:

```bash
kill -HUP "$(cat /opt/wg-watch/pids/daemon.pid)"
```

Перед выполнением убедитесь, что PID-файл существует и содержит PID нужного процесса.

---

## 14. Работа с SSE, Gunicorn и Redis

Веб-интерфейс использует Server-Sent Events (SSE) для передачи актуального состояния клиентов и событий в браузер. Это длительное HTTP-соединение: браузер получает новые сообщения от сервера без постоянного открытия отдельных запросов на обновление дашборда.

Основной маршрут:

```text
/api/stream
```

### Принцип работы

1. Браузер открывает SSE-соединение с веб-сервисом.
2. Веб-приложение проверяет пользовательскую сессию.
3. Фоновый поток Flask периодически опрашивает API Go-демона.
4. Полученное состояние клиентов и события сохраняются в кеше.
5. Веб-сервис передаёт обновления подключённым браузерам через SSE.
6. JavaScript обновляет карточки клиентов, мини-графики и ленту событий.

Интервал фонового опроса задаётся в `wg-watch-web.env`:

```ini
SSE_POLL_INTERVAL=1.0
```

Чем меньше значение, тем быстрее обновляется интерфейс, но тем выше частота запросов к Go-демону.

### Настройки Gunicorn

Текущий `wg-watch-web.service` получает параметры запуска из `wg-watch-web.env`:

```ini
WEB_WORKERS=1
WEB_THREADS=4
```

В `ExecStart` используются:

```text
--config /opt/wg-watch/web/gunicorn.conf.py
--workers ${WEB_WORKERS}
--threads ${WEB_THREADS}
--preload
```

`WEB_WORKERS` — количество отдельных процессов Gunicorn.

`WEB_THREADS` — количество потоков внутри каждого процесса.

Для стандартной установки рекомендуется один worker и четыре threads. Этого достаточно для обычной административной панели и позволяет не создавать несколько одинаковых фоновых опросчиков.

После изменения значений в `.env` перезапустите службу:

```bash
systemctl restart wg-watch-web
```

### Почему рекомендуется один worker

Фоновый SSE-поллер запускается отдельно в каждом worker. Поэтому при нескольких workers каждый процесс выполняет собственный опрос Go-демона.

Например, при четырёх workers будут работать четыре фоновых опросчика. Это увеличивает количество запросов к демону и не обязательно ускоряет обновление дашборда.

Количество threads само по себе не создаёт дополнительные SSE-поллеры: поллер запускается на уровне worker-процесса.

### Назначение gunicorn.conf.py

Файл:

```text
/opt/wg-watch/web/gunicorn.conf.py
```

Подключается через параметр `--config` в systemd unit. В нём определены обработчики завершения worker, которые устанавливают флаг остановки фонового SSE-поллера. Это позволяет приложению корректно реагировать на завершение worker и не оставлять его фоновую работу активной во время остановки.

Не удаляйте этот файл и не исключайте его из установки: актуальный `wg-watch-web.service` использует его при запуске.

### Redis

Redis нужен, когда Flask работает в нескольких workers и необходимо использовать общий кеш SSE и общие счётчики ограничений запросов между процессами.

Для стандартной конфигурации с одним worker Redis не обязателен. В этом случае можно оставить:

```ini
REDIS_URL=
```

Если вы сознательно увеличиваете число workers, настройте Redis и укажите адрес:

```ini
REDIS_URL=redis://127.0.0.1:6379/0
```

Установка Redis на Debian/Ubuntu:

```bash
apt install -y redis-server

systemctl enable --now redis-server
```

Проверка:

```bash
redis-cli ping
```

Ожидаемый ответ:

```text
PONG
```

После изменения `REDIS_URL` перезапустите веб-службу:

```bash
systemctl restart wg-watch-web
```

**Важное ограничение:** Redis обеспечивает общий кеш и общие счётчики между workers, но не объединяет фоновые опросчики в один. При увеличении `WEB_WORKERS` число фоновых обращений к Go-демону также увеличивается. Поэтому не повышайте количество workers без реальной необходимости.

### Проверка SSE

Проверить журнал веб-сервиса:

```bash
tail -f /opt/wg-watch/logs/wg-watch-web.log
```

Если обновления не поступают или соединение прерывается:

1. Проверьте доступность Go-демона.
2. Проверьте запуск фонового поллера в логе веб-сервиса.
3. Проверьте `SSE_POLL_INTERVAL`.
4. Проверьте `proxy_read_timeout` в nginx.
5. Убедитесь, что для SSE отключена буферизация nginx.
6. Проверьте, что `gunicorn.conf.py` присутствует и подключён в systemd unit.

Для SSE в nginx особенно важны:

```nginx
proxy_read_timeout 1h;
proxy_send_timeout 1h;
proxy_buffering off;
proxy_set_header Connection "";
```

---

## 15. Ограничения проекта

Перед использованием необходимо учитывать следующие ограничения:

1. Проект рассчитан на Linux с systemd и WireGuard, управляемым через `wg-quick`.
2. Автоматический установщик рассчитан на Debian и указанные в нём версии Ubuntu. Эта инструкция описывает ручную установку с учётом доступности необходимых пакетов.
3. Управление клиентами рассчитано на IPv4-подсеть `/24`.
4. IPv6 для автоматического распределения клиентских адресов не поддерживается.
5. Веб-интерфейс позволяет создавать и удалять клиентов, но не предоставляет полноценного редактора существующих конфигураций.
6. При ошибке применения новой конфигурации WireGuard автоматический откат не гарантируется.
7. Скрипты управления не создают резервную копию серверной конфигурации перед каждой операцией.
8. Для авторизации используется одна общая учётная запись.
9. Отдельных пользовательских ролей и встроенной двухфакторной аутентификации нет.
10. Почтовые уведомления требуют настроенной почтовой инфраструктуры.
11. При запуске Gunicorn с несколькими workers каждый процесс запускает собственный фоновый SSE-поллер. Redis обеспечивает общий кеш и общие счётчики ограничений, но не объединяет эти поллеры.
12. Независимый аудит безопасности проекта не проводился.

**Рекомендация:** перед использованием на сервере с действующим VPN сохраните резервную копию `/etc/wireguard`, проверьте настройки доступа и убедитесь, что все три службы работают корректно.
