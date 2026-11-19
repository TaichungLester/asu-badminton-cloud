import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto';

export const levels = ['Lv.1 初學', 'Lv.3 基礎', 'Lv.5 中級', 'Lv.7 高階', 'Lv.9 專業'];
export const playerRoomActions = new Set(['check-in', 'nickname', 'withdraw-self', 'join', 'random-join', 'leave', 'post-message', 'delete-message', 'player-advance', 'cancel-player-advance']);
export const token = () => randomBytes(32).toString('base64url');
export const digest = (secret) => createHash('sha256').update(secret).digest('hex');
const avatarCount = 64;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireThat(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}

export function initializeStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS login_failures (
      scope TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS login_failures_expiry ON login_failures (expires);
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('problem','suggestion')),
      body TEXT NOT NULL, created INTEGER NOT NULL, source TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','review','done'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS feedback_source_created ON feedback (source,created);
    CREATE INDEX IF NOT EXISTS feedback_created ON feedback (created);
    CREATE INDEX IF NOT EXISTS feedback_status_id ON feedback (status,id DESC);
    CREATE TABLE IF NOT EXISTS admin_sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, max_players INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '今日球局',
      revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, ended INTEGER,
      checkin_closed INTEGER NOT NULL DEFAULT 0 CHECK(checkin_closed IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_room ON rooms ((1)) WHERE ended IS NULL;
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, level TEXT NOT NULL,
      elo REAL NOT NULL DEFAULT 1500, rated INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0, played INTEGER NOT NULL DEFAULT 0,
      avatar INTEGER NOT NULL DEFAULT 0 CHECK(avatar >= 0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS players (
      room TEXT NOT NULL REFERENCES rooms(id), id TEXT NOT NULL REFERENCES profiles(id),
      name TEXT NOT NULL, level TEXT NOT NULL, games INTEGER NOT NULL DEFAULT 0,
      withdrawn INTEGER NOT NULL DEFAULT 0 CHECK(withdrawn IN (0,1)), ready_since INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(room, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS member_details (
      id TEXT PRIMARY KEY REFERENCES profiles(id), last_seen INTEGER,
      contact TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      invite INTEGER NOT NULL DEFAULT 0 CHECK(invite IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS courts (
      room TEXT NOT NULL REFERENCES rooms(id), id INTEGER NOT NULL, name TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0 CHECK(closed IN (0,1)), team_a TEXT,
      PRIMARY KEY(room, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slots (
      room TEXT NOT NULL, court INTEGER NOT NULL, player TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('waiting', 'playing')),
      position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 4),
      PRIMARY KEY(room, court, kind, position), UNIQUE(room, player, kind),
      FOREIGN KEY(room, court) REFERENCES courts(room, id),
      FOREIGN KEY(room, player) REFERENCES players(room, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pending_rounds (
      room TEXT NOT NULL, court INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, actor TEXT NOT NULL REFERENCES profiles(id),
      due INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(room, court),
      FOREIGN KEY(room, court) REFERENCES courts(room, id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_rounds_due ON pending_rounds (due);
    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY, room TEXT NOT NULL, court INTEGER NOT NULL, generation INTEGER NOT NULL,
      finished INTEGER NOT NULL, winner TEXT CHECK(winner IN ('A', 'B')), result_version INTEGER NOT NULL DEFAULT 0,
      UNIQUE(room, court, generation), FOREIGN KEY(room, court) REFERENCES courts(room, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS match_players (
      match_id INTEGER NOT NULL REFERENCES matches(id), player TEXT NOT NULL REFERENCES profiles(id),
      team TEXT CHECK(team IN ('A', 'B')), rating_delta REAL,
      PRIMARY KEY(match_id, player)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS match_players_history ON match_players (player, match_id DESC);
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY, time INTEGER NOT NULL, room TEXT, action TEXT NOT NULL,
      actor_role TEXT NOT NULL, actor_name TEXT NOT NULL, actor_key TEXT, detail TEXT NOT NULL,
      success INTEGER NOT NULL CHECK(success IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS room_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, player TEXT NOT NULL,
      name TEXT NOT NULL, avatar INTEGER NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL,
      FOREIGN KEY(room, player) REFERENCES players(room, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS room_messages_recent ON room_messages (room, id DESC);
`);
}

export function recordActivity(db, action, { room = null, actor = {}, detail = '', success = true } = {}) {
  db.prepare('INSERT INTO activity (time,room,action,actor_role,actor_name,actor_key,detail,success) VALUES (?,?,?,?,?,?,?,?)')
    .run(Date.now(), room, action, actor.admin ? 'admin' : 'player',
      actor.profile?.name ?? '', actor.admin && actor.adminToken ? digest(actor.adminToken).slice(0, 10) : actor.profile?.id ?? null,
      detail, Number(success));
}

export function submitFeedback(db, payload, source, now = Date.now()) {
  requireThat(['problem','suggestion'].includes(payload.kind), 400, '請選擇回報類型。');
  const message = typeof payload.message === 'string' ? payload.message.replace(/\r\n?/g, '\n').trim() : '';
  requireThat(message.length >= 5 && message.length <= 1200 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(message),
    400, '內容須為 5–1200 字，請移除控制字元。');
  requireThat(db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE source = ? AND created > ?')
    .get(source, now - 60 * 60_000).n < 5 &&
    db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE created > ?').get(now - 60 * 60_000).n < 100,
    429, '回報次數過多，請稍後再試。');
  return db.prepare('INSERT INTO feedback (kind,body,created,source) VALUES (?,?,?,?) RETURNING id')
    .get(payload.kind, message, now, source);
}

export function listFeedback(db, status, before) {
  requireThat(['new','review','done'].includes(status), 400, '回報狀態無效。');
  const rows = db.prepare(`SELECT id,kind,body,created,status FROM feedback WHERE status=? AND id < ?
    ORDER BY id DESC LIMIT 21`).all(status, before ?? Number.MAX_SAFE_INTEGER);
  return { rows: rows.slice(0,20), next: rows.length > 20 ? rows[19].id : null };
}

export function changeFeedbackStatus(db, id, status) {
  requireThat(['new','review','done'].includes(status), 400, '回報狀態無效。');
  const row = db.prepare('UPDATE feedback SET status=? WHERE id=? RETURNING id,status').get(status, id);
  requireThat(row, 404, '找不到這筆回報。');
  return row;
}

export function listActivity(db, before) {
  const rows = db.prepare(`SELECT * FROM activity WHERE id < ? ORDER BY id DESC LIMIT 51`)
    .all(before ?? Number.MAX_SAFE_INTEGER);
  return { rows: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null };
}

export function describeRoomChange(action, body, before, after) {
  const players = new Map([...before.players, ...after.players].map(player => [player.id, player.name]));
  const courtName = id => (after.courts.find(court => court.id === id) ?? before.courts.find(court => court.id === id))?.name;
  const details = [];
  if (action === 'rename-room') details.push(`${before.name} → ${after.name}`);
  if (['withdraw-player', 'remove-waiting'].includes(action) && players.has(body.player)) details.push(`球友：${players.get(body.player)}`);
  if (['join', 'leave', 'remove-waiting', 'rename', 'advance', 'player-advance', 'finish', 'close-court', 'reopen-court'].includes(action) && courtName(body.court)) {
    details.push(`場地：${courtName(body.court)}`);
  }
  if (action === 'set-check-in') details.push(body.open ? '已重新開放報到' : '已截止報到');
  if (action === 'nickname') {
    const former = before.players.find(player => player.id === after.me);
    const current = after.players.find(player => player.id === after.me);
    if (former && current) details.push(`${former.name}（${former.level}）→ ${current.name}（${current.level}）`);
    if (former && current && former.avatar !== current.avatar) details.push(`頭貼 ${former.avatar + 1} → ${current.avatar + 1}`);
  }
  const names = ids => ids.map(id => players.get(id) ?? '未知球友').join('、') || '空';
  if (action === 'player-advance') {
    const former = before.courts.find(court => court.id === body.court);
    const next = after.courts.find(court => court.id === body.court);
    details.push(former.playing.length ? (body.winner ? `勝方：${body.winner} 隊` : '只計場次') : '從候場開始下一場');
    if (!next.playing.length) details.push('保留候場名單');
  }
  if (body.result && (['advance', 'finish'].includes(action) || (action === 'close-court' && body.complete))) {
    const playing = before.courts.find(court => court.id === body.court).playing;
    const teamA = body.result.teamA;
    details.push(`A 隊：${names(teamA)}；B 隊：${names(playing.filter(id => !teamA.includes(id)))}；勝方：${body.result.winner} 隊`);
  }
  if (action === 'advance' && body.pairing) {
    const { source, players, mode } = body.pairing;
    details.push(`${mode === 'fair' ? '公平' : '隨機'}配對（${source === 'idle' ? '休息區' : '本場候場'}）：A 隊 ${names(players.slice(0, 2))}；B 隊 ${names(players.slice(2))}`);
  }
  const oldCourts = new Map(before.courts.map(court => [court.id, court]));
  for (const court of after.courts) {
    const old = oldCourts.get(court.id);
    if (!old) { details.push(`新增 ${court.name}`); continue; }
    if (old.name !== court.name) details.push(`${old.name} → ${court.name}`);
    for (const [key, label] of [['playing', '上場'], ['waiting', '候場']]) {
      if (JSON.stringify(old[key]) !== JSON.stringify(court[key])) {
        details.push(`${court.name} ${label}：${names(old[key])} → ${names(court[key])}`);
      }
    }
  }
  return details.join('\n');
}

export function createRoom(db, body) {
  const { courtCount, maxPlayers, courtNames = [] } = body;
  requireThat(Number.isInteger(courtCount) && courtCount >= 1 && courtCount <= 10 &&
    Number.isInteger(maxPlayers) && maxPlayers >= 4 && maxPlayers <= 100, 400, '場地須為 1–10 面，人數須為 4–100 人。');
  requireThat(Array.isArray(courtNames) && courtNames.length <= courtCount, 400, '場地名稱數量超過場地數。');
  requireThat(!db.prepare('SELECT 1 FROM rooms WHERE ended IS NULL').get(), 409, '請先結束進行中的球局。');
  const id = randomBytes(12).toString('hex');
  db.prepare('INSERT INTO rooms (id,max_players,created,name) VALUES (?,?,?,?)')
    .run(id, maxPlayers, Date.now(), roomName(body.name ?? ''));
  const insert = db.prepare('INSERT INTO courts (room,id,name) VALUES (?,?,?)');
  for (let i = 1; i <= courtCount; i++) insert.run(id, i, courtName(courtNames[i - 1], i));
  return id;
}

export function getRoom(db, id) {
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  requireThat(room, 404, '找不到這個球局，請確認球局連結。');
  return room;
}

export function getState(db, room, profile, admin) {
  const players = room.ended && !admin ? [] :
    db.prepare(`SELECT p.id,p.name,p.level,p.games AS gamesPlayed,profiles.avatar
      FROM players p JOIN profiles ON profiles.id = p.id
      WHERE p.room = ? AND p.withdrawn = 0 ORDER BY p.rowid`).all(room.id);
  const slots = db.prepare('SELECT court,kind,player FROM slots WHERE room = ? ORDER BY position').all(room.id);
  const pending = new Map(room.ended ? [] : db.prepare('SELECT court,id,actor,due FROM pending_rounds WHERE room = ?').all(room.id)
    .map(({ court, id, actor, due }) => [court, { id, due, canCancel: admin || actor === profile?.id }]));
  const courts = db.prepare('SELECT id,name,generation,closed,team_a FROM courts WHERE room = ? ORDER BY id').all(room.id).map(({ team_a, ...court }) => ({
    ...court,
    closed: Boolean(court.closed),
    teamA: team_a ? JSON.parse(team_a) : null,
    ...(pending.has(court.id) ? { pendingRound: pending.get(court.id) } : {}),
    playing: slots.filter(slot => slot.court === court.id && slot.kind === 'playing').map(slot => slot.player),
    waiting: slots.filter(slot => slot.court === court.id && slot.kind === 'waiting').map(slot => slot.player)
  }));
  const messages = room.ended ? [] : db.prepare(`SELECT id, player, name, avatar, text, created
    FROM room_messages WHERE room = ? ORDER BY id DESC LIMIT 50`).all(room.id)
    .map(({ player, ...message }) => ({ ...message, canDelete: admin || player === profile?.id }));
  return {
    id: room.id, name: room.name, status: room.ended ? 'ended' : 'open', revision: room.revision, maxPlayers: room.max_players,
    checkInOpen: !room.ended && !room.checkin_closed,
    players, courts, messages, admin, serverTime: Date.now(), me: players.find(player => player.id === profile?.id)?.id ?? null,
    profile: profile ? { name: profile.name, level: profile.level, avatar: profile.avatar } : null
  };
}

function label(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  requireThat(name.length >= 1 && name.length <= 32 && !/[\p{Cc}\p{Cf}]/u.test(name), 400, '名稱須為 1–32 字，請移除控制字元。');
  return name;
}

function courtName(value, id) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) return `場地 ${id}`;
  return label(value);
}

function roomName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : null;
  requireThat(name !== null && name.length <= 32, 400, '球局名稱最多 32 個字。');
  return name || '今日球局';
}

function avatarIndex(value, previous) {
  if (value === undefined) return previous ?? randomInt(avatarCount);
  requireThat(Number.isInteger(value) && value >= 0 && value < avatarCount, 400, '請選擇提供的像素頭貼。');
  return value;
}

function checkIn(db, room, profile, body, browserToken) {
  const existing = profile && db.prepare('SELECT withdrawn FROM players WHERE room = ? AND id = ?').get(room.id, profile.id);
  if (existing && !existing.withdrawn) return;
  requireThat(!room.checkin_closed, 409, '本球局已截止報到。');
  requireThat(db.prepare('SELECT COUNT(*) AS count FROM players WHERE room = ? AND withdrawn = 0').get(room.id).count <
    room.max_players, 409, '報到人數已達上限。');
  const name = label(body.name);
  const avatar = avatarIndex(body.avatar, profile?.avatar);
  requireThat(levels.includes(body.level), 400, '請選擇羽球程度。');
  const id = profile?.id ?? randomUUID();
  if (profile) {
    db.prepare('UPDATE profiles SET name = ?, level = ?, avatar = ? WHERE id = ?').run(name, body.level, avatar, id);
  } else {
    db.prepare('INSERT INTO profiles (id,hash,name,level,avatar) VALUES (?,?,?,?,?)').run(id, digest(browserToken), name, body.level, avatar);
  }
  db.prepare(`INSERT INTO players (room,id,name,level,ready_since) VALUES (?,?,?,?,?)
    ON CONFLICT(room,id) DO UPDATE SET name=excluded.name, level=excluded.level, withdrawn=0, ready_since=excluded.ready_since`)
    .run(room.id, id, name, body.level, Date.now());
  db.prepare(`INSERT INTO member_details(id,last_seen) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen`).run(id, Date.now());
}

function withdrawPlayer(db, room, id) {
  requireThat(typeof id === 'string', 400, '請選擇要取消報到的球友。');
  const update = db.prepare('UPDATE players SET withdrawn = 1 WHERE room = ? AND id = ? AND withdrawn = 0').run(room.id, id);
  requireThat(update.changes, 409, '該球友已退出報到。');
  db.prepare(`UPDATE courts SET generation = generation + 1, team_a = NULL WHERE room = ? AND id IN (
    SELECT court FROM slots WHERE room = ? AND player = ? AND kind = 'playing'
  )`).run(room.id, room.id, id);
  db.prepare('DELETE FROM slots WHERE room = ? AND player = ?').run(room.id, id);
}

const attended = '(a.withdrawn = 0 OR a.games > 0)';

export function listMembers(db) {
  return db.prepare(`SELECT p.id, p.name, p.level, ROUND(p.elo) AS elo, p.rated, p.wins, p.played,
      COUNT(a.room) AS attendance, MAX(r.created) AS lastSeen,
      COALESCE(m.contact,'') AS contact, COALESCE(m.notes,'') AS notes, COALESCE(m.invite,0) AS invite
    FROM profiles p LEFT JOIN member_details m ON m.id=p.id
    LEFT JOIN players a ON a.id=p.id AND ${attended} LEFT JOIN rooms r ON r.id=a.room
    GROUP BY p.id
    ORDER BY (p.rated >= 5) DESC, (p.rated > 0) DESC, p.elo DESC, p.rated DESC, p.name`).all();
}

export function editMember(db, id, body) {
  requireThat(db.prepare('SELECT 1 FROM profiles WHERE id=?').get(id), 404, '找不到這位球友。');
  const { contact, notes, invite } = body;
  requireThat(typeof contact === 'string' && contact.length <= 160 &&
    typeof notes === 'string' && notes.length <= 600 && typeof invite === 'boolean',
    400, '聯絡方式限 160 字，備註限 600 字。');
  db.prepare(`INSERT INTO member_details (id,contact,notes,invite) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET contact=excluded.contact, notes=excluded.notes, invite=excluded.invite`)
    .run(id, contact.trim(), notes.trim(), Number(invite));
}

function deleteWaitingSlot(db, roomId, courtId, playerId) {
  return db.prepare("DELETE FROM slots WHERE room = ? AND court = ? AND player = ? AND kind = 'waiting'")
    .run(roomId, courtId, playerId).changes;
}

function requireCheckedIn(db, room, profile) {
  const player = profile && db.prepare('SELECT name FROM players WHERE room = ? AND id = ? AND withdrawn = 0').get(room.id, profile.id);
  requireThat(player, 403, '請先完成這一局的報到。');
  return player;
}

function postMessage(db, room, profile, value) {
  const { name } = requireCheckedIn(db, room, profile);
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  requireThat(text.length >= 1 && text.length <= 280 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text),
    400, '留言須為 1–280 字，請移除控制字元。');
  const { id } = db.prepare('INSERT INTO room_messages (room,player,name,avatar,text,created) VALUES (?,?,?,?,?,?) RETURNING id')
    .get(room.id, profile.id, name, profile.avatar, text, Date.now());
  return `留言 #${id}\n${text}`;
}

function deleteMessage(db, room, profile, admin, id) {
  requireThat(Number.isSafeInteger(id) && id > 0, 400, '請選擇要刪除的留言。');
  const message = db.prepare('SELECT player,name,text FROM room_messages WHERE room = ? AND id = ?').get(room.id, id);
  requireThat(message, 404, '這則留言已經移除。');
  requireThat(admin || message.player === profile?.id, 403, '只能刪除自己的留言。');
  db.prepare('DELETE FROM room_messages WHERE room = ? AND id = ?').run(room.id, id);
  return `留言 #${id} · ${message.name}\n${message.text}`;
}

function changeQueue(db, room, court, profile, joining) {
  requireCheckedIn(db, room, profile);
  if (!joining) {
    deleteWaitingSlot(db, room.id, court.id, profile.id);
    return;
  }
  requireThat(!court.closed, 409, '此場地已關閉，請選擇其他場地。');
  const current = db.prepare("SELECT court FROM slots WHERE room = ? AND player = ? AND kind = 'waiting'").get(room.id, profile.id);
  if (current?.court === court.id) return;
  requireThat(!current, 409, '你已經排在其他場地。');
  const waiting = db.prepare("SELECT player FROM slots WHERE room = ? AND court = ? AND kind = 'waiting' ORDER BY position").all(room.id, court.id);
  requireThat(waiting.length < 4, 409, '待上場名單已滿（4 人）。');
  db.prepare("DELETE FROM slots WHERE room = ? AND court = ? AND kind = 'waiting'").run(room.id, court.id);
  const insert = db.prepare("INSERT INTO slots VALUES (?,?,?,'waiting',?)");
  waiting.forEach(({ player }, index) => insert.run(room.id, court.id, player, index + 1));
  insert.run(room.id, court.id, profile.id, waiting.length + 1);
}

function joinRandomCourt(db, room, profile) {
  requireCheckedIn(db, room, profile);
  const slots = db.prepare('SELECT court,kind FROM slots WHERE room = ? AND player = ?').all(room.id, profile.id);
  requireThat(!slots.some(slot => slot.kind === 'waiting'), 409, '你已經在候場，請先退出再抽。');
  const playing = slots.find(slot => slot.kind === 'playing')?.court ?? 0;
  const available = db.prepare(`SELECT c.id, c.closed FROM courts c
    WHERE c.room = ? AND c.closed = 0 AND c.id <> ? AND (
      SELECT COUNT(*) FROM slots s WHERE s.room = c.room AND s.court = c.id AND s.kind = 'waiting'
    ) < 4`).all(room.id, playing);
  requireThat(available.length, 409, '目前沒有可排隊的場地。');
  changeQueue(db, room, available[randomInt(available.length)], profile, true);
}

function ratingDelta(players, teamOf, rating, winner) {
  const difference = players.reduce((sum, id) => sum + (teamOf(id) === 'B' ? 1 : -1) * rating.get(id).elo, 0) / 2;
  const expectedA = 1 / (1 + 10 ** (difference / 400));
  return 24 * ((winner === 'A' ? 1 : 0) - expectedA);
}

export function listResults(db, before) {
  const rows = db.prepare(`SELECT m.id,m.room,m.finished,m.winner,m.result_version AS version,r.name AS roomName,c.name AS courtName
    FROM matches m JOIN rooms r ON r.id = m.room JOIN courts c ON c.room = m.room AND c.id = m.court
    WHERE m.winner IS NOT NULL AND m.id < ? ORDER BY m.id DESC LIMIT 31`).all(before ?? Number.MAX_SAFE_INTEGER);
  const team = db.prepare(`SELECT p.name,mp.team FROM match_players mp JOIN players p ON p.room = ? AND p.id = mp.player
    WHERE mp.match_id = ? ORDER BY mp.player`);
  const results = rows.slice(0, 30).map(row => {
    const members = team.all(row.room, row.id);
    return { ...row, teamA: members.filter(player => player.team === 'A').map(player => player.name),
      teamB: members.filter(player => player.team === 'B').map(player => player.name) };
  });
  return { rows: results, next: rows.length > 30 ? results.at(-1).id : null };
}

export function getRecordedResult(db, id) {
  const match = db.prepare('SELECT room,winner,result_version AS version FROM matches WHERE id = ? AND winner IS NOT NULL').get(id);
  requireThat(match, 404, '找不到已登記勝負的場次。');
  return match;
}

export function correctResult(db, id, body, actor) {
  const { winner, version } = body;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  requireThat(['A', 'B'].includes(winner), 400, '請選擇新的勝方。');
  requireThat(reason.length >= 1 && reason.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(reason), 400, '請填寫 1–160 字的更正原因。');
  const match = getRecordedResult(db, id);
  requireThat(version === match.version, 409, '這場勝負已更新，請核對最新結果。');
  requireThat(winner !== match.winner, 400, '請選擇新的勝方。');

  // Undo the rated suffix, then apply it in its original order with the new winner.
  const entries = db.prepare(`SELECT m.id, m.winner, mp.player, mp.team, mp.rating_delta
    FROM matches m JOIN match_players mp ON mp.match_id = m.id
    WHERE m.id >= ? AND m.winner IS NOT NULL ORDER BY m.id, mp.player`).all(id);
  const subtract = db.prepare('UPDATE profiles SET elo = elo - ?, wins = wins - ? WHERE id = ?');
  const rounds = new Map();
  for (const entry of entries) {
    requireThat(Number.isFinite(entry.rating_delta) && ['A', 'B'].includes(entry.team), 422, '歷史分數資料不完整，請先檢查戰績。');
    subtract.run(entry.rating_delta, Number(entry.team === entry.winner), entry.player);
    if (!rounds.has(entry.id)) rounds.set(entry.id, []);
    rounds.get(entry.id).push(entry);
  }
  const expectedRounds = db.prepare('SELECT COUNT(*) AS count FROM matches WHERE id >= ? AND winner IS NOT NULL').get(id).count;
  requireThat(rounds.size === expectedRounds && [...rounds.values()].every(round =>
    round.length === 4 && round.filter(entry => entry.team === 'A').length === 2),
  422, '歷史分隊資料不完整，請先檢查戰績。');
  db.prepare('UPDATE matches SET winner = ?, result_version = result_version + 1 WHERE id = ?').run(winner, id);
  const rating = db.prepare('SELECT elo FROM profiles WHERE id = ?');
  const update = db.prepare('UPDATE profiles SET elo = elo + ?, wins = wins + ? WHERE id = ?');
  const updateMatch = db.prepare('UPDATE match_players SET rating_delta = ? WHERE match_id = ? AND player = ?');
  for (const [matchId, players] of rounds) {
    const teams = new Map(players.map(player => [player.player, player.team]));
    const winningTeam = matchId === id ? winner : players[0].winner;
    const delta = ratingDelta([...teams.keys()], player => teams.get(player), rating, winningTeam);
    for (const player of players) {
      const change = player.team === 'A' ? delta : -delta;
      update.run(change, Number(player.team === winningTeam), player.player);
      updateMatch.run(change, matchId, player.player);
    }
  }
  recordActivity(db, 'correct-result', { room: match.room, actor,
    detail: `場次 #${id}：${match.winner} 隊勝 → ${winner} 隊勝\n原因：${reason}` });
  return { winner, version: version + 1 };
}

export function playerHistory(db, id) {
  const totals = db.prepare(`SELECT COUNT(*) AS attendance, COALESCE(SUM(a.games), 0) AS games
    FROM players a WHERE a.id = ? AND ${attended}`).get(id);
  const sessions = db.prepare(`SELECT r.name,r.created,a.games FROM players a JOIN rooms r ON r.id = a.room
    WHERE a.id = ? AND ${attended} ORDER BY r.created DESC LIMIT 30`).all(id);
  const matches = db.prepare(`SELECT m.id,m.room,m.finished,c.name AS courtName,own.team
    FROM match_players own JOIN matches m ON m.id = own.match_id
    JOIN courts c ON c.room = m.room AND c.id = m.court
    WHERE own.player = ? ORDER BY m.id DESC LIMIT 30`).all(id);
  const partners = db.prepare(`SELECT p.name FROM match_players mp JOIN players p ON p.room = ? AND p.id = mp.player
    WHERE mp.match_id = ? AND mp.team = ? AND mp.player <> ? ORDER BY p.name`);
  return { ...totals, sessions, matches: matches.map(({ room, team, ...match }) => ({
    ...match, partners: team ? partners.all(room, match.id, team, id).map(player => player.name) : []
  })) };
}

function finishMatch(db, room, court, playing, result) {
  if (result !== undefined && result !== null) {
    const validTeam = playing.length === 4 && Array.isArray(result.teamA) &&
      result.teamA.length === 2 && new Set(result.teamA).size === 2 &&
      result.teamA.every(id => playing.includes(id));
    requireThat(validTeam && ['A', 'B'].includes(result.winner), 400, '請選擇 A 隊兩人與勝方。');
  }
  if (!playing.length) return;
  const winner = result?.winner ?? null;
  const { id: match } = db.prepare('INSERT INTO matches (room,court,generation,finished,winner) VALUES (?,?,?,?,?) RETURNING id')
    .get(room.id, court.id, court.generation, Date.now(), winner);
  const teamA = result?.teamA ?? (court.team_a ? JSON.parse(court.team_a) : null);
  const teamOf = id => teamA ? (teamA.includes(id) ? 'A' : 'B') : null;
  const rating = db.prepare('SELECT elo FROM profiles WHERE id = ?');
  const delta = winner ? ratingDelta(playing, teamOf, rating, winner) : 0;
  for (const id of playing) {
    const team = teamOf(id);
    const playerDelta = winner ? (team === 'A' ? delta : -delta) : null;
    db.prepare('INSERT INTO match_players VALUES (?,?,?,?)').run(match, id, team, playerDelta);
    db.prepare('UPDATE players SET games = games + 1 WHERE room = ? AND id = ?').run(room.id, id);
    db.prepare('UPDATE profiles SET played = played + 1, rated = rated + ?, wins = wins + ?, elo = elo + ? WHERE id = ?')
      .run(Number(Boolean(winner)), Number(Boolean(winner && team === winner)), playerDelta ?? 0, id);
  }
}

export function previewFairPairing(db, room, courtId) {
  requireThat(!room.ended, 409, '這個球局已結束。');
  const court = db.prepare('SELECT id,generation,closed FROM courts WHERE room = ? AND id = ?').get(room.id, courtId);
  requireThat(court, 404, '找不到這個場地。');
  requireThat(!court.closed, 409, '此場地已關閉。');
  const slots = db.prepare('SELECT court,kind,player FROM slots WHERE room = ? ORDER BY position').all(room.id);
  const waiting = slots.filter(slot => slot.court === courtId && slot.kind === 'waiting').map(slot => slot.player);
  const elsewhere = new Set(slots.filter(slot => slot.kind === 'playing' && slot.court !== courtId).map(slot => slot.player));
  requireThat(!waiting.length || (waiting.length === 4 && waiting.every(id => !elsewhere.has(id))),
    409, '本場候場需要四位可上場的球友。');
  const source = waiting.length ? 'waiting' : 'idle';
  const active = new Set(slots.map(slot => slot.player));
  const ranked = db.prepare(`SELECT id,name,level FROM players WHERE room = ? AND withdrawn = 0
    ORDER BY games, ready_since, rowid`).all(room.id)
    .filter(player => source === 'waiting' ? waiting.includes(player.id) : !active.has(player.id)).slice(0, 4);
  requireThat(ranked.length === 4, 409, '目前沒有四位可配對的球友。');
  const strength = player => Number(player.level.match(/^Lv\.(\d+)/)?.[1] ?? 5);
  ranked.sort((left, right) => strength(right) - strength(left));
  const [strongest, second, third, fourth] = ranked;
  const lineup = [strongest, fourth, second, third];
  return { generation: court.generation, waiting, names: lineup.map(player => player.name),
    pairing: { source, mode: 'fair', players: lineup.map(player => player.id) } };
}

function validatePairing(db, room, courtId, waiting, pairing) {
  const { source, players, mode = 'random' } = pairing;
  requireThat(['waiting', 'idle'].includes(source) && Array.isArray(players) &&
    players.length === 4 && players.every(id => typeof id === 'string') &&
    new Set(players).size === 4 && ['fair', 'random'].includes(mode), 400, '配對需要四位不同的球友。');
  if (mode === 'fair') {
    const latest = previewFairPairing(db, room, courtId).pairing;
    requireThat(latest.source === source && players.every((id, index) => id === latest.players[index]),
      409, '公平配對條件已更新，請重新預覽。');
    return;
  }
  if (source === 'waiting') {
    requireThat(waiting.length === 4 && players.every(id => waiting.includes(id)), 409, '候場名單已變更，請重新配對。');
    return;
  }
  requireThat(waiting.length === 0, 409, '已有球友候場，請先安排候場球友。');
  const isIdle = db.prepare(`SELECT 1 FROM players p
    WHERE p.room = ? AND p.id = ? AND p.withdrawn = 0
    AND NOT EXISTS (SELECT 1 FROM slots s WHERE s.room = p.room AND s.player = p.id)`);
  requireThat(players.every(id => isIdle.get(room.id, id)), 409, '有人已離開休息區，請重新配對。');
}

function restartWaitingClock(db, room, court) {
  db.prepare(`UPDATE players SET ready_since = ? WHERE room = ? AND id IN (
    SELECT player FROM slots WHERE room = ? AND court = ? AND kind = 'playing'
  )`).run(Date.now(), room.id, room.id, court.id);
}

function updateCourtRound(db, room, court, action, body, profile, allowCountdown = false) {
  requireThat(body.generation === court.generation, 409, '場地狀態已更新，請重新開啟操作視窗。');
  if (action === 'reopen-court') {
    requireThat(court.closed, 409, '此場地已開放。');
    db.prepare('UPDATE courts SET closed = 0, generation = generation + 1 WHERE room = ? AND id = ?').run(room.id, court.id);
    return;
  }
  requireThat(!court.closed, 409, '此場地已關閉。');
  const slots = db.prepare('SELECT player,kind FROM slots WHERE room = ? AND court = ? ORDER BY position').all(room.id, court.id);
  const playing = slots.filter(slot => slot.kind === 'playing').map(slot => slot.player);
  const waiting = slots.filter(slot => slot.kind === 'waiting').map(slot => slot.player);
  if (action === 'player-advance' || (action !== 'finish' && body.waiting !== undefined)) {
    requireThat(Array.isArray(body.waiting) && body.waiting.length === waiting.length &&
      waiting.every((id, index) => id === body.waiting[index]), 409, '待上場名單已更新，請重新開啟操作視窗。');
  }
  if (action === 'close-court') {
    requireThat(typeof body.complete === 'boolean', 400, '請選擇是否結算這一場。');
    if (body.complete) {
      requireThat(playing.length, 409, '目前場上空置。');
      finishMatch(db, room, court, playing, body.result);
    }
    restartWaitingClock(db, room, court);
    db.prepare('DELETE FROM slots WHERE room = ? AND court = ?').run(room.id, court.id);
    db.prepare('UPDATE courts SET closed = 1, generation = generation + 1, team_a = NULL WHERE room = ? AND id = ?').run(room.id, court.id);
    return;
  }
  const pairing = action === 'advance' ? body.pairing : null;
  let advance = action === 'advance';
  let result = body.result;
  if (advance || action === 'player-advance') {
    if (pairing) validatePairing(db, room, court.id, waiting, pairing);
    const elsewhere = db.prepare(`SELECT 1 FROM slots w JOIN slots p ON p.room=w.room AND p.player=w.player
      WHERE w.room=? AND w.court=? AND w.kind='waiting' AND p.kind='playing' AND p.court<>w.court`).get(room.id, court.id);
    if (action === 'player-advance') {
      requireThat(slots.some(slot => slot.player === profile?.id), 403, '只有本場的上場或候場球友可以操作。');
      advance = waiting.length === 4 && !elsewhere;
      requireThat(playing.length || advance, 409, '候場需要四位都可以上場才能開始下一場。');
      if (!allowCountdown) requireThat(advance === body.advance, 409, '候場可上場狀態已更新，請重新確認。');
      const winner = body.winner ?? null;
      const teamA = court.team_a ? JSON.parse(court.team_a) : null;
      requireThat(winner === null || (teamA && playing.length === 4 && ['A', 'B'].includes(winner)),
        400, '本場尚未分隊或勝方無效。');
      result = winner === null ? null : { winner, teamA };
    } else {
      requireThat(slots.length || pairing, 409, '目前場上與待上場名單皆為空。');
      requireThat(!elsewhere, 409, '待上場名單有人仍在別場，可先選「只結束本場」結算場上球友。');
    }
  } else {
    requireThat(playing.length, 409, '目前場上空置。');
  }
  if (action === 'player-advance' && allowCountdown) {
    requireThat(!db.prepare('SELECT 1 FROM pending_rounds WHERE room = ? AND court = ?').get(room.id, court.id),
      409, '此場地已開始倒數。');
    if (playing.length) {
      const payload = JSON.stringify({ generation: court.generation, playing, waiting, advance, winner: body.winner ?? null });
      db.prepare('INSERT INTO pending_rounds VALUES (?, ?, ?, ?, ?, ?)')
        .run(room.id, court.id, randomUUID(), profile.id, Date.now() + 10_000, payload);
      return `場地：${court.name}；開始 10 秒撤銷倒數`;
    }
  } else if (action === 'player-advance') {
    requireThat(playing.length === body.playing.length && playing.every((id, index) => id === body.playing[index]),
      409, '場上名單已更新，已取消結算。');
  }
  finishMatch(db, room, court, playing, result);
  restartWaitingClock(db, room, court);
  db.prepare("DELETE FROM slots WHERE room = ? AND court = ? AND kind = 'playing'").run(room.id, court.id);
  if (advance) {
    if (pairing?.source === 'idle') {
      const insert = db.prepare("INSERT INTO slots VALUES (?,?,?,'playing',?)");
      pairing.players.forEach((id, index) => insert.run(room.id, court.id, id, index + 1));
    } else {
      db.prepare("UPDATE slots SET kind = 'playing' WHERE room = ? AND court = ? AND kind = 'waiting'").run(room.id, court.id);
    }
  }
  db.prepare('UPDATE courts SET generation = generation + 1, team_a = ? WHERE room = ? AND id = ?')
    .run(pairing ? JSON.stringify(pairing.players.slice(0, 2)) : null, room.id, court.id);
}

export function applyPendingRound(db, pending) {
  const room = getRoom(db, pending.room);
  requireThat(!room.ended, 409, '球局已結束。');
  const court = db.prepare('SELECT * FROM courts WHERE room = ? AND id = ?').get(room.id, pending.court);
  const profile = db.prepare(`SELECT profiles.id, players.name FROM profiles JOIN players ON profiles.id = players.id
    WHERE players.room = ? AND players.id = ? AND players.withdrawn = 0`).get(room.id, pending.actor);
  const body = { ...JSON.parse(pending.payload), court: pending.court };
  updateCourtRound(db, room, court, 'player-advance', body, profile);
  removePendingRound(db, pending);
  return { body, profile };
}

export function removePendingRound(db, pending) {
  db.prepare('DELETE FROM pending_rounds WHERE id = ?').run(pending.id);
  db.prepare('UPDATE rooms SET revision = revision + 1 WHERE id = ?').run(pending.room);
}

export function changeRoom(db, room, action, body, profile, browserToken, admin) {
  requireThat(!room.ended, 409, '這個球局已結束。');
  if (!playerRoomActions.has(action)) requireThat(admin, 403, '請先用管理員身分登入。');
  let activityDetail;
  switch (action) {
    case 'cancel-player-advance': {
      requireThat(Number.isInteger(body.court) && typeof body.id === 'string', 400, '找不到要撤銷的操作。');
      const pending = db.prepare('SELECT id,actor,due FROM pending_rounds WHERE room = ? AND court = ?')
        .get(room.id, body.court);
      requireThat(pending?.id === body.id, 409, '倒數已結束或已撤銷。');
      requireThat(admin || pending.actor === profile?.id, 403, '只有原操作者或管理員可以撤銷。');
      requireThat(Date.now() < pending.due, 409, '倒數已結束。');
      db.prepare('DELETE FROM pending_rounds WHERE id = ?').run(pending.id);
      const court = db.prepare('SELECT name FROM courts WHERE room = ? AND id = ?').get(room.id, body.court);
      activityDetail = `場地：${court.name}；已撤銷結算`;
      break;
    }
    case 'check-in':
      checkIn(db, room, profile, body, browserToken);
      break;
    case 'nickname': {
      requireThat(profile, 403, '請先完成這一局的報到。');
      const name = label(body.name);
      requireThat(body.level === undefined || levels.includes(body.level), 400, '請選擇羽球程度。');
      const updated = db.prepare(`UPDATE players SET name = ?, level = COALESCE(?, level)
        WHERE room = ? AND id = ? AND withdrawn = 0 RETURNING level`).get(name, body.level ?? null, room.id, profile.id);
      requireThat(updated, 403, '請先完成這一局的報到。');
      db.prepare('UPDATE profiles SET name = ?, level = ?, avatar = ? WHERE id = ?')
        .run(name, updated.level, avatarIndex(body.avatar, profile.avatar), profile.id);
      break;
    }
    case 'set-check-in':
      requireThat(typeof body.open === 'boolean', 400, '請指定是否開放報到。');
      db.prepare('UPDATE rooms SET checkin_closed = ? WHERE id = ?').run(Number(!body.open), room.id);
      break;
    case 'rename-room':
      db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(roomName(body.name), room.id);
      break;
    case 'random-join':
      joinRandomCourt(db, room, profile);
      break;
    case 'post-message':
      activityDetail = postMessage(db, room, profile, body.text);
      break;
    case 'delete-message':
      activityDetail = deleteMessage(db, room, profile, admin, body.message);
      break;
    case 'withdraw-player':
      withdrawPlayer(db, room, body.player);
      break;
    case 'withdraw-self':
      requireThat(profile, 403, '請先完成這一局的報到。');
      withdrawPlayer(db, room, profile.id);
      break;
    case 'end':
      db.prepare('DELETE FROM slots WHERE room = ?').run(room.id);
      db.prepare('UPDATE courts SET team_a = NULL WHERE room = ?').run(room.id);
      db.prepare('UPDATE rooms SET ended = ? WHERE id = ?').run(Date.now(), room.id);
      break;
    case 'add-court': {
      const id = db.prepare('SELECT MAX(id) AS id FROM courts WHERE room = ?').get(room.id).id + 1;
      requireThat(id <= 10, 409, '場地上限為 10 面。');
      db.prepare('INSERT INTO courts (room,id,name) VALUES (?,?,?)').run(room.id, id, courtName(body.name, id));
      break;
    }
    case 'join':
    case 'leave':
    case 'remove-waiting':
    case 'rename':
    case 'finish':
    case 'close-court':
    case 'reopen-court':
    case 'player-advance':
    case 'advance': {
      const court = Number.isInteger(body.court) &&
        db.prepare('SELECT * FROM courts WHERE room = ? AND id = ?').get(room.id, body.court);
      requireThat(court, 404, '找不到這個場地。');
      if (action === 'rename') {
        requireThat(typeof body.name === 'string', 400, '請提供場地名稱。');
        db.prepare('UPDATE courts SET name = ? WHERE room = ? AND id = ?').run(courtName(body.name, court.id), room.id, court.id);
      } else if (action === 'remove-waiting') {
        requireThat(typeof body.player === 'string', 400, '請選擇要移出候場的球友。');
        requireThat(deleteWaitingSlot(db, room.id, court.id, body.player), 409, '該球友已離開這個場地的候場名單。');
      } else if (action === 'join' || action === 'leave') {
        changeQueue(db, room, court, profile, action === 'join');
      } else {
        activityDetail = updateCourtRound(db, room, court, action, body, profile, true);
      }
      break;
    }
    default:
      throw new HttpError(404, '找不到這個操作。');
  }
  db.prepare('UPDATE rooms SET revision = revision + 1 WHERE id = ?').run(room.id);
  return activityDetail;
}
