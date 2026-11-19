const archiveStatus = message => { document.getElementById('archiveStatus').textContent = message; };

function archiveStorage() {
  return new Promise((resolve, reject) => {
    const pending = indexedDB.open('asu-badminton-archives', 1);
    pending.onupgradeneeded = () => pending.result.createObjectStore('rooms', { keyPath: 'id' });
    pending.onsuccess = () => resolve(pending.result);
    pending.onerror = () => reject(pending.error);
  });
}

async function useArchiveStore(mode, callback) {
  const db = await archiveStorage();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('rooms', mode);
      const operation = callback(tx.objectStore('rooms'));
      tx.oncomplete = () => resolve(operation.result);
      tx.onabort = () => reject(tx.error ?? new Error('手機儲存失敗。'));
      tx.onerror = () => reject(tx.error ?? new Error('手機儲存失敗。'));
    });
  } finally {
    db.close();
  }
}

function verifyArchive(data) {
  if (data?.version !== 1 || !/^[a-f0-9]{24}$/.test(data.id ?? '') ||
      typeof data.name !== 'string' || data.name.length > 32 ||
      !Number.isFinite(data.ended) || !Number.isFinite(data.created) ||
      !['players', 'matches', 'participants', 'activity'].every(key => Array.isArray(data[key])) ||
      !data.players.every(player => player && typeof player.name === 'string' && Number.isInteger(player.games)) ||
      !data.matches.every(match => match && typeof match.court === 'string' && Number.isInteger(match.id))) {
    throw new Error('這個檔案不是阿蘇羽球的戰績備份。');
  }
  return data;
}

async function saveRoomArchive(id) {
  const archive = verifyArchive(await request('/api/rooms/' + id + '/archive'));
  await useArchiveStore('readwrite', store => store.put(archive));
  return archive;
}

function archiveButton(name, callback) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rounded border px-2 py-1 text-sm';
  button.textContent = name;
  button.onclick = callback;
  return button;
}

function downloadArchive(data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'asu-badminton-' + data.id + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function showArchiveDetails(data) {
  const panel = document.getElementById('archiveDetails');
  const title = document.createElement('h3');
  title.textContent = data.name + ' · ' + data.matches.length + ' 場';
  const players = document.createElement('ul');
  for (const player of data.players) {
    const row = document.createElement('li');
    row.textContent = player.name + ' · ' + player.games + ' 場';
    players.append(row);
  }
  const matches = document.createElement('ul');
  for (const match of data.matches) {
    const row = document.createElement('li');
    row.textContent = match.court + ' · ' + (match.winner ? match.winner + ' 隊勝' : '只計場次');
    matches.append(row);
  }
  panel.replaceChildren(title, players, matches);
  panel.hidden = false;
}

async function renderArchives() {
  const list = document.getElementById('archiveList');
  list.replaceChildren();
  document.getElementById('archiveDetails').hidden = true;
  const saved = await useArchiveStore('readonly', store => store.getAll());
  const rows = new Map(saved.map(data => [data.id, { ...data, local: true }]));
  if (isAdmin && navigator.onLine) {
    try {
      for (const data of await request('/api/admin/archives')) {
        rows.set(data.id, { ...rows.get(data.id), ...data, remote: true });
      }
    } catch {
      archiveStatus('暫時讀不到雲端球局，仍可使用這支裝置的備份。');
    }
  }
  if (!rows.size) archiveStatus('這支裝置目前沒有戰績備份。');
  for (const data of [...rows.values()].sort((a, b) => b.ended - a.ended)) {
    const row = document.createElement('li');
    row.className = 'flex flex-wrap items-center gap-2 py-2';
    row.append(data.name + ' · ' + new Date(data.ended).toLocaleDateString('zh-TW'));
    if (data.local) row.append(archiveButton('查看', () => showArchiveDetails(data)),
      archiveButton('下載 JSON', () => {
        const { local, remote, ...archive } = data;
        downloadArchive(archive);
      }));
    if (data.remote) row.append(archiveButton(data.local ? '重新同步戰績' : '存到手機', async () => {
      try {
        await saveRoomArchive(data.id);
        archiveStatus('戰績已存到這支手機。');
        await renderArchives();
      } catch (error) { archiveStatus(error.message); }
    }));
    list.append(row);
  }
}

async function openArchives() {
  const dialog = document.getElementById('archivesDialog');
  if (!dialog.open) dialog.showModal();
  archiveStatus('');
  try { await renderArchives(); }
  catch { archiveStatus('無法開啟此瀏覽器的儲存空間。'); }
}

function saveCurrentArchive() {
  void perform(async () => {
    await saveRoomArchive(roomId);
    await openArchives();
    archiveStatus('戰績已存到這支手機。');
  });
}

document.getElementById('archiveImport').addEventListener('change', async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  try {
    if (file.size > 5_000_000) throw new Error('備份檔超過 5 MB。');
    const data = verifyArchive(JSON.parse(await file.text()));
    if ((await useArchiveStore('readonly', store => store.get(data.id))) &&
        !confirm('這支裝置已經有這場球局的備份。要用匯入的檔案覆蓋嗎？')) return;
    await useArchiveStore('readwrite', store => store.put(data));
    await renderArchives();
    archiveStatus('戰績已匯入。');
  } catch (error) { archiveStatus(error instanceof SyntaxError ? '備份檔不是有效的 JSON。' : error.message); }
});
