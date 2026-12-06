import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createBrain } from './brain.js';
import { createWhatsApp } from './whatsapp.js';
import { createWeb } from './web.js';
import { createSimulator } from './simulator.js';
import { createMonitor, notifyOwner, telegramAsk } from './features.js';
import { createTikTok } from './tiktok.js';
import { createIntake } from './intake.js';
import { createTelegramBot } from './tgbot.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = openDb(dataDir);
const wa = createWhatsApp({ db });
const notify = (text) => notifyOwner(db, wa.transport, text);
const brain = createBrain({ db, transport: { ...wa.transport, notifyOwner: notify } });
// если задан пароль для телефона (IPHONE.bat), панель доступна в домашней сети
const passFile = path.join(dataDir, 'panel-password.txt');
const password = process.env.PANEL_PASSWORD || (fs.existsSync(passFile) ? fs.readFileSync(passFile, 'utf8').trim() : '');
const host = password.length >= 8 ? '0.0.0.0' : '127.0.0.1';
const port = Number(process.env.PORT || 3000);

// TikTok салона → машины в базе; решения владельца — кнопками в Telegram (или в панели)
const ask = async (text, buttons) => {
  const s = db.settings();
  if (s.tg_token && s.tg_chat) {
    try {
      await telegramAsk(db, text, buttons);
      if (s.notify_owner) wa.transport.notifyOwner(text + '\n\nРешите кнопкой в Telegram или в панели → «TikTok».').catch(() => {});
      return;
    } catch (e) { db.log('warn', 'Telegram: ' + e.message); }
  }
  await notify(text + '\n\nРешите в панели → вкладка «TikTok».');
};
const tiktok = createTikTok({ dataDir, log: db.log });
const intake = createIntake({ db, tiktok, notify, ask });
const tgbot = createTelegramBot({ db, intake });

const server = createWeb({ db, wa, brain, simulator: createSimulator({ db }), intake, host, password, notify });
server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? 'Программа уже запущена (порт занят).' : e.message); process.exit(1); });
server.listen(port, host, () => {
  console.log(`\n  Панель управления: http://localhost:${port}\n  Не закрывайте это окно, пока бот должен работать.\n`);
  if (host === '0.0.0.0') for (const n of Object.values(os.networkInterfaces()).flat()) {
    if (n.family === 'IPv4' && !n.internal) console.log(`  С iPhone (тот же Wi-Fi): http://${n.address}:${port}`);
  } else console.log('  Чтобы открыть с iPhone, запустите IPHONE.bat и перезапустите бота.');
  db.backup();
  setInterval(() => db.backup(), 3600e3).unref();
  const monitor = createMonitor({ db, wa, notify });
  if (!process.env.NO_WHATSAPP) setInterval(() => monitor().catch(e => db.log('warn', e.message)), 20000).unref();
  if (!process.env.NO_WHATSAPP) wa.start(brain).catch(e => { wa.state.status = 'ошибка'; db.log('error', 'WhatsApp: ' + e.message); });
  if (!process.env.NO_TIKTOK) {
    // первая проверка через минуту после запуска, дальше — каждые N минут из настроек
    const loop = () => setTimeout(async () => {
      await intake.check().catch(e => db.log('error', 'TikTok: ' + e.message));
      loop();
    }, Math.max(5, Number(db.settings().tiktok_check_min) || 20) * 60e3).unref();
    setTimeout(() => intake.check().catch(e => db.log('error', 'TikTok: ' + e.message)).finally(loop), 60e3).unref();
    tgbot.start().catch(e => db.log('error', 'Telegram: ' + e.message));
  }
});
process.on('unhandledRejection', (e) => db.log('error', String(e?.message || e)));
