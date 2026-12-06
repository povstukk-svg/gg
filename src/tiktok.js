// Видео из TikTok через yt-dlp (скачивается программой сама и обновляется раз в сутки:
// TikTok часто меняется, и старая версия перестаёт работать).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const defaultExec = (file, args, { timeout = 300000 } = {}) => run(file, args, { timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true });

const BINARIES = { win32: 'yt-dlp.exe', darwin: 'yt-dlp_macos', linux: 'yt-dlp_linux' };

// Ссылки на видео TikTok в тексте: полные (без лишних параметров) и короткие vt./vm.
export function tiktokUrls(text) {
  const found = [];
  for (const m of String(text || '').matchAll(/https?:\/\/(?:www\.|m\.)?tiktok\.com\/@[\w.\-]+\/video\/(\d+)|https?:\/\/(?:vt|vm)\.tiktok\.com\/[\w-]+\/?|https?:\/\/(?:www\.)?tiktok\.com\/t\/[\w-]+\/?/gi)) {
    const url = m[1] ? m[0].split('?')[0].replace(/^http:/, 'https:').replace('://m.', '://www.') : m[0].replace(/^http:/, 'https:');
    if (!found.includes(url)) found.push(url);
  }
  return found;
}

// коротко о причине ошибки yt-dlp: последняя строка с ERROR или конец вывода
const reason = (e) => {
  const lines = String(e.stderr || e.message || '').split(/\r?\n/).filter(Boolean);
  return (lines.filter(l => /ERROR/.test(l)).at(-1) || lines.at(-1) || 'неизвестная ошибка').replace(/^ERROR:\s*/, '').slice(0, 300);
};

export function createTikTok({ dataDir, exec = defaultExec, fetchFn = fetch, log = () => {}, platform = process.platform, clock = Date.now }) {
  const name = BINARIES[platform] || 'yt-dlp_linux';
  const bin = path.join(dataDir, 'bin', name === 'yt-dlp.exe' ? 'yt-dlp.exe' : 'yt-dlp');
  const stamp = bin + '.updated';
  let impersonate = true;   // если в этой сборке yt-dlp нет «маскировки под браузер», больше не просим

  async function ensure() {
    if (!fs.existsSync(bin)) {
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      const res = await fetchFn(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${name}`, { signal: AbortSignal.timeout(300000) });
      if (!res.ok) throw new Error(`Не удалось скачать yt-dlp: HTTP ${res.status}`);
      fs.writeFileSync(bin + '.part', Buffer.from(await res.arrayBuffer()));
      fs.renameSync(bin + '.part', bin);
      if (platform !== 'win32') fs.chmodSync(bin, 0o755);
      fs.writeFileSync(stamp, String(clock()));
      log('info', 'yt-dlp скачан');
      return bin;
    }
    const last = Number(fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8') : 0) || 0;
    if (clock() - last > 24 * 3600e3) {
      fs.writeFileSync(stamp, String(clock()));   // даже при ошибке не долбим обновлением каждые 20 минут
      try { await exec(bin, ['-U'], { timeout: 180000 }); } catch (e) { log('warn', 'Обновление yt-dlp: ' + reason(e)); }
    }
    return bin;
  }

  async function ytdlp(args, timeout) {
    const file = await ensure();
    const base = ['--no-progress', '--no-warnings'];
    if (impersonate) {
      try { return await exec(file, [...base, '--impersonate', 'chrome', ...args], { timeout }); }
      catch (e) {
        if (!/impersonat/i.test(String(e.stderr || e.message))) throw new Error('TikTok: ' + reason(e));
        impersonate = false;
        log('info', 'yt-dlp: без маскировки под браузер');
      }
    }
    try { return await exec(file, [...base, ...args], { timeout }); }
    catch (e) { throw new Error('TikTok: ' + reason(e)); }
  }

  // последние видео аккаунта, новые сверху
  async function list(account, limit = 15) {
    const user = String(account || '').trim().replace(/^@/, '');
    if (!user) throw new Error('Не указан аккаунт TikTok');
    const { stdout } = await ytdlp(['--flat-playlist', '-J', '--playlist-end', String(limit), `https://www.tiktok.com/@${user}`], 180000);
    const j = JSON.parse(stdout);
    return (j.entries || []).filter(e => e?.id).map(e => ({
      id: String(e.id), url: e.url || e.webpage_url || `https://www.tiktok.com/@${user}/video/${e.id}`,
      description: String(e.description || e.title || ''), timestamp: Number(e.timestamp) || 0
    }));
  }

  // видео целиком (со звуком, одним файлом — ffmpeg не нужен), подпись и обложка
  async function download(url, dir) {
    fs.mkdirSync(dir, { recursive: true });
    await ytdlp(['--no-playlist', '-f', 'b[ext=mp4]/b', '--write-info-json', '--write-thumbnail', '-o', path.join(dir, '%(id)s.%(ext)s'), url], 600000);
    const infoFile = fs.readdirSync(dir).find(f => f.endsWith('.info.json'));
    if (!infoFile) throw new Error('TikTok: yt-dlp не сохранил данные о видео');
    const info = JSON.parse(fs.readFileSync(path.join(dir, infoFile), 'utf8'));
    const id = String(info.id || infoFile.replace('.info.json', ''));
    const files = fs.readdirSync(dir).filter(f => f.startsWith(id + '.') && !f.endsWith('.info.json') && !f.endsWith('.part'));
    const video = files.find(f => /\.(mp4|mov|webm)$/i.test(f));
    if (!video) throw new Error('TikTok: видео не скачалось (возможно, это фото-карусель)');
    const thumbFile = files.find(f => f !== video && !/\.cover\.jpg$/.test(f));
    let thumb = thumbFile ? path.join(dir, thumbFile) : '';
    // WhatsApp надёжно показывает только JPEG/PNG: переводим обложку (sharp уже стоит вместе с Baileys)
    if (thumb && !/\.(jpe?g|png)$/i.test(thumb)) {
      const sharp = (await import('sharp').catch(() => null))?.default;
      const cover = path.join(dir, id + '.cover.jpg');
      try { if (sharp) { await sharp(thumb).jpeg({ quality: 88 }).toFile(cover); thumb = cover; } }
      catch (e) { log('warn', 'Обложка TikTok: ' + e.message); }
    }
    return { id, url: info.webpage_url || url, description: String(info.description || info.title || ''), timestamp: Number(info.timestamp) || 0,
      video: path.join(dir, video), thumb };
  }

  return { ensure, list, download };
}
