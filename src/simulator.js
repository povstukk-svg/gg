// «Проверка бота» в панели: тот же мозг, но без WhatsApp и без записи в настоящую базу клиентов
import { createBrain } from './brain.js';

export function createSimulator({ db, ai }) {
  let history = [], client = null;
  const fresh = () => ({ chat: 'test', phone: '70000000000', name: '', status: 'новый', notes: '', interested: '[]', sent_photos: '[]', visit_time: '', trade_in: '', budget: '', paused_until: 0, attention: '' });
  client = fresh();
  return async ({ text, reset }) => {
    if (reset) { history = []; client = fresh(); return { out: [] }; }
    const out = [];
    const sandbox = {
      ...db,
      // пробные диалоги не попадают в лист ожидания
      run: () => {},
      settings: () => ({ ...db.settings(), bot_enabled: true, test_mode: false, debounce_sec: 3600, }),
      isPersonal: () => false,
      client: () => ({ ...client }),
      updateClient: (_, p) => Object.assign(client, p),
      addMessage: (_, role, t) => history.push({ role, text: t }),
      history: (_, n = 24) => history.slice(-n)
    };
    sandbox.get = (sql, ...a) => (sql.includes('personal') ? undefined : db.get(sql, ...a));
    const brain = createBrain({
      db: sandbox, ai, delay: async () => {},
      transport: {
        sendText: async (_, t) => out.push({ text: t }),
        sendMedia: async (_, file, caption) => { const [id, name] = file.split(/[\\/]/).slice(-2); out.push({ photo: `/photos/${id}/${encodeURIComponent(name)}`, caption: caption || '' }); },
        typing: async () => {},
        notifyOwner: async (t) => out.push({ note: t })
      }
    });
    brain.incoming({ chat: 'test', phone: client.phone, text: String(text || '').slice(0, 2000) });
    await brain.flush('test');
    return { out, client };
  };
}
