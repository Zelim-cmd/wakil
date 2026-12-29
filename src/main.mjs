// Вакиль — запуск: база, каналы, панель, расписание (разбор дня, недельный отчёт).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error(`\nНужен Node.js версии 22.13 или новее (сейчас ${process.versions.node}).\nСкачайте «LTS» с https://nodejs.org и запустите снова.\n`);
  process.exit(1);
}

const { loadConfig, config, onConfigChange, paths, log } = await import('./config.mjs');
const { openDb, closeDb, kvGet, kvSet } = await import('./db.mjs');
const { ensureKnowledge } = await import('./knowledge.mjs');
const hub = await import('./channels/hub.mjs');
const { handleInbound } = await import('./agent.mjs');
const { startServers } = await import('./web.mjs');
const { dailyReview } = await import('./learning.mjs');
const { weeklyRestudy } = await import('./study.mjs');
const { summaryText } = await import('./analytics.mjs');
const { notifyOwner } = await import('./notify.mjs');
const { waCloudAdapter, instagramAdapter, refreshInstagramToken } = await import('./channels/meta.mjs');
const tunnel = await import('./tunnel.mjs');
const telegram = await import('./telegram.mjs');
const { preloadVoice } = await import('./voice.mjs');
const { resumeDocuments } = await import('./documents.mjs');
const { resumeProposals } = await import('./behavior.mjs');
const { brokerTick } = await import('./broker.mjs');
const { careTick } = await import('./care.mjs');
const { aiList } = await import('./ai/providers.mjs');
// Студия (ролики для Instagram): если что-то в ней сломается, Вакиль всё равно отвечает клиентам
let studio = null, studioBot = null;
try { studio = await import('./studio/index.mjs'); studioBot = await import('./studio/bot.mjs'); } catch (e) { console.error('Студия не загрузилась:', e); }
// Telegram-канал с отелями: тоже отдельно от ответов клиентам
let channel = null;
try { channel = await import('./tgchannel/bot.mjs'); } catch (e) { console.error('Канал не загрузился:', e); }

loadConfig();
openDb(paths.db);
ensureKnowledge();

// ---------- каналы ----------
hub.onInbound(handleInbound);
const testId = () => 'bot' + Date.now() + Math.random().toString(36).slice(2, 6);
hub.register('test', { send: async () => ({ ok: true, extId: testId() }), sendFile: async () => ({ ok: true, extId: testId() }), status: () => ({ state: 'connected' }) });
hub.register('wacloud', waCloudAdapter);
hub.register('instagram', instagramAdapter);

let waqr = null;
async function syncWaQr() {
  const want = !!config().channels.waQr.enabled;
  if (want && !waqr) {
    try {
      waqr = await import('./channels/wa-qr.mjs');
      hub.register('waqr', waqr.adapter);
      await waqr.start();
    } catch (e) { log('WhatsApp (QR) не запустился:', e); }
  } else if (want && waqr && waqr.adapter.status().state === 'off') {
    hub.register('waqr', waqr.adapter);
    await waqr.start().catch((e) => log('WhatsApp (QR):', e));
  } else if (!want && waqr) {
    await waqr.stop();
  }
}
await syncWaQr();

// личный Telegram владельца — читать группы и чаты поставщиков (только если владелец его подключил)
let tgUser = null;
async function syncTgUser() {
  const c = config().telegramUser || {};
  if (!c.apiId || !c.apiHash) { if (tgUser) await tgUser.stop(); return; }
  try {
    tgUser = tgUser || await import('./channels/tg-user.mjs');
    hub.register('tguser', tgUser.adapter);
    const st = tgUser.status().state;
    if (st === 'off' || st === 'need_login' || st === 'error') await tgUser.start();
  } catch (e) { log('Telegram (аккаунт):', e.message); }
}
await syncTgUser();
onConfigChange(() => { syncWaQr(); syncTgUser(); tunnel.syncTunnel(); telegram.syncTelegram().catch((e) => log('Telegram:', e)); studioBot?.syncStudioBot().catch((e) => log('Студия:', e)); channel?.syncChannelBot().catch((e) => log('Канал:', e)); });
if (!config().channels.waQr.enabled) {
  // чтобы панель показывала «выключен», даже пока модуль не загружен
  hub.register('waqr', { send: async () => ({ ok: false, error: 'WhatsApp (QR) выключен' }), status: () => ({ state: 'off' }) });
}

startServers();
tunnel.syncTunnel();
telegram.syncTelegram().catch((e) => log('Telegram:', e));
try { studio?.recoverStudio(); } catch (e) { log('Студия:', e); }
studioBot?.syncStudioBot().catch((e) => log('Студия:', e));
channel?.syncChannelBot().then(() => channel.recoverChannel()).catch((e) => log('Канал:', e));
// модель распознавания голосовых загружаем заранее, чтобы первое голосовое клиента не ждало
setTimeout(preloadVoice, 5000);
// документы, которые не успели разобрать до перезапуска, — дочитываем
setTimeout(resumeDocuments, 8000);
setTimeout(resumeProposals, 9000);

// ---------- Mac не засыпает, пока Вакиль работает (иначе бот не ответит) ----------
if (process.platform === 'darwin' && config().panel.preventSleep) {
  try { spawn('caffeinate', ['-is', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref(); } catch {}
}

// ---------- расписание ----------
function localNow() {
  const tz = config().business.timezone || 'Asia/Riyadh';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, weekday: p.weekday };
}
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const t = localNow();
    const sch = config().schedule;
    if (t.hour === Number(sch.reviewHour ?? 23) && kvGet('review_day') !== t.day) {
      kvSet('review_day', t.day);
      log('Ежедневный разбор…');
      const r = await dailyReview();
      log('Разбор:', r.ok ? (r.skipped ? 'переписки не было' : `предложено уроков: ${r.proposals}`) : r.message);
      // раз в неделю — доизучить, как владелец отвечал сам, и уточнить его стиль
      await weeklyRestudy();
    }
    if (sch.weeklyReport && t.weekday === 'Mon' && t.hour === 9 && kvGet('weekly_day') !== t.day) {
      kvSet('weekly_day', t.day);
      await notifyOwner('report', `📊 Неделя в цифрах\n${summaryText(7)}`);
    }
    await refreshInstagramToken();
    // заявки поставщикам: сводка владельцу, когда вышло время
    await brokerTick();
    // клиенты, которые ждут: повтор ответа, черновики владельцу, напоминания
    await careTick();
    // Студия: публикация по расписанию, статистика роликов, уборка
    if (studio && config().studio?.enabled !== false) await studio.studioTick();
    // временные файлы ИИ старше суток
    try {
      for (const f of fs.readdirSync(paths.aiWork)) {
        const p = path.join(paths.aiWork, f);
        if (Date.now() - fs.statSync(p).mtimeMs > 86400000) fs.rmSync(p, { force: true, recursive: true });
      }
    } catch {}
  } catch (e) { log('Расписание:', e); } finally { ticking = false; }
}
// канал с отелями: свои часы, чтобы долгая работа над постами не задерживала клиентов
if (channel) setInterval(() => channel.tickChannel().catch((e) => log('Канал:', e)), 60000);
setInterval(tick, 60000);
setTimeout(tick, 15000);

// ---------- аккуратное завершение ----------
async function shutdown() {
  log('Вакиль останавливается…');
  try { await waqr?.stop(); } catch {}
  try { await tgUser?.stop(); } catch {}
  try { tunnel.stop(); } catch {}
  try { telegram.stopTelegram(); } catch {}
  try { studioBot?.stopStudioBot(); } catch {}
  try { channel?.stopChannelBot(); } catch {}
  try { closeDb(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => log('Необработанная ошибка:', e));

const c = config();
log(`Вакиль запущен. ИИ: ${aiList().filter((e) => e.enabled).map((e) => e.name).join(' → ') || 'не подключён'}. Панель: http://localhost:${c.panel.port}`);
