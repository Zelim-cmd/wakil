#!/bin/bash
# Восстановить Вакиль из резервной копии.
#   bash tools/linux/restore.sh                      — из последней копии в ~/wakil-backups
#   bash tools/linux/restore.sh ~/wakil-backups/wakil-2026-12-01_0330.tar.gz
# Нынешняя папка data/ не удаляется: она переименовывается в data.before-restore-<дата>.
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR="$(pwd)"
DATA="${WAKIL_DATA:-$DIR/data}"
DEST="${WAKIL_BACKUP_DIR:-$HOME/wakil-backups}"
FILE="${1:-$(ls -1t "$DEST"/wakil-*.tar.gz 2>/dev/null | head -1)}"
[ -n "$FILE" ] && [ -f "$FILE" ] || { echo "Не нашёл копию. Укажите файл: bash tools/linux/restore.sh <файл.tar.gz>"; exit 1; }
tar -tzf "$FILE" >/dev/null || { echo "Файл копии повреждён: $FILE"; exit 1; }

echo "Восстанавливаю из $FILE"
RUNNING=0
if systemctl is-active --quiet wakil 2>/dev/null; then RUNNING=1; sudo systemctl stop wakil; fi
if [ -d "$DATA" ]; then OLD="$DATA.before-restore-$(date +%Y-%m-%d_%H%M%S)"; mv "$DATA" "$OLD"; echo "Прежние данные: $OLD"; fi
umask 077
mkdir -p "$DATA"
tar -xzf "$FILE" -C "$DATA"
[ -n "${OLD:-}" ] && [ -d "$OLD/models" ] && mv "$OLD/models" "$DATA/models" # модель голоса не качать заново
[ -n "${OLD:-}" ] && [ -d "$OLD/studio/clips" ] && mkdir -p "$DATA/studio" && mv "$OLD/studio/clips" "$DATA/studio/clips" # склада кадров в копии нет, берём нынешний
WAKIL_DATA="$DATA" node --no-warnings tools/fix-data-paths.mjs || true # копия с другого сервера — поправить пути к файлам
[ "$RUNNING" = 1 ] && sudo systemctl start wakil
echo "Готово."
