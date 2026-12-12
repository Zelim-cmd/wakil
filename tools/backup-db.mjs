// Целая копия базы, даже пока Вакиль работает (SQLite «VACUUM INTO»): node tools/backup-db.mjs <база> <куда>
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error('Использование: node tools/backup-db.mjs data/wakil.db копия.db'); process.exit(2); }
if (!fs.existsSync(src)) { console.error('Нет базы:', src); process.exit(1); }
fs.rmSync(out, { force: true });
const db = new DatabaseSync(src);
db.exec('PRAGMA busy_timeout = 30000');
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
db.close();
const check = new DatabaseSync(out, { readOnly: true });
const ok = check.prepare('PRAGMA quick_check').get();
check.close();
if (Object.values(ok)[0] !== 'ok') { console.error('Копия базы не прошла проверку'); process.exit(1); }
