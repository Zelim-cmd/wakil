#!/bin/bash
# Установка Вакиля на сервер Linux (Ubuntu 22.04 / 24.04, в том числе Oracle Cloud Always Free на ARM).
# Запускать обычным пользователем (на Oracle — ubuntu) из папки Вакиля:
#   bash tools/linux/install.sh
# Можно запускать повторно (после обновления, смены адреса): ничего не сломает, данные не трогает.
#
# Что делает:
#   1. ставит Node.js 22, ffmpeg (монтаж Студии) и программы вместо встроенных программ Mac:
#      libheif — фото HEIC с iPhone, antiword/catdoc — старые документы .doc, RHVoice — голос для Студии;
#   2. ставит библиотеки Вакиля (npm install);
#   3. задаёт пароль панели (без него панель из интернета не откроется);
#   4. Caddy — панель по HTTPS на вашем адресе (сертификат Let's Encrypt — сам и бесплатно),
#      туда же вебхуки WhatsApp/Instagram и ссылки Студии для Instagram — ngrok больше не нужен;
#   5. автозапуск (systemd): Вакиль стартует вместе с сервером и перезапускается при сбое;
#   6. резервная копия data/ каждую ночь (~/wakil-backups, последние 14).
# Необязательные настройки (перед запуском):
#   WAKIL_DOMAIN=bot.example.com  — свой адрес (иначе — бесплатный <ip>.sslip.io)
#   WAKIL_EMAIL=you@example.com   — почта для писем Let's Encrypt о сертификате
#   WAKIL_CLAUDE_TOKEN=sk-ant-oat… — ключ подписки Claude из «claude setup-token» (на Mac); хранится в /etc/wakil.env
set -euo pipefail

cd "$(dirname "$0")/../.."
DIR="$(pwd)"
DATA="${WAKIL_DATA:-$DIR/data}"
USER_NAME="$(id -un)"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

[ "$(uname -s)" = "Linux" ] || { echo "Этот скрипт — для сервера Linux."; exit 1; }
[ "$(id -u)" != "0" ] || { echo "Запустите от обычного пользователя (например, ubuntu), не от root: bash tools/linux/install.sh"; exit 1; }
command -v apt-get >/dev/null || { echo "Нужен Ubuntu или Debian (apt)."; exit 1; }
sudo -v

# ---------- 1. программы ----------
say "1/6 Программы"
sudo apt-get update -q
sudo apt-get install -y -q ca-certificates curl git tar gzip gnupg ffmpeg
# по одной: в разных версиях Ubuntu часть пакетов называется по-разному — без лишнего пропускаем
for p in libheif-examples libheif-plugin-libde265 antiword catdoc rhvoice rhvoice-russian espeak-ng rclone; do
  sudo apt-get install -y -q "$p" >/dev/null 2>&1 && echo "  ✓ $p" || echo "  – $p (нет в этой системе, пропускаю)"
done

NODE_OK=0
if command -v node >/dev/null; then
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' && NODE_OK=1
fi
if [ "$NODE_OK" != 1 ]; then
  echo "  Ставлю Node.js 22…"
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y -q nodejs
fi
echo "  Node.js $(node -v)"

# Caddy — HTTPS для панели (официальный репозиторий: свежая версия, есть и для ARM)
if ! command -v caddy >/dev/null; then
  echo "  Ставлю Caddy…"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  sudo apt-get update -q && sudo apt-get install -y -q caddy
fi

# мало памяти (например, 1 ГБ) — файл подкачки, чтобы сборка роликов и распознавание голоса не падали
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 3000 ] && ! swapon --show | grep -q .; then
  echo "  Памяти ${MEM_MB} МБ — добавляю файл подкачки 2 ГБ"
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Claude Code — ИИ по подписке (claude -p)
if [ ! -x "$HOME/.local/bin/claude" ] && ! command -v claude >/dev/null; then
  echo "  Ставлю Claude Code…"
  curl -fsSL https://claude.ai/install.sh | bash || echo "  – Claude Code не установился, поставьте позже: curl -fsSL https://claude.ai/install.sh | bash"
fi

# ---------- 2. библиотеки ----------
say "2/6 Библиотеки Вакиля"
npm install --no-audit --no-fund
mkdir -p "$DATA"
chmod 700 "$DATA"

# настройки правим, пока Вакиль остановлен (иначе он перезапишет их своими)
WAS_RUNNING=0
if systemctl is-active --quiet wakil 2>/dev/null; then WAS_RUNNING=1; sudo systemctl stop wakil; fi

# ---------- 3. адрес и пароль ----------
say "3/6 Адрес панели и пароль"
# данные перенесли с Mac — поправить в базе пути к файлам (фото, документы, ролики)
WAKIL_DATA="$DATA" node --no-warnings tools/fix-data-paths.mjs || echo "  (пути к файлам не поправились — не страшно, старые фото и ролики могут не открыться)"
DOMAIN="${WAKIL_DOMAIN:-}"
if [ -z "$DOMAIN" ] && [ -f /etc/caddy/Caddyfile ]; then
  DOMAIN="$(grep -m1 -oE '^[a-z0-9.-]+\.[a-z]{2,}' /etc/caddy/Caddyfile 2>/dev/null || true)"
fi
if [ -z "$DOMAIN" ]; then
  IP="$(curl -fsS4 --max-time 10 https://api.ipify.org || curl -fsS4 --max-time 10 https://ifconfig.me || true)"
  [ -n "$IP" ] || { echo "Не узнал внешний адрес сервера. Задайте свой: WAKIL_DOMAIN=адрес bash tools/linux/install.sh"; exit 1; }
  DOMAIN="${IP//./-}.sslip.io"
fi
echo "  Адрес панели: https://$DOMAIN"

NEED_PW="$(WAKIL_DATA="$DATA" node --no-warnings --input-type=module -e "
  const c = await import('./src/config.mjs'); c.loadConfig();
  process.stdout.write(c.config().panel.password ? '0' : '1');
" 2>/dev/null || echo 1)"
if [ "$NEED_PW" = "1" ]; then
  echo "  Пароля панели ещё нет."
  WAKIL_DATA="$DATA" node --no-warnings tools/panel-password.mjs --random
else
  echo "  Пароль панели уже задан (сменить: sudo systemctl stop wakil && node tools/panel-password.mjs && sudo systemctl start wakil)."
fi

# адрес для вебхуков Meta и ссылок Студии — этот же домен (ngrok больше не нужен)
WAKIL_DATA="$DATA" node --no-warnings --input-type=module -e "
  const c = await import('./src/config.mjs'); c.loadConfig();
  const url = 'https://' + process.argv[1];
  const old = String(c.config().panel.publicUrl || '');
  if (!old || /ngrok|sslip\.io/.test(old) || old === url) c.patchConfig({ panel: { publicUrl: url, allowLan: false } });
  else console.log('  В настройках уже свой адрес для вебхуков:', old, '— оставляю.');
" "$DOMAIN"
PANEL_PORT="$(WAKIL_DATA="$DATA" node --no-warnings --input-type=module -e "const c = await import('./src/config.mjs'); c.loadConfig(); process.stdout.write(String(c.config().panel.port))")"
HOOK_PORT="$(WAKIL_DATA="$DATA" node --no-warnings --input-type=module -e "const c = await import('./src/config.mjs'); c.loadConfig(); process.stdout.write(String(c.config().panel.webhookPort))")"

# ---------- 4. HTTPS (Caddy) ----------
say "4/6 HTTPS"
GLOBAL=""
[ -n "${WAKIL_EMAIL:-}" ] && GLOBAL="$(printf '{\n\temail %s\n}' "$WAKIL_EMAIL")"
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
# Вакиль: панель по HTTPS. Создано tools/linux/install.sh — при повторном запуске перезапишется.
${GLOBAL}

${DOMAIN} {
	encode gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
	}
	# вебхуки WhatsApp/Instagram и ссылки на готовые ролики для Instagram
	@hooks path /webhook/* /studio/*
	handle @hooks {
		reverse_proxy 127.0.0.1:${HOOK_PORT}
	}
	# панель (вход по паролю)
	handle {
		reverse_proxy 127.0.0.1:${PANEL_PORT}
	}
}
CADDY
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
sudo systemctl enable caddy >/dev/null 2>&1
sudo systemctl reload caddy 2>/dev/null || sudo systemctl restart caddy

# брандмауэр сервера: открыть 80 и 443 (на Oracle Ubuntu по умолчанию закрыто всё, кроме SSH)
if command -v iptables >/dev/null; then
  for p in 80 443; do
    sudo iptables -C INPUT -p tcp -m state --state NEW --dport "$p" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 1 -p tcp -m state --state NEW --dport "$p" -j ACCEPT
  done
  if command -v netfilter-persistent >/dev/null; then sudo netfilter-persistent save >/dev/null 2>&1 || true
  elif [ -d /etc/iptables ]; then sudo sh -c 'iptables-save > /etc/iptables/rules.v4'; fi
fi
if command -v ufw >/dev/null && sudo ufw status | grep -q "Status: active"; then sudo ufw allow 80/tcp >/dev/null; sudo ufw allow 443/tcp >/dev/null; fi

# ключ подписки Claude (claude setup-token) — в /etc/wakil.env, читать может только root (systemd передаст его Вакилю)
if [ -n "${WAKIL_CLAUDE_TOKEN:-}" ]; then
  sudo install -m 600 -o root -g root /dev/null /etc/wakil.env.new
  { sudo grep -v '^CLAUDE_CODE_OAUTH_TOKEN=' /etc/wakil.env 2>/dev/null || true; echo "CLAUDE_CODE_OAUTH_TOKEN=${WAKIL_CLAUDE_TOKEN}"; } | sudo tee /etc/wakil.env.new >/dev/null
  sudo mv /etc/wakil.env.new /etc/wakil.env
  echo "  ✓ Ключ подписки Claude сохранён в /etc/wakil.env"
fi

# ---------- 5. автозапуск ----------
say "5/6 Автозапуск"
NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm)"
sudo tee /etc/systemd/system/wakil.service >/dev/null <<UNIT
[Unit]
Description=Вакиль — ИИ-консультант (WhatsApp, Instagram, Telegram)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${USER_NAME}
WorkingDirectory=${DIR}
Environment=WAKIL_DATA=${DATA}
Environment=WAKIL_PUBLIC_HOST=${DOMAIN}
Environment=PATH=${HOME}/.local/bin:$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
# секреты (ключ подписки Claude: CLAUDE_CODE_OAUTH_TOKEN=…), если есть
EnvironmentFile=-/etc/wakil.env
# после обновления (git pull) доставить новые библиотеки
ExecStartPre=/bin/sh -c '${NODE_BIN} tools/check-deps.mjs >/dev/null 2>&1 || ${NPM_BIN} install --no-audit --no-fund'
ExecStart=${NODE_BIN} src/main.mjs
Restart=always
RestartSec=5
TimeoutStartSec=900
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT

# ---------- 6. резервные копии ----------
say "6/6 Резервные копии"
sudo tee /etc/systemd/system/wakil-backup.service >/dev/null <<UNIT
[Unit]
Description=Вакиль — резервная копия data/

[Service]
Type=oneshot
User=${USER_NAME}
WorkingDirectory=${DIR}
Environment=WAKIL_DATA=${DATA}
Environment=WAKIL_BACKUP_DIR=${HOME}/wakil-backups
Environment=PATH=$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
# копия ещё и в облако (rclone): раскомментируйте и впишите своё хранилище
#Environment=WAKIL_BACKUP_REMOTE=gdrive:wakil-backups
ExecStart=/bin/bash ${DIR}/tools/linux/backup.sh
Nice=10
UNIT
sudo tee /etc/systemd/system/wakil-backup.timer >/dev/null <<UNIT
[Unit]
Description=Вакиль — резервная копия каждую ночь

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable wakil.service wakil-backup.timer >/dev/null 2>&1
sudo systemctl start wakil-backup.timer
if [ "$WAS_RUNNING" = 1 ]; then sudo systemctl restart wakil; else sudo systemctl start wakil; fi
sleep 3
systemctl is-active --quiet wakil && echo "  ✓ Вакиль запущен" || { echo "  ✗ Вакиль не запустился. Журнал: journalctl -u wakil -n 50"; exit 1; }

say "Готово!"
cat <<DONE
Панель:      https://${DOMAIN}   (первый раз сертификат может получаться минуту)
Журнал:      journalctl -u wakil -f        Перезапуск: sudo systemctl restart wakil
Копии:       ~/wakil-backups (каждую ночь), вручную: bash tools/linux/backup.sh

Осталось:
 • Если панель не открывается — в Oracle Cloud откройте порты 80 и 443 (docs/linux-server.md, шаг 3).
 • ИИ по подписке: на Mac выполните  claude setup-token  и запустите установку ещё раз с ключом:
   WAKIL_CLAUDE_TOKEN=ключ bash tools/linux/install.sh   (или войдите здесь: ~/.local/bin/claude → /login).
   Затем в панели: «Подключения» → «Проверить связь».
 • WhatsApp: в панели «Подключения» отсканируйте QR-код телефоном.
 • Вебхуки WhatsApp/Instagram (если подключали официально): адрес теперь https://${DOMAIN}/webhook/…
DONE
