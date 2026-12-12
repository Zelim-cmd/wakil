// Задать пароль панели из командной строки (нужно на сервере: без пароля панель из интернета не откроется).
//   node tools/panel-password.mjs            — спросит пароль
//   node tools/panel-password.mjs --random   — придумает надёжный и покажет его
// Вакиль на это время должен быть остановлен (иначе он перезапишет настройки своими): на сервере
//   sudo systemctl stop wakil && node tools/panel-password.mjs && sudo systemctl start wakil
import crypto from 'node:crypto';
import net from 'node:net';
import readline from 'node:readline';

const { loadConfig, config, patchConfig, paths } = await import('../src/config.mjs');
loadConfig();

const running = await new Promise((r) => {
  const s = net.connect(config().panel.port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); r(true); });
  s.once('error', () => r(false));
});
if (running) {
  console.error('Вакиль сейчас запущен. Сначала остановите его: sudo systemctl stop wakil\nПотом снова: node tools/panel-password.mjs, и запустите: sudo systemctl start wakil');
  process.exit(1);
}

let pw = '';
if (process.argv.includes('--random')) {
  pw = crypto.randomBytes(12).toString('base64url');
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  pw = await new Promise((r) => rl.question('Новый пароль панели (не короче 10 знаков): ', (a) => { rl.close(); r(a.trim()); }));
}
if (pw.length < 10) { console.error('Слишком короткий пароль: нужно не меньше 10 знаков.'); process.exit(1); }
patchConfig({ panel: { password: pw } });
console.log(process.argv.includes('--random') ? `Пароль панели: ${pw}\nЗапишите его.` : 'Пароль панели сохранён.');
console.log(`(настройки: ${paths.config})`);
