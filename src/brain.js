import path from 'node:path';
import { askAI, transcribe } from './ai.js';
import { rankCars, mentionedCars, parseBudget } from './search.js';
import { buildPrompt, isSevere } from './prompt.js';
import { pickExamples, saveWish, wishMatches } from './features.js';
import { CLIENT_STATUSES, normPhone, now } from './db.js';
import { carCard, cardCover } from './cards.js';
import { clientLang, HANDOFF } from './lang.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const parseIds = (v) => { try { return JSON.parse(v) || []; } catch { return []; } };

// Похож ли новый ответ на прошлые ответы бота в этом чате. Возвращает причину или ''.
const words = (t) => String(t).toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9]+/g) || [];
const sentences = (t) => String(t).split(/(?<=[.!?])\s+|\n+/).map(x => words(x).join(' ')).filter(Boolean);
// служебные номера машин клиенту не показываем: «(id 2)», «id 2», «машина id 2»
export const stripIds = (t) => String(t)
  .replace(/\s*\((?:id|ид)\s*№?\s*\d+\)/gi, '')
  .replace(/,?\s*(?<![a-zа-яё])(?:id|ид)\s*№?\s*\d+(?!\d)/gi, '')
  .replace(/ +([.,!?])/g, '$1').trim();

export function repetition(reply, prev, clientText = '', s = {}) {
  if (!prev.length || reply.length < 40) return '';
  const w = words(reply), set = new Set(w.filter(x => x.length > 3));
  const reasons = [];
  for (const p of prev) {
    const pw = words(p), ps = new Set(pw.filter(x => x.length > 3));
    const common = [...set].filter(x => ps.has(x)).length;
    if (set.size && common / Math.min(set.size, ps.size || 1) > 0.7) reasons.push('почти тот же текст, что и раньше');
    // начало — до первого знака препинания («Отлично!», «Понял, …»), короткое «Да» не считаем
    const open = (t) => words(String(t).split(/[!.?:;]/)[0]).slice(0, 2).join(' ');
    if (open(reply).length >= 5 && open(reply) === open(p)) reasons.push('то же начало');
    if (sentences(reply).at(-1) && sentences(reply).at(-1) === sentences(p).at(-1)) reasons.push('та же концовка');
  }
  // имя уже спрашивали — не переспрашиваем в каждом сообщении
  const askName = /как (к )?вам (можно )?обращаться|как вас зовут|ваше имя|представ[а-я]+сь|атыңыз|есіміңіз|сізге қалай|your name/i;
  if (askName.test(reply) && prev.some(p => askName.test(p))) reasons.push('снова спрашиваешь имя, хотя уже спрашивал — больше не спрашивай');
  // приглашение на осмотр в двух сообщениях подряд — навязчиво
  const invite = /приезжа|приедете|заезжа|заехать|заглян|приехать|на осмотр|ждём вас|ждем вас/i;
  if (invite.test(reply) && prev.length && invite.test(prev.at(-1)) && !/приед|приех|подъед|подъех|осмотр|посмотреть вживую|когда можно|работаете|во сколько|келу|барсам/i.test(clientText)) reasons.push('снова зовёшь на осмотр, хотя звал в прошлом сообщении');
  // часы работы и адрес снова, хотя клиент о них не спрашивал
  const hours = String(s.salon_hours || '').match(/\d{1,2}:\d{2}/g) || [];
  const asked = /адрес|где|наход|куда|подъех|приех|время|час|работа|открыт|когда|завтра|сегодня|выходн/i.test(clientText);
  if (hours.length && !asked && hours.every(h => reply.includes(h)) && prev.slice(-3).some(p => hours.every(h => p.includes(h)))) reasons.push('снова адрес и часы работы, хотя клиент не спрашивал');
  return [...new Set(reasons)].join(', ');
}

// transport: { sendText(chat,text), sendMedia(chat,file,caption), typing(chat,on), notifyOwner(text) }
export function createBrain({ db, transport, ai = askAI, delay = sleep, stt = transcribe }) {
  const buffers = new Map();   // chat -> накопленные сообщения
  const queues = new Map();    // chat -> очередь обработки
  const sentAt = new Map();    // chat -> времена ответов (защита от зацикливания и бана)

  function allowed(chat, phone) {
    const s = db.settings();
    if (!s.bot_enabled) return 'бот выключен';
    if (db.isPersonal(phone)) return 'личный контакт';
    if (!phone && db.get('SELECT 1 FROM personal LIMIT 1')) return 'номер не определён — на всякий случай молчу';
    if (s.test_mode && !s.test_numbers.split(/[,;\n]/).map(normPhone).filter(Boolean).includes(normPhone(phone))) return 'тестовый режим';
    if (db.client(chat, phone).paused_until > Date.now()) return 'чат на паузе';
    return null;
  }

  async function notify(client, text) {
    db.updateClient(client.chat, { attention: text });
    const last = db.history(client.chat, 8).filter(m => m.role === 'client').at(-1)?.text;
    const details = (last ? `\nПисал: «${last.slice(0, 300)}»` : '') + (client.phone ? `\nОткрыть чат: https://wa.me/${client.phone}` : '');
    await transport.notifyOwner(`🔔 ${client.name || 'Клиент'} +${client.phone || '?'}: ${text}${details}`).catch(e => db.log('warn', 'Уведомление: ' + e.message));
  }

  // входящее от клиента
  function incoming({ chat, phone, name, text, media }) {
    phone = normPhone(phone);
    if (db.isPersonal(phone)) return;                    // личные контакты вообще не пишем в базу
    const s = db.settings();
    if (!s.bot_enabled) return;
    if (s.test_mode && !s.test_numbers.split(/[,;\n]/).map(normPhone).filter(Boolean).includes(phone)) return;
    const client = db.client(chat, phone);
    if (!client.name && name) db.updateClient(chat, { notes: client.notes || `Имя в WhatsApp: ${String(name).slice(0, 60)}` });
    db.addMessage(chat, 'client', text);
    db.updateClient(chat, { last_contact: now() });
    const why = allowed(chat, phone);
    if (why) { db.log('info', `Не отвечаю +${phone}: ${why}`); return; }

    const buf = buffers.get(chat) || { texts: [], media: [] };
    buf.texts.push(text);
    if (media) buf.media.push(media);
    clearTimeout(buf.timer);
    buf.timer = setTimeout(() => flush(chat), Math.max(0, s.debounce_sec) * 1000);
    buffers.set(chat, buf);
  }

  function flush(chat) {
    const buf = buffers.get(chat);
    if (!buf) return queues.get(chat) || Promise.resolve();
    clearTimeout(buf.timer);
    buffers.delete(chat);
    const next = (queues.get(chat) || Promise.resolve())
      .then(() => respond(chat, buf))
      .catch(async (e) => {
        db.log('error', `Ответ ${chat}: ${e.message}`);
        await transport.typing(chat, false).catch(() => {});
        await notify(db.client(chat), 'бот не смог ответить, ответьте вручную');
      });
    queues.set(chat, next);
    return next;
  }

  async function respond(chat, buf) {
    let client = db.client(chat);
    if (allowed(chat, client.phone)) return;
    const s = db.settings();
    let text = buf.texts.join('\n');
    const voices = buf.media.filter(m => m.mime.startsWith('audio/'));
    const heard = [];
    if (s.groq_key) for (const v of voices) {
      try { heard.push(await stt({ settings: s, media: v })); } catch (e) { db.log('warn', e.message); }
    }
    if (heard.filter(Boolean).length) {
      const t = `[клиент сказал голосом]: ${heard.filter(Boolean).join(' ')}`;
      db.addMessage(chat, 'client', t);
      text += '\n' + t;
      buf.media = buf.media.filter(m => !m.mime.startsWith('audio/'));
    }

    const lang = clientLang(db.history(chat, 8).filter(m => m.role === 'client').map(m => m.text).concat(text));
    const words = s.handoff_words.split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
    if (words.some(w => text.toLowerCase().includes(w))) {
      const msg = HANDOFF[lang] || s.handoff_reply || 'Хорошо, передаю менеджеру — он ответит вам лично.';
      await transport.sendText(chat, msg);
      db.addMessage(chat, 'bot', msg);
      db.updateClient(chat, { paused_until: Date.now() + s.owner_pause_hours * 3600e3 });
      await notify(client, 'просит живого человека');
      return;
    }

    const recent = (sentAt.get(chat) || []).filter(t => t > Date.now() - 3600e3);
    if (recent.length >= s.hourly_limit) { await notify(client, 'слишком много сообщений за час, бот замолчал'); return; }

    const history = db.history(chat);
    const cars = db.cars();
    const interested = parseIds(client.interested);
    const context = history.filter(m => m.role === 'client').slice(-3).map(m => m.text).join(' ');
    const ranked = rankCars(cars, `${text}\n${context}`, interested);
    const isFirst = !history.some(m => m.role !== 'client');
    // последние ответы бота: ИИ видит их отдельным списком, чтобы не повторяться
    const prevBot = history.filter(m => m.role === 'bot' && !m.text.startsWith('[')).slice(-6).map(m => m.text);
    const time = new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Qostanay', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

    const ask = (extraIds = [], extra = '') => ai({
      settings: s, history, media: buf.media, log: db.log,
      makeSystem: (compact) => {
        const wanted = [...new Set([...extraIds, ...interested.slice(-2), ...ranked.slice(0, 8).map(c => c.id)])];
        const detailed = wanted.map(id => ranked.find(c => c.id === id)).filter(Boolean).slice(0, compact ? 2 : 8);
        return extra + buildPrompt({ settings: s, client, ranked, detailed, listLimit: compact ? 12 : 200, isFirst, time, examples: pickExamples(db, text, compact ? 2 : 8), lang, recent: prevBot.slice(compact ? -2 : -4), compact });
      }
    });

    await transport.typing(chat, true).catch(() => {});
    let out = await ask();
    if (out.need_details.length) out = await ask(out.need_details);
    // ИИ иногда возвращает пустой текст после запроса подробностей — спрашиваем ещё раз
    if (!out.reply && !out.personal) out = await ask([...out.need_details, ...out.send_cards, ...out.interested]);

    // первое сообщение: приветствие без ответа по делу переспрашиваем один раз
    const onlyGreeting = (r) => r.replace(s.intro, '').replace(/как (к )?вам обращаться\??|здравствуйте[!.,]?/gi, '').trim().length < 15;
    if (isFirst && !out.personal && out.reply && onlyGreeting(out.reply)) {
      out = await ask(out.need_details, `ВАЖНО: клиент написал «${text.slice(0, 300)}». Ответь именно на это сразу после приветствия: назови подходящую машину и цену или спроси, какая машина интересует.\n\n`);
    }
    // однотипный ответ (то же начало, та же концовка, снова адрес) — один раз просим сформулировать иначе
    const same = !out.personal && out.reply ? repetition(out.reply, prevBot, text, s) : '';
    if (same) {
      const again = await ask(out.need_details, `ВАЖНО: черновик ответа «${out.reply.slice(0, 400)}» получился однотипным: ${same}. Напиши по-другому, как живой человек: другое начало, другая концовка, без фраз из прошлых сообщений, на языке клиента. Смысл и факты оставь.\n\n`).catch(() => null);
      if (again?.reply && !repetition(again.reply, prevBot, text, s).includes('почти тот же')) out = again;
    }
    out.reply = stripIds(out.reply);
    // «серьёзные проблемы» можно говорить, только если это следует из заметок владельца
    if (!ranked.some(isSevere)) {
      const cleaned = out.reply.split(/(?<=[.!?])\s+/).filter(x => !/серь[её]зн[а-яё]*\s+(проблем|неисправн|дефект|поврежд)|(проблем|неисправн|дефект|поврежд)[а-яё]*\s+серь[её]зн/i.test(x)).join(' ').trim();
      if (cleaned) out.reply = cleaned;
    }

    // пробег должен совпадать с базой: неверную цифру клиенту не отправляем
    const mileages = new Set(cars.map(c => c.mileage).filter(Boolean));
    const wrong = [...out.reply.matchAll(/(\d{1,3}(?:[\s\u00a0\u202f.]\d{3})+|\d{4,})\s*км(?![а-яё\/])/gi)]
      .map(m => Number(m[1].replace(/\D/g, ''))).filter(n => !mileages.has(n) && !text.replace(/\D/g, '').includes(String(n)));
    if (wrong.length) {
      await transport.typing(chat, false).catch(() => {});
      await notify(client, `бот назвал пробег, которого нет в базе (${wrong.join(', ')} км), и я это не отправил. Ответьте сами. Черновик: «${out.reply.slice(0, 300)}»`);
      return;
    }

    // пока ИИ думал, владелец мог ответить сам или выключить бота
    if (allowed(chat, client.phone)) return;

    if (out.personal && s.silent_on_personal) {
      await transport.typing(chat, false).catch(() => {});
      await notify(client, 'похоже на личное сообщение — бот не отвечал');
      return;
    }
    if (!out.reply) throw new Error('ИИ вернул пустой ответ');

    // страховка: проданные машины в подсказку не попадают, значит такой ответ — выдумка ИИ
    if (/(машина|она|авто[а-я]*)\s+(уже\s+|сейчас\s+)?(не\s+прода[её]тся|снята\s+с\s+продажи|снят\s+с\s+продажи)/i.test(out.reply)) {
      await transport.typing(chat, false).catch(() => {});
      await notify(client, `бот хотел написать, что машина не продаётся, и я это не отправил. Ответьте сами. Черновик: «${out.reply.slice(0, 300)}»`);
      return;
    }

    await delay(Math.min(9000, 1200 + out.reply.length * 15));
    if (allowed(chat, client.phone)) return;
    await transport.sendText(chat, out.reply);
    db.addMessage(chat, 'bot', out.reply);
    sentAt.set(chat, [...recent, Date.now()]);
    await transport.typing(chat, false).catch(() => {});

    // карточка клиента
    const known = new Set(ranked.map(c => c.id));
    const c = out.client;
    const patch = { interested: JSON.stringify([...new Set([...interested, ...out.interested.filter(id => known.has(id))])].slice(-10)) };
    for (const [from, to] of [['name','name'], ['budget','budget'], ['trade_in','trade_in'], ['visit_time','visit_time']]) {
      if (typeof c[from] === 'string' && c[from].trim()) patch[to] = c[from].trim().slice(0, 200);
    }
    if (CLIENT_STATUSES.includes(c.status)) patch.status = c.status;
    if (typeof c.note === 'string' && c.note.trim() && !client.notes.includes(c.note.trim())) patch.notes = `${client.notes}\n${c.note.trim()}`.trim().slice(-1500);
    db.updateClient(chat, patch);
    // лист ожидания: то, что отметил ИИ, плюс названные клиентом машины, которых нет в наличии
    if (out.wish) saveWish(db, chat, out.wish);
    const title = (v) => v && v[0].toUpperCase() + v.slice(1);
    for (const m of mentionedCars(text)) {
      const wish = { brand: title(m.brand), model: title(m.model), max_price: parseBudget(text) };
      const same = (v) => String(v || '').toLowerCase();
      if (out.wish && (same(out.wish.model) === m.model && same(out.wish.brand) === (m.brand || same(out.wish.brand)))) continue;
      if (!cars.some(car => wishMatches({ ...wish, max_price: 0 }, car))) saveWish(db, chat, wish);
    }
    const visitChanged = patch.visit_time && patch.visit_time !== client.visit_time;
    client = db.client(chat);

    // фото: все по машине, повторно — только по просьбе
    const sent = new Set(parseIds(client.sent_photos));
    const send = async (file, caption) => { await transport.sendMedia(chat, file, caption); await delay(900); };

    // карточки подходящих машин: главное фото + описание из базы
    const covers = new Set();
    if (s.auto_cards) for (const id of out.send_cards.slice(0, 3)) {
      const car = ranked.find(x => x.id === id);
      if (!car || (sent.has('c' + id) && !out.resend) || allowed(chat, client.phone)) continue;
      const text = carCard(car, s, lang), cover = cardCover(car);
      try {
        if (cover) { await send(path.join(db.photoDir(id), cover), text); covers.add(id + '/' + cover); }
        else { await transport.sendText(chat, text); await delay(900); }
        sent.add('c' + id);
        db.addMessage(chat, 'bot', `[отправлена карточка машины id ${id}]`);
      } catch (e) { db.log('error', `Карточка ${id}: ${e.message}`); }
    }

    // повреждения отправляем сразу, как только клиент выбрал машину или спросил о них
    for (const id of [...new Set([...out.send_defects, ...out.send_photos, ...out.interested])].slice(0, 3)) {
      const car = ranked.find(x => x.id === id);
      if (!car?.defects.length) continue;
      const again = out.resend && out.send_defects.includes(id);
      // каждое фото помечаем отдельно: при сбое потом дошлём только недостающие
      const todo = car.defects.filter(d => again || !(sent.has('d' + id) || sent.has(`d${id}/${d.file}`)));
      let ok = 0;
      for (const d of todo) {
        if (allowed(chat, client.phone)) break;
        try {
          await send(path.join(db.photoDir(id), d.file), `${car.brand} ${car.model}: ${d.note || 'повреждение'}`);
          sent.add(`d${id}/${d.file}`);
          ok++;
        } catch (e) { db.log('error', `Фото повреждения ${id}/${d.file}: ${e.message}`); }
      }
      if (ok) db.addMessage(chat, 'bot', `[отправлено фото повреждений: ${ok}, машина id ${id}]`);
    }
    for (const id of out.send_photos.slice(0, 3)) {
      const car = ranked.find(x => x.id === id);
      if (!car || (sent.has(id) && !out.resend)) continue;
      let ok = 0;
      // обложку, только что ушедшую в карточке, второй раз не шлём
      const files = car.photos.slice(0, s.max_photos).filter(f => !covers.has(id + '/' + f));
      for (const [i, file] of files.entries()) {
        if (allowed(chat, client.phone)) break;
        try {
          await send(path.join(db.photoDir(id), file), i === 0 && !covers.size ? `${car.brand} ${car.model} ${car.year || ''}` : '');
          ok++;
        } catch (e) { db.log('error', `Фото ${id}/${file}: ${e.message}`); }
      }
      if (ok || files.length === 0 && car.photos.length) { sent.add(id); if (ok) db.addMessage(chat, 'bot', `[отправлено фото: ${ok}, машина id ${id}]`); }
      else if (!car.photos.length) await notify(client, `нет фото для машины id ${id}`);
    }
    db.updateClient(chat, { sent_photos: JSON.stringify([...sent]) });

    if (out.handoff) await notify(client, out.handoff_reason || 'нужен менеджер');
    else if (visitChanged) await notify(client, 'собирается на осмотр: ' + patch.visit_time);
  }

  // владелец написал сам с телефона — бот замолкает в этом чате
  // ts — когда отправлено (для сообщений, пришедших пачкой после выключения программы)
  function ownerWrote({ chat, phone, text, ts = Date.now() }) {
    phone = normPhone(phone);
    if (db.isPersonal(phone)) return;
    const pause = ts + db.settings().owner_pause_hours * 3600e3;
    if (pause <= Date.now()) return;
    // чат, который не является клиентским: ставим паузу, но текст не сохраняем
    const known = db.history(chat, 1).length > 0;
    db.client(chat, phone);
    if (known) db.addMessage(chat, 'owner', text);
    db.updateClient(chat, { paused_until: pause, attention: '', last_contact: now() });
    const buf = buffers.get(chat);
    if (buf) { clearTimeout(buf.timer); buffers.delete(chat); }
  }

  // клиент писал давно, пока программа была выключена: не отвечаем невпопад, а зовём владельца
  function missed({ chat, phone, name, text, ts }) {
    phone = normPhone(phone);
    if (db.isPersonal(phone)) return;
    const s = db.settings();
    if (!s.bot_enabled) return;
    if (s.test_mode && !s.test_numbers.split(/[,;\n]/).map(normPhone).filter(Boolean).includes(phone)) return;
    const client = db.client(chat, phone);
    if (!client.name && name && !client.notes) db.updateClient(chat, { notes: `Имя в WhatsApp: ${String(name).slice(0, 60)}` });
    db.addMessage(chat, 'client', text);
    const when = new Date(ts).toLocaleString('ru-RU', { timeZone: 'Asia/Qostanay', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
    const attention = `писал ${when}, пока бот был выключен — ответьте сами`;
    db.updateClient(chat, { last_contact: now() });
    // одно уведомление на чат, а не на каждое сообщение
    if (!db.client(chat).attention.includes('пока бот был выключен')) notify(db.client(chat), attention);
  }

  return { incoming, ownerWrote, missed, flush, allowed };
}
