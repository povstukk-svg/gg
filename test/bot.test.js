import { createMonitor, carFromText, saveWish, listWishes, saveExample, notifyOwner, findTelegramChat, stats } from '../src/features.js';
import { fullCar } from '../src/prompt.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createBrain, repetition, stripIds } from '../src/brain.js';
import { rankCars, parseBudget } from '../src/search.js';
import { askAI, parseReply, resetCooldown } from '../src/ai.js';
import { createWeb, parseCsv, toCsv } from '../src/web.js';
import { createSimulator } from '../src/simulator.js';
import { carCard } from '../src/cards.js';

function setup(answer = {}) {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-')));
  db.log = () => {};
  db.saveSettings({ bot_enabled: true, test_mode: false, debounce_sec: 3600 });
  const camry = db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018, price: '11 500 000', body: 'седан' });
  db.saveCar({ brand: 'Hyundai', model: 'Accent', year: 2020, price: 6500000, body: 'седан' });
  fs.mkdirSync(db.photoDir(camry.id), { recursive: true });
  for (const f of ['1.jpg', '2.jpg']) fs.writeFileSync(path.join(db.photoDir(camry.id), f), 'x');
  const sent = [], notes = [], prompts = [];
  const transport = { sendText: async (c, t) => sent.push(t), sendMedia: async (c, f) => sent.push('IMG ' + path.basename(f)), typing: async () => {}, notifyOwner: async t => notes.push(t) };
  const ai = async ({ makeSystem }) => { prompts.push(makeSystem(false)); return parseReply(JSON.stringify({ reply: 'ответ', ...answer })); };
  const brain = createBrain({ db, transport, ai, delay: async () => {} });
  const say = async (text, phone = '77011112233') => { brain.incoming({ chat: phone + '@s.whatsapp.net', phone, text }); await brain.flush(phone + '@s.whatsapp.net'); };
  return { db, brain, sent, notes, prompts, say, camry, ai, transport };
}

test('подбор: русские названия и бюджет', () => {
  const { db } = setup();
  assert.equal(rankCars(db.cars(), 'камри есть?')[0].model, 'Camry');
  assert.equal(rankCars(db.cars(), 'седан до 7 млн')[0].model, 'Accent');
  assert.equal(parseBudget('до 6,5 млн'), 6500000);
  assert.equal(parseBudget('бюджет 900 тыс'), 900000);
});

test('ответ, все фото один раз, карточка клиента, машина не меняется', async () => {
  const t = setup({ send_photos: [1], interested: [1], client: { name: 'Арман', status: 'записан на осмотр', visit_time: 'завтра 15:00', car_status: 'продана' } });
  await t.say('камри');
  await t.say('ещё раз');
  assert.deepEqual(t.sent, ['ответ', 'IMG 1.jpg', 'IMG 2.jpg', 'ответ']);
  const c = t.db.client('77011112233@s.whatsapp.net');
  assert.equal(c.name, 'Арман');
  assert.equal(c.status, 'записан на осмотр');
  assert.equal(t.db.car(1).status, 'в наличии');
  assert.equal(t.notes.length, 1);
  assert.match(t.prompts[0], /Toyota Camry/);
});

test('проданная машина не предлагается', async () => {
  const t = setup({ send_photos: [1] });
  t.db.saveCar({ id: 1, status: 'продана' });
  await t.say('камри');
  assert.deepEqual(t.sent, ['ответ']);
  assert.doesNotMatch(t.prompts[0], /Toyota Camry/);
});

test('личный контакт, тестовый режим, выключенный бот — тишина', async () => {
  const t = setup();
  t.db.run('INSERT INTO personal VALUES(?,?)', '77011112233', 'мама');
  await t.say('привет', '87011112233');
  assert.equal(t.db.all('SELECT * FROM messages').length, 0);
  t.db.saveSettings({ test_mode: true, test_numbers: '+7 702 000 00 00' });
  await t.say('камри', '77050000000');
  t.db.saveSettings({ test_mode: false, bot_enabled: false });
  await t.say('камри', '77050000000');
  assert.equal(t.sent.length, 0);
});

test('владелец ответил сам — бот на паузе', async () => {
  const t = setup();
  const chat = '77011112233@s.whatsapp.net';
  t.brain.incoming({ chat, phone: '77011112233', text: 'камри' });
  t.brain.ownerWrote({ chat, phone: '77011112233', text: 'я сам' });
  await t.brain.flush(chat);
  await t.say('алло');
  assert.equal(t.sent.length, 0);
});

test('личную переписку, начатую владельцем, не сохраняем', () => {
  const t = setup();
  t.brain.ownerWrote({ chat: 'z@s.whatsapp.net', phone: '77019999999', text: 'секрет' });
  assert.equal(t.db.all('SELECT * FROM messages').length, 0);
  assert.equal(t.brain.allowed('z@s.whatsapp.net', '77019999999'), 'чат на паузе');
});

test('позвать менеджера и личное сообщение', async () => {
  const t = setup();
  await t.say('позовите менеджера');
  assert.match(t.sent[0], /передаю менеджеру/);
  t.db.saveSettings({ handoff_reply: 'Зову менеджера' });
  await t.say('позовите менеджера', '77015550000');
  assert.equal(t.sent.at(-1), 'Зову менеджера');
  assert.equal(t.notes.length, 2);
  const p = setup({ personal: true, reply: '' });
  await p.say('ты хлеб купил?');
  assert.equal(p.sent.length, 0);
  assert.equal(p.notes.length, 1);
});

test('пустой ответ ИИ — спрашиваем ещё раз, а не молчим', async () => {
  const t = setup();
  let n = 0;
  const ai = async () => parseReply(JSON.stringify(++n === 1 ? { reply: '', need_details: [1] } : n === 2 ? { reply: '' } : { reply: 'есть камри' }));
  const brain = createBrain({ db: t.db, transport: t.transport, ai, delay: async () => {} });
  brain.incoming({ chat: 'e@s.whatsapp.net', phone: '77010000005', text: 'камри' });
  await brain.flush('e@s.whatsapp.net');
  assert.deepEqual(t.sent, ['есть камри']);
});

test('сбой ИИ — клиенту ничего, владельцу уведомление', async () => {
  const t = setup();
  const brain = createBrain({ db: t.db, transport: t.transport, ai: async () => { throw new Error('limit'); }, delay: async () => {} });
  brain.incoming({ chat: 'a@s.whatsapp.net', phone: '77010000001', text: 'камри' });
  await brain.flush('a@s.whatsapp.net');
  assert.equal(t.sent.length, 0);
  assert.equal(t.notes.length, 1);
});

test('переход на запасную модель при лимите', async () => {
  resetCooldown();
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    return urls.length === 1 ? new Response('quota', { status: 429 })
      : Response.json({ candidates: [{ content: { parts: [{ text: '{"reply":"ок"}' }] } }] });
  };
  const r = await askAI({ settings: { gemini_key: 'k', gemini_models: 'a, b', groq_key: '', groq_models: '' }, makeSystem: () => 's', history: [{ role: 'client', text: 'x' }], fetchFn });
  assert.equal(r.reply, 'ок');
  assert.equal(r.model, 'b');
});

test('симулятор не пишет в настоящую базу', async () => {
  const t = setup();
  const sim = createSimulator({ db: t.db, ai: t.ai });
  const r = await sim({ text: 'камри' });
  assert.equal(r.out[0].text, 'ответ');
  assert.equal(t.db.all('SELECT * FROM clients').length, 0);
  assert.equal(t.db.all('SELECT * FROM messages').length, 0);
});

test('CSV туда и обратно', () => {
  const rows = parseCsv(toCsv([{ a: 'x;y', b: 'стр1\nстр2 "q"' }], ['a', 'b']));
  assert.deepEqual(rows, [{ a: 'x;y', b: 'стр1\nстр2 "q"' }]);
});

test('панель: API, защита, загрузка фото', async () => {
  const t = setup();
  const server = createWeb({ db: t.db, wa: { state: {}, transport: t.transport }, brain: t.brain, simulator: createSimulator({ db: t.db, ai: t.ai }) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const h = { 'x-panel': '1' };
  assert.equal((await fetch(base + '/api/cars')).status, 403);
  assert.equal((await (await fetch(base + '/api/cars', { headers: h })).json()).length, 2);
  const up = await fetch(base + '/api/photos/2?name=a.JPG', { method: 'POST', headers: h, body: 'img' });
  assert.equal((await up.json()).photos.length, 1);
  assert.equal((await fetch(base + '/api/photos/2?name=a.exe', { method: 'POST', headers: h, body: 'x' })).status, 400);
  assert.equal((await fetch(base + '/photos/1/..%2F..%2Fbot.db')).status, 404);
  await fetch(base + '/api/personal', { method: 'POST', headers: h, body: JSON.stringify({ list: '8 701 123-45-67 Брат' }) });
  assert.ok(t.db.isPersonal('+77011234567'));
  assert.equal((await fetch(base + '/')).status, 200);
  server.close();
  assert.throws(() => createWeb({ db: t.db, host: '0.0.0.0' }));
});

test('Gemini основной, Groq по настройке; фото всегда Gemini', async () => {
  const settings = { gemini_key: 'g', gemini_models: 'gm', groq_key: 'q', groq_models: 'qm' };
  const fetchFn = async (url) => Response.json(url.includes('groq')
    ? { choices: [{ message: { content: '{"reply":"1"}' } }] }
    : { candidates: [{ content: { parts: [{ text: '{"reply":"2"}' }] } }] });
  resetCooldown();
  const base = { settings, makeSystem: () => 's', history: [{ role: 'client', text: 'x' }], fetchFn };
  assert.equal((await askAI(base)).model, 'gm');
  const groqFirst = { ...base, settings: { ...settings, primary_ai: 'groq' } };
  assert.equal((await askAI(groqFirst)).model, 'qm');
  assert.equal((await askAI({ ...groqFirst, media: [{ mime: 'image/jpeg', data: Buffer.from('x') }] })).model, 'gm');
});

test('все модели перегружены — через паузу пробуем ещё раз', async () => {
  resetCooldown();
  let calls = 0;
  const fetchFn = async () => (++calls <= 2 ? new Response('{"error":{"message":"high demand"}}', { status: 503 })
    : Response.json({ candidates: [{ content: { parts: [{ text: '{"reply":"ок"}' }] } }] }));
  const r = await askAI({ settings: { gemini_key: 'k', gemini_models: 'a, b' }, makeSystem: () => 's', history: [], fetchFn, retryDelay: 1 });
  assert.equal(r.reply, 'ок');
  assert.equal(calls, 3);
});

test('голосовое расшифровывается', async () => {
  const t = setup();
  t.db.saveSettings({ groq_key: 'q' });
  const brain = createBrain({ db: t.db, transport: t.transport, ai: t.ai, delay: async () => {}, stt: async () => 'камри есть' });
  brain.incoming({ chat: 'v@s.whatsapp.net', phone: '77010000002', text: '[голосовое сообщение]', media: { mime: 'audio/ogg', data: Buffer.from('x') } });
  await brain.flush('v@s.whatsapp.net');
  assert.ok(t.db.history('v@s.whatsapp.net').some(m => m.text.includes('камри есть')));
});

test('вход по паролю', async () => {
  const t = setup();
  const server = createWeb({ db: t.db, wa: { state: {} }, host: '0.0.0.0', password: 'secret123' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/api/cars', { headers: { 'x-panel': '1' } })).status, 401);
  const bad = await fetch(base + '/login', { method: 'POST', body: 'password=nope', redirect: 'manual' });
  assert.equal(bad.status, 401);
  const ok = await fetch(base + '/login', { method: 'POST', body: 'password=secret123', redirect: 'manual' });
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/api/cars', { headers: { 'x-panel': '1', cookie } })).status, 200);
  assert.equal((await fetch(base + '/icon.png')).status, 200);
  server.close();
});

test('лист ожидания и статистика', async () => {
  const t = setup({ wish: { brand: 'Kia', model: 'Rio', max_price: 7000000 } });
  await t.say('киа рио есть?');
  await t.say('до 7 млн');
  assert.equal(listWishes(t.db).length, 1);
  assert.equal(listWishes(t.db)[0].matches.length, 0);
  assert.match(stats(t.db).missing[0][0], /Kia Rio/);
  const notes = [];
  const server = createWeb({ db: t.db, wa: { state: {} }, notify: async x => notes.push(x) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/cars`, { method: 'POST', headers: { 'x-panel': '1' }, body: JSON.stringify(body) }).then(r => r.json());
  const car = await post({ brand: 'Kia', model: 'Rio', price: 6800000 });
  await post({ id: car.id, color: 'белый' });
  server.close();
  assert.equal(notes.length, 1);
  assert.equal(listWishes(t.db)[0].matches.length, 1);
  assert.equal(t.sent.length, 2);
});

test('пробный чат не пишет в лист ожидания', async () => {
  const t = setup({ wish: { brand: 'Kia' } });
  await createSimulator({ db: t.db, ai: t.ai })({ text: 'киа' });
  assert.equal(listWishes(t.db).length, 0);
});

test('условия покупки (кредит, ПВ, trade-in, выкуп) попадают в подсказку', async () => {
  const t = setup();
  await t.say('а в кредит можно?');
  assert.match(t.prompts[0], /УСЛОВИЯ ПОКУПКИ[\s\S]*всеми банками[\s\S]*рассрочку, в автокредит[\s\S]*10%[\s\S]*Trade-in[\s\S]*Срочный выкуп/);
  t.db.saveSettings({ purchase_terms: 'Только наличные' });
  await t.say('а рассрочка?', '77010000077');
  assert.match(t.prompts.at(-1), /УСЛОВИЯ ПОКУПКИ\nТолько наличные/);
});

test('«ответить так» попадает в подсказку боту', async () => {
  const t = setup();
  saveExample(t.db, { question: 'а торг будет?', good: 'Торг обсуждаем в салоне, приезжайте' });
  await t.say('торг будет?');
  assert.match(t.prompts[0], /Торг обсуждаем в салоне, приезжайте/);
});

test('диктовка заполняет карточку, но не сохраняет', async () => {
  const t = setup();
  resetCooldown();
  t.db.saveSettings({ gemini_key: 'k' });
  const car = await carFromText({ db: t.db, text: 'камри', ai: async ({ parse }) => parse('{"brand":"Toyota","model":"Camry","price":11500000,"status":"продана","extra":1}') });
  assert.deepEqual(car, { brand: 'Toyota', model: 'Camry', price: '11500000' });
  assert.equal(t.db.cars().length, 2);
});

test('Telegram и сигнал об отключении', async () => {
  const t = setup();
  t.db.saveSettings({ tg_token: 'tok', notify_owner: false });
  const calls = [];
  const fetchFn = async (url, o) => { calls.push(url); return Response.json({ ok: true, result: url.endsWith('getUpdates') ? [{ message: { chat: { id: 5, type: 'private', first_name: 'К' } } }] : {} }); };
  await findTelegramChat(t.db, fetchFn);
  assert.equal(t.db.settings().tg_chat, '5');
  assert.equal(await notifyOwner(t.db, null, 'x', fetchFn), true);
  let time = 1000, online = false; const sent = [];
  const wa = { state: { status: 'переподключение' } };
  const tick = createMonitor({ db: t.db, wa, notify: async x => { if (online) sent.push(x); return online; }, clock: () => time });
  await tick(); time += 100000; await tick();
  online = true; await tick(); await tick();
  assert.equal(sent.length, 1);
  wa.state.status = 'подключен'; await tick(); await tick();
  assert.equal(sent.length, 2);
});

test('серьёзные проблемы помечаются, обычные заметки нет', () => {
  const car = (nuances) => fullCar({ id: 1, brand: 'a', model: 'b', nuances, photos: [] });
  for (const bad of ['пизда машине', 'после ДТП', 'не на ходу', 'двигатель стучит']) assert.match(car(bad), /СЕРЬЁЗНОЙ/, bad);
  for (const ok of ['царапина на бампере', 'не битая, не горела', 'без залога', '']) assert.doesNotMatch(car(ok), /СЕРЬЁЗНОЙ/, ok);
});

test('фото повреждений уходят сразу, с подписью и один раз', async () => {
  const t = setup({ interested: [1] });
  fs.writeFileSync(path.join(t.db.photoDir(1), 'defect-1.jpg'), 'x');
  t.db.run('INSERT INTO defect_photos VALUES(1,?,?)', 'defect-1.jpg', 'вмятина на двери');
  assert.equal(t.db.car(1).photos.length, 2);
  await t.say('камри');
  await t.say('камри ещё');
  assert.deepEqual(t.sent, ['ответ', 'IMG defect-1.jpg', 'ответ']);
  assert.match(t.prompts[0], /вмятина на двери/);
});

test('залог: банк виден, сумма только по настройке; уведомление с вопросом и ссылкой', async () => {
  const t = setup({ handoff: true, handoff_reason: 'вопрос про залог' });
  t.db.saveCar({ id: 1, pledge: 'да', pledge_bank: 'Халык', pledge_amount: '3 000 000', painted: '2: капот, дверь' });
  const car = t.db.car(1);
  assert.match(fullCar(car), /В ЗАЛОГЕ[\s\S]*Халык[\s\S]*капот/);
  assert.doesNotMatch(fullCar(car), /сумма/);
  assert.match(fullCar(car, true), /сумма: 3/);
  await t.say('камри в залоге?');
  assert.match(t.notes[0], /камри в залоге[\s\S]*wa\.me\/77011112233/);
});

test('карточки машин: фото + описание, один раз, без повтора обложки', async () => {
  const t = setup({ send_cards: [1, 2], send_photos: [1] });
  t.db.saveCar({ id: 1, mileage: '120 000', engine: '2.5', transmission: 'автомат', description: 'один владелец' });
  await t.say('седан до 12 млн');
  assert.equal(t.sent[0], 'ответ');
  assert.equal(t.sent[1], 'IMG 1.jpg');          // карточка Camry с обложкой
  assert.match(t.sent[2], /Hyundai Accent/);     // у Accent нет фото — карточка текстом
  assert.deepEqual(t.sent.slice(3), ['IMG 2.jpg']); // остальные фото без повтора обложки
  const card = carCard(t.db.car(1), t.db.settings());
  assert.match(card, /Toyota Camry 2018[\s\S]*11\s500\s000 ₸[\s\S]*120\s000 км[\s\S]*автомат[\s\S]*один владелец/);
  await t.say('ещё варианты');
  assert.equal(t.sent.length, 5);                // повторно карточки не шлём
  assert.match(t.prompts[0], /send_cards/);
  t.db.saveSettings({ auto_cards: false });
  await t.say('а ещё?');
  assert.doesNotMatch(t.prompts.at(-1), /send_cards/);
});

test('фото повреждений: при сбое досылаем только недостающие', async () => {
  const t = setup({ interested: [1] });
  for (const f of ['defect-1.jpg', 'defect-2.jpg']) { fs.writeFileSync(path.join(t.db.photoDir(1), f), 'x'); t.db.run('INSERT INTO defect_photos VALUES(1,?,?)', f, 'скол'); }
  let fail = true;
  t.transport.sendMedia = async (c, f) => { if (fail && f.endsWith('defect-2.jpg')) throw new Error('сеть'); t.sent.push('IMG ' + path.basename(f)); };
  await t.say('камри');
  fail = false;
  await t.say('камри?');
  assert.deepEqual(t.sent.filter(x => x.startsWith('IMG')), ['IMG defect-1.jpg', 'IMG defect-2.jpg']);
});

test('сообщения, пришедшие пока бот был выключен', async () => {
  const t = setup();
  const chat = 'o@s.whatsapp.net';
  t.brain.missed({ chat, phone: '77010000009', name: 'Ерлан', text: 'камри ещё продаётся?', ts: Date.now() - 20 * 3600e3 });
  t.brain.missed({ chat, phone: '77010000009', text: 'алло', ts: Date.now() - 19 * 3600e3 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(t.sent.length, 0);
  assert.equal(t.notes.length, 1);
  assert.match(t.db.client(chat).attention, /пока бот был выключен/);
  assert.equal(t.db.history(chat).length, 2);
  // старый ответ владельца (пауза уже истекла) бота не глушит
  t.brain.ownerWrote({ chat: 'p@s.whatsapp.net', phone: '77010000010', text: 'ок', ts: Date.now() - 13 * 3600e3 });
  assert.equal(t.brain.allowed('p@s.whatsapp.net', '77010000010'), null);
});

test('панель: ключи скрыты, удаление фото повреждения, карточка, чужие чаты не в списке', async () => {
  const t = setup();
  t.db.saveSettings({ gemini_key: 'AIzaSECRET1234' });
  fs.writeFileSync(path.join(t.db.photoDir(1), 'defect-9.jpg'), 'x');
  t.db.run('INSERT INTO defect_photos VALUES(1,?,?)', 'defect-9.jpg', 'скол');
  t.brain.ownerWrote({ chat: 'friend@s.whatsapp.net', phone: '77019999999', text: 'привет' });
  await t.say('камри');
  const server = createWeb({ db: t.db, wa: { state: {}, transport: t.transport }, brain: t.brain, simulator: () => ({}) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`, h = { 'x-panel': '1' };
  const state = await (await fetch(base + '/api/state', { headers: h })).json();
  assert.equal(state.settings.gemini_key, '••••••1234');
  await fetch(base + '/api/settings', { method: 'POST', headers: h, body: JSON.stringify({ gemini_key: state.settings.gemini_key, salon_name: 'X' }) });
  assert.equal(t.db.settings().gemini_key, 'AIzaSECRET1234');
  await fetch(base + '/api/photos/1/defect-9.jpg', { method: 'DELETE', headers: h });
  assert.equal(t.db.all('SELECT * FROM defect_photos').length, 0);
  const card = await (await fetch(base + '/api/card/1', { headers: h })).json();
  assert.match(card.text, /Toyota Camry/);
  assert.equal(card.cover, '/photos/1/1.jpg');
  const clients = await (await fetch(base + '/api/clients', { headers: h })).json();
  assert.deepEqual(clients.map(c => c.phone), ['77011112233']);
  await fetch(base + '/api/sendcard/' + encodeURIComponent('77011112233@s.whatsapp.net'), { method: 'POST', headers: h, body: JSON.stringify({ id: 2 }) });
  assert.match(t.sent.at(-1), /Hyundai Accent/);
  server.close();
});

test('резервная копия во внешнюю папку вместе с фото', () => {
  const t = setup();
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
  t.db.saveSettings({ backup_dir: ext });
  const to = t.db.backup();
  assert.ok(fs.readdirSync(to).some(f => f.endsWith('.db')));
  assert.ok(fs.existsSync(path.join(to, 'photos', '1', '1.jpg')));
});

test('однотипные ответы: распознаются и переписываются один раз', async () => {
  const prev = ['Отлично! Camry 2018 за 11,5 млн. Приезжайте на осмотр, ул. Примерная, 1, работаем с 9:00 до 20:00.'];
  const s = { salon_hours: 'с 9:00 до 20:00' };
  assert.match(repetition('Отлично! Accent 2020 стоит 6,5 млн, хорошая машина. Ждём вас, работаем с 9:00 до 20:00.', prev, 'а аксент?', s), /то же начало[\s\S]*адрес и часы/);
  assert.equal(repetition('Accent 2020 — 6,5 млн, экономичный и надёжный седан. Что для вас важнее: расход или салон?', prev, 'а аксент?', s), '');
  assert.equal(repetition('Отлично, ждём вас завтра в 10:00, работаем с 9:00 до 20:00, ул. Примерная.', prev, 'во сколько вы работаете?', s), '');
  assert.match(repetition('Да, конечно! Accent тоже можно в кредит, взнос около 10%.', ['Да, конечно! Jac можно в кредит через любой банк.'], 'а аксент?', s), /то же начало/);
  assert.match(repetition('Пробег 90 000 км, один хозяин. Заглянете к нам на осмотр?', ['Цена 10 млн. Когда удобно заехать посмотреть?'], 'какой пробег?', s), /зовёшь на осмотр/);

  const t = setup();
  const replies = ['Отлично! Есть Camry 2018 за 11,5 млн, приезжайте посмотреть.', 'Отлично! Есть Camry 2018 за 11,5 млн, приезжайте посмотреть.', 'Да, Camry на месте, цена 11,5 млн. Удобно подъехать завтра?'];
  const ai = async () => parseReply(JSON.stringify({ reply: replies.shift() }));
  const brain = createBrain({ db: t.db, transport: t.transport, ai, delay: async () => {} });
  const say = async (x) => { brain.incoming({ chat: 'r@s.whatsapp.net', phone: '77010000033', text: x }); await brain.flush('r@s.whatsapp.net'); };
  await say('камри есть?');
  await say('а камри точно есть?');
  assert.deepEqual(t.sent, ['Отлично! Есть Camry 2018 за 11,5 млн, приезжайте посмотреть.', 'Да, Camry на месте, цена 11,5 млн. Удобно подъехать завтра?']);
});

test('условия комиссии для тех, кто продаёт своё авто', async () => {
  const t = setup();
  await t.say('хочу поставить свою приору на продажу');
  assert.match(t.prompts[0], /ПРОДАЖА ВАШЕГО АВТО ЧЕРЕЗ САЛОН[\s\S]*300 000 ₸[\s\S]*по вашей сумме[\s\S]*на руки[\s\S]*срочный выкуп/);
  assert.match(t.prompts[0], /размер комиссии называй прямо/);
  assert.equal(listWishes(t.db).length, 0); // своя машина клиента — не «ищет такую»
});

test('язык клиента: подсказка, фраза «позвать человека», подписи карточки', async () => {
  const t = setup({ send_cards: [1] });
  await t.say('Сәлеметсіз бе, камри бар ма?', '77010000101');
  assert.match(t.prompts[0], /клиент пишет на казахском языке/);
  assert.match(t.sent[1] === 'IMG 1.jpg' ? t.prompts[0] : '', /казахском/);
  const card = carCard({ ...t.db.car(1), mileage: 120000 }, {}, 'kk');
  assert.match(card, /Жүрісі: 120\s000 км/);
  await t.say('Hello, is the Camry still available?', '77010000102');
  assert.match(t.prompts.at(-1), /английском/);
  await t.say('позовите менеджера пожалуйста, калай?', '77010000103');
  assert.match(t.sent.at(-1), /менеджерге/);
  await t.say('камри есть?', '77010000104');
  assert.match(t.prompts.at(-1), /клиент пишет по-русски/);
});

test('номера машин (id) клиенту не уходят, условия — только по запросу, коммерческая тайна', async () => {
  const t = setup({ reply: 'Отправляю фото автомобиля Toyota Camry (id 1). Есть ещё Accent, id 2, за 6,5 млн.' });
  await t.say('камри');
  assert.equal(t.sent[0], 'Отправляю фото автомобиля Toyota Camry. Есть ещё Accent, за 6,5 млн.');
  assert.match(t.prompts[0], /ОПЛАТА И ОБМЕН — ТОЛЬКО ПО ЗАПРОСУ/);
  assert.match(t.prompts[0], /КОММЕРЧЕСКАЯ ТАЙНА[\s\S]*закупочные цены/);
  assert.match(stripIds('Машина id 1 в залоге.'), /^Машина в залоге\.$/);
});

test('бот видит свои последние сообщения, чтобы не повторяться', async () => {
  const t = setup({ reply: 'Camry 2018 за 11,5 млн — в хорошем состоянии, один владелец.' });
  await t.say('камри');
  await t.say('а состояние?');
  assert.match(t.prompts.at(-1), /ТВОИ ПОСЛЕДНИЕ СООБЩЕНИЯ[\s\S]*Camry 2018 за 11,5 млн/);
});

test('Gemini на паузе после перегрузки, а Groq в лимите — всё равно пробуем Gemini', async () => {
  resetCooldown();
  let gem = 0;
  const fetchFn = async (url) => {
    if (url.includes('groq')) return new Response('{"error":{"message":"rate limit"}}', { status: 429 });
    return ++gem === 1 ? new Response('{"error":{"message":"high demand"}}', { status: 503 }) : Response.json({ candidates: [{ content: { parts: [{ text: '{"reply":"ок"}' }] } }] });
  };
  const settings = { gemini_key: 'g', gemini_models: 'gm', groq_key: 'q', groq_models: 'qm' };
  const base = { settings, makeSystem: () => 's', history: [], fetchFn, retryDelay: 1 };
  assert.equal((await askAI(base)).reply, 'ок');            // 503 → Groq 429 → второй круг: Gemini ответил
  resetCooldown(); gem = 0;
  await askAI(base).catch(() => {});
  assert.equal((await askAI({ ...base, settings: { ...settings, primary_ai: 'groq' } })).reply, 'ок');
});

test('имя не переспрашиваем', () => {
  assert.match(repetition('Jac стоит 10 млн, можно в кредит. Как к вам можно обращаться?', ['Здравствуйте! Есть Jac и Bora. Как к вам обращаться?'], 'цена?'), /снова спрашиваешь имя/);
  assert.match(repetition('Иә, несиеге болады, жарна шамамен 10%. Атыңызды біле аламыз ба?', ['Сәлеметсіз бе! Jac және Bora бар. Атыңыз кім?'], 'несиеге бола ма?'), /снова спрашиваешь имя/);
});
