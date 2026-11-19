import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';
import {
  HttpError, requireThat, initializeStore, token, digest, createRoom, getRoom, getState, changeRoom,
  applyPendingRound, removePendingRound, describeRoomChange, recordActivity, listActivity, listResults,
  getRecordedResult, correctResult, playerHistory, previewFairPairing, playerRoomActions,
  submitFeedback, listFeedback, changeFeedbackStatus
} from './store.mjs';

const roomPage = /^\/s\/[a-f0-9]{24}\/?$/;
const roomApi = /^\/api\/rooms\/([a-f0-9]{24})\/([a-z-]+)$/;
const retention = 7 * 24 * 60 * 60 * 1000;
const adminLifetime = 12 * 60 * 60;
const configuredAdminKey = key => typeof key === 'string' && (/^[0-9]{4}$/.test(key) || key.length >= 24);
const roomActions = new Set([...playerRoomActions, 'set-check-in', 'withdraw-player', 'remove-waiting',
  'add-court', 'rename', 'rename-room', 'advance', 'finish', 'close-court', 'reopen-court', 'end']);

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

function failure(error) {
  if (error instanceof HttpError) return json({ error: error.message }, error.status);
  console.error(error);
  return json({ error: '暫時無法處理，請稍後再試。' }, 500);
}

function cookie(request, name) {
  const value = request.headers.get('Cookie')?.split(';').map(item => item.trim())
    .find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value ?? '') ? value : null;
}

function setCookie(response, name, value, age, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  response.headers.append('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`);
  return response;
}

async function body(request) {
  requireThat(/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') ?? ''), 415, '請傳送 JSON。');
  const reader = request.body?.getReader();
  requireThat(reader, 400, '缺少請求內容。');
  const decoder = new TextDecoder();
  let text = '';
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 8192) {
      await reader.cancel();
      throw new HttpError(413, '操作內容過大。');
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    const parsed = JSON.parse(text + decoder.decode());
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error();
    return parsed;
  } catch { throw new HttpError(400, '資料格式錯誤。'); }
}

function sqlAdapter(storage) {
  return {
    exec: query => storage.sql.exec(query).toArray(),
    prepare: query => ({
      all: (...args) => storage.sql.exec(query, ...args).toArray(),
      get: (...args) => storage.sql.exec(query, ...args).toArray()[0],
      run: (...args) => {
        const result = storage.sql.exec(query, ...args);
        result.toArray();
        return { changes: result.rowsWritten };
      }
    })
  };
}

export class Team extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = sqlAdapter(ctx.storage);
    initializeStore(this.db);
  }

  identity(request) {
    const browserToken = cookie(request, 'badminton_player');
    const adminToken = cookie(request, 'badminton_admin');
    const profile = browserToken && this.db.prepare('SELECT * FROM profiles WHERE hash = ?').get(digest(browserToken));
    const key = this.env.ADMIN_KEY;
    const session = adminToken && this.db.prepare("SELECT value FROM settings WHERE key = 'admin-session-version'").get();
    const admin = configuredAdminKey(key) && session?.value === digest(key) &&
      Boolean(this.db.prepare('SELECT 1 FROM admin_sessions WHERE hash = ? AND expires > ?').get(digest(adminToken), Date.now()));
    return { browserToken, adminToken, profile, admin };
  }

  state(room, actor, origin) {
    return { ...getState(this.db, room, actor.profile, actor.admin), publicOrigin: origin };
  }

  notify(id, revision, ended = false) {
    for (const peer of this.ctx.getWebSockets(id)) {
      try {
        peer.send(JSON.stringify({ revision }));
        if (ended) peer.close(1000, 'Room ended');
      } catch { /* A disconnected browser can fetch the current revision when it returns. */ }
    }
  }

  webSocketClose(peer) {
    peer.close();
  }

  async setNextAlarm() {
    // Re-read inside the storage concurrency gate so overlapping requests cannot replace an
    // earlier deadline with a later one.
    await this.ctx.blockConcurrencyWhile(async () => {
      const due = this.db.prepare('SELECT MIN(due) AS at FROM pending_rounds').get().at;
      const ended = this.db.prepare('SELECT MIN(ended) AS at FROM rooms').get().at;
      const deadlines = [due, ended === null ? null : ended + retention].filter(Number.isFinite);
      if (deadlines.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, Math.min(...deadlines)));
      else await this.ctx.storage.deleteAlarm();
    });
  }

  finishDueRounds() {
    const db = this.db;
    for (const pending of db.prepare('SELECT * FROM pending_rounds WHERE due <= ? ORDER BY due,id').all(Date.now())) {
      let room;
      try {
        room = this.ctx.storage.transactionSync(() => {
          const before = getState(db, getRoom(db, pending.room), null, false);
          const { body: payload, profile } = applyPendingRound(db, pending);
          const current = getRoom(db, pending.room);
          const after = getState(db, current, null, false);
          recordActivity(db, 'player-advance', { room: pending.room, actor: { profile },
            detail: describeRoomChange('player-advance', payload, before, after) });
          return current;
        });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        room = this.ctx.storage.transactionSync(() => {
          removePendingRound(db, pending);
          const profile = db.prepare('SELECT id,name FROM profiles WHERE id = ?').get(pending.actor);
          recordActivity(db, 'player-advance', { room: pending.room, actor: { profile }, success: false, detail: error.message });
          return getRoom(db, pending.room);
        });
      }
      this.notify(room.id, room.revision, Boolean(room.ended));
    }
  }

  purge(id) {
    const db = this.db;
    db.prepare('DELETE FROM match_players WHERE match_id IN (SELECT id FROM matches WHERE room = ?)').run(id);
    for (const table of ['matches', 'room_messages', 'pending_rounds', 'slots', 'activity', 'players', 'courts']) {
      db.prepare(`DELETE FROM ${table} WHERE room = ?`).run(id);
    }
    db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    db.exec('DELETE FROM member_details WHERE NOT EXISTS (SELECT 1 FROM players WHERE id = member_details.player)');
    db.exec('DELETE FROM profiles WHERE NOT EXISTS (SELECT 1 FROM players WHERE id = profiles.id)');
  }

  async alarm() {
    this.finishDueRounds();
    const expired = this.db.prepare('SELECT id FROM rooms WHERE ended <= ?').all(Date.now() - retention);
    for (const { id } of expired) this.ctx.storage.transactionSync(() => this.purge(id));
    await this.setNextAlarm();
  }

  login(request, url, payload) {
    const key = this.env.ADMIN_KEY;
    requireThat(configuredAdminKey(key), 503, '請先在 Cloudflare 設定管理 PIN 或管理密鑰。');
    const password = typeof payload.password === 'string' ? payload.password : '';
    const expected = digest(key);
    const adminToken = token();
    const outcome = this.ctx.storage.transactionSync(() => {
      const db = this.db;
      const now = Date.now();
      const address = digest(request.headers.get('CF-Connecting-IP') ?? 'unknown');
      const keyVersion = expected.slice(0, 16);
      const scopes = [
        { name: keyVersion + ':address:' + address, max: 5, window: 15 * 60_000 },
        { name: keyVersion + ':team', max: 10, window: 30 * 60_000 }
      ];
      db.prepare('DELETE FROM login_failures WHERE expires <= ?').run(now);
      const find = db.prepare('SELECT count,expires FROM login_failures WHERE scope=?');
      const blocked = scopes.some(scope => (find.get(scope.name)?.count ?? 0) >= scope.max);
      if (blocked) return 429;
      if (!timingSafeEqual(Buffer.from(digest(password)), Buffer.from(expected))) {
        const count = db.prepare(`INSERT INTO login_failures VALUES (?, 1, ?)
          ON CONFLICT(scope) DO UPDATE SET count=count+1`);
        for (const scope of scopes) count.run(scope.name, now + scope.window);
        return 403;
      }
      const previous = db.prepare("SELECT value FROM settings WHERE key = 'admin-session-version'").get();
      if (previous?.value !== expected) db.exec('DELETE FROM admin_sessions');
      db.prepare("INSERT OR REPLACE INTO settings VALUES ('admin-session-version', ?)").run(expected);
      db.prepare('DELETE FROM admin_sessions WHERE expires <= ?').run(now);
      db.prepare('INSERT INTO admin_sessions VALUES (?, ?)').run(digest(adminToken), now + adminLifetime * 1000);
      return 200;
    });
    if (outcome === 429) return json({ error: '登入嘗試過多，請稍後再試。' }, outcome);
    if (outcome === 403) return json({ error: '管理密鑰錯誤。' }, outcome);
    return setCookie(json({ admin: true }), 'badminton_admin', adminToken, adminLifetime, url);
  }

  archive(room) {
    const db = this.db;
    return {
      version: 1, id: room.id, name: room.name, created: room.created, ended: room.ended,
      players: db.prepare(`SELECT p.id,p.name,p.level,p.games,profiles.avatar,p.withdrawn
        FROM players p JOIN profiles ON profiles.id=p.id WHERE p.room=? AND (p.withdrawn=0 OR p.games>0)`).all(room.id),
      matches: db.prepare(`SELECT m.id,m.finished,m.winner,c.name AS court
        FROM matches m JOIN courts c ON c.room=m.room AND c.id=m.court WHERE m.room=? ORDER BY m.id`).all(room.id),
      participants: db.prepare(`SELECT mp.match_id AS matchId,mp.player,mp.team
        FROM match_players mp JOIN matches m ON m.id=mp.match_id WHERE m.room=? ORDER BY mp.match_id`).all(room.id),
      activity: db.prepare(`SELECT id,time,action,actor_role AS role,actor_name AS name,detail,success
        FROM activity WHERE room=? ORDER BY id`).all(room.id)
    };
  }

  async fetch(request) {
    try { return await this.route(request); }
    catch (error) { return failure(error); }
  }

  async route(request) {
    const db = this.db;
    const url = new URL(request.url);
    const path = url.pathname;
    const read = request.method === 'GET';
    requireThat(read || request.method === 'POST', 405, '不支援此請求。');
    if (!read) requireThat(request.headers.get('Origin') === url.origin, 403, '請從球局網頁操作。');
    const payload = read ? null : await body(request);
    this.finishDueRounds();
    const actor = this.identity(request);

    if (path === '/api/active' && read) return json(db.prepare('SELECT id FROM rooms WHERE ended IS NULL').get() ?? {});
    if (path === '/api/qr' && read) return this.qr(url.origin + '/');
    if (path === '/api/feedback' && !read) {
      const source = digest(request.headers.get('CF-Connecting-IP') ?? 'unknown');
      return json(this.ctx.storage.transactionSync(() => submitFeedback(db, payload, source)), 201);
    }
    if (path === '/api/admin/status' && read) return json({ admin: actor.admin, publicOrigin: url.origin, hasPlayer: Boolean(actor.profile) });
    if (path === '/api/admin/login' && !read) return this.login(request, url, payload);
    if (path === '/api/admin/logout' && !read) {
      if (actor.adminToken) db.prepare('DELETE FROM admin_sessions WHERE hash = ?').run(digest(actor.adminToken));
      return setCookie(json({ admin: false }), 'badminton_admin', '', 0, url);
    }
    if (path === '/api/me/history' && read) {
      requireThat(actor.profile, 403, '請先完成一次報到。');
      return json(playerHistory(db, actor.profile.id));
    }
    if (path.startsWith('/api/admin/') || path === '/api/rooms') {
      requireThat(actor.admin, 403, '請先用管理員身分登入。');
      if (path === '/api/rooms' && !read) {
        const id = this.ctx.storage.transactionSync(() => {
          const id = createRoom(db, payload);
          recordActivity(db, 'create-room', { room: id, actor, detail: `球局：${getRoom(db, id).name}` });
          return id;
        });
        return json({ id }, 201);
      }
      if (path === '/api/admin/archives' && read) {
        return json(db.prepare('SELECT id,name,created,ended FROM rooms WHERE ended IS NOT NULL ORDER BY ended DESC').all());
      }
      if (path === '/api/admin/feedback' && read) {
        const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
        requireThat(before === null || (Number.isSafeInteger(before) && before > 0), 400, '回報頁碼無效。');
        return json(listFeedback(db, url.searchParams.get('status') ?? 'new', before));
      }
      const feedbackId = Number(path.match(/^\/api\/admin\/feedback\/([1-9]\d*)$/)?.[1]);
      if (!read && Number.isSafeInteger(feedbackId)) return json(changeFeedbackStatus(db, feedbackId, payload.status));
      if (read && ['/api/admin/results', '/api/admin/activity'].includes(path)) {
        const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
        requireThat(before === null || (Number.isSafeInteger(before) && before > 0), 400, '紀錄頁碼無效。');
        return json(path.endsWith('/results') ? listResults(db, before) : listActivity(db, before));
      }
      const resultId = Number(path.match(/^\/api\/admin\/results\/([1-9]\d*)$/)?.[1]);
      if (Number.isSafeInteger(resultId)) return json(read ? getRecordedResult(db, resultId) :
        this.ctx.storage.transactionSync(() => correctResult(db, resultId, payload, actor)));
    }

    const [, id, action] = path.match(roomApi) ?? [];
    requireThat(id, 404, '找不到網頁或操作。');
    const room = getRoom(db, id);
    if (read) {
      if (action === 'state') {
        const response = json(this.state(room, actor, url.origin));
        return actor.browserToken ? response : setCookie(response, 'badminton_player', token(), 400 * 86400, url);
      }
      if (action === 'qr') return this.qr(`${url.origin}/s/${id}`);
      if (action === 'live') {
        requireThat(!room.ended, 409, '球局已結束。');
        requireThat(request.headers.get('Origin') === url.origin && request.headers.get('Upgrade')?.toLowerCase() === 'websocket',
          403, '請從球局網頁連線。');
        requireThat(this.ctx.getWebSockets(id).length < 256, 503, '即時連線暫時額滿。');
        const [client, peer] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(peer, [id]);
        peer.send(JSON.stringify({ revision: room.revision }));
        return new Response(null, { status: 101, webSocket: client });
      }
      if (action === 'fair-pairing') {
        requireThat(actor.admin, 403, '請先用管理員身分登入。');
        return json(previewFairPairing(db, room, Number(url.searchParams.get('court'))));
      }
      if (action === 'archive') {
        requireThat(actor.admin, 403, '請先用管理員身分登入。');
        requireThat(room.ended, 409, '請先結束球局。');
        return json(this.archive(room));
      }
      throw new HttpError(404, '找不到這個操作。');
    }
    requireThat(roomActions.has(action), 404, '找不到這個操作。');
    if (action === 'check-in') requireThat(actor.browserToken, 403, '請重新整理或允許 Cookie 後再報到。');
    const state = this.ctx.storage.transactionSync(() => {
      const before = this.state(room, actor, url.origin);
      const detail = changeRoom(db, room, action, payload, actor.profile, actor.browserToken, actor.admin);
      const updated = this.identity(request);
      const after = this.state(getRoom(db, id), updated, url.origin);
      const queued = action === 'player-advance' && Boolean(detail);
      const adminAction = actor.admin && (!playerRoomActions.has(action) ||
        ['delete-message', 'cancel-player-advance'].includes(action));
      recordActivity(db, queued ? 'queue-player-advance' : action, { room: id,
        actor: { ...updated, admin: adminAction }, detail: detail ?? describeRoomChange(action, payload, before, after) });
      return after;
    });
    if (['player-advance', 'cancel-player-advance', 'end'].includes(action)) await this.setNextAlarm();
    this.notify(id, state.revision, state.status === 'ended');
    return json(state);
  }

  async qr(address) {
    const image = await QRCode.toString(address, { type: 'svg', width: 320, margin: 4, errorCorrectionLevel: 'M' });
    return new Response(image, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff' } });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const team = env.TEAM.getByName('team');
    if (path.startsWith('/api/')) {
      if (path === '/api/active') return json({ error: '找不到操作。' }, 404);
      return team.fetch(request);
    }
    if (request.method === 'GET' && (path === '/' || roomPage.test(path))) {
      if (path === '/' && !url.searchParams.has('home')) {
        const active = await team.fetch(new URL('/api/active', url)).then(response => response.json());
        if (active.id) return new Response(null, {
          status: 302, headers: { Location: '/s/' + active.id, 'Cache-Control': 'no-store' }
        });
      }
      const html = await env.ASSETS.fetch(new URL('/index.html', url));
      return new Response(html.body, { status: html.status, headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self' wss: ws:; script-src 'self'; script-src-attr 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      } });
    }
    return env.ASSETS.fetch(request);
  }
};
