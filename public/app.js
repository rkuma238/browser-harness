// browser-harness chat UI
const $ = (id) => document.getElementById(id);
const BASE = location.origin.startsWith('chrome-extension') ? 'http://localhost:3456' : '';
// Dev convenience: ?reload=1 reloads the whole extension (manifest + service worker).
// Extension pages are re-read from disk on every load, so this is the one reliable way
// to pick up background/manifest changes without hand-clicking Reload on chrome://extensions.
if (new URLSearchParams(location.search).get('reload') === '1' && globalThis.chrome?.runtime?.reload) {
  document.title = 'reloading extension…';
  chrome.runtime.reload();
}

// standalone = extension running with no local server (window.SA comes from standalone.js)
let STANDALONE = false;
async function detectMode() {
  // ?standalone=1 (or the saved preference) forces extension-only mode even if a server is up
  const forced = new URLSearchParams(location.search).get('standalone');
  if (forced !== null) localStorage.setItem('forceStandalone', forced === '1' ? '1' : '0');
  if (localStorage.getItem('forceStandalone') === '1' && window.SA) {
    STANDALONE = true;
  } else {
    try {
      const r = await fetch(BASE + '/api/status', { signal: AbortSignal.timeout(2500) });
      STANDALONE = !r.ok && !!window.SA;
    } catch {
      STANDALONE = !!window.SA;
    }
  }
  document.getElementById('saBox').style.display = STANDALONE ? '' : 'none';
  document.getElementById('serverBox').style.display = STANDALONE ? 'none' : '';
  return STANDALONE;
}

let history = [];          // full conversation (incl. tool msgs) as returned by server
let enabledSkills = new Set(JSON.parse(localStorage.getItem('skills') || '[]'));
let allSkills = [];
let abortCtrl = null;

// ------------------------------------------------- tiny markdown renderer
function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function renderMd(src) {
  const blocks = [];
  src = src.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(`<pre><code>${esc(code)}</code></pre>`);
    return '\x00'+(blocks.length-1)+'\x00';
  });
  // markdown tables → <table>
  src = src.replace(/(^\|.*\|[ \t]*\n\|[ \t:|-]+\|[ \t]*\n(?:\|.*\|[ \t]*\n?)+)/gm, (tbl) => {
    const rows = tbl.trim().split('\n').map(r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
    const head = rows[0], body = rows.slice(2);
    const th = head.map(c => `<th>${esc(c)}</th>`).join('');
    const tr = body.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('');
    blocks.push(`<div style="overflow-x:auto"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`);
    return '\x00' + (blocks.length - 1) + '\x00\n';
  });
  let out = esc(src)
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank">$1</a>')
    .replace(/^(?:- |\* )(.*)$/gm, '<li>$1</li>')
    .replace(/^(\d+)\. (.*)$/gm, '<li>$2</li>');
  out = out.replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ul>$1</ul>');
  out = out.split(/\n{2,}/).map(p =>
    /^<(h\d|ul|ol|pre|table)/.test(p.trim()) ? p : `<p>${p.replace(/\n/g, '<br>')}</p>`
  ).join('');
  return out.replace(/\x00(\d+)\x00/g, (_, i) => blocks[+i]);
}

// ------------------------------------------------- message DOM
const messagesEl = $('messages');
function addUserMsg(text, atts = []) {
  const d = document.createElement('div');
  d.className = 'msg user';
  d.textContent = text;
  if (atts.length) {
    const wrap = document.createElement('div');
    wrap.className = 'atts';
    for (const a of atts) {
      if (a.kind === 'image') {
        const im = document.createElement('img');
        im.src = a.dataUrl;
        im.title = a.name;
        wrap.appendChild(im);
      } else {
        const c = document.createElement('span');
        c.className = 'filechip';
        c.textContent = `📄 ${a.name}`;
        wrap.appendChild(c);
      }
    }
    d.appendChild(wrap);
  }
  messagesEl.appendChild(d);
  scroll();
}
function addAssistantMsg() {
  const d = document.createElement('div');
  d.className = 'msg assistant';
  d.innerHTML = '<div class="md"></div>';
  messagesEl.appendChild(d);
  scroll();
  return d.querySelector('.md');
}
function addToolChip(name, args) {
  const d = document.createElement('details');
  d.className = 'tool running';
  d.innerHTML = `<summary>🔧 <b>${esc(name)}</b> <span class="muted">${esc(JSON.stringify(args)).slice(0, 120)}</span></summary><div class="body">running…</div>`;
  messagesEl.appendChild(d);
  scroll();
  return d;
}
function addTabChip(ev) {
  const d = document.createElement('div');
  d.className = 'tabchip';
  let host = '';
  try { host = new URL(ev.url).hostname.replace(/^www\./, ''); } catch { /* no url */ }
  d.innerHTML = `<span class="eye">👁</span> <span class="act">${esc(ev.action || 'using')}</span> <b>${esc((ev.title || '').slice(0, 60))}</b>${host ? ` <span class="muted">${esc(host)}</span>` : ''}`;
  d.title = ev.url || '';
  d.onclick = () => fetch(BASE + '/api/ext', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cmd: 'activate_tab', params: { tab_id: ev.id } })
  });
  messagesEl.appendChild(d);
  scroll();
}
function addImage(url, dataUrl) {
  const img = document.createElement('img');
  img.className = 'shot';
  img.src = dataUrl || (BASE + url);
  messagesEl.appendChild(img);
  scroll();
}
function addNote(text) {
  const d = document.createElement('div');
  d.className = 'note';
  d.textContent = text;
  messagesEl.appendChild(d);
  scroll();
}
function addError(text) {
  const d = document.createElement('div');
  d.className = 'err';
  d.textContent = '⚠ ' + text;
  messagesEl.appendChild(d);
  scroll();
}
function scroll() { messagesEl.scrollTop = messagesEl.scrollHeight; }

// ---------------------------------------- "Save to skills" on reviewed drafts
function extractSkillDraft(el) {
  for (const code of el.querySelectorAll('pre code')) {
    const t = code.textContent.trim();
    if (t.startsWith('---') && /\nname:\s*\S+/.test(t)) return t;
  }
  return null;
}
function offerSaveButton(el, draft) {
  if (el.querySelector('.save-skill-btn')) return;
  const btn = document.createElement('button');
  btn.className = 'btn primary save-skill-btn';
  btn.style.cssText = 'display:block;margin:10px 0';
  btn.textContent = '💾 Save to skills';
  btn.onclick = async () => {
    const nameM = draft.match(/\nname:\s*(.+)/);
    const id = (nameM ? nameM[1] : 'new-skill').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    btn.disabled = true;
    btn.textContent = 'saving…';
    if (STANDALONE) {
      await window.SA.saveSkill(id, draft);
      btn.textContent = `✓ saved — use /${id}`;
      loadSkills();
      return;
    }
    try {
      const r = await fetch(BASE + '/api/skills/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, content: draft })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'save failed');
      // mirror into the extension's own storage when running inside it
      try {
        if (globalThis.chrome?.storage?.local) {
          const cur = await chrome.storage.local.get('skills');
          const sk = cur.skills || {};
          sk[id] = draft;
          await chrome.storage.local.set({ skills: sk });
        }
      } catch { /* extension storage unavailable outside the panel */ }
      btn.textContent = `✓ saved — use /${id}`;
      loadSkills();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '💾 Save to skills';
      addError(e.message);
    }
  };
  el.appendChild(btn);
  scroll();
}

// ------------------------------------------------- attachments
let attachments = [];

function readAsDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('could not read ' + file.name));
    r.readAsDataURL(file);
  });
}
function readAsText(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(new Error('could not read ' + file.name));
    r.readAsText(file);
  });
}
// shrink big images so vision calls stay affordable
function downscale(dataUrl, maxPx) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const long = Math.max(img.width, img.height);
      if (long <= maxPx) return res(dataUrl);
      const scale = maxPx / long;
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      res(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => res(dataUrl);
    img.src = dataUrl;
  });
}

async function addFiles(fileList) {
  for (const file of Array.from(fileList || [])) {
    const kind = ATT.classify(file.name, file.type);
    if (file.size > ATT.MAX_FILE_BYTES) {
      attachments.push({ kind: 'bad', name: file.name, size: file.size, note: 'too large (max ' + ATT.fmtSize(ATT.MAX_FILE_BYTES) + ')' });
      continue;
    }
    try {
      if (kind === 'image') {
        const raw = await readAsDataURL(file);
        const dataUrl = await downscale(raw, ATT.MAX_IMAGE_PX);
        attachments.push({ kind: 'image', name: file.name, size: file.size, dataUrl });
      } else if (kind === 'text') {
        attachments.push({ kind: 'text', name: file.name, size: file.size, text: await readAsText(file) });
      } else if (kind === 'pdf') {
        attachments.push({ kind: 'bad', name: file.name, size: file.size, note: 'PDFs are not supported — export to text first' });
      } else {
        attachments.push({ kind: 'bad', name: file.name, size: file.size, note: 'unsupported file type' });
      }
    } catch (e) {
      attachments.push({ kind: 'bad', name: file.name, size: file.size, note: e.message });
    }
  }
  renderAttachBar();
}

function renderAttachBar() {
  const bar = $('attachBar');
  bar.innerHTML = '';
  attachments.forEach((a, i) => {
    const d = document.createElement('div');
    d.className = 'att' + (a.kind === 'bad' ? ' bad' : '');
    const thumb = a.kind === 'image' ? `<img src="${a.dataUrl}">` : '<span>📄</span>';
    const note = a.kind === 'bad' ? `<span class="sz" style="color:#ff8a8a">${esc(a.note)}</span>` : `<span class="sz">${esc(ATT.fmtSize(a.size))}</span>`;
    d.innerHTML = `${thumb}<span class="nm">${esc(a.name)}</span>${note}<span class="x">✕</span>`;
    d.querySelector('.x').onclick = () => { attachments.splice(i, 1); renderAttachBar(); };
    bar.appendChild(d);
  });
}

$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = async (e) => { await addFiles(e.target.files); e.target.value = ''; };
$('input').addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); await addFiles(files); }
});
for (const ev of ['dragenter', 'dragover']) {
  $('composer').addEventListener(ev, (e) => { e.preventDefault(); $('composer').classList.add('dragging'); });
}
for (const ev of ['dragleave', 'drop']) {
  $('composer').addEventListener(ev, (e) => { e.preventDefault(); $('composer').classList.remove('dragging'); });
}
$('composer').addEventListener('drop', async (e) => { await addFiles(e.dataTransfer?.files); });

// ------------------------------------------------- chat
async function send() {
  const typed = $('input').value.trim();
  const sending = attachments.filter(a => a.kind !== 'bad');
  if ((!typed && !sending.length) || abortCtrl) return;
  $('input').value = '';
  $('slashMenu').style.display = 'none';
  addUserMsg(typed, sending);

  // /skill-name [message] — invoke a skill directly
  let text = typed;
  let oneOffSkills = [];
  const m = typed.match(/^\/([a-z0-9_-]+)\s*([\s\S]*)$/i);
  if (m) {
    const sk = allSkills.find(s => s.id.toLowerCase() === m[1].toLowerCase());
    if (sk) {
      oneOffSkills = [sk.id];
      text = m[2].trim() || `Use the "${sk.id}" skill now and follow its instructions.`;
    }
  }
  history.push({ role: 'user', content: ATT.buildContent(text, sending) });
  attachments = [];
  renderAttachBar();

  // keep the re-sent conversation bounded — see ATT.trimHistory
  const trim = ATT.trimHistory(history);
  if (trim.trimmed) {
    history = trim.messages;
    const bits = [];
    if (trim.droppedTurns) bits.push(`${trim.droppedTurns} older turn${trim.droppedTurns === 1 ? '' : 's'}`);
    if (trim.strippedImages) bits.push(`${trim.strippedImages} older image${trim.strippedImages === 1 ? '' : 's'}`);
    addNote(`trimmed ${bits.join(' and ')} to keep this conversation fast — start a new chat to reset`);
  }

  $('send').style.display = 'none';
  $('stop').style.display = '';
  abortCtrl = new AbortController();

  let mdEl = null, buf = '', openTool = null;

  const handleEvent = (ev) => {
    if (ev.type === 'text') {
      if (!mdEl) mdEl = addAssistantMsg();
      buf += ev.delta;
      mdEl.innerHTML = renderMd(buf);
      scroll();
    } else if (ev.type === 'tool_start') {
      mdEl = null; buf = '';
      openTool = addToolChip(ev.name, ev.args);
    } else if (ev.type === 'tool_result') {
      if (openTool) {
        openTool.classList.remove('running');
        openTool.querySelector('.body').textContent = ev.result;
        if (openTool.querySelector('summary b')?.textContent === 'save_skill') loadSkills();
      }
      refreshStatus();
    } else if (ev.type === 'tab_focus') {
      mdEl = null; buf = '';
      addTabChip(ev);
    } else if (ev.type === 'page_context') {
      $('ctxName').textContent = '— ' + (ev.title || ev.url || '').slice(0, 60);
      $('ctxName').title = ev.url || '';
    } else if (ev.type === 'image') {
      addImage(ev.url, ev.dataUrl);
    } else if (ev.type === 'done') {
      history = ev.messages;
    } else if (ev.type === 'error') {
      addError(ev.message);
    }
  };

  // --- standalone: run the agent loop inside the extension, no server involved
  if (STANDALONE) {
    try {
      const final = await window.SA.chat({
        messages: history,
        skills: [...new Set([...enabledSkills, ...oneOffSkills])],
        usePageContext: $('useCtx').checked,
        emit: handleEvent,
        signal: abortCtrl.signal
      });
      history = final;
    } catch (e) {
      if (e.name !== 'AbortError') addError(e.message);
    }
    if (mdEl) { const d = extractSkillDraft(mdEl); if (d) offerSaveButton(mdEl, d); }
    abortCtrl = null;
    $('send').style.display = '';
    $('stop').style.display = 'none';
    return;
  }

  try {
    const resp = await fetch(BASE + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: abortCtrl.signal,
      body: JSON.stringify({
        messages: history,
        model: $('modelSelect').value,
        skills: [...new Set([...enabledSkills, ...oneOffSkills])],
        usePageContext: $('useCtx').checked
      })
    });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let raw = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      raw += dec.decode(value, { stream: true });
      let idx;
      while ((idx = raw.indexOf('\n\n')) >= 0) {
        const line = raw.slice(0, idx).trim();
        raw = raw.slice(idx + 2);
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.type === 'text') {
          if (!mdEl) mdEl = addAssistantMsg();
          buf += ev.delta;
          mdEl.innerHTML = renderMd(buf);
          scroll();
        } else if (ev.type === 'tool_start') {
          mdEl = null; buf = '';
          openTool = addToolChip(ev.name, ev.args);
        } else if (ev.type === 'tool_result') {
          if (openTool) {
            openTool.classList.remove('running');
            openTool.querySelector('.body').textContent = ev.result;
            if (openTool.querySelector('summary b')?.textContent === 'save_skill') loadSkills();
          }
          refreshStatus();
        } else if (ev.type === 'tab_focus') {
          mdEl = null; buf = '';
          addTabChip(ev);
        } else if (ev.type === 'page_context') {
          $('ctxName').textContent = '— ' + (ev.title || ev.url || '').slice(0, 60);
          $('ctxName').title = ev.url || '';
        } else if (ev.type === 'image') {
          addImage(ev.url, ev.dataUrl);
        } else if (ev.type === 'done') {
          history = ev.messages;
        } else if (ev.type === 'error') {
          addError(ev.message);
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') addError(e.message);
  }
  if (mdEl) {
    const draft = extractSkillDraft(mdEl);
    if (draft) offerSaveButton(mdEl, draft);
  }
  abortCtrl = null;
  $('send').style.display = '';
  $('stop').style.display = 'none';
  refreshStatus();
}

$('send').onclick = send;
$('stop').onclick = () => abortCtrl && abortCtrl.abort();
$('input').addEventListener('keydown', (e) => {
  const menu = $('slashMenu');
  if (menu.style.display === 'block' && (e.key === 'Tab' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const first = menu.querySelector('.slash-item');
    if (first) first.click();
    return;
  }
  if (e.key === 'Escape') menu.style.display = 'none';
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

// slash-command autocomplete
$('input').addEventListener('input', () => {
  const menu = $('slashMenu');
  const m = $('input').value.match(/^\/([a-z0-9_-]*)$/i);
  if (!m) { menu.style.display = 'none'; return; }
  const q = m[1].toLowerCase();
  const matches = allSkills.filter(s => s.id.toLowerCase().includes(q)).slice(0, 10);
  if (!matches.length) { menu.style.display = 'none'; return; }
  menu.innerHTML = '';
  for (const s of matches) {
    const d = document.createElement('div');
    d.className = 'slash-item';
    d.innerHTML = `<b>/${esc(s.id)}</b> <span class="muted">${esc((s.description || '').slice(0, 70))}</span>`;
    d.onclick = () => { $('input').value = '/' + s.id + ' '; menu.style.display = 'none'; $('input').focus(); };
    menu.appendChild(d);
  }
  menu.style.display = 'block';
});
function newChat() { history = []; messagesEl.innerHTML = ''; attachments = []; renderAttachBar(); $('sidebar').classList.remove('open'); }
$('newChat').onclick = newChat;
$('panelNewChat').onclick = newChat;

// settings visibility: ✕ hides the sidebar, floating ⚙ shows it again (persisted)
function setSidebarHidden(h) {
  $('sidebar').classList.toggle('hidden', h);
  document.body.classList.toggle('sidebar-hidden', h);
  localStorage.setItem('sidebarHidden', h ? '1' : '0');
}
$('hideSidebar').onclick = () => setSidebarHidden(true);
$('gear').onclick = () => {
  if (matchMedia('(max-width: 640px)').matches) $('sidebar').classList.toggle('open');
  else setSidebarHidden(false);
};
// ?sidebar=1 / ?sidebar=0 overrides the saved preference (recovery if you hide it and want it back)
const sidebarParam = new URLSearchParams(location.search).get('sidebar');
if (sidebarParam !== null) setSidebarHidden(sidebarParam === '0');
else if (localStorage.getItem('sidebarHidden') === '1') setSidebarHidden(true);

// page-context preference
$('useCtx').checked = localStorage.getItem('useCtx') !== '0';
$('useCtx').onchange = () => {
  localStorage.setItem('useCtx', $('useCtx').checked ? '1' : '0');
  if (!$('useCtx').checked) $('ctxName').textContent = '';
};

// ------------------------------------------------- models
async function loadModels() {
  const r = await fetch(BASE + '/api/models').then(r => r.json());
  const sel = $('modelSelect');
  sel.innerHTML = '';
  for (const m of r.models) {
    const o = document.createElement('option');
    o.value = o.textContent = m;
    if (m === r.defaultModel) o.selected = true;
    sel.appendChild(o);
  }
  fillScheduleModels(r.models);
}

// A schedule with an empty model follows whatever is configured now, so changing
// endpoint or default model does not leave it pinned to something that no longer exists.
function fillScheduleModels(models) {
  const sm = $('schedModel');
  if (!sm) return;
  const keep = sm.value;
  sm.innerHTML = '<option value="">follow the current default model</option>';
  for (const m of models || []) {
    const o = document.createElement('option');
    o.value = o.textContent = m;
    sm.appendChild(o);
  }
  sm.value = keep;
}
$('addModel').onclick = async () => {
  const model = $('newModel').value.trim();
  if (!model) return;
  await fetch(BASE + '/api/models', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, makeDefault: true })
  });
  $('newModel').value = '';
  await loadModels();
};
$('newModel').addEventListener('keydown', e => { if (e.key === 'Enter') $('addModel').click(); });
$('modelSelect').onchange = () => {
  fetch(BASE + '/api/models', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: $('modelSelect').value, makeDefault: true })
  });
};
$('removeModel').onclick = async () => {
  await fetch(BASE + '/api/models', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: $('modelSelect').value })
  });
  await loadModels();
};

// ------------------------------------------------- endpoints
async function loadEndpoints() {
  const r = await fetch(BASE + '/api/endpoints').then(r => r.json());
  const sel = $('epSelect');
  sel.innerHTML = '';
  for (const e of r.endpoints) {
    const o = document.createElement('option');
    o.value = e.name;
    o.textContent = `${e.name}${e.hasKey ? ' 🔑' : ''}`;
    if (e.name === r.active) o.selected = true;
    sel.appendChild(o);
  }
  const act = r.endpoints.find(e => e.name === r.active);
  $('epUrl').textContent = act ? `→ ${act.baseUrl}` : '';
}
$('epSelect').onchange = async () => {
  await fetch(BASE + '/api/endpoints/activate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: $('epSelect').value })
  });
  await loadEndpoints();
};
$('addEp').onclick = async () => {
  const name = $('epName').value.trim();
  const baseUrl = $('epBase').value.trim();
  if (!name || !baseUrl) return alert('name and base URL required');
  await fetch(BASE + '/api/endpoints', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, baseUrl, apiKey: $('epKey').value, makeActive: true })
  });
  $('epName').value = $('epBase').value = $('epKey').value = '';
  $('epAdd').open = false;
  await loadEndpoints();
};

// ------------------------------------------------- schedules
async function loadSchedules() {
  const list = STANDALONE
    ? await window.SA.schedules()
    : await fetch(BASE + '/api/schedules').then(r => r.json());
  const el = $('schedList');
  if (!list.length) { el.textContent = 'none yet'; return; }
  el.innerHTML = '';
  for (const s of list) {
    const row = document.createElement('div');
    row.className = 'status';
    row.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:4px';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = !!s.enabled; cb.style.width = 'auto';
    cb.title = 'enabled';
    cb.onchange = async () => {
      if (STANDALONE) { await window.SA.toggleSchedule(s.name, cb.checked); return; }
      await fetch(BASE + '/api/schedules/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: s.name, enabled: cb.checked }) });
    };
    const label = document.createElement('span');
    label.textContent = `${s.time} — ${s.name}`;
    label.title = `${s.prompt}\n\nmodel: ${s.model || '(follows current default)'}`;
    label.style.flex = '1';
    const run = document.createElement('button');
    run.className = 'btn subtle'; run.textContent = '▶'; run.title = 'run now'; run.style.margin = '0';
    run.onclick = async () => {
      run.textContent = '…';
      try {
        if (STANDALONE) await window.SA.runScheduleNow(s.name);
        else await fetch(BASE + '/api/schedules/run-now', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: s.name }) });
      } catch (e) { addError(e.message); }
      run.textContent = '▶';
      if ($('logsModal').classList.contains('open')) loadRuns();
    };
    const logs = document.createElement('button');
    logs.className = 'btn subtle'; logs.textContent = '📋'; logs.title = 'run history for this schedule'; logs.style.margin = '0';
    logs.onclick = (e) => { e.preventDefault(); openLogs(s.name); };
    const del = document.createElement('button');
    del.className = 'btn subtle'; del.textContent = '✕'; del.title = 'delete'; del.style.margin = '0';
    del.onclick = async () => {
      if (STANDALONE) await window.SA.deleteSchedule(s.name);
      else await fetch(BASE + '/api/schedules', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: s.name }) });
      loadSchedules();
    };
    row.append(cb, label, run, logs, del);
    el.appendChild(row);
  }
}
$('addSched').onclick = async () => {
  const name = $('schedName').value.trim();
  const time = $('schedTime').value;
  const prompt = $('schedPrompt').value.trim();
  if (!name || !prompt) return alert('name and prompt required');
  const entry = { name, time, prompt, skills: [...$('schedSkills').selectedOptions].map(o => o.value), model: $('schedModel').value };
  if (STANDALONE) {
    await window.SA.saveSchedule(entry);
  } else {
    const r = await fetch(BASE + '/api/schedules', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry)
    });
    if (!r.ok) return alert((await r.json()).error || 'failed');
  }
  $('schedName').value = $('schedPrompt').value = '';
  $('schedAdd').open = false;
  loadSchedules();
};

// ------------------------------------------------- run history dashboard
let runFilter = null;
function fmtDur(ms) { return ms > 60000 ? `${(ms / 60000).toFixed(1)}m` : `${Math.round(ms / 1000)}s`; }
function fmtWhen(iso) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return (today ? 'today ' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ' ')
    + d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}
async function openLogs(name) {
  runFilter = name || null;
  $('logsTitle').textContent = runFilter ? `Run history — ${runFilter}` : 'Run history';
  $('logsModal').classList.add('open');
  await loadRuns();
}
async function loadRuns() {
  const all = STANDALONE
    ? await window.SA.runs()
    : await fetch(BASE + '/api/runs').then(r => r.json()).catch(() => []);
  const runs = runFilter ? all.filter(r => r.name === runFilter) : all;
  $('logsSub').textContent = `${runs.length} run${runs.length === 1 ? '' : 's'}`;
  const list = $('runList');
  list.innerHTML = '';
  if (!runs.length) {
    list.innerHTML = '<div class="run-row muted">No runs recorded yet. Schedules log here automatically, and ▶ Run now writes an entry too.</div>';
    $('runDetail').innerHTML = '';
    return;
  }
  for (const r of runs) {
    const row = document.createElement('div');
    row.className = 'run-row';
    row.innerHTML = `<div class="rname">${esc(r.name)} <span class="badge ${esc(r.status)}">${esc(r.status)}</span></div>
      <div class="rmeta">${esc(fmtWhen(r.startedAt))} · ${esc(fmtDur(r.durationMs || 0))} · ${r.tools} tool${r.tools === 1 ? '' : 's'} · ${esc(r.trigger || '')}</div>
      <div class="rmeta">${esc(r.error ? '⚠ ' + r.error.slice(0, 80) : r.preview)}</div>`;
    row.onclick = () => {
      [...list.children].forEach(c => c.classList.remove('sel'));
      row.classList.add('sel');
      showRun(r.file);
    };
    const del = document.createElement('button');
    del.className = 'run-del';
    del.textContent = '✕';
    del.title = 'delete this run';
    del.onclick = async (e) => {
      e.stopPropagation();
      await deleteRun(r.file);
    };
    row.appendChild(del);
    list.appendChild(row);
  }
  list.firstChild.classList.add('sel');
  showRun(runs[0].file);
}
async function showRun(file) {
  const d = $('runDetail');
  d.innerHTML = '<span class="muted">loading…</span>';
  const r = STANDALONE
    ? await window.SA.run(file)
    : await fetch(BASE + '/api/runs/' + encodeURIComponent(file)).then(x => x.json()).catch(() => null);
  if (!r) { d.innerHTML = '<span class="err">could not load run</span>'; return; }
  const parts = [];
  const where = r.endpoint ? `${r.endpoint}${r.endpointUrl ? ` (${r.endpointUrl})` : ''}` : null;
  parts.push(`<div><span class="badge ${esc(r.status)}">${esc(r.status)}</span> <b>${esc(r.name)}</b>
    <span class="muted">${esc(fmtWhen(r.startedAt))} · took ${esc(fmtDur(r.durationMs || 0))}${r.skills?.length ? ' · skills: ' + esc(r.skills.join(', ')) : ''}</span></div>`);
  parts.push(`<div class="muted" style="font-size:12px;margin-top:4px">` +
    `model <b>${esc(r.model || '(default)')}</b>` +
    (where ? ` · endpoint <b>${esc(where)}</b>` : '') +
    (r.effort ? ` · effort <b>${esc(r.effort)}</b>` : '') + `</div>`);
  if (r.error) parts.push(`<h4>Error</h4><pre>${esc(r.error)}</pre>`);
  parts.push(`<h4>Prompt</h4><pre>${esc(r.prompt || '')}</pre>`);
  if (r.steps?.length) {
    parts.push('<h4>What happened</h4>');
    const rows = r.steps.map(s => {
      const ts = s.t != null ? `+${(s.t / 1000).toFixed(1)}s` : '';
      if (s.kind === 'tool') return `<div class="step"><span class="ts">${ts}</span><span class="k">tool</span><span class="v"><b>${esc(s.name)}</b> ${esc(JSON.stringify(s.args || {}).slice(0, 150))}</span></div>`;
      if (s.kind === 'result') return `<div class="step"><span class="ts">${ts}</span><span class="k">→</span><span class="v">${esc((s.result || '').slice(0, 300))}</span></div>`;
      if (s.kind === 'tab') return `<div class="step"><span class="ts">${ts}</span><span class="k">tab</span><span class="v">👁 ${esc(s.action || '')} ${esc(s.title || '')}</span></div>`;
      if (s.kind === 'image') return `<div class="step"><span class="ts">${ts}</span><span class="k">shot</span><span class="v"><a href="${BASE}${esc(s.url)}" target="_blank">${esc(s.url)}</a></span></div>`;
      if (s.kind === 'error') return `<div class="step"><span class="ts">${ts}</span><span class="k">error</span><span class="v" style="color:#ff9a9a">${esc(s.message || '')}</span></div>`;
      return `<div class="step"><span class="ts">${ts}</span><span class="k">log</span><span class="v">${esc(s.message || '')}</span></div>`;
    });
    parts.push(rows.join(''));
  }
  if (r.images?.length) {
    parts.push('<h4>Screenshots</h4>' + r.images.map(u => `<img class="shot" style="max-width:100%" src="${BASE}${esc(u)}">`).join(''));
  }
  if (r.reply) parts.push(`<h4>Result</h4><div class="md">${renderMd(r.reply)}</div>`);
  d.innerHTML = parts.join('');
  d.scrollTop = 0;
}
async function deleteRun(id) {
  if (STANDALONE) await window.SA.deleteRun(id);
  else await fetch(BASE + '/api/runs/' + encodeURIComponent(id), { method: 'DELETE' });
  loadRuns();
}

$('logsClear').onclick = async () => {
  const n = (STANDALONE ? await window.SA.runs() : await fetch(BASE + '/api/runs').then(r => r.json())).length;
  if (!n) return alert('No run history to clear.');
  const scope = runFilter ? `all ${n} run(s) shown for "${runFilter}"` : `all ${n} run(s)`;
  if (!confirm(`Delete ${scope}?\n\nThis cannot be undone — run history is a record, not a backup.`)) return;
  if (runFilter) {
    const rows = (STANDALONE ? await window.SA.runs() : await fetch(BASE + '/api/runs').then(r => r.json()))
      .filter(r => r.name === runFilter);
    for (const r of rows) {
      if (STANDALONE) await window.SA.deleteRun(r.file);
      else await fetch(BASE + '/api/runs/' + encodeURIComponent(r.file), { method: 'DELETE' });
    }
  } else if (STANDALONE) {
    await window.SA.clearRuns();
  } else {
    await fetch(BASE + '/api/runs', { method: 'DELETE' });
  }
  $('runDetail').innerHTML = '';
  loadRuns();
};

$('openLogs').onclick = () => openLogs(null);
$('logsClose').onclick = () => $('logsModal').classList.remove('open');
$('logsRefresh').onclick = loadRuns;
$('logsModal').onclick = (e) => { if (e.target === $('logsModal')) $('logsModal').classList.remove('open'); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('logsModal').classList.remove('open'); });

// ------------------------------------------------- skills
async function loadSkills() {
  allSkills = STANDALONE
    ? await window.SA.skills()
    : await fetch(BASE + '/api/skills').then(r => r.json());
  $('skillCount').textContent = `(${allSkills.length})`;
  renderSkills();
  // scheduler skill picker
  const sel = $('schedSkills');
  if (sel) {
    const prev = new Set([...sel.selectedOptions].map(o => o.value));
    sel.innerHTML = '';
    for (const s of allSkills) {
      const o = document.createElement('option');
      o.value = o.textContent = s.id;
      if (prev.has(s.id)) o.selected = true;
      sel.appendChild(o);
    }
  }
}
function renderSkills() {
  const q = $('skillFilter').value.toLowerCase();
  const list = $('skillList');
  list.innerHTML = '';
  for (const s of allSkills) {
    if (q && !(s.id + s.description).toLowerCase().includes(q)) continue;
    const label = document.createElement('label');
    label.className = 'skill';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = enabledSkills.has(s.id);
    cb.onchange = () => {
      cb.checked ? enabledSkills.add(s.id) : enabledSkills.delete(s.id);
      localStorage.setItem('skills', JSON.stringify([...enabledSkills]));
    };
    const txt = document.createElement('div');
    txt.style.flex = '1';
    txt.style.minWidth = '0';
    const tag = s.overridesBuiltin
      ? ' <span class="muted" title="your saved version overrides the bundled one">(yours)</span>'
      : (s.builtin ? ' <span class="muted" title="ships with the extension">(bundled)</span>' : '');
    txt.innerHTML = `<div class="sname">${esc(s.id)}${tag}</div><div class="sdesc">${esc(s.description || '')}</div>`;

    const actions = document.createElement('div');
    actions.className = 'skill-actions';
    const mk = (glyph, title, fn) => {
      const b = document.createElement('button');
      b.textContent = glyph; b.title = title;
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); fn(); };
      return b;
    };
    actions.append(
      mk('👁', 'view', () => openSkill(s, false)),
      mk('✎', 'edit', () => openSkill(s, true)),
      mk('🗑', s.builtin && !s.overridesBuiltin ? 'bundled skills cannot be deleted' : 'delete', () => deleteSkill(s))
    );
    label.append(cb, txt, actions);
    list.appendChild(label);
  }
}
$('skillFilter').addEventListener('input', renderSkills);

// --- skills backup: export downloads everything you've saved, import merges it back
// --- skill read / update / delete -------------------------------------------
let editingSkill = null;

async function fetchSkillBody(id) {
  if (STANDALONE) return await window.SA.skillBody(id);
  const r = await fetch(BASE + '/api/skills/' + encodeURIComponent(id));
  return r.ok ? await r.text() : null;
}

async function openSkill(s, editable) {
  const body = await fetchSkillBody(s.id);
  if (body == null) return addError(`could not read skill "${s.id}"`);
  editingSkill = s;
  $('skillTitle').textContent = s.id;
  $('skillSub').textContent = editable
    ? (s.builtin && !s.overridesBuiltin ? 'editing a bundled skill saves your own copy, which then wins' : 'editing your saved skill')
    : 'read only';
  $('skillBody').value = body;
  $('skillBody').readOnly = !editable;
  $('skillSave').style.display = editable ? '' : 'none';
  $('skillDelete').style.display = (s.builtin && !s.overridesBuiltin) ? 'none' : '';
  $('skillModal').classList.add('open');
}

async function deleteSkill(s) {
  if (s.builtin && !s.overridesBuiltin) {
    return alert(`"${s.id}" ships with the extension and cannot be deleted.\nEdit it instead — your copy will override it.`);
  }
  const what = s.overridesBuiltin
    ? `Delete YOUR version of "${s.id}"?\n\nThe bundled version will come back.`
    : `Delete the skill "${s.id}"?`;
  if (!confirm(what)) return;
  if (STANDALONE) {
    const r = await window.SA.deleteSkill(s.id);
    if (!r.ok) return alert(r.reason);
  } else {
    const r = await fetch(BASE + '/api/skills/' + encodeURIComponent(s.id), { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return alert(j.error || 'delete failed');
    addError(`deleted "${s.id}" — the previous file was kept at ${j.keptAt || 'a .deleted-* backup'}`);
  }
  $('skillModal').classList.remove('open');
  loadSkills();
}

$('skillClose').onclick = () => $('skillModal').classList.remove('open');
$('skillModal').onclick = (e) => { if (e.target === $('skillModal')) $('skillModal').classList.remove('open'); };
$('skillDelete').onclick = () => editingSkill && deleteSkill(editingSkill);
$('skillSave').onclick = async () => {
  if (!editingSkill) return;
  const content = $('skillBody').value;
  if (!content.trimStart().startsWith('---')) {
    return alert('A skill must start with --- frontmatter containing name: and description:');
  }
  $('skillSave').textContent = 'saving…';
  try {
    if (STANDALONE) {
      await window.SA.saveSkill(editingSkill.id, content);
    } else {
      const r = await fetch(BASE + '/api/skills/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editingSkill.id, content })
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'save failed');
    }
    $('skillModal').classList.remove('open');
    loadSkills();
  } catch (e) {
    addError(e.message);
  }
  $('skillSave').textContent = 'Save';
};

// --- provider model browser --------------------------------------------------
let providerModels = [];

async function openModelPicker(force) {
  $('modelModal').classList.add('open');
  if (!providerModels.length || force) {
    $('modelSub').textContent = 'loading…';
    $('modelList').innerHTML = '';
    try {
      if (STANDALONE) {
        providerModels = await window.SA.providerModels();
      } else {
        const r = await fetch(BASE + '/api/provider-models');
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'could not list models');
        providerModels = j.models;
      }
    } catch (e) {
      $('modelSub').textContent = '';
      $('modelList').innerHTML = `<div class="err" style="margin:10px 0">${esc(e.message)}</div>`;
      return;
    }
  }
  renderModelList();
}

function renderModelList() {
  const q = $('modelFilter').value.trim().toLowerCase();
  const cur = $('modelSelect').value;
  const rows = providerModels.filter(m => !q || (m.id + ' ' + (m.name || '')).toLowerCase().includes(q));
  $('modelSub').textContent = `${rows.length} of ${providerModels.length} — click one to use it`;
  const list = $('modelList');
  list.innerHTML = '';
  for (const m of rows.slice(0, 400)) {
    const d = document.createElement('div');
    d.className = 'mrow' + (m.id === cur ? ' cur' : '');
    const bits = [];
    if (m.context) bits.push(`${Math.round(m.context / 1000)}k ctx`);
    if (m.promptPerM != null) bits.push(m.promptPerM === 0 ? 'free' : `$${m.promptPerM}/M in`);
    d.innerHTML = `<span class="mid">${esc(m.id)}${m.name ? ` <span class="muted">${esc(m.name)}</span>` : ''}</span>` +
      (m.vision ? '<span class="pill">vision</span>' : '') +
      `<span class="meta">${esc(bits.join(' · '))}</span>`;
    d.onclick = () => useModel(m.id);
    list.appendChild(d);
  }
  if (rows.length > 400) {
    const more = document.createElement('div');
    more.className = 'mrow muted';
    more.textContent = `…${rows.length - 400} more, narrow the filter`;
    list.appendChild(more);
  }
}

async function useModel(id) {
  if (STANDALONE) {
    await window.SA.addModel(id);
    const cfg = await window.SA.settings();
    await window.SA.saveSettings({ ...cfg, model: id });
    $('saModel').value = id;
  } else {
    await fetch(BASE + '/api/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id, makeDefault: true })
    });
  }
  $('modelModal').classList.remove('open');
  await loadModels();
  $('modelSelect').value = id;
}

$('browseModels').onclick = () => openModelPicker(false);
$('modelRefresh').onclick = () => openModelPicker(true);
$('modelClose').onclick = () => $('modelModal').classList.remove('open');
$('modelModal').onclick = (e) => { if (e.target === $('modelModal')) $('modelModal').classList.remove('open'); };
$('modelFilter').addEventListener('input', renderModelList);

// --- effort -------------------------------------------------------------------
async function loadEffort() {
  let effort = 'medium', levels = null;
  if (STANDALONE) {
    effort = (await window.SA.settings()).effort;
    levels = window.SA.EFFORT;
  } else {
    const r = await fetch(BASE + '/api/effort').then(x => x.json()).catch(() => null);
    if (r) { effort = r.effort; levels = Object.fromEntries(r.levels.map(l => [l.id, l])); }
  }
  $('effortSelect').value = effort;
  const lv = levels && levels[effort];
  $('effortNote').textContent = lv ? `up to ${lv.toolTurns} tool steps per message` : '';
}
$('effortSelect').onchange = async () => {
  const effort = $('effortSelect').value;
  if (STANDALONE) {
    const cfg = await window.SA.settings();
    await window.SA.saveSettings({ ...cfg, effort });
  } else {
    await fetch(BASE + '/api/effort', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effort })
    });
  }
  loadEffort();
};

$('exportSkills').onclick = async () => {
  let payload;
  if (STANDALONE) {
    payload = await window.SA.exportSkills();
  } else {
    const list = await fetch(BASE + '/api/skills').then(r => r.json());
    const skills = {};
    for (const s of list) {
      const body = await fetch(BASE + '/api/skills/' + encodeURIComponent(s.id)).then(r => r.ok ? r.text() : null).catch(() => null);
      if (body) skills[s.id] = body;
    }
    payload = { exportedAt: new Date().toISOString(), skills };
  }
  const n = Object.keys(payload.skills || {}).length;
  if (!n) return alert('No saved skills to export yet.');
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `harness-skills-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};

$('importSkills').onclick = () => $('skillsFile').click();
$('skillsFile').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let payload;
  try { payload = JSON.parse(await file.text()); }
  catch { return alert('That file is not valid JSON.'); }
  const incoming = Object.keys(payload.skills || {});
  if (!incoming.length) return alert('No skills found in that file.');

  if (STANDALONE) {
    let r = await window.SA.importSkills(payload);          // non-destructive first
    if (r.skipped.length) {
      const ok = confirm(
        `Imported ${r.added.length} new skill(s).\n\n` +
        `${r.skipped.length} already exist and were NOT changed:\n  ${r.skipped.join(', ')}\n\n` +
        `Overwrite those with the imported versions?`
      );
      if (ok) r = await window.SA.importSkills(payload, { overwrite: true });
    }
    alert(`Done. added: ${r.added.length}, replaced: ${r.replaced.length}, left alone: ${r.skipped.length}`);
  } else {
    let added = 0, failed = 0;
    for (const [id, body] of Object.entries(payload.skills)) {
      const res = await fetch(BASE + '/api/skills/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, content: body })
      });
      res.ok ? added++ : failed++;
    }
    alert(`Imported ${added} skill(s)${failed ? `, ${failed} failed` : ''}. Existing files were backed up as SKILL.md.bak-*`);
  }
  loadSkills();
};
$('toSkill').onclick = () => {
  if (abortCtrl) return;
  if (!history.length) {
    $('input').value = 'Create a new skill.\nid: my-skill-name\nWhat it should do: <describe here>\n\nDraft the SKILL.md and show it to me for review before saving.';
    $('input').focus();
    const i = $('input').value.indexOf('my-skill-name');
    $('input').setSelectionRange(i, i + 'my-skill-name'.length);
    return;
  }
  $('input').value = 'Convert this conversation into a reusable skill: distill what we did (the steps, tools, and judgment calls) into a SKILL.md — pick a kebab-case id, add frontmatter name: and description:, then concise instructions. Show me the draft for review; only after I confirm, save it with save_skill.';
  send();
};

// ------------------------------------------------- status
async function refreshStatus() {
  if (STANDALONE) {
    $('extStatus').innerHTML = '<span class="dot on"></span> standalone — this Chrome, no server';
    $('pwSessions').textContent = 'isolated sessions need the local server';
    return;
  }
  try {
    const s = await fetch(BASE + '/api/status').then(r => r.json());
    $('extStatus').innerHTML = `<span class="dot ${s.extensionConnected ? 'on' : 'off'}"></span> logged-in Chrome: ${s.extensionConnected ? 'connected' : 'not connected'}`;
    $('pwSessions').textContent = s.isolatedSessions.length
      ? 'isolated: ' + s.isolatedSessions.join(', ')
      : 'no isolated sessions';
    if (!s.apiKey) addError('Server has no OPENROUTER_API_KEY');
  } catch { /* server down */ }
}

// standalone settings
$('saSave').onclick = async () => {
  await window.SA.saveSettings({
    baseUrl: $('saBase').value.trim() || 'https://openrouter.ai/api/v1',
    apiKey: $('saKey').value,
    model: $('saModel').value.trim() || 'openai/gpt-4o-mini'
  });
  $('saSave').textContent = '✓ saved';
  setTimeout(() => { $('saSave').textContent = 'Save'; }, 1500);
};

(async () => {
  await detectMode();
  // ?logs=1 opens the run-history dashboard straight away
  if (new URLSearchParams(location.search).get('logs') === '1') setTimeout(() => openLogs(null), 400);
  if (STANDALONE) {
    const s = await window.SA.settings();
    $('saBase').value = s.baseUrl;
    $('saKey').value = s.apiKey;
    $('saModel').value = s.model;
    const sel = $('modelSelect');
    const pinned = await window.SA.pinnedModels();
    sel.innerHTML = '';
    for (const m of pinned) {
      const o = document.createElement('option');
      o.value = o.textContent = m;
      if (m === s.model) o.selected = true;
      sel.appendChild(o);
    }
    fillScheduleModels(pinned);
    await loadSkills();
    await loadSchedules();
    await loadEffort();
    refreshStatus();
  } else {
    loadModels(); loadSkills(); loadEndpoints(); loadSchedules(); loadEffort(); refreshStatus();
    setInterval(refreshStatus, 5000);
  }
})();
