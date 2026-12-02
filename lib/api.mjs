import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'data.json');
const ONLINE_TTL_MS = 45000;
const ID_RE = /^MOB-[A-Z0-9]{6}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type,x-id,x-token',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

function jsonRes(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function errRes(message, status = 400) {
  return jsonRes(status, { err: message });
}

function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function clampScore(v) {
  return Math.max(0, Math.min(1000000, Number(v) || 0)) | 0;
}

async function readJsonBody(request) {
  try {
    const text = await request.text();
    if (!text || text.length > 20000) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// ---------- Neon Postgres backend (Vercel / DATABASE_URL) ----------

let _sql = null;
let _schemaPromise = null;

function getDbUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
}

function getSql() {
  const url = getDbUrl();
  if (!url) return null;
  if (!_sql) _sql = neon(url);
  return _sql;
}

async function ensureSchema(sql) {
  if (!_schemaPromise) {
    _schemaPromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS mob_users (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          name TEXT NOT NULL,
          pts INTEGER NOT NULL DEFAULT 0,
          games INTEGER NOT NULL DEFAULT 0,
          wins INTEGER NOT NULL DEFAULT 0,
          last_seen BIGINT NOT NULL DEFAULT 0
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS mob_friends (
          user_id TEXT NOT NULL REFERENCES mob_users(id) ON DELETE CASCADE,
          friend_id TEXT NOT NULL REFERENCES mob_users(id) ON DELETE CASCADE,
          seen_ts BIGINT NOT NULL DEFAULT 0,
          created_at BIGINT NOT NULL DEFAULT 0,
          notify_ok BOOLEAN NOT NULL DEFAULT FALSE,
          PRIMARY KEY (user_id, friend_id)
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS mob_requests (
          from_id TEXT NOT NULL REFERENCES mob_users(id) ON DELETE CASCADE,
          to_id TEXT NOT NULL REFERENCES mob_users(id) ON DELETE CASCADE,
          created_at BIGINT NOT NULL DEFAULT 0,
          PRIMARY KEY (from_id, to_id)
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS mob_msgs (
          id BIGSERIAL PRIMARY KEY,
          pair_key TEXT NOT NULL,
          from_id TEXT NOT NULL,
          to_id TEXT NOT NULL,
          body TEXT NOT NULL,
          ts BIGINT NOT NULL
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_mob_msgs_pair_ts ON mob_msgs (pair_key, ts)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_mob_msgs_to_ts ON mob_msgs (to_id, ts)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_mob_users_rank ON mob_users (pts DESC, wins DESC) WHERE games > 0`;
    })().catch((err) => {
      _schemaPromise = null;
      throw err;
    });
  }
  return _schemaPromise;
}

async function handlePg(request, url, p, id, tk, body) {
  const sql = getSql();
  await ensureSchema(sql);
  const now = Date.now();

  if (p === '/api/register' && request.method === 'POST') {
    const name = String(body.name || 'Joueur').slice(0, 16);
    if (!ID_RE.test(id) || tk.length < 16) return errRes('ID ou jeton invalide');
    const existing = await sql`SELECT token FROM mob_users WHERE id = ${id} LIMIT 1`;
    if (existing.length && existing[0].token !== tk) return errRes('ID déjà utilisé', 403);
    await sql`
      INSERT INTO mob_users (id, token, name, last_seen)
      VALUES (${id}, ${tk}, ${name}, ${now})
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, last_seen = EXCLUDED.last_seen
    `;
    return jsonRes(200, { ok: 1 });
  }

  const meRows = await sql`SELECT id, token, name FROM mob_users WHERE id = ${id} LIMIT 1`;
  const me = meRows[0];
  if (!me || me.token !== tk) return errRes('Non connecté', 401);

  await sql`UPDATE mob_users SET last_seen = ${now} WHERE id = ${id}`;

  if (p === '/api/events') {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(': ok\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    });
  }

  if (p === '/api/friends') {
    const friends = await sql`
      SELECT f.friend_id AS id, u.name, u.last_seen,
        (
          SELECT COUNT(*)::int FROM mob_msgs m
          WHERE m.pair_key = CASE
            WHEN f.user_id < f.friend_id THEN f.user_id || '|' || f.friend_id
            ELSE f.friend_id || '|' || f.user_id
          END
          AND m.from_id = f.friend_id
          AND m.ts > f.seen_ts
        ) AS unread
      FROM mob_friends f
      JOIN mob_users u ON u.id = f.friend_id
      WHERE f.user_id = ${id}
      ORDER BY u.name ASC
    `;
    const inReq = await sql`
      SELECT r.from_id AS id, u.name
      FROM mob_requests r
      JOIN mob_users u ON u.id = r.from_id
      WHERE r.to_id = ${id}
    `;
    const outReq = await sql`
      SELECT r.to_id AS id, u.name
      FROM mob_requests r
      JOIN mob_users u ON u.id = r.to_id
      WHERE r.from_id = ${id}
    `;
    return jsonRes(200, {
      friends: friends.map((x) => ({
        id: x.id,
        name: x.name,
        online: now - Number(x.last_seen) < ONLINE_TTL_MS,
        unread: Number(x.unread) || 0,
      })),
      inReq,
      outReq,
    });
  }

  if (p === '/api/friend/request' && request.method === 'POST') {
    const to = String(body.to || '').toUpperCase();
    if (!to || to === id) return errRes('Joueur introuvable');
    const target = await sql`SELECT id FROM mob_users WHERE id = ${to} LIMIT 1`;
    if (!target.length) return errRes('Joueur introuvable');

    const already = await sql`
      SELECT 1 FROM mob_friends WHERE user_id = ${id} AND friend_id = ${to} LIMIT 1
    `;
    if (already.length) return errRes('Déjà ami');

    const reverse = await sql`
      DELETE FROM mob_requests WHERE from_id = ${to} AND to_id = ${id} RETURNING from_id
    `;
    if (reverse.length) {
      await sql`
        INSERT INTO mob_friends (user_id, friend_id, seen_ts, created_at, notify_ok)
        VALUES (${id}, ${to}, 0, ${now}, FALSE), (${to}, ${id}, 0, ${now}, TRUE)
        ON CONFLICT DO NOTHING
      `;
      return jsonRes(200, { ok: 1 });
    }

    await sql`
      INSERT INTO mob_requests (from_id, to_id, created_at)
      VALUES (${id}, ${to}, ${now})
      ON CONFLICT DO NOTHING
    `;
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/friend/respond' && request.method === 'POST') {
    const from = String(body.from || '').toUpperCase();
    const deleted = await sql`
      DELETE FROM mob_requests WHERE from_id = ${from} AND to_id = ${id} RETURNING from_id
    `;
    if (!deleted.length) return errRes('Demande introuvable');
    if (body.ok) {
      await sql`
        INSERT INTO mob_friends (user_id, friend_id, seen_ts, created_at, notify_ok)
        VALUES (${id}, ${from}, 0, ${now}, FALSE), (${from}, ${id}, 0, ${now}, TRUE)
        ON CONFLICT DO NOTHING
      `;
    }
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/msg' && request.method === 'POST') {
    const to = String(body.to || '').toUpperCase();
    const t = String(body.t || '').slice(0, 300).trim();
    if (!t) return errRes('Message impossible', 403);
    const friend = await sql`
      SELECT 1 FROM mob_friends WHERE user_id = ${id} AND friend_id = ${to} LIMIT 1
    `;
    if (!friend.length) return errRes('Message impossible', 403);

    const pk = pairKey(id, to);
    await sql`
      INSERT INTO mob_msgs (pair_key, from_id, to_id, body, ts)
      VALUES (${pk}, ${id}, ${to}, ${t}, ${now})
    `;
    await sql`
      DELETE FROM mob_msgs
      WHERE pair_key = ${pk}
        AND id NOT IN (
          SELECT id FROM mob_msgs WHERE pair_key = ${pk} ORDER BY ts DESC, id DESC LIMIT 200
        )
    `;
    return jsonRes(200, { ok: 1, ts: now });
  }

  if (p === '/api/msgs') {
    const w = String(url.searchParams.get('with') || '').toUpperCase();
    const friend = await sql`
      SELECT 1 FROM mob_friends WHERE user_id = ${id} AND friend_id = ${w} LIMIT 1
    `;
    if (!friend.length) return errRes('Pas ami', 403);

    await sql`
      UPDATE mob_friends SET seen_ts = ${now} WHERE user_id = ${id} AND friend_id = ${w}
    `;
    const rows = await sql`
      SELECT from_id AS f, body AS t, ts
      FROM mob_msgs
      WHERE pair_key = ${pairKey(id, w)}
      ORDER BY ts ASC, id ASC
      LIMIT 200
    `;
    return jsonRes(200, {
      msgs: rows.map((r) => ({ f: r.f, t: r.t, ts: Number(r.ts) })),
    });
  }

  if (p === '/api/score' && request.method === 'POST') {
    const pts = clampScore(body.pts);
    const games = clampScore(body.games);
    const wins = clampScore(body.wins);
    await sql`
      UPDATE mob_users SET pts = ${pts}, games = ${games}, wins = ${wins} WHERE id = ${id}
    `;
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/leaderboard') {
    const top = await sql`
      SELECT id, name, pts, wins, games
      FROM mob_users
      WHERE games > 0
      ORDER BY pts DESC, wins DESC
      LIMIT 50
    `;
    return jsonRes(200, { top });
  }

  if (p === '/api/poll') {
    const since = Math.max(0, Number(url.searchParams.get('since') || 0));
    const events = [];

    const newMsgs = await sql`
      SELECT m.from_id, m.body, m.ts, u.name
      FROM mob_msgs m
      JOIN mob_users u ON u.id = m.from_id
      WHERE m.to_id = ${id} AND m.ts > ${since}
      ORDER BY m.ts ASC, m.id ASC
      LIMIT 50
    `;
    for (const m of newMsgs) {
      events.push({ type: 'msg', from: m.from_id, name: m.name, t: m.body, ts: Number(m.ts) });
    }

    const newReqs = await sql`
      SELECT r.from_id, r.created_at, u.name
      FROM mob_requests r
      JOIN mob_users u ON u.id = r.from_id
      WHERE r.to_id = ${id} AND r.created_at > ${since}
    `;
    for (const r of newReqs) {
      events.push({ type: 'freq', from: r.from_id, name: r.name, ts: Number(r.created_at) });
    }

    const accepted = await sql`
      UPDATE mob_friends f
      SET notify_ok = FALSE
      FROM mob_users u
      WHERE f.user_id = ${id} AND f.notify_ok = TRUE AND u.id = f.friend_id
      RETURNING f.friend_id AS id, u.name
    `;
    for (const a of accepted) {
      events.push({ type: 'fok', id: a.id, name: a.name });
    }

    return jsonRes(200, { ts: now, events });
  }

  return errRes('Introuvable', 404);
}

// ---------- Local JSON + SSE fallback (dev without DATABASE_URL) ----------

let localDb = { users: {}, msgs: {} };
try {
  localDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch {}

let dirty = false;
function markDirty() {
  dirty = true;
}
if (!getDbUrl()) {
  const timer = setInterval(() => {
    if (dirty) {
      dirty = false;
      fs.writeFile(DB_FILE, JSON.stringify(localDb), () => {});
    }
  }, 2000);
  timer.unref?.();
}

const streams = {};
const isOnlineLocal = (id) => !!(streams[id] && streams[id].size);
const pushLocal = (id, ev) => {
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  (streams[id] || []).forEach((c) => c.send(line));
};
const pubLocal = (u) => ({ id: u.id, name: u.name });
function presenceLocal(u) {
  (u.friends || []).forEach((f) => pushLocal(f, { type: 'presence', id: u.id }));
}

async function handleLocal(request, url, p, id, tk, body) {
  const now = Date.now();

  if (p === '/api/register' && request.method === 'POST') {
    const name = String(body.name || 'Joueur').slice(0, 16);
    if (!ID_RE.test(id) || tk.length < 16) return errRes('ID ou jeton invalide');
    let u = localDb.users[id];
    if (u && u.token !== tk) return errRes('ID déjà utilisé', 403);
    if (!u) {
      u = localDb.users[id] = {
        id,
        token: tk,
        name,
        friends: [],
        inReq: [],
        outReq: [],
        seen: {},
        pts: 0,
        games: 0,
        wins: 0,
        lastSeen: now,
      };
    }
    u.name = name;
    u.lastSeen = now;
    markDirty();
    return jsonRes(200, { ok: 1 });
  }

  const me = localDb.users[id];
  if (!me || me.token !== tk) return errRes('Non connecté', 401);
  me.lastSeen = now;

  if (p === '/api/events') {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const send = (chunk) => {
          try {
            controller.enqueue(enc.encode(chunk));
          } catch {}
        };
        const client = {
          send,
          close: () => {
            try {
              controller.close();
            } catch {}
          },
        };
        send(': ok\n\n');
        (streams[id] = streams[id] || new Set()).add(client);
        presenceLocal(me);
        const hb = setInterval(() => send(': hb\n\n'), 25000);
        hb.unref?.();
        request.signal?.addEventListener('abort', () => {
          clearInterval(hb);
          streams[id]?.delete(client);
          presenceLocal(me);
          client.close();
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  }

  if (p === '/api/friends') {
    const f = me.friends.map((x) => localDb.users[x]).filter(Boolean);
    return jsonRes(200, {
      friends: f.map((x) => ({
        ...pubLocal(x),
        online: isOnlineLocal(x.id) || now - (x.lastSeen || 0) < ONLINE_TTL_MS,
        unread: (localDb.msgs[pairKey(id, x.id)] || []).filter(
          (m) => m.f === x.id && m.ts > (me.seen[x.id] || 0)
        ).length,
      })),
      inReq: me.inReq.map((x) => localDb.users[x]).filter(Boolean).map(pubLocal),
      outReq: me.outReq.map((x) => localDb.users[x]).filter(Boolean).map(pubLocal),
    });
  }

  if (p === '/api/friend/request' && request.method === 'POST') {
    const to = String(body.to || '').toUpperCase();
    const t = localDb.users[to];
    if (!t || to === id) return errRes('Joueur introuvable');
    if (me.friends.includes(to)) return errRes('Déjà ami');
    if (me.inReq.includes(to)) {
      me.inReq = me.inReq.filter((x) => x !== to);
      t.outReq = t.outReq.filter((x) => x !== id);
      me.friends.push(to);
      t.friends.push(id);
      markDirty();
      pushLocal(to, { type: 'fok', id, name: me.name });
      return jsonRes(200, { ok: 1 });
    }
    if (!me.outReq.includes(to)) {
      me.outReq.push(to);
      t.inReq.push(id);
      markDirty();
      pushLocal(to, { type: 'freq', from: id, name: me.name });
    }
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/friend/respond' && request.method === 'POST') {
    const from = String(body.from || '').toUpperCase();
    const t = localDb.users[from];
    if (!t || !me.inReq.includes(from)) return errRes('Demande introuvable');
    me.inReq = me.inReq.filter((x) => x !== from);
    t.outReq = t.outReq.filter((x) => x !== id);
    if (body.ok) {
      me.friends.push(from);
      t.friends.push(id);
      pushLocal(from, { type: 'fok', id, name: me.name });
    }
    markDirty();
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/msg' && request.method === 'POST') {
    const to = String(body.to || '').toUpperCase();
    const t = String(body.t || '').slice(0, 300).trim();
    if (!t || !me.friends.includes(to)) return errRes('Message impossible', 403);
    const k = pairKey(id, to);
    const l = (localDb.msgs[k] = localDb.msgs[k] || []);
    l.push({ f: id, t, ts: now });
    if (l.length > 200) l.shift();
    markDirty();
    pushLocal(to, { type: 'msg', from: id, name: me.name, t, ts: now });
    return jsonRes(200, { ok: 1, ts: now });
  }

  if (p === '/api/msgs') {
    const w = String(url.searchParams.get('with') || '').toUpperCase();
    if (!me.friends.includes(w)) return errRes('Pas ami', 403);
    me.seen[w] = now;
    markDirty();
    return jsonRes(200, { msgs: localDb.msgs[pairKey(id, w)] || [] });
  }

  if (p === '/api/score' && request.method === 'POST') {
    me.pts = clampScore(body.pts);
    me.games = clampScore(body.games);
    me.wins = clampScore(body.wins);
    markDirty();
    return jsonRes(200, { ok: 1 });
  }

  if (p === '/api/leaderboard') {
    const top = Object.values(localDb.users)
      .filter((u) => u.games > 0)
      .sort((a, b) => b.pts - a.pts || b.wins - a.wins)
      .slice(0, 50)
      .map((u) => ({ id: u.id, name: u.name, pts: u.pts, wins: u.wins, games: u.games }));
    return jsonRes(200, { top });
  }

  if (p === '/api/poll') {
    return jsonRes(200, { ts: now, events: [] });
  }

  return errRes('Introuvable', 404);
}

// ---------- Public entry point ----------

export async function handleApi(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url, 'http://localhost');
  const p = url.pathname;

  if (!p.startsWith('/api/')) {
    return errRes('Introuvable', 404);
  }

  if (p === '/api/ping') {
    const pollMode = Boolean(process.env.VERCEL || getDbUrl());
    return jsonRes(200, { ok: 1, mode: pollMode ? 'poll' : 'sse' });
  }

  try {
    const body = request.method === 'POST' ? await readJsonBody(request) : {};
    const id = String(request.headers.get('x-id') || url.searchParams.get('id') || '').toUpperCase();
    const tk = String(request.headers.get('x-token') || url.searchParams.get('token') || '');

    if (getDbUrl()) {
      return await handlePg(request, url, p, id, tk, body);
    }
    if (process.env.VERCEL) {
      return errRes('Base de données non configurée (ajoute Neon Postgres sur Vercel)', 503);
    }
    return await handleLocal(request, url, p, id, tk, body);
  } catch (err) {
    console.error('API error:', p, err);
    return errRes('Erreur serveur interne', 500);
  }
}
