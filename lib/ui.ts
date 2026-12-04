/** Label for a log's draft state, shown in the Logs table.
 *
 *  Defined here rather than inside the page's `<script>` string so it can be
 *  tested as a function: it is the only place the admin learns that a client
 *  died before deciding, which is the state worth noticing. Its source is
 *  interpolated into the page below via `.toString()`, so there is one copy.
 *
 *  `official` returns empty on purpose — the common case should add no noise.
 *  The countdown rounds up, so a window with 400ms left still reads "còn 1p"
 *  rather than claiming 0. */
export function stateLabel(item: { state: string; confirmMsLeft?: number }): string {
  if (item.state === 'confirmed') return '✓ client xác nhận giữ';
  if (item.state === 'unanswered') return '⚠ client không trả lời';
  if (item.state === 'pending') {
    return '⏳ draft (còn ' + Math.max(1, Math.ceil((item.confirmMsLeft || 0) / 60000)) + 'p)';
  }
  return '';
}

export const ADMIN_HTML = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Halagames device + logs</title>
<style>
  body{font:14px/1.5 system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e6e6}
  h1{font-size:18px;margin:0 0 4px}
  .muted{color:#9aa4b2}
  #status{margin:12px 0;padding:10px 12px;border-radius:8px;background:#1a1d24}
  #status.bad{background:#3a1b1b}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-top:16px}
  .card{background:#1a1d24;border-radius:10px;padding:14px}
  .card h2{font-size:15px;margin:0 0 8px;text-transform:capitalize}
  ul{list-style:none;margin:0;padding:0;max-height:420px;overflow:auto}
  li{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid #262a33}
  button{background:#2a2f3a;color:#e6e6e6;border:0;border-radius:6px;padding:5px 9px;cursor:pointer}
  button:hover{background:#39404e}
  button:disabled{opacity:.5;cursor:default}
  a.btn{background:#2a2f3a;color:#e6e6e6;border-radius:6px;padding:5px 9px;text-decoration:none;display:inline-block}
  a.btn:hover{background:#39404e}
  form{display:flex;gap:6px;margin-top:10px}
  input{flex:1;background:#0f1115;border:1px solid #2a2f3a;border-radius:6px;padding:6px 8px;color:#e6e6e6}
  .hits{font-size:12px;color:#9aa4b2;min-width:34px;text-align:right}
  .zero{color:#e07a5f}
  .bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  nav{display:flex;gap:6px;margin:0 0 4px;border-bottom:1px solid #262a33}
  nav button{border-radius:6px 6px 0 0;background:transparent;color:#9aa4b2;padding:8px 14px}
  nav button.on{background:#1a1d24;color:#e6e6e6}
  .panel[hidden]{display:none}
  table{width:100%;border-collapse:collapse;margin-top:12px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #262a33;white-space:nowrap}
  th{color:#9aa4b2;font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  tbody tr:hover{background:#1a1d24}
  .filters{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px}
  .filters input{flex:0 1 200px}
  dialog{background:#1a1d24;color:#e6e6e6;border:1px solid #2a2f3a;border-radius:10px;padding:16px;width:min(900px,92vw)}
  dialog::backdrop{background:rgba(0,0,0,.6)}
  pre{background:#0f1115;border:1px solid #2a2f3a;border-radius:8px;padding:12px;max-height:60vh;overflow:auto;white-space:pre-wrap;word-break:break-word;margin:10px 0}
  .dlg-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
</style>
</head>
<body>
<h1>Halagames device + logs</h1>

<nav>
  <button id="tab-devices" class="on">Device lists</button>
  <button id="tab-logs">Logs</button>
</nav>

<section class="panel" id="panel-devices">
  <div class="muted">Marketing Name khớp keyword → gom Model. Nguồn: Google supported_devices.csv</div>
  <div class="muted">Khớp tới hết từ: <code>Galaxy A5</code> ăn <code>Galaxy A5 (2016)</code>, không ăn <code>Galaxy A50</code>. Thêm <code>*</code> để ăn cả series: <code>Galaxy Tab S*</code> ăn <code>Galaxy Tab S10 Ultra</code>.</div>
  <div id="status">Đang tải…</div>
  <div class="bar">
    <button id="run">Chạy lại ngay</button>
    <button id="preview">Đếm số model / keyword</button>
    <a class="muted" href="/devices.json" target="_blank">/devices.json</a>
  </div>
  <div class="grid" id="grid"></div>
</section>

<section class="panel" id="panel-logs" hidden>
  <div class="muted">Metadata ở Cloudflare D1, nội dung ở R2 dưới <code>logs/{gameId}/{ngày}/{id}.txt</code>. Giữ 14 ngày rồi tự xoá.</div>
  <div class="filters">
    <input id="f-game" placeholder="gameId (khớp gần đúng)" maxlength="40">
    <input id="f-level" placeholder="levelId (khớp gần đúng)" maxlength="40">
    <input id="f-type" placeholder="type (khớp gần đúng)" maxlength="40">
    <button id="f-sort">Mới nhất ↓</button>
    <button id="f-reload">Tải lại</button>
    <span class="muted" id="log-count"></span>
  </div>
  <table>
    <thead><tr><th>Thời gian</th><th>gameId</th><th>levelId</th><th>type</th><th>trạng thái</th><th></th></tr></thead>
    <tbody id="log-rows"></tbody>
  </table>
  <div class="bar" style="margin-top:12px">
    <button id="p-prev">← Trước</button>
    <span class="muted" id="p-info"></span>
    <button id="p-next">Sau →</button>
  </div>
</section>

<dialog id="dlg">
  <div class="dlg-head">
    <strong id="dlg-title">Log</strong>
    <span>
      <button id="dlg-copy">Copy</button>
      <button id="dlg-close">Đóng</button>
    </span>
  </div>
  <div class="muted" id="dlg-meta"></div>
  <pre id="dlg-body"></pre>
</dialog>

<script>
const LISTS = ['flagship','expensive','bad'];
let hits = null;

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.status);
  return data;
}
const post = (body) => api('/api/admin', {
  method: 'POST',
  headers: {'content-type': 'application/json'},
  body: JSON.stringify(body)
});
const state = () => api('/api/admin?action=state');

function renderStatus(lastRun) {
  const el = document.getElementById('status');
  el.className = '';
  if (!lastRun) { el.textContent = 'Chưa chạy lần nào.'; return; }
  if (!lastRun.ok) {
    el.className = 'bad';
    el.textContent = 'LỖI lúc ' + lastRun.finishedAt + ' (' + lastRun.trigger + '): ' + lastRun.error;
    return;
  }
  const c = lastRun.counts || {};
  el.textContent = 'OK lúc ' + lastRun.finishedAt + ' (' + lastRun.trigger + ', ' +
    lastRun.durationMs + 'ms, ' + lastRun.rowCount + ' dòng CSV) — ' +
    LISTS.map(n => n + ': ' + (c[n] ?? 0)).join(' · ');
}

function renderLists(keywords) {
  const grid = document.getElementById('grid');
  grid.textContent = '';
  for (const name of LISTS) {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h2');
    h.textContent = name + ' (' + keywords[name].length + ')';
    card.appendChild(h);

    const ul = document.createElement('ul');
    for (const kw of keywords[name]) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = kw;
      li.appendChild(span);
      if (hits) {
        const n = hits[kw] ?? 0;
        const badge = document.createElement('span');
        badge.className = 'hits' + (n === 0 ? ' zero' : '');
        badge.textContent = String(n);
        li.appendChild(badge);
      }
      const del = document.createElement('button');
      del.textContent = 'x';
      del.onclick = () => mutate({action:'delete', list:name, keyword:kw});
      li.appendChild(del);
      ul.appendChild(li);
    }
    card.appendChild(ul);

    const form = document.createElement('form');
    const input = document.createElement('input');
    input.placeholder = 'thêm keyword, hậu tố * = cả series';
    input.maxLength = 80;
    const add = document.createElement('button');
    add.textContent = 'Thêm';
    form.append(input, add);
    form.onsubmit = (e) => {
      e.preventDefault();
      if (input.value.trim()) mutate({action:'add', list:name, keyword:input.value});
    };
    card.appendChild(form);
    grid.appendChild(card);
  }
}

function busy(on) {
  document.querySelectorAll('#panel-devices button').forEach(b => b.disabled = on);
}

async function mutate(body) {
  busy(true);
  try {
    const data = await post(body);
    renderLists(data.keywords);
    renderStatus(data.lastRun);
  } catch (e) {
    alert('Lỗi: ' + e.message);
  } finally { busy(false); }
}

document.getElementById('run').onclick = async () => {
  busy(true);
  try { renderStatus((await post({action: 'run'})).lastRun); }
  catch (e) { alert('Lỗi: ' + e.message); }
  finally { busy(false); }
};

document.getElementById('preview').onclick = async () => {
  busy(true);
  try {
    hits = (await api('/api/admin?action=preview')).hits;
    renderLists((await state()).keywords);
  } catch (e) { alert('Lỗi: ' + e.message); }
  finally { busy(false); }
};

/* ---------- tabs ---------- */
const TABS = ['devices','logs'];
let logsLoaded = false;
function showTab(which) {
  for (const t of TABS) {
    document.getElementById('panel-' + t).hidden = t !== which;
    document.getElementById('tab-' + t).className = t === which ? 'on' : '';
  }
  if (which === 'logs' && !logsLoaded) { logsLoaded = true; loadLogs(); }
  history.replaceState(null, '', which === 'devices' ? location.pathname : '#logs');
}
for (const t of TABS) document.getElementById('tab-' + t).onclick = () => showTab(t);

/* ---------- logs ---------- */
const logs = { page: 1, sort: 'desc', total: 0, totalPages: 1 };

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* Bound by assignment, not by the embedded function's own name: a minifier is
   free to rename it, and \`const stateLabel = function e(...)\` still works. */
const stateLabel = ${stateLabel.toString()};

/* The replay page reads the body over HTTP, so it gets the public raw route,
   not the R2 key. encodeURIComponent because it travels as a query value. */
const REPLAY_BASE = 'https://devices.hala-remote.com/webgames/BusBlockOut/index.html';
function replayUrl(id) {
  const raw = location.origin + '/api/logs/' + encodeURIComponent(id) + '/raw';
  return REPLAY_BASE + '?mode=replay&replay_data=' + encodeURIComponent(raw);
}

function logsBusy(on) {
  document.querySelectorAll('#panel-logs button').forEach(b => b.disabled = on);
}

async function loadLogs() {
  const q = new URLSearchParams({
    page: String(logs.page),
    sort: logs.sort,
    gameId: document.getElementById('f-game').value.trim(),
    levelId: document.getElementById('f-level').value.trim(),
    type: document.getElementById('f-type').value.trim()
  });
  const tbody = document.getElementById('log-rows');
  logsBusy(true);
  try {
    const data = await api('/api/logs?' + q.toString());
    logs.total = data.total;
    logs.totalPages = data.totalPages;
    logs.page = data.page;

    tbody.textContent = '';
    if (data.items.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'muted';
      td.textContent = 'Không có log nào khớp.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    for (const row of data.items) {
      const tr = document.createElement('tr');
      for (const text of [fmtTime(row.createdAt), row.gameId, row.levelId, row.type, stateLabel(row)]) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      }
      const td = document.createElement('td');
      const btn = document.createElement('button');
      btn.textContent = 'Xem chi tiết';
      btn.onclick = () => openLog(row.id);
      td.appendChild(btn);
      td.appendChild(document.createTextNode(' '));
      /* An anchor, not window.open: middle-click and "copy link" keep working. */
      const replay = document.createElement('a');
      replay.textContent = 'Replay';
      replay.className = 'btn';
      replay.target = '_blank';
      replay.rel = 'noopener';
      replay.href = replayUrl(row.id);
      td.appendChild(replay);
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    document.getElementById('log-count').textContent = data.total + ' log';
    document.getElementById('p-info').textContent = 'Trang ' + data.page + ' / ' + data.totalPages;
    document.getElementById('p-prev').disabled = data.page <= 1;
    document.getElementById('p-next').disabled = data.page >= data.totalPages;
  } catch (e) {
    tbody.textContent = '';
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'zero';
    td.textContent = 'Lỗi: ' + e.message;
    tr.appendChild(td);
    tbody.appendChild(tr);
  } finally {
    logsBusy(false);
    document.getElementById('p-prev').disabled = logs.page <= 1;
    document.getElementById('p-next').disabled = logs.page >= logs.totalPages;
  }
}

let timer = null;
function debounced() {
  clearTimeout(timer);
  timer = setTimeout(() => { logs.page = 1; loadLogs(); }, 300);
}
document.getElementById('f-game').oninput = debounced;
document.getElementById('f-level').oninput = debounced;
document.getElementById('f-type').oninput = debounced;

document.getElementById('f-sort').onclick = (e) => {
  logs.sort = logs.sort === 'desc' ? 'asc' : 'desc';
  e.currentTarget.textContent = logs.sort === 'desc' ? 'Mới nhất ↓' : 'Cũ nhất ↑';  /* sync, safe */
  logs.page = 1;
  loadLogs();
};
document.getElementById('f-reload').onclick = () => loadLogs();
document.getElementById('p-prev').onclick = () => { if (logs.page > 1) { logs.page--; loadLogs(); } };
document.getElementById('p-next').onclick = () => { if (logs.page < logs.totalPages) { logs.page++; loadLogs(); } };

const dlg = document.getElementById('dlg');
async function openLog(id) {
  const body = document.getElementById('dlg-body');
  document.getElementById('dlg-title').textContent = 'Log ' + id;
  document.getElementById('dlg-meta').textContent = 'Đang tải…';
  body.textContent = '';
  dlg.showModal();
  try {
    const data = await api('/api/logs?id=' + encodeURIComponent(id));
    document.getElementById('dlg-meta').textContent =
      fmtTime(data.createdAt) + ' · ' + data.gameId + ' · ' + data.levelId +
      ' · ' + data.type + ' · ' + data.r2Key;
    body.textContent = data.content;
  } catch (e) {
    document.getElementById('dlg-meta').textContent = 'Lỗi: ' + e.message;
  }
}
document.getElementById('dlg-close').onclick = () => dlg.close();
document.getElementById('dlg-copy').onclick = async (e) => {
  /* Hold the button: currentTarget is null once the event finishes dispatching. */
  const btn = e.currentTarget;
  const text = document.getElementById('dlg-body').textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Đã copy';
  } catch {
    btn.textContent = 'Copy lỗi';
  }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
};

(async () => {
  const data = await state();
  renderLists(data.keywords);
  renderStatus(data.lastRun);
  if (location.hash === '#logs') showTab('logs');
})();
</script>
</body>
</html>`;
