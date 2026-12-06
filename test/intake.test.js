import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { rankCars } from '../src/search.js';
import { wishMatches } from '../src/features.js';
import { fullCar } from '../src/prompt.js';
import { carCard } from '../src/cards.js';

function freshDb() {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'intake-')));
  db.log = () => {};
  return db;
}

test('черновик не виден клиентам, новые поля в подсказке и карточке', () => {
  const db = freshDb();
  const draft = db.saveCar({ brand: 'Kia', model: 'Rio', year: 2019, price: 6000000, status: 'на проверке' });
  assert.equal(draft.status, 'на проверке');
  assert.equal(rankCars(db.cars(), 'kia rio').length, 0);
  assert.equal(wishMatches({ brand: 'Kia', model: 'Rio' }, draft), false);

  const car = db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018, price: 11500000, specs: '2.5 л, 181 л.с.', options_info: 'Круиз-контроль — держит скорость сам', video_url: 'https://www.tiktok.com/@a/video/1' });
  const saved = db.car(car.id);
  assert.equal(saved.specs, '2.5 л, 181 л.с.');
  assert.equal(saved.options_info, 'Круиз-контроль — держит скорость сам');
  assert.equal(saved.video_url, 'https://www.tiktok.com/@a/video/1');
  const prompt = fullCar(saved);
  for (const v of ['2.5 л, 181 л.с.', 'Круиз-контроль', 'https://www.tiktok.com/@a/video/1']) assert.ok(prompt.includes(v), v);
  assert.match(carCard(saved), /tiktok\.com\/@a\/video\/1/);

  db.saveVideo({ id: '1', status: 'новое', url: 'u' });
  assert.equal(db.video('1').status, 'новое');
  db.saveVideo({ id: '1', status: 'опубликовано', car_id: car.id });
  assert.equal(db.video('1').status, 'опубликовано');
  assert.equal(db.video('1').url, 'u');
  assert.equal(db.videos().length, 1);
});

// ---------- Task 2: llm.js ----------
import { parseJson, geminiGenerate, videoPart, claudeGenerate } from '../src/llm.js';

test('parseJson терпит обёртку', () => {
  assert.deepEqual(parseJson('Вот ответ:\n```json\n{"a":1,"b":{"c":2}}\n```'), { a: 1, b: { c: 2 } });
  assert.throws(() => parseJson('нет json'), /JSON/);
});

test('gemini: запасная модель и источники', async () => {
  const calls = [];
  const fetchFn = async (url, opt) => {
    calls.push({ url, body: JSON.parse(opt.body), key: opt.headers['x-goog-api-key'] });
    if (calls.length === 1) return new Response('busy', { status: 503 });
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ок' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://kolesa.kz/x', title: 'kolesa' } }] } }] });
  };
  const r = await geminiGenerate({ settings: { gemini_key: ' k ', gemini_models: 'm1, m2' }, system: 'sys', parts: [{ text: 'q' }], tools: [{ google_search: {} }], fetchFn });
  assert.equal(r.text, 'ок');
  assert.equal(r.model, 'm2');
  assert.deepEqual(r.sources, [{ title: 'kolesa', uri: 'https://kolesa.kz/x' }]);
  assert.match(calls[1].url, /models\/m2:generateContent$/);
  assert.equal(calls[1].key, 'k');
  assert.deepEqual(calls[1].body.tools, [{ google_search: {} }]);
  assert.equal(calls[1].body.generationConfig?.responseMimeType, undefined);  // поиск и JSON-режим вместе не работают
  const j = await geminiGenerate({ settings: { gemini_key: 'k', gemini_models: 'm1' }, system: 's', parts: [{ text: 'q' }], fetchFn: async (u, o) => { calls.push(JSON.parse(o.body)); return Response.json({ candidates: [{ content: { parts: [{ text: '{}' }] } }] }); } });
  assert.equal(calls.at(-1).generationConfig.responseMimeType, 'application/json');
  assert.equal(j.text, '{}');
  await assert.rejects(geminiGenerate({ settings: { gemini_key: '', gemini_models: 'm1' }, system: 's', parts: [], fetchFn }), /ключ Gemini/);
});

test('gemini: большое видео через Files API', async () => {
  const small = await videoPart({ settings: { gemini_key: 'k' }, data: Buffer.from('abc'), fetchFn: async () => { throw new Error('не должен ходить в сеть'); } });
  assert.deepEqual(small, { inlineData: { mimeType: 'video/mp4', data: Buffer.from('abc').toString('base64') } });
  const seen = [];
  let polls = 0;
  const fetchFn = async (url, opt = {}) => {
    seen.push({ url, method: opt.method || 'GET', headers: opt.headers || {} });
    if (url.includes('/upload/v1beta/files') && opt.headers['X-Goog-Upload-Command'] === 'start') return new Response('{}', { headers: { 'x-goog-upload-url': 'https://up.example/u1' } });
    if (url === 'https://up.example/u1') return Response.json({ file: { name: 'files/abc', uri: 'https://g/files/abc', state: 'PROCESSING', mimeType: 'video/mp4' } });
    if (url.endsWith('/v1beta/files/abc')) return Response.json({ name: 'files/abc', uri: 'https://g/files/abc', state: ++polls < 2 ? 'PROCESSING' : 'ACTIVE', mimeType: 'video/mp4' });
    return new Response('?', { status: 404 });
  };
  const big = await videoPart({ settings: { gemini_key: 'k' }, data: Buffer.alloc(20), inlineLimit: 10, pollMs: 1, fetchFn });
  assert.deepEqual(big, { fileData: { mimeType: 'video/mp4', fileUri: 'https://g/files/abc' } });
  assert.equal(seen[0].headers['X-Goog-Upload-Header-Content-Length'], '20');
  assert.equal(seen[1].headers['X-Goog-Upload-Command'], 'upload, finalize');
  assert.equal(polls, 2);
});

test('claude: формат запроса', async () => {
  let req;
  const fetchFn = async (url, opt) => { req = { url, opt, body: JSON.parse(opt.body) }; return Response.json({ content: [{ type: 'text', text: '{"decision":"publish"}' }] }); };
  const r = await claudeGenerate({ settings: { claude_key: ' sk-ant ', claude_model: 'claude-sonnet-5-5' }, system: 'ты критик', text: 'проверь', fetchFn });
  assert.equal(r.text, '{"decision":"publish"}');
  assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(req.opt.headers['x-api-key'], 'sk-ant');
  assert.equal(req.opt.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.body.model, 'claude-sonnet-5-5');
  assert.equal(req.body.system, 'ты критик');
  assert.deepEqual(req.body.messages, [{ role: 'user', content: 'проверь' }]);
  await assert.rejects(claudeGenerate({ settings: { claude_key: 'x', claude_model: 'm' }, system: '', text: '', fetchFn: async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }) }), /401/);
});

// ---------- Task 3: tiktok.js ----------
import { tiktokUrls, createTikTok } from '../src/tiktok.js';

test('ссылки TikTok из текста', () => {
  const t = 'смотри https://www.tiktok.com/@demo_salon/video/7301234567890123456?is_from_webapp=1&sender=x и https://vt.tiktok.com/ZSabc123/ ещё раз https://www.tiktok.com/@demo_salon/video/7301234567890123456 и https://vm.tiktok.com/ZMxyz/, а это не то: https://kolesa.kz/a/1';
  assert.deepEqual(tiktokUrls(t), ['https://www.tiktok.com/@demo_salon/video/7301234567890123456', 'https://vt.tiktok.com/ZSabc123/', 'https://vm.tiktok.com/ZMxyz/']);
  assert.deepEqual(tiktokUrls('без ссылок'), []);
  assert.deepEqual(tiktokUrls('https://www.tiktok.com/t/ZT8abcDEF/ вот'), ['https://www.tiktok.com/t/ZT8abcDEF/']);
});

test('yt-dlp: скачивание бинарника, список, откат impersonate', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-'));
  const calls = [];
  let now = 1_000_000_000_000;
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (args.includes('--impersonate')) throw Object.assign(new Error('fail'), { stderr: 'ERROR: Impersonate target "chrome" is not available' });
    if (args.includes('-U')) return { stdout: 'yt-dlp is up to date', stderr: '' };
    if (args.includes('--flat-playlist')) return { stdout: JSON.stringify({ entries: [
      { id: '2', url: 'https://www.tiktok.com/@a/video/2', description: 'Camry 2018', timestamp: 1765000200 },
      { id: '1', url: 'https://www.tiktok.com/@a/video/1', title: 'Продано!', timestamp: 1765000100 }] }), stderr: '' };
    const out = args[args.indexOf('-o') + 1];
    const dir = path.dirname(out);
    fs.writeFileSync(path.join(dir, '7.mp4'), 'video');
    fs.writeFileSync(path.join(dir, '7.webp'), 'not-really-an-image');
    fs.writeFileSync(path.join(dir, '7.info.json'), JSON.stringify({ id: '7', webpage_url: 'https://www.tiktok.com/@a/video/7', description: 'Kia Rio 2020 #продажа', timestamp: 1765000300 }));
    return { stdout: '', stderr: '' };
  };
  const fetchFn = async (url) => { calls.push({ fetch: url }); return new Response('BINARY'); };
  const tt = createTikTok({ dataDir, exec, fetchFn, platform: 'win32', clock: () => now });

  const bin = await tt.ensure();
  assert.equal(bin, path.join(dataDir, 'bin', 'yt-dlp.exe'));
  assert.equal(fs.readFileSync(bin, 'utf8'), 'BINARY');
  assert.equal(calls[0].fetch, 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe');

  const items = await tt.list('demo_salon', 10);
  assert.deepEqual(items.map(i => i.id), ['2', '1']);
  assert.equal(items[1].description, 'Продано!');
  const listCalls = calls.filter(c => c.args?.includes('--flat-playlist'));
  assert.ok(listCalls[0].args.includes('--impersonate'));
  assert.ok(!listCalls[1].args.includes('--impersonate'));
  assert.ok(listCalls[1].args.includes('https://www.tiktok.com/@demo_salon'));
  assert.ok(listCalls[1].args.includes('10'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttd-'));
  const v = await tt.download('https://vt.tiktok.com/ZS1/', dir);
  assert.equal(v.id, '7');
  assert.equal(v.url, 'https://www.tiktok.com/@a/video/7');
  assert.equal(v.description, 'Kia Rio 2020 #продажа');
  assert.equal(v.video, path.join(dir, '7.mp4'));
  assert.equal(v.thumb, path.join(dir, '7.webp'));   // не картинка — sharp не смог, оставляем как есть
  assert.ok(!calls.filter(c => c.args).slice(-1)[0].args.includes('--impersonate'));

  // раз в сутки — обновление yt-dlp
  const before = calls.filter(c => c.args?.includes('-U')).length;
  await tt.ensure();
  assert.equal(calls.filter(c => c.args?.includes('-U')).length, before);
  now += 25 * 3600e3;
  await tt.ensure();
  assert.equal(calls.filter(c => c.args?.includes('-U')).length, before + 1);
});

test('обложка TikTok переводится в JPEG', async () => {
  const sharp = (await import('sharp')).default;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-'));
  fs.mkdirSync(path.join(dataDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'bin', 'yt-dlp'), 'x');
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).webp().toBuffer();
  const exec = async (file, args) => {
    if (args.includes('-U')) return { stdout: '', stderr: '' };
    const dir = path.dirname(args[args.indexOf('-o') + 1]);
    fs.writeFileSync(path.join(dir, '9.mp4'), 'v');
    fs.writeFileSync(path.join(dir, '9.webp'), png);
    fs.writeFileSync(path.join(dir, '9.info.json'), JSON.stringify({ id: '9', webpage_url: 'u9' }));
    return { stdout: '', stderr: '' };
  };
  const tt = createTikTok({ dataDir, exec, platform: 'linux', clock: () => 0 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttd-'));
  const v = await tt.download('https://www.tiktok.com/@a/video/9', dir);
  assert.equal(v.thumb, path.join(dir, '9.cover.jpg'));
  assert.equal((await sharp(v.thumb).metadata()).format, 'jpeg');
});

// ---------- Task 4: ИИ-шаги ----------
import { analyzeVideo, researchCar, reviewIntake } from '../src/intake.js';

test('анализ видео нормализует ответ', async () => {
  let got;
  const llm = { gemini: async (a) => { got = a; return { text: '```json\n{"kind":"arrival","confidence":1.7,"multiple":false,"evidence":"сказал цену","car":{"brand":"Toyota","model":"Camry","year":"2018","price":11500000,"specs":"x","status":"продана","foo":1,"color":null}}\n```', model: 'g' }; } };
  const part = { inlineData: { mimeType: 'video/mp4', data: 'AA==' } };
  const a = await analyzeVideo({ settings: { salon_name: 'Demo Auto', city: 'Город' }, part, description: 'Камри 2018 в наличии', llm });
  assert.equal(a.kind, 'arrival');
  assert.equal(a.confidence, 1);
  assert.deepEqual(a.car, { brand: 'Toyota', model: 'Camry', year: '2018', price: '11500000' });
  assert.equal(a.evidence, 'сказал цену');
  assert.equal(got.parts[0], part);
  assert.match(got.parts[1].text, /Камри 2018 в наличии/);
  assert.equal(got.json, true);
  const b = await analyzeVideo({ settings: {}, part, description: '', llm: { gemini: async () => ({ text: '{"kind":"мем","car":{}}' }) } });
  assert.equal(b.kind, 'other');
  assert.equal(b.confidence, 0);
});

test('сверка: два шага, исправления только разрешённых полей', async () => {
  const calls = [];
  const llm = { gemini: async (a) => {
    calls.push(a);
    if (a.tools) return { text: 'Toyota Camry XV70 (2017–2024): 2.5 л 181 л.с., АКПП8...', sources: [{ title: 'kolesa.kz', uri: 'https://kolesa.kz/1' }] };
    return { text: JSON.stringify({ specs: 'XV70, 2.5 л 181 л.с., АКПП-8', options_info: 'Комфорт: …\nКруиз-контроль — держит скорость', corrections: { model: 'Camry', year: 2018, price: 1, color: 'red', engine: '' }, doubts: '' }) };
  } };
  const r = await researchCar({ settings: {}, car: { brand: 'Toyota', model: 'Kamri', year: '2018', engine: '2.5' }, llm });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].tools, [{ google_search: {} }]);
  assert.match(calls[0].parts[0].text, /Toyota Kamri 2018/);
  assert.equal(calls[1].tools, undefined);
  assert.match(calls[1].parts[0].text, /XV70/);
  assert.deepEqual(r.corrections, { model: 'Camry', year: '2018' });
  assert.equal(r.specs, 'XV70, 2.5 л 181 л.с., АКПП-8');
  assert.match(r.options_info, /Круиз-контроль/);
  assert.deepEqual(r.sources, [{ title: 'kolesa.kz', uri: 'https://kolesa.kz/1' }]);
});

test('критик: Claude, откат на Gemini, чужой id отбрасывается', async () => {
  const analysis = { kind: 'sold', car: { brand: 'Toyota', model: 'Camry', year: '2018' }, evidence: 'продано', confidence: 0.9 };
  let used = [];
  const llm = {
    claude: async (a) => { used.push('claude'); assert.match(a.text, /\[id 3\] Toyota Camry 2018/); return { text: '{"decision":"publish","match_car_id":99,"reason":"это она"}', model: 'claude-sonnet-5-5' }; },
    gemini: async () => { used.push('gemini'); return { text: '{"decision":"publish","match_car_id":3,"reason":"ок"}', model: 'g1' }; }
  };
  const candidates = [{ id: 3, brand: 'Toyota', model: 'Camry', year: 2018, price: 11500000, color: 'белый' }];
  const r = await reviewIntake({ settings: { claude_key: 'k' }, kind: 'sold', analysis, research: null, candidates, description: 'Продано!', llm });
  assert.deepEqual(used, ['claude']);
  assert.equal(r.match_car_id, null);
  assert.equal(r.decision, 'ask_owner');
  assert.equal(r.critic, 'claude-sonnet-5-5');

  used = [];
  const r2 = await reviewIntake({ settings: { claude_key: 'k' }, kind: 'sold', analysis, research: null, candidates, description: '', log: () => {},
    llm: { ...llm, claude: async () => { used.push('claude'); throw new Error('HTTP 529'); } } });
  assert.deepEqual(used, ['claude', 'gemini']);
  assert.equal(r2.decision, 'publish');
  assert.equal(r2.match_car_id, 3);
  assert.equal(r2.critic, 'g1');

  // поступление без года публиковать нельзя, даже если критик согласен
  const r3 = await reviewIntake({ settings: {}, kind: 'arrival', analysis: { kind: 'arrival', car: { brand: 'Kia', model: 'Rio' } }, research: { specs: '', corrections: {} }, candidates: [], description: '',
    llm: { gemini: async () => ({ text: '{"decision":"publish","fixes":{"color":"белый","status":"продана"}}', model: 'g' }) } });
  assert.equal(r3.decision, 'ask_owner');
  assert.deepEqual(r3.fixes, { color: 'белый' });
  const r5 = await reviewIntake({ settings: {}, kind: 'arrival', analysis: { kind: 'arrival', car: { brand: 'Kia', model: 'Rio', year: '2020', price: '6500000' } }, research: null, candidates: [], description: '',
    llm: { gemini: async () => ({ text: '{"decision":"publish","fixes":{"price":1,"mileage":5,"nuances":"нет","model":"Rio X"}}', model: 'g' }) } });
  assert.deepEqual(r5.fixes, { model: 'Rio X' });
  // несколько машин в одном видео — только с владельцем
  const r4 = await reviewIntake({ settings: {}, kind: 'arrival', analysis: { kind: 'arrival', multiple: true, car: { brand: 'Kia', model: 'Rio', year: '2020' } }, research: null, candidates: [], description: '',
    llm: { gemini: async () => ({ text: '{"decision":"publish"}', model: 'g' }) } });
  assert.equal(r4.decision, 'ask_owner');
});

// ---------- Task 5: конвейер ----------
import { createIntake } from '../src/intake.js';

function intakeSetup({ items = [], analysis, research, review, failAnalysis = 0, listError = null, loseVideoOnce = false } = {}) {
  const db = freshDb();
  db.saveSettings({ gemini_key: 'k', gemini_models: 'g1', tiktok_account: 'demo_salon', tiktok_backfill_days: 14 });
  let now = Date.parse('2026-12-07T10:00:00Z');
  const notes = [], asks = [], downloads = [], critic = [];
  let lastVideo = '';
  let analysisCalls = 0;
  const tiktok = {
    list: async () => { if (listError) throw new Error(listError); return items; },
    download: async (url, dir) => {
      downloads.push(url);
      const id = (url.match(/video\/(\d+)/) || url.match(/ZS(\d+)/) || [, '555'])[1];
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + '.mp4'), 'VIDEO' + id);
      lastVideo = path.join(dir, id + '.mp4');
      fs.writeFileSync(path.join(dir, id + '.cover.jpg'), 'JPG' + id);
      const it = items.find(i => i.id === id);
      return { id, url: `https://www.tiktok.com/@demo_salon/video/${id}`, description: it?.description || 'подпись', timestamp: it?.timestamp || now / 1000, video: path.join(dir, id + '.mp4'), thumb: path.join(dir, id + '.cover.jpg') };
    }
  };
  const llm = {
    videoPart: async ({ data }) => ({ inlineData: { mimeType: 'video/mp4', data: data.toString('base64') } }),
    gemini: async (req) => {
      const { system, tools } = req;
      if (system.includes('Определи тип видео')) {
        analysisCalls++;
        if (analysisCalls <= failAnalysis) throw new Error('HTTP 503 перегружен');
        if (loseVideoOnce && analysisCalls === 1) fs.rmSync(lastVideo);   // сбой между сохранением машины и копированием видео
        return { text: JSON.stringify(analysis), model: 'g1' };
      }
      if (tools) return { text: 'исследование', sources: [{ title: 's', uri: 'https://s' }] };
      if (system.includes('Преобразуй')) return { text: JSON.stringify(research || { specs: 'типовые', options_info: 'опции', corrections: {} }) };
      if (system.includes('придирчивый')) critic.push(req.parts[0].text);
      if (system.includes('придирчивый')) return { text: JSON.stringify(typeof review === 'function' ? review() : review), model: 'g1' };
      throw new Error('неожиданный запрос');
    }
  };
  const intake = createIntake({ db, tiktok, llm, notify: async (t) => { notes.push(t); return true; }, ask: async (t, b) => { asks.push({ text: t, buttons: b.flat().map(x => x.data) }); }, clock: () => now });
  return { db, intake, notes, asks, downloads, critic, tick: (ms) => { now += ms; }, now: () => now };
}
const rio = { kind: 'arrival', confidence: 0.95, evidence: 'показали', car: { brand: 'Kia', model: 'Rio', year: '2020', price: '6500000', color: 'белый' } };
const soldCamry = { kind: 'sold', confidence: 0.9, evidence: 'продано', car: { brand: 'Toyota', model: 'Camry', year: '2018' } };
const fresh = (id, desc = 'Kia Rio 2020') => ({ id, url: `https://www.tiktok.com/@demo_salon/video/${id}`, description: desc, timestamp: Date.parse('2026-12-07T09:00:00Z') / 1000 });

test('поступление: машина, видео, обложка, ссылки ожидающим', async () => {
  const t = intakeSetup({ items: [fresh('7')], analysis: rio, research: { specs: 'Rio 4, 1.6 л 123 л.с.', options_info: 'Подогрев руля — тепло зимой', corrections: { model: 'Rio' } }, review: { decision: 'publish', reason: 'всё сходится' } });
  t.db.client('77010000001@s.whatsapp.net', '77010000001');
  t.db.addMessage('77010000001@s.whatsapp.net', 'client', 'ищу рио');
  t.db.updateClient('77010000001@s.whatsapp.net', { name: 'Асель' });
  t.db.run("INSERT INTO wishes(chat,brand,model,body,max_price,created_at) VALUES('77010000001@s.whatsapp.net','Kia','Rio','',7000000,'x')");
  const r = await t.intake.check();
  assert.equal(r.processed, 1);
  const car = t.db.cars()[0];
  assert.equal(car.status, 'в наличии');
  assert.equal(`${car.brand} ${car.model} ${car.year} ${car.price}`, 'Kia Rio 2020 6500000');
  assert.equal(car.specs, 'Rio 4, 1.6 л 123 л.с.');
  assert.equal(car.options_info, 'Подогрев руля — тепло зимой');
  assert.equal(car.video_url, 'https://www.tiktok.com/@demo_salon/video/7');
  assert.deepEqual(car.photos, ['0-cover.jpg', '1-video.mp4']);
  assert.equal(fs.readFileSync(path.join(t.db.photoDir(car.id), '1-video.mp4'), 'utf8'), 'VIDEO7');
  const v = t.db.video('7');
  assert.equal(v.status, 'опубликовано');
  assert.equal(v.car_id, car.id);
  assert.equal(v.kind, 'arrival');
  assert.match(t.notes.join('\n'), /✅/);
  assert.match(t.notes.join('\n'), /Асель/);
  assert.match(t.notes.join('\n'), /https:\/\/wa\.me\/77010000001\?text=/);
  assert.equal(fs.existsSync(path.join(t.db.dataDir, 'tiktok-tmp')) ? fs.readdirSync(path.join(t.db.dataDir, 'tiktok-tmp')).length : 0, 0);
});

test('повторное видео той же машины не создаёт дубль', async () => {
  const t = intakeSetup({ items: [fresh('8')], analysis: rio, review: { decision: 'publish', match_car_id: 1, reason: 'та же' } });
  t.db.saveCar({ brand: 'Kia', model: 'Rio', year: 2020, price: 6400000 });
  await t.intake.check();
  assert.equal(t.db.cars().length, 1);
  const car = t.db.car(1);
  assert.equal(car.price, 6400000);            // заполненное владельцем не трогаем
  assert.equal(car.color, 'белый');            // пустое дополняем
  assert.equal(car.specs, 'типовые');
  assert.ok(car.photos.includes('video-8.mp4'));
  assert.equal(t.db.video('8').car_id, 1);
});

test('неуверенно — черновик и вопрос владельцу, кнопка публикует', async () => {
  const t = intakeSetup({ items: [fresh('9'), fresh('10')], analysis: rio, review: { decision: 'ask_owner', reason: 'не видно года', questions: ['Какой год?'] } });
  await t.intake.check();
  const [a, b] = t.db.cars().sort((x, y) => x.id - y.id);
  assert.equal(a.status, 'на проверке');
  assert.equal(t.db.video('10').status, 'ждёт решения');
  assert.ok(t.asks.some(x => x.buttons.includes('v:10:publish') && x.buttons.includes('v:10:reject') && /Какой год/.test(x.text)));
  const r = await t.intake.resolve('10', 'publish');
  assert.match(r.text, /Опубликовано/);
  assert.equal(t.db.car(a.id).status, 'в наличии');
  assert.equal(t.db.video('10').status, 'опубликовано');
  assert.match((await t.intake.resolve('10', 'publish')).text, /уже/i);
  await t.intake.resolve('9', 'reject');
  assert.equal(t.db.car(b.id), undefined);
  assert.equal(t.db.video('9').status, 'отклонено');
});

test('продажа: снимает одну, кнопка возвращает', async () => {
  const t = intakeSetup({ items: [fresh('11', 'Продано!')], analysis: soldCamry, review: () => ({ decision: 'publish', match_car_id: 1, reason: 'та самая' }) });
  t.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018, price: 11500000, status: 'резерв', body: 'седан' });
  t.db.saveCar({ brand: 'Hyundai', model: 'Sonata', year: 2019, price: 11000000, body: 'седан' });
  t.db.client('77012223344@s.whatsapp.net', '77012223344');
  t.db.addMessage('77012223344@s.whatsapp.net', 'client', 'камри');
  t.db.updateClient('77012223344@s.whatsapp.net', { interested: '[1]' });
  await t.intake.check();
  assert.equal(t.db.car(1).status, 'продана');
  assert.equal(t.db.video('11').status, 'снято с продажи');
  const msg = t.asks.find(x => x.buttons.includes('v:11:undo'));
  assert.ok(msg);
  assert.match(msg.text, /wa\.me\/77012223344/);
  assert.match(decodeURIComponent(msg.text), /Sonata/);
  await t.intake.resolve('11', 'undo');
  assert.equal(t.db.car(1).status, 'резерв');
});

test('продажа без однозначной машины — только вопрос', async () => {
  const t = intakeSetup({ items: [fresh('12', 'Продано')], analysis: soldCamry, review: { decision: 'ask_owner', reason: 'две камри' } });
  t.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018, price: 11500000 });
  t.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018, price: 12000000 });
  await t.intake.check();
  assert.deepEqual(t.db.cars().map(c => c.status), ['в наличии', 'в наличии']);
  const q = t.asks.at(-1);
  assert.ok(q.buttons.includes('v:12:sold:1') && q.buttons.includes('v:12:sold:2') && q.buttons.includes('v:12:keep'));
  assert.deepEqual(JSON.parse(t.db.video('12').data).candidates.sort((a, b) => a.id - b.id), [{ id: 1, title: '№1 Toyota Camry 2018' }, { id: 2, title: '№2 Toyota Camry 2018' }]);
  await t.intake.resolve('12', 'sold', '2');
  assert.equal(t.db.car(2).status, 'продана');
  assert.equal(t.db.car(1).status, 'в наличии');
});

test('первый запуск: старые видео пропускаются', async () => {
  const old = (id) => ({ ...fresh(id), timestamp: Date.parse('2026-11-01T00:00:00Z') / 1000 });
  const t = intakeSetup({ items: [fresh('22', 'смешное видео'), old('21'), old('20')], analysis: { kind: 'other', car: {} }, review: { decision: 'skip' } });
  await t.intake.check();
  assert.deepEqual(t.downloads, ['https://www.tiktok.com/@demo_salon/video/22']);
  assert.equal(t.db.video('20').status, 'пропущено');
  assert.match(t.db.video('20').error, /старое/);
  assert.equal(t.db.video('22').status, 'пропущено');
  assert.equal(t.db.video('22').kind, 'other');
  assert.equal(t.db.cars().length, 0);
  await t.intake.check();
  assert.equal(t.downloads.length, 1);
  // старое видео можно обработать вручную
  await t.intake.resolve('20', 'process');
  assert.equal(t.downloads.length, 2);
});

test('сбой ИИ — ошибка и повтор до 3 раз', async () => {
  const t = intakeSetup({ items: [fresh('30')], analysis: rio, review: { decision: 'publish' }, failAnalysis: 99 });
  for (let i = 0; i < 4; i++) await t.intake.check();
  assert.equal(t.downloads.length, 3);
  const v = t.db.video('30');
  assert.equal(v.status, 'ошибка');
  assert.equal(v.attempts, 3);
  assert.match(v.error, /503/);
});

test('TikTok недоступен — без падения, уведомление раз в сутки', async () => {
  const t = intakeSetup({ listError: 'TikTok: HTTP Error 403' });
  await t.intake.check();
  await t.intake.check();
  assert.equal(t.notes.length, 1);
  assert.match(t.notes[0], /403/);
  assert.match(t.intake.status.lastError, /403/);
  t.tick(25 * 3600e3);
  await t.intake.check();
  assert.equal(t.notes.length, 2);
});

test('одна ссылка дважды — одна машина', async () => {
  const t = intakeSetup({ analysis: rio, review: { decision: 'publish' } });
  const url = 'https://www.tiktok.com/@demo_salon/video/40';
  const [a, b] = await Promise.all([t.intake.processUrl(url), t.intake.processUrl(url)]);
  assert.equal(t.db.cars().length, 1);
  assert.equal(t.downloads.length, 1);
  assert.equal([a, b].filter(x => x.already).length, 1);
  // короткая ссылка на то же видео: id узнаём после скачивания, второй машины нет
  assert.equal((await t.intake.processUrl('https://vt.tiktok.com/ZS40/')).already, true);
  assert.equal(t.db.cars().length, 1);
});

// ---------- Task 6: Telegram ----------
import { createTelegramBot } from '../src/tgbot.js';
import { telegramAsk } from '../src/features.js';

test('Telegram: ссылка, кнопка, чужой чат игнорируется', async () => {
  const db = freshDb();
  db.saveSettings({ tg_token: 'T', tg_chat: '100' });
  const calls = [];
  let polls = 0;
  const fetchFn = async (url, opt) => {
    const method = url.split('/').pop(), body = JSON.parse(opt.body || '{}');
    calls.push({ method, body });
    if (method === 'getUpdates') return Response.json({ ok: true, result: polls++ ? [] : [
      { update_id: 5, message: { chat: { id: 100, type: 'private' }, text: 'вот https://www.tiktok.com/@demo_salon/video/77' } },
      { update_id: 6, message: { chat: { id: 999, type: 'private' }, text: 'https://www.tiktok.com/@x/video/1' } },
      { update_id: 7, callback_query: { id: 'cb1', from: { id: 100 }, message: { chat: { id: 100 }, message_id: 42 }, data: 'v:77:sold:3' } },
      { update_id: 8, callback_query: { id: 'cb2', from: { id: 999 }, message: { chat: { id: 999 }, message_id: 1 }, data: 'v:77:undo' } },
      { update_id: 9, message: { chat: { id: 100, type: 'private' }, text: '/check' } }] });
    return Response.json({ ok: true, result: {} });
  };
  const seen = { urls: [], resolves: [], checks: 0 };
  const intake = {
    processUrl: async (u) => { seen.urls.push(u); return { video: { id: '77', status: 'пропущено', error: 'не про продажу конкретной машины' } }; },
    resolve: async (...a) => { seen.resolves.push(a); return { text: '🏁 Снял с продажи: №3' }; },
    check: async () => { seen.checks++; return { processed: 2 }; }
  };
  const bot = createTelegramBot({ db, intake, fetchFn, log: () => {} });
  await bot.pollOnce();
  await bot.idle();
  assert.deepEqual(seen.urls, ['https://www.tiktok.com/@demo_salon/video/77']);
  assert.deepEqual(seen.resolves, [['77', 'sold', '3']]);
  assert.equal(seen.checks, 1);
  assert.ok(calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'cb1'));
  assert.ok(!calls.some(c => c.body.callback_query_id === 'cb2'));
  assert.ok(calls.some(c => c.method === 'editMessageReplyMarkup' && c.body.chat_id === 100 && c.body.message_id === 42));
  const texts = calls.filter(c => c.method === 'sendMessage').map(c => c.body.text).join('\n');
  assert.match(texts, /Снял с продажи/);
  assert.match(texts, /не про продажу/);
  assert.match(texts, /Проверил TikTok: новых видео 2/);
  assert.ok(calls.filter(c => c.method === 'sendMessage').every(c => String(c.body.chat_id) === '100'));
  await bot.pollOnce();
  assert.equal(calls.filter(c => c.method === 'getUpdates').at(-1).body.offset, 10);

  const asked = [];
  await telegramAsk(db, 'Опубликовать?', [[{ text: 'Да', data: 'v:1:publish' }]], async (url, opt) => { asked.push(JSON.parse(opt.body)); return Response.json({ ok: true, result: {} }); });
  assert.deepEqual(asked[0].reply_markup, { inline_keyboard: [[{ text: 'Да', callback_data: 'v:1:publish' }]] });
  assert.equal(asked[0].chat_id, '100');
});

// ---------- Task 7: панель ----------
import { createWeb } from '../src/web.js';

test('панель: журнал видео и решения', async () => {
  const db = freshDb();
  db.saveSettings({ claude_key: 'sk-ant-secret-1234' });
  db.saveVideo({ id: '5', url: 'https://www.tiktok.com/@a/video/5', status: 'ждёт решения', kind: 'arrival', data: { review: { reason: 'нет года' } } });
  const urls = [], res = [];
  let checks = 0;
  const intake = { check: async () => { checks++; return { processed: 1 }; }, processUrl: async (u) => { urls.push(u); return {}; },
    resolve: async (...a) => { res.push(a); return { text: 'ok' }; }, status: { lastCheck: 'x', lastError: '' } };
  const server = createWeb({ db, wa: { state: {}, transport: {} }, brain: {}, simulator: async () => ({}), intake });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/`, h = { 'x-panel': '1' };
  const post = (u, body) => fetch(base + u, { method: 'POST', headers: h, body: JSON.stringify(body || {}) });
  try {
    const v = await (await fetch(base + 'videos', { headers: h })).json();
    assert.equal(v.list.length, 1);
    assert.equal(v.list[0].data.review.reason, 'нет года');
    assert.equal(v.status.lastCheck, 'x');
    assert.equal((await post('videos/url', { url: 'https://kolesa.kz/1' })).status, 400);
    assert.deepEqual(await (await post('videos/url', { url: ' https://www.tiktok.com/@a/video/6?lang=ru ' })).json(), { started: true });
    assert.deepEqual(await (await post('videos/5/publish')).json(), { text: 'ok' });
    await post('videos/5/sold', { arg: 3 });
    assert.deepEqual(res, [['5', 'publish', undefined], ['5', 'sold', '3']]);
    assert.deepEqual(await (await post('videos/check')).json(), { started: true });
    assert.deepEqual(await (await post('videos/5/process')).json(), { started: true });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(urls, ['https://www.tiktok.com/@a/video/6']);
    assert.equal(checks, 1);
    assert.deepEqual(res.at(-1).slice(0, 2), ['5', 'process']);
    const st = await (await fetch(base + 'state', { headers: h })).json();
    assert.match(st.settings.claude_key, /^•+1234$/);
    assert.equal(st.version, '9.0');
  } finally { server.close(); }
});


// ---------- исправления после ревью ----------
import { buildPrompt } from '../src/prompt.js';
import { notifyOwner } from '../src/features.js';

test('ревью I1: двойное «Обработать» — одна машина', async () => {
  const t = intakeSetup({ analysis: rio, review: { decision: 'publish' } });
  t.db.saveVideo({ id: '20', url: 'https://www.tiktok.com/@demo_salon/video/20', account: 'demo_salon', status: 'пропущено', error: 'старое видео' });
  await Promise.all([t.intake.resolve('20', 'process'), t.intake.resolve('20', 'process')]);
  assert.equal(t.downloads.length, 1);
  assert.equal(t.db.cars().length, 1);
});

test('ревью I2: ручная ссылка до первого списка не отключает отсечку 14 дней', async () => {
  const old = (id) => ({ ...fresh(id), timestamp: Date.parse('2026-09-01T00:00:00Z') / 1000 });
  const t = intakeSetup({ items: [old('51'), old('52')], analysis: rio, review: { decision: 'publish' } });
  await t.intake.processUrl('https://www.tiktok.com/@demo_salon/video/50');
  await t.intake.check();
  assert.deepEqual(t.downloads, ['https://www.tiktok.com/@demo_salon/video/50']);
  assert.equal(t.db.video('51').status, 'пропущено');
});

test('ревью I3: та же машина под другим названием модели — критик её видит', async () => {
  const t = intakeSetup({ items: [fresh('60')], analysis: { kind: 'arrival', confidence: 0.9, car: { brand: 'Toyota', model: 'Prado', year: '2015' } }, review: { decision: 'ask_owner' } });
  t.db.saveCar({ brand: 'Toyota', model: 'Land Cruiser Prado', year: 2015, price: 18000000 });
  t.db.saveCar({ brand: 'Mercedes-Benz', model: 'E 200', year: 2015 });
  t.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2015, status: 'на проверке' });
  await t.intake.check();
  assert.match(t.critic[0], /\[id 1\] Toyota Land Cruiser Prado 2015/);
  assert.doesNotMatch(t.critic[0], /Mercedes/);
});

test('ревью I4: продажа — снимает только если такая машина одна и совпадает с видео', async () => {
  const twins = intakeSetup({ items: [fresh('70', 'Продано')], analysis: soldCamry, review: { decision: 'publish', match_car_id: 1 } });
  twins.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018 });
  twins.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018 });
  await twins.intake.check();
  assert.deepEqual(twins.db.cars().map(c => c.status), ['в наличии', 'в наличии']);
  assert.equal(twins.db.video('70').status, 'ждёт решения');
  const wrong = intakeSetup({ items: [fresh('71', 'Продано')], analysis: soldCamry, review: { decision: 'publish', match_car_id: 2 } });
  wrong.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018 });
  wrong.db.saveCar({ brand: 'Hyundai', model: 'Sonata', year: 2018 });
  await wrong.intake.check();
  assert.equal(wrong.db.car(2).status, 'в наличии');
  assert.equal(wrong.db.video('71').status, 'ждёт решения');
});

test('ревью I5: видео не обрабатывается — владелец узнаёт, через сутки повтор', async () => {
  const t = intakeSetup({ items: [fresh('80')], analysis: rio, review: { decision: 'publish' }, failAnalysis: 99 });
  for (let i = 0; i < 4; i++) await t.intake.check();
  assert.equal(t.downloads.length, 3);
  assert.equal(t.notes.filter(n => /⚠️/.test(n)).length, 1);
  assert.match(t.notes[0], /503/);
  t.tick(25 * 3600e3);
  await t.intake.check();
  assert.equal(t.downloads.length, 4);
  assert.equal(t.notes.filter(n => /⚠️/.test(n)).length, 2);
});

test('ревью I6: характеристики из интернета не раздувают подсказку', () => {
  const cars = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, brand: 'Kia', model: 'Rio', year: 2020, photos: [], defects: [], specs: `SPEC${i} ` + 'х'.repeat(1400), options_info: `OPT${i} ` + 'о'.repeat(2900) }));
  const base = { settings: { salon_name: 'Л', intro: 'Здравствуйте', repair_prices: '' }, client: { status: 'новый' }, ranked: cars, detailed: cars, listLimit: 200, isFirst: false, time: '' };
  const full = buildPrompt(base);
  for (const i of [0, 1, 2]) assert.ok(full.includes(`SPEC${i}`) && full.includes(`OPT${i}`));
  assert.ok(!full.includes('SPEC3') && !full.includes('OPT4'));
  assert.ok(!full.includes('х'.repeat(700)) && !full.includes('о'.repeat(1000)));
  const compact = buildPrompt({ ...base, listLimit: 12, compact: true });
  assert.ok(!compact.includes('SPEC0') && !compact.includes('OPT0'));
});

test('ревью M1: сбой после создания машины — повтор не делает вторую', async () => {
  const t = intakeSetup({ items: [fresh('90')], analysis: rio, review: { decision: 'publish' }, loseVideoOnce: true });
  await t.intake.check();
  assert.equal(t.db.video('90').status, 'ошибка');
  await t.intake.check();
  assert.equal(t.db.cars().length, 1);
  assert.equal(t.db.video('90').status, 'опубликовано');
  assert.ok(t.db.cars()[0].photos.includes('1-video.mp4'));
});

test('ревью M2: временную папку не удалить (антивирус) — видео всё равно обработано', async () => {
  const t = intakeSetup({ analysis: rio, review: { decision: 'publish' } });
  const rm = fs.rmSync;
  fs.rmSync = () => { throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); };
  try { await t.intake.processUrl('https://www.tiktok.com/@demo_salon/video/91'); }
  finally { fs.rmSync = rm; }
  assert.equal(t.db.video('91').status, 'опубликовано');
});

test('ревью M3: длинные сообщения в Telegram делятся по строкам, кнопки — у последнего', async () => {
  const db = freshDb();
  db.saveSettings({ tg_token: 'T', tg_chat: '100', notify_owner: false });
  const sent = [];
  const fetchFn = async (url, opt) => { sent.push(JSON.parse(opt.body)); return Response.json({ ok: true, result: {} }); };
  const line = (i) => `• клиент ${i}: https://wa.me/7701000000${i}?text=` + '%D0%B0'.repeat(100);
  const text = ['Шапка', ...Array.from({ length: 8 }, (_, i) => line(i))].join('\n');
  await telegramAsk(db, text, [[{ text: 'Да', data: 'v:1:publish' }]], fetchFn);
  assert.ok(sent.length >= 2);
  assert.ok(sent.every(m => m.text.length <= 4000));
  assert.equal(sent.map(m => m.text).join('\n'), text);
  assert.ok(sent.slice(0, -1).every(m => !m.reply_markup) && sent.at(-1).reply_markup);
  sent.length = 0;
  assert.equal(await notifyOwner(db, null, text, fetchFn), true);
  assert.ok(sent.length >= 2 && sent.every(m => m.text.length <= 4000));
});

test('ревью M5: видео, прерванное при скачивании, обрабатывается снова', async () => {
  const t = intakeSetup({ items: [fresh('95')], analysis: rio, review: { decision: 'publish' } });
  t.db.saveVideo({ id: '95', url: 'https://www.tiktok.com/@demo_salon/video/95', account: 'demo_salon' });   // статус не записан: программа закрылась
  await t.intake.check();
  assert.equal(t.db.video('95').status, 'опубликовано');
});

test('видео старше 2 дней (догоняем при первом запуске) — только с подтверждения владельца', async () => {
  const fiveDays = (id, desc) => ({ ...fresh(id, desc), timestamp: Date.parse('2026-12-02T10:00:00Z') / 1000 });
  const t = intakeSetup({ items: [fiveDays('101')], analysis: rio, review: { decision: 'publish' } });
  await t.intake.check();
  assert.equal(t.db.cars()[0].status, 'на проверке');
  assert.ok(t.asks.some(a => a.buttons.includes('v:101:publish') && /старше 2 дней/.test(a.text)));
  const s = intakeSetup({ items: [fiveDays('102', 'Продано')], analysis: soldCamry, review: { decision: 'publish', match_car_id: 1 } });
  s.db.saveCar({ brand: 'Toyota', model: 'Camry', year: 2018 });
  await s.intake.check();
  assert.equal(s.db.car(1).status, 'в наличии');
  assert.ok(s.asks.some(a => a.buttons.includes('v:102:sold:1')));
});
