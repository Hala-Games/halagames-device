export const ADMIN_HTML = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Halagames device lists</title>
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
  form{display:flex;gap:6px;margin-top:10px}
  input{flex:1;background:#0f1115;border:1px solid #2a2f3a;border-radius:6px;padding:6px 8px;color:#e6e6e6}
  .hits{font-size:12px;color:#9aa4b2;min-width:34px;text-align:right}
  .zero{color:#e07a5f}
  .bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
</style>
</head>
<body>
<h1>Halagames device lists</h1>
<div class="muted">Marketing Name khớp keyword → gom Model. Nguồn: Google supported_devices.csv</div>
<div class="muted">Khớp tới hết từ: <code>Galaxy A5</code> ăn <code>Galaxy A5 (2016)</code>, không ăn <code>Galaxy A50</code>. Thêm <code>*</code> để ăn cả series: <code>Galaxy Tab S*</code> ăn <code>Galaxy Tab S10 Ultra</code>.</div>
<div id="status">Đang tải…</div>
<div class="bar">
  <button id="run">Chạy lại ngay</button>
  <button id="preview">Đếm số model / keyword</button>
  <a class="muted" href="/devices.json" target="_blank">/devices.json</a>
</div>
<div class="grid" id="grid"></div>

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
  document.querySelectorAll('button').forEach(b => b.disabled = on);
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

(async () => {
  const data = await state();
  renderLists(data.keywords);
  renderStatus(data.lastRun);
})();
</script>
</body>
</html>`;
