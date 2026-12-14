// Панель → Поставщики: какие чаты и группы бот читает, личный Telegram, заявки поставщикам, акции для статуса.
// Пользуется общими помощниками из app.js ($, api, esc, toast, modal, fieldHtml, collect, busy…).
'use strict';

const SUP_CH = { waqr: '🟢 WhatsApp', tguser: '🔵 Telegram', test: '🧪 Проверка' };
const SRC_STATUS = { open: ['Ждём предложения', 'blue'], summarized: ['Сводка у вас', 'gold'], closed: ['Закрыта', ''] };
const OFFER_STATUS = { new: ['Новое', ''], asking: ['Уточняю', 'blue'], ready: ['Готово', 'green'], sent: ['У вас', 'gold'], approved: ['Одобрено', 'green'], rejected: ['Исключено', 'red'] };
const YN = { yes: 'да', no: 'нет', unknown: '?' };
const sar = (n) => (n == null ? '' : `${Math.round(n).toLocaleString('ru-RU')} SAR`);
const tagOf = (map, k) => { const [t, c] = map[k] || [k, '']; return `<span class="tag ${c}">${esc(t)}</span>`; };

function offerRow(o, best) {
  const price = o.total_sar ? `${sar(o.total_sar)} за весь период` : o.price_sar ? `${sar(o.price_sar)} ${o.price_basis === 'night' ? 'за ночь' : '(неясно, за что)'}` : 'цена не названа';
  return `<div class="lesson"><div class="txt">${best ? '⭐ ' : ''}<b>${esc(o.hotel)}</b> ${tagOf(OFFER_STATUS, o.status)}<br>
    <span class="small">${esc([o.room, o.rooms ? '× ' + o.rooms : '', o.meals].filter(Boolean).join(' '))}${o.check_in ? ` · ${fDate(o.check_in)} — ${fDate(o.check_out)}` : ''}</span><br>
    <span class="small">закупка: <b>${esc(price)}</b> · наличие: ${YN[o.available]} · до мечети: ${esc(o.distance || '?')} · автобус: ${YN[o.free_bus]} · счёт компании: ${YN[o.company_account]}${o.private ? ' · <span class="err">частник</span>' : ''}</span><br>
    <small class="muted">${esc(o.company || o.supplier_name || o.sender_name || '')}${o.note ? ' — ' + esc(o.note) : ''}${o.link ? ` · <a href="${esc(o.link)}" target="_blank" rel="noopener">объявление</a>` : ''}</small></div>
    ${o.status !== 'rejected' ? `<button class="btn sm" data-offrej="${o.id}" title="Не подходит">✕</button>` : ''}</div>`;
}

function tgCardHtml(d) {
  const t = d.tg, c = d.telegramUser || {};
  const ready = t.state === 'connected';
  const creds = `<details ${t.configured ? '' : 'open'}><summary><b>Ключи приложения Telegram</b> ${t.configured ? '<span class="tag green">есть</span>' : ''}</summary>
    <p class="muted small">Один раз: откройте <a href="https://my.telegram.org" target="_blank" rel="noopener">my.telegram.org</a>, войдите своим номером, откройте «API development tools», создайте приложение (название любое, например Wakil) и перепишите сюда <b>App api_id</b> и <b>App api_hash</b>.</p>
    <div class="grid c2"><div>${fieldHtml({ k: 'telegramUser.apiId', label: 'api_id' }, { telegramUser: c })}</div><div>${fieldHtml({ k: 'telegramUser.apiHash', label: 'api_hash', type: 'password' }, { telegramUser: c })}</div></div>
    <button class="btn" id="tgCredSave">Сохранить ключи</button></details>`;
  let body = '';
  if (ready) body = `<p>✅ Подключён: <b>${esc(t.me?.name || t.me?.username || '')}</b>${t.me?.phone ? ' · +' + esc(t.me.phone) : ''}</p><button class="btn sm danger" id="tgLogout">Выйти</button>`;
  else if (t.state === 'code') body = `<p>Telegram прислал код в приложение Telegram (или по SMS). Введите его здесь:</p><div class="row"><input id="tgCode" inputmode="numeric" autocomplete="one-time-code" placeholder="Код" style="max-width:160px"><button class="btn primary" id="tgCodeBtn">Войти</button></div>`;
  else if (t.state === 'password') body = `<p>На аккаунте стоит облачный пароль${t.hint ? ` (подсказка: ${esc(t.hint)})` : ''}. Введите его здесь — он уходит только в Telegram и нигде не сохраняется:</p><div class="row"><input id="tgPw" type="password" autocomplete="current-password" style="max-width:240px"><button class="btn primary" id="tgPwBtn">Войти</button></div>`;
  else if (t.configured) body = `<div class="row"><input id="tgPhone" placeholder="+7 900 000-00-00" value="${esc(c.phone || '')}" style="max-width:220px"><button class="btn primary" id="tgLogin">Получить код</button></div>`;
  return `<div class="card"><h2>🔵 Личный Telegram</h2>
    <p class="muted small">Бот читает только чаты и группы, которые вы отметите ниже как поставщиков, и пишет в них от вашего имени. Остальные ваши переписки он не видит. Telegram может ограничить аккаунт, если программа пишет слишком часто, поэтому бот пишет поставщикам не больше ${esc(d.broker?.maxDmPerHour ?? 30)} сообщений в час.</p>
    ${t.error ? `<p class="err small">${esc(t.error)}</p>` : ''}${body}${creds}</div>`;
}

function suppliersCardHtml(d) {
  const own = d.suppliers.filter((s) => !s.via_group);
  const auto = d.suppliers.filter((s) => s.via_group);
  const row = (s) => `<div class="lesson"><div class="txt"><b>${esc(s.name || s.chat_id)}</b> <small class="muted">${SUP_CH[s.channel] || esc(s.channel)}${s.is_group ? ' · группа' : ' · личный чат'}${s.offers ? ` · предложений: ${s.offers}` : ''}${s.last_msg ? ` · последнее: ${ago(s.last_msg)}` : ''}</small>
      ${s.via_group ? '' : `<label class="check small" style="margin:4px 0 0"><input type="checkbox" data-supreq="${s.id}" ${s.send_requests ? 'checked' : ''}> слать сюда запросы по заявкам</label>`}</div>
    <button class="btn sm danger" data-supdel="${s.id}" title="Бот перестанет читать этот чат">✕</button></div>`;
  return `<div class="card"><div class="row"><h2 class="grow" style="margin:0">🤝 Поставщики</h2>
      <button class="btn" data-supadd="waqr">＋ Из WhatsApp</button><button class="btn" data-supadd="tguser">＋ Из Telegram</button></div>
    <p class="muted small">Чаты и группы, где поставщики предлагают номера. Бот читает только их: собирает предложения, уточняет у поставщиков расстояние, автобус и цену, отправляет туда запросы по заявкам. Отвечает поставщику он всегда в личку, в группу пишет только запросы.</p>
    ${own.map(row).join('') || '<p class="muted small">Пока никого. Нажмите «＋ Из WhatsApp» или «＋ Из Telegram».</p>'}
    ${auto.length ? `<details style="margin-top:8px"><summary class="small">Переписка в личке с участниками групп (${auto.length})</summary>${auto.map(row).join('')}</details>` : ''}</div>`;
}

function sourcingsCardHtml(d) {
  if (!d.sourcings.length) return `<div class="card"><h2>📋 Заявки поставщикам</h2><p class="muted small">Когда бот соберёт у клиента все данные заявки, он отправит запрос поставщикам, а через ${esc(d.broker?.summaryMinutes ?? 60)} мин пришлёт вам в Telegram сводку предложений.</p></div>`;
  return `<div class="card"><h2>📋 Заявки поставщикам</h2>${d.sourcings.map((s) => {
    const p = s.params;
    return `<details class="lesson" style="display:block"><summary><b>№${s.id}</b> ${tagOf(SRC_STATUS, s.status)} ${esc(s.client)} · ${esc(CITY[s.city] || s.city)}${p.hotel ? ', ' + esc(p.hotel) : ''} · ${fDate(p.check_in)} — ${fDate(p.check_out)} · предложений: ${s.offers.length} <small class="muted">${fTime(s.created_at)}</small></summary>
      <div class="small" style="margin:6px 0">Гостей: ${esc(p.guests ?? '?')} · номера: ${esc(p.rooms || '?')} · питание: ${esc(p.meals || '?')} · гражданство: ${esc(p.nationality || '?')}${p.location ? ' · ' + esc(p.location) : ''}<br>Запрос ушёл: ${esc(s.sent_to.join(', ') || 'никуда')}</div>
      <pre class="small" dir="rtl" style="white-space:pre-wrap;background:#f6f8f7;padding:8px;border-radius:8px">${esc(s.text_ar)}</pre>
      ${s.offers.map((o) => offerRow(o, o.id === s.best)).join('') || '<p class="muted small">Предложений пока нет.</p>'}
      <div class="row" style="margin-top:8px">${s.status !== 'closed' ? `<button class="btn sm" data-srcsum="${s.id}">📨 Прислать сводку сейчас</button><button class="btn sm" data-srcclose="${s.id}">Закрыть заявку</button>` : ''}</div></details>`;
  }).join('')}</div>`;
}

function dealsCardHtml(d) {
  return `<div class="card"><h2>🔥 Акции для статуса</h2><p class="muted small">Выгодные предложения из чатов поставщиков. Бот присылает каждое вам в Telegram; ответьте на него итоговой ценой для клиента — он подготовит текст для статуса WhatsApp.</p>
    ${d.deals.map((o) => `${offerRow(o, false)}${o.status_text ? `<div class="small" style="margin:-4px 0 10px 12px;white-space:pre-wrap;border-left:3px solid var(--line);padding-left:8px">${esc(o.status_text)}</div>` : ''}`).join('') || '<p class="muted small">Пока не было.</p>'}</div>`;
}

function rulesCardHtml(d) {
  const b = { broker: d.broker || {} };
  return `<div class="card"><h2>📏 Правила подбора</h2><p class="muted small">Бот следует этим правилам и урокам из «Обучения». Меняйте их своими словами.</p>
    ${fieldHtml({ k: 'broker.enabled', label: 'Бот собирает заявки и работает с поставщиками', type: 'check' }, b)}
    ${fieldHtml({ k: 'broker.clientRules', label: 'С клиентами', type: 'textarea', rows: 7 }, b)}
    ${fieldHtml({ k: 'broker.supplierRules', label: 'С поставщиками', type: 'textarea', rows: 6 }, b)}
    <div class="grid c2"><div>${fieldHtml({ k: 'broker.summaryMinutes', label: 'Сводка предложений через, минут', type: 'number' }, b)}</div><div>${fieldHtml({ k: 'broker.maxDmPerHour', label: 'Не больше сообщений поставщикам в час', type: 'number' }, b)}</div></div>
    <button class="btn primary" id="brokerSave">Сохранить</button></div>`;
}

async function pickChats(channel) {
  let d;
  try { d = await api(`/api/suppliers/chats?channel=${channel}`); } catch (e) { return toast(e.message, true); }
  modal(`<h2>Отметьте поставщиков — ${channel === 'tguser' ? 'Telegram' : 'WhatsApp'}</h2>
    <input id="chatFilter" placeholder="Поиск по названию" style="margin-bottom:8px">
    <div id="chatList" style="max-height:55vh;overflow:auto">${d.chats.map((c, i) => `<label class="check" data-name="${esc(String(c.name).toLowerCase())}"><input type="checkbox" data-i="${i}"> ${c.isGroup ? '👥' : '👤'} ${esc(c.name)}</label>`).join('') || '<p class="muted">Чатов не нашлось.</p>'}</div>
    <div class="row" style="margin-top:10px"><button class="btn primary" id="chatAdd">Отметить</button></div>`, (el) => {
    $('#chatFilter', el).oninput = (e) => { const q = e.target.value.toLowerCase(); $$('[data-name]', el).forEach((l) => { l.style.display = l.dataset.name.includes(q) ? '' : 'none'; }); };
    $('#chatAdd', el).onclick = (e) => busy(e.target, async () => {
      const picked = $$('input[data-i]:checked', el).map((i) => d.chats[Number(i.dataset.i)]);
      for (const c of picked) await api('/api/suppliers', { channel, chatId: c.chatId, name: c.name, isGroup: c.isGroup });
      closeModal(); toast(`Отмечено: ${picked.length}`); route();
    });
  });
}

PAGES.suppliers = async () => {
  const d = await api('/api/suppliers');
  main.innerHTML = `<div class="page-head"><div class="grow"><h1>Поставщики</h1><p class="muted">Бот — связующее звено: собирает заявку клиента, спрашивает поставщиков на арабском и передаёт вам предложения с закупочными ценами. Поставщика, наценку и итоговую цену выбираете вы.</p></div></div>
    <div class="grid c2"><div>${suppliersCardHtml(d)}${sourcingsCardHtml(d)}${dealsCardHtml(d)}</div><div>${tgCardHtml(d)}${rulesCardHtml(d)}</div></div>`;
  $$('[data-supadd]').forEach((b) => (b.onclick = () => pickChats(b.dataset.supadd)));
  $$('[data-supdel]').forEach((b) => (b.onclick = async () => { if (!confirm('Бот перестанет читать этот чат и слать туда запросы. Убрать?')) return; await api(`/api/suppliers/${b.dataset.supdel}/delete`, {}); route(); }));
  $$('[data-supreq]').forEach((i) => (i.onchange = async () => { await api(`/api/suppliers/${i.dataset.supreq}`, { send_requests: i.checked }); toast('Сохранено'); }));
  $$('[data-srcsum]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/sourcings/${b.dataset.srcsum}/summary`, {}); toast('Сводка отправлена вам'); route(); })));
  $$('[data-srcclose]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/sourcings/${b.dataset.srcclose}/close`, {}); route(); })));
  $$('[data-offrej]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/offers/${b.dataset.offrej}/reject`, {}); route(); })));
  const saveCfg = async (btn, patch) => busy(btn, async () => { await api('/api/settings', patch); toast('Сохранено'); route(); });
  $('#brokerSave').onclick = (e) => saveCfg(e.target, collect(e.target.closest('.card')));
  const credBtn = $('#tgCredSave');
  if (credBtn) credBtn.onclick = (e) => { const p = collect(e.target.closest('details')); p.telegramUser.apiId = String(p.telegramUser.apiId).trim(); p.telegramUser.apiHash = String(p.telegramUser.apiHash).trim(); saveCfg(e.target, p); };
  const after = (r) => { if (r.status?.error) toast(r.status.error, true); route(); };
  if ($('#tgLogin')) $('#tgLogin').onclick = (e) => busy(e.target, async () => { const phone = $('#tgPhone').value; await api('/api/settings', { telegramUser: { phone } }); after(await api('/api/tguser/login', { phone })); });
  if ($('#tgCodeBtn')) $('#tgCodeBtn').onclick = (e) => busy(e.target, async () => after(await api('/api/tguser/code', { code: $('#tgCode').value })));
  if ($('#tgPwBtn')) $('#tgPwBtn').onclick = (e) => busy(e.target, async () => after(await api('/api/tguser/password', { password: $('#tgPw').value })));
  if ($('#tgLogout')) $('#tgLogout').onclick = (e) => { if (confirm('Выйти из личного Telegram? Бот перестанет читать группы поставщиков.')) busy(e.target, async () => { await api('/api/tguser/logout', {}); route(); }); };
  if (d.sourcings.some((s) => s.status === 'open')) every(20000, () => { if (!document.querySelector('details[open]') && !document.activeElement?.matches('input,textarea')) route(); });
};
