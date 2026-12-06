// На каком языке пишет клиент: kk — казахский, en — английский, ru — русский (по умолчанию).
// Казахский узнаём по особым буквам и по частым словам, которые пишут и русскими буквами.
const KK_LETTERS = /[әғқңөұүһі]/i;
const KK_WORDS = /(^|[^а-яёәғқңөұүһі])(с[аә]лем(етсіз|етсиз)?|сәлеметсіз|қалай|калай|қанша|канша|бар ма|жоқ|жок|иә|ия|рахмет|рақмет|керек|бағасы|багасы|көлік|колик|машина бар ма|қайда|кайда|жақсы|жаксы|болады|ма\?|ме\?|па\?|пе\?)(?=$|[^а-яёәғқңөұүһі])/i;
const LANG_NAMES = { ru: 'русском', kk: 'казахском', en: 'английском' };

export function detectLang(text) {
  const t = String(text || '').replace(/\[[^\]]*\]/g, ' ');   // служебные пометки «[фото]» не считаем
  if (KK_LETTERS.test(t) || KK_WORDS.test(t.toLowerCase())) return 'kk';
  const cyr = (t.match(/[а-яё]/gi) || []).length, lat = (t.match(/[a-z]/gi) || []).length;
  if (lat >= 8 && lat > cyr * 2) return 'en';
  return 'ru';
}

// язык последнего осмысленного сообщения клиента (короткое «ок» или «+» язык не меняет)
export function clientLang(messages) {
  for (const m of [...messages].reverse()) {
    const t = String(m || '').replace(/\[[^\]]*\]/g, '').trim();
    if ((t.match(/[a-zа-яёәғқңөұүһі]/gi) || []).length >= 3) return detectLang(t);
  }
  return 'ru';
}

export const langName = (l) => LANG_NAMES[l] || LANG_NAMES.ru;

// готовые фразы программы (не от ИИ) на языке клиента
export const HANDOFF = {
  kk: 'Жақсы, сұрағыңызды менеджерге жеткіземін — ол сізге өзі жауап береді.',
  en: 'Sure, I am passing your question to our manager, who will reply to you personally.'
};
