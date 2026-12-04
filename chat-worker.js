// Cloudflare Worker — чат турнира с проверкой Steam, ответами, файлами и банами.
//
// Настройка (один раз):
//   1. Workers & Pages → создать Worker → вставить этот код → Deploy.
//   2. Settings → Variables and Secrets:
//        OWNER_ID — твой SteamID64 (17 цифр). Можно несколько через запятую.
//        SECRET   — любая длинная случайная строка (подпись токенов).
//        ALLOW_ORIGIN — https://dota2-tournament.kirillshamraev.workers.dev (необязательно)
//   3. Settings → Bindings → KV namespace: имя привязки CHAT (или уже существующее MSGS).
//
// Кто не в OWNER_ID — команды /ban и /unban получают отказ на сервере,
// подделать имя в запросе бесполезно: личность подтверждается через Steam OpenID.

const ORIGIN = '*';
const MAX_TEXT = 500;
const MAX_FILE = 1_400_000;      // ~1.4 МБ до base64
const KEEP = 250;                // сколько сообщений храним
const TOKEN_TTL = 60 * 60 * 24 * 30;

const enc = new TextEncoder();
const kvOf = env => env.CHAT || env.MSGS;
const ROLES = ['Создатель', 'Капитан', 'Админ'];

export default {
  // Очистка чата каждые 2 часа. Настраивается в дашборде Cloudflare:
  // Worker → Triggers → Cron Triggers → "0 */2 * * *".
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      let log = await getLog(env);
      if (log.length) {
        log = [];
        await kvOf(env).put('log', JSON.stringify(log));
      }
    })());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || ORIGIN,
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Cache-Control': 'no-store'
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (p === '/auth' && request.method === 'POST') return await auth(request, env, cors);
      if (p === '/me') return await me(url, env, cors);
      if (p === '/profile' && request.method === 'POST') return await profile(request, env, cors);
      if (p === '/send' && request.method === 'POST') return await send(request, env, cors);
      if (p === '/cmd' && request.method === 'POST') return await cmd(request, env, cors);
      if (p.startsWith('/av/')) return await blob('a:', p.slice(4), env, cors, 'image/png');
      if (p.startsWith('/file/')) return await blob('f:', p.slice(6), env, cors, 'application/octet-stream');
      if (p === '/' || p === '') return await list(url, env, cors);
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      return json({ error: String(e && e.message || e).slice(0, 160) }, 500, cors);
    }
  }
};

/* ---------- утилиты ---------- */

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sign(text, secret) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

const owners = env => String(env.OWNER_ID || '')
  .split(/[\s,;]+/).filter(x => /^\d{17}$/.test(x));

async function makeToken(steamId, env) {
  const exp = Date.now() + TOKEN_TTL * 1000;
  const body = steamId + '.' + exp;
  return body + '.' + await sign(body, env.SECRET || env.OWNER_ID || 'dev');
}

async function readToken(token, env) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [steamId, exp, sig] = parts;
  if (!/^\d{17}$/.test(steamId)) return null;
  if (Number(exp) < Date.now()) return null;
  const good = await sign(steamId + '.' + exp, env.SECRET || env.OWNER_ID || 'dev');
  return good === sig ? steamId : null;
}

async function body(request, limit) {
  const raw = await request.text();
  if (raw.length > (limit || 3_000_000)) throw new Error('too big');
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

/* ---------- хранилище ---------- */

async function getLog(env) {
  try {
    const v = await kvOf(env).get('log', 'json');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

async function getBans(env) {
  try {
    const v = await kvOf(env).get('bans', 'json');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

async function getRoles(env) {
  try {
    const v = await kvOf(env).get('roles', 'json');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

async function getProfiles(env) {
  try {
    const v = await kvOf(env).get('profiles', 'json');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

const pubProfile = (steamId, profiles) => {
  const p = (profiles || {})[steamId] || {};
  return {
    steamId,
    name: String(p.name || '').slice(0, 24),
    bio: String(p.bio || '').slice(0, 120),
    av: p.av && p.av.id ? p.av.id : null
  };
};

const pubAll = (profiles, roles) => {
  const out = {};
  for (const id of Object.keys(profiles || {})) out[id] = pubProfile(id, profiles);
  return out;
};


const roleOf = (roles, steamId) => {
  const r = String((roles || {})[steamId] || '');
  return ROLES.includes(r) ? r : '';
};
function activeBan(bans, steamId) {
  const b = bans[steamId];
  if (!b) return null;
  if (b.until && b.until < Date.now()) return null;
  return b;
}

const clean = s => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, MAX_TEXT);

/* ---------- Steam OpenID ---------- */

async function steamIdFrom(query) {
  const q = new URLSearchParams(String(query || '').replace(/^\?/, ''));
  const claimed = q.get('openid.claimed_id') || q.get('openid.identity') || '';
  const m = claimed.match(/steamcommunity\.com\/openid\/id\/(\d{17})/);
  if (!m) return { error: 'no-id', message: 'Steam не прислал SteamID' };

  const form = new URLSearchParams();
  q.forEach((v, k) => { if (k.startsWith('openid.')) form.set(k, v); });
  if (!form.get('openid.sig') || !form.get('openid.signed')) {
    return { error: 'no-sig', message: 'Steam не прислал подпись (вход начат заново?)' };
  }
  form.set('openid.mode', 'check_authentication');

  const endpoint = q.get('openid.op_endpoint') || 'https://steamcommunity.com/openid/login';
  let text = '';
  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'school-chat/2.0'
      },
      body: form.toString()
    });
    text = await r.text();
  } catch (e) {
    return { error: 'network', message: 'Steam не ответил на проверку: ' + String(e).slice(0, 80) };
  }
  if (/is_valid\s*:\s*true/i.test(text)) return { steamId: m[1] };
  return { error: 'invalid', message: 'Steam счёл вход недействительным', detail: text.replace(/\s+/g, ' ').slice(0, 120) };
}

async function auth(request, env, cors) {
  const b = await body(request, 20_000);
  const res = await steamIdFrom(b.query);
  if (!res.steamId) return json(res, 401, cors);
  return json({
    token: await makeToken(res.steamId, env),
    steamId: res.steamId,
    owner: owners(env).includes(res.steamId)
  }, 200, cors);
}

/* ---------- чтение ---------- */

async function list(url, env, cors) {
  const since = Number(url.searchParams.get('since') || 0) || 0;
  const log = await getLog(env);
  const who = owners(env);
  const messages = log.filter(m => m.time > since)
    .map(m => (m.owner === who.includes(m.steamId) ? m : { ...m, owner: who.includes(m.steamId) }));
  const roles = await getRoles(env);
  const profiles = await getProfiles(env);
  return json({ messages, roles, owners: who, profiles: pubAll(profiles, roles), serverTime: Date.now() }, 200, cors);
}

async function me(url, env, cors) {
  const steamId = await readToken(url.searchParams.get('token'), env);
  if (!steamId) return json({ ok: false }, 200, cors);
  const bans = await getBans(env);
  const ban = activeBan(bans, steamId);
  const roles = await getRoles(env);
  const profiles = await getProfiles(env);
  return json({
    ok: true,
    steamId,
    owner: owners(env).includes(steamId),
    role: roleOf(roles, steamId),
    profile: pubProfile(steamId, profiles),
    ban: ban ? { until: ban.until || 0, reason: ban.reason || '', by: ban.by || '' } : null
  }, 200, cors);
}

async function profile(request, env, cors) {
  const b = await body(request, 2_000_000);
  const steamId = await readToken(b.token, env);
  if (!steamId) return json({ error: 'auth' }, 401, cors);

  const bans = await getBans(env);
  const ban = activeBan(bans, steamId);
  if (ban) return json({ error: 'banned', ban: { until: ban.until || 0, reason: ban.reason || '' } }, 403, cors);

  const name = String(b.name || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 24);
  if (name.length < 2 || /^(steam|стим)\s*#?/i.test(name)) {
    return json({ error: 'name', message: 'Ник от 2 символов, «Steam #…» не подойдёт' }, 400, cors);
  }
  const bio = String(b.bio || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);

  return serial(async () => {
    const kv = kvOf(env);
    const profiles = await getProfiles(env);
    const cur = profiles[steamId] || {};
    let av = cur.av && cur.av.id ? cur.av : null;

    if (b.removeAvatar && av) {
      try { await kv.delete('a:' + av.id); } catch {}
      av = null;
    }
    if (b.avatar && b.avatar.data) {
      const data = String(b.avatar.data);
      if (data.length > 900_000) return json({ error: 'avatar', message: 'Аватар слишком большой — до ~650 КБ' }, 413, cors);
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
      const type = String(b.avatar.type || 'image/png').slice(0, 60);
      await kv.put('a:' + id, data, { metadata: { type } });
      if (av && av.id) { try { await kv.delete('a:' + av.id); } catch {} }
      av = { id, type };
    }

    profiles[steamId] = { name, bio, av, at: Date.now() };
    await kv.put('profiles', JSON.stringify(profiles));
    return json({ ok: true, profile: pubProfile(steamId, profiles) }, 200, cors);
  });
}

/* ---------- запись ---------- */

let chain = Promise.resolve();
const serial = fn => (chain = chain.then(fn, fn).catch(e => { chain = Promise.resolve(); throw e; }));

async function send(request, env, cors) {
  const b = await body(request);
  const steamId = await readToken(b.token, env);
  if (!steamId) return json({ error: 'auth' }, 401, cors);

  const bans = await getBans(env);
  const ban = activeBan(bans, steamId);
  if (ban) return json({ error: 'banned', ban: { until: ban.until || 0, reason: ban.reason || '' } }, 403, cors);

  const text = clean(b.text);
  const profiles = await getProfiles(env);
  const prof = profiles[steamId] || {};
  const name = String(prof.name || b.name || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 24);
  if (name.length < 2 || /^(steam|стим)\s*#?/i.test(name)) {
    return json({ error: 'name', message: 'Сначала придумай себе ник' }, 400, cors);
  }

  let fileMeta = null;
  if (b.file && b.file.data) {
    const data = String(b.file.data);
    if (data.length > MAX_FILE) return json({ error: 'file', message: 'Файл слишком большой' }, 413, cors);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    const type = String(b.file.type || 'application/octet-stream').slice(0, 80);
    const fname = String(b.file.name || 'file').replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || 'file';
    await kvOf(env).put('f:' + id, data, { metadata: { type, name: fname } });
    fileMeta = { id, name: fname, type, size: Math.round(data.length * 3 / 4) };
  }

  if (!text && !fileMeta) return json({ error: 'empty' }, 400, cors);

  return serial(async () => {
    const log = await getLog(env);
    let reply = null;
    if (b.replyTo) {
      const src = log.find(m => m.id === b.replyTo);
      if (src) reply = { id: src.id, name: src.name, text: (src.text || '').slice(0, 120), file: src.file ? src.file.name : '' };
    }
    const msg = {
      id: crypto.randomUUID().replace(/-/g, '').slice(0, 16),
      steamId,
      name,
      text,
      time: Date.now(),
      reply,
      file: fileMeta
    };
    log.push(msg);
    while (log.length > KEEP) log.shift();
    await kvOf(env).put('log', JSON.stringify(log));
    return json({ ok: true, message: msg }, 200, cors);
  });
}

/* ---------- команды владельца ---------- */

async function cmd(request, env, cors) {
  const b = await body(request);
  const steamId = await readToken(b.token, env);
  if (!steamId) return json({ error: 'auth' }, 401, cors);
  if (!owners(env).includes(steamId)) return json({ error: 'denied', message: 'Команда только для владельца' }, 403, cors);

  const name = String(b.cmd || '').toLowerCase();
  const target = String(b.target || '').trim();
  if (!/^\d{17}$/.test(target)) return json({ error: 'target', message: 'Ответь на сообщение человека, которому выдаёшь роль (кнопка «Ответить»)' }, 400, cors);
  if (name !== 'role' && target === steamId) return json({ error: 'self', message: 'Себя банить не надо' }, 400, cors);

  return serial(async () => {
    const bans = await getBans(env);
    if (name === 'ban') {
      const minutes = Math.max(0, Math.min(Number(b.minutes) || 0, 60 * 24 * 365));
      bans[target] = {
        until: minutes ? Date.now() + minutes * 60_000 : 0,
        reason: String(b.reason || '').slice(0, 120),
        name: String(b.targetName || '').slice(0, 24),
        by: steamId,
        at: Date.now()
      };
      await kvOf(env).put('bans', JSON.stringify(bans));
      return json({ ok: true, ban: bans[target] }, 200, cors);
    }
    if (name === 'unban') {
      delete bans[target];
      await kvOf(env).put('bans', JSON.stringify(bans));
      return json({ ok: true }, 200, cors);
    }
    if (name === 'role') {
      const roles = await getRoles(env);
      const raw = String(b.role || '').trim();
      if (!raw || raw === '-' || /^(снять|нет|без)$/i.test(raw)) {
        delete roles[target];
        await kvOf(env).put('roles', JSON.stringify(roles));
        return json({ ok: true, role: '' }, 200, cors);
      }
      const role = ROLES.find(r => r.toLowerCase() === raw.toLowerCase());
      if (!role) return json({ error: 'role', message: 'Роли: ' + ROLES.join(', ') }, 400, cors);
      roles[target] = role;
      await kvOf(env).put('roles', JSON.stringify(roles));
      return json({ ok: true, role }, 200, cors);
    }
    return json({ error: 'cmd' }, 400, cors);
  });
}

/* ---------- файлы ---------- */

async function blob(prefix, id, env, cors, fallbackType) {
  if (!/^[a-z0-9]{6,24}$/.test(id)) return new Response('bad id', { status: 400, headers: cors });
  const { value, metadata } = await kvOf(env).getWithMetadata(prefix + id, 'text');
  if (!value) return new Response('not found', { status: 404, headers: cors });
  const bin = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  const meta = metadata || {};
  return new Response(bin, {
    headers: {
      ...cors,
      'Content-Type': meta.type || fallbackType,
      'Content-Disposition': 'inline; filename="' + encodeURIComponent(meta.name || (prefix === 'a:' ? 'avatar' : 'file')) + '"',
      'Cache-Control': 'public, max-age=31536000, immutable'
    }
  });
}
