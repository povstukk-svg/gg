import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from './defaults.js';

export const CAR_FIELDS = ['brand','model','year','price','mileage','color','body','transmission','drive','engine','fuel','steering','vin','equipment','description','nuances','status','pledge','pledge_bank','pledge_amount','painted','puttied','specs','options_info','video_url'];
export const CAR_STATUSES = ['в наличии','резерв','продана','на проверке'];
// эти машины видят клиенты; «на проверке» — черновик из TikTok, ждёт решения владельца
export const SELLABLE = ['в наличии','резерв'];
export const CLIENT_STATUSES = ['новый','интересуется','записан на осмотр','приехал','хочет задаток','купил','поставил своё на продажу','отказ'];

export const now = () => new Date().toISOString();
// «клиент» — только чат, где есть переписка (паузы в личных чатах владельца в список не попадают)
export const REAL_CLIENT = 'EXISTS(SELECT 1 FROM messages m WHERE m.chat=clients.chat)';
export const normPhone = (p) => {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return d;
};

export function openDb(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'photos'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
  db.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS cars(id INTEGER PRIMARY KEY AUTOINCREMENT, brand TEXT NOT NULL, model TEXT NOT NULL, year INTEGER, price INTEGER, mileage INTEGER,
    color TEXT, body TEXT, transmission TEXT, drive TEXT, engine TEXT, fuel TEXT, steering TEXT, vin TEXT, equipment TEXT, description TEXT, nuances TEXT,
    status TEXT NOT NULL DEFAULT 'в наличии', created_at TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS clients(chat TEXT PRIMARY KEY, phone TEXT, name TEXT, status TEXT NOT NULL DEFAULT 'новый', notes TEXT DEFAULT '',
    interested TEXT DEFAULT '[]', sent_photos TEXT DEFAULT '[]', visit_time TEXT DEFAULT '', trade_in TEXT DEFAULT '', budget TEXT DEFAULT '',
    paused_until INTEGER DEFAULT 0, attention TEXT DEFAULT '', first_contact TEXT, last_contact TEXT);
  CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, role TEXT, text TEXT, created_at TEXT);
  CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, id);
  CREATE TABLE IF NOT EXISTS wishes(id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, brand TEXT, model TEXT, body TEXT, max_price INTEGER, created_at TEXT);
  CREATE TABLE IF NOT EXISTS examples(id INTEGER PRIMARY KEY AUTOINCREMENT, question TEXT, good TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS personal(phone TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY AUTOINCREMENT, level TEXT, text TEXT, created_at TEXT);`);

  db.exec('CREATE TABLE IF NOT EXISTS defect_photos(car_id INTEGER, file TEXT, note TEXT, PRIMARY KEY(car_id, file))');
  // видео из TikTok: что уже посмотрели и что с ними сделали
  db.exec(`CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, url TEXT, account TEXT, posted_at TEXT, description TEXT, kind TEXT, status TEXT,
    car_id INTEGER, data TEXT, error TEXT, attempts INTEGER DEFAULT 0, failed_at INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`);
  if (!db.prepare('PRAGMA table_info(videos)').all().some(c => c.name === 'failed_at')) db.exec('ALTER TABLE videos ADD COLUMN failed_at INTEGER DEFAULT 0');
  // обновление старой базы: добавляем новые поля, данные сохраняются
  const columns = db.prepare('PRAGMA table_info(cars)').all().map(c => c.name);
  for (const f of CAR_FIELDS) if (!columns.includes(f)) db.exec(`ALTER TABLE cars ADD COLUMN ${f} ${f === 'pledge_amount' ? 'INTEGER' : 'TEXT'}`);

  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);

  const store = {
    dataDir, all, get, run,
    settings() {
      const s = { ...DEFAULTS };
      for (const r of all('SELECT * FROM settings')) if (r.key in DEFAULTS) s[r.key] = JSON.parse(r.value);
      return s;
    },
    saveSettings(patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (!(k in DEFAULTS)) continue;
        const d = DEFAULTS[k];
        const val = typeof d === 'number' ? (Number.isFinite(+v) ? +v : d) : typeof d === 'boolean' ? v === true || v === 'true' : String(v);
        run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, JSON.stringify(val));
      }
    },
    log(level, text) {
      run('INSERT INTO logs(level,text,created_at) VALUES(?,?,?)', level, String(text).slice(0, 2000), now());
      run('DELETE FROM logs WHERE id < (SELECT MAX(id) FROM logs) - 3000');
      console.log(`[${level}] ${text}`);
    },
    photoDir(id) { return path.join(dataDir, 'photos', String(Number(id))); },
    photos(id) {
      const dir = store.photoDir(id);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter(f => /\.(jpe?g|png|webp|mp4)$/i.test(f)).sort();
    },
    withPhotos(c) {
      const files = store.photos(c.id);
      const notes = Object.fromEntries(all('SELECT file, note FROM defect_photos WHERE car_id=?', c.id).map(r => [r.file, r.note]));
      return { ...c, photos: files.filter(f => !f.startsWith('defect-')), defects: files.filter(f => f.startsWith('defect-')).map(file => ({ file, note: notes[file] || '' })) };
    },
    cars() { return all('SELECT * FROM cars ORDER BY id DESC').map(c => store.withPhotos(c)); },
    car(id) { const c = get('SELECT * FROM cars WHERE id=?', Number(id)); return c && store.withPhotos(c); },
    saveCar(input) {
      const old = input.id ? store.car(input.id) : null;
      const c = {};
      for (const f of CAR_FIELDS) {
        let v = input[f] ?? old?.[f] ?? '';
        if (['year','price','mileage','pledge_amount'].includes(f)) v = String(v).replace(/\D/g, '') ? Number(String(v).replace(/\D/g, '')) : null;
        else v = String(v).trim();
        c[f] = v;
      }
      if (!c.brand || !c.model) throw new Error('Нужны марка и модель');
      if (!CAR_STATUSES.includes(c.status)) c.status = 'в наличии';
      const vals = CAR_FIELDS.map(f => c[f]);
      if (old) {
        run(`UPDATE cars SET ${CAR_FIELDS.map(f => f + '=?').join(',')}, updated_at=? WHERE id=?`, ...vals, now(), old.id);
        return store.car(old.id);
      }
      const r = run(`INSERT INTO cars(${CAR_FIELDS.join(',')},created_at,updated_at) VALUES(${CAR_FIELDS.map(() => '?').join(',')},?,?)`, ...vals, now(), now());
      return store.car(r.lastInsertRowid);
    },
    video(id) { return get('SELECT * FROM videos WHERE id=?', String(id)); },
    videos(limit = 100) { return all('SELECT * FROM videos ORDER BY COALESCE(posted_at, created_at) DESC, created_at DESC LIMIT ?', limit); },
    // запись о видео: новая или дополнение существующей (непереданные поля не трогаем)
    saveVideo(patch) {
      const cols = ['url','account','posted_at','description','kind','status','car_id','data','error','attempts','failed_at'];
      const id = String(patch.id);
      if (!store.video(id)) run('INSERT INTO videos(id,created_at,updated_at) VALUES(?,?,?)', id, now(), now());
      const keys = cols.filter(k => k in patch);
      const val = (k) => (k === 'data' && patch[k] && typeof patch[k] === 'object' ? JSON.stringify(patch[k]) : patch[k] ?? null);
      run(`UPDATE videos SET ${[...keys.map(k => k + '=?'), 'updated_at=?'].join(',')} WHERE id=?`, ...keys.map(val), now(), id);
      return store.video(id);
    },
    deleteCar(id) {
      run('DELETE FROM cars WHERE id=?', Number(id));
      run('DELETE FROM defect_photos WHERE car_id=?', Number(id));
      fs.rmSync(store.photoDir(id), { recursive: true, force: true });
    },
    client(chat, phone = '') {
      let c = get('SELECT * FROM clients WHERE chat=?', chat);
      if (!c) {
        run('INSERT INTO clients(chat,phone,first_contact,last_contact) VALUES(?,?,?,?)', chat, phone, now(), now());
        c = get('SELECT * FROM clients WHERE chat=?', chat);
      } else if (phone && !c.phone) { run('UPDATE clients SET phone=? WHERE chat=?', phone, chat); c.phone = phone; }
      return c;
    },
    updateClient(chat, patch) {
      const allowed = ['name','status','notes','interested','sent_photos','visit_time','trade_in','budget','paused_until','attention','last_contact'];
      const keys = Object.keys(patch).filter(k => allowed.includes(k));
      if (keys.length) run(`UPDATE clients SET ${keys.map(k => k + '=?').join(',')} WHERE chat=?`, ...keys.map(k => patch[k]), chat);
    },
    addMessage(chat, role, text) { run('INSERT INTO messages(chat,role,text,created_at) VALUES(?,?,?,?)', chat, role, text, now()); },
    history(chat, limit = 24) { return all('SELECT * FROM messages WHERE chat=? ORDER BY id DESC LIMIT ?', chat, limit).reverse(); },
    isPersonal(phone) { return !!phone && !!get('SELECT 1 FROM personal WHERE phone=?', normPhone(phone)); },
    backup() {
      const dir = path.join(dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `bot-${now().slice(0, 10)}.db`);
      if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      for (const f of fs.readdirSync(dir).sort().slice(0, -14)) fs.rmSync(path.join(dir, f));
      // копия на другой диск или в облачную папку (OneDrive, Яндекс.Диск): база + фото машин
      const ext = String(store.settings().backup_dir || '').trim();
      if (!ext) return null;
      try {
        if (!fs.existsSync(ext)) throw new Error('папка не найдена: ' + ext);
        const to = path.join(ext, 'car-bot-backup');
        fs.mkdirSync(to, { recursive: true });
        fs.copyFileSync(file, path.join(to, path.basename(file)));
        for (const f of fs.readdirSync(to).filter(f => /^bot-.*\.db$/.test(f)).sort().slice(0, -14)) fs.rmSync(path.join(to, f));
        // фото копируются только новые, уже скопированные не трогаем
        fs.cpSync(path.join(dataDir, 'photos'), path.join(to, 'photos'), { recursive: true, force: false });
        return to;
      } catch (e) { store.log('warn', 'Резервная копия: ' + e.message); return null; }
    },
    close() { db.close(); }
  };
  return store;
}
