// Gemini + Groq. Если модель перегружена или исчерпан лимит — берётся следующая,
// а если упали все — через пару секунд пробуем ещё раз (ошибки 503 у Gemini обычно короткие).
const cooldown = new Map();
const wait = (ms) => new Promise(r => setTimeout(r, ms));

export function parseReply(raw) {
  const t = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('ИИ вернул не JSON');
  const o = JSON.parse(t.slice(a, b + 1));
  const ids = (v) => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);
  return { reply: String(o.reply || '').trim(), send_photos: ids(o.send_photos), send_defects: ids(o.send_defects), send_cards: ids(o.send_cards), resend: o.resend === true, need_details: ids(o.need_details),
    interested: ids(o.interested), wish: o.wish && typeof o.wish === 'object' ? o.wish : null, client: o.client && typeof o.client === 'object' ? o.client : {},
    handoff: o.handoff === true, handoff_reason: String(o.handoff_reason || ''), personal: o.personal === true };
}

async function gemini({ key, model, system, history, media, fetchFn }) {
  const contents = history.map(m => ({ role: m.role === 'client' ? 'user' : 'model', parts: [{ text: m.text }] }));
  if (media.length) {
    const last = contents.findLast(c => c.role === 'user');
    last?.parts.push(...media.map(m => ({ inlineData: { mimeType: m.mime, data: m.data.toString('base64') } })));
  }
  const res = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { responseMimeType: 'application/json' } })
  });
  if (!res.ok) throw Object.assign(new Error(`${model}: HTTP ${res.status} ${shortError(await res.text())}`), { status: res.status });
  const j = await res.json();
  return (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
}

async function groq({ key, model, system, history, fetchFn }) {
  const res = await fetchFn('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, response_format: { type: 'json_object' }, ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
      messages: [{ role: 'system', content: system }, ...history.slice(-6).map(m => ({ role: m.role === 'client' ? 'user' : 'assistant', content: m.text }))] })
  });
  if (!res.ok) throw Object.assign(new Error(`${model}: HTTP ${res.status} ${shortError(await res.text())}`), { status: res.status });
  return (await res.json()).choices?.[0]?.message?.content || '';
}

// из длинного JSON с ошибкой оставляем только суть, чтобы журнал читался
function shortError(text) {
  try { const j = JSON.parse(text); return String(j.error?.message || j.error || text).slice(0, 160); } catch { return String(text).slice(0, 160); }
}

const transient = (e) => e.status === 503 || e.status === 500 || e.status === 502 || e.name === 'TimeoutError' || /fetch failed/i.test(e.message);

// makeSystem(compact) — для Groq промпт короче из-за лимита токенов
export async function askAI({ settings: s, makeSystem, history, media = [], log = () => {}, fetchFn = fetch, parse = parseReply, retryDelay = 3000 }) {
  const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
  const g = s.gemini_key ? list(s.gemini_models).map(model => ({ fn: gemini, key: s.gemini_key.trim(), model, compact: false })) : [];
  const q = s.groq_key ? list(s.groq_models).map(model => ({ fn: groq, key: s.groq_key.trim(), model, compact: true })) : [];
  // фото и голос понимает только Gemini; для текста порядок выбирается в настройках
  const chain = media.length || s.primary_ai !== 'groq' ? [...g, ...q] : [...q, ...g];
  if (!chain.length) throw new Error('Не указан ключ ИИ (Настройки → ключ Gemini или Groq)');
  let lastError;
  for (let round = 0; round < 2; round++) {
    let anyTransient = false, skipped = false;
    for (const p of chain) {
      // во втором круге пробуем и тех, кто был просто перегружен
      const until = cooldown.get(p.model);
      if (until && until.at > Date.now() && !(round === 1 && until.transient)) { if (until.transient) skipped = true; continue; }
      try {
        const out = parse(await p.fn({ key: p.key, model: p.model, system: makeSystem(p.compact), history, media, fetchFn }));
        // пустой ответ — пробуем следующую модель
        if (out.reply === '' && !out.personal && !out.need_details?.length) throw new Error(p.model + ': пустой ответ');
        cooldown.delete(p.model);
        return { ...out, model: p.model };
      } catch (e) {
        lastError = e;
        if (e.status === 429) cooldown.set(p.model, { at: Date.now() + 60_000 });
        // зависшая модель (таймаут) отвечает медленно и дальше — убираем её на 10 минут, во втором круге не ждём
        else if (e.name === 'TimeoutError') cooldown.set(p.model, { at: Date.now() + 600_000 });
        else if (transient(e)) cooldown.set(p.model, { at: Date.now() + 30_000, transient: true });
        else if (e.status === 404) cooldown.set(p.model, { at: Date.now() + 3_600_000 });
        if (transient(e) && e.name !== 'TimeoutError') anyTransient = true;
        log('warn', 'ИИ: ' + e.message);
      }
    }
    // второй круг: если какая-то модель была просто перегружена (сейчас или минуту назад) — пробуем её ещё раз
    if (round === 0 && (anyTransient || skipped)) await wait(retryDelay); else break;
  }
  throw lastError || new Error('Все модели временно на паузе из-за лимитов');
}
export const resetCooldown = () => cooldown.clear();

// голосовые сообщения → текст (Groq Whisper)
export async function transcribe({ settings: s, media, fetchFn = fetch }) {
  const form = new FormData();
  form.append('model', 'whisper-large-v3-turbo');
  form.append('file', new Blob([media.data], { type: media.mime }), media.mime.includes('mp4') ? 'voice.m4a' : 'voice.ogg');
  const res = await fetchFn('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', signal: AbortSignal.timeout(60000), headers: { authorization: `Bearer ${s.groq_key.trim()}` }, body: form
  });
  if (!res.ok) throw new Error(`Расшифровка голоса: HTTP ${res.status}`);
  return String((await res.json()).text || '').trim();
}
