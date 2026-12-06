// ИИ для служебных задач (разбор видео из TikTok, сверка в интернете, проверка «критиком»).
// Переписка с клиентами идёт через ai.js; здесь — более долгие запросы с видео и поиском.
const GEMINI = 'https://generativelanguage.googleapis.com';
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);

function shortError(text) {
  try { const j = JSON.parse(text); return String(j.error?.message || j.error || text).slice(0, 200); } catch { return String(text).slice(0, 200); }
}

// ИИ часто оборачивает JSON в ```json … ``` или добавляет слова до/после
export function parseJson(text) {
  const t = String(text || '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('ИИ вернул не JSON');
  return JSON.parse(t.slice(a, b + 1));
}

// Модели Gemini пробуются по очереди: перегрузка, лимит, нет модели или таймаут — берём следующую
export async function geminiGenerate({ settings: s, system, parts, tools, json = true, timeoutMs = 120000, fetchFn = fetch }) {
  const key = String(s.gemini_key || '').trim();
  if (!key) throw new Error('Не указан ключ Gemini (Настройки → Искусственный интеллект)');
  const models = list(s.gemini_models);
  if (!models.length) throw new Error('Не указаны модели Gemini');
  let lastError;
  for (const model of models) {
    try {
      const res = await fetchFn(`${GEMINI}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts }],
          // поиск Google и строгий JSON-режим вместе Gemini не поддерживает
          ...(tools ? { tools } : {}),
          ...(json && !tools ? { generationConfig: { responseMimeType: 'application/json' } } : {})
        })
      });
      if (!res.ok) throw Object.assign(new Error(`${model}: HTTP ${res.status} ${shortError(await res.text())}`), { status: res.status });
      const j = await res.json();
      const c = j.candidates?.[0];
      const text = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
      if (!text) throw new Error(`${model}: пустой ответ${c?.finishReason ? ' (' + c.finishReason + ')' : ''}`);
      const sources = (c.groundingMetadata?.groundingChunks || []).map(g => g.web).filter(w => w?.uri).map(w => ({ title: String(w.title || ''), uri: w.uri }));
      return { text, sources, model };
    } catch (e) {
      lastError = e;
      // неверный запрос (400) или ключ (401/403) другой моделью не исправить
      if ([400, 401, 403].includes(e.status)) throw e;
    }
  }
  throw lastError;
}

// Видео для Gemini: маленькое — прямо в запросе, большое — через Files API
export async function videoPart({ settings: s, data, mime = 'video/mp4', fetchFn = fetch, inlineLimit = 15e6, pollMs = 2000, maxWaitMs = 90000 }) {
  if (data.length <= inlineLimit) return { inlineData: { mimeType: mime, data: data.toString('base64') } };
  const key = String(s.gemini_key || '').trim();
  const start = await fetchFn(`${GEMINI}/upload/v1beta/files`, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'x-goog-api-key': key, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(data.length), 'X-Goog-Upload-Header-Content-Type': mime, 'content-type': 'application/json' },
    body: JSON.stringify({ file: { display_name: 'tiktok-video' } })
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) throw new Error(`Загрузка видео в Gemini: HTTP ${start.status}`);
  const up = await fetchFn(uploadUrl, {
    method: 'POST', signal: AbortSignal.timeout(300000),
    headers: { 'Content-Length': String(data.length), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: data
  });
  if (!up.ok) throw new Error(`Загрузка видео в Gemini: HTTP ${up.status}`);
  let file = (await up.json()).file;
  const deadline = Date.now() + maxWaitMs;
  while (file.state !== 'ACTIVE') {
    if (file.state === 'FAILED') throw new Error('Gemini не смог обработать видео');
    if (Date.now() > deadline) throw new Error('Gemini слишком долго обрабатывает видео');
    await wait(pollMs);
    const r = await fetchFn(`${GEMINI}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Gemini: проверка видео HTTP ${r.status}`);
    file = await r.json();
  }
  return { fileData: { mimeType: file.mimeType || mime, fileUri: file.uri } };
}

// Claude — второй, независимый проверяющий
export async function claudeGenerate({ settings: s, system, text, fetchFn = fetch, timeoutMs = 120000 }) {
  const key = String(s.claude_key || '').trim();
  if (!key) throw new Error('Не указан ключ Claude');
  const model = String(s.claude_model || 'claude-sonnet-5-5').trim();
  const res = await fetchFn('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 4000, system, messages: [{ role: 'user', content: text }] })
  });
  if (!res.ok) throw Object.assign(new Error(`Claude ${model}: HTTP ${res.status} ${shortError(await res.text())}`), { status: res.status });
  const j = await res.json();
  const out = (j.content || []).filter(p => p.type === 'text').map(p => p.text).join('').trim();
  if (!out) throw new Error(`Claude ${model}: пустой ответ`);
  return { text: out, model };
}
