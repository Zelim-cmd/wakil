// База данных — один файл data/wakil.db (SQLite, встроен в Node, ничего ставить не нужно).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

let db = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL,              -- waqr | wacloud | instagram | test
  chat_id TEXT NOT NULL,
  name TEXT DEFAULT '', phone TEXT DEFAULT '', username TEXT DEFAULT '', lang TEXT DEFAULT '',
  created_at INTEGER NOT NULL, last_at INTEGER, last_in_at INTEGER, last_out_at INTEGER,
  stage TEXT DEFAULT 'new',           -- new | consulting | offer | deciding | booking | paid | lost
  mode TEXT DEFAULT 'bot',            -- bot (отвечает сам) | draft (черновик владельцу) | owner (молчит)
  paused_until INTEGER DEFAULT 0,     -- владелец ответил сам — бот молчит до этого времени
  attention INTEGER DEFAULT 0, attention_reason TEXT DEFAULT '',
  facts TEXT DEFAULT '{}', summary TEXT DEFAULT '', notes TEXT DEFAULT '', lost_reason TEXT DEFAULT '',
  fallback_at INTEGER DEFAULT 0,
  imported INTEGER DEFAULT 0,         -- 1 = чат из прошлой переписки (архив): бот на него не отвечал, в аналитику не входит
  UNIQUE(channel, chat_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL,
  dir TEXT NOT NULL,                  -- in | out
  author TEXT NOT NULL,               -- client | bot | owner | auto (автоприветствие WhatsApp) | system
  text TEXT DEFAULT '',
  media_kind TEXT DEFAULT '', media_path TEXT DEFAULT '',
  at INTEGER NOT NULL,
  ext_id TEXT,
  corrected TEXT DEFAULT '',          -- как надо было ответить (исправление владельца)
  UNIQUE(contact_id, ext_id)
);
CREATE INDEX IF NOT EXISTS messages_contact ON messages(contact_id, at);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  status TEXT DEFAULT 'open',         -- open | booked | lost | closed
  city TEXT DEFAULT '', hotels TEXT DEFAULT '[]',
  check_in TEXT DEFAULT '', check_out TEXT DEFAULT '', nights INTEGER, guests INTEGER, rooms INTEGER,
  room_type TEXT DEFAULT '', meals TEXT DEFAULT '', budget REAL, currency TEXT DEFAULT '', trip_type TEXT DEFAULT '',
  notes TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS interests (
  id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL, hotel TEXT NOT NULL, city TEXT DEFAULT '', at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stage_log (
  id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL, stage TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hotels (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, city TEXT DEFAULT '', stars INTEGER, distance TEXT DEFAULT '', area TEXT DEFAULT '',
  description TEXT DEFAULT '', prices TEXT DEFAULT '', prices_until TEXT DEFAULT '',
  private_note TEXT DEFAULT '', active INTEGER DEFAULT 1, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER, hotel TEXT DEFAULT '', city TEXT DEFAULT '',
  check_in TEXT DEFAULT '', check_out TEXT DEFAULT '', nights INTEGER, guests INTEGER, rooms INTEGER, room_type TEXT DEFAULT '',
  total REAL DEFAULT 0, currency TEXT DEFAULT '', commission REAL DEFAULT 0,
  status TEXT DEFAULT 'pending',      -- pending | confirmed | completed | cancelled
  created_at INTEGER NOT NULL, note TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  booking_id INTEGER, contact_id INTEGER,
  amount REAL DEFAULT 0, currency TEXT DEFAULT '', method TEXT DEFAULT '',
  at INTEGER NOT NULL,
  status TEXT DEFAULT 'claimed',      -- claimed (клиент сказал, что оплатил) | confirmed | rejected
  note TEXT DEFAULT '', media_path TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY,
  kind TEXT DEFAULT 'rule',           -- rule | example | faq
  text TEXT NOT NULL, why TEXT DEFAULT '',
  source TEXT DEFAULT 'owner',        -- owner | correction | review | teach
  status TEXT DEFAULT 'active',       -- active | proposed | rejected | archived (вошёл в единую инструкцию)
  created_at INTEGER NOT NULL, contact_id INTEGER
);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY, contact_id INTEGER, text TEXT NOT NULL, at INTEGER NOT NULL,
  status TEXT DEFAULT 'open', answer TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS proposals (           -- «научить бота»: как он понял слова владельца; действует только после «Применить» (src/behavior.mjs)
  id INTEGER PRIMARY KEY, words TEXT DEFAULT '', understood TEXT DEFAULT '',
  changes TEXT DEFAULT '{}', examples TEXT DEFAULT '[]', undo TEXT DEFAULT 'null',
  status TEXT DEFAULT 'preparing',                -- preparing (готовит примеры) | pending (ждёт кнопки) | applied | skipped
  source TEXT DEFAULT 'panel', message_id INTEGER, tg_msg INTEGER, created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS hotel_updates (       -- изменения карточек отелей из прайса или слов владельца: «было — стало», ждут «Верно» (src/prices.mjs)
  id INTEGER PRIMARY KEY, batch TEXT NOT NULL, source TEXT DEFAULT '', document_id INTEGER,
  hotel_id INTEGER, name TEXT NOT NULL, was TEXT DEFAULT '{}', now TEXT DEFAULT '{}', problem TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',                  -- pending | applied | skipped
  created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS hotel_updates_b ON hotel_updates(batch, status);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, contact_id INTEGER, data TEXT DEFAULT '{}', seen INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, purpose TEXT, provider TEXT, model TEXT, ms INTEGER, ok INTEGER, error TEXT DEFAULT ''
);
-- расход бесплатных лимитов ИИ по ключу (Gemini и др.): запросы за сутки по каждой модели; сутки — как считает сервис
CREATE TABLE IF NOT EXISTS ai_quota (
  ai_id TEXT NOT NULL, model TEXT NOT NULL, day TEXT NOT NULL,
  requests INTEGER DEFAULT 0, tokens INTEGER DEFAULT 0,
  limit_hit_at INTEGER DEFAULT 0,     -- сервис ответил «лимит исчерпан»
  limit_rpd INTEGER DEFAULT 0,        -- лимит в сутки, если сервис его назвал в ошибке
  PRIMARY KEY (ai_id, model, day)
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS documents (            -- документы для обучения: прайсы, условия, инструкции
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, file TEXT DEFAULT '', size INTEGER DEFAULT 0, sha TEXT DEFAULT '',
  via TEXT DEFAULT 'panel', note TEXT DEFAULT '',
  status TEXT DEFAULT 'reading',                  -- reading | done | error
  title TEXT DEFAULT '', summary TEXT DEFAULT '', knowledge_file TEXT DEFAULT '', result TEXT DEFAULT '{}', error TEXT DEFAULT '',
  created_at INTEGER NOT NULL, done_at INTEGER
);
CREATE TABLE IF NOT EXISTS suppliers (            -- поставщики номеров: чаты и группы WhatsApp и Telegram, которые отметил владелец
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL,                          -- waqr | tguser | test
  chat_id TEXT NOT NULL,
  name TEXT DEFAULT '', is_group INTEGER DEFAULT 0,
  send_requests INTEGER DEFAULT 1,                -- слать сюда запросы по заявкам клиентов
  via_group INTEGER,                              -- личка с участником группы-поставщика (бот написал ему сам)
  active INTEGER DEFAULT 1, note TEXT DEFAULT '', created_at INTEGER NOT NULL, last_at INTEGER,
  UNIQUE(channel, chat_id)
);
CREATE TABLE IF NOT EXISTS supplier_messages (
  id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL,
  dir TEXT NOT NULL,                              -- in | out
  author TEXT DEFAULT 'supplier',                 -- supplier | bot | owner
  sender_id TEXT DEFAULT '', sender_name TEXT DEFAULT '',
  text TEXT DEFAULT '', link TEXT DEFAULT '', at INTEGER NOT NULL, ext_id TEXT, handled INTEGER DEFAULT 0,
  UNIQUE(supplier_id, ext_id)
);
CREATE INDEX IF NOT EXISTS supplier_messages_s ON supplier_messages(supplier_id, at);
CREATE TABLE IF NOT EXISTS supplier_drafts (     -- черновики сообщений поставщикам: уходят только по кнопке владельца
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL, chat_id TEXT NOT NULL, name TEXT DEFAULT '',
  supplier_id INTEGER,                            -- кому, если он уже в поставщиках
  via_group INTEGER,                              -- личка с участником этой группы-поставщика
  text TEXT NOT NULL, about TEXT DEFAULT '',      -- что написать (по-арабски) и коротко по-русски, зачем
  link TEXT DEFAULT '',                           -- объявление, о котором речь
  status TEXT DEFAULT 'pending',                  -- pending | sent | skipped | expired | failed
  note TEXT DEFAULT '', tg_msg INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS supplier_drafts_chat ON supplier_drafts(channel, chat_id, status);
CREATE TABLE IF NOT EXISTS client_drafts (       -- черновики ответов клиентам: владелец ведёт чат сам или выбрал «Черновик мне»; уходят по его кнопке
  id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL,
  kind TEXT DEFAULT 'reply',                      -- reply | followup (мягкое напоминание, если клиент замолчал)
  text TEXT NOT NULL, about TEXT DEFAULT '',
  last_in_id INTEGER DEFAULT 0,                   -- на какое сообщение клиента отвечаем
  status TEXT DEFAULT 'pending',                  -- pending | sent | skipped | expired | failed
  note TEXT DEFAULT '', tg_msg INTEGER, created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS client_drafts_c ON client_drafts(contact_id, status);
CREATE TABLE IF NOT EXISTS hotel_media (          -- фото и видео отелей, которые бот отправляет клиентам
  id INTEGER PRIMARY KEY, hotel_id INTEGER NOT NULL, kind TEXT DEFAULT 'image', path TEXT NOT NULL,
  sha TEXT DEFAULT '', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hotel_media_h ON hotel_media(hotel_id);
CREATE TABLE IF NOT EXISTS tg_posts (             -- посты Telegram-канала: выходят только после «Одобрить» владельца
  id INTEGER PRIMARY KEY, rubric TEXT NOT NULL,   -- honest | who | road | season | own (из материала владельца)
  hotel_ids TEXT DEFAULT '[]', title TEXT NOT NULL, text TEXT NOT NULL,
  cover_title TEXT DEFAULT '', rows TEXT DEFAULT '[]',    -- что написано на обложке
  photo TEXT DEFAULT '', cover TEXT DEFAULT '', cover_photo TEXT DEFAULT '',   -- фото от владельца; готовая обложка; какое фото на ней
  words TEXT DEFAULT '[]', questions TEXT DEFAULT '[]',   -- что просил владелец; чего ИИ не нашёл в фактах
  status TEXT DEFAULT 'pending',                  -- pending | approved | publishing | published | skipped
  slot INTEGER, reminded INTEGER DEFAULT 0, error TEXT DEFAULT '',             -- когда выйдет; почему не вышел
  chat_id TEXT DEFAULT '', message_id INTEGER, link TEXT DEFAULT '',
  created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS tg_posts_s ON tg_posts(status, slot);
CREATE TABLE IF NOT EXISTS sourcings (            -- запрос поставщикам по заявке клиента
  id INTEGER PRIMARY KEY, contact_id INTEGER NOT NULL, request_id INTEGER,
  status TEXT DEFAULT 'open',                     -- draft (ждёт «да» владельца) | open (собираем предложения) | summarized (сводка у владельца) | closed
  city TEXT DEFAULT '', params TEXT DEFAULT '{}', text_ar TEXT DEFAULT '', sent_to TEXT DEFAULT '[]',
  created_at INTEGER NOT NULL, summary_at INTEGER, closed_at INTEGER
);
CREATE TABLE IF NOT EXISTS offers (               -- предложения поставщиков: по заявке (offer) или акция для статуса (deal)
  id INTEGER PRIMARY KEY, kind TEXT DEFAULT 'offer', sourcing_id INTEGER, supplier_id INTEGER,
  company TEXT DEFAULT '', sender_id TEXT DEFAULT '', sender_name TEXT DEFAULT '',
  city TEXT DEFAULT '', hotel TEXT DEFAULT '', check_in TEXT DEFAULT '', check_out TEXT DEFAULT '',
  room TEXT DEFAULT '', rooms INTEGER, meals TEXT DEFAULT '', available TEXT DEFAULT 'unknown',
  price_sar REAL, price_basis TEXT DEFAULT 'unknown', total_sar REAL,
  distance TEXT DEFAULT '', free_bus TEXT DEFAULT 'unknown', company_account TEXT DEFAULT 'unknown', private INTEGER DEFAULT 0,
  link TEXT DEFAULT '', raw TEXT DEFAULT '', note TEXT DEFAULT '',
  status TEXT DEFAULT 'new',                      -- new | asking (уточняем у поставщика) | ready | sent (у владельца) | approved | rejected
  final_price TEXT DEFAULT '', status_text TEXT DEFAULT '',
  created_at INTEGER NOT NULL, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS studio_projects (      -- Студия: ролики для Instagram
  id INTEGER PRIMARY KEY,
  status TEXT DEFAULT 'draft',                    -- draft (собираем материалы) | working | ready | queued | publishing | published | error
  step TEXT DEFAULT '',                           -- что делается сейчас: «пишу сценарий», «озвучиваю», «монтирую»
  title TEXT DEFAULT '', prompt TEXT DEFAULT '', notes TEXT DEFAULT '[]', assets TEXT DEFAULT '[]',
  plan TEXT DEFAULT 'null', voice TEXT DEFAULT '{}', result TEXT DEFAULT '{}',
  video TEXT DEFAULT '', preview TEXT DEFAULT '', cover TEXT DEFAULT '', caption TEXT DEFAULT '',
  scheduled_at INTEGER, published_at INTEGER, ig_media_id TEXT DEFAULT '', permalink TEXT DEFAULT '', insights TEXT DEFAULT '{}',
  error TEXT DEFAULT '', via TEXT DEFAULT 'panel', tg_msg INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS studio_lessons (       -- уроки для роликов канала: offer (предложен, ждёт кнопки) | on (запомнен)
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL, status TEXT DEFAULT 'offer', replaces INTEGER DEFAULT 0,
  project_id INTEGER DEFAULT 0, author TEXT DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_clips (         -- склад кадров: что уже снято у каждого отеля; hotel_id = 0 — отель не назван
  id INTEGER PRIMARY KEY, hotel_id INTEGER DEFAULT 0,
  file TEXT NOT NULL, thumb TEXT DEFAULT '', kind TEXT DEFAULT 'video', name TEXT DEFAULT '',
  duration REAL DEFAULT 0, width INTEGER, height INTEGER, has_audio INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0,
  seen TEXT DEFAULT '{}', places TEXT DEFAULT '[]', print TEXT DEFAULT '',     -- что увидел ИИ; какие места; отпечаток против повторов
  used INTEGER DEFAULT 0, used_at INTEGER, author TEXT DEFAULT '', created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_clips_h ON studio_clips(hotel_id);
CREATE TABLE IF NOT EXISTS studio_ideas (         -- идеи роликов: new (ждёт кнопки) | doing (делаем) | done | no (не надо) | old (сменилась новой)
  id INTEGER PRIMARY KEY, hotel_id INTEGER NOT NULL, title TEXT NOT NULL, about TEXT DEFAULT '', clips TEXT DEFAULT '[]',
  status TEXT DEFAULT 'new', reel INTEGER DEFAULT 0, author TEXT DEFAULT '', created_at INTEGER NOT NULL, decided_at INTEGER
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // базы, созданные прошлыми версиями: добавляем новые столбцы
  ensureColumn('contacts', 'imported', 'INTEGER DEFAULT 0');
  // документы, которые бот отправляет клиентам (прайс на период и др.)
  ensureColumn('documents', 'client_send', 'INTEGER DEFAULT 0');
  ensureColumn('documents', 'period_from', "TEXT DEFAULT ''");
  ensureColumn('documents', 'period_to', "TEXT DEFAULT ''");
  ensureColumn('documents', 'city', "TEXT DEFAULT ''");
  ensureColumn('documents', 'send_hint', "TEXT DEFAULT ''");
  // кто пишет: '' — не проверяли, client — владелец подтвердил клиента, supplier? — ИИ думает, что поставщик (ждём владельца), supplier — поставщик,
  // personal? — похоже на личный разговор (ждём владельца), personal — личный чат: бот молчит
  ensureColumn('contacts', 'kind', "TEXT DEFAULT ''");
  // до какого сообщения переписка уже разобрана ИИ (чтобы не разбирать одно и то же повторно и не тратить лимит)
  ensureColumn('contacts', 'analyzed_id', 'INTEGER DEFAULT 0');
  ensureColumn('contacts', 'analyzed_at', 'INTEGER DEFAULT 0');
  // общение с клиентами: сообщение, на которое клиент отвечает; текст из файла; голосовое не разобрали
  ensureColumn('messages', 'quoted', "TEXT DEFAULT ''");
  ensureColumn('messages', 'file_name', "TEXT DEFAULT ''");
  ensureColumn('messages', 'file_text', "TEXT DEFAULT ''");
  ensureColumn('messages', 'unclear', 'INTEGER DEFAULT 0');
  // обещали ответ владельца (когда), напомнили ли ему, когда предлагали напомнить клиенту, что помнить о человеке
  ensureColumn('contacts', 'promised_at', 'INTEGER DEFAULT 0');
  ensureColumn('contacts', 'reminded_at', 'INTEGER DEFAULT 0');
  ensureColumn('contacts', 'followup_at', 'INTEGER DEFAULT 0');
  ensureColumn('contacts', 'handled_id', 'INTEGER DEFAULT 0');
  ensureColumn('contacts', 'memory', "TEXT DEFAULT ''");
  ensureColumn('hotels', 'map_url', "TEXT DEFAULT ''");
  // вопрос владельцу по ходу разговора: live = 1 — ответ владельца бот сам передаст клиенту (src/asks.mjs)
  ensureColumn('questions', 'topic', "TEXT DEFAULT ''");
  ensureColumn('questions', 'live', 'INTEGER DEFAULT 0');
  ensureColumn('questions', 'answered_at', 'INTEGER DEFAULT 0');
  ensureColumn('questions', 'reminded_at', 'INTEGER DEFAULT 0');
  ensureColumn('questions', 'passed', "TEXT DEFAULT ''");
  // «Отвечу сам»: до этого времени бот в чате сам не подхватывает разговор, только готовит черновик
  ensureColumn('contacts', 'hold_until', 'INTEGER DEFAULT 0');
  // на сколько человек «номер» из прайса; фото из прайса: ok = 0 — ждёт проверки владельца, -1 — не подошло
  ensureColumn('hotels', 'room_size', "TEXT DEFAULT ''");
  // факты для постов в канале: клиентскому боту не показываем
  ensureColumn('hotels', 'channel_facts', "TEXT DEFAULT ''");
  ensureColumn('hotel_media', 'ok', 'INTEGER DEFAULT 1');
  // пост из материала владельца (rubric = own): что прислали, что из этого прочитали, что показать
  ensureColumn('tg_posts', 'material', "TEXT DEFAULT ''");
  ensureColumn('tg_posts', 'author', "TEXT DEFAULT ''");      // кто готовил: номер человека в Telegram; пусто — владелец
  // ролик для канала: target = 'channel' (в Instagram такой не уходит никогда), к какому посту, кто готовит, что просил владелец
  ensureColumn('studio_projects', 'target', "TEXT DEFAULT 'instagram'");
  ensureColumn('studio_projects', 'post_id', 'INTEGER DEFAULT 0');
  ensureColumn('studio_projects', 'author', "TEXT DEFAULT ''");
  ensureColumn('studio_projects', 'brief', "TEXT DEFAULT '{}'");
  // поставщики: владелец сам ведёт этот чат — бот не вмешивается, пока владелец не вернёт его кнопкой
  ensureColumn('suppliers', 'owner_hold', 'INTEGER DEFAULT 0');
  // заявка ушла поставщикам (по «да» владельца) — от этого времени считаем сводку
  ensureColumn('sourcings', 'sent_at', 'INTEGER');
  // акция попала в сводку акций владельцу
  ensureColumn('offers', 'digest_at', 'INTEGER DEFAULT 0');
  return db;
}
function ensureColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
export function closeDb() { if (db) { db.close(); db = null; } }

const norm = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
export const get = (sql, ...p) => db.prepare(sql).get(...norm(p));
export const all = (sql, ...p) => db.prepare(sql).all(...norm(p));
export const run = (sql, ...p) => db.prepare(sql).run(...norm(p));
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** Вставить строку из объекта; возвращает id. */
export function insert(table, obj) {
  const keys = Object.keys(obj);
  const r = run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((k) => obj[k]));
  return Number(r.lastInsertRowid);
}
/** Обновить строку по id только указанными полями. */
export function update(table, id, obj) {
  const keys = Object.keys(obj);
  if (!keys.length) return;
  run(`UPDATE ${table} SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map((k) => obj[k]), id);
}

export function kvGet(key, def = null) { const r = get('SELECT value FROM kv WHERE key = ?', key); return r ? JSON.parse(r.value) : def; }
export function kvSet(key, value) { run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)); }

export function addEvent(type, contactId = null, data = {}) {
  return insert('events', { at: Date.now(), type, contact_id: contactId, data: JSON.stringify(data) });
}
