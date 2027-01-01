// Ночная копия (tools/linux/backup.sh): файл изменился во время копирования — пробуем ещё раз, а не остаёмся без копии.
// Архиватор подменяем: на Mac и Linux он разный, а нам важно, что скрипт делает с его ответом.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const skip = process.platform === 'win32' ? 'скрипт для Linux' : false;
/** codes — чем архиватор отвечает по очереди; badList — готовый архив не читается. */
function backup(codes, { badList = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-backup-')), bin = path.join(dir, 'bin'), out = path.join(dir, 'out'), data = path.join(dir, 'data');
  for (const d of [bin, out, data]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(data, 'config.json'), '{}');
  const db = new DatabaseSync(path.join(data, 'wakil.db')); db.exec('CREATE TABLE t (x)'); db.close();
  fs.writeFileSync(path.join(out, 'wakil-2020-01-01_0330.tar.gz'), 'старая');
  fs.writeFileSync(path.join(dir, 'codes'), codes.join('\n') + '\n');
  fs.writeFileSync(path.join(bin, 'tar'), `#!/bin/bash
if [ "$1" = "-tzf" ]; then exit ${badList ? 1 : 0}; fi
echo x >> "${dir}/calls"; n=$(wc -l < "${dir}/calls"); echo "архив $((n))" > "$2"
exit "$(sed -n "$((n))p" "${dir}/codes")"
`, { mode: 0o755 });
  const r = spawnSync('bash', ['tools/linux/backup.sh'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WAKIL_DATA: data, WAKIL_BACKUP_DIR: out, WAKIL_BACKUP_KEEP: '1', WAKIL_BACKUP_PAUSE: '0', WAKIL_BACKUP_REMOTE: '' } });
  const files = fs.readdirSync(out), made = files.find((f) => f.endsWith('.tar.gz') && !f.includes('2020')), calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').length;
  const res = { code: r.status, text: r.stdout, files, calls, made: made ? fs.readFileSync(path.join(out, made), 'utf8').trim() : '' };
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

test('копия: файл менялся во время копирования — вторая попытка', { skip }, () => {
  const ok = backup([0]);
  assert.equal(ok.code, 0); assert.equal(ok.calls, 1); assert.deepEqual(ok.files.length, 1, 'старая копия уходит, когда новая готова');
  const r = backup([1, 0]);
  assert.equal(r.code, 0, r.text); assert.equal(r.calls, 2); assert.equal(r.made, 'архив 2'); assert.match(r.text, /пробую ещё раз/);
});
test('копия: файлы меняются все три раза — копия всё равно есть, и об этом сказано', { skip }, () => {
  const r = backup([1, 1, 1]);
  assert.equal(r.code, 0, r.text); assert.equal(r.calls, 3); assert.equal(r.made, 'архив 3'); assert.match(r.text, /менялась все три раза/);
});
test('копия: настоящая ошибка — копии нет, прежние целы, обломков нет', { skip }, () => {
  for (const r of [backup([2]), backup([1, 2]), backup([0], { badList: true })]) {
    assert.notEqual(r.code, 0); assert.match(r.text, /Копия не сделана/); assert.deepEqual(r.files, ['wakil-2020-01-01_0330.tar.gz']);
  }
});
