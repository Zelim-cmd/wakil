# Вакиль на облачном сервере (Linux)

Сервер работает круглосуточно, поэтому бот отвечает клиентам, даже когда ваш компьютер выключен. Ниже — бесплатный вариант: **Oracle Cloud Always Free** (сервер на ARM, Ubuntu). Подойдёт и любой другой сервер с Ubuntu 22.04 или 24.04.

Что получится:
- Вакиль работает на сервере и сам запускается после перезагрузки или сбоя;
- панель открывается с телефона и компьютера по адресу `https://…` (защищённое соединение, вход по паролю);
- вебхуки WhatsApp/Instagram и публикация роликов Студии идут через этот же адрес, **ngrok больше не нужен**;
- каждую ночь — резервная копия всех данных.

Займёт около 30–40 минут. Команды ниже нужно скопировать и вставить в окно сервера.

---

## 1. Сервер в Oracle Cloud

1. Зарегистрируйтесь на https://www.oracle.com/cloud/free/ (понадобится банковская карта для проверки, деньги за бесплатные ресурсы не списываются).
2. В консоли: **Compute → Instances → Create instance**.
   - **Image**: Canonical Ubuntu 24.04.
   - **Shape**: Ampere (VM.Standard.A1.Flex), 2 OCPU и 12 ГБ памяти — это в пределах бесплатного.
   - **SSH keys**: «Generate a key pair for me» → **скачайте закрытый ключ** (файл `.key`). Без него на сервер не войти.
3. Нажмите **Create** и дождитесь статуса «Running». Запишите **Public IP address**.

> Oracle может остановить бесплатный сервер, если он долго почти ничего не делает. Чтобы этого не случилось, переведите аккаунт на **Pay As You Go** (Billing → Upgrade): бесплатные ресурсы остаются бесплатными.

## 2. Войти на сервер

На Mac откройте Терминал и выполните (подставьте путь к ключу и IP):

```bash
chmod 600 ~/Downloads/ssh-key-*.key
ssh -i ~/Downloads/ssh-key-*.key ubuntu@IP-СЕРВЕРА
```

На Windows — то же самое в PowerShell. Появится строка `ubuntu@...:~$` — вы на сервере.

## 3. Открыть порты 80 и 443

Без этого панель из интернета не откроется. В консоли Oracle:
**Networking → Virtual cloud networks →** ваша сеть **→ Security Lists → Default Security List → Add Ingress Rules**:
- Source CIDR: `0.0.0.0/0`
- IP Protocol: TCP
- Destination Port Range: `80,443`

(Брандмауэр на самом сервере установка откроет сама.)

## 4. Скачать Вакиль

```bash
git clone https://github.com/Zelim-cmd/wakil.git
cd wakil
```

Если репозиторий закрытый, GitHub спросит логин и пароль: вместо пароля нужен токен (GitHub → Settings → Developer settings → Personal access tokens).

### Перенести данные с Mac (если Вакиль уже работал)

Делайте это **до** установки. Сначала остановите Вакиль на Mac, чтобы WhatsApp не работал в двух местах сразу:

```bash
# на Mac, в папке Вакиля
bash tools/autostart-mac.sh off
```

…и закройте окно Вакиля. Потом, **на Mac**, скопируйте папку `data` на сервер:

```bash
scp -i ~/Downloads/ssh-key-*.key -r ~/Documents/wakil/data ubuntu@IP-СЕРВЕРА:~/wakil/
```

(путь `~/Documents/wakil` — там, где у вас лежит Вакиль). Так переедут база, настройки, знания, вход в WhatsApp и Telegram — заново ничего подключать не придётся.

## 5. Установка

На сервере, в папке `wakil`:

```bash
bash tools/linux/install.sh
```

Скрипт всё поставит сам и в конце покажет:
- **адрес панели**, например `https://152-67-10-20.sslip.io`;
- **пароль панели** (если его не было) — запишите.

Свой домен вместо `sslip.io` (если есть): `WAKIL_DOMAIN=bot.example.com bash tools/linux/install.sh` — заранее направьте домен (запись A) на IP сервера.

## 6. Вход в Claude (ИИ по подписке)

На сервере:

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude
```

Claude покажет ссылку. Откройте её на своём компьютере или телефоне, войдите в аккаунт Claude, скопируйте код и вставьте его обратно в окно сервера. После входа выйдите из Claude (`/exit`).

ChatGPT вместо Claude: `sudo npm install -g @openai/codex`, потом `codex login --device-auth`.

Потом откройте панель → **Подключения** → «Проверить связь».

## 7. WhatsApp и остальное

- **WhatsApp (QR)**: если данные не переносили — панель → «Подключения» → отсканируйте QR-код телефоном.
- **Официальный WhatsApp / Instagram**: в Meta for Developers впишите адрес вебхука `https://ВАШ-АДРЕС/webhook/whatsapp` (или `/webhook/instagram`).
- **Голос для роликов Студии**: на сервере есть бесплатные русские голоса RHVoice (Anna, Aleksandr и другие): Студия → Голос → «Голос компьютера». Живее звучит ElevenLabs.

---

## Каждый день

| Что | Команда на сервере |
|---|---|
| Что делает Вакиль сейчас (журнал) | `journalctl -u wakil -f` (выход — Ctrl+C) |
| Перезапустить | `sudo systemctl restart wakil` |
| Остановить / запустить | `sudo systemctl stop wakil` / `sudo systemctl start wakil` |
| Обновить Вакиль | `cd ~/wakil && git pull && sudo systemctl restart wakil` |
| Сменить пароль панели | `sudo systemctl stop wakil && node tools/panel-password.mjs && sudo systemctl start wakil` |

## Резервные копии

- Каждую ночь в 3:30 (по времени сервера) — копия всей папки `data` в `~/wakil-backups`. Хранятся последние 14.
- Сделать копию сейчас: `bash tools/linux/backup.sh`
- Восстановить последнюю: `bash tools/linux/restore.sh` (нынешние данные не удаляются, а откладываются в `data.before-restore-…`).
- Скачать копию к себе на Mac: `scp -i ключ ubuntu@IP:~/wakil-backups/wakil-*.tar.gz ~/Downloads/`
- Копия ещё и в облако (Google Drive и др.): настройте `rclone config`, потом в файле `/etc/systemd/system/wakil-backup.service` раскомментируйте строку `WAKIL_BACKUP_REMOTE=…`, впишите своё хранилище и выполните `sudo systemctl daemon-reload`.

В копиях — пароли и вход в WhatsApp: не пересылайте их никому.

## Если что-то не так

- **Панель не открывается.** Проверьте шаг 3 (порты в Oracle). Сертификат при первом открытии получается до минуты. Журнал HTTPS: `journalctl -u caddy -n 50`. Если сертификат для `sslip.io` не выдаётся, заведите бесплатный адрес на https://www.duckdns.org (направьте его на IP сервера) и запустите установку с `WAKIL_DOMAIN=имя.duckdns.org`.
- **«Слишком много попыток»** — 10 неверных паролей подряд: подождите 15 минут.
- **Вакиль не запускается** — `journalctl -u wakil -n 100` покажет причину.
