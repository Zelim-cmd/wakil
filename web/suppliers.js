// Панель → Поставщики: что ждёт вашей кнопки (черновики, заявки), стоп, какие чаты и группы бот читает,
// личный Telegram, заявки поставщикам, акции для статуса.
// Пользуется общими помощниками из app.js ($, api, esc, toast, modal, fieldHtml, collect, busy…).
'use strict';

const SUP_CH = { waqr: '🟢 WhatsApp', tguser: '🔵 Telegram', test: '🧪 Проверка' };
const SRC_STATUS = { draft: ['Ждёт вашего «да»', 'gold'], open: ['Ждём предложения', 'blue'], summarized: ['Сводка у вас', 'gold'], closed: ['Закрыта', ''] };
const DRAFT_STATUS = { pending: ['Ждёт вас', 'gold'], sent: ['Отправлено', 'green'], skipped: ['Не отправлял', ''], expired: ['Устарел', ''], failed: ['Не ушло', 'red'] };
const OFFER_STATUS = { new: ['Новое', ''], asking: ['Не всё известно', ''], ready: ['Готово', 'green'], sent: ['У вас', 'gold'], approved: ['Одобрено', 'green'], rejected: ['Исключено', 'red'] };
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

function controlCardHtml(d) {
  const st = d.state || {};
  const pend = d.drafts.filter((x) => x.status === 'pending');
  const done = d.drafts.filter((x) => x.status !== 'pending');
  const draftRow = (x) => `<div class="lesson" style="display:block"><div class="txt"><b>${esc(x.name || x.chat_id)}</b> <small class="muted">${SUP_CH[x.channel] || esc(x.channel)} · ${fTime(x.created_at)}</small> ${tagOf(DRAFT_STATUS, x.status)}
      ${x.about ? `<br><span class="small">${esc(x.about)}</span>` : ''}${x.note ? `<br><small class="muted">${esc(x.note)}</small>` : ''}
      <pre class="small" dir="rtl" style="white-space:pre-wrap;background:#f6f8f7;padding:8px;border-radius:8px;margin:6px 0">${esc(x.text)}</pre></div>
    ${x.status === 'pending' ? `<div class="row"><button class="btn sm primary" data-drsend="${x.id}">📤 Отправить</button><button class="btn sm" data-dredit="${x.id}">✏️ Свой текст</button><button class="btn sm" data-drskip="${x.id}">✖️ Не надо</button></div>` : ''}</div>`;
  return `<div class="card"><div class="row"><h2 class="grow" style="margin:0">🎛 Что ждёт вас</h2>
      ${st.paused ? '<button class="btn primary" data-suppause="0" title="Бот снова будет предлагать черновики поставщикам">▶️ Снять стоп</button>' : '<button class="btn" data-suppause="1" title="Бот только читает чаты поставщиков и не предлагает черновиков">⏸ Стоп</button>'}</div>
    ${d.helperOn ? '' : `<p class="err small">⚠️ Telegram-помощник не подключён: черновики видны только здесь${d.ownerReachable ? ', уведомления идут на ваш WhatsApp' : ', а уведомления не доходят до вас совсем. Сводка акций подождёт, пока вы снова на связи'}. Подключить — <a href="#connect">«Подключения» → Telegram</a>.</p>`}
    <p class="small" style="white-space:pre-wrap">${esc(d.stateText || '')}</p>
    <p class="muted small">Бот сам поставщикам не пишет. Что он хотел бы написать — приходит вам черновиком (здесь и в Telegram-помощнике). Отправляется от вашего имени, только по вашей кнопке. Стоп для поставщиков не касается клиентов: пауза ответов клиентам — отдельно, в «Настройках» или /pause.</p>
    ${pend.map(draftRow).join('') || '<p class="muted small">Черновиков нет.</p>'}
    ${done.length ? `<details style="margin-top:8px"><summary class="small">Решённые за сутки (${done.length})</summary>${done.map(draftRow).join('')}</details>` : ''}
    ${d.outbox?.length ? `<details style="margin-top:8px"><summary class="small">Что ушло поставщикам за двое суток (${d.outbox.length})</summary>${d.outbox.map((m) => `<div class="small" style="margin:6px 0"><b>${esc(m.name || m.chat_id)}</b> <small class="muted">${SUP_CH[m.channel] || ''} · ${fTime(m.at)}</small><div dir="auto" style="white-space:pre-wrap">${esc(m.text)}</div></div>`).join('')}</details>` : ''}</div>`;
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
    <p class="muted small">Бот читает только чаты и группы, которые вы отметите как поставщиков. Пишет в них от вашего имени — только то, что вы отправили кнопкой. Остальные ваши переписки он не видит. Telegram может ограничить аккаунт, если программа пишет слишком часто, поэтому даже по кнопкам — не больше ${esc(d.broker?.maxDmPerHour ?? 10)} сообщений в час.</p>
    ${t.error ? `<p class="err small">${esc(t.error)}</p>` : ''}${body}${creds}</div>`;
}

function suppliersCardHtml(d) {
  const own = d.suppliers.filter((s) => !s.via_group);
  const auto = d.suppliers.filter((s) => s.via_group);
  const row = (s) => `<div class="lesson"><div class="txt"><b>${esc(s.name || s.chat_id)}</b> <small class="muted">${SUP_CH[s.channel] || esc(s.channel)}${s.is_group ? ' · группа' : ' · личный чат'}${s.offers ? ` · предложений: ${s.offers}` : ''}${s.last_msg ? ` · последнее: ${ago(s.last_msg)}` : ''}</small>
      ${s.owner_hold ? ' <span class="tag gold" title="Вы написали в этот чат сами — бот только читает и черновиков не предлагает">✋ ведёте сами</span>' : ''}
      ${s.via_group ? '' : `<label class="check small" style="margin:4px 0 0"><input type="checkbox" data-supreq="${s.id}" ${s.send_requests ? 'checked' : ''}> предлагать сюда запросы по заявкам (уходят по вашей кнопке)</label>`}</div>
    ${s.is_group ? '' : s.owner_hold ? `<button class="btn sm" data-suprel="${s.id}" title="Бот снова будет предлагать черновики для этого чата">🤖 Вернуть бота</button>` : `<button class="btn sm" data-suphold="${s.id}" title="Бот только читает этот чат">✋ Веду сам</button>`}
    <button class="btn sm danger" data-supdel="${s.id}" title="Бот перестанет читать этот чат">✕</button></div>`;
  return `<div class="card"><div class="row"><h2 class="grow" style="margin:0">🤝 Поставщики</h2>
      <button class="btn" data-supadd="waqr">＋ Из WhatsApp</button><button class="btn" data-supadd="tguser">＋ Из Telegram</button></div>
    <p class="muted small">Чаты и группы, где поставщики предлагают номера. Бот читает только их и собирает предложения. Уточнить расстояние, автобус и цену он предлагает вам черновиком; в группы и людям из групп сам не пишет. Если вы написали поставщику сами — бот в этом чате не вмешивается, пока вы не нажмёте «Вернуть бота».</p>
    ${own.map(row).join('') || '<p class="muted small">Пока никого. Нажмите «＋ Из WhatsApp» или «＋ Из Telegram».</p>'}
    ${auto.length ? `<details style="margin-top:8px"><summary class="small">Переписка в личке с участниками групп (${auto.length})</summary>${auto.map(row).join('')}</details>` : ''}</div>`;
}

function sourcingsCardHtml(d) {
  if (!d.sourcings.length) return `<div class="card"><h2>📋 Заявки поставщикам</h2><p class="muted small">Когда бот соберёт у клиента все данные заявки, он пришлёт вам запрос на арабском и список, кому он уйдёт. После вашего «Отправить» — через ${esc(d.broker?.summaryMinutes ?? 60)} мин сводка предложений в Telegram.</p></div>`;
  return `<div class="card"><h2>📋 Заявки поставщикам</h2>${d.sourcings.map((s) => {
    const p = s.params;
    return `<details class="lesson" style="display:block"><summary><b>№${s.id}</b> ${tagOf(SRC_STATUS, s.status)} ${esc(s.client)} · ${esc(CITY[s.city] || s.city)}${p.hotel ? ', ' + esc(p.hotel) : ''} · ${fDate(p.check_in)} — ${fDate(p.check_out)} · предложений: ${s.offers.length} <small class="muted">${fTime(s.created_at)}</small></summary>
      <div class="small" style="margin:6px 0">Гостей: ${esc(p.guests ?? '?')} · номера: ${esc(p.rooms || '?')} · питание: ${esc(p.meals || '?')} · гражданство: ${esc(p.nationality || '?')}${p.location ? ' · ' + esc(p.location) : ''}<br>${s.status === 'draft' ? 'Ещё не отправлен — ждёт вашего «да».' : `Запрос ушёл: ${esc(s.sent_to.join(', ') || 'никуда')}`}</div>
      <pre class="small" dir="rtl" style="white-space:pre-wrap;background:#f6f8f7;padding:8px;border-radius:8px">${esc(s.text_ar)}</pre>
      ${s.offers.map((o) => offerRow(o, o.id === s.best)).join('') || '<p class="muted small">Предложений пока нет.</p>'}
      <div class="row" style="margin-top:8px">${s.status === 'draft' ? `<button class="btn sm primary" data-srcsend="${s.id}">📤 Отправить в группу</button><button class="btn sm" data-srcclose="${s.id}">Не надо</button>` : s.status !== 'closed' ? `<button class="btn sm" data-srcsum="${s.id}">📨 Прислать сводку сейчас</button><button class="btn sm" data-srcclose="${s.id}">Закрыть заявку</button>` : ''}</div></details>`;
  }).join('')}</div>`;
}

function dealsCardHtml(d) {
  return `<div class="card"><h2>🔥 Акции для статуса</h2><p class="muted small">Выгодные предложения из чатов и групп поставщиков (Мекка и Медина). Лучшие по цене бот присылает вам в Telegram сводкой — в ${esc((d.broker?.dealDigestHours || [9, 19]).map((h) => h + ':00').join(' и '))}. «Уточнить» — черновик автору объявления; «В статус» — ответьте итоговой ценой, бот подготовит текст для статуса WhatsApp.</p>
    ${d.deals.map((o) => `${offerRow(o, false)}${o.status_text ? `<div class="small" style="margin:-4px 0 10px 12px;white-space:pre-wrap;border-left:3px solid var(--line);padding-left:8px">${esc(o.status_text)}</div>` : ''}`).join('') || '<p class="muted small">Пока не было.</p>'}</div>`;
}

function rulesCardHtml(d) {
  const b = { broker: d.broker || {} };
  return `<div class="card"><h2>📏 Правила подбора</h2><p class="muted small">Бот следует этим правилам и правилам из «Поведения бота». Меняйте их своими словами.</p>
    ${fieldHtml({ k: 'broker.enabled', label: 'Бот собирает заявки и работает с поставщиками', type: 'check' }, b)}
    ${fieldHtml({ k: 'broker.supplierSend', label: 'Сообщения поставщикам', type: 'select', options: [['approve', 'Только по моей кнопке (черновик мне)'], ['auto', 'Бот пишет в личку сам (не рекомендуется)']] }, b)}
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
  main.innerHTML = `<div class="page-head"><div class="grow"><h1>Поставщики</h1><p class="muted">Бот — помощник-посредник: собирает заявку клиента, готовит запрос поставщикам на арабском, разбирает их предложения и передаёт вам с закупочными ценами. Всё, что уходит поставщикам, отправляете вы кнопкой. Поставщика, наценку и итоговую цену выбираете вы.</p></div></div>
    <div class="grid c2"><div>${controlCardHtml(d)}${suppliersCardHtml(d)}${sourcingsCardHtml(d)}${dealsCardHtml(d)}</div><div>${tgCardHtml(d)}${rulesCardHtml(d)}</div></div>`;
  $$('[data-supadd]').forEach((b) => (b.onclick = () => pickChats(b.dataset.supadd)));
  $$('[data-supdel]').forEach((b) => (b.onclick = async () => { if (!confirm('Бот перестанет читать этот чат и слать туда запросы. Убрать?')) return; await api(`/api/suppliers/${b.dataset.supdel}/delete`, {}); route(); }));
  $$('[data-supreq]').forEach((i) => (i.onchange = async () => { await api(`/api/suppliers/${i.dataset.supreq}`, { send_requests: i.checked }); toast('Сохранено'); }));
  $$('[data-srcsum]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/sourcings/${b.dataset.srcsum}/summary`, {}); toast('Сводка отправлена вам'); route(); })));
  $$('[data-srcsend]').forEach((b) => (b.onclick = () => busy(b, async () => {
    try { const r = await api(`/api/sourcings/${b.dataset.srcsend}/send`, {}); toast(`Запрос ушёл: ${r.sent.join(', ')}${r.failed.length ? ` · не ушло: ${r.failed.length}` : ''}`); } catch (e) { toast(e.message, true); }
    route();
  })));
  $$('[data-suppause]').forEach((b) => (b.onclick = () => busy(b, async () => { await api('/api/suppliers/pause', { on: b.dataset.suppause === '1' }); toast(b.dataset.suppause === '1' ? 'Стоп для поставщиков' : 'Снова предлагаю черновики'); route(); })));
  $$('[data-suprel]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/suppliers/${b.dataset.suprel}/release`, {}); toast('Бот снова помогает в этом чате'); route(); })));
  $$('[data-suphold]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/suppliers/${b.dataset.suphold}/hold`, {}); toast('Бот в этом чате только читает'); route(); })));
  $$('[data-drsend]').forEach((b) => (b.onclick = () => busy(b, async () => {
    try { const r = await api(`/api/drafts/${b.dataset.drsend}/send`, {}); toast(`Отправлено: ${r.name}`); } catch (e) { toast(e.message, true); }
    route();
  })));
  $$('[data-drskip]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/drafts/${b.dataset.drskip}/skip`, {}).catch(() => {}); route(); })));
  $$('[data-dredit]').forEach((b) => (b.onclick = () => {
    const x = d.drafts.find((r) => String(r.id) === b.dataset.dredit);
    modal(`<h2>Свой текст для «${esc(x?.name || '')}»</h2><textarea id="drText" dir="auto" rows="6">${esc(x?.text || '')}</textarea>
      <div class="row" style="margin-top:10px"><button class="btn primary" id="drGo">📤 Отправить</button></div>`, (el) => {
      $('#drGo', el).onclick = (e) => busy(e.target, async () => {
        try { const r = await api(`/api/drafts/${b.dataset.dredit}/send`, { text: $('#drText', el).value }); toast(`Отправлено: ${r.name}`); closeModal(); route(); } catch (err) { toast(err.message, true); }
      });
    });
  }));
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
  if (d.sourcings.some((s) => s.status === 'open' || s.status === 'draft') || d.drafts.some((x) => x.status === 'pending')) every(20000, () => { if (!document.querySelector('details[open]') && !document.activeElement?.matches('input,textarea')) route(); });
};
