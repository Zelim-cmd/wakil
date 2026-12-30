// После переезда папки data (например, с Mac на сервер) в базе остаются полные пути старого компьютера
// к фото клиентов, документам и роликам Студии. Этот скрипт меняет их на новые. Вакиль должен быть остановлен.
//   node tools/fix-data-paths.mjs        (на сервере это делает tools/linux/install.sh)
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const { DATA, paths } = await import('../src/config.mjs');
if (!fs.existsSync(paths.db)) process.exit(0);
const db = new DatabaseSync(paths.db);
db.exec('PRAGMA busy_timeout = 30000');

// где лежала папка data раньше: по путям к файлам, которых больше нет
const SUB = /^(.*?)[\\/](?:media|documents|studio|knowledge|ai-work)[\\/]/;
const samples = [];
const q = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
for (const r of q("SELECT media_path v FROM messages WHERE media_path != '' ORDER BY id DESC LIMIT 300")) samples.push(r.v);
for (const r of q("SELECT file v FROM documents WHERE file != ''")) samples.push(r.v);
for (const r of q("SELECT video v FROM studio_projects WHERE video != ''")) samples.push(r.v);
for (const r of q('SELECT file v FROM studio_clips')) samples.push(r.v);
const olds = new Set();
for (const v of samples) {
  const m = SUB.exec(String(v));
  if (m && m[1] !== DATA && !fs.existsSync(v)) olds.add(m[1]);
}
if (!olds.size) { db.close(); process.exit(0); }

let changed = 0;
const tables = q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
db.exec('BEGIN');
for (const old of olds) {
  for (const sep of ['/', '\\']) {
    const from = old + sep;
    for (const t of tables) {
      for (const c of q(`PRAGMA table_info("${t}")`).filter((c) => /^(TEXT|)$/i.test(c.type))) {
        const r = db.prepare(`UPDATE "${t}" SET "${c.name}" = replace("${c.name}", ?, ?) WHERE instr("${c.name}", ?) > 0`).run(from, DATA + '/', from);
        changed += Number(r.changes);
      }
    }
  }
}
db.exec('COMMIT');
db.close();
// настройки (логотип, музыка Студии)
try {
  let s = fs.readFileSync(paths.config, 'utf8'), n = s;
  for (const old of olds) for (const sep of ['/', '\\\\']) n = n.split(JSON.stringify(old + (sep === '/' ? '/' : '\\')).slice(1, -1)).join(DATA + '/');
  if (n !== s) { fs.writeFileSync(paths.config + '.tmp', n); fs.renameSync(paths.config + '.tmp', paths.config); changed++; }
} catch {}
console.log(`Пути к файлам после переезда: ${[...olds].join(', ')} → ${DATA} (изменено записей: ${changed})`);
