// Карточка машины для WhatsApp: главное фото + короткое описание из базы.
// Только факты из карточки, ничего не додумываем. Подписи — на языке клиента
// (описание и комплектация остаются как их написал владелец).
const clip = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n).replace(/[\s,.;:]+\S*$/, '') + '…' : t; };

const L = {
  ru: { noPrice: 'цена по запросу', reserved: ' (в резерве)', mileage: 'Пробег', km: 'км', right: 'правый руль',
    pledge: (b) => `Машина в залоге${b ? ' (' + b + ')' : ''}, порядок снятия подскажет менеджер`, more: (n) => `Ещё фото: ${n}, пришлю по запросу`, video: 'Видеообзор' },
  kk: { noPrice: 'бағасы сұрау бойынша', reserved: ' (брондалған)', mileage: 'Жүрісі', km: 'км', right: 'оң жақ рөл',
    pledge: (b) => `Көлік кепілде${b ? ' (' + b + ')' : ''}, кепілден шығару тәртібін менеджер түсіндіреді`, more: (n) => `Тағы ${n} фото бар, сұрасаңыз жіберемін`, video: 'Видеошолу' },
  en: { noPrice: 'price on request', reserved: ' (reserved)', mileage: 'Mileage', km: 'km', right: 'right-hand drive',
    pledge: (b) => `The car is under a bank pledge${b ? ' (' + b + ')' : ''}; the manager will explain how it is released`, more: (n) => `${n} more photos available on request`, video: 'Video review' }
};

export function carCard(c, s = {}, lang = 'ru') {
  const t = L[lang] || L.ru;
  const money = (n) => (n ? Number(n).toLocaleString('ru-RU') + ' ₸' : t.noPrice);
  const tech = [c.engine, c.fuel, c.transmission, c.drive].filter(Boolean).join(' · ');
  const look = [c.color, c.body, c.steering && /прав/i.test(c.steering) ? t.right : ''].filter(Boolean).join(' · ');
  const lines = [
    `🚗 *${[c.brand, c.model, c.year].filter(Boolean).join(' ')}*`,
    `💰 *${money(c.price)}*${c.status === 'резерв' ? t.reserved : ''}`,
    c.mileage ? `📍 ${t.mileage}: ${Number(c.mileage).toLocaleString('ru-RU')} ${t.km}` : '',
    tech ? `⚙️ ${tech}` : '',
    look ? `🎨 ${look}` : '',
    c.equipment ? `✨ ${clip(c.equipment, 160)}` : '',
    c.description ? `📝 ${clip(c.description, 220)}` : '',
    c.pledge === 'да' ? `🏦 ${t.pledge(c.pledge_bank)}` : '',
    (c.photos || []).length > 1 ? `📷 ${t.more(c.photos.length - 1)}` : '',
    /^https:\/\//.test(c.video_url || '') ? `🎬 ${t.video}: ${c.video_url}` : '',
    s.salon_name ? `\n${s.salon_name}${s.salon_address ? ' · ' + s.salon_address : ''}` : ''
  ];
  return lines.filter(Boolean).join('\n');
}

// обложка карточки — первое фото (не видео)
export const cardCover = (c) => (c.photos || []).find(f => !/\.mp4$/i.test(f)) || '';
