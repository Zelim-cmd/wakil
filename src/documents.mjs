// Документы для обучения: прайсы, условия бронирования и оплаты, описания отелей, инструкции.
// Файл → текст (PDF, Word, Excel, текст; фото — картинкой; PDF для Claude — целиком, так он видит и сканы, и таблицы)
// → ИИ разбирает: цены — в карточки отелей (после «Верно» владельца, src/prices.mjs), остальное — в файл знаний «Документ — …» (его видно и можно править
// на странице «Отели и знания»). Оригинал хранится в data/documents, чтобы можно было перечитать.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { config, paths, log } from './config.mjs';
import { get, all, run, insert, update, addEvent, kvGet, kvSet } from './db.mjs';
import { ask, patient, canReadPdf } from './ai/providers.mjs';
import { listHotels, listKnowledge, saveKnowledge, deleteKnowledge, hotelKey, HOTEL_ITEM_SCHEMA, CITY_LABEL } from './knowledge.mjs';
import { readZip, parseWhatsAppTxt } from './study.mjs';
import { findBin, execBin } from './sysbin.mjs';
import { notifyOwner } from './notify.mjs';
import { toJpeg } from './studio/ffmpeg.mjs';
import { proposeHotels } from './prices.mjs';
import { pdfPictures, writePng } from './pdfimages.mjs';

export const DOC_ACCEPT = '.pdf,.docx,.xlsx,.xlsm,.txt,.md,.csv,.tsv,.html,.htm,.rtf,.doc,.odt,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif';
const TEXT_EXT = new Set(['txt', 'md', 'csv', 'tsv', 'json']);
const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const MAC_ONLY = new Set(['rtfd', 'webarchive']); // их понимает только встроенная программа Mac textutil
const MAX_CHARS = 120000;      // больше в одну просьбу к ИИ не отправляем
const MAX_PDF_PAGES = 30;      // до стольких страниц PDF отдаём Claude целиком (видит таблицы и сканы)
const MAX_IMAGE = 4.5 * 1024 * 1024;
export const MAX_DOC_BYTES = 50 * 1024 * 1024;

const ext = (name) => path.extname(String(name || '')).slice(1).toLowerCase();

/** Старый Word (.doc): на Mac — textutil, на Linux — antiword, catdoc или LibreOffice (что установлено). */
const docReader = () => (process.platform === 'darwin' ? '/usr/bin/textutil' : findBin('antiword') || findBin('catdoc') || findBin('soffice') || findBin('libreoffice'));
/** Фото HEIC (iPhone): на Mac — sips, на Linux — libheif (heif-dec / heif-convert) или ImageMagick. */
export const heicReadable = () => process.platform === 'darwin' || (process.platform !== 'win32' && !!(findBin('heif-dec') || findBin('heif-convert') || findBin('magick') || findBin('convert')));

/** Можно ли прочитать такой файл. Возвращает текст ошибки для владельца или ''. */
export function docProblem(name) {
  const e = ext(name);
  if (TEXT_EXT.has(e) || IMAGE_MIME[e] || ['pdf', 'docx', 'xlsx', 'xlsm', 'html', 'htm', 'rtf', 'odt'].includes(e)) return '';
  if (e === 'doc' && docReader()) return '';
  if (MAC_ONLY.has(e) && process.platform === 'darwin') return '';
  if ((e === 'heic' || e === 'heif') && heicReadable()) return '';
  if (e === 'doc' || MAC_ONLY.has(e)) return 'Этот формат я здесь не читаю. Сохраните файл как PDF или Word (.docx): «Файл → Сохранить как».';
  if (e === 'xls' || e === 'ods' || e === 'numbers') return 'Сохраните таблицу как Excel (.xlsx) или PDF: «Файл → Сохранить как» (в Numbers — «Файл → Экспортировать → Excel»).';
  if (e === 'pages' || e === 'key' || e === 'ppt' || e === 'pptx') return 'Сохраните файл как PDF («Файл → Экспортировать → PDF») и пришлите снова.';
  if (e === 'heic' || e === 'heif') return 'Фото в формате HEIC я не читаю. Пришлите его как JPG или PNG (или обычной фотографией в Telegram).';
  if (e === 'zip') return 'Архив .zip — это экспорт чатов? Загрузите его в «Как вы пишете клиентам». Документы присылайте по одному файлу.';
  return 'Такой файл я не читаю. Подойдут PDF, Word (.docx), Excel (.xlsx), текст или фото.';
}

// ======================= файл → текст =======================

/** Текстовый файл: UTF-8, UTF-16 или кириллица Windows (cp1251). */
export function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch {}
  return new TextDecoder('windows-1251').decode(buf);
}

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
const xmlText = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  try { return String.fromCodePoint(n); } catch { return ''; }
});
const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const tidy = (s) => String(s).replace(/\r\n?/g, '\n').replace(/[ \t ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** Word (.docx): абзацы, табуляции, таблицы (ячейки через « | »). */
export function docxText(buf) {
  const files = readZip(buf, /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/i);
  const main = files.find((f) => /document\.xml$/i.test(f.name));
  if (!main) throw new Error('Файл не похож на документ Word (.docx).');
  const parts = [main, ...files.filter((f) => f !== main && /header|footer/i.test(f.name)), ...files.filter((f) => /notes/i.test(f.name))];
  return tidy(parts.map((f) => {
    const xml = f.data.toString('utf8').replace(/<w:tabs>[\s\S]*?<\/w:tabs>/g, '').replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '').replace(/<w:delText\b[\s\S]*?<\/w:delText>/g, '');
    let out = '';
    for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>|<\/w:tc>|<\/w:tr>/g)) {
      if (m[1] !== undefined) out += xmlText(m[1]);
      else if (m[0].startsWith('<w:tab')) out += '\t';
      else if (m[0] === '</w:tc>') out += ' | ';
      else out += '\n';
    }
    return out.replace(/\n \| /g, ' | ').replace(/ \| \n/g, '\n');
  }).join('\n\n'));
}

const colIndex = (ref) => { let n = 0; for (const ch of String(ref || '').replace(/\d+$/, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const serialDate = (n) => new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86400000)).toISOString().slice(0, 10);

/** Excel (.xlsx): все видимые листы, строки — ячейки через « | », даты — ГГГГ-ММ-ДД. */
export function xlsxText(buf) {
  const files = readZip(buf, /^xl\/(sharedStrings|workbook|styles)\.xml$|^xl\/worksheets\/[^/]+\.xml$|^xl\/_rels\/workbook\.xml\.rels$/i);
  const by = Object.fromEntries(files.map((f) => [f.name.toLowerCase(), f.data.toString('utf8')]));
  if (!by['xl/workbook.xml']) throw new Error('Файл не похож на таблицу Excel (.xlsx).');
  const shared = [...(by['xl/sharedstrings.xml'] || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => [...m[1].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => xmlText(t[1])).join(''));
  // какие ячейки — даты (Excel хранит дату числом и помечает форматом)
  const styles = by['xl/styles.xml'] || '';
  const custom = Object.fromEntries([...styles.matchAll(/<numFmt\b[^>]*>/g)].map((m) => [attr(m[0], 'numFmtId'), xmlText(attr(m[0], 'formatCode') || '')]));
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] || '';
  const isDate = [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = attr(m[0], 'numFmtId') || '0'; const n = Number(id);
    if ((n >= 14 && n <= 22) || (n >= 45 && n <= 47)) return true;
    const code = (custom[id] || '').replace(/\[[^\]]*\]|"[^"]*"|\\./g, '');
    return /[dy]/i.test(code) || /m{3,}/i.test(code) || /(^|[^h:])m+[./-]/i.test(code);
  });
  const rels = Object.fromEntries([...(by['xl/_rels/workbook.xml.rels'] || '').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], 'Id'), attr(m[0], 'Target')]));
  let sheets = [...by['xl/workbook.xml'].matchAll(/<sheet\b[^>]*>/g)].map((m) => ({
    name: xmlText(attr(m[0], 'name') || ''),
    file: 'xl/' + String(rels[attr(m[0], 'r:id')] || '').replace(/^\/?(xl\/)?/, '').toLowerCase(),
    hidden: /state="(hidden|veryHidden)"/.test(m[0]),
  }));
  if (!sheets.some((s) => by[s.file])) sheets = Object.keys(by).filter((k) => k.startsWith('xl/worksheets/')).sort().map((file, i) => ({ name: `Лист ${i + 1}`, file }));
  const out = [];
  for (const sh of sheets) {
    const xml = by[sh.file];
    if (!xml || sh.hidden) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      let next = 0;
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const a = c[1], inner = c[2] || '';
        const ref = attr(a, 'r');
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        const t = attr(a, 't');
        const v = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
        let val = '';
        if (t === 's') val = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') val = [...inner.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((x) => xmlText(x[1])).join('');
        else if (t === 'b') val = v === '1' ? 'да' : 'нет';
        else if (t === 'e') val = '';
        else if (v !== undefined) {
          val = xmlText(v);
          if (t !== 'str' && isDate[Number(attr(a, 's') || 0)] && /^\d+(\.\d+)?$/.test(val) && Number(val) > 59 && Number(val) < 2958466) val = serialDate(Number(val));
          else if (/^-?\d+\.\d{6,}$/.test(val)) val = String(Math.round(Number(val) * 100) / 100);
        }
        val = val.replace(/\s+/g, ' ').trim();
        if (val) cells[col] = val;
      }
      if (cells.length) rows.push(Array.from(cells, (x) => x ?? '').join(' | '));
    }
    if (rows.length) out.push(`## Лист «${sh.name}»\n${rows.join('\n')}`);
  }
  return tidy(out.join('\n\n'));
}

/** OpenDocument (.odt, LibreOffice): абзацы, табуляции, таблицы (ячейки через « | »). */
export function odtText(buf) {
  const f = readZip(buf, /^content\.xml$/i)[0];
  if (!f) throw new Error('Файл не похож на документ OpenDocument (.odt).');
  const xml = f.data.toString('utf8').replace(/<office:annotation\b[\s\S]*?<\/office:annotation>/g, '');
  const body = /<office:body\b[\s\S]*<\/office:body>/.exec(xml)?.[0] || xml;
  let out = '';
  for (const [t] of body.matchAll(/<[^>]+>|[^<]+/g)) {
    if (t[0] !== '<') out += xmlText(t);
    else if (/^<\/text:(p|h)>|^<text:(p|h)\b[^>]*\/>$|^<text:line-break\b/.test(t)) out += '\n';
    else if (/^<text:tab\b/.test(t)) out += '\t';
    else if (/^<text:s\b/.test(t)) out += ' '.repeat(Number(attr(t, 'text:c')) || 1);
    else if (t === '</table:table-cell>') out += ' | ';
    else if (t === '</table:table-row>') out += '\n';
  }
  return tidy(out.replace(/\n \| /g, ' | ').replace(/ \| \n/g, '\n'));
}

// RTF: служебные группы, текст которых не нужен
const RTF_SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr', 'footerf',
  'themedata', 'colorschememapping', 'datastore', 'latentstyles', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'mmathPr', 'filetbl', 'revtbl',
  'fldinst', 'listtext', 'pntext', 'pntxta', 'pntxtb', 'shpinst', 'nonshppict', 'protusertbl', 'wgrffmtfilter', 'docvar', 'pgdsctbl', 'bkmkstart', 'bkmkend', 'xe', 'tc']);
const RTF_CHARSET = { 0: 0, 204: 1251, 238: 1250, 161: 1253, 162: 1254, 177: 1255, 178: 1256, 186: 1257, 163: 1258, 222: 874, 128: 'shift_jis' };
const RTF_WORD = { par: '\n', line: '\n', row: '\n', sect: '\n', page: '\n', tab: '\t', cell: ' | ', emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: ' ', enspace: ' ' };
const decoders = {};
const decoderFor = (cp) => {
  const name = typeof cp === 'string' ? cp : 'windows-' + cp;
  if (!decoders[name]) { try { decoders[name] = new TextDecoder(name); } catch { decoders[name] = new TextDecoder('windows-1252'); } }
  return decoders[name];
};

/** RTF → текст: кириллица (\\ansicpg1251, \\fcharset204), Юникод (\\uN), таблицы (ячейки через « | »). Без внешних программ. */
export function rtfText(buf) {
  const s = buf.toString('latin1');
  if (!s.startsWith('{\\rtf')) throw new Error('Файл не похож на RTF.');
  const docCp = Number(/\\ansicpg(\d+)/.exec(s)?.[1]) || 1252;
  const fontCp = {};
  const at = s.indexOf('\\fonttbl');
  const tbl = at < 0 ? '' : s.slice(at, at + 65536); // таблица шрифтов: {\f0\froman\fcharset204 Times New Roman;}
  for (const m of tbl.matchAll(/(?:[{;]|fonttbl)\\f(\d+)[^;{}]*?\\fcharset(\d+)/g)) { const cp = RTF_CHARSET[m[2]]; if (cp) fontCp[m[1]] = cp; }
  const stack = [];
  let st = { skip: false, uc: 1, font: /\\deff(\d+)/.exec(s)?.[1] || '' };
  let out = '', bytes = [], skipChars = 0;
  const flush = () => { if (bytes.length) { out += decoderFor(fontCp[st.font] || docCp).decode(Uint8Array.from(bytes)); bytes = []; } };
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === '{') { flush(); stack.push(st); st = { ...st }; skipChars = 0; i++; continue; }
    if (ch === '}') { flush(); st = stack.pop() || st; skipChars = 0; i++; continue; }
    if (ch === '\\') {
      const n = s[i + 1];
      if (n === "'") {
        const b = parseInt(s.substr(i + 2, 2), 16); i += 4;
        if (st.skip) continue;
        if (skipChars > 0) { skipChars--; continue; }
        if (!Number.isNaN(b)) bytes.push(b);
        continue;
      }
      if (n === '*') { st.skip = true; i += 2; continue; }
      if (/[a-z]/i.test(n || '')) {
        const m = /^\\([a-z]+)(-?\d+)? ?/i.exec(s.slice(i, i + 48));
        i += m[0].length;
        const w = m[1], arg = m[2] === undefined ? null : Number(m[2]);
        if (RTF_SKIP.has(w)) { st.skip = true; continue; }
        if (st.skip) continue;
        if (w === 'uc') { st.uc = arg ?? 1; continue; }
        if (w === 'f') { flush(); st.font = String(arg ?? ''); continue; }
        if (w === 'u' && arg !== null) { flush(); out += String.fromCharCode(arg < 0 ? arg + 65536 : arg); skipChars = st.uc; continue; }
        if (RTF_WORD[w]) { flush(); out += RTF_WORD[w]; }
        continue;
      }
      i += 2;
      if (st.skip) continue;
      if (skipChars > 0) { skipChars--; continue; }
      flush();
      if (n === '\\' || n === '{' || n === '}') out += n;
      else if (n === '~') out += ' ';
      else if (n === '_') out += '-';
      else if (n === '\n' || n === '\r') out += '\n';
      continue;
    }
    i++;
    if (ch === '\r' || ch === '\n' || st.skip) continue;
    if (skipChars > 0) { skipChars--; continue; }
    bytes.push(ch.charCodeAt(0));
  }
  flush();
  return tidy(out.replace(/\n \| /g, ' | ').replace(/ \| \n/g, '\n'));
}

/** Старый Word (.doc) → текст внешней программой. */
async function legacyDocText(file, name) {
  const bin = docReader();
  if (!bin) throw new Error(docProblem(name));
  const base = path.basename(bin);
  if (base === 'textutil') return tidy(await execBin(bin, ['-convert', 'txt', '-stdout', file]));
  if (base === 'antiword' || base === 'catdoc') {
    const anti = findBin('antiword'), cat = findBin('catdoc');
    let err;
    for (const [b, args] of [[anti, ['-w', '0', '-m', 'UTF-8.txt', file]], [cat, ['-d', 'utf-8', '-w', file]]]) {
      if (!b) continue;
      try { const t = tidy(await execBin(b, args)); if (t) return t; } catch (e) { err = e; }
    }
    if (!(findBin('soffice') || findBin('libreoffice'))) throw err || new Error('В файле не нашлось текста.');
  }
  // LibreOffice: перевести в текст во временную папку
  const office = findBin('soffice') || findBin('libreoffice');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-doc-'));
  try {
    await execBin(office, ['--headless', '--norestore', '--convert-to', 'txt:Text (encoded):UTF8', '--outdir', dir, file], { timeout: 180000 });
    const out = fs.readdirSync(dir).find((f) => f.endsWith('.txt'));
    if (!out) throw new Error('LibreOffice не смог открыть файл.');
    return tidy(decodeText(fs.readFileSync(path.join(dir, out))));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Страница .html → текст. */
export function htmlText(s) {
  return tidy(xmlText(String(s)
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d|\/table)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')).replace(/ \| \n/g, '\n'));
}

export async function pdfText(buf) {
  let unpdf;
  try { unpdf = await import('unpdf'); } catch { return { text: '', pages: 0 }; }
  let pdf;
  try { pdf = await unpdf.getDocumentProxy(new Uint8Array(buf)); } catch (e) {
    if (/password/i.test(e?.name + e?.message)) throw new Error('PDF защищён паролем. Снимите пароль (или распечатайте в новый PDF) и пришлите снова.');
    throw new Error('Не получилось открыть PDF — возможно, файл повреждён.');
  }
  const { totalPages, text } = await unpdf.extractText(pdf, { mergePages: false });
  const pages = Array.isArray(text) ? text : [String(text || '')];
  return { pages: totalPages, text: tidy(pages.map((t, i) => (totalPages > 1 ? `--- страница ${i + 1} ---\n${t}` : t)).join('\n\n')) };
}

/**
 * Прочитать файл. → { text, images: [{path, mime}], pages, mode: 'text'|'pdf'|'image', truncated }
 * images — то, что ИИ посмотрит сам (фото, PDF целиком для Claude).
 */
export async function readDocument(file, name) {
  const e = ext(name);
  const buf = fs.readFileSync(file);
  let text = '', pages = 0, images = [], mode = 'text';
  if (IMAGE_MIME[e] || e === 'heic' || e === 'heif') {
    let p = file;
    // большое фото и HEIC (iPhone) — в JPEG поменьше: ffmpeg, на Mac ещё sips, на Linux — libheif
    if (buf.length > MAX_IMAGE || !IMAGE_MIME[e]) {
      p = path.join(paths.aiWork, `doc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.jpg`);
      fs.mkdirSync(paths.aiWork, { recursive: true });
      try { await toJpeg(file, p, 2400); } catch {
        fs.rmSync(p, { force: true });
        throw new Error(IMAGE_MIME[e]
          ? 'Фото больше 4,5 МБ, и уменьшить его не получилось. Уменьшите его или пришлите через Telegram обычной фотографией (он сжимает сам).'
          : 'Фото в формате HEIC не открылось. Пришлите его как JPG или PNG (или обычной фотографией в Telegram).');
      }
      if (fs.statSync(p).size > MAX_IMAGE) { fs.rmSync(p, { force: true }); throw new Error('Фото слишком большое даже после уменьшения. Пришлите его обычной фотографией в Telegram.'); }
    }
    return { text: '', images: [{ path: p, mime: p === file ? IMAGE_MIME[e] : 'image/jpeg' }], pages: 1, mode: 'image', truncated: false };
  }
  if (e === 'pdf') {
    ({ text, pages } = await pdfText(buf));
    const letters = text.replace(/[\s\d\-–—|.,:;]+/g, '').length;
    const scan = letters < Math.max(40, 25 * (pages || 1));
    if (canReadPdf() && buf.length <= 25 * 1024 * 1024 && (pages || 1) <= MAX_PDF_PAGES) {
      return { text: '', images: [{ path: file, mime: 'application/pdf' }], pages, mode: 'pdf', truncated: false };
    }
    if (scan) {
      throw new Error(canReadPdf()
        ? `Это скан без текста, и в нём больше ${MAX_PDF_PAGES} страниц. Пришлите нужные страницы отдельно или фото страниц.`
        : 'Это скан без текста. Выбранный ИИ не читает сканы PDF: пришлите фото страниц (до 5 штук) — их он прочитает.');
    }
  } else if (e === 'docx') text = docxText(buf);
  else if (e === 'xlsx' || e === 'xlsm') text = xlsxText(buf);
  else if (e === 'html' || e === 'htm') text = htmlText(decodeText(buf));
  else if (e === 'odt') text = odtText(buf);
  else if (e === 'rtf') text = rtfText(buf);
  else if (e === 'doc') text = await legacyDocText(file, name);
  else if (MAC_ONLY.has(e)) {
    if (process.platform !== 'darwin') throw new Error(docProblem(name));
    text = tidy(await execBin('/usr/bin/textutil', ['-convert', 'txt', '-stdout', file]));
  } else text = tidy(decodeText(buf));
  if (!text.replace(/\s+/g, '')) throw new Error('В файле не нашлось текста.');
  const truncated = text.length > MAX_CHARS;
  return { text: truncated ? text.slice(0, MAX_CHARS) : text, images, pages, mode, truncated };
}

/** Похоже ли на экспорт чата WhatsApp — такой файл нужен для изучения стиля, а не как документ. */
export function looksLikeChat(name, buf) {
  if (ext(name) !== 'txt') return false;
  try { return parseWhatsAppTxt(decodeText(buf), name).messages.length >= 5; } catch { return false; }
}

// ======================= ИИ разбирает документ =======================
const DOC_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Короткое название документа по-русски, 2–5 слов: «Прайс Рамадан 2027», «Условия оплаты»' },
    summary: { type: 'string', description: 'Владельцу: что это за документ и что ты из него взял, 1–3 строки' },
    knowledge: { type: 'string', description: 'Справка для бота по остальному содержимому (не цены отелей) — или пустая строка' },
    hotels: { type: 'array', items: HOTEL_ITEM_SCHEMA },
    questions: { type: 'array', items: { type: 'string' }, description: 'Что владельцу уточнить, чтобы бот не ошибся (не больше 3)' },
    replaces: { type: 'array', items: { type: 'integer' }, description: 'Номера старых документов из списка, которые этот целиком заменяет (новая версия того же прайса или тех же условий, включая их копии), иначе пустой список' },
    send_to_clients: { type: 'boolean', description: 'true — только если владелец прямо сказал, что этот файл нужно отправлять клиентам' },
    period_from: { type: ['string', 'null'], description: 'Если это прайс на период — первый день периода, ГГГГ-ММ-ДД, иначе null' },
    period_to: { type: ['string', 'null'], description: 'Если это прайс на период — последний день периода, ГГГГ-ММ-ДД, иначе null' },
    city: { type: ['string', 'null'], description: 'makkah | madinah | both — к какому городу документ, иначе null' },
    send_hint: { type: 'string', description: 'Когда боту отправлять этот файл клиенту, одной строкой по-русски («клиентский прайс Мекки на Рамадан»); пустая строка, если не для клиентов' },
  },
  required: ['title', 'summary', 'knowledge', 'hotels', 'questions', 'replaces', 'send_to_clients', 'period_from', 'period_to', 'city', 'send_hint'],
};

function docSystem(d) {
  const note = d.note;
  const b = config().business;
  const older = all("SELECT id, name, title, summary, created_at FROM documents WHERE status = 'done' AND id != ? AND created_at <= ? ORDER BY id DESC LIMIT 30", d.id, d.created_at);
  const hotels = listHotels().map((h) => `${h.name} — ${CITY_LABEL[h.city] || h.city || '?'}`).join('\n');
  const today = new Date().toISOString().slice(0, 10);
  return `Ты обучаешь ИИ-консультанта компании «${b.name || 'турагентство'}» — он отвечает паломникам про отели Мекки и Медины. Владелец прислал документ, чтобы бот знал то, что в нём написано. Разбери документ:

1. hotels — отели, которые бот может предлагать: название (как в документе), city (makkah | madinah), звёзды, расстояние до Харама, район, короткое описание. prices — все цены понятным текстом, по строке на вариант: «тип номера — цена валюта — за что (за ночь, за номер, с питанием…)», с сезонами и датами, если они есть. prices_until — до какой даты цены верны (ГГГГ-ММ-ДД), только если это сказано в документе или владельцем; иначе null. Поля, которых в документе нет, — null (уже известное не сотрётся). private_note — только то, что явно не для клиентов: комиссия, нетто-цены, контакты отеля. Если отелей с данными в документе нет — пустой список. Если отель уже есть в списке ниже под немного другим названием — пиши название из списка.
2. knowledge — справка для бота обо всём остальном полезном для клиентов: условия бронирования, оплаты и отмены, трансферы, визы, питание, правила, ответы на частые вопросы, указания менеджера, как отвечать. По-русски, коротко, по пунктам, до 5000 знаков. Не повторяй цены отелей из hotels. Реквизиты, номера карт и счетов, пароли и личные данные людей (паспорта, телефоны клиентов) НЕ переписывай — вместо реквизитов напиши «реквизиты присылает менеджер». Если ничего такого нет — пустая строка.
3. questions — что владельцу уточнить, чтобы бот не ошибся (например: до какой даты цены верны, в какой валюте, за ночь или за весь срок). Не больше 3, только важное.
4. title и summary — как описано в полях.
5. period_from, period_to, city, send_hint — если это прайс на определённый период (или другой файл, который можно переслать клиенту как есть) — его период, город и когда его отправлять. send_to_clients = true, только если владелец сам написал, что файл нужно отправлять клиентам.
6. replaces — если этот документ — новая версия старых документов ниже (тот же прайс или те же условия, но обновлённые), перечисли номера ВСЕХ таких старых документов, включая их копии в других форматах: их справки уберутся, чтобы у бота не было двух разных версий. Если документ о другом или только дополняет старые — пустой список.

Бери только то, что написано в документе (и что сказал владелец), — ничего не додумывай. Документ на другом языке — knowledge всё равно по-русски, названия отелей как в документе. Если срок цен уже прошёл (сегодня ${today}) — всё равно запиши цены с prices_until: бот сам не назовёт устаревшие.${note ? `\n\nВладелец написал к документу: «${note}» — это важнее текста документа.` : ''}

Отели, которые уже есть у бота:
${hotels || '(пока нет)'}

Старые документы (номер: название — файл, дата — что в нём):
${older.map((o) => `${o.id}: «${o.title || o.name}» — ${o.name}, ${new Date(o.created_at).toISOString().slice(0, 10)} — ${String(o.summary || '').replace(/\s+/g, ' ').slice(0, 200)}`).join('\n') || '(нет)'}`;
}

function knowledgeName(title, id) {
  const base = `Документ — ${String(title || `№${id}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim().slice(0, 60) || `№${id}`}`;
  const taken = new Set(listKnowledge().map((f) => f.name));
  if (!taken.has(base + '.md')) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} (${i}).md`)) return `${base} (${i})`;
}

const row = (id) => {
  const d = get('SELECT * FROM documents WHERE id = ?', id);
  if (d) { try { d.result = JSON.parse(d.result || '{}'); } catch { d.result = {}; } }
  return d;
};
const running = new Map(); // id → обещание разбора

// ---------- картинки внутри PDF ----------
const TABLES_SCHEMA = { type: 'object', properties: { hotels: { type: 'array', items: HOTEL_ITEM_SCHEMA } }, required: ['hotels'] };
/** Таблицы цен, вставленные в PDF картинкой: читаем отдельно, со страницей для названия отеля. → { hotels, pages, failed } */
async function readTables(pics, d) {
  const out = { hotels: [], pages: [...new Set(pics.tables.map((t) => t.page))], failed: [] };
  const groups = [];
  for (const t of pics.tables) {   // страницу не рвём; за раз — до четырёх картинок
    const last = groups.at(-1);
    if (last && (last.length < 4 || last.at(-1).page === t.page)) last.push(t); else groups.push([t]);
  }
  const names = listHotels().map((h) => h.name).join('; ');
  for (let i = 0; i < groups.length; i += 2) {
    await Promise.all(groups.slice(i, i + 2).map(async (g) => {
      const files = g.map((t) => writePng(paths.aiWork, t.buf));
      const pages = [...new Set(g.map((t) => t.page))];
      try {
        const r = await patient(() => ask({
          purpose: 'document', smart: true, schema: TABLES_SCHEMA, timeoutMs: 400000, images: files.map((f) => ({ path: f, mime: 'image/png' })),
          system: `На картинках — таблицы цен из прайса отелей Мекки и Медины. Перепиши каждую таблицу в hotels: название отеля возьми из текста той же страницы, prices — все строки таблицы понятным текстом, по строке на вариант: даты, тип номера, будни и выходные, цена с валютой, питание, доплаты. Числа и даты — точно как на картинке. prices_until — последний день в таблице (ГГГГ-ММ-ДД). Чего нет — null. На картинке не таблица цен (фото, карта, реклама) — пропусти её. Цены, которые уже есть в тексте страницы, не повторяй. Не видно отеля — пропусти.${d.note ? `\nВладелец написал к документу: «${d.note}».` : ''}\nОтели, которые уже есть (пиши название отсюда, если это тот же отель): ${names || '(нет)'}`,
          prompt: `Документ «${d.name}». Картинки по порядку: ${g.map((t, k) => `${k + 1} — страница ${t.page}`).join(', ')}.\n\n${pages.map((p) => `--- текст страницы ${p} ---\n${String(pics.texts[p - 1] || '').slice(0, 2500)}`).join('\n\n')}`,
        }));
        if (!r.ok) out.failed.push(...pages); else out.hotels.push(...(r.data?.hotels || []));
      } finally { for (const f of files) fs.rm(f, { force: true }, () => {}); }
    }));
  }
  out.failed = [...new Set(out.failed)].sort((a, b) => a - b);
  return out;
}
/** Фото отелей из PDF — в карточки на проверку: клиентам уйдут только после «Верно» владельца. → сколько добавлено */
async function takePhotos(pics) {
  const { addHotelMedia, MAX_PER_HOTEL } = await import('./media.mjs');
  let n = 0;
  for (const ph of pics.photos) {
    const h = hotelOnPage(pics.texts[ph.page - 1]);
    if (!h || ph.width < 380 || all('SELECT id FROM hotel_media WHERE hotel_id = ? AND ok >= 0', h.id).length >= MAX_PER_HOTEL) continue;
    const src = writePng(paths.aiWork, ph.buf), jpg = src.replace(/\.png$/, '.jpg');
    let file = src;
    try { await toJpeg(src, jpg, 1600); file = jpg; } catch {}
    try { if (!addHotelMedia(h.id, fs.readFileSync(file), { ext: path.extname(file), ok: 0 }).duplicate) n++; } catch (e) { log('Фото из PDF:', e.message); }
    fs.rmSync(src, { force: true }); fs.rmSync(jpg, { force: true });
  }
  return n;
}
/** Отель, которому посвящена страница: самое длинное название из карточек, которое на ней есть. */
export function hotelOnPage(text) {
  const t = ` ${hotelKey(text)} `;
  return listHotels().filter((h) => hotelKey(h.name).length >= 4 && t.includes(` ${hotelKey(h.name)} `)).sort((a, b) => hotelKey(b.name).length - hotelKey(a.name).length)[0] || null;
}
/** Взять фото отелей из всех загруженных PDF (кнопка в панели и после «Верно» с новыми отелями). */
export async function photosFromDocuments(ids = null) {
  let n = 0;
  for (const d of all("SELECT id, name, file FROM documents WHERE status IN ('done', 'replaced') ORDER BY id DESC")) {
    if ((ids && !ids.includes(d.id)) || ext(d.name) !== 'pdf' || !d.file || !fs.existsSync(d.file)) continue;
    n += await takePhotos(await pdfPictures(d.file));
  }
  return n;
}

/** Разобрать сохранённый документ (или перечитать). → строка документа. */
export function processDocument(id) {
  if (running.has(id)) return running.get(id);
  const p = (async () => {
    const d = row(id);
    if (!d) throw new Error('Нет такого документа');
    update('documents', id, { status: 'reading', error: '' });
    try {
      if (!d.file || !fs.existsSync(d.file)) throw new Error('Файл документа не найден — загрузите его заново.');
      const doc = await readDocument(d.file, d.name);
      const prompt = doc.text
        ? `Документ «${d.name}»${doc.pages > 1 ? `, страниц: ${doc.pages}` : ''}${doc.truncated ? ' (очень большой — ниже только начало)' : ''}:\n\n${doc.text}`
        : `Документ «${d.name}» — ${doc.mode === 'pdf' ? 'PDF во вложении' : 'изображение во вложении'}. Прочитай его.`;
      const r = await patient(() => ask({ purpose: 'document', system: docSystem(d), prompt, schema: DOC_SCHEMA, images: doc.images, smart: true, timeoutMs: 600000, maxTokens: 16000 }));
      for (const img of doc.images) if (img.path !== d.file) fs.rm(img.path, { force: true }, () => {});
      if (!r.ok) throw new Error(r.code === 'limit' ? 'Закончился лимит подписки ИИ — попробуйте позже.' : `ИИ не ответил: ${r.message}`);
      const a = r.data || {};
      // таблицы цен картинкой ИИ в тексте PDF не видит — читаем их отдельно
      const pics = ext(d.name) === 'pdf' ? await pdfPictures(d.file) : null;
      const tables = pics?.tables.length && doc.mode !== 'pdf' ? await readTables(pics, d) : { hotels: [], pages: [], failed: [] };
      const prop = await proposeHotels([...(a.hotels || []), ...tables.hotels], { source: a.title || d.name, documentId: id });
      const photos = pics ? await takePhotos(pics).catch((e) => { log('Фото из PDF:', e.message); return 0; }) : 0;
      // перечитываем — старая справка этого документа заменяется новой
      if (d.knowledge_file) deleteKnowledge(d.knowledge_file);
      // новая версия старого документа: старую справку убираем (сам файл остаётся — его можно перечитать)
      const replaced = [];
      for (const rid of [].concat(a.replaces ?? []).map(Number).filter(Boolean)) {
        const old = get("SELECT * FROM documents WHERE id = ? AND id != ? AND status = 'done' AND created_at <= ?", rid, id, d.created_at);
        if (!old) continue;
        if (old.knowledge_file) deleteKnowledge(old.knowledge_file);
        let oldResult = {}; try { oldResult = JSON.parse(old.result || '{}'); } catch {}
        update('documents', old.id, { status: 'replaced', knowledge_file: '', result: JSON.stringify({ ...oldResult, replacedBy: { id, name: d.name } }) });
        replaced.push({ id: old.id, name: old.name, title: old.title });
      }
      let kfile = '';
      const k = String(a.knowledge || '').trim();
      if (k) {
        kfile = knowledgeName(a.title, id) + '.md';
        saveKnowledge(kfile, `${k}\n\n_Из документа «${d.name}», загружен ${new Date(d.created_at).toLocaleDateString('ru-RU')}._\n`);
      }
      const result = {
        mode: doc.mode, pages: doc.pages, truncated: doc.truncated,
        batch: prop.items.length ? prop.batch : '',
        hotelsAdded: prop.items.filter((u) => !u.hotel_id).map((u) => u.name),
        hotelsUpdated: prop.items.filter((u) => u.hotel_id).map((u) => u.name),
        hotelsSame: prop.same, tablePages: tables.pages, tablesFailed: tables.failed, photos,
        questions: (a.questions || []).map(String).filter(Boolean).slice(0, 3),
        knowledgeChars: k.length,
        replaced,
      };
      const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const fresh = row(id);
      const sendPatch = {
        client_send: fresh.client_send || (a.send_to_clients ? 1 : 0),
        period_from: fresh.period_from || (isDate(a.period_from) ? a.period_from : ''),
        period_to: fresh.period_to || (isDate(a.period_to) ? a.period_to : ''),
        city: fresh.city || (['makkah', 'madinah', 'both'].includes(a.city) ? a.city : ''),
        send_hint: fresh.send_hint || String(a.send_hint || '').slice(0, 300),
      };
      update('documents', id, { ...sendPatch, status: 'done', title: String(a.title || '').slice(0, 120), summary: String(a.summary || '').slice(0, 1000), knowledge_file: kfile, result: JSON.stringify(result), done_at: Date.now() });
      addEvent('document', null, { name: d.name, hotels: prop.items.length, knowledge: k.length });
      log(`Документ «${d.name}» изучен: изменений по отелям ${prop.items.length}, справка ${k.length} знаков`);
      // в историю чата-учителя — чтобы ответ владельца на вопросы («цены до 31 марта») бот понял
      const done = row(id);
      if (prop.items.length && d.via !== 'telegram') notifyOwner('prices', `💰 Прочитал «${d.name}»: изменений по отелям — ${prop.items.length}. Цены поменяются, когда вы проверите их в панели: «Отели и знания».`, null, { batch: prop.batch });
      kvSet('teach_history', [...kvGet('teach_history', []), { who: 'owner', text: `📄 Прислал документ «${d.name}»`, at: Date.now() }, { who: 'bot', text: resultText(done, { plain: true }), at: Date.now() }].slice(-30));
      return done;
    } catch (e) {
      log(`Документ «${d.name}»: ${e.message}`);
      update('documents', id, { status: 'error', error: String(e.message || e).slice(0, 500), done_at: Date.now() });
      return row(id);
    }
  })().finally(() => running.delete(id));
  running.set(id, p);
  return p;
}

/**
 * Принять документ от владельца. → { id, duplicate?, done: Promise<строка документа> }
 * Ошибки, понятные владельцу (формат, размер), — исключением сразу.
 */
export function addDocument({ name, buf, via = 'panel', note = '' }) {
  name = path.basename(String(name || 'документ')).slice(0, 150);
  const problem = docProblem(name);
  if (problem) throw new Error(problem);
  if (!buf?.length) throw new Error('Файл пустой.');
  if (buf.length > MAX_DOC_BYTES) throw new Error('Файл больше 50 МБ. Пришлите нужную часть или сохраните его поменьше.');
  if (looksLikeChat(name, buf)) throw new Error('Это экспорт чата WhatsApp — его загружайте в «Отели и знания → Как вы пишете клиентам» (в Telegram — просто пришлите файл, я пойму сам).');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const same = get("SELECT id, created_at FROM documents WHERE sha = ? AND status != 'error'", sha);
  if (same && !note) return { id: same.id, duplicate: true, done: Promise.resolve(row(same.id)) };
  run("DELETE FROM documents WHERE sha = ? AND status = 'error'", sha);
  fs.mkdirSync(paths.docs, { recursive: true });
  const id = insert('documents', { name, size: buf.length, sha, via, note: String(note || '').slice(0, 1000), status: 'reading', created_at: Date.now() });
  const file = path.join(paths.docs, `${id}-${crypto.randomBytes(3).toString('hex')}.${ext(name) || 'bin'}`);
  fs.writeFileSync(file, buf);
  update('documents', id, { file });
  return { id, done: processDocument(id) };
}

export function listDocuments() {
  return all('SELECT id, name, size, via, status, title, summary, knowledge_file, result, error, created_at, done_at, client_send, period_from, period_to, city, send_hint FROM documents ORDER BY id DESC')
    .map((d) => ({ ...d, result: JSON.parse(d.result || '{}'), running: running.has(d.id) }));
}

// ======================= документы для клиентов =======================
const CITY_RU = { makkah: 'Мекка', madinah: 'Медина', both: 'Мекка и Медина' };
const localDay = () => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: config().business.timezone || 'Asia/Riyadh' }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); } };

/** Владелец отметил документ: отправлять клиентам или нет, период, город, когда отправлять. */
export function setDocumentSend(id, { client_send, period_from, period_to, city, send_hint, title } = {}) {
  const d = get('SELECT id FROM documents WHERE id = ?', id);
  if (!d) throw new Error('Нет такого документа');
  const isDate = (v) => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(String(v));
  const patch = {};
  if (client_send !== undefined) patch.client_send = client_send ? 1 : 0;
  if (period_from !== undefined) { if (!isDate(period_from)) throw new Error('Дата начала — в виде ГГГГ-ММ-ДД'); patch.period_from = String(period_from); }
  if (period_to !== undefined) { if (!isDate(period_to)) throw new Error('Дата конца — в виде ГГГГ-ММ-ДД'); patch.period_to = String(period_to); }
  if (city !== undefined) patch.city = ['makkah', 'madinah', 'both'].includes(city) ? city : '';
  if (String(title || '').trim()) patch.title = String(title).trim().slice(0, 120); // так файл называется у клиента
  if (send_hint !== undefined) patch.send_hint = String(send_hint || '').slice(0, 300);
  update('documents', id, patch);
  return get('SELECT * FROM documents WHERE id = ?', id);
}

/** Документы, которые бот может отправить клиенту сейчас: отмечены владельцем, файл на месте, период не прошёл. */
export function clientDocuments() {
  const today = localDay();
  return all("SELECT id, name, title, file, period_from, period_to, city, send_hint FROM documents WHERE client_send = 1 AND status = 'done' ORDER BY id DESC")
    .filter((d) => d.file && fs.existsSync(d.file) && !(d.period_to && d.period_to < today));
}

/** Список для инструкции бота. */
export function clientDocumentsText() {
  return clientDocuments().map((d) => {
    const parts = [`№${d.id} «${d.title || d.name}»`];
    if (d.city) parts.push(CITY_RU[d.city] || d.city);
    if (d.period_from || d.period_to) parts.push(`период ${d.period_from || '…'} — ${d.period_to || '…'}`);
    if (d.send_hint) parts.push(`когда отправлять: ${d.send_hint}`);
    return parts.join('; ');
  }).join('\n');
}

/** Удалить документ и его справку в знаниях. Отели, добавленные из него, остаются. */
export function deleteDocument(id) {
  const d = get('SELECT * FROM documents WHERE id = ?', id);
  if (!d) return;
  if (d.knowledge_file) deleteKnowledge(d.knowledge_file);
  if (d.file) fs.rmSync(d.file, { force: true });
  run('DELETE FROM documents WHERE id = ?', id);
}

/** После перезапуска: документы, которые не успели разобрать, — разбираем заново. */
export function resumeDocuments() {
  for (const d of all("SELECT id FROM documents WHERE status = 'reading'")) processDocument(d.id).catch(() => {});
}

/** Итог для владельца (Telegram, чат-учитель). */
export function resultText(d, { plain = false } = {}) {
  if (!d) return 'Документ не найден.';
  if (d.status === 'error') return `⚠️ «${d.name}»: ${d.error}`;
  if (d.status === 'replaced') return `📄 «${d.title || d.name}» заменён новым документом «${d.result?.replacedBy?.name || ''}».`;
  if (d.status !== 'done') return `📄 «${d.name}» — ещё читаю…`;
  const r = d.result || {};
  const lines = [`📄 ${d.title || d.name}`];
  if (d.summary) lines.push(d.summary);
  if (r.hotelsAdded?.length) lines.push(`Новые отели: ${r.hotelsAdded.join(', ')}.`);
  if (r.hotelsUpdated?.length) lines.push(`Меняются карточки: ${r.hotelsUpdated.join(', ')}.`);
  if (r.batch) lines.push('Бот назовёт новые цены только после вашего «Верно» в списке «было — стало».');
  if (r.hotelsSame) lines.push(`Без изменений: ${r.hotelsSame}.`);
  if (r.tablePages?.length) lines.push(`Таблицы-картинки прочитал на страницах: ${r.tablePages.join(', ')}.`);
  if (r.tablesFailed?.length) lines.push(`⚠️ Не прочитал таблицы на страницах ${r.tablesFailed.join(', ')}: пришлите фото этих страниц.`);
  if (r.photos) lines.push(`Нашёл фото отелей: ${r.photos}. Проверьте их в панели: «Отели и знания» → «Проверка отелей».`);
  if (d.knowledge_file) lines.push(`Остальное записал в знания: «${d.knowledge_file.replace(/\.md$/, '')}».`);
  if (r.replaced?.length) lines.push(`Это новая версия: ${r.replaced.map((x) => `«${x.title || x.name}» (${x.name})`).join(', ')} — старую справку оттуда убрал.`);
  if (!r.hotelsAdded?.length && !r.hotelsUpdated?.length && !r.hotelsSame && !d.knowledge_file) lines.push('Полезного для клиентов в нём не нашёл.');
  if (r.truncated) lines.push(`Документ очень большой — прочитал только начало (около ${Math.round(MAX_CHARS / 1000)} тыс. знаков).`);
  if (r.questions?.length) {
    lines.push('', 'Уточните, пожалуйста:', ...r.questions.map((q) => `❓ ${q}`));
    if (!plain) lines.push('Ответьте мне сообщением — запомню.');
  }
  return lines.join('\n');
}
