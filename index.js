// Telegram-бот: регистрация через Roblox, посты в канал, оплата звёздами
// Переменные: BOT_TOKEN, SECRET, OWNER_ID, CHANNEL_ID, TURSO_URL, TURSO_TOKEN
import http from 'node:http';
import { createClient } from '@libsql/client';

const env = process.env;
const db = createClient({ url: env.TURSO_URL, authToken: env.TURSO_TOKEN });

const B = {
  fa: '🟣 Свободный агент', end: '🏁 Завершение карьеры', me: '👤 Мой профиль',
  shop: '🛒 Магазин', text: '📝 Свой текст', admins: '👥 Админы',
  ban: '🔨 Бан', club: '🏟 Клубы', cancel: '❌ Отмена',
};
const PRICE = { nick: 25, back: 50 };
const head = (t) => `▬▬▬ 🟣 ${t} 🟣 ▬▬▬`;
const kb = (rows) => ({ reply_markup: { keyboard: rows, resize_keyboard: true } });
const ik = (rows) => ({ reply_markup: { inline_keyboard: rows.map((r) => r.map(([text, callback_data]) => ({ text, callback_data }))) } });

async function setup(host) {
      await db.batch([
        `CREATE TABLE IF NOT EXISTS players (
          id INTEGER PRIMARY KEY, username TEXT, first_name TEXT,
          roblox_id INTEGER UNIQUE, roblox_name TEXT, club TEXT,
          retired INTEGER DEFAULT 0, admin INTEGER DEFAULT 0,
          banned INTEGER DEFAULT 0, ban_price INTEGER DEFAULT 0,
          state TEXT, data TEXT)`,
        'CREATE TABLE IF NOT EXISTS payments (charge_id TEXT PRIMARY KEY, user_id INTEGER, payload TEXT, stars INTEGER)',
      ], 'write');
  return tg(env, 'setWebhook', {
    url: `https://${host}/webhook`, secret_token: env.SECRET,
    allowed_updates: ['message', 'callback_query', 'pre_checkout_query'],
  });
}

async function onUpdate(u) {
  if (u.pre_checkout_query) await preCheckout(env, u.pre_checkout_query);
  else if (u.message?.chat.type === 'private') await onMessage(env, u.message);
  else if (u.callback_query?.message?.chat.type === 'private') await onCallback(env, u.callback_query);
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!data.ok) console.error(method, data.description);
  return data;
}
const send = (env, chat_id, text, extra = {}) => tg(env, 'sendMessage', { chat_id, text, ...extra });
// Запрос к базе: first() одна строка, all() все строки, run() изменение
function sql(env, q, ...args) {
  const exec = () => db.execute({ sql: q, args });
  const rows = (r) => r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
  return {
    first: async () => rows(await exec())[0] || null,
    all: async () => ({ results: rows(await exec()) }),
    run: async () => ({ meta: { changes: (await exec()).rowsAffected } }),
  };
}
const getPlayer = (env, id) => sql(env, 'SELECT * FROM players WHERE id=?', id).first();
const setState = (env, id, state, data = null) =>
  sql(env, 'UPDATE players SET state=?, data=? WHERE id=?', state, data && JSON.stringify(data), id).run();
const isOwner = (env, p) => String(p.id) === String(env.OWNER_ID);
const isAdmin = (env, p) => isOwner(env, p) || !!p.admin;
const tag = (p) => `${p.roblox_name} (${p.username ? '@' + p.username : p.first_name})`;

// Поиск игрока по нику Roblox или Telegram ID
const find = (env, q) => sql(env,
  'SELECT * FROM players WHERE roblox_id IS NOT NULL AND (roblox_name=? COLLATE NOCASE OR id=?)',
  q, Number(q) || 0).first();

function menu(env, p) {
  const rows = [[B.fa, B.end], [B.me, B.shop], [B.text, B.admins]];
  if (isAdmin(env, p)) rows.push([B.ban, B.club]);
  return kb(rows);
}

// ---------- Roblox ----------
async function robloxFind(name) {
  const r = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }),
  });
  if (!r.ok) throw new Error('roblox ' + r.status);
  return (await r.json()).data[0];
}
async function robloxDescription(id) {
  const r = await fetch(`https://users.roblox.com/v1/users/${id}`);
  if (!r.ok) throw new Error('roblox ' + r.status);
  return (await r.json()).description || '';
}

// Шаг 1: проверяем ник и выдаём код
async function askCode(env, p, name, state) {
  let user;
  try { user = await robloxFind(name); }
  catch { return send(env, p.id, 'Roblox не отвечает, попробуйте позже.'); }
  if (!user) return send(env, p.id, '❌ Неверно указан ник. Напишите ещё раз.');
  if (await sql(env, 'SELECT 1 FROM players WHERE roblox_id=?', user.id).first())
    return send(env, p.id, '❌ Этот аккаунт Roblox уже зарегистрирован. Напишите другой ник.');
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await setState(env, p.id, state, { id: user.id, name: user.name, code });
  return send(env, p.id, `Добавьте код ${code} в описание своего профиля Roblox, сохраните и нажмите кнопку.`,
    ik([[['✅ Проверить', 'verify']], [['✏️ Изменить ник', 'renick']]]));
}

// ---------- Сообщения ----------
async function onMessage(env, m) {
  const f = m.from;
  await sql(env, `INSERT INTO players (id, username, first_name) VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name`,
    f.id, f.username || null, f.first_name).run();
  const p = await getPlayer(env, f.id);
  if (m.successful_payment) return paid(env, p, m.successful_payment);
  const text = (m.text || '').trim();
  const say = (t, extra) => send(env, p.id, t, extra);

  if (text === '/id') return say(`Ваш ID: ${p.id}`);
  if (text === '/paysupport') return say(`По вопросам оплаты напишите владельцу: tg://user?id=${env.OWNER_ID}`);
  if (p.banned) return banNotice(env, p);

  if (!p.roblox_id) {
    if (p.state?.startsWith('reg') && text && !text.startsWith('/')) return askCode(env, p, text, 'reg_code');
    await setState(env, p.id, 'reg_nick');
    return say('Привет! Напишите ник, под которым вы играете в Roblox.', { reply_markup: { remove_keyboard: true } });
  }

  if (text === '/start' || text === B.cancel) {
    await setState(env, p.id, null);
    return say('Главное меню 👇', menu(env, p));
  }

  // Кнопки меню
  if (text === B.me) {
    await setState(env, p.id, null);
    const club = p.retired ? 'Карьера завершена' : p.club || 'Свободный агент';
    return say(`╭──── 👤 ЛИЧНЫЙ ПРОФИЛЬ ИГРОКА ────╮\n\n  🆔 Айди: ${p.id}\n  🎮 Ник в Roblox: ${p.roblox_name}\n  🏟 Клуб: ${club}\n\n╰─────────────────────╯`);
  }
  if (text === B.fa || text === B.end || text === B.text) {
    if (p.retired) return say('Вы завершили карьеру. Вернуться можно в магазине.');
    if (text === B.fa) {
      await setState(env, p.id, 'fa_ps');
      return say('Напишите P.s. для объявления.', kb([[B.cancel]]));
    }
    if (text === B.end) return preview(env, p, 'end', `${head('ЗАВЕРШЕНИЕ КАРЬЕРЫ')}\n\n▫️ ${tag(p)} — Завершение карьеры`);
    if (!p.club) return say('Эта кнопка работает только после перехода в клуб.');
    await setState(env, p.id, 'own_text');
    return say('Напишите своё объявление, например о наборе в клуб.', kb([[B.cancel]]));
  }
  if (text === B.shop) {
    await setState(env, p.id, null);
    return say('🛒 Магазин', ik([
      [[`Смена никнейма: ${PRICE.nick} ⭐`, 'buy_nick']],
      [[`Досрочное возвращение карьеры: ${PRICE.back} ⭐`, 'buy_back']]]));
  }
  if (text === B.admins) {
    await setState(env, p.id, null);
    const { results } = await sql(env, 'SELECT * FROM players WHERE admin=1').all();
    return say(`👥 Админы:\n${results.map(tag).join('\n') || 'пока нет'}`,
      isOwner(env, p) ? ik([[['➕ Назначить', 'add_admin'], ['➖ Снять', 'del_admin']]]) : {});
  }
  if (text === B.ban && isAdmin(env, p)) {
    await setState(env, p.id, null);
    return say('🔨 Панель банов', ik([[['Забанить', 'ban_who'], ['Разбанить', 'unban_who']], [['Список банов', 'banlist']]]));
  }
  if (text === B.club && isAdmin(env, p)) {
    await setState(env, p.id, 'club_who');
    return say('Напишите ник игрока в Roblox.', kb([[B.cancel]]));
  }

  // Ответы на вопросы бота
  if (!text) return say('Нужно отправить текст.');
  if (p.state === 'fa_ps' || p.state === 'own_text') {
    if (text.length > 1000) return say('Максимум 1000 символов.');
    if (p.state === 'fa_ps')
      return preview(env, p, 'fa', `${head('СВОБОДНЫЙ АГЕНТ')}\n\n▫️ ${tag(p)} — Ищет клуб\n\n▫️ P.s: ${text}`);
    return preview(env, p, 'text', `${head('ОБЪЯВЛЕНИЕ')}\n\n▫️ ${tag(p)} — ${p.club}\n\n${text}`);
  }
  if (p.state === 'nick_new' || p.state === 'nick_code') return askCode(env, p, text, 'nick_code');

  if (!isAdmin(env, p)) return say('Выберите действие в меню 👇', menu(env, p));
  if (!p.state) return say('Выберите действие в меню 👇', menu(env, p));
  const data = JSON.parse(p.data || 'null');

  if (p.state === 'ban_price') {
    const price = /^перм/i.test(text) ? 0 : Number(text);
    if (!Number.isInteger(price) || price < 0 || price > 10000 || (price === 0 && !/^перм/i.test(text)))
      return say('Напишите число звёзд от 1 до 10000 или «перм».');
    await sql(env, 'UPDATE players SET banned=1, ban_price=?, state=NULL WHERE id=?', price, data.id).run();
    await banNotice(env, await getPlayer(env, data.id));
    return say('Игрок забанен.', menu(env, p));
  }
  if (p.state === 'club_name') {
    const club = text === '-' ? null : text.slice(0, 50);
    await sql(env, 'UPDATE players SET club=? WHERE id=?', club, data.id).run();
    await send(env, data.id, club ? `🏟 Вы перешли в клуб «${club}».` : 'Вы больше не состоите в клубе.');
    await setState(env, p.id, null);
    return say('Готово.', menu(env, p));
  }

  const t = await find(env, text);
  if (!t) return say('Зарегистрированный игрок не найден. Напишите ник ещё раз.');
  if (p.state === 'club_who') {
    await setState(env, p.id, 'club_name', { id: t.id });
    return say(`Название клуба для ${t.roblox_name}? Чтобы убрать из клуба, напишите -`);
  }
  if ((p.state === 'add_admin' || p.state === 'del_admin') && isOwner(env, p)) {
    await sql(env, 'UPDATE players SET admin=? WHERE id=?', p.state === 'add_admin' ? 1 : 0, t.id).run();
    await setState(env, p.id, null);
    await send(env, t.id, p.state === 'add_admin' ? 'Вас назначили админом.' : 'Вас сняли с админов.', menu(env, await getPlayer(env, t.id)));
    return say('Готово.', menu(env, p));
  }
  if (p.state === 'ban_who') {
    if (isAdmin(env, t)) return say('Админа забанить нельзя, сначала снимите его.');
    await setState(env, p.id, 'ban_price', { id: t.id });
    return say('Цена разбана в звёздах? Напишите число или «перм».');
  }
  if (p.state === 'unban_who') {
    await sql(env, 'UPDATE players SET banned=0, ban_price=0 WHERE id=?', t.id).run();
    await setState(env, p.id, null);
    await send(env, t.id, '✅ Вас разбанили.', menu(env, t));
    return say('Игрок разбанен.', menu(env, p));
  }
}

function banNotice(env, p) {
  return p.ban_price
    ? send(env, p.id, '🚫 Вы забанены.', ik([[[`Разбан за ${p.ban_price} ⭐`, 'buy_unban']]]))
    : send(env, p.id, '🚫 Вы забанены навсегда.');
}

async function preview(env, p, type, text) {
  const rows = [[['✅ Подтвердить', 'ok']], [['❌ Отклонить', 'no']]];
  if (type !== 'end') rows.splice(1, 0, [['✏️ Изменить', 'edit']]);
  const r = await send(env, p.id, text, ik(rows));
  if (r.ok) await setState(env, p.id, `confirm:${r.result.message_id}`, { type, text });
}

// ---------- Кнопки под сообщениями ----------
async function onCallback(env, q) {
  await tg(env, 'answerCallbackQuery', { callback_query_id: q.id });
  const p = await getPlayer(env, q.from.id);
  if (!p) return;
  const a = q.data;
  const say = (t, extra) => send(env, p.id, t, extra);
  const hide = () => tg(env, 'editMessageReplyMarkup', { chat_id: p.id, message_id: q.message.message_id });

  if (p.banned) {
    if (a === 'buy_unban' && p.ban_price) return invoice(env, p, 'Разбан', `unban:${p.ban_price}`, p.ban_price);
    return banNotice(env, p);
  }
  if (a === 'renick') {
    await setState(env, p.id, p.roblox_id ? 'nick_new' : 'reg_nick');
    return say('Напишите ник в Roblox.');
  }
  if (a === 'verify') {
    if (p.state !== 'reg_code' && p.state !== 'nick_code') return;
    const d = JSON.parse(p.data);
    let about;
    try { about = await robloxDescription(d.id); }
    catch { return say('Roblox не отвечает, попробуйте позже.'); }
    if (!about.toLowerCase().includes(d.code)) {
      // Roblox скрыл цифры фильтром: выдаём код из слов
      if (about.includes('###')) {
        const words = ['apple', 'river', 'cloud', 'tiger', 'green', 'stone', 'music', 'house', 'lemon', 'snow', 'bird', 'moon'];
        const code = [...crypto.getRandomValues(new Uint32Array(3))].map((n) => words[n % words.length]).join(' ');
        await setState(env, p.id, p.state, { ...d, code });
        return say(`Roblox скрыл цифры (###). Замените их в описании на эти слова:\n\n${code}\n\nСохраните и нажмите «Проверить».`,
          ik([[['✅ Проверить', 'verify']], [['✏️ Изменить ник', 'renick']]]));
      }
      return say(`❌ Вы не добавили код ${d.code} в описание.\n\nСейчас бот видит в профиле ${d.name}:\n«${about.slice(0, 500) || 'описание пустое'}»`,
        ik([[['✅ Проверить ещё раз', 'verify']], [['✏️ Изменить ник', 'renick']]]));
    }
    await hide();
    if (p.state === 'nick_code') return invoice(env, p, 'Смена никнейма', `nick:${d.id}:${d.name}`, PRICE.nick);
    const r = await sql(env, 'UPDATE OR IGNORE players SET roblox_id=?, roblox_name=?, state=NULL, data=NULL WHERE id=?', d.id, d.name, p.id).run();
    if (!r.meta.changes) return say('Этот аккаунт уже зарегистрирован.');
    return say('✅ Успешная регистрация!', menu(env, p));
  }
  if (!p.roblox_id) return;

  if (a === 'buy_nick') {
    await setState(env, p.id, 'nick_new');
    return say('Напишите новый ник в Roblox. Оплата будет после проверки.', kb([[B.cancel]]));
  }
  if (a === 'buy_back') {
    if (!p.retired) return say('Ваша карьера не завершена.');
    return invoice(env, p, 'Возвращение карьеры', 'back', PRICE.back);
  }

  if (['ok', 'no', 'edit'].includes(a)) {
    // черновик забираем один раз, старые кнопки не работают
    const row = await sql(env, 'UPDATE players SET state=NULL WHERE id=? AND state=? RETURNING data', p.id, `confirm:${q.message.message_id}`).first();
    await hide();
    if (!row) return;
    const d = JSON.parse(row.data);
    if (a === 'no') return say('Отменено.', menu(env, p));
    if (a === 'edit') {
      await setState(env, p.id, d.type === 'fa' ? 'fa_ps' : 'own_text');
      return say('Напишите текст заново.', kb([[B.cancel]]));
    }
    if (p.retired || (d.type === 'text' && !p.club)) return say('Это действие сейчас недоступно.', menu(env, p));
    const post = await send(env, env.CHANNEL_ID, d.text);
    if (!post.ok) return say('Не удалось опубликовать. Сообщите админам.', menu(env, p));
    if (d.type === 'fa') await sql(env, 'UPDATE players SET club=NULL WHERE id=?', p.id).run();
    if (d.type === 'end') await sql(env, 'UPDATE players SET club=NULL, retired=1 WHERE id=?', p.id).run();
    return say('✅ Опубликовано в канале.', menu(env, p));
  }

  if (!isAdmin(env, p)) return;
  if (a === 'banlist') {
    const { results } = await sql(env, 'SELECT * FROM players WHERE banned=1 LIMIT 50').all();
    return say(results.map((x) => `${tag(x)}: ${x.ban_price ? x.ban_price + ' ⭐' : 'перм'}`).join('\n') || 'Банов нет.');
  }
  if (a === 'ban_who' || a === 'unban_who' || ((a === 'add_admin' || a === 'del_admin') && isOwner(env, p))) {
    await setState(env, p.id, a);
    return say('Напишите ник игрока в Roblox или его Telegram ID.', kb([[B.cancel]]));
  }
}

// ---------- Звёзды ----------
const invoice = (env, p, title, payload, amount) => tg(env, 'sendInvoice', {
  chat_id: p.id, title, description: title, payload, currency: 'XTR', prices: [{ label: title, amount }],
});

// Проверка, что покупка всё ещё имеет смысл
async function canBuy(env, p, payload, stars) {
  if (!p) return false;
  const [type, value] = payload.split(':');
  if (type === 'unban') return !!p.banned && p.ban_price === stars && Number(value) === stars;
  if (p.banned) return false;
  if (type === 'back') return !!p.retired && stars === PRICE.back;
  return type === 'nick' && stars === PRICE.nick &&
    !(await sql(env, 'SELECT 1 FROM players WHERE roblox_id=?', Number(value)).first());
}

async function preCheckout(env, q) {
  const ok = await canBuy(env, await getPlayer(env, q.from.id), q.invoice_payload, q.total_amount);
  await tg(env, 'answerPreCheckoutQuery', {
    pre_checkout_query_id: q.id, ok, ...(ok ? {} : { error_message: 'Этот счёт больше не действует.' }),
  });
}

async function paid(env, p, pay) {
  const { invoice_payload: payload, total_amount: stars, telegram_payment_charge_id: charge } = pay;
  const saved = await sql(env, 'INSERT OR IGNORE INTO payments VALUES (?,?,?,?)', charge, p.id, payload, stars).run();
  if (!saved.meta.changes) return; // повторное уведомление
  if (!(await canBuy(env, p, payload, stars))) {
    await tg(env, 'refundStarPayment', { user_id: p.id, telegram_payment_charge_id: charge });
    return send(env, p.id, 'Покупка уже не актуальна, звёзды возвращены.');
  }
  const [type, id, name] = payload.split(':');
  if (type === 'unban') await sql(env, 'UPDATE players SET banned=0, ban_price=0 WHERE id=?', p.id).run();
  if (type === 'back') await sql(env, 'UPDATE players SET retired=0 WHERE id=?', p.id).run();
  if (type === 'nick') await sql(env, 'UPDATE players SET roblox_id=?, roblox_name=?, state=NULL WHERE id=?', Number(id), name, p.id).run();
  return send(env, p.id, '✅ Оплата прошла, готово!', menu(env, p));
}

// ---------- Сервер ----------
http.createServer(async (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host}`);
  const reply = (status, text) => res.writeHead(status).end(text);
  try {
    if (url.pathname === '/setup') {
      if (url.searchParams.get('key') !== env.SECRET) return reply(403, 'forbidden');
      return reply(200, JSON.stringify(await setup(url.host)));
    }
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (req.headers['x-telegram-bot-api-secret-token'] !== env.SECRET) return reply(403, 'forbidden');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      try { await onUpdate(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { console.error(e); }
    }
    reply(200, 'ok');
  } catch (e) {
    console.error(e);
    reply(500, 'error');
  }
}).listen(env.PORT || 3000, '0.0.0.0', () => console.log('Бот запущен'));
