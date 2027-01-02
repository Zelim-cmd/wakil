// Ручной редактор ролика: #reel/НОМЕР. Кадры, слова, субтитры, переходы и обложка — всё руками, с просмотром сразу.
// Счёт времени и кадра общий с монтажом (reelmath.mjs): что видно здесь, то и соберётся. Без библиотек.
import * as M from './reelmath.mjs';

const MOTIONS = [['zoom_in', 'Медленно приближать'], ['zoom_out', 'Медленно отдалять'], ['pan_right', 'Ехать вправо'], ['pan_left', 'Ехать влево'], ['pan_down', 'Ехать вниз'], ['pan_up', 'Ехать вверх'], ['none', 'Стоять на месте']];
const PICTURE = ['asset', 'from', 'to', 'shot', 'motion', 'keep_sound', 'volume', 'speed', 'zoom', 'x', 'y', 'back', 'clock', 'shows'];   // что переезжает вместе с картинкой; слова остаются на месте
const TABS = [['shot', 'Кадр'], ['words', 'Слова'], ['join', 'Переход'], ['subs', 'Субтитры'], ['cover', 'Начало'], ['files', 'Фото и видео']];
const clamp = (x, a, b) => Math.max(a, Math.min(b, x)), r1 = (x) => Math.round(x * 10) / 10, r2 = (x) => Math.round(x * 100) / 100;
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`, ru = (x) => String(r1(x)).replace('.', ',');
const many = (n, one, few, lots) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : lots}`;
const copy = (x) => JSON.parse(JSON.stringify(x));
let uid = 0, stop = () => {};                                   // stop — выключить прошлый открытый редактор

/** Слова фразы кусочками: слово и тире после него вместе. */
function bits(say) {
  const out = [];
  let lead = '';
  for (const t of String(say || '').split(/\s+/).filter(Boolean)) { if (M.bare(t) && !/^\[.*\]$/.test(t)) { out.push(lead + t); lead = ''; } else if (out.length && !/^\[/.test(t)) out[out.length - 1] += ` ${t}`; else lead += `${t} `; }
  return out;
}

PAGES.reel = async (id) => {
  stop();
  let S = await api(`/api/studio/edit/${Number(id)}`);
  const back = S.channel ? '#channel' : '#studio', backName = S.channel ? 'Канал' : 'Студия';
  if (S.locked || S.busy) return closedPage(S, back, backName, id);

  // ---------- состояние ----------
  const fit = (p) => { const x = copy(p); x.subs ||= {}; for (const s of x.scenes) s.id = ++uid; return x; };
  let P = fit(S.draft || S.plan), sel = 0, tab = 'shot', t = 0, playing = false, pps = 42, past = [], next = [], lastKey = '', lastAt = 0, T = null, dirty = false, saving = null, mode = 'swap', notes = S.notes, pick = 0, alive = true, tryUrl = '', until = 0, after = 0;
  const A = (s) => S.assets[s.asset - 1], start = () => P.intro || S.look.intro, startSec = () => clamp(Number(P.introSec) || S.look.introSec, 0.6, 5), subs = () => ({ ...S.look.subtitles, ...P.subs });

  /** Вся раскладка ролика заново: её же считает сервер перед монтажом. */
  function count() {
    const sh = start() === 'cover' ? 1 : 0, voice = M.composeVoice(S.bank, P.scenes.map((s) => s.say || '')), list = sh ? [{ cover: true, seconds: startSec(), say: '', motion: 'none' }, ...P.scenes] : P.scenes;
    const on = P.scenes.map((s, i) => (s.clock ? i : -1)).filter((i) => i >= 0), hold = P.road && on.at(-1) === P.scenes.length - 1 ? 2.2 : 0.4;
    const tl = M.buildTimeline(list, voice.words.map((w) => ({ ...w, part: w.part + sh })), voice.duration, { outroSec: hold }), joins = M.joinsOf(list, tl.scenes.map((x) => x.dur), S.look.video);
    const rows = tl.scenes.map((x, k) => ({ ...x, join: joins[k], from: x.start - joins[k].sec / 2, to: x.start + x.dur + (joins[k + 1]?.sec || 0) / 2, s: list[k], n: k - sh }));
    const u = subs(), loose = u.preset === 'plain' || u.preset === 'box';
    const shown = u.enabled === false ? [] : M.chunkWords(M.subtitleWords(tl.words, list, { shift: Number(u.shift) || 0 }), { perLine: loose ? Math.max(4, Number(u.perLine || 3) + 3) : Math.max(1, Number(u.perLine || 3)), maxChars: Number(u.maxChars) || (loose ? 34 : Math.max(10, Math.round(18 * (76 / Math.max(40, u.size))))) });
    const chunks = shown.map((c, i) => { const n = shown[i + 1]; let b = c.at(-1).end + 0.15; if (n) b = n[0].start - b < 0.35 ? n[0].start : Math.min(b, n[0].start); return { words: c, from: c[0].start, to: b }; });
    const hook = start() === 'plate' && P.hook ? { text: P.hook, from: 0, to: Math.max(1.5, Math.min(3.2, rows[0].dur - 0.1)), big: true } : null;
    const plates = [...(hook ? [hook] : []), ...rows.filter((x) => x.s.text).map((x, k) => ({ text: x.s.text, from: x.start + (x === rows[0] && hook ? hook.to + 0.1 : 0.25), to: x.start + x.dur - 0.15 }))];
    T = { sh, voice, rows, total: tl.total, words: tl.words, chunks, plates, talks: P.scenes.some((s) => (s.say || '').trim()) };
  }
  const rowOf = (i) => T.rows[i + T.sh], picked = () => P.scenes[sel];
  /** Сколько секунд звучат слова кадра. */
  const voiced = (i) => { const v = rowOf(i)?.voice; return v ? v.to - v.from : 0; };

  /** Любая правка: запомнить, что было, поменять, показать, сохранить. key — одно движение ползунка это одна отмена. */
  function change(fn, { key = '', quiet = false } = {}) {
    const was = JSON.stringify(P);
    fn(P);
    if (JSON.stringify(P) === was) return;
    if (!key || key !== lastKey || Date.now() - lastAt > 1500) { past.push({ p: was, sel }); if (past.length > 80) past.shift(); }
    lastKey = key; lastAt = Date.now(); next = [];
    sel = clamp(sel, 0, P.scenes.length - 1);
    later(); show(quiet);
  }
  function step(from, to) { const x = from.pop(); if (!x) return; to.push({ p: JSON.stringify(P), sel }); P = JSON.parse(x.p); sel = clamp(x.sel, 0, P.scenes.length - 1); lastKey = ''; later(); show(); }
  function later() { dirty = true; saved('Сохраняю…'); clearTimeout(saving); saving = setTimeout(save, 1100); }
  async function save() {
    if (!dirty || !alive) return;
    dirty = false;
    try { const r = await api(`/api/studio/edit/${S.id}/draft`, { plan: P, version: S.version }); notes = r.notes; drawNotes(); if (!dirty) saved('Правка сохранена'); } catch (e) { dirty = true; saved('Не сохранилось'); toast(e.message, true); }
  }
  const saved = (x) => { const el = $('#reSaved'); if (el) el.textContent = x; };

  // ---------- страница ----------
  main.innerHTML = `<div class="re" id="re">
    <div class="re-head"><a class="btn sm" href="${back}">← ${backName}</a><b class="grow">${esc(S.title)}</b><span class="muted small" id="reSaved">${S.draft ? 'Открыта ваша незаконченная правка' : ''}</span>
      <button class="btn sm" id="reUndo" title="Отменить">↩︎ Отменить</button><button class="btn sm" id="reRedo" title="Вернуть">↪︎</button><button class="btn sm" id="rePast">Версии</button><button class="btn primary" id="reBuild">Собрать ролик</button></div>
    <div id="reNotes"></div>
    <div class="re-work"><div class="re-view"><div class="re-stage" id="reStage"><div class="re-layers" id="reLayers"></div><div class="re-over" id="reOver"></div><div class="re-wait hidden" id="reWait"><span class="spin"></span> Готовлю видео для просмотра</div></div>
        <div class="re-play"><button class="btn sm" id="rePrev" title="К прошлому кадру">⏮</button><button class="btn primary sm" id="rePlay">▶ Смотреть</button><button class="btn sm" id="reNext" title="К следующему кадру">⏭</button><span class="small" id="reTime"></span></div></div>
      <div class="re-side card"><div class="re-tabs" id="reTabs">${TABS.map(([k, n]) => `<button data-tab="${k}">${n}</button>`).join('')}</div><div id="rePane"></div></div></div>
    <div class="re-line card"><div class="row re-tools"><b id="reSum"></b><span class="grow" id="reVoice"></span><button class="btn sm" id="reMode"></button><button class="btn sm" id="reMinus" title="Мельче">−</button><button class="btn sm" id="rePlus" title="Крупнее">+</button></div>
      <div class="re-scroll" id="reScroll"><div class="re-track" id="reTrack"></div></div>
      <p class="muted small re-hint">Нажмите на кадр, чтобы его настроить. Потяните за правый край, чтобы растянуть. Чтобы поменять местами, зажмите кадр и перетащите на другой.</p></div></div>`;
  const stage = $('#reStage'), layersEl = $('#reLayers'), over = $('#reOver'), track = $('#reTrack'), scroll = $('#reScroll'), pane = $('#rePane');

  // ---------- просмотр ----------
  const layers = new Map(), sounds = new Map();
  let ctx = null, nodes = [], t0 = 0, c0 = 0, seenChunk = '', box = { w: 1, h: 1 };
  const measure = () => { const r = stage.getBoundingClientRect(); box = { w: r.width || 1, h: r.height || 1 }; stage.style.setProperty('--k', box.w / 1080); };
  function layer(row) {
    const s = row.s, a = s.cover ? null : A(s), key = s.cover ? 'cover' : `${s.id}:${s.asset}:${a?.view || ''}`;
    let L = layers.get(key);
    if (L) return L;
    const el = document.createElement('div'), url = s.cover ? tryUrl || S.cover : a?.view;
    el.className = 're-layer';
    L = { key, el, pic: null, ground: null, film: a?.kind === 'video' && !!url };
    if (url) {
      if (!s.cover) { L.ground = document.createElement('canvas'); L.ground.width = 27; L.ground.height = 48; L.ground.className = 're-ground'; el.append(L.ground); }
      L.pic = document.createElement(L.film ? 'video' : 'img');
      if (L.film) { L.pic.playsInline = true; L.pic.muted = true; L.pic.preload = 'auto'; }
      L.pic.src = url; L.pic.draggable = false;
      el.append(L.pic);
    } else el.innerHTML = `<div class="re-none">${s.cover ? esc(P.hook || 'Обложка') : a?.lost ? 'Файл потерялся' : 'Готовлю…'}</div>`;
    layersEl.append(el);
    layers.set(key, L);
    return L;
  }
  /** Положить кадр на экран так, как его положит монтаж. */
  function place(L, row, at) {
    const s = row.s;
    if (!L.pic || s.cover) return;
    const a = A(s), long = row.to - row.from, cam = M.cameraOf(a, s, { fill: S.look.video.fill, motion: S.look.video.motion, seconds: long }), q = clamp((at - row.from) / long, 0, 1), mix = (k) => cam.from[k] + (cam.to[k] - cam.from[k]) * q, c = { x: mix('x'), y: mix('y'), z: mix('z') }, p = M.placeOf(a, c), size = M.sizeOf(a);
    L.pic.style.cssText = `width:${size.w * 100}%;height:${size.h * 100}%;transform:translate(${p.left * box.w}px,${p.top * box.h}px) scale(${c.z})`;
    const blur = M.backOf(s, S.look.video.fill) === 'blur' && c.z < size.full - 0.01;
    L.ground.style.display = blur ? '' : 'none'; L.el.style.background = blur ? '#000' : S.look.video.field;
    if (blur && (!L.drawn || L.film)) try { const g = L.ground.getContext('2d'), w = L.pic.videoWidth || L.pic.naturalWidth, h = L.pic.videoHeight || L.pic.naturalHeight; if (w) { const k = Math.max(27 / w, 48 / h); g.drawImage(L.pic, (27 - w * k) / 2, (48 - h * k) / 2, w * k, h * k); L.drawn = true; } } catch {}
    if (!L.film) return;
    const v = L.pic, piece = M.pieceOf(a, s, long), want = Math.min(piece.from + Math.max(0, at - row.from) * piece.speed, piece.from + piece.len - 0.02), ends = (at - row.from) * piece.speed >= piece.len;
    const gain = s.keep_sound === false || !a.hasAudio ? 0 : ((s.volume ?? (T.talks ? S.look.video.origVolume : S.look.video.origVolumeNoVoice)) / 100) * (row.voice ? 0.4 : 1);
    if (playing && !ends && at >= row.from) {
      v.playbackRate = piece.speed; v.muted = gain <= 0; v.volume = clamp(gain, 0, 1);
      if (Math.abs(v.currentTime - want) > 0.35 && !v.seeking) v.currentTime = want;
      if (v.paused) v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
    } else { if (!v.paused) v.pause(); if (Math.abs(v.currentTime - want) > 0.05 && !v.seeking) v.currentTime = want; }
  }
  const soft = (dir, q) => `linear-gradient(${dir}, #000 ${q * 150 - 50}%, transparent ${q * 150}%)`;
  /** Переход: q от 0 до 1. Похоже на то, что нарисует монтаж. */
  function blend(kind, q, a, b) {
    const sa = a.style, sb = b.style, mask = (m) => { sb.maskImage = m; sb.webkitMaskImage = m; };
    const go = { slide: [-1, 0], slideright: [1, 0], slideup: [0, -1], slidedown: [0, 1] }[kind];
    if (go) { sa.transform = `translate(${go[0] * q * 100}%,${go[1] * q * 100}%)`; sb.transform = `translate(${-go[0] * (1 - q) * 100}%,${-go[1] * (1 - q) * 100}%)`; return; }
    if (kind === 'black' || kind === 'white') { layersEl.style.background = kind === 'black' ? '#000' : '#fff'; sa.opacity = clamp(1 - 2 * q, 0, 1); sb.opacity = clamp(2 * q - 1, 0, 1); return; }
    if (kind === 'zoom') { sa.transform = `scale(${1 + q * 5})`; sb.opacity = clamp(q * 2 - 1, 0, 1); return; }
    if (kind === 'wipe') { sb.clipPath = `inset(0 0 0 ${(1 - q) * 100}%)`; return; }
    if (kind === 'soft') return mask(soft('to left', q));
    if (kind === 'diag') return mask(soft('to top left', q));
    if (kind === 'doors') { const h = q * 75; return mask(`linear-gradient(to right, transparent ${50 - h}%, #000 ${75 - h}%, #000 ${25 + h}%, transparent ${50 + h}%)`); }
    if (kind === 'circle') return mask(`radial-gradient(circle, #000 ${q * 120 - 30}%, transparent ${q * 120}%)`);
    if (kind === 'blur' || kind === 'pixel') { sa.filter = `blur(${q * box.w * 0.04}px)`; sb.filter = `blur(${(1 - q) * box.w * 0.04}px)`; }
    sb.opacity = q;
  }
  const clean = (el) => { const s = el.style; s.opacity = ''; s.transform = ''; s.clipPath = ''; s.maskImage = ''; s.webkitMaskImage = ''; s.filter = ''; };
  function draw() {
    const live = new Set(), on = T.rows.filter((x) => t >= x.from - 1e-6 && t < x.to), now = on.length ? on : [T.rows.at(-1)], ahead = T.rows[T.rows.indexOf(now.at(-1)) + 1];
    layersEl.style.background = '#000';
    now.forEach((row, k) => { const L = layer(row); live.add(L.key); clean(L.el); L.el.style.visibility = 'visible'; L.el.style.zIndex = k + 1; place(L, row, t); });
    if (now.length > 1) { const b = now.at(-1), a = now.at(-2); blend(b.join.kind, clamp((t - b.from) / Math.max(0.01, b.join.sec), 0, 1), layer(a).el, layer(b).el); }
    // следующий кадр готовим заранее, чтобы он не моргнул
    if (ahead) { const L = layer(ahead); live.add(L.key); L.el.style.visibility = 'hidden'; L.el.style.zIndex = 0; if (!playing || ahead.from - t < 1.5) { const was = playing; playing = false; place(L, ahead, ahead.from); playing = was; } }
    for (const [k, L] of layers) if (!live.has(k)) { if (L.film) { L.pic.pause(); L.pic.removeAttribute('src'); L.pic.load(); } L.el.remove(); layers.delete(k); }
    $('#reWait').classList.toggle('hidden', !now.some((x) => !x.s.cover && !A(x.s)?.view && !A(x.s)?.lost));
    // слова и подписи
    const c = T.chunks.find((x) => t >= x.from && t < x.to), i = c ? Math.max(0, c.words.findLastIndex((w) => t >= w.start)) : -1, plate = T.plates.filter((x) => t >= x.from && t < x.to), key = `${c?.from}|${i}|${plate.map((x) => x.text).join()}|${JSON.stringify(P.subs)}`;
    if (key !== seenChunk) { seenChunk = key; over.innerHTML = plate.map((x) => `<div class="re-plate ${S.look.plates ? '' : 'dark'} ${x.big ? 'big' : ''} ${T.talks ? '' : 'wide'}"><span>${esc(x.text)}</span></div>`).join('') + (c ? subHtml(c, i) : ''); }
    $('#reTime').textContent = `${clock(t)} из ${clock(T.total)}`;
    const head = $('#reHead'); if (head) head.style.left = `${t * pps}px`;
  }
  function subHtml(c, i) {
    const u = subs(), k = 1 / 1.219, up = (x) => (u.uppercase ? x.toLocaleUpperCase('ru-RU') : x), boxed = u.preset === 'box', place = u.position === 'top' ? `top:${u.margin}%` : u.position === 'middle' ? 'top:50%;transform:translateY(-50%)' : `bottom:${u.margin}%`;
    return `<div class="re-sub" style="${place};font-family:'${esc(u.font)}';font-size:calc(var(--k) * ${u.size * k}px);color:${u.color};${boxed ? '' : `-webkit-text-stroke:calc(var(--k) * ${u.outlineWidth * 2}px) ${u.outline};`}"><span ${boxed ? `style="background:${u.boxColor}b8;padding:.15em .4em;-webkit-box-decoration-break:clone;box-decoration-break:clone"` : ''}>${c.words.map((w, n) => (u.preset === 'highlight' ? n === i : u.preset === 'karaoke' && n <= i) ? `<i style="color:${u.highlight}">${esc(up(w.text))}</i>` : esc(up(w.text))).join(' ')}</span></div>`;
  }
  async function sound(e) {
    if (!sounds.has(e.id)) sounds.set(e.id, fetch(e.url).then((r) => r.arrayBuffer()).then((b) => new Promise((ok, no) => ctx.decodeAudioData(b, ok, no))).catch(() => { sounds.delete(e.id); return null; }));
    return sounds.get(e.id);
  }
  async function play(from = t, to = 0, rest = from) {
    halt();
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume();
    const need = [...new Set(T.voice.cuts.map((c) => c.e))], got = new Map(await Promise.all(need.map(async (e) => [e, await sound(S.bank[e])])));
    if (!alive) return;
    t = from >= T.total - 0.1 ? 0 : from; until = to; after = rest; playing = true; t0 = t; c0 = ctx.currentTime + 0.08;
    for (const row of T.rows) if (row.voice) for (const c of T.voice.cuts) {
      const a = Math.max(c.at, row.voice.from), b = Math.min(c.at + c.to - c.from, row.voice.to), buf = got.get(c.e);
      let when = row.start + a - row.voice.from, off = c.from + a - c.at, len = b - a;
      if (len <= 0 || !buf) continue;
      if (when < t) { off += t - when; len -= t - when; when = t; }
      if (len <= 0) continue;
      const n = ctx.createBufferSource(); n.buffer = buf; n.connect(ctx.destination); n.start(c0 + when - t, off, len); nodes.push(n);
    }
    $('#rePlay').textContent = '⏸ Пауза';
    requestAnimationFrame(tick);
  }
  function halt() { playing = false; for (const n of nodes) try { n.stop(); } catch {} nodes = []; const b = $('#rePlay'); if (b) b.textContent = '▶ Смотреть'; }
  function tick() {
    if (!alive || !playing) return;
    t = t0 + Math.max(0, ctx.currentTime - c0);
    if (t >= T.total || (until && t >= until)) { t = until ? after : T.total - 0.02; halt(); draw(); return; }
    const row = T.rows.findLast((x) => t >= x.start);
    if (row && row.n >= 0 && row.n !== sel && !until) { sel = row.n; mark(); }
    draw();
    const x = t * pps - scroll.scrollLeft;
    if (x > scroll.clientWidth * 0.8 || x < 0) scroll.scrollLeft = t * pps - scroll.clientWidth * 0.2;
    requestAnimationFrame(tick);
  }
  function seek(x, keep = false) { const was = playing; halt(); t = clamp(x, 0, Math.max(0, T.total - 0.02)); draw(); if (was && keep) play(t); }
  // видео на паузе дочитывается не сразу: перерисуем, когда кадр пришёл
  const idle = setInterval(() => { if (alive && !playing && document.contains(stage)) draw(); }, 250);

  // ---------- лента ----------
  /** Кадры видео в ряд: at(x) — какая секунда видео на x-м пикселе. */
  function frames(q, w, h, at) { const fw = (q.w * h) / q.h, out = []; for (let x = 0; x < w; x += fw) { const i = clamp(Math.floor(at(x) / q.step), 0, q.n - 1); out.push(`<i style="left:${x}px;width:${Math.ceil(fw)}px;height:${h}px;background-image:url('${q.url}');background-size:${q.n * fw}px ${h}px;background-position:-${i * fw}px 0"></i>`); } return out.join(''); }
  function thumbs(row) {
    const a = A(row.s), w = Math.max(8, row.dur * pps - 4);
    if (!a) return '';
    if (a.kind !== 'video') return a.view ? `<div class="re-th" style="background-image:url('${a.view}')"></div>` : '';
    if (!a.strip) return '';
    const piece = M.pieceOf(a, row.s, row.to - row.from);
    // лента снята раз в полсекунды: берём только те снимки, что внутри куска, иначе по краям виден соседний план
    const st = a.strip.step, lo = Math.ceil(piece.from / st) * st, hi = Math.floor((piece.from + piece.len) / st) * st, tidy = (v) => (lo <= hi ? clamp(v, lo, hi) + 0.001 : v);
    return `<div class="re-th film">${frames(a.strip, w, 62, (x) => tidy(piece.from + (x / pps) * piece.speed))}</div>`;
  }
  function drawTrack() {
    const W = Math.ceil(T.total * pps) + 60, every = pps >= 30 ? 1 : pps >= 14 ? 2 : 5, fresh = new Set(T.voice.missing);
    track.style.width = `${W}px`;
    track.innerHTML = `<div class="re-ruler" id="reRuler">${Array.from({ length: Math.floor(T.total / every) + 1 }, (_, i) => `<span style="left:${i * every * pps}px">${i % (every === 1 ? 5 : 2) ? '' : clock(i * every)}</span>`).join('')}</div>
      ${T.rows.map((x) => `<div class="re-block ${x.n < 0 ? 'cover' : ''} ${x.n === sel ? 'on' : ''}" data-i="${x.n}" style="left:${x.start * pps}px;width:${Math.max(10, x.dur * pps - 2)}px" title="${x.n < 0 ? 'Обложка' : `Кадр ${x.n + 1}`}, ${ru(x.dur)} с">${x.n < 0 ? `<div class="re-th" style="background-image:url('${tryUrl || S.cover}')"></div>` : thumbs(x)}
        <b>${x.n < 0 ? 'Обложка' : x.n + 1}</b>${x.dur * pps < (x.n < 0 ? 100 : 56) ? '' : `<em>${ru(x.dur)}</em>`}${x.n >= 0 && x.s.say ? `<p class="${fresh.has(x.n) ? 'new' : ''}">${esc(x.s.say.replace(/\[[^\]]*\]/g, ''))}</p>` : x.n >= 0 ? '<p class="mute">без слов</p>' : ''}<u data-edge="${x.n}" title="Растянуть"></u></div>`).join('')}
      ${T.rows.slice(1).map((x) => `<button class="re-join ${x.join.kind === 'cut' ? 'cut' : ''}" data-join="${x.n}" style="left:${x.start * pps}px" title="Переход: ${esc(M.transitionOf(x.join.kind).name)}">${x.join.kind === 'cut' ? '│' : '◆'}</button>`).join('')}
      <div class="re-playhead" id="reHead" style="left:${t * pps}px"></div>`;
    $('#reSum').textContent = `${many(P.scenes.length, 'кадр', 'кадра', 'кадров')}, ${clock(T.total)}`;
    $('#reVoice').innerHTML = fresh.size ? `<span class="tag gold">Новые слова: ${fresh.size}</span> <button class="btn sm" id="reSay">🎙 Озвучить и послушать</button>` : '';
    $('#reMode').textContent = T.talks && mode === 'swap' ? 'Двигаю: только картинку' : 'Двигаю: кадр со словами';
    $('#reMode').classList.toggle('hidden', !T.talks);
    $('#reUndo').disabled = !past.length; $('#reRedo').disabled = !next.length;
    const say = $('#reSay'); if (say) say.onclick = () => speak([...fresh].map((i) => P.scenes[i].say), say);
  }
  const mark = () => { $$('.re-block', track).forEach((el) => el.classList.toggle('on', Number(el.dataset.i) === sel)); if (['shot', 'words', 'join'].includes(tab) && !pane.contains(document.activeElement)) drawPane(); };
  function drawNotes() { const n = $('#reNotes'); if (n) n.innerHTML = notes.length ? `<div class="ch-note warn small">${notes.map((x) => `<div>${esc(x)}</div>`).join('')}</div>` : ''; }
  function show(quiet = false) {
    // на экране остаётся тот же кадр, даже если раскладка сдвинулась
    const old = T.rows.findLast((x) => t >= x.start), off = old ? t - old.start : 0;
    count();
    const now = old && T.rows.find((x) => (old.s.cover ? x.s.cover : x.s.id === old.s.id));
    if (now) t = now.start + Math.min(off, Math.max(0, now.dur - 0.05));
    t = clamp(t, 0, Math.max(0, T.total - 0.02)); seenChunk = ''; if (playing) halt(); drawTrack(); if (!quiet) drawPane(); draw();
  }
  /** Чтобы выбранный кадр было видно на ленте. */
  const reveal = () => { const r = rowOf(sel), a = r.start * pps, b = a + Math.min(r.dur * pps, scroll.clientWidth * 0.6); if (a < scroll.scrollLeft || b > scroll.scrollLeft + scroll.clientWidth) scroll.scrollTo({ left: Math.max(0, a - scroll.clientWidth * 0.2), behavior: 'smooth' }); };
  const choose = (i, { go = true, to = '' } = {}) => { sel = clamp(i, 0, P.scenes.length - 1); if (to) tab = to; else if (!['shot', 'words', 'join'].includes(tab)) tab = 'shot'; if (go) { const r = rowOf(sel); seek(r.start + Math.min(r.join.sec / 2 + 0.05, r.dur / 2)); } mark(); drawPane(); reveal(); };

  // ---------- правки кадров ----------
  const swap = (i, j) => change((p) => { const a = p.scenes[i], b = p.scenes[j]; if (!T.talks) { p.scenes[i] = b; p.scenes[j] = a; [a.enter, b.enter] = [b.enter, a.enter]; } else for (const k of PICTURE) { const x = a[k]; a[k] = b[k]; b[k] = x; } sel = j; });
  const carry = (i, to) => change((p) => { const [x] = p.scenes.splice(i, 1), at = to > i ? to - 1 : to; p.scenes.splice(at, 0, x); sel = at; });
  /** Отдать или забрать слова у следующего кадра: n > 0 — этот кадр длиннее на n слов. */
  function shiftWords(p, i, n) {
    const a = p.scenes[i], b = p.scenes[i + 1], x = bits(a.say), y = bits(b?.say), all = [...x, ...y], at = clamp(x.length + n, 1, all.length - 1);
    if (!b || !x.length || !y.length || at === x.length) return;
    a.say = all.slice(0, at).join(' '); b.say = all.slice(at).join(' ');
    // свои субтитры двигаем так же, если слов в них столько же
    if (typeof a.sub === 'string' && typeof b.sub === 'string') { const s = [...a.sub.split(/\s+/), ...b.sub.split(/\s+/)].filter(Boolean); if (s.length === all.length) { a.sub = s.slice(0, at).join(' '); b.sub = s.slice(at).join(' '); } }
  }
  /** Растянуть кадр i до секунды x ролика. */
  function stretch(p, i, x, base) {
    const row = base.rows[i + base.sh], s = p.scenes[i];
    if (i < 0) { p.introSec = r1(clamp(x - row.start, 0.6, 5)); return 'обложка'; }
    const last = i === p.scenes.length - 1, nextTalks = !last && bits(p.scenes[i + 1].say).length;
    if (!bits(s.say).length) { s.seconds = r1(clamp(x - row.start - (last ? 0.4 : 0), 0.5, 20)); return `${ru(s.seconds)} с`; }
    if (nextTalks && !M.holdOf(s)) {
      const mineN = bits(s.say).length, ws = base.words.filter((w) => w.part === i + base.sh || w.part === i + 1 + base.sh);
      let best = mineN, gap = Infinity;
      for (let k = 1; k < ws.length; k++) { const d = Math.abs(ws[k - 1].end - x); if (d < gap) { gap = d; best = k; } }
      shiftWords(p, i, best - mineN);
      return `до слова «${bits(p.scenes[i].say).at(-1).replace(/[^\p{L}\p{N}-]/gu, '')}»`;
    }
    const talk = row.voice ? row.voice.to - row.voice.from : 0;
    s.hold = r1(clamp(x - row.start - talk - (last ? 0.4 : 0), 0, M.MAX_HOLD));
    return s.hold ? `после слов ещё ${ru(s.hold)} с` : 'ровно под слова';
  }
  /** Разделить кадр в точке просмотра; asset — вторую половину показать другим материалом. */
  function split(asset = 0, from = 0) {
    const i = sel, row = rowOf(i), s = P.scenes[i], words = T.words.filter((w) => w.part === i + T.sh), n = bits(s.say).length, at = t > row.start + 0.3 && t < row.start + row.dur - 0.3 ? t : row.start + row.dur / 2;
    if (words.length && n < 2) return toast('Здесь одно слово, делить нечего', true);
    change((p) => {
      const a = p.scenes[i], b = copy(a), film = A(a)?.kind === 'video', piece = M.pieceOf(A(a), a, row.to - row.from);
      b.id = ++uid; b.enter = { kind: 'cut', sec: 0.35 }; b.text = null;
      let cut = at;
      if (words.length) { let k = 1, gap = Infinity; for (let j = 1; j < n; j++) { const d = Math.abs((words[j - 1]?.end ?? 0) - at); if (d < gap) { gap = d; k = j; } } const w = bits(a.say); cut = words[k - 1]?.end ?? at; a.say = w.slice(0, k).join(' '); b.say = w.slice(k).join(' '); delete a.hold; if (typeof a.sub === 'string' && a.sub) { const q = a.sub.split(/\s+/), m = Math.round((q.length * k) / n); a.sub = q.slice(0, m).join(' '); b.sub = q.slice(m).join(' '); } }
      else { a.seconds = r1(Math.max(0.5, at - row.start)); b.seconds = r1(Math.max(0.5, row.dur - a.seconds)); }
      if (asset) put(b, asset, from); else if (film) b.from = r2(Math.min(piece.from + (cut - row.from) * piece.speed, A(a).duration - 0.5));
      p.scenes.splice(i + 1, 0, b); sel = i + 1;
    });
    const r = rowOf(sel); seek(r.start + 0.05);
  }
  function put(s, asset, from = 0) { for (const k of ['zoom', 'x', 'y', 'back', 'speed', 'volume', 'to', 'shot', 'shows']) delete s[k]; s.asset = asset; s.from = r2(from); s.clock = false; s.keep_sound = true; if (S.assets[asset - 1].kind === 'image' && (!s.motion || s.motion === 'none')) s.motion = 'zoom_in'; }
  function insert(asset, from = 0) { change((p) => { const s = { id: ++uid, asset, from: 0, say: '', text: null, seconds: 3, motion: 'zoom_in', keep_sound: true }; put(s, asset, from); p.scenes.splice(sel + 1, 0, s); sel += 1; }); choose(sel); }
  function remove() {
    if (P.scenes.length < 2) return toast('Это единственный кадр', true);
    const i = sel, s = P.scenes[i], cut = (keep) => { change((p) => { const [x] = p.scenes.splice(i, 1); if (keep && x.say) { const a = p.scenes[i - 1], b = p.scenes[i]; if (a) { a.say = [a.say, x.say].filter(Boolean).join(' '); if (typeof a.sub === 'string') delete a.sub; } else { b.say = [x.say, b.say].filter(Boolean).join(' '); if (typeof b.sub === 'string') delete b.sub; } } sel = Math.max(0, i - 1); }); closeModal(); choose(sel); };
    if (!s.say) return cut(false);
    modal(`<h2>Убрать кадр ${i + 1}?</h2><p>На нём диктор говорит: «${esc(s.say)}»</p><div class="row"><button class="btn primary" id="rmKeep">Убрать кадр, слова оставить</button><button class="btn danger" id="rmAll">Убрать вместе со словами</button></div><p class="muted small">Если слова оставить, они прозвучат на соседнем кадре.</p>`, (m) => { $('#rmKeep', m).onclick = () => cut(true); $('#rmAll', m).onclick = () => cut(false); });
  }

  // ---------- настройки справа ----------
  const slider = (k, label, v, a, b, st, text) => `<label class="re-s"><span>${label}</span><output data-o="${k}">${text}</output><input type="range" data-s="${k}" min="${a}" max="${b}" step="${st}" value="${v}"></label>`;
  const chips = (k, list, v) => `<div class="re-chips">${list.map(([id, n]) => `<button class="btn sm ${id === v ? 'on' : ''}" data-c="${k}" data-v="${esc(id)}">${esc(n)}</button>`).join('')}</div>`;
  const small = (act, text, more = '') => `<button class="btn sm" data-a="${act}" ${more}>${text}</button>`;
  function drawPane() {
    $$('#reTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    pane.innerHTML = { shot: paneShot, words: paneWords, join: paneJoin, subs: paneSubs, cover: paneCover, files: paneFiles }[tab]();
  }
  function paneShot() {
    const s = picked(), a = A(s), row = rowOf(sel), film = a.kind === 'video', z = M.zoomOf(a, s, S.look.video.fill), size = M.sizeOf(a), talk = voiced(sel), piece = film ? M.pieceOf(a, s, row.to - row.from) : null, more = P.scenes.length - 1;
    return `<div class="row"><b>Кадр ${sel + 1}</b><span class="muted small grow">${esc(a.about || a.name)}</span></div>
      <div class="re-acts">${small('replace', '🔄 Заменить')}${small('left', '◀ Местами с прошлым', sel ? '' : 'disabled')}${small('right', 'Местами со следующим ▶', sel < more ? '' : 'disabled')}${small('split', '✂️ Разделить')}${small('twin', '⧉ Повторить')}${small('remove', '🗑 Убрать')}</div>
      <h3>Сколько держится</h3>${talk ? `<p class="small muted">Слова звучат ${ru(talk)} с. Кадр держится ${ru(row.dur)} с.</p>${slider('hold', 'Держать после слов, чтобы рассмотрели', M.holdOf(s), 0, M.MAX_HOLD, 0.1, `${ru(M.holdOf(s))} с`)}
        ${sel < more && bits(P.scenes[sel + 1].say).length ? `<div class="re-acts">${small('less', '− слово: отдать следующему кадру', bits(s.say).length > 1 ? '' : 'disabled')}${small('more', '+ слово: забрать у следующего', bits(P.scenes[sel + 1].say).length > 1 ? '' : 'disabled')}</div>` : ''}` : slider('seconds', 'Длительность', s.seconds || 3, 0.5, 20, 0.1, `${ru(s.seconds || 3)} с`)}
      ${film ? (s.clock && P.road ? `<h3>Кусок видео</h3><p class="small">На этом кадре идут часы дороги, поэтому кусок и скорость заданы.</p>${small('unclock', 'Убрать часы')}` : `<h3>Какой кусок видео</h3>${a.strip ? `<div class="re-film" id="reFilm"><div>${frames(a.strip, pane.clientWidth, 54, (x) => (x / pane.clientWidth) * a.duration)}</div>${(a.shots || []).map((x) => `<b style="left:${(x / a.duration) * 100}%"></b>`).join('')}<i class="win" style="left:${(piece.from / a.duration) * 100}%;width:${Math.max(2, (piece.len / a.duration) * 100)}%"></i></div>` : ''}
        ${slider('from', 'Начать с', piece.from, 0, Math.max(0.1, r1(a.duration - 0.5)), 0.1, clockTenth(piece.from))}${a.moments.length > 1 ? `<div class="re-chips">${a.moments.slice(0, 14).map((m) => `<button class="btn sm ${m.bad || m.ad ? 'bad' : ''}" data-a="moment" data-v="${m.from}" title="${m.ad ? 'Видна чужая реклама или цены' : m.bad ? 'Кадр плохого качества' : ''}">${clock(m.from)} ${esc(String(m.seen).slice(0, 34))}</button>`).join('')}</div>` : ''}
        <p class="small muted">Скорость</p>${chips('speed', [['0.5', 'вдвое медленнее'], ['1', 'обычная'], ['1.5', '1,5×'], ['2', '2×'], ['3', '3×']], String(M.speedOf(s)))}${(a.shots || []).length ? '<p class="small muted">Белые черточки на ленте: здесь в видео меняется место.</p>' : ''}${piece.stuck > 0.3 ? `<p class="small re-bad">${s.shot ? 'Дальше в видео уже другое место' : 'Видео короче кадра'}: последние ${ru(piece.stuck)} с картинка будет стоять.</p>` : ''}`) : `<h3>Движение</h3><select data-f="motion">${MOTIONS.map(([k, n]) => `<option value="${k}" ${k === (s.motion || 'zoom_in') ? 'selected' : ''}>${n}</option>`).join('')}</select>`}
      <h3>Размер и место</h3>${slider('zoom', 'Крупнее или мельче', z, 1, M.MAX_ZOOM, 0.01, `${Math.round(z * 100)}%`)}
      <div class="re-acts">${small('whole', 'Показать целиком')}${small('full', 'Во весь экран')}${small('auto', 'Вернуть как было')}</div><p class="small muted">Чтобы сдвинуть, потяните картинку пальцем или мышью прямо на экране слева.</p>
      ${z < size.full - 0.01 ? `<p class="small muted">Что вокруг картинки</p>${chips('back', [['field', 'Ровный цвет'], ['blur', 'Размытый фон']], M.backOf(s, S.look.video.fill))}` : ''}
      ${a.hasAudio ? `<h3>Звук этого видео</h3>${slider('volume', 'Громкость', volume(s), 0, 100, 5, volume(s) ? `${volume(s)}%` : 'выключен')}` : ''}`;
  }
  const clockTenth = (x) => `${clock(x)},${Math.floor((x % 1) * 10)}`, volume = (s) => (s.keep_sound === false ? 0 : Math.round(s.volume ?? (T.talks ? S.look.video.origVolume : S.look.video.origVolumeNoVoice)));
  function paneWords() {
    const s = picked(), miss = T.voice.missing.includes(sel), own = typeof s.sub === 'string';
    return `<div class="row"><b>Слова на кадре ${sel + 1}</b>${s.say ? `<span class="tag ${miss ? 'gold' : 'green'}">${miss ? 'ещё не озвучено' : 'озвучено'}</span>` : ''}</div>
      <label class="f"><span>Что говорит диктор</span><textarea data-f="say" rows="4" placeholder="Пусто: кадр без слов">${esc(s.say || '')}</textarea></label>
      <div class="re-acts">${small('listen', '▶ Послушать этот кадр')}${s.say ? small('say', miss ? '🎙 Озвучить и послушать' : '🎙 Прочитать заново') : ''}</div>
      <p class="small muted">Новые слова диктор прочитает и сам, когда нажмёте «Собрать ролик». Остальной голос не изменится.</p>
      <h3>Субтитры на этом кадре</h3>${chips('sub', [['same', 'Как говорит диктор'], ['own', 'Свой текст'], ['none', 'Без субтитров']], !own ? 'same' : s.sub || s.subOpen ? 'own' : 'none')}
      ${own && (s.sub || s.subOpen) ? `<label class="f"><textarea data-f="sub" rows="3">${esc(s.sub)}</textarea></label>` : ''}
      <h3>Надпись вверху кадра</h3><label class="f"><input data-f="text" maxlength="120" value="${esc(s.text || '')}" placeholder="Например: 5 минут до автобуса"></label>`;
  }
  function paneJoin() {
    if (!sel && !T.sh) return '<p>Перед первым кадром перехода нет. Выберите другой кадр.</p>';
    const row = rowOf(sel), j = row.join, sec = picked().enter?.sec || S.look.video.transitionSec;
    return `<div class="row"><b>Переход: ${sel ? `кадр ${sel} → кадр ${sel + 1}` : 'обложка → кадр 1'}</b><span class="grow"></span>${small('joinPlay', '▶ Посмотреть')}</div>
      <div class="re-joins">${M.TRANSITIONS.map((x) => `<button class="btn ${x.id === j.kind ? 'on' : ''}" data-a="join" data-v="${x.id}"><b>${esc(x.name)}</b><small>${esc(x.about)}</small></button>`).join('')}</div>
      ${j.kind === 'cut' ? '' : slider('joinSec', 'Длина перехода', sec, M.MIN_TRANS, M.MAX_TRANS, 0.05, `${String(r2(sec)).replace('.', ',')} с`)}
      <div class="re-acts">${small('joinAll', 'Такой же на всех стыках')}</div><p class="small muted">Здесь переход показан примерно. В готовом ролике он выглядит чище.</p>`;
  }
  function paneSubs() {
    const u = subs();
    return `<b>Субтитры во всём ролике</b>${chips('enabled', [['1', 'Показывать'], ['', 'Без субтитров']], u.enabled === false ? '' : '1')}
      ${u.enabled === false ? '' : `${slider('size', 'Размер букв', u.size, 50, 140, 2, Math.round(u.size))}<p class="small muted">Где на экране</p>${chips('position', [['bottom', 'Внизу'], ['middle', 'В середине'], ['top', 'Вверху']], u.position)}
      ${u.position === 'middle' ? '' : slider('margin', 'Отступ от края', u.margin, 3, 45, 1, `${Math.round(u.margin)}%`)}
      <div class="re-colors"><label><input type="color" data-f="color" value="${u.color}"> Буквы</label><label><input type="color" data-f="highlight" value="${u.highlight}"> Слово, которое звучит</label></div>
      <p class="small muted">Вид</p>${chips('preset', [['highlight', 'Подсвечивать слово'], ['plain', 'Простые'], ['box', 'На плашке']], u.preset)}
      ${slider('shift', 'Раньше или позже голоса', u.shift || 0, -1, 1, 0.05, shiftText(u.shift || 0))}${small('subsBack', 'Вернуть обычный вид')}`}`;
  }
  const shiftText = (x) => (Math.abs(x) < 0.03 ? 'вместе' : `${x < 0 ? 'раньше' : 'позже'} на ${String(r2(Math.abs(x))).replace('.', ',')} с`);
  function paneCover() {
    const now = start(), ph = P.photo ? S.assets[P.photo.asset - 1] : null;
    return `<b>С чего начинается ролик</b>${chips('intro', [...(S.channel ? [['cover', 'С обложки']] : []), ['plate', 'Заголовок на первом кадре'], ['none', 'Сразу с кадра']], now)}
      ${now === 'none' ? '' : `<label class="f"><span>Заголовок</span><input data-f="hook" maxlength="90" value="${esc(P.hook || '')}"></label>`}
      ${now === 'cover' ? `${slider('introSec', 'Сколько держать обложку', startSec(), 0.6, 5, 0.1, `${ru(startSec())} с`)}<p class="small muted">Фото на обложке: ${ph ? esc(ph.about || ph.name) : 'с первого кадра ролика'}</p>
        <div class="re-acts">${small('coverShot', `Взять кадр ${sel + 1}, который сейчас выбран`)}${small('coverDraw', '🖼 Показать новую обложку')}</div>${tryUrl || S.cover ? `<img class="re-cover" src="${tryUrl || S.cover}" alt="Обложка">` : ''}` : ''}`;
  }
  function paneFiles() {
    const used = new Map(); P.scenes.forEach((s, i) => used.set(s.asset, [...(used.get(s.asset) || []), i + 1]));
    const a = S.assets[pick - 1];
    return `<div class="row"><b class="grow">Ваши фото и видео</b><label class="btn sm">➕ Добавить<input type="file" id="reAdd" multiple hidden accept="video/*,image/*,.heic"></label>${S.channel ? small('shelf', '📦 Со склада') : ''}</div><p class="small muted" id="reAdded">${S.assets.length - used.size ? `Ещё не показаны: ${S.assets.length - used.size}` : 'Все материалы в ролике'}</p>
      ${a ? `<div class="re-pick"><b>${esc(a.about || a.name)}</b>${a.kind === 'video' && a.moments.length ? `<div class="re-chips">${a.moments.slice(0, 14).map((m) => `<button class="btn sm ${m.from === a.at ? 'on' : ''} ${m.bad || m.ad ? 'bad' : ''}" data-a="pickAt" data-v="${m.from}">${clock(m.from)} ${esc(String(m.seen).slice(0, 34))}</button>`).join('')}</div>` : ''}
        <div class="re-acts">${small('useReplace', `🔄 Вместо кадра ${sel + 1}`)}${small('useInside', `✂️ Внутрь кадра ${sel + 1}, на вторую половину слов`)}${small('useAfter', `➕ После кадра ${sel + 1}, без слов`)}</div></div>` : '<p class="small">Нажмите на фото или видео, чтобы поставить его в ролик.</p>'}
      <div class="re-files">${S.assets.map((x) => `<button data-a="pick" data-v="${x.n}" class="${x.n === pick ? 'on' : ''} ${used.has(x.n) ? '' : 'free'}" title="${esc(x.about || x.name)}">${x.kind === 'video' ? (x.strip ? `<i style="background-image:url('${x.strip.url}');background-size:${x.strip.n * 100}% 100%;background-position:${x.strip.n > 1 ? (Math.floor(x.strip.n / 3) / (x.strip.n - 1)) * 100 : 0}% 0"></i>` : '<i></i>') : `<i style="background-image:url('${x.view}');background-size:cover"></i>`}
        <span>${x.kind === 'video' ? `▶ ${clock(x.duration)}` : ''}</span><em>${used.has(x.n) ? `в кадре ${used.get(x.n).join(', ')}` : 'не показано'}</em></button>`).join('')}</div>`;
  }

  // ---------- что делают поля ----------
  /** Владелец сам ведёт кусок по видео: рядом со склейкой окно к ней прилипает, а границу плана, которую поставила программа, снимаем. */
  const setFrom = (v) => { const near = (A(picked()).shots || []).find((x) => Math.abs(x - v) < 0.2); v = near ? Math.round((near + 0.04) * 100) / 100 : r1(v); change(() => { picked().from = v; delete picked().shot; }, { key: `from:${picked().id}`, quiet: true }); return v; };
  const set = (k, v, key) => change(() => { if (v === undefined) delete picked()[k]; else picked()[k] = v; }, { key: key && `${key}:${picked().id}`, quiet: true });
  const style = (k, v) => change((p) => { p.subs[k] = v; }, { key: `subs:${k}`, quiet: true });
  const out = (k, text) => { const o = $(`[data-o="${k}"]`, pane); if (o) o.textContent = text; };
  pane.addEventListener('input', (e) => {
    const el = e.target, k = el.dataset.s, v = Number(el.value), f = el.dataset.f;
    if (k === 'hold') { set('hold', r1(v), k); out(k, `${ru(v)} с`); }
    if (k === 'seconds') { set('seconds', r1(v), k); out(k, `${ru(v)} с`); }
    if (k === 'from') { out(k, clockTenth(setFrom(Number(v)))); film(); const r = rowOf(sel); seek(r.start + r.join.sec / 2 + 0.02); }
    if (k === 'zoom') { set('zoom', r2(v), k); out(k, `${Math.round(v * 100)}%`); }
    if (k === 'volume') { change(() => { picked().volume = v; picked().keep_sound = v > 0; }, { key: `volume:${picked().id}`, quiet: true }); out(k, v ? `${v}%` : 'выключен'); }
    if (k === 'joinSec') { change(() => { picked().enter = { kind: rowOf(sel).join.kind, sec: r2(v) }; }, { key: `joinSec:${picked().id}`, quiet: true }); out(k, `${String(r2(v)).replace('.', ',')} с`); }
    if (k === 'introSec') { change((p) => { p.introSec = r1(v); }, { key: k, quiet: true }); out(k, `${ru(v)} с`); }
    if (k === 'size') { style('size', v); out(k, v); near(); }
    if (k === 'margin') { style('margin', v); out(k, `${v}%`); near(); }
    if (k === 'shift') { style('shift', r2(v)); out(k, shiftText(v)); }
    if (f === 'say') set('say', el.value, f);
    if (f === 'sub') set('sub', el.value, f);
    if (f === 'text') set('text', el.value || null, f);
    if (f === 'hook') change((p) => { p.hook = el.value; }, { key: f, quiet: true });
    if (f === 'color' || f === 'highlight') { style(f, el.value.toUpperCase()); near(); }
    if (f === 'motion') set('motion', el.value);
  });
  pane.addEventListener('change', (e) => { if (e.target.dataset.s || e.target.dataset.f === 'say') drawPane(); if (e.target.id === 'reAdd') upload([...e.target.files]); });
  /** Настраивают вид субтитров, а на экране пусто — покажем место, где слова есть. */
  const near = () => { if (!T.chunks.some((c) => t >= c.from && t < c.to) && T.chunks.length) { const c = T.chunks.reduce((a, b) => (Math.abs(b.from - t) < Math.abs(a.from - t) ? b : a)); seek(c.from + 0.05); } };
  const film = () => { const i = $('#reFilm .win'), a = A(picked()), row = rowOf(sel); if (!i) return; const p = M.pieceOf(a, picked(), row.to - row.from); i.style.left = `${(p.from / a.duration) * 100}%`; i.style.width = `${Math.max(2, (p.len / a.duration) * 100)}%`; };
  const showJoin = () => { const r = rowOf(sel); play(Math.max(0, r.start - 1), Math.min(T.total - 0.05, r.start + 1.2), r.start + r.join.sec / 2 + 0.05); };
  const look = (fn) => { change(() => fn(picked())); const r = rowOf(sel); if (t < r.start || t > r.start + r.dur) seek(r.start + r.join.sec / 2 + 0.05); };
  pane.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const a = b.dataset.a, v = b.dataset.v, c = b.dataset.c;
    if (c === 'speed') look((s) => { if (v === '1') delete s.speed; else s.speed = Number(v); });
    if (c === 'back') look((s) => { s.back = v; });
    if (c === 'sub') change(() => { const s = picked(); delete s.subOpen; if (v === 'same') delete s.sub; else if (v === 'none') s.sub = ''; else { s.sub ||= (s.say || '').replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim(); s.subOpen = true; } });
    if (c === 'enabled') change((p) => { p.subs.enabled = !!v; });
    if (c === 'position') { change((p) => { p.subs.position = v; if (v === 'top' && subs().margin < 20) p.subs.margin = 20; }); near(); }
    if (c === 'preset') { change((p) => { p.subs.preset = v; }); near(); }
    if (c === 'intro') { change((p) => { p.intro = v; }); seek(0); }
    if (a === 'left') { swap(sel, sel - 1); choose(sel); }
    if (a === 'right') { swap(sel, sel + 1); choose(sel); }
    if (a === 'split') split();
    if (a === 'twin') insert(picked().asset, picked().from || 0);
    if (a === 'remove') remove();
    if (a === 'replace') { tab = 'files'; pick = 0; drawPane(); }
    if (a === 'less') change((p) => shiftWords(p, sel, -1));
    if (a === 'more') change((p) => shiftWords(p, sel, 1));
    if (a === 'moment') look((s) => { s.from = Number(v); delete s.shot; });
    if (a === 'unclock') change((p) => { for (const s of p.scenes) s.clock = false; delete p.road; });
    if (a === 'whole') look((s) => { s.zoom = 1; s.x = 0.5; s.y = 0.5; });
    if (a === 'full') look((s) => { s.zoom = r2(M.sizeOf(A(s)).full + 0.004); });
    if (a === 'auto') look((s) => { for (const k of ['zoom', 'x', 'y', 'back']) { const was = S.plan.scenes.find((o) => o.asset === s.asset)?.[k]; if (was === undefined) delete s[k]; else s[k] = was; } });
    if (a === 'listen') { const r = rowOf(sel); play(r.start, r.start + r.dur, r.start + r.join.sec / 2 + 0.05); }
    if (a === 'say') speak([picked().say], b, sel);
    if (a === 'join') { change(() => { picked().enter = { kind: v, sec: picked().enter?.sec || S.look.video.transitionSec }; }); showJoin(); }
    if (a === 'joinPlay') showJoin();
    if (a === 'joinAll') { const j = { kind: rowOf(sel).join.kind, sec: picked().enter?.sec || S.look.video.transitionSec }; change((p) => { p.scenes.forEach((s) => { s.enter = { ...j }; }); }); toast(`На всех стыках: ${M.transitionOf(j.kind).name.toLowerCase()}`); }
    if (a === 'subsBack') change((p) => { p.subs = {}; });
    if (a === 'coverShot') { const s = picked(), r = rowOf(sel); change((p) => { p.photo = { asset: s.asset, ...(A(s).kind === 'video' ? { at: r2(Math.min(A(s).duration, M.pieceOf(A(s), s, r.to - r.from).from + 0.5)) } : {}) }; }); toast('Фото для обложки выбрано. Нажмите «Показать новую обложку»'); }
    if (a === 'coverDraw') busy(b, async () => { const r = await api(`/api/studio/edit/${S.id}/cover`, { plan: P }); tryUrl = r.url; const L = layers.get('cover'); if (L) { L.el.remove(); layers.delete('cover'); } drawTrack(); drawPane(); seek(0.2); });
    if (a === 'pick') { pick = Number(v); S.assets.forEach((x) => { delete x.at; }); drawPane(); pane.scrollTop = 0; }
    if (a === 'pickAt') { S.assets[pick - 1].at = Number(v); drawPane(); }
    const at = S.assets[pick - 1]?.at ?? S.assets[pick - 1]?.moments.find((m) => !m.bad && !m.ad)?.from ?? 0;
    if (a === 'useReplace') { look((s) => put(s, pick, at)); choose(sel, { to: 'files' }); toast(`Кадр ${sel + 1} заменён`); }
    if (a === 'useInside') { split(pick, at); tab = 'files'; drawPane(); }
    if (a === 'useAfter') { insert(pick, at); tab = 'files'; drawPane(); }
    if (a === 'shelf') shelf();
  });
  // лента куска видео: ведём окно пальцем
  pane.addEventListener('pointerdown', (e) => {
    const f = e.target.closest('#reFilm'); if (!f) return;
    e.preventDefault();
    const a = A(picked()), box1 = f.getBoundingClientRect(), long = M.pieceOf(a, picked(), rowOf(sel).to - rowOf(sel).from).len;
    const go = (x) => { const v = setFrom(clamp(((x - box1.left) / box1.width) * a.duration - long / 2, 0, Math.max(0, a.duration - long))); out('from', clockTenth(v)); const i = $('[data-s="from"]', pane); if (i) i.value = v; film(); const r = rowOf(sel); seek(r.start + r.join.sec / 2 + 0.02); };
    drag(e, (ev) => go(ev.clientX), () => drawPane()); go(e.clientX);
  });
  /** Вести указатель до отпускания, даже если он ушёл с элемента. */
  function drag(e, move, end) { const id1 = e.pointerId, m = (ev) => { if (ev.pointerId === id1) { ev.preventDefault(); move(ev); } }, u = (ev) => { if (ev.pointerId !== id1) return; removeEventListener('pointermove', m); removeEventListener('pointerup', u); removeEventListener('pointercancel', u); end?.(ev); }; addEventListener('pointermove', m, { passive: false }); addEventListener('pointerup', u); addEventListener('pointercancel', u); }

  // картинку двигают прямо на экране
  stage.addEventListener('pointerdown', (e) => {
    const row = T.rows.find((x) => t >= x.start && t < x.start + x.dur);
    if (playing || !row || row.n < 0 || !A(row.s)?.view) return;
    const i = row.n, s = P.scenes[i], a = A(s), z = M.zoomOf(a, s, S.look.video.fill), size = M.sizeOf(a), x0 = e.clientX, y0 = e.clientY, fx = s.x ?? 0.5, fy = s.y ?? 0.5;
    let moved = false;
    drag(e, (ev) => { const dx = (ev.clientX - x0) / box.w, dy = (ev.clientY - y0) / box.h; if (!moved && Math.hypot(dx, dy) < 0.012) return; moved = true; change(() => { s2(i).x = r2(clamp(fx - dx / z / size.w, 0, 1)); s2(i).y = r2(clamp(fy - dy / z / size.h, 0, 1)); if (!s2(i).zoom) s2(i).zoom = r2(z); }, { key: `move:${s.id}`, quiet: true }); }, () => { if (!moved) { sel = i; choose(i, { go: false }); } else if (tab === 'shot') drawPane(); });
  });
  const s2 = (i) => P.scenes[i];

  // ---------- лента: выбрать, растянуть, перетащить ----------
  // на телефоне лента листается пальцем; пока кадр поднят долгим нажатием, листать нельзя
  let flying = false;
  track.addEventListener('touchmove', (e) => { if (flying) e.preventDefault(); }, { passive: false });
  track.addEventListener('contextmenu', (e) => e.preventDefault());
  track.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    const at = (ev) => (ev.clientX - track.getBoundingClientRect().left) / pps;
    const joint = e.target.closest('[data-join]'); if (joint) return choose(Number(joint.dataset.join), { to: 'join' });
    if (e.target.closest('#reRuler')) { e.preventDefault(); seek(at(e)); return drag(e, (ev) => seek(at(ev))); }
    const edge = e.target.closest('[data-edge]');
    if (edge) {
      e.preventDefault();
      const i = Number(edge.dataset.edge), base = T, was = JSON.stringify(P), from = e.clientX, right = base.rows[i + base.sh].start + base.rows[i + base.sh].dur, tip = bubble();
      if (i >= 0) sel = i;
      let moved = false;
      return drag(e, (ev) => { if (!moved && Math.abs(ev.clientX - from) < 3) return; moved = true; P = JSON.parse(was); tip(ev, stretch(P, i, right + (ev.clientX - from) / pps, base)); show(true); }, () => { tip(); if (moved && JSON.stringify(P) !== was) { past.push({ p: was, sel }); next = []; lastKey = ''; later(); } show(); });
    }
    const block = e.target.closest('.re-block'); if (!block) return;
    const i = Number(block.dataset.i), touch = e.pointerType !== 'mouse', x0 = e.clientX, y0 = e.clientY;
    let on = false, target = null, timer = 0, off = false;
    const begin = () => { on = flying = true; block.classList.add('fly'); navigator.vibrate?.(15); };
    if (touch && i >= 0) timer = setTimeout(begin, 320);
    drag(e, (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      if (!on) { if (Math.hypot(dx, dy) < 6) return; if (touch || i < 0) { clearTimeout(timer); off = true; return; } begin(); }
      block.style.transform = `translate(${dx}px,${clamp(dy, -14, 14)}px)`;
      const x = at(ev), whole = mode === 'whole' || !T.talks;
      $$('.re-block.to, .re-gap', track).forEach((el) => (el.classList.contains('re-gap') ? el.remove() : el.classList.remove('to')));
      if (whole) { const k = P.scenes.findIndex((_, j) => x < rowOf(j).start + rowOf(j).dur / 2), g = k < 0 ? P.scenes.length : k; target = { gap: g }; const line = document.createElement('div'); line.className = 're-gap'; line.style.left = `${(g < P.scenes.length ? rowOf(g).start : T.total) * pps}px`; track.append(line); }
      else { const k = P.scenes.findIndex((_, j) => x >= rowOf(j).start && x < rowOf(j).start + rowOf(j).dur); target = k >= 0 && k !== i ? { swap: k } : null; if (target) $(`.re-block[data-i="${k}"]`, track)?.classList.add('to'); }
      const w = scroll.getBoundingClientRect(); if (ev.clientX > w.right - 40) scroll.scrollLeft += 12; else if (ev.clientX < w.left + 40) scroll.scrollLeft -= 12;
    }, () => {
      clearTimeout(timer); flying = false;
      if (!on) { if (off) return; if (i < 0) { tab = 'cover'; seek(0.2); drawPane(); return; } return choose(i, { to: ['shot', 'words', 'join'].includes(tab) ? tab : 'shot' }); }
      if (target?.swap >= 0) { swap(i, target.swap); choose(sel); toast(`Кадры ${i + 1} и ${target.swap + 1} поменялись местами`); } else if (target?.gap >= 0 && target.gap !== i && target.gap !== i + 1) { carry(i, target.gap); choose(sel); } else show();
    });
  });
  function bubble() { const el = document.createElement('div'); el.className = 're-tip'; document.body.append(el); return (ev, text) => { if (!ev) return el.remove(); el.textContent = text; el.style.left = `${clamp(ev.clientX, 60, innerWidth - 60)}px`; el.style.top = `${ev.clientY - 46}px`; }; }

  // ---------- голос, материалы, сборка ----------
  async function speak(says, btn, i = -1) {
    await busy(btn, async () => { await flush(); const r = await api(`/api/studio/edit/${S.id}/say`, { says, version: S.version }); S.bank = r.bank; show(); const row = rowOf(i >= 0 ? i : Math.max(0, P.scenes.findIndex((s) => s.say === says[0]))); play(Math.max(0, row.start - 0.4), i >= 0 ? row.start + row.dur : 0, row.start + row.join.sec / 2 + 0.05); });
  }
  const flush = async () => { clearTimeout(saving); if (dirty) await save(); };
  const fresh = (x) => { S.assets = x.assets.map((a) => ({ ...a, at: S.assets[a.n - 1]?.at })); S.room = x.room; };
  async function upload(files) {
    const info = $('#reAdded');
    for (const [k, f] of files.entries()) {
      if (info) info.innerHTML = `<span class="spin"></span> Загружаю ${k + 1} из ${files.length}: ${esc(f.name)}`;
      try { const r = await fetch(`/api/studio/edit/${S.id}/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'x-wakil': '1' }, body: f }), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Ошибка ${r.status}`); fresh(j); pick = S.assets.length; } catch (e) { toast(`${f.name}: ${e.message}`, true); }
    }
    if (alive && tab === 'files') drawPane();
  }
  async function shelf() {
    const { clips } = await api(`/api/studio/edit/${S.id}/clips`);
    modal(`<h2>Кадры со склада</h2>${clips.length ? `<div class="re-files">${clips.map((c) => `<button data-clip="${c.id}" title="${esc(c.about)}"><i style="background-image:url('${c.thumb}');background-size:cover"></i><span>${c.kind === 'video' ? `▶ ${clock(c.seconds)}` : ''}</span><em>${esc(c.about.slice(0, 40))}</em></button>`).join('')}</div>` : '<p class="muted">На складе нет других кадров этого отеля.</p>'}`, (m) => {
      $$('[data-clip]', m).forEach((b) => { b.onclick = () => busy(b, async () => { fresh(await api(`/api/studio/edit/${S.id}/clip`, { clip: Number(b.dataset.clip) })); pick = S.assets.length; closeModal(); tab = 'files'; drawPane(); }); });
    });
  }
  $('#reTabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) { tab = b.dataset.tab; drawPane(); if (tab === 'subs') near(); if (tab === 'cover') seek(0.2); } };
  $('#rePlay').onclick = () => (playing ? halt() : play());
  $('#rePrev').onclick = () => choose(sel - 1); $('#reNext').onclick = () => choose(sel + 1);
  $('#reUndo').onclick = () => step(past, next); $('#reRedo').onclick = () => step(next, past);
  $('#reMinus').onclick = () => zoomLine(1 / 1.35); $('#rePlus').onclick = () => zoomLine(1.35);
  const zoomLine = (k) => { const mid = scroll.scrollLeft / pps; pps = clamp(pps * k, 8, 160); drawTrack(); scroll.scrollLeft = mid * pps; };
  $('#reMode').onclick = () => { mode = mode === 'swap' ? 'whole' : 'swap'; drawTrack(); toast(mode === 'swap' ? 'Кадры меняются картинками, слова остаются на месте' : 'Кадр переезжает вместе со своими словами'); };
  $('#rePast').onclick = () => modal(`<h2>Версии ролика</h2><div class="lesson"><div class="txt">Ролик, который собран сейчас<div class="muted small">${clock(S.seconds)}</div></div><button class="btn sm" data-now>Вернуть к нему</button></div>${S.past.map((x) => `<div class="lesson"><div class="txt">${x.by === 'you' ? 'Ваша правка' : 'Смонтировал бот'}, ${esc(fTime(x.at))}<div class="muted small">${clock(x.seconds)}, ${many(x.scenes, 'кадр', 'кадра', 'кадров')}</div></div><button class="btn sm" data-past="${x.at}">Открыть</button></div>`).join('')}<p class="muted small">Версия откроется здесь, в редакторе. Ролик изменится, только когда вы нажмёте «Собрать ролик».</p>`, (m) => {
    const put1 = (p) => { change((x) => { for (const k of Object.keys(x)) delete x[k]; Object.assign(x, fit(p)); }); sel = 0; closeModal(); choose(0); };
    $('[data-now]', m).onclick = () => put1(S.plan);
    $$('[data-past]', m).forEach((b) => { b.onclick = () => busy(b, async () => put1((await api(`/api/studio/edit/${S.id}/past`, { at: Number(b.dataset.past) })).plan)); });
  });
  $('#reBuild').onclick = () => busy($('#reBuild'), async () => { halt(); clearTimeout(saving); dirty = false; await api(`/api/studio/edit/${S.id}/build`, { plan: P, version: S.version }); stop(); await route(); });
  const keys = (e) => {
    if (!document.contains(stage) || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || !$('#modal').classList.contains('hidden')) return;
    const z = (e.metaKey || e.ctrlKey) && e.code === 'KeyZ';
    if (z) { e.preventDefault(); if (e.shiftKey) step(next, past); else step(past, next); } else if (e.code === 'Space') { e.preventDefault(); if (playing) halt(); else play(); } else if (e.code === 'ArrowLeft') { e.preventDefault(); seek(t - (e.shiftKey ? 1 : 0.1)); } else if (e.code === 'ArrowRight') { e.preventDefault(); seek(t + (e.shiftKey ? 1 : 0.1)); } else if (e.code === 'Delete' || e.code === 'Backspace') { e.preventDefault(); remove(); }
  };
  const size = new ResizeObserver(() => { measure(); seenChunk = ''; draw(); }), leave = () => { if (dirty) navigator.sendBeacon || 0; if (dirty) fetch(`/api/studio/edit/${S.id}/draft`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json', 'x-wakil': '1' }, body: JSON.stringify({ plan: P, version: S.version }) }).catch(() => {}); };
  stop = () => { if (!alive) return; leave(); alive = false; halt(); clearInterval(idle); clearTimeout(saving); size.disconnect(); removeEventListener('keydown', keys); removeEventListener('pagehide', leave); removeEventListener('hashchange', stop); ctx?.close().catch(() => {}); };
  addEventListener('keydown', keys); addEventListener('pagehide', leave); addEventListener('hashchange', stop);
  // копии видео готовятся по одной: подхватываем, как появятся
  every(3500, async () => { if (S.assets.every((a) => a.ready || a.lost)) return; try { const x = await api(`/api/studio/edit/${S.id}`); if (!alive || !x.assets) return; if (JSON.stringify(x.assets.map((a) => [a.ready, a.view])) !== JSON.stringify(S.assets.map((a) => [a.ready, a.view]))) { fresh(x); drawTrack(); if (!pane.contains(document.activeElement)) drawPane(); draw(); } } catch {} });
  count(); measure(); size.observe(stage); drawNotes(); drawTrack(); drawPane(); draw();
  document.fonts?.load(`40px "${subs().font}"`).then(() => { seenChunk = ''; draw(); }).catch(() => {});
};

/** Ролик собирается или править его нельзя. */
async function closedPage(S, back, backName, id) {
  const html = (x) => `<div class="page-head"><a class="btn sm" href="${back}">← ${backName}</a><h1 class="grow">${esc(x.title || 'Ролик')}</h1></div><div class="card re-closed">${x.busy ? `<p><span class="spin"></span> <b>Собираю ролик</b></p><p class="muted">${esc(x.step || 'начинаю')}. Обычно это несколько минут, страницу можно закрыть.</p>` : `<p>${esc(x.locked)}.</p>`}${x.video ? `<video src="${x.video}" ${x.cover ? `poster="${x.cover}"` : ''} controls playsinline preload="metadata"></video>` : ''}</div>`;
  main.innerHTML = html(S);
  if (!S.busy) return;
  const here = location.hash;
  let done = false;
  every(2500, async () => {
    const x = await api(`/api/studio/edit/${Number(id)}`).catch(() => null);
    if (!x || done || location.hash !== here) return;
    if (x.busy || /собирается|пишет текст/.test(x.locked || '')) { const p = $('.re-closed .muted'); if (p) p.textContent = `${x.step || 'заканчиваю'}. Обычно это несколько минут, страницу можно закрыть.`; return; }
    done = true;
    await route();
    if (x.error) return toast(`Не собралось: ${x.error}`, true);
    modal(`<h2>Ролик собран</h2><video class="re-done" src="${x.video}" controls playsinline autoplay></video><div class="row" style="margin-top:10px"><button class="btn" data-close>Править дальше</button><a class="btn primary" href="${back}" data-close>${S.channel ? 'К посту: опубликовать' : 'К роликам'}</a></div>`);
    addEventListener('hashchange', closeModal, { once: true });
  });
}
