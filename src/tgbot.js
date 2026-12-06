// Telegram-помощник владельца: кнопки решений по видео из TikTok, ссылки на видео, /check.
// Слушает только чат владельца (tg_chat); остальным не отвечает.
import { telegram, splitText } from './features.js';
import { tiktokUrls } from './tiktok.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export function createTelegramBot({ db, intake, fetchFn = fetch, log = (l, t) => db.log(l, t) }) {
  let offset = 0, stopped = false;
  const inflight = new Set();
  const owner = () => String(db.settings().tg_chat || '').trim();
  const say = async (text) => {
    try { for (const part of splitText(text)) await telegram(db, 'sendMessage', { chat_id: owner(), text: part }, fetchFn); }
    catch (e) { log('warn', 'Telegram: ' + e.message); }
  };
  // долгие задачи (видео смотрится минуту-две) не держат очередь: кнопки работают сразу
  const background = (p) => { const job = p.catch(e => say('⚠️ Не получилось: ' + e.message)).finally(() => inflight.delete(job)); inflight.add(job); };

  async function onMessage(m) {
    const text = String(m.text || m.caption || '');
    const urls = tiktokUrls(text);
    if (urls.length) {
      await say(urls.length > 1 ? `👀 Смотрю видео: ${urls.length}. Ответ придёт сюда.` : '👀 Смотрю видео, это займёт минуту-две.');
      for (const url of urls) background(intake.processUrl(url).then(r => {
        if (r.already) return say(`Это видео уже обработано: ${r.video.status}${r.video.car_id ? ', машина №' + r.video.car_id : ''}.`);
        if (r.video?.status === 'пропущено') return say(`Пропустил: ${r.video.error || 'не про продажу машины'}.`);
      }));
      return;
    }
    if (/^\/check/.test(text)) { background(intake.check().then(r => say(`Проверил TikTok: новых видео ${r.processed}.${intake.status?.lastError ? ' Ошибка: ' + intake.status.lastError : ''}`))); return; }
    if (/^\/(start|help)/.test(text) || text) await say('Пришлите ссылку на видео из TikTok — добавлю машину или сниму проданную. /check — проверить TikTok сейчас.');
  }

  async function onButton(q) {
    const [, videoId, action, arg] = String(q.data || '').split(':');
    let reply;
    try { reply = (await intake.resolve(videoId, action, arg)).text; }
    catch (e) { reply = '⚠️ ' + e.message; }
    await telegram(db, 'answerCallbackQuery', { callback_query_id: q.id, text: reply.slice(0, 190) }, fetchFn).catch(() => {});
    await telegram(db, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }, fetchFn).catch(() => {});
    await say(reply);
  }

  async function pollOnce() {
    const updates = await telegram(db, 'getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, fetchFn, 40000);
    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      const chat = String(u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? '');
      if (!chat || chat !== owner()) continue;
      try {
        if (u.callback_query && String(u.callback_query.data || '').startsWith('v:')) await onButton(u.callback_query);
        else if (u.message) await onMessage(u.message);
      } catch (e) { log('warn', 'Telegram: ' + e.message); }
    }
  }

  async function start() {
    while (!stopped) {
      const s = db.settings();
      if (!s.tg_token || !s.tg_chat) { await sleep(30000); continue; }
      try { await pollOnce(); }
      catch (e) { log('warn', 'Telegram: ' + e.message); await sleep(/conflict/i.test(e.message) ? 30000 : 10000); }
    }
  }

  return { pollOnce, start, stop: () => { stopped = true; }, idle: () => Promise.all([...inflight]) };
}
