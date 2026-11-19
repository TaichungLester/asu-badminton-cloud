'use strict';

const feedbackLabels = { new: '待處理', review: '處理中', done: '已完成' };
const feedbackForm = el('feedbackForm');
const feedbackInbox = el('feedbackInbox');
const feedbackFilter = el('feedbackFilter');
const feedbackRows = el('feedbackRows');
const feedbackMore = el('feedbackMore');
let feedbackCursor = null;
let feedbackLoad = 0;

function openFeedback() {
  el('feedbackDialog').showModal();
}

feedbackForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = feedbackForm.querySelector('[type="submit"]');
  const status = el('feedbackStatus');
  submit.disabled = true;
  status.textContent = '送出中…';
  try {
    const { kind, message } = Object.fromEntries(new FormData(feedbackForm));
    const receipt = await request('/api/feedback', { kind, message });
    feedbackForm.reset();
    status.textContent = '回報已送出 · #' + receipt.id;
  } catch (error) {
    status.textContent = error.status ? error.message : '暫時無法送出，請稍後再試。';
  } finally {
    submit.disabled = false;
  }
});

function feedbackRow(record) {
  const item = document.createElement('li');
  item.className = 'rounded-lg border border-slate-200 p-3';
  const title = document.createElement('strong');
  const kind = record.kind === 'problem' ? '問題回報' : '改善建議';
  title.textContent = '#' + record.id + ' · ' + kind + ' · ' + new Date(record.created).toLocaleString('zh-TW');
  const content = document.createElement('p');
  content.textContent = record.body;
  content.style.whiteSpace = 'pre-wrap';
  content.style.overflowWrap = 'anywhere';
  const status = document.createElement('select');
  status.setAttribute('aria-label', '回報 #' + record.id + ' 處理狀態');
  status.className = 'rounded border p-2 text-sm';
  for (const [value, label] of Object.entries(feedbackLabels)) status.add(new Option(label, value));
  status.value = record.status;
  status.addEventListener('change', async () => {
    status.disabled = true;
    try {
      await request('/api/admin/feedback/' + record.id, { status: status.value });
      await loadFeedback();
    } catch (error) {
      status.value = record.status;
      el('feedbackInboxStatus').textContent = error.status ? error.message : '暫時無法更新狀態。';
    } finally {
      status.disabled = false;
    }
  });
  item.append(title, content, status);
  return item;
}

async function loadFeedback(append = false) {
  const load = ++feedbackLoad;
  const status = el('feedbackInboxStatus');
  feedbackMore.disabled = true;
  if (!append) {
    feedbackCursor = null;
    feedbackRows.replaceChildren();
    feedbackMore.hidden = true;
  }
  status.textContent = '載入中…';
  try {
    const query = new URLSearchParams({ status: feedbackFilter.value });
    if (append && feedbackCursor) query.set('before', feedbackCursor);
    const result = await request('/api/admin/feedback?' + query);
    if (load !== feedbackLoad || !feedbackInbox.open) return;
    feedbackRows.append(...result.rows.map(feedbackRow));
    feedbackCursor = result.next;
    feedbackMore.hidden = !feedbackCursor;
    status.textContent = feedbackRows.children.length ? '' : '目前沒有這個狀態的回報。';
  } catch (error) {
    if (load === feedbackLoad) status.textContent = error.status ? error.message : '暫時無法載入回報。';
  } finally {
    if (load === feedbackLoad) feedbackMore.disabled = false;
  }
}

function openFeedbackInbox() {
  if (!isAdmin) return;
  feedbackInbox.showModal();
  void loadFeedback();
}

feedbackFilter.addEventListener('change', () => void loadFeedback());
feedbackMore.addEventListener('click', () => void loadFeedback(true));
feedbackInbox.addEventListener('close', () => {
  ++feedbackLoad;
  feedbackRows.replaceChildren();
});
