import { askAI } from './ai.js';
import { normalize } from './search.js';
import { CAR_FIELDS, REAL_CLIENT, now } from './db.js';

// ---------- Telegram ----------
export async function telegram(db, method, payload = {}, fetchFn = fetch, timeoutMs = 20000) {
  const token = db.settings().tg_token.trim();
  if (!token) throw new Error('Не указан токен Telegram-бота');
  const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) {
    if (res.status === 401 || res.status === 404) throw new Error('Telegram: неверный токен бота. Скопируйте его заново у @BotFather (вида 123456:ABC…)');
    if (res.status === 400 && /chat not found/i.test(j.description || '')) throw new Error('Telegram: чат не найден. Напишите своему боту любое сообщение и нажмите «Подключить Telegram»');
    throw new Error('Telegram: ' + (j.description || res.status));
  }
  return j.result;
}

// Telegram принимает до 4096 символов: длинное делим по строкам, ссылки не разрываем
export function splitText(text, max = 3900) {
  const parts = [];
  let cur = '';
  for (const line of String(text).split('\n')) {
    const pieces = line.length > max ? line.match(new RegExp(`[\\s\\S]{1,${max}}`, 'g')) : [line];
    for (const piece of pieces) {
      if (cur && cur.length + 1 + piece.length > max) { parts.push(cur); cur = piece; }
      else cur = cur ? cur + '\n' + piece : piece;
    }
  }
  if (cur || !parts.length) parts.push(cur);
  return parts;
}

async function telegramText(db, chat, text, fetchFn, extra = {}) {
  const parts = splitText(text);
  let last;
  for (const [i, part] of parts.entries()) last = await telegram(db, 'sendMessage', { chat_id: chat, text: part, ...(i === parts.length - 1 ? extra : {}) }, fetchFn);
  return last;
}

// Уведомление владельцу: Telegram (со звуком) и чат с собой в WhatsApp. true, если дошло хоть куда-то
export async function notifyOwner(db, wa, text, fetchFn = fetch) {
  const s = db.settings();
  const jobs = [];
  if (s.tg_token && s.tg_chat) jobs.push(telegramText(db, s.tg_chat.trim(), text, fetchFn));
  if (s.notify_owner && wa) jobs.push(wa.notifyOwner(text));
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') db.log('warn', 'Уведомление: ' + r.reason.message);
  return results.some(r => r.status === 'fulfilled');
}

// вопрос владельцу с кнопками (решения по видео из TikTok)
export async function telegramAsk(db, text, buttons, fetchFn = fetch) {
  const keyboard = buttons.map(row => row.map(b => ({ text: b.text, callback_data: b.data })));
  return telegramText(db, db.settings().tg_chat.trim(), text, fetchFn, { reply_markup: { inline_keyboard: keyboard } });
}

export async function findTelegramChat(db, fetchFn = fetch) {
  let updates;
  try { updates = await telegram(db, 'getUpdates', {}, fetchFn); }
  catch (e) {
    // уже подключено: сообщения читает Telegram-помощник программы, повторно искать чат не нужно
    if (/conflict/i.test(e.message) && db.settings().tg_chat) {
      await telegram(db, 'sendMessage', { chat_id: db.settings().tg_chat, text: '✅ Уведомления подключены' }, fetchFn);
      return { name: 'уже подключено' };
    }
    throw e;
  }
  const chat = updates.map(u => u.message?.chat).filter(c => c?.type === 'private').at(-1);
  if (!chat) throw new Error('Сначала напишите своему боту в Telegram любое сообщение, потом нажмите снова');
  db.saveSettings({ tg_chat: String(chat.id) });
  await telegram(db, 'sendMessage', { chat_id: chat.id, text: '✅ Уведомления подключены' }, fetchFn);
  return { name: chat.first_name || chat.username || String(chat.id) };
}

// ---------- сигнал об отключении ----------
export function createMonitor({ db, wa, notify, graceMs = 90_000, clock = Date.now }) {
  let downSince = 0, alerted = false;
  return async function tick() {
    const status = wa.state.status;
    if (status === 'подключен') {
      downSince = 0;
      if (alerted && await notify('✅ Бот снова подключён к WhatsApp')) alerted = false;
      return;
    }
    if (!db.settings().bot_enabled) return;
    downSince ||= clock();
    // флаг ставим только если уведомление дошло: без интернета повторим позже
    if (!alerted && clock() - downSince >= graceMs) alerted = await notify(`⚠️ Бот не подключён к WhatsApp (${status}). Проверьте компьютер.`);
  };
}

// ---------- добавление машины диктовкой ----------
const DICTATED = CAR_FIELDS.filter(f => !['status', 'specs', 'options_info', 'video_url'].includes(f));
export async function carFromText({ db, text, ai = askAI }) {
  if (!String(text || '').trim()) throw new Error('Сначала продиктуйте описание');
  const system = `Из надиктованного описания автомобиля заполни карточку. Верни только JSON с ключами: ${DICTATED.join(', ')}.
Правила: только то, что сказано; ничего не додумывай, неизвестное — пустая строка. brand и model латиницей (Toyota, Camry).
pledge — "да" или "нет", только если сказано про залог; pledge_bank — банк; pledge_amount — сумма залога числом.
painted — крашеные детали (сколько и какие), puttied — шпаклёванные.
year, price (тенге), mileage (км) — числа цифрами ("одиннадцать с половиной миллионов" = 11500000).
Все дефекты, замены, покраски и историю пиши в nuances, ничего не пропуская и не смягчая.`;
  const raw = await ai({ settings: db.settings(), makeSystem: () => system, history: [{ role: 'client', text: String(text).slice(0, 4000) }], log: db.log,
    parse: (r) => JSON.parse(String(r).slice(String(r).indexOf('{'), String(r).lastIndexOf('}') + 1)) });
  const car = {};
  for (const f of DICTATED) if (['string', 'number'].includes(typeof raw[f])) car[f] = String(raw[f]).trim();
  return car;
}

// ---------- лист ожидания ----------
const norm = (v) => normalize(v).trim();
export function wishMatches(wish, car) {
  if (car.status !== 'в наличии') return false;
  if (wish.brand && norm(wish.brand) !== norm(car.brand)) return false;
  if (wish.model && !norm(car.model).includes(norm(wish.model))) return false;
  if (wish.body && car.body && norm(wish.body) !== norm(car.body)) return false;
  if (wish.max_price && (!car.price || car.price > wish.max_price * 1.1)) return false;
  return !!(wish.brand || wish.model || wish.body || wish.max_price);
}

export function saveWish(db, chat, w) {
  const clean = (v) => String(v || '').trim().slice(0, 60);
  const wish = { brand: clean(w?.brand), model: clean(w?.model), body: clean(w?.body), max_price: Number(String(w?.max_price || '').replace(/\D/g, '')) || 0 };
  if (!wish.brand && !wish.model && !wish.body && !wish.max_price) return;
  // одна запись на клиента и модель: новое пожелание заменяет старое
  db.run('DELETE FROM wishes WHERE chat=? AND lower(brand)=lower(?) AND lower(model)=lower(?)', chat, wish.brand, wish.model);
  db.run('INSERT INTO wishes(chat,brand,model,body,max_price,created_at) VALUES(?,?,?,?,?,?)', chat, wish.brand, wish.model, wish.body, wish.max_price, now());
}

export function listWishes(db) {
  const cars = db.cars();
  return db.all('SELECT w.*, c.name, c.phone FROM wishes w LEFT JOIN clients c ON c.chat=w.chat ORDER BY w.id DESC')
    .map(w => ({ ...w, matches: cars.filter(c => wishMatches(w, c)).map(c => ({ id: c.id, title: `№${c.id} ${c.brand} ${c.model} ${c.year || ''}` })) }));
}

// ---------- статистика ----------
export function stats(db) {
  const since = (days) => new Date(Date.now() - days * 86400e3).toISOString();
  const n = (sql, ...a) => db.get(sql, ...a).n;
  const clients = db.all(`SELECT * FROM clients WHERE ${REAL_CLIENT}`);
  const count = (list) => Object.entries(list.reduce((a, k) => (k ? { ...a, [k]: (a[k] || 0) + 1 } : a), {})).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const interested = clients.flatMap(c => { try { return JSON.parse(c.interested); } catch { return []; } });
  const silent = db.all(`SELECT m.chat, m.text, c.name, c.phone FROM messages m JOIN clients c ON c.chat=m.chat
    WHERE m.id IN (SELECT MAX(id) FROM messages GROUP BY chat) AND m.role='bot' AND m.created_at<? ORDER BY m.id DESC LIMIT 20`, since(1));
  return {
    totals: [['Новых клиентов за 7 дней', n(`SELECT COUNT(*) n FROM clients WHERE first_contact>? AND ${REAL_CLIENT}`, since(7))],
      ['Новых клиентов за 30 дней', n(`SELECT COUNT(*) n FROM clients WHERE first_contact>? AND ${REAL_CLIENT}`, since(30))],
      ['Сообщений клиентов за 7 дней', n("SELECT COUNT(*) n FROM messages WHERE role='client' AND created_at>?", since(7))]],
    statuses: count(clients.map(c => c.status)),
    popular: count(interested.map(id => { const c = db.car(id); return c ? `№${c.id} ${c.brand} ${c.model}` : ''; })),
    missing: count(listWishes(db).filter(w => !w.matches.length).map(w => [w.brand, w.model, w.body, w.max_price ? `до ${w.max_price.toLocaleString('ru-RU')} ₸` : ''].filter(Boolean).join(' '))),
    silent
  };
}

// ---------- «ответить так» ----------
export function saveExample(db, { question, good }) {
  const q = String(question || '').trim().slice(0, 500), g = String(good || '').trim().slice(0, 800);
  if (!q || !g) throw new Error('Нужны вопрос клиента и ваш вариант ответа');
  db.run('INSERT INTO examples(question,good,created_at) VALUES(?,?,?)', q, g, now());
}

export function pickExamples(db, text, limit) {
  const words = (v) => new Set(norm(v).split(' ').filter(w => w.length > 3).map(w => w.slice(0, 5)));
  const q = words(text);
  return db.all('SELECT * FROM examples ORDER BY id DESC LIMIT 300')
    .map(e => ({ e, score: [...words(e.question)].filter(w => q.has(w)).length }))
    .sort((a, b) => b.score - a.score || b.e.id - a.e.id).slice(0, limit).map(x => x.e);
}
