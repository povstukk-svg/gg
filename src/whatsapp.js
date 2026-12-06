// Подключение к личному номеру через Baileys (как «Связанное устройство»)
import fs from 'node:fs';
import path from 'node:path';

export function createWhatsApp({ db }) {
  let sock = null, brain = null, stopped = false, makeId = null, retries = 0;
  const state = { status: 'запуск', qr: '', me: '' };
  const ownIds = new Set();            // сообщения, отправленные самим ботом
  const startedAt = Math.floor(Date.now() / 1000);
  const remember = (id) => { ownIds.add(id); if (ownIds.size > 3000) ownIds.delete(ownIds.values().next().value); };
  const need = () => { if (!sock || state.status !== 'подключен') throw new Error('WhatsApp не подключен'); return sock; };
  const send = async (jid, content) => {
    const s = need();
    const messageId = makeId();
    remember(messageId);
    return s.sendMessage(jid, content, { messageId });
  };

  const transport = {
    sendText: (chat, text) => send(chat, { text }),
    sendMedia: (chat, file, caption) => send(chat, /\.mp4$/i.test(file)
      ? { video: { url: file }, caption: caption || undefined }
      : { image: { url: file }, caption: caption || undefined }),
    typing: async (chat, on) => { await need().sendPresenceUpdate(on ? 'composing' : 'paused', chat); },
    notifyOwner: async (text) => { if (state.me) await send(state.me + '@s.whatsapp.net', { text }); }
  };

  async function phoneOf(key) {
    for (const jid of [key.remoteJid, key.remoteJidAlt]) if (jid?.endsWith('@s.whatsapp.net')) return jid.split(/[@:]/)[0];
    try { const pn = await sock.signalRepository.lidMapping.getPNForLID(key.remoteJid); if (pn) return pn.split(/[@:]/)[0]; } catch {}
    return '';
  }

  async function handle(msg, lib) {
    const jid = msg.key.remoteJid || '';
    if (!/@(s\.whatsapp\.net|lid)$/.test(jid)) return;       // без групп, статусов и каналов
    const ts = Number(msg.messageTimestamp) * 1000 || Date.now();
    const ageHours = (Date.now() - ts) / 3600e3;
    if (ageHours > 72) return;                                // совсем старое не трогаем
    // пришло, пока программа была выключена (WhatsApp досылает пачкой при подключении)
    const offline = ts < startedAt * 1000 - 120e3;
    if (ownIds.has(msg.key.id)) return;
    const m = lib.normalizeMessageContent(msg.message);
    if (!m || m.protocolMessage || m.reactionMessage) return;
    const phone = await phoneOf(msg.key);
    if (phone && phone === state.me) return;                  // заметки самому себе
    let text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
    const quoted = m.extendedTextMessage?.contextInfo?.quotedMessage;
    if (quoted) text = `(в ответ на: «${(quoted.conversation || quoted.extendedTextMessage?.text || quoted.imageMessage?.caption || 'медиа').slice(0, 200)}») ${text}`;

    if (msg.key.fromMe) return brain.ownerWrote({ chat: jid, phone, text: text || '[медиа]', ts });
    if (db.isPersonal(phone)) return;
    // давнее сообщение: отвечать невпопад спустя полдня не стоит — показываем владельцу
    if (offline && ageHours > db.settings().offline_reply_hours) {
      const kind = m.audioMessage ? '[голосовое сообщение]' : m.imageMessage ? '[фото]' : m.videoMessage ? '[видео]' : m.documentMessage ? '[документ]' : '';
      return brain.missed({ chat: jid, phone, name: msg.pushName, text: `${kind} ${text}`.trim() || '[сообщение без текста]', ts });
    }

    let media = null;
    const part = m.imageMessage || m.audioMessage;
    if (part) {
      text = `${m.audioMessage ? '[голосовое сообщение]' : '[фото]'} ${text}`.trim();
      if (Number(part.fileLength || 0) < 8e6 && !brain.allowed(jid, phone)) {
        try {
          const data = await lib.downloadMediaMessage(msg, 'buffer', {});
          media = { mime: String(part.mimetype).split(';')[0], data };
        } catch (e) { db.log('warn', 'Не скачал медиа: ' + e.message); }
      }
    }
    if (!text) text = m.documentMessage ? '[документ]' : m.videoMessage ? '[видео]' : m.locationMessage ? '[геолокация]' : m.contactMessage ? '[контакт]' : '[сообщение без текста]';
    brain.incoming({ chat: jid, phone, name: msg.pushName, text, media });
  }

  // пауза растёт: 4 с, 8 с, 16 с … до 2 минут, чтобы не долбить WhatsApp при постоянной ошибке
  function reconnect() {
    const pause = Math.min(120e3, 4000 * 2 ** retries++);
    setTimeout(() => connect().catch(e => { db.log('error', 'WhatsApp: ' + e.message); if (!stopped) reconnect(); }), pause);
  }

  async function connect() {
    const lib = await import('@whiskeysockets/baileys');
    const QR = (await import('qrcode')).default;
    const makeSocket = lib.makeWASocket || lib.default;
    const authDir = path.join(db.dataDir, 'whatsapp-session');
    const { state: auth, saveCreds } = await lib.useMultiFileAuthState(authDir);
    const quiet = { level: 'silent', child() { return quiet; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
    const { version } = await lib.fetchLatestBaileysVersion().catch(() => ({}));
    makeId = () => lib.generateMessageIDV2(sock?.user?.id);
    sock = makeSocket({ auth, logger: quiet, ...(version ? { version } : {}), markOnlineOnConnect: false, syncFullHistory: false });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
      if (qr) { state.status = 'ждёт QR'; state.qr = await QR.toDataURL(qr, { width: 280 }); }
      if (connection === 'open') { retries = 0; state.status = 'подключен'; state.qr = ''; state.me = sock.user.id.split(/[@:]/)[0]; db.log('info', 'WhatsApp подключен'); }
      if (connection === 'close' && !stopped) {
        const code = lastDisconnect?.error?.output?.statusCode;
        state.status = 'переподключение';
        db.log('warn', 'WhatsApp отключился, код ' + code);
        // вышли из «Связанных устройств» — сразу показываем новый QR
        if (code === lib.DisconnectReason.loggedOut) { fs.rmSync(authDir, { recursive: true, force: true }); retries = 0; }
        if (code === lib.DisconnectReason.connectionReplaced) { state.status = 'сессия открыта в другой копии программы'; return; }
        reconnect();
      }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages) {
        // 'append' приходит и для ваших ответов с телефона
        if (type !== 'notify' && !msg.key.fromMe) continue;
        await handle(msg, lib).catch(e => db.log('error', 'Входящее: ' + e.message));
      }
    });
  }

  return { transport, state, start: async (b) => { brain = b; await connect().catch(e => { state.status = 'ошибка'; db.log('error', 'WhatsApp: ' + e.message); reconnect(); }); }, stop: () => { stopped = true; sock?.end?.(); } };
}
