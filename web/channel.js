// Панель → Канал: подключение Telegram-канала с отелями, как писать посты, подготовить пост, что уже было.
// Пользуется общими помощниками из app.js ($, api, esc, toast, fieldHtml, collect, busy…).
'use strict';

const POST_STATUS = { pending: ['Ждёт вас в Telegram', 'gold'], publishing: ['Публикуется', 'blue'], published: ['В канале', 'green'], skipped: ['Не публиковали', ''] };

function channelCardHtml(d) {
  const c = d.settings, t = d.telegram;
  if (t.state !== 'connected' || !t.bound) return `<div class="card"><h2>📣 Канал</h2><p>Посты приходят вам через Telegram-помощника, а он ещё не подключён.</p><a class="btn primary" href="#connect">Подключить помощника</a></div>`;
  if (c.chatId) return `<div class="card"><h2>📣 Канал</h2><p><span class="dot on"></span> Подключён: <b>${esc(c.title || c.chatId)}</b>${c.username ? ` · <a href="https://t.me/${esc(c.username)}" target="_blank" rel="noopener">t.me/${esc(c.username)}</a>` : ''}</p>
    <p class="muted small">Сам бот ничего не публикует: каждый пост сначала приходит вам, в канал он уходит по кнопке «Опубликовать».</p>
    <button class="btn danger" id="chOff">Отключить канал</button></div>`;
  return `<div class="card"><h2>📣 Подключить канал</h2><ol>
      <li>В Telegram откройте свой канал → «Управление каналом» → «Администраторы» → «Добавить администратора».</li>
      <li>Найдите <b>@${esc(t.bot)}</b>. Из прав оставьте только <b>«Публикация сообщений»</b>.</li>
      <li>Бот сам спросит вас в Telegram, подключить ли канал. Нажмите «Да».</li></ol>
    <details><summary class="small">Бот не спросил?</summary><div class="row" style="margin-top:8px"><input id="chAddr" class="grow" placeholder="@адрес_канала" autocomplete="off"><button class="btn" id="chOn">Подключить по адресу</button></div></details></div>`;
}

PAGES.channel = async () => {
  const d = await api('/api/tg-channel');
  const cfg = { tgChannel: d.settings };
  const ready = d.telegram.state === 'connected' && d.telegram.bound;
  main.innerHTML = `<div class="page-head"><div class="grow"><h1>Канал</h1><p class="muted">Бот пишет короткие посты об отелях по вашим карточкам и присылает их вам в Telegram.</p></div></div>
    <div class="grid c2"><div>${channelCardHtml(d)}
      <div class="card"><h2>✍️ Новый пост</h2>${d.hotels.length ? `<p class="muted small">Сначала те отели, о которых в канале ещё не было. 🖼 есть проверенные фото, 💰 цена действует.</p>
        <div class="row"><select id="chHotel" class="grow">${d.hotels.map((h) => `<option value="${h.id}">${esc(h.name)}${h.photos ? ' 🖼' : ''}${h.price ? ' 💰' : ''}${h.postedAt ? ' · уже был' : ''}</option>`).join('')}</select>
        <button class="btn primary" id="chMake" ${ready ? '' : 'disabled'}>Написать</button></div>` : '<p class="muted">Карточек отелей пока нет.</p>'}</div>
      <div class="card"><h2>🗂 Последние посты</h2>${d.posts.map((p) => { const [label, color] = POST_STATUS[p.status] || [p.status, '']; return `<details class="lesson" style="display:block"><summary><b>${esc(p.hotel || 'отель удалён')}</b> <span class="tag ${color}">${esc(label)}</span> <small class="muted">${fTime(p.decided_at || p.created_at)}</small></summary>
        <div class="small" style="white-space:pre-wrap;margin:8px 0">${esc(p.text)}</div>${p.link ? `<a class="small" href="${esc(p.link)}" target="_blank" rel="noopener">Открыть в канале</a>` : ''}</details>`; }).join('') || '<p class="muted small">Пока не было.</p>'}</div></div>
    <div><div class="card" id="chForm"><h2>📏 Как писать</h2>
      ${fieldHtml({ k: 'tgChannel.footer', label: 'Последняя строка каждого поста: куда писать за бронью', type: 'textarea', rows: 2, ph: 'Забронировать: wa.me/79990000000', hint: 'Ставится как есть, бот её не меняет.' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.prices', label: 'Ставить цену, если её срок в карточке не вышел', type: 'check' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.voice', label: 'Голос канала', type: 'textarea', rows: 6, ph: 'Опишите словами или вставьте один-два поста, которые вам нравятся' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.rules', label: 'Ваши правила для постов', type: 'textarea', rows: 5, ph: 'Например: всегда писать, есть ли автобус до мечети' }, cfg)}
      <button class="btn primary" id="chSave">Сохранить</button></div></div></div>`;
  $('#chSave').onclick = (e) => busy(e.target, async () => { await api('/api/settings', collect($('#chForm'))); toast('Сохранено'); });
  if ($('#chMake')) $('#chMake').onclick = (e) => busy(e.target, async () => { try { await api('/api/tg-channel/draft', { hotelId: Number($('#chHotel').value) }); toast('Пишу. Черновик придёт вам в Telegram через минуту-две'); } catch (err) { toast(err.message, true); } });
  if ($('#chOn')) $('#chOn').onclick = (e) => busy(e.target, async () => { try { const r = await api('/api/tg-channel/connect', { chat: $('#chAddr').value }); toast(`Подключён: ${r.title}`); route(); } catch (err) { toast(err.message, true); } });
  if ($('#chOff')) $('#chOff').onclick = async () => { if (!confirm('Отключить канал? Посты в нём останутся, новые публиковаться не будут.')) return; await api('/api/tg-channel/disconnect', {}); route(); };
};
