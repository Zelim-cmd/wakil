#!/bin/bash
# Резервная копия Вакиля: всё из data/ (база, настройки, вход в WhatsApp, знания, документы, Студия),
# кроме модели распознавания голоса (скачается заново), временных файлов ИИ и склада кадров data/studio/clips:
# он бывает в несколько гигабайт, и 14 таких копий заняли бы весь диск. В облако склад уходит отдельно, один раз.
#   bash tools/linux/backup.sh
# Сам запускается каждую ночь (systemd: wakil-backup.timer). Копии — в ~/wakil-backups, хранятся последние 14.
# Ещё и в облако: впишите WAKIL_BACKUP_REMOTE (например, gdrive:wakil) — нужна настроенная программа rclone.
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR="$(pwd)"
DATA="${WAKIL_DATA:-$DIR/data}"
DEST="${WAKIL_BACKUP_DIR:-$HOME/wakil-backups}"
KEEP="${WAKIL_BACKUP_KEEP:-14}"

umask 077 # в копии — пароли и вход в WhatsApp: читать может только владелец сервера
mkdir -p "$DEST"
[ -d "$DATA" ] || { echo "Нет папки с данными: $DATA"; exit 1; }
STAMP="$(date +%Y-%m-%d_%H%M)"
OUT="$DEST/wakil-$STAMP.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP" "$OUT.part"' EXIT

# база — целой копией (файл базы нельзя просто скопировать, пока Вакиль в неё пишет)
if [ -f "$DATA/wakil.db" ]; then node --no-warnings "$DIR/tools/backup-db.mjs" "$DATA/wakil.db" "$TMP/wakil.db"; fi

DB=()
[ -f "$TMP/wakil.db" ] && DB=(-C "$TMP" wakil.db)
pack() {
  tar -czf "$OUT.part" --anchored \
    --exclude='./models' --exclude='./ai-work' --exclude='./studio/clips' --exclude='./wakil.db' --exclude='./wakil.db-wal' --exclude='./wakil.db-shm' \
    --exclude='./*.tmp' --exclude='./*.part' \
    -C "$DATA" . "${DB[@]}"
}
# WhatsApp пишет свои файлы и ночью: tar замечает это и отвечает кодом 1. Пробуем ещё раз, чтобы файл не попал в копию
# записанным наполовину. Меняется и в третий раз — копию всё равно оставляем: она целая, это лучше, чем никакой.
# Код 2 и больше — настоящая ошибка (кончилось место, файл не читается).
for TRY in 1 2 3; do
  CODE=0; pack || CODE=$?
  if [ "$CODE" -ge 2 ]; then echo "Копия не сделана: ошибка архиватора (код $CODE)"; exit "$CODE"; fi
  if [ "$CODE" = 0 ]; then break; fi
  if [ "$TRY" -lt 3 ]; then echo "Файлы менялись во время копирования, пробую ещё раз"; sleep "${WAKIL_BACKUP_PAUSE:-10}"; fi
done
tar -tzf "$OUT.part" >/dev/null || { echo "Копия не сделана: архив не читается"; exit 1; }
if [ "$CODE" = 1 ]; then echo "Часть файлов менялась все три раза. Копия сделана, но эти файлы могут быть не самыми свежими."; fi
mv "$OUT.part" "$OUT"
echo "Копия: $OUT ($(du -h "$OUT" | cut -f1))"

# старые копии
ls -1t "$DEST"/wakil-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f

# копия в облако (по желанию)
if [ -n "${WAKIL_BACKUP_REMOTE:-}" ]; then
  if command -v rclone >/dev/null; then
    rclone copy "$OUT" "$WAKIL_BACKUP_REMOTE" && rclone delete --min-age "${KEEP}d" --include 'wakil-*.tar.gz' "$WAKIL_BACKUP_REMOTE" || echo "Не удалось отправить копию в облако ($WAKIL_BACKUP_REMOTE)"
    # склад кадров: только новые файлы, из облака ничего не удаляем
    if [ -d "$DATA/studio/clips" ]; then rclone copy --exclude '*.gray' "$DATA/studio/clips" "$WAKIL_BACKUP_REMOTE/clips" || echo "Не удалось отправить склад кадров в облако"; fi
  else
    echo "WAKIL_BACKUP_REMOTE задан, но программа rclone не установлена: sudo apt install rclone"
  fi
fi
