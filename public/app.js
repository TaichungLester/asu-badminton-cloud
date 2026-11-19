'use strict';

const roomId = location.pathname.match(/^\/s\/([a-f0-9]{24})\/?$/)?.[1];
const roomApi = `/api/rooms/${roomId}`;
const courtScenes = courtScenesForRoom(roomId);
let sessionConfigured = false;
let roomStatus = 'new';
let checkInOpen = false;
let maxPlayersLimit = 16;
let players = [];
let courts = [];
let roomMessages = [];
let renderedMessages;
let currentUserId = null;
let profile = null;
let hasPlayer = false;
let publicOrigin = null;
let qrMode = 'home';
let isAdmin = false;
let pendingAdmin = null;
let revision = -1;
let appliedWrites = 0;
let queuedSync = false;
let syncing = false;
let busy = false;
let selectedMatch = null;
let selectedPlayerRound = null;
let randomQueueDrawing = false;
let courtBeingNamed = null;
let eventStream;
let lastSyncStarted = 0;
let live = false;
let activityCursor = null;
let resultRows = [];
let resultCursor = null;
let editingResult = null;
let playerFeedbackTimer;

const el = id => document.getElementById(id);
const getPlayerById = id => players.find(player => player.id === id);
const getPlayerWaitingCourt = id => courts.find(court => court.waiting.includes(id));
const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function playMotion(element, frames, options) {
  if (element?.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return element.animate(frames, options);
  }
}

function showPlayerFeedback(kind, message) {
  const feedback = el('playerFeedback');
  const icons = { checkin: '✓', waiting: '+', leaving: '↩', saved: '✓', playing: '↑' };
  const entrance = {
    checkin: 'translateY(10px) scale(.94)',
    waiting: 'translateX(12px)',
    leaving: 'translateX(-12px)',
    saved: 'translateY(8px)',
    playing: 'translateY(16px) scale(.94)'
  };
  window.clearTimeout(playerFeedbackTimer);
  feedback.getAnimations?.().forEach(animation => animation.cancel());
  feedback.dataset.kind = kind;
  feedback.dataset.visible = 'true';
  el('playerFeedbackIcon').textContent = icons[kind];
  el('playerFeedbackMessage').textContent = message;
  playMotion(feedback, [
    { opacity: 0, transform: entrance[kind] },
    { opacity: 1, transform: 'none' }
  ], { duration: kind === 'playing' ? 320 : 230, easing: 'cubic-bezier(.2,.75,.25,1)' });
  playerFeedbackTimer = window.setTimeout(() => {
    feedback.dataset.visible = 'false';
    el('playerFeedbackMessage').textContent = '';
  }, kind === 'playing' ? 6500 : 3000);
}

function highlightCourt(id) {
  const card = el('courtsContainer').querySelector(`[data-court="${id}"]`);
  if (card?.getClientRects().length) {
    playMotion(card, [
      { boxShadow: '0 0 0 0 rgb(255 104 31 / .65)' },
      { boxShadow: '0 0 0 5px rgb(255 104 31 / 0)' }
    ], { duration: 620, easing: 'ease-out' });
  }
}

const avatarCount = 64;
const avatarColumns = 8;
const avatarsPerPage = 8;
const avatarPages = avatarCount / avatarsPerPage;
const firstCheckInAvatar = Math.floor(Math.random() * avatarCount);

function avatarStyle(index) {
  const column = index % avatarColumns;
  const row = Math.floor(index / avatarColumns);
  const hue = (column * 137 + row * 49) % 360;
  return `--pixel-column:${column};--pixel-row:${row};--pixel-hue:${hue}`;
}

function avatarBadge(index = 0) {
  return `<span class="pixel-avatar" aria-hidden="true" style="${avatarStyle(index)}"></span>`;
}

function setupAvatarPicker(id) {
  const picker = el(id);
  const pageOptions = Array.from({ length: avatarPages }, (_, page) => {
    const start = page * avatarsPerPage;
    return `<option value="${page}">${start + 1}–${start + avatarsPerPage} 款</option>`;
  }).join('');
  picker.innerHTML = `
    <div class="avatar-character-preview">
      <span class="avatar-character-sprite" aria-hidden="true"></span>
      <p class="avatar-selection" role="status"></p>
    </div>
    <div class="avatar-options"></div>
    <div class="avatar-pager">
      <button type="button" data-avatar-step="-1">上一組</button>
      <select aria-label="跳到頭貼組別">${pageOptions}</select>
      <button type="button" data-avatar-step="1">下一組</button>
    </div>
  `;
  const pages = picker.querySelector('select');
  picker.querySelectorAll('[data-avatar-step]').forEach(button => {
    button.addEventListener('click', () => showAvatarPage(picker, Number(pages.value) + Number(button.dataset.avatarStep)));
  });
  pages.addEventListener('change', () => showAvatarPage(picker, Number(pages.value)));
  picker.querySelector('.avatar-options').addEventListener('change', event => {
    picker.dataset.avatar = event.target.value;
    showAvatarSelection(picker);
  });
  selectAvatar(id);
}

function showAvatarPage(picker, page) {
  const start = page * avatarsPerPage;
  const selected = Number(picker.dataset.avatar);
  picker.querySelector('.avatar-options').innerHTML = Array.from({ length: avatarsPerPage }, (_, offset) => {
    const index = start + offset;
    return `<label class="avatar-option">
      <input type="radio" name="${picker.id}" value="${index}" aria-label="像素頭貼 ${index + 1}" ${index === selected ? 'checked' : ''}>
      ${avatarBadge(index)}
    </label>`;
  }).join('');
  picker.querySelector('select').value = String(page);
  picker.querySelector('[data-avatar-step="-1"]').disabled = page === 0;
  picker.querySelector('[data-avatar-step="1"]').disabled = page === avatarPages - 1;
}

function showAvatarSelection(picker) {
  const index = Number(picker.dataset.avatar);
  picker.querySelector('.avatar-character-sprite').style.cssText = avatarStyle(index);
  picker.querySelector('.avatar-selection').textContent = `已選第 ${index + 1} 款`;
}

function selectAvatar(id, index = 0) {
  const picker = el(id);
  picker.dataset.avatar = index;
  showAvatarPage(picker, Math.floor(index / avatarsPerPage));
  showAvatarSelection(picker);
}

function selectedAvatar(id) {
  return Number(el(id).dataset.avatar);
}

function toggleLevelGuide() {
  const expanded = !el('levelGuideContent').classList.toggle('hidden');
  el('levelGuideToggle').setAttribute('aria-expanded', String(expanded));
  el('guideArrowIcon').textContent = expanded ? '▾' : '▸';
  if (expanded) playMotion(el('levelGuideContent'), [{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
}

function showEl(id) { el(id).style.display = 'flex'; }
function hideEl(id) { el(id).style.display = 'none'; }

function connection(status) { el('connectionStatus').textContent = status; }

async function request(path, body) {
  const options = { signal: AbortSignal.timeout(10000) };
  if (body !== undefined) Object.assign(options, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || '操作失敗，請稍後再試。');
    error.status = response.status;
    throw error;
  }
  return data;
}

let roundClockOffset = 0;

function applyState(state, authoritative = false) {
  if (!authoritative && state.revision < revision) return;
  if (Number.isFinite(state.serverTime)) roundClockOffset = state.serverTime - Date.now();
  const samePlayer = state.status === 'open' && sessionConfigured && state.me && state.me === currentUserId;
  const formerCourt = samePlayer && courts.find(court => court.playing.includes(state.me));
  const playingCourt = samePlayer && state.courts.find(court => court.playing.includes(state.me));
  const changed = [revision, currentUserId, isAdmin, roomStatus].some((value, index) =>
    value !== [state.revision, state.me, state.admin, state.status][index]);
  revision = state.revision;
  currentUserId = state.me;
  profile = state.profile;
  hasPlayer = Boolean(profile);
  isAdmin = state.admin;
  roomStatus = state.status;
  if (roomStatus === 'ended' || roomStatus === 'missing') stopRoomStream();
  el('roomNameDisplay').textContent = state.name ?? '今日球局';
  sessionConfigured = state.status === 'open';
  checkInOpen = state.checkInOpen;
  maxPlayersLimit = state.maxPlayers;
  players = state.players;
  courts = state.courts;
  roomMessages = state.messages ?? [];
  if ('publicOrigin' in state) publicOrigin = state.publicOrigin;
  if (changed) render();
  if (playingCourt && formerCourt?.id !== playingCourt.id) {
    showPlayerFeedback('playing', `輪到你上場了 · ${playingCourt.name}`);
    highlightCourt(playingCourt.id);
  }
  refreshOpenQr();
}

async function synchronize() {
  if (syncing) {
    queuedSync = true;
    return;
  }
  syncing = true;
  lastSyncStarted = Date.now();
  const writesAtStart = appliedWrites;
  try {
    if (roomId) {
      const state = await request(`${roomApi}/state`);
      if (writesAtStart === appliedWrites) applyState(state, true);
      else queuedSync = true;
    } else {
      const status = await request('/api/admin/status');
      if (writesAtStart === appliedWrites) {
        isAdmin = status.admin;
        hasPlayer = status.hasPlayer;
        publicOrigin = status.publicOrigin;
        render();
        refreshOpenQr();
      }
    }
    connection(roomId && live ? '即時同步中' : '已連線');
  } catch (error) {
    if (error.status === 404 && roomId) {
      stopRoomStream();
      applyState({
        status: 'missing', revision, admin: isAdmin, maxPlayers: 0, checkInOpen: false,
        players: [], courts: [], me: null, profile: null
      }, true);
      connection(error.message);
    } else {
      connection('連線中斷，正在自動重試');
    }
  } finally {
    syncing = false;
    if (queuedSync) {
      queuedSync = false;
      void synchronize();
    }
  }
}

async function perform(operation) {
  if (busy) return;
  busy = true;
  try { await operation(); }
  catch (error) {
    alert(error.status ? error.message : '暫時無法確認操作結果，請查看同步畫面後再試。');
    void synchronize();
  } finally {
    busy = false;
  }
}

async function mutate(action, body = {}) {
  const state = await request(`${roomApi}/${action}`, body);
  appliedWrites++;
  applyState(state);
}

function withAdmin(action) {
  if (isAdmin) { action(); return; }
  pendingAdmin = action;
  el('adminPasswordInput').value = '';
  showEl('adminModal');
  el('adminPasswordInput').focus();
}

function closeAdminModal() {
  pendingAdmin = null;
  el('adminPasswordInput').value = '';
  hideEl('adminModal');
}

async function verifyAdminPassword() {
  const action = pendingAdmin;
  let authenticated = false;
  await perform(async () => {
    await request('/api/admin/login', { password: el('adminPasswordInput').value });
    appliedWrites++;
    isAdmin = true;
    closeAdminModal();
    render();
    authenticated = true;
  });
  if (authenticated) action?.();
}

function toggleAdmin() {
  if (!isAdmin) { withAdmin(() => {}); return; }
  void perform(async () => {
    await request('/api/admin/logout', {});
    appliedWrites++;
    isAdmin = false;
    render();
  });
}

function renderSetupCourtNames() {
  const count = el('setupCourtCount').valueAsNumber;
  const list = el('setupCourtNames');
  if (!Number.isInteger(count) || count < 1 || count > 10) return;
  for (let index = list.children.length + 1; index <= count; index++) {
    const label = document.createElement('label');
    label.className = 'block text-xs text-slate-700';
    label.textContent = `場地 ${index} 名稱`;
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 32;
    input.placeholder = `場地 ${index}`;
    input.className = 'mt-1 block w-full rounded border px-3 py-2 text-sm';
    label.append(input);
    list.append(label);
  }
  [...list.children].forEach((label, index) => { label.hidden = index >= count; });
}

function handleSetupClick() {
  withAdmin(() => {
    renderSetupCourtNames();
    showEl('setupModal');
  });
}
function closeSetupModal() { hideEl('setupModal'); }
function saveSessionSetup() {
  void perform(async () => {
    const courtCount = el('setupCourtCount').valueAsNumber;
    const inputs = [...el('setupCourtNames').querySelectorAll('input')];
    const result = await request('/api/rooms', {
      courtCount,
      courtNames: inputs.slice(0, courtCount).map(input => input.value),
      name: el('setupRoomName').value,
      maxPlayers: el('setupMaxPlayers').valueAsNumber
    });
    location.assign(`/s/${result.id}`);
  });
}

function renameRoom() {
  const name = prompt('球局名稱（最多 32 個字，留空使用「今日球局」）', el('roomNameDisplay').textContent);
  if (name !== null) void perform(() => mutate('rename-room', { name }));
}

function handleEndClick() {
  withAdmin(() => {
    if (confirm('確定結束球局？若最後一場已打完，可先用「只結束本場」登記結果。')) void perform(async () => {
      await mutate('end');
      try {
        await saveRoomArchive(roomId);
        showPlayerFeedback('checkin', '戰績已存到這支手機');
      } catch {
        alert('球局已結束。手機暫時無法存檔，可以從「戰績備份」重試。');
      }
    });
  });
}

function toggleCheckIn() {
  withAdmin(() => {
    if (checkInOpen && !confirm('截止報到後，新球友暫時無法報到。已報到的球友仍可排隊和上場。確定截止？')) return;
    void perform(() => mutate('set-check-in', { open: !checkInOpen }));
  });
}

function withdrawCheckIn(id) {
  withAdmin(() => {
    const player = getPlayerById(id);
    if (!player) return;
    const playing = courts.some(court => court.playing.includes(id));
    const detail = playing ? '這位球友正在上場，取消報到也會移出上場名單。若本場已打完，請先結算。' :
      '這位球友的候場名額也會釋放。';
    if (confirm(`確定取消「${player.name}」的報到？${detail}`)) {
      void perform(() => mutate('withdraw-player', { player: id }));
    }
  });
}

function withdrawOwnCheckIn() {
  if (!currentUserId || !sessionConfigured) return;
  const playing = courts.some(court => court.playing.includes(currentUserId));
  const message = playing ? '你目前在場上。取消報到也會移出上場與候場名單。確定取消？' :
    '取消報到會釋出你的報到及候場名額。確定取消？';
  if (confirm(message)) void perform(async () => {
    await mutate('withdraw-self');
    showPlayerFeedback('leaving', '已取消報到');
  });
}

function handleAddCourtClick() { openCourtNameEditor(); }

function openQrModal() {
  qrMode = roomId && sessionConfigured ? 'room' : 'home';
  showEl('qrModal');
  refreshOpenQr();
}

function selectQr(mode) {
  qrMode = mode;
  refreshOpenQr();
}

function refreshOpenQr() {
  if (el('qrModal').style.display === 'none') return;
  const hasRoom = Boolean(roomId && sessionConfigured);
  if (qrMode === 'room' && !hasRoom) qrMode = 'home';
  const shareRoom = qrMode === 'room';
  const deploy = qrMode === 'deploy';
  const deployLink = el('qrDeployLink');
  const url = deploy ? deployLink.href :
    `${publicOrigin || location.origin}${shareRoom ? `/s/${roomId}` : '/'}`;
  const imagePath = deploy ? '/deploy-qr.svg' : shareRoom ? `${roomApi}/qr` : '/api/qr';
  const img = el('qrImage');
  if (img.getAttribute('src') !== imagePath) img.src = imagePath;
  img.alt = deploy ? '一鍵部署 QR Code' : shareRoom ? '球局網址 QR Code' : '系統首頁 QR Code';
  el('qrRoomChoice').hidden = !hasRoom;
  el('qrHomeChoice').setAttribute('aria-pressed', String(qrMode === 'home'));
  el('qrRoomChoice').setAttribute('aria-pressed', String(shareRoom));
  el('qrDeployChoice').setAttribute('aria-pressed', String(deploy));
  el('qrUrlDisplay').textContent = url;
  el('qrUrlDisplay').href = url;
  el('qrUrlDisplay').hidden = deploy;
  el('qrLocalNote').hidden = deploy || location.protocol === 'https:';
  el('qrDeployHelp').hidden = !deploy;
  deployLink.hidden = !deploy;
  el('qrCheckIn').hidden = deploy || !checkInOpen || Boolean(currentUserId);
}

function closeQrModal() { hideEl('qrModal'); }
function openCheckInModal() {
  if (!sessionConfigured) return;
  if (currentUserId) { alert('這個瀏覽器已完成報到，可以直接排隊。'); return; }
  if (!checkInOpen) { alert('本球局已截止報到。'); return; }
  el('checkInName').value = profile?.name ?? '';
  el('checkInLevel').value = profile?.level ?? 'Lv.5 中級';
  selectAvatar('checkInAvatars', profile?.avatar ?? firstCheckInAvatar);
  updateCheckInCount();
  showEl('checkInModal');
}

function closeCheckInModal() { hideEl('checkInModal'); }
function updateCheckInCount() {
  el('modalRegisteredCount').textContent = players.length;
  el('modalMaxLimit').textContent = maxPlayersLimit;
}

function submitCheckIn() {
  void perform(async () => {
    await mutate('check-in', {
      name: el('checkInName').value, level: el('checkInLevel').value, avatar: selectedAvatar('checkInAvatars')
    });
    closeCheckInModal();
    if (currentUserId) showPlayerFeedback('checkin', '報到成功');
  });
}

function openNicknameEditor() {
  const player = getPlayerById(currentUserId);
  if (!sessionConfigured || !player) return;
  el('nicknameInput').value = player.name;
  const levelSelect = el('nicknameLevel');
  levelSelect.replaceChildren(...Array.from(el('checkInLevel').options, option => option.cloneNode(true)));
  levelSelect.value = player.level;
  selectAvatar('nicknameAvatars', player.avatar);
  showEl('nicknameModal');
  el('nicknameInput').focus();
}

function closeNicknameEditor() {
  hideEl('nicknameModal');
}

function submitNickname() {
  void perform(async () => {
    await mutate('nickname', {
      name: el('nicknameInput').value, level: el('nicknameLevel').value, avatar: selectedAvatar('nicknameAvatars')
    });
    closeNicknameEditor();
    showPlayerFeedback('saved', '已更新球友資料');
  });
}

function joinWaiting(court) {
  if (!currentUserId) { openCheckInModal(); return; }
  void perform(async () => {
    await mutate('join', { court });
    const queued = getPlayerWaitingCourt(currentUserId);
    if (!queued) return;
    highlightCourt(queued.id);
    showPlayerFeedback('waiting', `已加入 ${queued.name} 的候場`);
  });
}

async function playDrawAnimation(icon) {
  const animation = playMotion(icon, [
    { transform: 'translateY(0) rotate(0deg)' },
    { transform: 'translateY(-5px) rotate(190deg) scale(1.18)' },
    { transform: 'translateY(0) rotate(360deg)' }
  ], { duration: 420, easing: 'ease-in-out' });
  await animation?.finished.catch(() => {});
}

function renderRandomQueue() {
  const button = el('randomQueueButton');
  const result = el('randomQueueResult');
  const enabled = sessionConfigured && Boolean(currentUserId);
  const queued = getPlayerWaitingCourt(currentUserId);
  const available = courts.some(court => !court.closed && court.waiting.length < 4 && !court.playing.includes(currentUserId));
  button.hidden = !enabled;
  button.disabled = randomQueueDrawing || Boolean(queued) || !available;
  result.hidden = !enabled || (!randomQueueDrawing && !queued && available);
  const message = randomQueueDrawing ? '抽籤中…' : queued ? `已加入 ${queued.name} 的候場` : !available ? '目前沒有可排隊的場地' : '';
  if (result.textContent !== message) result.textContent = message;
}

function joinRandomQueue() {
  void perform(async () => {
    randomQueueDrawing = true;
    renderRandomQueue();
    try {
      await Promise.all([mutate('random-join'), playDrawAnimation(el('randomQueueDie'))]);
    } finally {
      randomQueueDrawing = false;
      renderRandomQueue();
    }
    const queued = getPlayerWaitingCourt(currentUserId);
    if (queued) {
      highlightCourt(queued.id);
      playMotion(el('randomQueueResult'), [
        { transform: 'translateY(6px) scale(.95)', opacity: .4 },
        { transform: 'none', opacity: 1 }
      ], { duration: 260, easing: 'ease-out' });
    }
  });
}

function leaveWaiting(court) {
  if (confirm('確定退出本場待上場名單？')) void perform(async () => {
    await mutate('leave', { court });
    showPlayerFeedback('leaving', '已退出候場');
  });
}

function removeWaitingPlayer(courtId, playerId) {
  withAdmin(() => {
    const court = courts.find(item => item.id === courtId);
    const player = getPlayerById(playerId);
    if (!court?.waiting.includes(playerId) || !player) return;
    if (confirm(`確定將「${player.name}」移出「${court.name}」的候場名單？球友仍保有報到身分。`)) {
      void perform(() => mutate('remove-waiting', { court: courtId, player: playerId }));
    }
  });
}

function openCourtNameEditor(id = null) {
  withAdmin(() => {
    const court = courts.find(item => item.id === id);
    if (id !== null && !court) return;
    courtBeingNamed = court ?? null;
    el('courtNameTitle').textContent = court ? '修改場地名稱' : '新增場地';
    el('courtNameInput').value = court?.name ?? '';
    el('courtNameInput').placeholder = court ? `場地 ${court.id}` : '留白使用預設名稱';
    showEl('courtNameModal');
    el('courtNameInput').focus();
  });
}

function closeCourtNameEditor() {
  courtBeingNamed = null;
  hideEl('courtNameModal');
}

function saveCourtName() {
  void perform(async () => {
    const name = el('courtNameInput').value;
    if (courtBeingNamed) await mutate('rename', { court: courtBeingNamed.id, name });
    else await mutate('add-court', { name });
    closeCourtNameEditor();
  });
}

function reopenCourt(id) {
  withAdmin(() => {
    const court = courts.find(item => item.id === id && item.closed);
    if (court) void perform(() => mutate('reopen-court', { court: id, generation: court.generation }));
  });
}

function openMatch(id, action = 'advance') {
  withAdmin(() => {
    const court = courts.find(item => item.id === id && !item.closed);
    if (!court) return;
    const closing = action === 'close-court';
    const hasPlayers = court.playing.length > 0;
    const playingElsewhere = new Set(courts.filter(item => item.id !== id).flatMap(item => item.playing));
    const canPairWaiting = court.waiting.length === 4 && court.waiting.every(player => !playingElsewhere.has(player));
    const idle = idlePlayerIds();
    selectedMatch = { court, action, waiting: canPairWaiting ? court.waiting : [], idle, pairing: null, drawing: false };
    el('matchTitle').textContent = `${court.name} · ${closing ? '關閉場地' : '下一場'}`;
    el('matchInfo').textContent = `場上 ${court.playing.length} 人，待上場 ${court.waiting.length} 人。`;
    el('closeCourtInfo').hidden = !closing;
    el('matchFinishOnly').hidden = closing || !hasPlayers;
    el('closeWithoutResult').hidden = !closing || !hasPlayers;
    el('matchSubmit').disabled = false;
    el('matchSubmit').textContent = closing ? (hasPlayers ? '結算並關閉' : '確認關閉') : '確認換場';
    el('matchTeams').hidden = court.playing.length !== 4;
    el('matchRoster').innerHTML = court.playing.map(id => `
      <label class="flex gap-2 items-center"><input type="checkbox" value="${id}" ${court.teamA?.includes(id) ? 'checked' : ''}> ${escapeHtml(getPlayerById(id).name)}</label>
    `).join('');
    el('matchWinner').value = '';
    el('pairingNotice').textContent = '';
    el('matchPairing').hidden = closing;
    if (!closing) renderPairing();
    showEl('matchModal');
  });
}

function closeMatch() { selectedMatch = null; hideEl('matchModal'); }

function canStartWaiting(court) {
  return court.waiting.length === 4 && court.waiting.every(id =>
    !courts.some(other => other.id !== court.id && other.playing.includes(id)));
}

function openPlayerRound(id, generation) {
  const court = courts.find(item => item.id === id);
  if (!sessionConfigured || !currentUserId || !court || court.closed || court.pendingRound || court.generation !== generation) return;
  if (!court.playing.includes(currentUserId) && !court.waiting.includes(currentUserId)) return;
  const ready = canStartWaiting(court);
  const hasPlayers = court.playing.length > 0;
  if (!hasPlayers && !ready) return;
  selectedPlayerRound = court;
  el('playerRoundTitle').textContent = `${court.name} · ${hasPlayers ? '打完了？' : '開始下一場？'}`;
  el('playerRoundHelp').textContent = hasPlayers
    ? (ready ? '確認後可在 10 秒內撤銷。倒數結束後，四位候場球友會接著上場。'
      : '確認後可在 10 秒內撤銷。倒數結束後，本場會結算並保留候場名單。')
    : '四位候場球友會接著上場。';
  el('playerRoundCount').textContent = hasPlayers ? '只計場次' : '確認上場';
  const teams = el('playerRoundTeams');
  teams.hidden = !hasPlayers || !court.teamA || court.playing.length !== 4;
  if (!teams.hidden) {
    const names = ids => ids.map(playerId => getPlayerById(playerId)?.name).join('、');
    el('playerRoundTeamNames').textContent = `A 隊 ${names(court.teamA)}／B 隊 ${names(court.playing.filter(playerId => !court.teamA.includes(playerId)))}`;
  }
  el('playerRoundDialog').showModal();
}

function cancelPlayerRound(courtId) {
  const pending = courts.find(court => court.id === courtId)?.pendingRound;
  if (pending?.canCancel) void perform(() => mutate('cancel-player-advance', { court: courtId, id: pending.id }));
}

function refreshRoundCountdowns() {
  for (const el of document.querySelectorAll('[data-round-due]')) {
    const remaining = Math.max(0, Math.ceil((Number(el.dataset.roundDue) - Date.now() - roundClockOffset) / 1000));
    const label = el.querySelector('.round-countdown-time');
    label.textContent = remaining ? `${remaining} 秒後結算` : '正在確認結算…';
    const button = el.querySelector('button');
    if (button) button.disabled = remaining === 0;
  }
}
setInterval(refreshRoundCountdowns, 250);

function submitPlayerRound(winner = null) {
  const court = selectedPlayerRound;
  if (!court || busy || !el('playerRoundDialog').open) return;
  el('playerRoundDialog').close();
  selectedPlayerRound = null;
  void perform(() => mutate('player-advance', {
    court: court.id, generation: court.generation, waiting: court.waiting, winner
  }));
}

function idlePlayerIds() {
  const activeIds = new Set(courts.flatMap(court => [...court.playing, ...court.waiting]));
  return players.filter(player => !activeIds.has(player.id)).map(player => player.id);
}

async function previewFairPairing() {
  const match = selectedMatch;
  if (match?.action !== 'advance' || match.drawing) return;
  match.drawing = true;
  match.pairing = null;
  el('pairingNotice').textContent = '';
  el('pairingDrawingLabel').textContent = '安排配對中…';
  renderPairing();
  try {
    const [draft] = await Promise.all([
      request(`${roomApi}/fair-pairing?court=${match.court.id}`),
      playDrawAnimation(el('pairingDie'))
    ]);
    if (selectedMatch !== match) return;
    if (draft.generation !== match.court.generation) {
      el('pairingNotice').textContent = '場上名單已更新，請關閉後重開「下一場」。';
      return;
    }
    match.court = { ...match.court, waiting: draft.waiting };
    match.waiting = draft.waiting;
    el('matchInfo').textContent = `場上 ${match.court.playing.length} 人，待上場 ${draft.waiting.length} 人。`;
    match.pairing = draft.pairing;
    match.pairingNames = draft.names;
  } catch (error) {
    if (selectedMatch === match) el('pairingNotice').textContent = error.status ? error.message : '暫時無法取得配對，請再試一次。';
  } finally {
    if (selectedMatch === match) {
      match.drawing = false;
      renderPairing();
    }
  }
}

async function previewPairing(source) {
  const match = selectedMatch;
  if (match?.action !== 'advance' || match.drawing || !['waiting', 'idle'].includes(source)) return;
  const candidates = [...match[source]];
  if (candidates.length < 4 || (source === 'idle' && match.court.waiting.length)) return;
  for (let index = 0; index < 4; index++) {
    const random = index + Math.floor(Math.random() * (candidates.length - index));
    [candidates[index], candidates[random]] = [candidates[random], candidates[index]];
  }
  match.drawing = true;
  el('pairingNotice').textContent = '';
  el('pairingDrawingLabel').textContent = '抽籤中…';
  renderPairing();
  await playDrawAnimation(el('pairingDie'));
  if (selectedMatch !== match) return;
  match.drawing = false;
  match.pairing = { source, mode: 'random', players: candidates.slice(0, 4) };
  renderPairing();
}

function clearPairing() {
  selectedMatch.pairing = null;
  renderPairing();
}

function renderPairing() {
  const { pairing, drawing, court, waiting, idle } = selectedMatch;
  el('pairWaitingButton').disabled = drawing || waiting.length < 4;
  el('pairIdleButton').disabled = drawing || court.waiting.length > 0 || idle.length < 4;
  el('pairFairButton').disabled = drawing;
  el('pairingDrawing').hidden = !drawing;
  el('pairingPreview').hidden = drawing || !pairing;
  el('matchSubmit').disabled = drawing;
  el('matchSubmit').textContent = pairing ? '確認配對並上場' : '確認換場';
  if (!pairing) return;
  el('pairingModeLabel').textContent = pairing.mode === 'fair' ? '公平配對預覽' : '隨機配對預覽';
  const names = pairing.mode === 'fair' ? selectedMatch.pairingNames :
    pairing.players.map(id => getPlayerById(id)?.name ?? '已離開的球友');
  el('pairingTeamA').textContent = names.slice(0, 2).join('、');
  el('pairingTeamB').textContent = names.slice(2).join('、');
}

function submitMatch(action = selectedMatch?.action, recordRound = true) {
  if (!selectedMatch || selectedMatch.drawing) return;
  const match = selectedMatch;
  const { court, pairing } = match;
  const winner = recordRound ? el('matchWinner').value : '';
  const teamA = [...el('matchRoster').querySelectorAll('input:checked')].map(input => input.value);
  if (winner && teamA.length !== 2) { alert('請勾選 A 隊兩位球友。'); return; }
  void perform(async () => {
    try {
      await mutate(action, {
        court: court.id, generation: court.generation,
        waiting: court.waiting, complete: recordRound && court.playing.length > 0,
        ...(action === 'advance' && pairing ? { pairing } : {}),
        result: winner ? { winner, teamA } : null
      });
    } catch (error) {
      if (action !== 'advance' || pairing?.mode !== 'fair' || error.status !== 409 || selectedMatch !== match) throw error;
      clearPairing();
      el('pairingNotice').textContent = error.message;
      void synchronize();
      return;
    }
    closeMatch();
  });
}

const historyDate = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeZone: 'Asia/Taipei' });
const resultTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Taipei' });

function openMyHistory() {
  void perform(async () => {
    const { attendance, games, sessions, matches } = await request('/api/me/history');
    el('myHistoryContent').innerHTML = `
      <div class="history-summary"><span>累計出席 <strong>${attendance}</strong> 次</span><span>累計上場 <strong>${games}</strong> 場</span></div>
      <h4>近期出席</h4>
      <ul>${sessions.map(session => `<li>${historyDate.format(session.created)} · ${escapeHtml(session.name)} · ${session.games} 場</li>`).join('')}</ul>
      <h4>近期場次</h4>
      ${matches.length ? `<ul>${matches.map(match => `<li>
        ${resultTime.format(match.finished)} · ${escapeHtml(match.courtName)}
        ${match.partners.length ? `<br><small>搭檔 ${escapeHtml(match.partners.join('、'))}</small>` : ''}
      </li>`).join('')}</ul>` : '<p class="text-sm text-slate-500">還沒有已結算場次。</p>'}`;
    showEl('myHistoryModal');
  });
}

async function loadResults(append = false) {
  const { rows, next } = await request('/api/admin/results' + (append ? `?before=${resultCursor}` : ''));
  resultRows = append ? [...resultRows, ...rows] : rows;
  resultCursor = next;
  el('resultList').innerHTML = resultRows.length ? resultRows.map(row => `
    <article class="message-card" data-result="${row.id}">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <strong>${escapeHtml(row.roomName)} · ${escapeHtml(row.courtName)}</strong>
        <button type="button" onclick="editResult(${row.id})" class="border rounded-lg px-3 py-1 text-sm">更正</button>
      </div>
      <p data-result-winner class="text-xs text-slate-600">${resultTime.format(row.finished)} · ${row.winner} 隊勝</p>
      <p class="text-sm">A 隊 ${escapeHtml(row.teamA.join('、'))}<br>B 隊 ${escapeHtml(row.teamB.join('、'))}</p>
    </article>`).join('') : '<p class="message-empty">目前沒有已登記勝負的場次。</p>';
  el('resultMore').hidden = next === null;
}

function openResults() {
  void perform(async () => {
    el('resultsTitle').textContent = '更正勝負';
    await loadResults();
    closeResultEditor();
    showEl('resultsModal');
  });
}

function loadMoreResults() {
  if (resultCursor !== null) void perform(() => loadResults(true));
}

function editResult(id) {
  editingResult = resultRows.find(row => row.id === id);
  if (!editingResult) return;
  el('resultEditingLabel').textContent = `場次 #${id} · ${editingResult.courtName} · 目前 ${editingResult.winner} 隊勝`;
  el('correctedWinner').value = editingResult.winner === 'A' ? 'B' : 'A';
  el('correctionReason').value = '';
  el('resultStatus').textContent = '';
  el('resultEditor').hidden = false;
  el('correctionReason').focus();
}

function closeResultEditor() {
  editingResult = null;
  el('resultEditor').hidden = true;
}

function closeResults() {
  closeResultEditor();
  el('resultStatus').textContent = '';
  hideEl('resultsModal');
}

function submitResultCorrection() {
  if (!editingResult) return;
  const row = editingResult;
  void perform(async () => {
    const path = `/api/admin/results/${row.id}`;
    let latest;
    let message = '已儲存更正。';
    try {
      latest = await request(path, {
        version: row.version,
        winner: el('correctedWinner').value,
        reason: el('correctionReason').value
      });
    } catch (error) {
      if (error.status !== 409) throw error;
      latest = await request(path);
      message = '這場已由其他管理操作更新，請核對後再更正。';
    }
    Object.assign(row, latest);
    const card = el('resultList').querySelector(`[data-result="${row.id}"]`);
    card.querySelector('[data-result-winner]').textContent = `${resultTime.format(row.finished)} · ${row.winner} 隊勝`;
    if (editingResult === row) {
      closeResultEditor();
      card.querySelector('button').focus();
    }
    el('resultStatus').textContent = message;
  });
}

const activityLabels = {
  'admin-login': '管理員登入', 'admin-logout': '管理員登出', 'admin-password': '變更密碼',
  'edit-member': '更新球友資料', 'create-room': '開局', 'rename-room': '修改球局名稱', 'end': '結束球局',
  'check-in': '報到', 'withdraw-self': '自行取消報到', 'withdraw-player': '管理員取消報到',
  'set-check-in': '調整報到', 'nickname': '修改暱稱或等級', 'join': '加入候場', 'leave': '退出候場',
  'remove-waiting': '移出候場', 'random-join': '隨機排隊', 'add-court': '新增場地', rename: '修改場地名稱',
  'post-message': '張貼留言', 'delete-message': '刪除留言',
  'correct-result': '更正勝負',
  'player-advance': '球友結束或換場',
  'queue-player-advance': '開始結算倒數',
  'cancel-player-advance': '撤銷結算',
  advance: '換場', finish: '結算本場', 'close-court': '關閉場地', 'reopen-court': '重新開放場地'
};

function openActivity() {
  withAdmin(() => void perform(() => loadActivity(false)));
}

function closeActivity() {
  activityCursor = null;
  el('activityList').replaceChildren();
  hideEl('activityModal');
}

function loadMoreActivity() {
  if (activityCursor !== null) void perform(() => loadActivity(true));
}

async function loadActivity(append) {
  const { rows, next } = await request('/api/admin/activity' + (append ? `?before=${activityCursor}` : ''));
  const time = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Taipei' });
  const rendered = rows.map(row => {
    const role = row.actor_role === 'admin' ? '管理員' : row.actor_role === 'system' ? '系統' : '球友';
    const actor = [role, row.actor_name, row.actor_key?.slice(-6)].filter(Boolean).map(escapeHtml).join(' · ');
    return `<div class="rounded-lg border p-3 text-xs space-y-1">
      <div class="flex flex-wrap justify-between gap-1"><strong>${escapeHtml(activityLabels[row.action] ?? row.action)}</strong>
        <span>${time.format(row.time)} · ${row.success ? '成功' : '未執行'}</span></div>
      <p class="text-slate-600">${actor}${row.room ? ` · 球局 ${escapeHtml(row.room.slice(0, 8))}` : ''}</p>
      ${row.detail ? `<p class="text-slate-600 whitespace-pre-line">${escapeHtml(row.detail)}</p>` : ''}
    </div>`;
  }).join('');
  if (append) el('activityList').insertAdjacentHTML('beforeend', rendered);
  else el('activityList').innerHTML = rendered || '<p class="text-sm text-slate-500">目前沒有操作紀錄。</p>';
  activityCursor = next;
  el('activityMore').hidden = next === null;
  showEl('activityModal');
}

const boardTabs = [...el('roomBoardTabs').querySelectorAll('[role="tab"]')];
const messageTime = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' });

function renderRoomMessages() {
  const canPost = sessionConfigured && Boolean(currentUserId);
  el('messageForm').hidden = !canPost;
  el('messagePostHint').hidden = canPost;
  const signature = JSON.stringify(roomMessages);
  if (signature === renderedMessages) return;
  renderedMessages = signature;
  el('messageList').innerHTML = roomMessages.length ? roomMessages.map(message => `
    <article class="message-card" data-message="${message.id}">
      <header class="message-header">
        ${avatarBadge(message.avatar)}
        <strong>${escapeHtml(message.name)}</strong>
        <time datetime="${new Date(message.created).toISOString()}">${messageTime.format(message.created)}</time>
        ${message.canDelete ? `<button type="button" onclick="removeRoomMessage(${message.id})">刪除</button>` : ''}
      </header>
      <p>${escapeHtml(message.text)}</p>
    </article>`).join('') : '<p class="message-empty">還沒有留言。</p>';
}

function sendRoomMessage() {
  const input = el('messageText');
  const draft = input.value;
  void perform(async () => {
    const button = el('messageSend');
    button.disabled = true;
    try {
      await mutate('post-message', { text: draft });
      if (input.value === draft) input.value = '';
      showPlayerFeedback('saved', '留言已送出');
    } finally {
      button.disabled = false;
    }
  });
}

function removeRoomMessage(id) {
  if (confirm('確定刪除這則留言？')) void perform(async () => {
    await mutate('delete-message', { message: id });
    showPlayerFeedback('leaving', '已刪除留言');
  });
}

function selectBoardTab(selected, animate = false) {
  const changed = selected.getAttribute('aria-selected') !== 'true';
  for (const tab of boardTabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    el(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (changed && animate) {
    playMotion(el(selected.getAttribute('aria-controls')), [
      { opacity: .55, transform: 'translateY(5px)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 190, easing: 'ease-out' });
  }
}

boardTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectBoardTab(tab, true));
  tab.addEventListener('keydown', event => {
    const count = boardTabs.length;
    const nextIndex = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = boardTabs[nextIndex];
    selectBoardTab(next, true);
    next.focus();
  });
});

function render() {
  const ended = roomStatus === 'ended';
  for (const id of ['roomStats', 'roomIdentity']) el(id).hidden = ended;
  el('roomBoardTabs').hidden = !sessionConfigured;
  el('idleSection').hidden = !sessionConfigured;
  if (!sessionConfigured) selectBoardTab(boardTabs[0]);
  renderHeaderStats();
  renderRandomQueue();
  renderCourts();
  renderPublicRegisteredList();
  renderIdlePlayers();
  renderRoomMessages();
  updateCheckInCount();
  document.querySelectorAll('[data-open-room]').forEach(node => { node.hidden = !sessionConfigured; });
  document.querySelectorAll('[data-check-in]').forEach(node => { node.hidden = !checkInOpen || Boolean(currentUserId); });
  document.querySelectorAll('[data-admin-room]').forEach(node => { node.hidden = !(isAdmin && sessionConfigured); });
  el('checkInToggleButton').textContent = checkInOpen ? '截止報到' : '重新開放報到';
  el('nicknameButton').hidden = !(sessionConfigured && currentUserId);
  el('withdrawOwnButton').hidden = !(sessionConfigured && currentUserId);
  if (!sessionConfigured || !currentUserId) closeNicknameEditor();
  el('setupButton').hidden = sessionConfigured || roomStatus === 'missing';
  el('adminButton').textContent = isAdmin ? '管理員登出' : '管理員登入';
  el('archiveSaveButton').hidden = !(isAdmin && roomId && ended);
  el('activityButton').hidden = !isAdmin;
  el('feedbackInboxButton').hidden = !isAdmin;
  el('resultsButton').hidden = !isAdmin;
  el('myHistoryButton').hidden = !hasPlayer;
  if (!hasPlayer) hideEl('myHistoryModal');
  if (!isAdmin) {
    if (el('feedbackInbox').open) el('feedbackInbox').close();
    closeResults();
    closeActivity();
    closeMatch();
  }
  if (!checkInOpen) closeCheckInModal();
  if (!sessionConfigured) closeMatch();
  if (!sessionConfigured && el('playerRoundDialog').open) el('playerRoundDialog').close();
  if (!sessionConfigured || !isAdmin) closeCourtNameEditor();
}

function stopRoomStream() {
  eventStream?.close();
  eventStream = undefined;
  live = false;
}

function canSyncRoom() {
  return !document.hidden && navigator.onLine && roomStatus !== 'ended' && roomStatus !== 'missing';
}

function resumeRoomSync() {
  if (!canSyncRoom()) {
    stopRoomStream();
    return;
  }
  if (!eventStream) {
    const address = new URL(roomApi + '/live', location.origin);
    address.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const stream = new WebSocket(address);
    eventStream = stream;
    stream.addEventListener('message', packet => {
      if (eventStream !== stream || !canSyncRoom()) return;
      live = true;
      const update = JSON.parse(packet.data);
      if (update.revision !== revision) void synchronize();
      else connection('即時同步中');
    });
    stream.addEventListener('close', () => {
      if (eventStream !== stream) return;
      stopRoomStream();
      if (canSyncRoom()) connection('重新同步中');
    });
  }
  void synchronize();
}

function startConnection() {
  render();
  if (!roomId) {
    void synchronize();
    return;
  }
  resumeRoomSync();
  setInterval(() => {
    if (canSyncRoom() && Date.now() - lastSyncStarted >= (live ? 60_000 : 5_000)) resumeRoomSync();
  }, 5000);
  window.addEventListener('online', resumeRoomSync);
  window.addEventListener('offline', stopRoomStream);
  document.addEventListener('visibilitychange', resumeRoomSync);
}

function renderHeaderStats() {
  const badge = document.getElementById('sessionStatusBadge');
  const courtCount = el('sessionCourtCount');
  courtCount.hidden = !sessionConfigured;
  courtCount.textContent = `${courts.length} 面場地`;
  if (sessionConfigured) {
    badge.textContent = checkInOpen ? '報到開放中' : '報到已截止';
  } else {
    badge.textContent = roomStatus === 'ended' ? '球局已結束' : '尚未開局';
  }

  const currentP = getPlayerById(currentUserId);
  const identityAvatar = el('identityAvatar');
  identityAvatar.hidden = !currentP;
  identityAvatar.style.cssText = avatarStyle(currentP?.avatar ?? 0);
  document.getElementById('currentUserNameDisplay').textContent = currentP ? `${currentP.name} (${currentP.level})` : '未報到';
  document.getElementById('statMaxLimit').textContent = sessionConfigured ? maxPlayersLimit : '--';

  let playingSet = new Set();
  let waitingSet = new Set();
  courts.forEach(c => {
    c.playing.forEach(id => playingSet.add(id));
    c.waiting.forEach(id => waitingSet.add(id));
  });

  document.getElementById('statTotal').textContent = players.length;
  document.getElementById('statPlaying').textContent = playingSet.size;
  document.getElementById('statWaiting').textContent = waitingSet.size;
  const idleCount = sessionConfigured ? players.filter(p => !playingSet.has(p.id) && !waitingSet.has(p.id)).length : 0;
  document.getElementById('statIdle').textContent = idleCount >= 0 ? idleCount : 0;
}

function pixelPlayer(player, className, team = '') {
  const name = escapeHtml(player.name);
  const self = player.id === currentUserId;
  return `
    <div class="pixel-player ${className}${team ? ' pixel-team-' + team.toLowerCase() : ''}${self ? ' pixel-player-self' : ''}" data-player="${player.id}"
         title="${name} · ${player.level} · ${player.gamesPlayed} 場">
      <span class="pixel-player-name">${name}${self ? '（我）' : ''}</span>
      <span class="pixel-doll" aria-hidden="true" style="${avatarStyle(player.avatar)}">
        <span class="pixel-doll-sprite"></span>
      </span>
    </div>`;
}

function courtScenesForRoom(id) {
  const scenes = Array.from({ length: 10 }, (_, index) => index);
  let seed = Number.parseInt(id?.slice(0, 8) ?? '0', 16);
  // The room ID fixes the shuffle across browsers and live updates.
  for (let index = scenes.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const slot = Math.floor(seed / 4294967296 * (index + 1));
    [scenes[index], scenes[slot]] = [scenes[slot], scenes[index]];
  }
  return scenes;
}

function renderCourts() {
  const container = document.getElementById('courtsContainer');

  if (!sessionConfigured || courts.length === 0) {
    container.innerHTML = `
      <div class="col-span-full bg-white p-8 rounded-xl border border-dashed border-slate-300 text-center space-y-3 shadow-sm">
        <span class="text-3xl">⚠️</span>
        <h3 class="font-bold text-slate-700">${roomStatus === 'ended' ? '本球局已結束' : roomStatus === 'missing' ? '找不到球局' : '尚未開局'}</h3>
        ${roomStatus === 'new' ? '<p class="text-xs text-slate-500">由管理員設局後開放報到。</p>' : '<a href="/?home=1" class="text-sm text-emerald-700 underline">回首頁</a>'}
      </div>
    `;
    return;
  }

  const userWaitingCourt = getPlayerWaitingCourt(currentUserId);
  const previousCards = new Map([...container.querySelectorAll('.pixel-court-card')].map(card => [Number(card.dataset.court), {
    playing: new Set([...card.querySelectorAll('.pixel-on-court')].map(player => player.dataset.player)),
    detailsOpen: card.querySelector('details')?.open,
  }]));

  container.innerHTML = courts.map(court => {
    const editNameButton = isAdmin ? `<button onclick="openCourtNameEditor(${court.id})" aria-label="修改場地名稱" title="修改場地名稱" class="text-slate-400 hover:text-white text-xs px-1">✏️</button>` : '';
    if (court.closed) {
      return `
        <div data-court="${court.id}" class="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
          <div class="bg-slate-700 text-white px-4 py-3 font-bold"><span>${escapeHtml(court.name)}</span> ${editNameButton}</div>
          <div class="p-4 flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm font-semibold text-slate-600">場地已關閉</span>
            ${isAdmin ? `<button onclick="reopenCourt(${court.id})" class="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-bold text-white">重新開放</button>` : ''}
          </div>
        </div>`;
    }
    const isUserWaitingHere = court.waiting.includes(currentUserId);
    const isUserLockedElsewhere = userWaitingCourt && userWaitingCourt.id !== court.id;
    const isWaitingFull = court.waiting.length >= 4;
    const playingOrder = court.teamA
      ? [...court.teamA, ...court.playing.filter(id => !court.teamA.includes(id))]
      : court.playing;
    const lineup = playingOrder.map(getPlayerById).filter(Boolean);
    const bench = court.waiting.map(getPlayerById).filter(Boolean);
    const previous = previousCards.get(court.id);
    const canComplete = (court.playing.includes(currentUserId) || isUserWaitingHere) &&
      (lineup.length > 0 || canStartWaiting(court));
    const scene = courtScenes[court.id - 1];
    const sceneStyle = scene ? ` style="--arena-scene:url('/pixel-court-${scene}.webp')"` : '';

    let actionButtonHtml = '';
    if (!currentUserId && !checkInOpen) {
      actionButtonHtml = '<button disabled class="w-full py-2 bg-slate-200 text-slate-500 font-medium rounded-lg text-sm">本球局已截止報到</button>';
    } else if (isUserWaitingHere) {
      actionButtonHtml = `<button onclick="leaveWaiting(${court.id})" class="w-full py-2 bg-rose-500 hover:bg-rose-600 text-white font-semibold rounded-lg text-sm transition shadow-sm">退出本場待上場名單</button>`;
    } else if (isUserLockedElsewhere) {
      actionButtonHtml = `<button disabled class="w-full py-2 bg-slate-200 text-slate-400 font-medium rounded-lg text-sm cursor-not-allowed">已排隊於別場（需先退出）</button>`;
    } else if (isWaitingFull) {
      actionButtonHtml = `<button disabled class="w-full py-2 bg-slate-200 text-slate-400 font-medium rounded-lg text-sm cursor-not-allowed">本場待上場已額滿 (4/4)</button>`;
    } else {
      actionButtonHtml = `<button onclick="joinWaiting(${court.id})" class="w-full py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-sm transition shadow-sm">+ 我要排這場（待上場）</button>`;
    }

    return `
      <div data-court="${court.id}" class="pixel-court-card bg-white border border-slate-200 flex flex-col">
        <div class="court-heading px-4 py-3 flex justify-between items-center gap-2">
          <div class="flex items-center gap-1.5 overflow-hidden">
            <span class="court-number" aria-hidden="true">${String(court.id).padStart(2, '0')}</span>
            <span class="font-bold text-base truncate">${escapeHtml(court.name)}</span>
            ${editNameButton}
          </div>
          ${court.pendingRound ? '<span class="court-status">結算倒數</span>' : isAdmin ? `<button onclick="openMatch(${court.id})" class="bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-xs px-2.5 py-1.5 rounded-md transition whitespace-nowrap shadow">
            🔒 下一場
          </button>` : canComplete ? `<button type="button" onclick="openPlayerRound(${court.id}, ${court.generation})"
            class="player-round-button">${lineup.length ? '打完了' : '開始下一場'}</button>` :
            `<span class="court-status">${court.playing.length ? '比賽中' : '空場'}</span>`}
        </div>

        <div class="pixel-court-content">
          ${court.pendingRound ? `<div class="round-countdown" data-round-due="${court.pendingRound.due}">
            <strong class="round-countdown-time">結算倒數</strong>
            ${court.pendingRound.canCancel ? `<button type="button" onclick="cancelPlayerRound(${court.id})">撤銷</button>` : ''}
          </div>` : ''}
          <div class="pixel-arena${lineup.length === 4 ? ' pixel-arena-rally' : ''}"${sceneStyle} role="group" aria-label="場上 ${lineup.length} 人">
            ${court.teamA ? '<strong class="court-team pixel-side-a">A 隊</strong><strong class="court-team pixel-side-b">B 隊</strong>' : ''}
            ${lineup.map((player, index) => {
              const entering = previous && !previous.playing.has(player.id) ? ' pixel-entering' : '';
              return pixelPlayer(player, `pixel-on-court pixel-position-${index}${entering}`,
                court.teamA ? (court.teamA.includes(player.id) ? 'A' : 'B') : '');
            }).join('')}
            ${lineup.length === 4 ? '<span class="pixel-shuttle" aria-hidden="true"></span>' : ''}
            ${lineup.length ? '' : '<span class="pixel-court-empty">目前場上空置</span>'}
          </div>
          <section class="pixel-bench" aria-label="下一場候場">
            <div class="pixel-queue-title"><strong>下一場候場</strong><span>${bench.length} / 4</span></div>
            <div class="pixel-bench-slots">
              ${Array.from({ length: 4 }, (_, index) => {
                const player = bench[index];
                if (!player) return '<div class="pixel-seat-empty">空位</div>';
                return `<div class="pixel-seat">
                  ${pixelPlayer(player, 'pixel-seated')}
                  ${isAdmin ? `<button type="button" onclick="removeWaitingPlayer(${court.id}, '${player.id}')" aria-label="將 ${escapeHtml(player.name)} 移出候場" class="pixel-remove">移出</button>` : ''}
                </div>`;
              }).join('')}
            </div>
          </section>
          ${lineup.length || bench.length ? `<details class="pixel-player-details"${previous?.detailsOpen ? ' open' : ''}>
            <summary>場次與等級</summary>
            <ul>${[...lineup, ...bench].map(player => `<li>${escapeHtml(player.name)} · ${player.level} · ${player.gamesPlayed} 場</li>`).join('')}</ul>
          </details>` : ''}
        </div>

        <div class="px-4 pb-4 space-y-2">
          ${actionButtonHtml}
          ${isAdmin ? `<div class="text-right"><button onclick="openMatch(${court.id}, 'close-court')" class="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700">關閉場地</button></div>` : ''}
        </div>
      </div>
    `;
  }).join('');
  refreshRoundCountdowns();
}

function renderPublicRegisteredList() {
  const container = document.getElementById('publicRegisteredList');
  const badge = document.getElementById('registeredCountBadge');
  badge.textContent = `${players.length} 人`;

  if (roomStatus === 'ended') {
    container.replaceChildren();
    return;
  }
  if (!sessionConfigured) {
    container.innerHTML = `<span class="text-xs text-slate-400">尚未開局</span>`;
    return;
  }

  if (players.length === 0) {
    container.innerHTML = '<span class="text-xs text-slate-500">目前沒有已報到的球友。</span>';
    return;
  }

  container.innerHTML = players.map(p => {
    const isMe = p.id === currentUserId;
    return `
      <div class="px-3 py-1.5 rounded-xl text-xs font-medium transition flex items-center gap-2 ${isMe ? 'bg-slate-800 text-white shadow-sm' : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'}">
        <div>
          ${avatarBadge(p.avatar)} <span class="font-bold">${escapeHtml(p.name)}</span> <span class="opacity-75">(${p.level})</span>
        </div>
        <span class="px-1.5 py-0.5 rounded-full ${isMe ? 'bg-slate-600 text-slate-200' : 'bg-slate-100 text-slate-500 text-[10px]'}">已打${p.gamesPlayed}場</span>
        ${isAdmin && sessionConfigured ? `<button type="button" onclick="withdrawCheckIn('${p.id}')" aria-label="取消 ${escapeHtml(p.name)} 的報到" class="rounded-lg bg-rose-50 px-2 py-1 font-semibold text-rose-700">取消報到</button>` : ''}
      </div>
    `;
  }).join('');
}

function renderIdlePlayers() {
  const container = document.getElementById('idlePlayersContainer');
  if (!sessionConfigured) {
    container.innerHTML = `<span class="text-xs text-slate-400">請先由管理者開局後方可顯示排隊區</span>`;
    return;
  }

  const idlePlayers = idlePlayerIds().map(getPlayerById);

  if (idlePlayers.length === 0) {
    container.innerHTML = `<span class="text-xs text-slate-400">目前所有報到球員皆已在場上或排隊中</span>`;
    return;
  }

  container.innerHTML = idlePlayers.map(p => {
    const isMe = p.id === currentUserId;
    return `
      <div class="px-3 py-1.5 rounded-xl text-xs font-medium transition flex items-center gap-2 ${isMe ? 'bg-slate-800 text-white shadow-sm' : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'}">
        <div>
          ${avatarBadge(p.avatar)} <span class="font-bold">${escapeHtml(p.name)}</span> <span class="opacity-75">(${p.level})</span>
        </div>
        <span class="px-1.5 py-0.5 rounded-full ${isMe ? 'bg-slate-600 text-slate-200' : 'bg-slate-100 text-slate-500 text-[10px]'}">${p.gamesPlayed}場</span>
      </div>
    `;
  }).join('');
}


setupAvatarPicker('checkInAvatars');
setupAvatarPicker('nicknameAvatars');
startConnection();
