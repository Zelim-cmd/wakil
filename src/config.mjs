// Настройки Вакиля: data/config.json. Всё, что владелец меняет в панели «Настройки» и «Подключения».
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { studioDefaults } from './studio/defaults.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.resolve(process.env.WAKIL_DATA || path.join(ROOT, 'data'));
export const paths = {
  config: path.join(DATA, 'config.json'),
  db: path.join(DATA, 'wakil.db'),
  knowledge: path.join(DATA, 'knowledge'),
  media: path.join(DATA, 'media'),
  waAuth: path.join(DATA, 'whatsapp-auth'),
  aiWork: path.join(DATA, 'ai-work'),
  models: path.join(DATA, 'models'),
  docs: path.join(DATA, 'documents'),
  studio: path.join(DATA, 'studio'),
  log: path.join(DATA, 'wakil.log'),
};

const rand = () => crypto.randomBytes(12).toString('hex');

// Правила подбора — владелец меняет их в панели «Поставщики» (бот учится и по урокам).
export const BROKER_CLIENT_RULES = `• Для Мекки сразу отправляй актуальный клиентский прайс на нужный период, если он есть среди документов для клиентов.
• Уточняй только недостающее: город и название отеля (если клиент уже выбрал), даты заезда и выезда, сколько гостей и номеров, тип номера, питание (с завтраком или без; если нужны ифтар или сухур — отметь это), гражданство гостей.
• На Рамадан 2027 принимаем заявки только по Мекке.
• По Медине готового прайса нет — принимай индивидуальную заявку. Если клиент не выбрал отель, уточни: нужна пешая доступность до Пророческой мечети или подойдёт отель дальше от центра с автобусом. Если хочет пешком — спроси, какое расстояние ему подходит.`;
export const BROKER_SUPPLIER_RULES = `• Работаем только с компаниями, которые принимают оплату в саудовских риялах на счёт компании. Предложения частников и оплату на личный счёт исключай.
• По каждому отелю уточняй: примерное расстояние до Заповедной мечети (Мекка) или Пророческой мечети (Медина) в метрах или километрах и есть ли бесплатный автобус до мечети и обратно.
• Уточняй наличие и полную закупочную цену за весь период в SAR.
• Если есть более выгодное сопоставимое предложение (те же даты, тип номера и питание), можно попросить скидку и сослаться на реальную цену.`;

export function defaults() {
  return {
    business: {
      name: '',                 // название компании, как его называть клиентам
      agentName: 'Вакиль',      // как бот представляется
      ownerName: '',
      ownerPhone: '',           // личный номер владельца (для уведомлений и команд), только цифры с кодом страны
      about: '',                // пара строк о компании
      currency: 'SAR',
      timezone: 'Asia/Riyadh',
      workHours: '',            // например: «ежедневно 9:00–23:00 по Мекке»
      weekend: [4, 5],          // выходные ночи: четверг и пятница (0 — воскресенье)
      // Рамадан: первые 20 ночей считаем по ночам, последние 10 (lastFrom — to) — пакетом
      ramadan: { from: '2027-02-08', lastFrom: '2027-02-27', to: '2027-03-09' },
      rates: { rub: 0, usdt: 0, at: 0 },   // курс владельца: 1 риял = rub ₽; 1 USDT = usdt риялов; at — когда поставлен
      requisites: [],           // реквизиты [{ name, text }]: ИИ их не видит, клиенту уходят только по кнопке владельца
    },
    behavior: {
      botEnabled: false,        // для новых установок выключен: включите, когда проверите ответы в пробном чате
      testPhones: '',           // номера для проверки (через запятую): им отвечает новый бот, даже когда ответы клиентам выключены
      rollout: 'testers',       // кому отвечает новый бот (src/persona.mjs): testers — только номерам для проверки; all — всем клиентам
      pricing: 'list',          // list — называть цены из прайса, если он свежий; owner — цены называет только человек
      debounceSec: 10,          // ждать столько секунд после последнего сообщения клиента (клиенты пишут несколькими сообщениями)
      ownerPauseHours: 12,      // владелец ответил сам — столько часов чат ведёт он; замолчал на care.draftAfterMin минут — бот отвечает сам
      duties: {},               // «Кто решает» (src/duties.mjs): тема → self (бот сам) | ask (спрашивает владельца) | owner (передаёт владельцу)
      groupFrom: 10,            // со скольких человек это группа
      analyzeMinutes: 30,       // чат ведёт владелец — разобрать переписку для аналитики, когда разговор утихнет на столько минут
      analyzeGapHours: 3,       // и не чаще раза в столько часов на один чат (экономия лимита ИИ)
      detectSuppliers: true,    // ИИ замечает, что пишет поставщик, а не клиент: бот замолкает и спрашивает владельца
      answerOldHours: 12,       // отвечать на сообщения, пришедшие пока компьютер был выключен, не старше стольких часов
      maxReplyChars: 1200,
      humanDelay: true,         // «печатает…» и небольшая пауза перед ответом
      fallbackText: 'Спасибо за сообщение! Менеджер ответит вам в ближайшее время.',
      waitForStudy: true,       // пока бот изучает переписку владельца — не отвечать клиентам (не дольше 30 минут)
      style: 'Вежливо, тепло и коротко, как опытный менеджер. Без канцелярита. Уважительно к паломникам.',
    },
    // Характер бота — страница «Поведение бота» в панели (src/persona.mjs)
    persona: {
      ownerName: 'Муслим',      // чей помощник: «Муслим проверит и ответит вам лично»
      length: 'short',          // short | normal | detailed
      emoji: 'few',             // none | few | many
      insha: 'rare',            // «ин ша Аллах»: never | rare (только обещание или надежда) | free
      address: 'mirror',        // «брат», «сестра»: never | mirror (если так обращается клиент) | often
      questions: 2,             // не больше вопросов за раз
      maxParts: 2,              // не больше сообщений подряд
      pace: 'human',            // fast | human (20–60 секунд) | slow (1–3 минуты)
      banned: '',               // слова и фразы, которые бот не пишет (через запятую или с новой строки)
      wishes: '',               // пожелания своими словами
      // шаблон при оформлении: бот просит только недостающие строки
      form: 'Отель:\nЗаезд:\nВыезд:\nВзрослых:\nДетей и их возраст:\nНомера (сколько и какие):\nПитание:',
    },
    // Забота о клиентах, которые ждут (src/care.mjs)
    care: {
      draftAfterMin: 15,        // вы ведёте чат и молчите столько минут — бот отвечает клиенту сам
      remindAfterMin: 30,       // бот ждёт вас (вопрос или «ответит лично»), а ответа нет — одно напоминание
      digestHours: [10, 21],    // список «Ждут вашего ответа»
      followupHours: 24,        // клиент получил варианты и замолчал — черновик мягкого напоминания (0 — не предлагать)
      followupPerDay: 8,
    },
    ai: {
      provider: 'claude-code',  // claude-code | codex | anthropic | openai | gemini | openrouter | deepseek | custom
      model: 'sonnet',          // для ответов клиентам
      smartModel: 'opus',       // для ежедневного разбора и аналитики
      apiKey: '',
      baseUrl: '',
      claudePath: '',           // путь к claude, если его не видно (обычно не нужен)
      codexPath: '',
      concurrency: 2,
      // Несколько ИИ по порядку (панель «Подключения → ИИ»). Пусто — один ИИ из полей выше.
      // { id, type: ключ из PRESETS, name, model, smartModel, apiKey, baseUrl, effort, clients: можно ли переписку клиентов, enabled }
      list: [],
    },
    channels: {
      waQr: { enabled: false },
      waCloud: { enabled: false, phoneNumberId: '', token: '', appSecret: '', verifyToken: rand(), apiVersion: 'v23.0' },
      instagram: { enabled: false, igUserId: '', token: '', appSecret: '', verifyToken: rand(), apiVersion: 'v23.0', tokenRefreshedAt: 0 },
    },
    // Посредник между клиентом и поставщиками номеров (src/broker.mjs): бот собирает заявку, спрашивает поставщиков
    // на арабском и передаёт предложения владельцу. Наценку и итоговую цену называет только владелец.
    broker: {
      enabled: true,
      paused: false,            // стоп для поставщиков: бот не предлагает черновиков (ответы клиентам — отдельно, behavior.botEnabled)
      supplierSend: 'approve',  // approve — бот сам не пишет, присылает владельцу черновик с кнопкой «Отправить»; auto — пишет сам в личку
      summaryMinutes: 60,       // через столько минут после запроса поставщикам — сводка предложений владельцу
      supplierDebounceSec: 120, // ждать, пока поставщик допишет (пишут по несколько коротких сообщений)
      groupDebounceSec: 120,    // в группах поставщиков — копить сообщения столько секунд (одна проверка ИИ на пачку)
      groupMaxWaitMin: 10,      // но не дольше стольких минут, даже если в группе пишут без перерыва
      maxDmPerHour: 10,         // не больше стольких сообщений поставщикам за час, даже по кнопке (чтобы Telegram не ограничил аккаунт)
      dealDigestHours: [9, 19], // сводка акций из групп — в эти часы (по часовому поясу компании)
      dealCities: ['makkah', 'madinah'],
      dealDigestTop: 5,         // сколько лучших акций показывать в сводке
      clientRules: BROKER_CLIENT_RULES,
      supplierRules: BROKER_SUPPLIER_RULES,
    },
    telegramUser: { apiId: '', apiHash: '', phone: '' },   // личный аккаунт Telegram владельца — читать группы поставщиков
    notify: { whatsappOwner: false },   // дублировать уведомления на личный WhatsApp (с номера бота)
    telegram: { token: '', ownerChatId: '', ownerName: '', botUsername: '', bindCode: crypto.randomBytes(5).toString('hex') },
    // Telegram-канал с отелями (src/tgchannel/): свой бот, посты без цен и призывов, выходят только после одобрения владельца
    tgChannel: {
      token: '', botUsername: '', ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex'),
      people: [],                            // кого владелец пригласил в бота: { id, name, username }. Права такие же, как у владельца
      chatId: '', title: '', username: '',   // сам канал: заполняется, когда владелец подключил его кнопкой
      name: 'Отели Харамейн',                // имя на обложке, пока канал не подключён
      paused: false,                         // «Стоп»: ничего не публикуем
      days: [1, 3, 5, 0], time: '20:00',     // дни и время выхода (0 — воскресенье), по Москве
      autoBatch: true, batchDay: 6, batchHour: 12,   // раз в неделю сам присылает пачку: суббота, 12:00 по Москве
      whatsapp: '', telegram: '',            // кнопки под постом: номер WhatsApp и имя в Telegram
      rich: true,                            // «богатые сообщения» Telegram: заголовки, таблица, списки; false — фото с подписью
      voice: '', rules: '', facts: '',       // манера письма, правила владельца, проверенные факты для «Вопросов»
      reelVoice: { provider: '', gemini: { voice: '' } },   // кто читает ролики; пусто — ещё не выбрали на слух, читает первый голос Gemini
    },
    voice: { engine: 'local', model: 'onnx-community/whisper-small', apiKey: '', cloudModel: 'gemini-3.5-flash-lite', ownerVoices: true,
      languages: ['ru', 'ar', 'en', 'tr', 'kk', 'uz', 'ky', 'tt', 'az', 'tg', 'fr', 'de', 'id', 'ms', 'ur', 'fa', 'uk'] },
    panel: { port: 8790, webhookPort: 8791, allowLan: false, password: '', preventSleep: true, publicUrl: '', autoTunnel: true },
    schedule: { reviewHour: 23, weeklyReport: true },
    study: { months: 12, maxChars: 300000, importHistory: true, weekly: true },
    // Студия: ролики для Instagram из ваших видео и фото (src/studio/)
    studio: { ...studioDefaults(), telegram: { ...studioDefaults().telegram, bindCode: crypto.randomBytes(5).toString('hex') } },
  };
}

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = base && typeof base[k] === 'object' && base[k] && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

let current = null;
const listeners = new Set();

export function loadConfig() {
  fs.mkdirSync(DATA, { recursive: true });
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(paths.config, 'utf8')); } catch {}
  current = merge(defaults(), saved);
  if (!fs.existsSync(paths.config)) saveConfig(current);
  return current;
}

export function config() { return current || loadConfig(); }

export function saveConfig(next) {
  current = next;
  const tmp = paths.config + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, paths.config);
  for (const fn of listeners) { try { fn(next); } catch {} }
}

/** Изменить часть настроек: patch({ behavior: { debounceSec: 5 } }). */
export function patchConfig(patch) { saveConfig(merge(config(), patch)); return config(); }
export function onConfigChange(fn) { listeners.add(fn); }

// Секреты в панель не отдаём: только «задан / не задан» и последние 4 знака.
const SECRET = /^(token|apiKey|appSecret|password|apiHash)$/;
export function publicConfig(c = config()) {
  const walk = (o) => {
    if (Array.isArray(o)) return o.map(walk);
    if (!o || typeof o !== 'object') return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (SECRET.test(k)) out[k] = v ? '••••' + String(v).slice(-4) : '';
      else out[k] = walk(v);
    }
    return out;
  };
  return walk(c);
}
/** Обратное: значения «••••1234» из панели означают «оставить как было». */
export function stripMasked(patch) {
  const walk = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (SECRET.test(k) && typeof v === 'string' && v.startsWith('••••')) continue;
      out[k] = walk(v);
    }
    return out;
  };
  return walk(patch);
}

export function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  try { fs.appendFileSync(paths.log, line + '\n'); } catch {}
}
