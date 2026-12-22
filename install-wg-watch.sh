#!/usr/bin/env bash
# Файл: install.sh
# Установка, удаление, восстановление и проверка wg-watch (Debian 12/13, Ubuntu 22.04+).
# Запуск от root: bash install-wg-watch.sh [install|remove|restore|status] или ./install-wg-watch.sh
set -Eeuo pipefail
umask 022
trap 'echo "" >&2; echo "ОШИБКА: не удалось выполнить шаг на строке ${LINENO}: ${BASH_COMMAND}" >&2; exit 1' ERR

REPO=https://github.com/solovyov-m1chail/wg-watch.git
APP=/opt/wg-watch
GO_VER=1.27.5
GO_MIN=1.26.0
STATE=/var/lib/wg-watch-installer   # что именно поставил этот скрипт
UNITS="wg-watch-daemon wg-watch-manager wg-watch-web"
SITE=/etc/nginx/sites-available/wg-watch
# заняты самим wg-watch: веб (6060), демон (18082), менеджер (18083)
RESERVED_PORTS="6060 18082 18083"

die() { echo "ОШИБКА: $*" >&2; exit 1; }
ask() { # ask ПЕРЕМЕННАЯ "вопрос" "по умолчанию" 'regex'
  local v
  while true; do
    read -r -p "$2 [$3]: " v
    v=${v:-$3}
    [[ $v =~ $4 ]] && break
    echo "Неверный формат, попробуйте ещё раз."
  done
  printf -v "$1" '%s' "$v"
}
set_kv() { # set_kv файл КЛЮЧ значение
  local val
  val=$(printf '%s' "$3" | sed 's/[&|\\]/\\&/g')
  grep -q "^$2=" "$1" || die "в $1 нет ключа $2"
  sed -i "s|^$2=.*|$2=$val|" "$1"
}

yesno() { local a; ask a "$1 (y/n)" "$2" '^[YyNn]$'; [[ $a == [Yy] ]]; }
port_busy() { local o; o=$(ss -H -ltnp "sport = :$1" 2>/dev/null); [[ -n $o && $o != *nginx* ]]; }
reserved() { [[ " $RESERVED_PORTS " == *" $1 "* ]]; }
valid_port() {
  if (( 10#$1 < 1 || 10#$1 > 65535 )); then echo "Порт должен быть от 1 до 65535."; return 1; fi
  if reserved "$1"; then echo "Порт $1 занят самим wg-watch (запрещены: $RESERVED_PORTS)."; return 1; fi
}
check_os() {
  local id ver
  id=$(. /etc/os-release; echo "${ID:-}")
  ver=$(. /etc/os-release; echo "${VERSION_ID:-}")
  case "$id:$ver" in
    debian:12|debian:13|ubuntu:22.04|ubuntu:24.04|ubuntu:26.04) ;;
    *) echo "Система $id $ver не входит в список поддерживаемых."
       yesno "Продолжить на свой риск" n || exit 0 ;;
  esac
}
remember() { echo "$1=$2" >> "$STATE/state"; }
recall() { [[ -f $STATE/state ]] && sed -n "s/^$1=//p" "$STATE/state" | tail -n1; return 0; }
pkg_list() { dpkg-query -W -f='${db:Status-Abbrev} ${binary:Package}\n' 2>/dev/null | awk '$1=="ii"{print $2}' | sort; }

# none | partial | installed
detect() {
  local u
  if [[ ! -e $STATE/state && ! -e $APP/conf/wg-watch-daemon.env && ! -e /etc/systemd/system/wg-watch-daemon.service ]]; then
    echo none; return
  fi
  [[ -x $APP/bin/wg-watch-daemon && -x $APP/bin/wg-watch-manager && -x $APP/venv/bin/gunicorn ]] || { echo partial; return; }
  for u in $UNITS; do [[ -f /etc/systemd/system/$u.service ]] || { echo partial; return; }; done
  echo installed
}

show_status() {
  local st u
  st=$(detect)
  case $st in
    none) echo "wg-watch не установлен." ;;
    partial) echo "wg-watch установлен не полностью. Выберите «Восстановить» или удалите и установите заново." ;;
    installed)
      echo "wg-watch установлен."
      for u in $UNITS; do
        printf '  %-18s %s\n' "$u" "$(systemctl is-active "$u" 2>/dev/null || true)"
      done ;;
  esac
}

do_remove() {
  [[ $(detect) != none ]] || { echo "Удалять нечего: wg-watch не установлен."; return 0; }
  local iface new_wg drop_wg=0 u p others keep
  local -a pkgs=()
  iface=$(recall IFACE); new_wg=$(recall NEW_WG)

  echo "Будут удалены сервисы, $APP (с настройками и логами) и сайт nginx для wg-watch."
  [[ -f $STATE/state ]] || echo "Записи об установке нет: пакеты, WireGuard и Go не трогаю."
  yesno "Вы хотите удалить wg-watch?" n || return 0

  if [[ $new_wg == 1 && -n $iface ]]; then
    echo "Интерфейс $iface создан этим скриптом. Если удалить его, все VPN-клиенты отключатся."
    yesno "Удалить интерфейс $iface и его клиентов" n && drop_wg=1
  fi

  for u in $UNITS; do
    systemctl disable --now "$u" 2>/dev/null || true
    rm -f "/etc/systemd/system/$u.service"
  done
  systemctl daemon-reload

  rm -f "$SITE" /etc/nginx/sites-enabled/wg-watch
  if command -v nginx >/dev/null; then systemctl reload nginx 2>/dev/null || true; fi

  if [[ -d /etc/wireguard ]]; then
    local bak; bak=/etc/wireguard.bak.$(date +%F-%H%M%S)
    cp -a /etc/wireguard "$bak"
    echo "Копия WireGuard: $bak (в ней приватные ключи)"
  fi
  if [[ $drop_wg -eq 1 ]]; then
    systemctl disable --now "wg-quick@$iface" 2>/dev/null || true
    rm -rf "/etc/wireguard/$iface.conf" /etc/wireguard/clients /etc/wireguard/wg-watch-server.pub
    rm -f /etc/sysctl.d/99-wg-watch.conf /etc/sysctl.d/99-wireguard.conf   # ip_forward вернётся после перезагрузки
  fi

  rm -rf "$APP"
  if [[ $(recall USER_CREATED) == 1 ]]; then userdel wg-watch 2>/dev/null || true; fi
  if [[ $(recall GO_INSTALLED) == 1 ]] && yesno "Удалить Go, поставленный скриптом" y; then
    rm -rf /usr/local/go /etc/profile.d/go.sh
  fi

  # Пакеты: только те, которых не было до установки
  if [[ -s $STATE/packages ]]; then
    others=$(find /etc/nginx/sites-enabled -mindepth 1 ! -name default 2>/dev/null || true)
    while read -r p; do
      keep=0
      case $p in
        sudo|iproute2|procps|python3|python3-minimal) keep=1 ;;
        wireguard*|iptables|libip*|libxtables*|nftables|libnftnl*) [[ $drop_wg -eq 1 ]] || keep=1 ;;
        nginx*|libnginx*) [[ -z $others ]] || keep=1 ;;
      esac
      [[ $keep -eq 1 ]] || pkgs+=("$p")
    done < "$STATE/packages"
    if [[ ${#pkgs[@]} -gt 0 ]]; then
      echo "Пробный прогон удаления пакетов (строки Purg и Remv будут удалены):"
      apt-get -s purge "${pkgs[@]}" | grep -E '^(Purg|Remv)' || true
      echo "Если там есть что-то нужное вам, отвечайте n."
      if yesno "Удалить эти пакеты" n; then apt-get purge -y "${pkgs[@]}"; fi
    fi
  fi

  rm -rf "$STATE"
  echo "wg-watch удалён."
}

step() { echo "-> $*"; }

banner() {
  echo "=========================================="
  echo "  $1"
  echo "=========================================="
}

# Подтверждение как в build.sh: по умолчанию продолжать.
confirm() {
  local answer
  read -r -p "$1 (Y/n) " answer
  case "${answer:0:1}" in
    y|Y|"") return 0 ;;
    n|N) echo "Отменено."; return 1 ;;
    *) die "неверный ввод, введите Y или n" ;;
  esac
}

ensure_packages() {
  local before rc=0
  local -a want=(git curl sudo openssl ca-certificates python3 python3-venv wireguard-tools iptables iproute2 procps)
  [[ ${NGINX:-0} -eq 0 ]] || want+=(nginx)
  [[ ${REDIS:-0} -eq 0 ]] || want+=(redis-server)
  before=$(mktemp)
  pkg_list > "$before"
  apt-get update
  apt-get install -y "${want[@]}" || rc=$?
  # записываем новые пакеты вместе с зависимостями, даже если apt упал
  touch "$STATE/packages"
  sort -u -o "$STATE/packages" "$STATE/packages" <(comm -13 "$before" <(pkg_list))
  rm -f "$before"
  [[ $rc -eq 0 ]] || die "apt не смог поставить пакеты"
  [[ ${REDIS:-0} -eq 0 ]] || systemctl enable --now redis-server
}

ensure_go() {
  local have arch tgz tmpgo sum
  export PATH=$PATH:/usr/local/go/bin
  have=$(GOTOOLCHAIN=local go env GOVERSION 2>/dev/null | sed 's/^go//' || true)
  if [[ -z $have || $(printf '%s\n' "$GO_MIN" "$have" | sort -V | head -n1) != "$GO_MIN" ]]; then
    arch=$(dpkg --print-architecture)
    [[ $arch == amd64 || $arch == arm64 ]] || die "поставьте Go >= $GO_MIN вручную (архитектура $arch)"
    tgz=go$GO_VER.linux-$arch.tar.gz
    tmpgo=$(mktemp -d)
    curl -fL -o "$tmpgo/$tgz" "https://go.dev/dl/$tgz"
    sum=$(curl -fsSL "https://dl.google.com/go/$tgz.sha256")
    echo "$sum  $tmpgo/$tgz" | sha256sum -c -
    rm -rf /usr/local/go
    tar -C /usr/local -xzf "$tmpgo/$tgz"
    rm -rf "$tmpgo"
    echo 'export PATH=$PATH:/usr/local/go/bin' > /etc/profile.d/go.sh
    remember GO_INSTALLED 1
  fi
}

deploy_files() {
  local src
  src=$(mktemp -d)
  git clone --depth 1 "$REPO" "$src"
  mkdir -p "$APP"
  cp -a "$src/wg-watch/." "$APP/"
  rm -rf "$src"
  chmod +x "$APP"/scripts/*.sh

  if ! id wg-watch >/dev/null 2>&1; then
    useradd --system --no-create-home --shell "$(command -v nologin)" wg-watch
    remember USER_CREATED 1
  fi
  mkdir -p "$APP"/{logs,pids,data,bin} /etc/wireguard/clients
  chown wg-watch:wg-watch "$APP"/{logs,pids}
  chmod 750 "$APP"/{logs,pids}
  chmod 700 "$APP/data" /etc/wireguard/clients
}

build_all() {
  local c
  local gotmp; gotmp=$(mktemp -d)
  export GOPATH=$gotmp/path GOCACHE=$gotmp/cache GOFLAGS=-modcacherw
  for c in daemon manager; do
    (cd "$APP/src/$c" && echo y | bash build.sh)
  done
  rm -rf "$gotmp"
  unset GOPATH GOCACHE GOFLAGS
  python3 -m venv "$APP/venv"
  "$APP/venv/bin/pip" install --no-cache-dir -r "$APP/requirements.txt"
}

install_units() {
  local unit
  install -m 644 "$APP"/systemd/*.service /etc/systemd/system/
  unit=/etc/systemd/system/wg-watch-daemon.service
  sed -i "s|wg-quick@[*]*CHANGE_ME![*]*\.service|wg-quick@$1.service|" "$unit"
  sed -i "s| $APP/conf/policy.conf| -$APP/conf/policy.conf|" "$unit"
  systemctl daemon-reload
  systemctl enable wg-watch-daemon wg-watch-manager wg-watch-web
  systemctl restart wg-watch-daemon wg-watch-manager wg-watch-web
}

health_check() {
  local url out n failed=0
  for url in 18082/healthz 18083/healthz 6060/check; do
    out=
    # сервису нужно несколько секунд на запуск, поэтому ждём молча до 30 попыток
    for ((n = 0; n < 30; n++)); do
      out=$(curl -fs --max-time 3 "http://127.0.0.1:$url") && break
      sleep 1
    done
    if ((n < 30)); then
      echo "$out  <- $url OK"
    else
      echo "НЕ ОТВЕЧАЕТ: $url"; failed=1
    fi
  done
  [[ $failed -eq 0 ]] || die "смотрите journalctl -u 'wg-watch-*' и $APP/logs/"
}

do_restore() {
  [[ $(detect) != none ]] || die "wg-watch не установлен, выберите «Установить»"
  local f iface
  for f in daemon manager web; do
    [[ -s $APP/conf/wg-watch-$f.env ]] || die "нет настроек wg-watch-$f.env: удалите и установите заново"
  done
  [[ ! -f $STATE/state || $(recall CONFIG_DONE) == 1 ]] || die "установка прервалась до настройки: удалите и установите заново"
  iface=$(sed -n 's/^WG_IFACE=//p' "$APP/conf/wg-watch-daemon.env" | tr -d "\"'")
  [[ -f /etc/wireguard/$iface.conf ]] || die "нет /etc/wireguard/$iface.conf"

  echo "Программа будет скачана и собрана заново. Настройки, клиенты и данные сохранятся."
  confirm "Вы хотите восстановить wg-watch?" || return 0
  install -d -m 700 "$STATE"; touch "$STATE/state"
  NGINX=0; [[ ! -f $STATE/nginx.conf ]] || NGINX=1

  REDIS=0
  if grep -qE '^REDIS_URL=redis://127\.0\.0\.1' "$APP/conf/wg-watch-web.env" && [[ -f $STATE/packages ]] && grep -q '^redis-server' "$STATE/packages"; then REDIS=1; fi
  step "1. Проверка пакетов..."
  ensure_packages
  systemctl enable --now "wg-quick@$iface"
  step "2. Скачивание и сборка..."
  for f in $UNITS; do systemctl stop "$f" 2>/dev/null || true; done
  ensure_go
  deploy_files
  rm -rf "$APP/venv"
  build_all
  step "3. Запуск сервисов..."
  install_units "$iface"
  health_check
  if [[ $NGINX -eq 1 ]]; then
    step "4. Восстановление сайта nginx..."
    [[ -f $SITE ]] || cp "$STATE/nginx.conf" "$SITE"
    ln -sfn "$SITE" /etc/nginx/sites-enabled/wg-watch
    nginx -t
    systemctl enable --now nginx
    systemctl reload nginx
  fi
  echo "Готово! wg-watch восстановлен."
}

# Проверка перед установкой: на сервере ещё ничего не меняется.
preflight() {
  local p owner failed=0 free host
  echo
  banner "Проверка перед установкой"
  for p in $RESERVED_PORTS; do
    owner=$(ss -H -ltnp "sport = :$p")
    if [[ -z $owner ]]; then
      echo "[OK]     порт $p/tcp свободен"
    else
      echo "[ОШИБКА] порт $p/tcp занят: $owner"; failed=1
    fi
  done
  if [[ $NGINX -eq 1 ]]; then
    if port_busy "$WEB_PORT"; then
      echo "[ОШИБКА] порт дашборда $WEB_PORT/tcp занят"; failed=1
    else
      echo "[OK]     порт дашборда $WEB_PORT/tcp доступен"
    fi
  fi
  if [[ $NEW_WG -eq 1 ]]; then
    if [[ -n $(ss -H -lun "sport = :$PORT_WG") ]]; then
      echo "[ОШИБКА] порт WireGuard $PORT_WG/udp занят"; failed=1
    else
      echo "[OK]     порт WireGuard $PORT_WG/udp свободен"
    fi
  fi
  if [[ $REDIS -eq 1 ]]; then
    owner=$(ss -H -ltnp "sport = :6379")
    if [[ -z $owner || $owner == *redis* ]]; then
      echo "[OK]     порт Redis 6379/tcp доступен"
    else
      echo "[ОШИБКА] порт Redis 6379/tcp занят: $owner"; failed=1
    fi
  fi
  free=$(df -Pm /opt | awk 'NR==2{print $4}')
  if (( free >= 2048 )); then
    echo "[OK]     свободно на диске: $free МБ"
  else
    echo "[ОШИБКА] мало места на диске: $free МБ, нужно от 2048"; failed=1
  fi
  for host in github.com go.dev pypi.org; do
    if getent hosts "$host" >/dev/null; then
      echo "[OK]     адрес $host определяется"
    else
      echo "[ОШИБКА] не определяется $host, проверьте сеть и DNS"; failed=1
    fi
  done
  echo
  [[ $failed -eq 0 ]] || die "проверка не пройдена, на сервере ничего не изменено"
  echo "Система готова к установке."
}

do_install() {
# ---------- Вопросы (до них на сервере ничего не меняется) ----------
ask IFACE "Как назвать туннельный интерфейс WireGuard (или имя уже существующего)" wg0 '^[A-Za-z0-9_-]{1,15}$'
WGCONF=/etc/wireguard/$IFACE.conf
WAN=$(ip -4 route show default | awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}')
WAN_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}')
NEW_WG=0; NAT=0

if [[ -f $WGCONF ]]; then
  echo "Найден $WGCONF, оставляю его без изменений."
  ADDR=$(ip -4 -o addr show dev "$IFACE" 2>/dev/null | awk 'NR==1{print $4}' || true)
  [[ -n $ADDR ]] || ADDR=$(awk -F= '/^[[:space:]]*Address[[:space:]]*=/{split($2,a,","); gsub(/[[:space:]]/,"",a[1]); print a[1]; exit}' "$WGCONF")
  [[ $ADDR == */24 ]] || die "поддерживается только /24, а у $IFACE адрес: ${ADDR:-нет}"
  IP=${ADDR%/*}
  PORT_WG=$(awk -F= '/^[[:space:]]*ListenPort/{gsub(/[[:space:]]/,"",$2); print $2; exit}' "$WGCONF")
  PORT_WG=${PORT_WG:-51820}
  DNS_DEF=$IP
else
  ip link show "$IFACE" >/dev/null 2>&1 && die "интерфейс $IFACE уже есть, но конфига $WGCONF нет. Выберите другое имя"
  echo "Конфига $WGCONF нет, создам новый интерфейс $IFACE."
  NEW_WG=1
  while true; do
    ask IP "Адрес сервера внутри туннеля (/24)" 10.10.10.1 '^((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-4]|2[0-4][0-9]|1?[0-9]?[0-9])$'
    [[ -z $(ip -4 route show "${IP%.*}.0/24") ]] && break
    echo "Подсеть ${IP%.*}.0/24 уже используется на сервере, выберите другую."
  done
  while true; do
    ask PORT_WG "UDP-порт WireGuard" 51820 '^[0-9]{1,5}$'
    valid_port "$PORT_WG" || continue
    [[ -z $(ss -H -lun "sport = :$PORT_WG") ]] && break
    echo "Порт занят."
  done
  if yesno "Выпускать клиентов в интернет через этот сервер (NAT)" y; then
    NAT=1
    ask WAN "Внешний сетевой интерфейс" "$WAN" '^[A-Za-z0-9_.@-]{1,15}$'
  fi
  DNS_DEF=1.1.1.1
fi
PREFIX=${IP%.*}
ALLOWED_DEF=$PREFIX.0/24; [[ $NAT -eq 0 ]] || ALLOWED_DEF=0.0.0.0/0

ask DOMAIN "Домен или IP, по которому будет открываться дашборд" "$WAN_IP" '^[A-Za-z0-9.-]+$'
ask ENDPOINT "Внешний адрес VPN для клиентов (host:port; за NAT укажите белый IP)" "$DOMAIN:$PORT_WG" '^[A-Za-z0-9.-]+:[0-9]+$'
ask DNS "DNS для клиентов" "$DNS_DEF" '^[0-9.,]+$'
ask ALLOWED "AllowedIPs клиентов (0.0.0.0/0 = весь трафик)" "$ALLOWED_DEF" '^[0-9./,]+$'

REDIS=0
if yesno "Установить Redis (необязательно: хранит счётчики попыток входа)" n; then REDIS=1; fi

NGINX=0; WEB_PORT=80; SCHEME=https; ALLOW=
if yesno "Установить минимальный nginx (HTTP без шифрования)" y; then
  NGINX=1; SCHEME=http
  echo "Внимание: по HTTP пароль и конфиги с приватными ключами идут открытым текстом."
  while true; do
    ask WEB_PORT "Порт дашборда" 80 '^[0-9]{1,5}$'
    valid_port "$WEB_PORT" || continue
    if [[ $REDIS -eq 1 && $WEB_PORT == 6379 ]]; then echo "Порт 6379 нужен для Redis."; continue; fi
    port_busy "$WEB_PORT" || break
    echo "Порт занят другой программой."
  done
  # без своего текущего адреса на новом сервере в дашборд было бы не зайти
  CLIENT=${SSH_CONNECTION:-}; CLIENT=${CLIENT%% *}
  [[ $CLIENT =~ ^[0-9.]+$ ]] || CLIENT=
  ask ALLOW "Кого пускать в дашборд: IP/подсети через пробел, all = всех" "$PREFIX.0/24${CLIENT:+ $CLIENT}" '^(all|[0-9./ ]+)$'
else
  echo "Без nginx настройте reverse proxy сами (раздел 10 инструкции)."
  ask SCHEME "Ваш прокси будет работать по https или http" https '^https?$'
fi
ORIGIN=$SCHEME://$DOMAIN
[[ $NGINX -eq 0 || $WEB_PORT == 80 ]] || ORIGIN=$ORIGIN:$WEB_PORT
HOSTS=127.0.0.1,localhost,$DOMAIN
ORIGINS=$ORIGIN
NAMES=$DOMAIN
if [[ $NGINX -eq 1 && $DOMAIN != "$IP" ]]; then
  # из VPN дашборд открывается и по внутреннему адресу сервера
  VPN_URL=http://$IP; [[ $WEB_PORT == 80 ]] || VPN_URL=$VPN_URL:$WEB_PORT
  HOSTS=$HOSTS,$IP; ORIGINS=$ORIGINS,$VPN_URL; NAMES="$NAMES $IP"
fi

echo
echo "Интерфейс: $IFACE ($IP/24, порт $PORT_WG, новый: $NEW_WG, NAT: $NAT)"
echo "Дашборд:   $ORIGIN/wg-watch/ (nginx: $NGINX, доступ: ${ALLOW:-на вашем прокси})"
confirm "Вы хотите установить wg-watch?" || return 0
preflight
confirm "Начать установку?" || return 0

install -d -m 700 "$STATE"
: > "$STATE/state"
remember IFACE "$IFACE"
remember NEW_WG "$NEW_WG"

step "1. Установка пакетов..."
ensure_packages

step "2. Настройка WireGuard..."
if [[ -d /etc/wireguard ]]; then
  cp -a /etc/wireguard "/etc/wireguard.bak.$(date +%F-%H%M%S)"
fi
if [[ $NEW_WG -eq 1 ]]; then
  install -d -m 700 /etc/wireguard
  KEY=$(wg genkey)
  (
    umask 077
    {
      printf '[Interface]\nPrivateKey = %s\nAddress = %s/24\nListenPort = %s\n' "$KEY" "$IP" "$PORT_WG"
      if [[ $NAT -eq 1 ]]; then
        printf 'PostUp = iptables -I FORWARD -i %%i -j ACCEPT; iptables -I FORWARD -o %%i -j ACCEPT; iptables -t nat -A POSTROUTING -s %s.0/24 -o %s -j MASQUERADE\n' "$PREFIX" "$WAN"
        printf 'PostDown = iptables -D FORWARD -i %%i -j ACCEPT; iptables -D FORWARD -o %%i -j ACCEPT; iptables -t nat -D POSTROUTING -s %s.0/24 -o %s -j MASQUERADE\n' "$PREFIX" "$WAN"
      fi
    } > "$WGCONF"
  )
  if [[ $NAT -eq 1 ]]; then
    echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/99-wg-watch.conf
    sysctl -w net.ipv4.ip_forward=1
  fi
fi
if wg show "$IFACE" >/dev/null 2>&1; then
  systemctl enable "wg-quick@$IFACE"
else
  systemctl enable --now "wg-quick@$IFACE"
fi

step "3. Скачивание и сборка..."
ensure_go
deploy_files
build_all

step "4. Настройка конфигов..."
# policy.conf намеренно не создаётся: в образце включена политика minecraft.
cd "$APP/conf"
for f in *.env.example; do install -m 600 "$f" "${f%.example}"; done

DAEMON_TOKEN=$(openssl rand -base64 32)
MANAGER_TOKEN=$(openssl rand -base64 32)
WEB_PASSWORD=$(openssl rand -hex 12)
SECURE=1; [[ $SCHEME == https ]] || SECURE=0
PUBKEY=/etc/wireguard/wg-watch-server.pub
wg show "$IFACE" public-key > "$PUBKEY"

set_kv wg-watch-daemon.env WG_IFACE "$IFACE"
set_kv wg-watch-daemon.env DAEMON_TOKEN "$DAEMON_TOKEN"
set_kv wg-watch-manager.env MANAGER_TOKEN "$MANAGER_TOKEN"

set_kv wg-watch-web.env DAEMON_TOKEN "$DAEMON_TOKEN"
set_kv wg-watch-web.env MANAGER_TOKEN "$MANAGER_TOKEN"
set_kv wg-watch-web.env WEB_SECRET_KEY "$(openssl rand -hex 32)"
set_kv wg-watch-web.env WEB_PASSWORD "$WEB_PASSWORD"
set_kv wg-watch-web.env WG_IFACE "$IFACE"
set_kv wg-watch-web.env ALLOWED_HOSTS "$HOSTS"
set_kv wg-watch-web.env CSRF_TRUSTED_ORIGINS "$ORIGINS"
set_kv wg-watch-web.env CSRF_COOKIE_SECURE "$SECURE"
# без Redis адрес оставляем пустым: счётчики хранятся в памяти процесса
REDIS_URL=; [[ $REDIS -eq 0 ]] || REDIS_URL=redis://127.0.0.1:6379/0
set_kv wg-watch-web.env REDIS_URL "$REDIS_URL"

set_kv wg-clients.env SERVER_CONFIG "\"/etc/wireguard/$IFACE.conf\""
set_kv wg-clients.env SERVER_PUBLIC_KEY_FILE "\"$PUBKEY\""
set_kv wg-clients.env WG_IFACE "\"$IFACE\""
set_kv wg-clients.env DNS "\"$DNS\""
set_kv wg-clients.env ALLOWED_IPS "\"$ALLOWED\""
set_kv wg-clients.env SERVER_ENDPOINT "\"$ENDPOINT\""
set_kv wg-clients.env CLIENT_SUBNET_PREFIX "$PREFIX"
set_kv wg-clients.env SERVER_IP_LAST_OCTET "${IP##*.}"
remember CONFIG_DONE 1

step "5. Запуск сервисов..."
install_units "$IFACE"
health_check

# ---------- nginx ----------
if [[ $NGINX -eq 1 ]]; then
  {
    printf 'server {\n    listen %s;\n    server_name %s;\n\n' "$WEB_PORT" "$NAMES"
    if [[ $ALLOW != all ]]; then
      for a in $ALLOW; do printf '    allow %s;\n' "$a"; done
      printf '    deny all;\n\n'
    fi
    cat <<'NGX'
    location = /wg-watch {
        rewrite ^ $scheme://$http_host/wg-watch/ redirect;
    }

    location /wg-watch/ {
        proxy_pass http://127.0.0.1:6060/;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Prefix /wg-watch;
        proxy_buffering off;
        proxy_read_timeout 40s;
    }
}
NGX
  } > /etc/nginx/sites-available/wg-watch
  ln -sfn /etc/nginx/sites-available/wg-watch /etc/nginx/sites-enabled/wg-watch
  nginx -t
  systemctl enable --now nginx
  systemctl reload nginx
  cp "$SITE" "$STATE/nginx.conf"
fi

cat <<MSG

Готово. Логин: admin   Пароль: $WEB_PASSWORD
(пароль также лежит в $APP/conf/wg-watch-web.env)
Адрес: $ORIGIN/wg-watch/

Если включён файрвол (здесь или у провайдера), откройте $PORT_WG/udp и порт дашборда.
MSG
}

# ---------- Меню ----------
menu() {
  banner "Установка wg-watch"
  echo "ВНИМАНИЕ: скрипт делает чистую минимальную установку"
  echo "(Debian 12/13, Ubuntu 22.04+)."
  echo "Если вы ставите на другой или уже настроенный сервер,"
  echo "рекомендуется ручная установка по инструкции:"
  echo "https://github.com/solovyov-m1chail/wg-watch/blob/main/wg-watch/MANUAL.md"
  echo
  echo "Что вы хотите сделать?"
  echo
  echo "1. Установить"
  echo "2. Удалить"
  echo "3. Восстановить"
  echo "4. Проверка статуса установки"
  echo "0. Выход"
  echo
}

main() {
  [[ $EUID -eq 0 ]] || die "запустите от root"
  command -v systemctl >/dev/null || die "нужен systemd"
  command -v apt-get >/dev/null || die "нужен Debian или Ubuntu (apt)"
  check_os

  local action=${1:-} choice
  if [[ -z $action ]]; then
    menu
    ask choice "Введите номер" 0 '^[0-4]$'
    case $choice in
      1) action=install ;;
      2) action=remove ;;
      3) action=restore ;;
      4) action=status ;;
      0) return 0 ;;
    esac
  fi

  case $action in
    install)
      [[ $(detect) == none ]] || { show_status; die "уже есть установка: выберите «Восстановить» или «Удалить»"; }
      do_install ;;
    remove) do_remove ;;
    restore) do_restore ;;
    status) show_status ;;
    *) die "неизвестная команда: $action (install, remove, restore, status)" ;;
  esac
}

main "$@"; exit
