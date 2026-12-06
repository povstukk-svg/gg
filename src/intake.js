// Машины из TikTok салона: видео → разбор ИИ → сверка в интернете → проверка «критиком» → база.
import fs from 'node:fs';
import path from 'node:path';
import { CAR_FIELDS, SELLABLE } from './db.js';
import { parseJson, geminiGenerate, claudeGenerate, videoPart } from './llm.js';
import { rankCars, normalize } from './search.js';
import { listWishes, wishMatches } from './features.js';

// поля, которые ИИ может заполнить из видео (служебные и «интернетные» — отдельно)
export const VIDEO_FIELDS = CAR_FIELDS.filter(f => !['status', 'specs', 'options_info', 'video_url'].includes(f));
// что сверка в интернете вправе исправить (цену, пробег, цвет знает только видео)
const CORRECTABLE = ['brand', 'model', 'year', 'engine', 'fuel', 'transmission', 'drive', 'body'];
// критик может поправить явные ошибки распознавания, но не цену, пробег и нюансы — их знает только видео
const FIXABLE = [...CORRECTABLE, 'color'];
const KINDS = ['arrival', 'sold', 'other'];
const DECISIONS = ['publish', 'ask_owner', 'skip'];

const pick = (obj, fields) => {
  const out = {};
  for (const f of fields) {
    const v = obj?.[f];
    if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) out[f] = String(v).trim();
  }
  return out;
};
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clip = (v, n) => String(v || '').trim().slice(0, n);

// ---------- 1. смотрим видео ----------
export async function analyzeVideo({ settings: s, part, description, llm }) {
  const system = `Ты помощник автосалона «${s.salon_name || 'автосалон'}»${s.city ? ' (' + s.city + ')' : ''}. Тебе дают видео из TikTok салона (картинка, звук, текст на экране) и подпись к нему.
Определи тип видео (kind):
- "arrival" — показывают конкретную машину, которая продаётся или поступила в продажу (обзор машины на продажу);
- "sold" — видео о том, что машина ПРОДАНА / ушла к покупателю (продано, передача ключей, «поздравляем с покупкой», «уехала к новому владельцу», «забрали»);
- "other" — всё остальное (юмор, реклама салона без конкретной машины, приглашение сдать авто, выкуп, подбор под заказ).
Заполни только то, что видно на видео, написано на экране, сказано голосом или в подписи. Ничего не додумывай, неизвестное не включай.
car: brand и model латиницей (Toyota, Camry), year — год выпуска (не год публикации), price — цена в тенге числом («11,5 лимонов» = 11500000), mileage — пробег в км числом («98 тысяч» = 98000),
color, body, transmission, drive, engine (объём/тип, например «2.5»), fuel, steering, vin, equipment — опции и комплектация, которые видно или назвали,
description — 2–3 предложения для покупателя по фактам из видео, nuances — дефекты, покраски, ДТП, замены, история — всё, что сказано, без смягчения,
pledge — "да"/"нет" только если сказали про залог, painted — крашеные детали, puttied — шпаклёванные.
multiple — true, если в видео продают или показывают проданными несколько разных машин.
confidence — от 0 до 1, насколько ты уверен в типе видео и в марке/модели/годе. evidence — коротко, по-русски, что именно увидел или услышал.
Верни только JSON: {"kind":"","confidence":0,"multiple":false,"evidence":"","car":{}}`;
  const parts = [part, { text: `Подпись к видео в TikTok: ${clip(description, 2000) || '(нет подписи)'}` }];
  const r = await llm.gemini({ settings: s, system, parts, json: true });
  const o = parseJson(r.text);
  const kind = KINDS.includes(o.kind) ? o.kind : 'other';
  return { kind, confidence: KINDS.includes(o.kind) ? clamp01(o.confidence) : 0, multiple: o.multiple === true,
    evidence: clip(o.evidence, 600), car: pick(o.car, VIDEO_FIELDS), model: r.model };
}

// ---------- 2. сверяем модель в интернете ----------
// Поиск Google и строгий JSON в одном запросе Gemini работают ненадёжно, поэтому два шага.
export async function researchCar({ settings: s, car, llm }) {
  const title = [car.brand, car.model, car.year].filter(Boolean).join(' ');
  const tech = [car.engine && 'двигатель ' + car.engine, car.fuel, car.transmission, car.drive, car.body].filter(Boolean).join(', ');
  const found = await llm.gemini({ settings: s, json: false, tools: [{ google_search: {} }],
    system: 'Ты эксперт по автомобилям рынка Казахстана и СНГ. Ищи в интернете: сайты производителей, kolesa.kz, drom.ru, auto.ru, wikipedia. Пиши по-русски, только проверенные факты.',
    parts: [{ text: `Машина: ${title}${tech ? '; ' + tech : ''}. Опции, замеченные на видео: ${car.equipment || 'нет данных'}.
1) Проверь: правильно ли написаны марка и модель, выпускалась ли модель в этом году, какое это поколение, какие были двигатели и коробки.
2) Перечисли комплектации этого поколения для рынка Казахстана или России (если нет — основного рынка) и что в каждую входит.
3) Объясни простыми словами ключевые опции: что это и что даёт водителю.
4) Типовые характеристики: объём и мощность двигателей, коробки, привод, расход, клиренс, объём багажника.` }] });
  const r = await llm.gemini({ settings: s, json: true,
    system: 'Преобразуй исследование об автомобиле в JSON. Ничего не добавляй от себя.',
    parts: [{ text: `Распознано на видео: ${JSON.stringify(car)}
Исследование:
${clip(found.text, 12000)}

Верни JSON:
{"specs":"3–8 строк: поколение, двигатели и мощность, коробки, привод, расход, клиренс, багажник — типовые для этой модели и года",
"options_info":"комплектации и главные опции с объяснением простыми словами, до 15 строк",
"corrections":{только поля ${CORRECTABLE.join(', ')} и только если распознанное явно ошибочно (опечатка в названии, такого года или мотора у модели не было); иначе пусто},
"doubts":"что не сходится между видео и интернетом, или пусто"}` }] });
  const o = parseJson(r.text);
  return { specs: clip(o.specs, 1500), options_info: clip(o.options_info, 3000), corrections: pick(o.corrections, CORRECTABLE),
    doubts: clip(o.doubts, 600), sources: (found.sources || []).slice(0, 8) };
}

// ---------- 3. независимая проверка («критик») ----------
// та же ли машина: марка (Mercedes = Mercedes-Benz), общее слово в модели (Prado = Land Cruiser Prado), год, если известен
const words = (v) => normalize(v).trim().split(/[\s-]+/).filter(w => w.length > 1);
const brandOk = (a, b) => { const x = normalize(a).trim(), y = normalize(b).trim(); return !!x && !!y && (x.startsWith(y) || y.startsWith(x)); };
const modelOk = (a, b) => { const y = new Set(words(b)); return words(a).some(w => y.has(w)); };
export const sameCar = (c, car) => brandOk(c.brand, car.brand) && modelOk(c.model, car.model) && (!car.year || !c.year || String(c.year) === String(car.year));
// похожие машины в базе (кроме проданных): для поиска повторов
export function similarCars(cars, car) {
  return cars.filter(c => c.status !== 'продана' && brandOk(c.brand, car.brand) && modelOk(c.model, car.model))
    .sort((a, b) => (String(b.year) === String(car.year)) - (String(a.year) === String(car.year)) || b.id - a.id).slice(0, 10);
}

const shortCar = (c) => `[id ${c.id}] ${c.brand} ${c.model} ${c.year || ''}${c.color ? ', ' + c.color : ''}${c.price ? ', ' + Number(c.price).toLocaleString('ru-RU') + ' ₸' : ''}${c.mileage ? ', ' + c.mileage + ' км' : ''}${c.video_url ? ', видео ' + c.video_url : ''}`;

export async function reviewIntake({ settings: s, kind, analysis, research, candidates = [], description = '', llm, log = () => {} }) {
  const task = kind === 'sold'
    ? `Видео сообщает о ПРОДАЖЕ машины. Нужно найти её среди машин в наличии и снять с продажи.
"publish" — только если ровно одна машина из списка явно совпадает (марка, модель, год; цвет и цена, если видны). Укажи её в match_car_id.
Если подходят несколько, ни одна или есть сомнения — "ask_owner". Если это не продажа машины — "skip".`
    : `Видео о машине В ПРОДАЖЕ. Нужно добавить её в базу.
"publish" — если марка, модель и год определены уверенно и видео, подпись и сверка в интернете не противоречат друг другу.
Если это та же машина, что уже есть в базе (список ниже: та же марка, модель, год, цвет, похожая цена) — укажи её в match_car_id, новая машина не создаётся.
fixes — исправления полей машины, только явные (опечатка, сверка показала ошибку). Сомнения — "ask_owner". Не продажа конкретной машины — "skip".`;
  const system = `Ты — придирчивый проверяющий в автосалоне. Другой ИИ посмотрел видео из TikTok салона и предлагает изменить базу машин, по которой бот отвечает клиентам.
Цена ошибки: неверные данные — бот скажет клиенту неправду; снять с продажи не ту машину — салон потеряет покупателей. Сомневаешься — "ask_owner".
${task}
Верни только JSON: {"decision":"publish|ask_owner|skip","match_car_id":null,"fixes":{},"reason":"1–2 предложения по-русски","questions":["вопросы владельцу, если ask_owner"]}`;
  const text = `Подпись к видео: ${clip(description, 1500) || '(нет)'}
Разбор видео: ${JSON.stringify({ kind: analysis.kind, confidence: analysis.confidence, multiple: analysis.multiple, evidence: analysis.evidence, car: analysis.car })}
${research ? `Сверка в интернете: ${JSON.stringify({ corrections: research.corrections, doubts: research.doubts, specs: clip(research.specs, 800) })}` : 'Сверка в интернете: не проводилась'}
${kind === 'sold' ? 'Машины в наличии (кандидаты)' : 'Похожие машины уже в базе'}:
${candidates.map(shortCar).join('\n') || '(нет)'}`;

  let r;
  if (String(s.claude_key || '').trim() && llm.claude) {
    try { r = await llm.claude({ settings: s, system, text }); }
    catch (e) { log('warn', 'Критик Claude недоступен, проверяет Gemini: ' + e.message); }
  }
  if (!r) r = await llm.gemini({ settings: s, system, parts: [{ text }], json: true });
  const o = parseJson(r.text);
  const ids = new Set(candidates.map(c => Number(c.id)));
  const match = ids.has(Number(o.match_car_id)) ? Number(o.match_car_id) : null;
  let decision = DECISIONS.includes(o.decision) ? o.decision : 'ask_owner';
  const fixes = pick(o.fixes, FIXABLE);
  const questions = (Array.isArray(o.questions) ? o.questions : []).map(q => clip(q, 300)).filter(Boolean).slice(0, 5);
  let reason = clip(o.reason, 600);
  // правила, которые не зависят от мнения ИИ
  if (decision === 'publish') {
    const car = { ...analysis.car, ...(research?.corrections || {}), ...fixes };
    // продажа: такая машина в наличии должна быть ровно одна, и критик должен указать именно её
    const sameAsVideo = candidates.filter(c => (!c.status || SELLABLE.includes(c.status)) && sameCar(c, analysis.car));
    const why = analysis.multiple ? 'в видео несколько машин'
      : kind === 'sold' && !match ? 'не ясно, какая машина продана'
      : kind === 'sold' && !(sameAsVideo.length === 1 && sameAsVideo[0].id === match) ? (sameAsVideo.length > 1 ? 'в наличии несколько таких машин' : 'выбранная машина не совпадает с видео')
      : kind === 'arrival' && !match && !(car.brand && car.model && car.year) ? 'не определены марка, модель или год' : '';
    if (why) { decision = 'ask_owner'; reason = [reason, why].filter(Boolean).join('; '); }
  }
  return { decision, match_car_id: match, fixes, reason, questions, critic: r.model };
}

// ---------- 4. конвейер ----------
const money = (n) => (n ? Number(n).toLocaleString('ru-RU') + ' ₸' : 'цена не указана');
const title = (c) => [c.brand, c.model, c.year].filter(Boolean).join(' ');
const parseData = (v) => { try { return JSON.parse(v || '{}') || {}; } catch { return {}; } };
const waLink = (phone, text) => `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;

// готовые сообщения для клиентов из листа ожидания: владелец отправляет сам, одним касанием
export function waitlistLinks(db, car) {
  const seen = new Set();
  return listWishes(db).filter(w => w.phone && wishMatches(w, car)).filter(w => !seen.has(w.phone) && seen.add(w.phone)).slice(0, 10).map(w => {
    const want = [w.brand, w.model].filter(Boolean).join(' ') || 'машину';
    const text = `Здравствуйте${w.name ? ', ' + w.name : ''}! Вы спрашивали про ${want}. У нас как раз поступил ${title(car)} за ${money(car.price)}.${car.video_url ? ' Видео: ' + car.video_url : ''} Интересно?`;
    return `• ${w.name || 'клиент'} +${w.phone}: ${waLink(w.phone, text)}`;
  });
}

// кто интересовался проданной машиной: предложить похожие
export function interestedLinks(db, car) {
  const alt = rankCars(db.cars().filter(c => c.id !== car.id), `${car.body || ''} ${car.price || ''}`).slice(0, 2);
  const offer = alt.length ? ` Есть похожие: ${alt.map(c => `${title(c)} — ${money(c.price)}`).join('; ')}. Рассказать подробнее?` : ' Подберём похожую — подскажите бюджет?';
  return db.all("SELECT * FROM clients WHERE phone<>'' AND status<>'купил'")
    .filter(c => { try { return JSON.parse(c.interested || '[]').includes(car.id); } catch { return false; } })
    .slice(0, 10)
    .map(c => `• ${c.name || 'клиент'} +${c.phone}: ${waLink(c.phone, `Здравствуйте${c.name ? ', ' + c.name : ''}! ${title(car)}, которой вы интересовались, уже продана.${offer}`)}`);
}

export function createIntake({ db, tiktok, llm = { gemini: geminiGenerate, claude: claudeGenerate, videoPart }, notify = async () => false, ask, clock = Date.now }) {
  const tmpRoot = path.join(db.dataDir, 'tiktok-tmp');
  ask ||= (text) => notify(`${text}\n\nРешите в панели → вкладка «TikTok».`);
  const status = { running: false, lastCheck: '', lastError: '', note: '' };
  let chain = Promise.resolve(), lastAlert = 0;
  // всё по одному: две проверки или одна ссылка дважды не создадут две машины
  const serial = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };
  const log = (level, t) => db.log(level, 'TikTok: ' + t);
  const accountOf = (url, s) => (String(url).match(/tiktok\.com\/@([\w.\-]+)/) || [, s.tiktok_account])[1].replace(/^@/, '').trim().toLowerCase();

  function attach(carId, dl, { videoName = '1-video.mp4', cover = true } = {}) {
    const dir = db.photoDir(carId);
    fs.mkdirSync(dir, { recursive: true });
    if (cover && dl.thumb && fs.existsSync(dl.thumb)) fs.copyFileSync(dl.thumb, path.join(dir, '0-cover' + (path.extname(dl.thumb).toLowerCase() || '.jpg')));
    fs.copyFileSync(dl.video, path.join(dir, videoName));
  }

  async function publishArrival(v, car, reason) {
    const links = waitlistLinks(db, car);
    const missing = [!car.price && 'цену', !car.mileage && 'пробег'].filter(Boolean);
    await notify([`✅ Из TikTok добавил в продажу: №${car.id} ${title(car)}, ${money(car.price)}.`, reason,
      missing.length ? `Допишите в панели ${missing.join(' и ')}.` : '', links.length ? `\nЭту машину ждали — отправьте им (нажмите ссылку):\n${links.join('\n')}` : '', v.url].filter(Boolean).join('\n'));
  }

  // видео старше 2 дней (догоняем пропущенное, первый запуск): машина могла уже быть в базе или уйти — решает владелец
  const stale = (dl) => !!dl.timestamp && clock() - dl.timestamp * 1000 > 48 * 3600e3;
  const STALE_NOTE = 'Видео старше 2 дней — машина могла уже быть в базе или продана, поэтому сам не меняю.';

  async function arrival(v, dl, s, analysis) {
    let research = null;
    try { research = await researchCar({ settings: s, car: analysis.car, llm }); }
    catch (e) { log('warn', `сверка в интернете не удалась (${v.id}): ${e.message}`); }
    const base = { ...analysis.car, ...(research?.corrections || {}) };
    const candidates = similarCars(db.cars(), base);
    const review = await reviewIntake({ settings: s, kind: 'arrival', analysis, research, candidates, description: dl.description, llm, log: db.log });
    const data = { analysis, research, review };
    if (review.decision === 'skip') return db.saveVideo({ id: v.id, kind: 'arrival', status: 'пропущено', data, error: review.reason || 'критик: не публиковать' });
    const fields = { ...base, ...review.fixes, specs: research?.specs || '', options_info: research?.options_info || '', video_url: dl.url };

    if (review.decision === 'publish' && review.match_car_id) {
      const old = db.car(review.match_car_id);
      const patch = Object.fromEntries(Object.entries(fields).filter(([k, val]) => val && (old[k] === null || old[k] === '' || old[k] === undefined)));
      db.saveCar({ id: old.id, ...patch });
      attach(old.id, dl, { videoName: `video-${v.id}.mp4`, cover: !old.photos.some(f => !/\.mp4$/i.test(f)) });
      db.saveVideo({ id: v.id, kind: 'arrival', status: 'опубликовано', car_id: old.id, data, error: '' });
      await notify(`🔁 Новое видео о машине №${old.id} ${title(old)} — прикрепил к ней, пустые поля дополнил.\n${v.url}`);
      return;
    }
    const auto = review.decision === 'publish' && s.tiktok_autopublish && !stale(dl);
    if (review.decision === 'publish' && stale(dl)) review.reason = [review.reason, STALE_NOTE].filter(Boolean).join(' ');
    // повтор после сбоя: машина уже создана в прошлый раз — дополняем её, а не создаём вторую
    const prev = v.car_id && db.car(v.car_id);
    const car = db.saveCar({ ...fields, ...(prev ? { id: prev.id } : {}), status: auto ? 'в наличии' : 'на проверке' });
    db.saveVideo({ id: v.id, car_id: car.id });
    attach(car.id, dl);
    db.saveVideo({ id: v.id, kind: 'arrival', status: auto ? 'опубликовано' : 'ждёт решения', car_id: car.id, data, error: '' });
    if (auto) return publishArrival(v, db.car(car.id), review.reason);
    const maybe = review.match_car_id ? `Возможно, это уже есть в базе: №${review.match_car_id}.` : '';
    await ask([`🤔 Новое видео в TikTok: ${title(car) || 'машина'}, ${money(car.price)}. Сохранил черновиком (клиентам не видно).`,
      review.reason, maybe, ...review.questions.map(q => '❓ ' + q), v.url].filter(Boolean).join('\n'),
      [[{ text: '✅ Опубликовать', data: `v:${v.id}:publish` }, { text: '❌ Не публиковать', data: `v:${v.id}:reject` }]]);
  }

  async function sold(v, dl, s, analysis) {
    const c = analysis.car;
    const candidates = rankCars(db.cars(), [c.brand, c.model, c.year, c.color, c.body].filter(Boolean).join(' ')).slice(0, 15);
    const review = await reviewIntake({ settings: s, kind: 'sold', analysis, research: null, candidates, description: dl.description, llm, log: db.log });
    const data = { analysis, review };
    if (review.decision === 'skip') return db.saveVideo({ id: v.id, kind: 'sold', status: 'пропущено', data, error: review.reason || 'критик: ничего не снимать' });
    if (review.decision === 'publish' && stale(dl)) review.reason = [review.reason, STALE_NOTE].filter(Boolean).join(' ');
    else if (review.decision === 'publish') {
      const car = db.car(review.match_car_id);
      db.saveCar({ id: car.id, status: 'продана' });
      db.saveVideo({ id: v.id, kind: 'sold', status: 'снято с продажи', car_id: car.id, data: { ...data, prevStatus: car.status }, error: '' });
      const links = interestedLinks(db, car);
      await ask([`🏁 По TikTok машина продана: №${car.id} ${title(car)} — снял с продажи.`, review.reason,
        links.length ? `\nЕю интересовались — предложите похожие:\n${links.join('\n')}` : '', v.url].filter(Boolean).join('\n'),
        [[{ text: '↩️ Вернуть в продажу', data: `v:${v.id}:undo` }]]);
      return;
    }
    const top = candidates.slice(0, 4);
    db.saveVideo({ id: v.id, kind: 'sold', status: 'ждёт решения', data: { ...data, candidates: top.map(car => ({ id: car.id, title: `№${car.id} ${title(car)}` })) }, error: '' });
    await ask([`🤔 Видео о продаже: ${title(c) || 'машина'}. Не уверен, какую снять с продажи.`, review.reason, ...review.questions.map(q => '❓ ' + q), v.url].filter(Boolean).join('\n'),
      [...top.map(car => [{ text: `Продана №${car.id} ${title(car)}`, data: `v:${v.id}:sold:${car.id}` }]), [{ text: 'Ничего не снимать', data: `v:${v.id}:keep` }]]);
  }

  // одно видео целиком; ошибки записываются, повтор — при следующей проверке (до 3 раз)
  // одно предупреждение в сутки, о чём бы ни было: TikTok не открывается или видео не обрабатываются
  async function alertOnce(text) {
    if (clock() - lastAlert > 24 * 3600e3 && await notify(text)) lastAlert = clock();
  }

  async function process(item, { force = false } = {}) {
    const s = db.settings();
    const dir = path.join(tmpRoot, `${clock()}-${Math.floor(Math.random() * 1e9)}`);
    let id = item.id;
    try {
      if (id) db.saveVideo({ id, url: item.url, account: item.account, posted_at: item.timestamp ? new Date(item.timestamp * 1000).toISOString() : null, description: item.description || '' });
      const dl = await tiktok.download(item.url, dir);
      if (!id) {
        const known = db.video(dl.id);
        if (known && known.kind && known.status !== 'ошибка' && !force) return { already: true, video: known };
      }
      id = dl.id;
      const v = db.saveVideo({ id, url: dl.url, account: item.account || accountOf(dl.url, s), posted_at: dl.timestamp ? new Date(dl.timestamp * 1000).toISOString() : null,
        description: dl.description, status: 'обработка', error: '' });
      const part = await llm.videoPart({ settings: s, data: fs.readFileSync(dl.video) });
      const analysis = await analyzeVideo({ settings: s, part, description: dl.description, llm });
      if (analysis.kind === 'other') db.saveVideo({ id, kind: 'other', status: 'пропущено', data: { analysis }, error: 'не про продажу конкретной машины' });
      else if (analysis.kind === 'arrival') await arrival(v, dl, s, analysis);
      else await sold(v, dl, s, analysis);
      return { video: db.video(id) };
    } catch (e) {
      log('error', `видео ${id || item.url}: ${e.message}`);
      if (id) db.saveVideo({ id, url: item.url, status: 'ошибка', error: e.message.slice(0, 500), attempts: (db.video(id)?.attempts || 0) + 1, failed_at: clock() });
      await alertOnce(`⚠️ Не получилось обработать видео из TikTok: ${e.message.slice(0, 300)}\n${item.url}\nПовторю позже сам; можно нажать «Обработать» во вкладке «TikTok».`);
      throw e;
    } finally {
      // антивирус может держать свежий файл: это не повод считать видео необработанным
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) { log('warn', 'временные файлы: ' + e.message); }
    }
  }

  function check() {
    return serial(async () => {
      const s = db.settings();
      const account = String(s.tiktok_account || '').trim().replace(/^@/, '').toLowerCase();
      if (!s.tiktok_enabled || !account) { status.note = 'проверка TikTok выключена'; return { processed: 0 }; }
      if (!String(s.gemini_key || '').trim()) { status.note = 'нужен ключ Gemini — он смотрит видео'; return { processed: 0 }; }
      status.running = true; status.note = '';
      try {
        let items;
        try { items = await tiktok.list(account, 15); }
        catch (e) {
          status.lastError = e.message;
          log('warn', e.message);
          await alertOnce(`⚠️ Не получается посмотреть TikTok @${account}: ${e.message}\nПока можно присылать ссылки на видео боту в Telegram или вставлять их в панели (вкладка «TikTok»).`);
          return { processed: 0 };
        }
        status.lastError = '';
        const cutoff = clock() - Number(s.tiktok_backfill_days || 0) * 86400e3;
        let processed = 0;
        // от старых к новым, чтобы «продано» шло после «поступила»
        for (const [i, it] of [...items.entries()].reverse()) {
          const v = db.video(it.id);
          // пустой статус или «обработка» — программа закрылась на полпути, пробуем снова
          if (v && v.status && v.status !== 'ошибка' && v.status !== 'обработка') continue;
          // три неудачи подряд — ждём сутки (лимит ИИ, сбой TikTok) и пробуем снова
          if (v && v.attempts >= 3 && clock() - (v.failed_at || 0) < 24 * 3600e3) continue;
          // старые видео (до последних N дней) сами не берём: их можно обработать кнопкой
          const old = it.timestamp ? it.timestamp * 1000 < cutoff : i >= 3;
          if (!v && old) {
            db.saveVideo({ id: it.id, url: it.url, account, posted_at: it.timestamp ? new Date(it.timestamp * 1000).toISOString() : null, description: it.description, status: 'пропущено', error: 'старое видео — можно обработать кнопкой' });
            continue;
          }
          if (processed >= 5) break;
          processed++;
          await process({ ...it, account }).catch(() => {});
        }
        return { processed };
      } finally { status.running = false; status.lastCheck = new Date(clock()).toISOString(); }
    });
  }

  // ссылка от владельца (Telegram или панель)
  // expect — статус, который владелец видел, нажимая «Обработать»: если за это время видео уже обработали, второй раз не делаем
  function processUrl(url, { force = false, expect } = {}) {
    return serial(async () => {
      const s = db.settings();
      const id = (String(url).match(/\/video\/(\d+)/) || [])[1];
      const known = id && db.video(id);
      if (known && expect !== undefined && known.status !== expect) return { already: true, video: known };
      if (known && known.kind && known.status !== 'ошибка' && !force) return { already: true, video: known };
      return process({ id, url, account: accountOf(url, s), description: '' }, { force });
    });
  }

  // решения владельца: кнопки Telegram или панель
  async function resolve(videoId, action, arg) {
    const v = db.video(videoId);
    if (!v) throw new Error('Видео не найдено');
    const data = parseData(v.data);
    const car = v.car_id ? db.car(v.car_id) : null;
    if (action === 'process') { const r = await processUrl(v.url, { force: true, expect: v.status }); return { text: r.already ? 'Это видео уже обработано' : 'Обработал видео' }; }
    if (action === 'publish') {
      if (!car) throw new Error('Машина уже удалена');
      if (car.status !== 'на проверке') return { text: `Уже сделано: №${car.id} ${title(car)} — ${car.status}` };
      db.saveCar({ id: car.id, status: 'в наличии' });
      db.saveVideo({ id: v.id, status: 'опубликовано' });
      const links = waitlistLinks(db, db.car(car.id));
      return { text: [`✅ Опубликовано: №${car.id} ${title(car)}`, links.length ? `Эту машину ждали:\n${links.join('\n')}` : ''].filter(Boolean).join('\n') };
    }
    if (action === 'reject') {
      if (car && car.status === 'на проверке') db.deleteCar(car.id);
      db.saveVideo({ id: v.id, status: 'отклонено', car_id: null });
      return { text: '🗑 Не публикую' };
    }
    if (action === 'sold') {
      const target = db.car(arg);
      if (!target) throw new Error('Машина не найдена');
      if (target.status === 'продана') return { text: `Уже сделано: №${target.id} уже продана` };
      db.saveCar({ id: target.id, status: 'продана' });
      db.saveVideo({ id: v.id, status: 'снято с продажи', car_id: target.id, data: { ...data, prevStatus: target.status } });
      const links = interestedLinks(db, target);
      return { text: [`🏁 Снял с продажи: №${target.id} ${title(target)}`, links.length ? `Ею интересовались:\n${links.join('\n')}` : ''].filter(Boolean).join('\n') };
    }
    if (action === 'undo') {
      if (!car || car.status !== 'продана') return { text: 'Уже сделано: машина не в статусе «продана»' };
      db.saveCar({ id: car.id, status: SELLABLE.includes(data.prevStatus) ? data.prevStatus : 'в наличии' });
      db.saveVideo({ id: v.id, status: 'отменено' });
      return { text: `↩️ Вернул в продажу: №${car.id} ${title(car)}` };
    }
    if (action === 'keep') { db.saveVideo({ id: v.id, status: 'пропущено', error: 'владелец: ничего не снимать' }); return { text: 'Хорошо, ничего не меняю' }; }
    throw new Error('Неизвестное действие');
  }

  return { check, processUrl, resolve, status };
}
