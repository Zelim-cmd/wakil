// Внешние программы системы (на сервере Linux — вместо встроенных программ Mac: sips, textutil, say).
// Найти программу в PATH и запустить её с ограничением по времени.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const EXTRA = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];

/** Путь к программе или null. */
export function findBin(name) {
  for (const d of [...(process.env.PATH || '').split(path.delimiter), ...EXTRA]) {
    if (!d) continue;
    for (const e of process.platform === 'win32' ? ['.exe', ''] : ['']) {
      const f = path.join(d, name + e);
      try { if (fs.statSync(f).isFile()) return f; } catch {}
    }
  }
  return null;
}

/** Запустить программу; результат — stdout (Buffer при encoding: 'buffer'). */
export function execBin(bin, args, o = {}) {
  return new Promise((res, rej) => execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 120000, windowsHide: true, ...o }, (e, out, err) => {
    if (e) { e.message = `${path.basename(bin)}: ${String(err || e.message).slice(-300).trim()}`; rej(e); } else res(out);
  }));
}
