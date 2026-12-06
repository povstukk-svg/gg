const ALIASES = {
  'тойота':'toyota','тайота':'toyota','камри':'camry','кэмри':'camry','королла':'corolla','корола':'corolla','прадо':'prado','крузак':'land cruiser','ленд крузер':'land cruiser','рав4':'rav4','рав 4':'rav4',
  'хендай':'hyundai','хундай':'hyundai','хюндай':'hyundai','акцент':'accent','элантра':'elantra','соната':'sonata','туссан':'tucson','туксон':'tucson','крета':'creta','санта фе':'santa fe',
  'киа':'kia','рио':'rio','спортейдж':'sportage','соренто':'sorento','церато':'cerato','оптима':'optima',
  'шевроле':'chevrolet','кобальт':'cobalt','нексия':'nexia','круз':'cruze','авео':'aveo','нива':'niva','лачетти':'lacetti',
  'лада':'lada','ваз':'lada','гранта':'granta','веста':'vesta','приора':'priora','калина':'kalina','ларгус':'largus',
  'ниссан':'nissan','кашкай':'qashqai','икстрейл':'x-trail','альмера':'almera','теана':'teana',
  'мицубиси':'mitsubishi','паджеро':'pajero','аутлендер':'outlander','лансер':'lancer',
  'фольксваген':'volkswagen','поло':'polo','пассат':'passat','джетта':'jetta','тигуан':'tiguan',
  'шкода':'skoda','октавия':'octavia','рапид':'rapid','рено':'renault','дастер':'duster','логан':'logan',
  'мерседес':'mercedes','мерс':'mercedes','бмв':'bmw','ауди':'audi','лексус':'lexus','хонда':'honda','мазда':'mazda','субару':'subaru','форд':'ford','фокус':'focus',
  'джили':'geely','чери':'chery','хавал':'haval','хавейл':'haval','чанган':'changan','джак':'jac','дэу':'daewoo','равон':'ravon','опель':'opel','сузуки':'suzuki'
};

export function normalize(text) {
  let t = ' ' + String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\- ]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  for (const [ru, en] of Object.entries(ALIASES)) t = t.replace(new RegExp(`(?<= )${ru}(а|у|ы|е|ой|ом)?(?= )`, 'g'), en);
  return t;
}

const BRANDS = new Set(['toyota','hyundai','kia','chevrolet','lada','nissan','mitsubishi','volkswagen','skoda','renault','mercedes','bmw','audi','lexus','honda','mazda','subaru','ford','geely','chery','haval','changan','jac','daewoo','ravon','opel','suzuki']);
const KNOWN = [...new Set(Object.values(ALIASES))];

// Какие марки и модели клиент назвал (для листа ожидания, не полагаясь на ИИ)
export function mentionedCars(text) {
  // «моя приора в обмен» — это не то, что клиент ищет
  if (/обмен|у меня|мо[яйюе]\S*\s|продаю|продать|сдать|trade/i.test(text)) return [];
  const q = normalize(text);
  const found = KNOWN.filter(k => q.includes(` ${k} `) && !q.includes(` не ${k} `));
  const brands = found.filter(k => BRANDS.has(k)), models = found.filter(k => !BRANDS.has(k));
  if (models.length) return models.map(model => ({ brand: brands.length === 1 ? brands[0] : '', model }));
  return brands.map(brand => ({ brand, model: '' }));
}

export function parseBudget(text) {
  const words = { 'один':1,'два':2,'три':3,'четыре':4,'пять':5,'шесть':6,'семь':7,'восемь':8,'девять':9,'десять':10 };
  const t = String(text || '').toLowerCase().replace(/(?<![а-я])(?:ляма?|миллиона?)\s+двести/g, '1.2 млн').replace(/(один|два|три|четыре|пять|шесть|семь|восемь|девять|десять)(?=\s*(миллион|млн|лям))/g, w => words[w]).replace(/(\d),(\d)/g, '$1.$2');
  let m = t.match(/(\d+(?:\.\d+)?)\s*(млн|миллион|лям|лимон)/);
  if (m) return Math.round(parseFloat(m[1]) * 1e6);
  m = t.match(/(\d{3,5})\s*(тыс|тысяч|к(?![а-яa-z]))/);
  if (m) return Number(m[1]) * 1000;
  m = t.match(/(?<!\d)(\d{1,3}(?:[ .]\d{3}){2}|\d{7,9})(?!\d)/);
  return m ? Number(m[1].replace(/\D/g, '')) : 0;
}

// Алгоритмический подбор: чем выше score, тем ближе машина к тому, о чём пишет клиент
export function rankCars(cars, text, interestedIds = []) {
  const q = normalize(text);
  const budget = parseBudget(text);
  const years = (q.match(/\b(19[89]\d|20[0-3]\d)\b/g) || []).map(Number);
  const has = (v) => v && q.includes(' ' + normalize(v).trim());
  const scored = cars.filter(c => c.status === 'в наличии' || c.status === 'резерв').map(c => {
    let score = 0;
    if (has(c.model)) score += 10;
    if (has(c.brand)) score += 5;
    if (has(c.body)) score += 3;
    if (has(c.color)) score += 1;
    if (years.includes(c.year)) score += 3;
    if (budget && c.price) score += c.price <= budget * 1.1 ? 4 - Math.min(3, Math.abs(budget - c.price) / budget * 4) : -2;
    if (new RegExp(`(№|#|id ?)\\s*${c.id}(?!\\d)`, 'i').test(text)) score += 20;
    if (interestedIds.includes(c.id)) score += 6;
    return { car: c, score };
  });
  // похожие на лучшую найденную: тот же кузов и близкая цена
  const best = [...scored].sort((a, b) => b.score - a.score)[0];
  if (best && best.score > 0) {
    const b = best.car;
    for (const s of scored) {
      if (s.car.id === b.id) continue;
      if (s.car.body && s.car.body === b.body) s.score += 1.5;
      if (b.price && s.car.price && Math.abs(s.car.price - b.price) / b.price < 0.2) s.score += 2;
    }
  }
  return scored.sort((a, b) => b.score - a.score || b.car.id - a.car.id).map(s => s.car);
}
