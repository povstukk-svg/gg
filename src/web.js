import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { carFromText, findTelegramChat, listWishes, notifyOwner, saveExample, stats, telegram, wishMatches } from './features.js';
import { CAR_FIELDS, CAR_STATUSES, CLIENT_STATUSES, REAL_CLIENT, normPhone } from './db.js';
import { carCard, cardCover } from './cards.js';
import { clientLang } from './lang.js';
import { tiktokUrls } from './tiktok.js';

// ключи и токены в браузер целиком не отдаём: только последние 4 символа
const SECRETS = ['gemini_key', 'groq_key', 'tg_token', 'claude_key'];
const MASK = '••••••';
export const maskSettings = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, SECRETS.includes(k) && v ? MASK + String(v).trim().slice(-4) : v]));
const unmask = (patch) => Object.fromEntries(Object.entries(patch).filter(([k, v]) => !(SECRETS.includes(k) && String(v).startsWith(MASK))));

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4' };

export function toCsv(rows, cols) {
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '\ufeff' + [cols.join(';'), ...rows.map(r => cols.map(c => cell(r[c])).join(';'))].join('\r\n');
}
export function parseCsv(text) {
  text = text.replace(/^\ufeff/, '');
  const sep = text.split('\n')[0].includes(';') ? ';' : ',';
  const rows = [[]]; let cur = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch; }
    else if (ch === '"' && cur === '') quoted = true;
    else if (ch === sep) { rows.at(-1).push(cur); cur = ''; }
    else if (ch === '\n') { rows.at(-1).push(cur); cur = ''; rows.push([]); }
    else if (ch !== '\r') cur += ch;
  }
  rows.at(-1).push(cur);
  const [head, ...body] = rows.filter(r => r.some(x => x !== ''));
  return body.map(r => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ''])));
}

export function createWeb({ db, wa, brain, simulator, intake = null, password = '', host = '127.0.0.1', notify = (t) => notifyOwner(db, wa.transport, t), parseCar = carFromText }) {
  if (host !== '127.0.0.1' && password.length < 8) throw new Error('Для доступа по сети задайте PANEL_PASSWORD (от 8 символов)');
  const json = (res, code, data) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
  const body = async (req, limit = 40e6) => {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > limit) throw new Error('Файл слишком большой'); chunks.push(c); }
    return Buffer.concat(chunks);
  };
  const jsonBody = async (req) => JSON.parse((await body(req, 5e6)).toString('utf8') || '{}');

  async function api(req, res, url) {
    const p = url.pathname.slice(5).split('/').map(decodeURIComponent);
    const key = `${req.method} ${p[0]}`;

    if (key === 'GET state') {
      const day = new Date(Date.now() - 86400e3).toISOString();
      const n = (sql, ...a) => db.get(sql, ...a).n;
      return json(res, 200, { version: '9.0', whatsapp: wa.state, settings: maskSettings(db.settings()), carStatuses: CAR_STATUSES, clientStatuses: CLIENT_STATUSES,
        stats: { 'Машин в наличии': n("SELECT COUNT(*) n FROM cars WHERE status='в наличии'"), 'Клиентов': n(`SELECT COUNT(*) n FROM clients WHERE ${REAL_CLIENT}`),
          'Сообщений за сутки': n('SELECT COUNT(*) n FROM messages WHERE created_at>?', day), 'Ждут вас': n(`SELECT COUNT(*) n FROM clients WHERE attention<>'' AND ${REAL_CLIENT}`),
          'TikTok: ждут решения': n("SELECT COUNT(*) n FROM videos WHERE status='ждёт решения'") } });
    }
    if (key === 'POST settings') { db.saveSettings(unmask(await jsonBody(req))); return json(res, 200, maskSettings(db.settings())); }
    if (key === 'POST backup') { const to = db.backup(); return json(res, 200, { to }); }
    if (key === 'GET card') {
      const car = db.car(p[1]); if (!car) return json(res, 404, { error: 'Нет машины' });
      const cover = cardCover(car);
      return json(res, 200, { text: carCard(car, db.settings()), cover: cover ? `/photos/${car.id}/${encodeURIComponent(cover)}` : '' });
    }
    if (key === 'POST sendcard') {
      const c = db.get('SELECT * FROM clients WHERE chat=?', p[1]); if (!c) return json(res, 404, { error: 'Нет клиента' });
      const car = db.car((await jsonBody(req)).id); if (!car) return json(res, 404, { error: 'Нет машины' });
      const lang = clientLang(db.history(c.chat, 8).filter(m => m.role === 'client').map(m => m.text));
      const text = carCard(car, db.settings(), lang), cover = cardCover(car);
      if (cover) await wa.transport.sendMedia(c.chat, path.join(db.photoDir(car.id), cover), text);
      else await wa.transport.sendText(c.chat, text);
      let sent = []; try { sent = JSON.parse(c.sent_photos) || []; } catch {}
      db.updateClient(c.chat, { sent_photos: JSON.stringify([...new Set([...sent, 'c' + car.id])]) });
      db.addMessage(c.chat, 'owner', `[вы отправили карточку: №${car.id} ${car.brand} ${car.model}]`);
      return json(res, 200, {});
    }
    if (key === 'GET cars') return json(res, 200, db.cars());
    if (key === 'POST cars') {
      const input = await jsonBody(req);
      const before = input.id ? db.car(input.id) : null;
      const car = db.saveCar(input);
      // новая или снова доступная машина: сообщаем владельцу, кто такую ждал (клиентам не пишем)
      const waiting = listWishes(db).filter(w => wishMatches(w, car) && !(before && wishMatches(w, before)));
      if (waiting.length) notify(`🚗 ${car.brand} ${car.model} ${car.year || ''}: ждали ${waiting.map(w => `${w.name || 'клиент'} +${w.phone || '?'}`).join(', ')}`).catch(e => db.log('warn', e.message));
      return json(res, 200, car);
    }
    if (key === 'POST voicecar') return json(res, 200, await parseCar({ db, text: (await jsonBody(req)).text }));
    if (key === 'GET wishes') return json(res, 200, listWishes(db));
    if (key === 'DELETE wishes') { db.run('DELETE FROM wishes WHERE id=?', Number(p[1])); return json(res, 200, {}); }
    if (key === 'GET stats') return json(res, 200, stats(db));
    if (key === 'GET examples') return json(res, 200, db.all('SELECT * FROM examples ORDER BY id DESC'));
    if (key === 'POST examples') { saveExample(db, await jsonBody(req)); return json(res, 200, {}); }
    if (key === 'DELETE examples') { db.run('DELETE FROM examples WHERE id=?', Number(p[1])); return json(res, 200, {}); }
    if (key === 'POST telegram') {
      if (p[1] === 'find') return json(res, 200, await findTelegramChat(db));
      await telegram(db, 'sendMessage', { chat_id: db.settings().tg_chat, text: 'Проверка: уведомления работают' });
      return json(res, 200, {});
    }
    if (key === 'DELETE cars') { db.deleteCar(p[1]); return json(res, 200, {}); }
    if (key === 'POST photos') {
      const car = db.car(p[1]); if (!car) return json(res, 404, { error: 'Нет машины' });
      const ext = path.extname(url.searchParams.get('name') || '').toLowerCase();
      if (!['.jpg', '.jpeg', '.png', '.webp', '.mp4'].includes(ext)) return json(res, 400, { error: 'Только JPG, PNG, WEBP, MP4 (HEIC с iPhone переведите в JPG)' });
      const data = await body(req);
      fs.mkdirSync(db.photoDir(car.id), { recursive: true });
      const defect = url.searchParams.get('kind') === 'defect';
      const file = `${defect ? 'defect-' : ''}${Date.now()}-${Math.floor(Math.random() * 1e6)}${ext}`;
      fs.writeFileSync(path.join(db.photoDir(car.id), file), data);
      if (defect) db.run('INSERT INTO defect_photos(car_id,file,note) VALUES(?,?,?)', car.id, file, String(url.searchParams.get('note') || '').slice(0, 200));
      return json(res, 200, db.car(car.id));
    }
    if (key === 'DELETE photos') {
      const file = path.basename(p[2] || '_');
      fs.rmSync(path.join(db.photoDir(p[1]), file), { force: true });
      db.run('DELETE FROM defect_photos WHERE car_id=? AND file=?', Number(p[1]), file);
      return json(res, 200, {});
    }
    if (key === 'POST import') {
      let added = 0; const errors = [];
      for (const [i, row] of parseCsv((await body(req, 5e6)).toString('utf8')).entries()) {
        try { if (row.id && !db.car(row.id)) delete row.id; db.saveCar(row); added++; } catch (e) { errors.push(`строка ${i + 2}: ${e.message}`); }
      }
      return json(res, 200, { added, errors });
    }
    if (key === 'GET export') {
      const clients = p[1] === 'clients';
      const csv = clients ? toCsv(db.all(`SELECT * FROM clients WHERE ${REAL_CLIENT}`), ['phone','name','status','budget','trade_in','visit_time','notes','first_contact','last_contact'])
        : toCsv(db.cars(), ['id', ...CAR_FIELDS]);
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${clients ? 'clients' : 'cars'}.csv"` });
      return res.end(csv);
    }
    if (key === 'GET clients') return json(res, 200, db.all(`SELECT * FROM clients WHERE ${REAL_CLIENT} ORDER BY (attention<>'') DESC, last_contact DESC`));
    if (key === 'GET messages') return json(res, 200, db.history(p[1], 300));
    if (key === 'POST client') {
      const b = await jsonBody(req);
      const patch = {};
      for (const k of ['name','status','notes','visit_time','trade_in','budget','paused_until','attention']) if (k in b) patch[k] = b[k];
      db.updateClient(p[1], patch);
      return json(res, 200, {});
    }
    if (key === 'DELETE client') { db.run('DELETE FROM messages WHERE chat=?', p[1]); db.run('DELETE FROM wishes WHERE chat=?', p[1]); db.run('DELETE FROM clients WHERE chat=?', p[1]); return json(res, 200, {}); }
    if (key === 'POST send') {
      const { text } = await jsonBody(req);
      if (!String(text || '').trim()) return json(res, 400, { error: 'Пустое сообщение' });
      const c = db.get('SELECT * FROM clients WHERE chat=?', p[1]); if (!c) return json(res, 404, { error: 'Нет клиента' });
      await wa.transport.sendText(c.chat, String(text));
      brain.ownerWrote({ chat: c.chat, phone: c.phone, text: String(text) });
      return json(res, 200, {});
    }
    if (key === 'GET personal') return json(res, 200, db.all('SELECT * FROM personal ORDER BY name'));
    if (key === 'POST personal') {
      const b = await jsonBody(req); let added = 0;
      for (const line of String(b.list || '').split('\n')) {
        const m = line.match(/^([+\d\s()\-]{10,})(.*)$/); if (!m) continue;
        const phone = normPhone(m[1]); if (phone.length < 10) continue;
        db.run('INSERT OR REPLACE INTO personal(phone,name) VALUES(?,?)', phone, m[2].replace(/^[\s,;]+/, '')); added++;
      }
      return json(res, 200, { added });
    }
    if (key === 'DELETE personal') { db.run('DELETE FROM personal WHERE phone=?', p[1]); return json(res, 200, {}); }
    if (key === 'POST simulate') return json(res, 200, await simulator(await jsonBody(req)));
    // ---------- видео из TikTok ----------
    if (key === 'GET videos') {
      const list = db.videos(100).map(v => { let data = {}; try { data = JSON.parse(v.data || '{}'); } catch {} return { ...v, data }; });
      return json(res, 200, { list, status: intake?.status || { note: 'проверка TikTok не запущена' } });
    }
    if (p[0] === 'videos' && req.method === 'POST') {
      if (!intake) return json(res, 503, { error: 'Проверка TikTok не запущена' });
      // долгие задачи (видео смотрится минуту-две) — в фоне, панель обновляет список сама
      const later = (job) => job.catch(e => db.log('warn', 'TikTok: ' + e.message));
      if (p[1] === 'check') { later(intake.check()); return json(res, 200, { started: true }); }
      if (p[1] === 'url') {
        const url = tiktokUrls((await jsonBody(req)).url)[0];
        if (!url) return json(res, 400, { error: 'Это не ссылка на видео TikTok' });
        later(intake.processUrl(url));
        return json(res, 200, { started: true });
      }
      const b = await jsonBody(req);
      if (p[2] === 'process') { later(intake.resolve(p[1], 'process')); return json(res, 200, { started: true }); }
      return json(res, 200, await intake.resolve(p[1], p[2], b.arg === undefined ? undefined : String(b.arg)));
    }
    if (key === 'GET logs') return json(res, 200, db.all('SELECT * FROM logs ORDER BY id DESC LIMIT 300'));
    return json(res, 404, { error: 'Не найдено' });
  }

  const token = crypto.createHmac('sha256', password || '-').update('panel-v1').digest('hex');
  const fails = new Map();
  const hash = (v) => crypto.createHash('sha256').update(v).digest();
  const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));
  const page = (res, code, note) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="apple-mobile-web-app-capable" content="yes"><link rel="apple-touch-icon" href="/icon.png"><title>Авто база</title><body style="font:18px system-ui;max-width:320px;margin:20vh auto;padding:16px"><form method="post" action="/login"><p>Пароль</p><input type="password" name="password" autofocus style="font:inherit;width:100%;padding:10px"><p><button style="font:inherit;padding:10px 20px">Войти</button></p><p>${note}</p></form>`);
  };

  return http.createServer(async (req, res) => {
    try {
      // защита от запросов с чужих сайтов к локальной панели
      if (host === '127.0.0.1' && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return json(res, 403, { error: 'Запрещено' });
      const url = new URL(req.url, 'http://x');
      const open = url.pathname.match(/^\/(icon\.png|manifest\.webmanifest)$/);
      if (open) {
        res.writeHead(200, { 'content-type': TYPES[path.extname(open[1])] });
        return fs.createReadStream(path.join(PUBLIC, open[1])).pipe(res);
      }
      // вход по паролю (cookie работает и в значке на экране iPhone)
      if (password) {
        if (req.method === 'POST' && url.pathname === '/login') {
          const ip = req.socket.remoteAddress;
          const f = fails.get(ip) || { n: 0, until: 0 };
          if (f.until > Date.now()) return page(res, 429, 'Слишком много попыток. Подождите 5 минут.');
          const given = new URLSearchParams((await body(req, 4000)).toString()).get('password') || '';
          if (!same(given, password)) {
            f.n++; if (f.n >= 5) { f.n = 0; f.until = Date.now() + 300e3; }
            fails.set(ip, f);
            return page(res, 401, 'Неверный пароль');
          }
          fails.delete(ip);
          res.writeHead(303, { location: '/', 'set-cookie': `panel=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
          return res.end();
        }
        if (!same((req.headers.cookie || '').match(/(?:^|; )panel=([a-f0-9]+)/)?.[1] || '', token)) return page(res, url.pathname.startsWith('/api/') ? 401 : 200, '');
      }
      if (url.pathname.startsWith('/api/')) {
        const download = req.method === 'GET' && url.pathname.startsWith('/api/export/');
        if (!download && req.headers['x-panel'] !== '1') return json(res, 403, { error: 'Запрещено' });
        return await api(req, res, url);
      }
      let file = null;
      const photo = url.pathname.match(/^\/photos\/(\d+)\/([^/]+)$/);
      if (photo) file = path.join(db.photoDir(photo[1]), path.basename(decodeURIComponent(photo[2])));
      else if (url.pathname === '/') file = path.join(PUBLIC, 'index.html');
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: 'Не найдено' });
      res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      db.log('error', 'Панель: ' + e.message);
      if (!res.headersSent) json(res, 400, { error: e.message }); else res.end();
    }
  });
}
