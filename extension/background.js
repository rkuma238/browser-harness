// Browser Harness Bridge — connects this Chrome (with your logins) to the local harness server.
// Talks ONLY to ws://localhost:3456. Commands: list_tabs, open_tab, read_tab, click, fill, screenshot.

const WS_URL = 'ws://localhost:3456/ws/extension';

// clicking the toolbar icon opens the chat in Chrome's side panel
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
let ws = null;
let connected = false;

function connect() {
  try { ws = new WebSocket(WS_URL); } catch { return scheduleReconnect(); }

  ws.onopen = () => {
    connected = true;
    console.log('[harness] connected');
    try { ws.send(JSON.stringify({ type: 'hello', extId: chrome.runtime.id })); } catch {}
  };
  ws.onclose = () => { connected = false; scheduleReconnect(); };
  ws.onerror = () => { /* onclose follows */ };

  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const { id, cmd, params = {} } = msg;
    try {
      const result = await handle(cmd, params);
      ws.send(JSON.stringify({ id, result }));
    } catch (e) {
      ws.send(JSON.stringify({ id, error: e.message || String(e) }));
    }
  };
}

function scheduleReconnect() {
  setTimeout(connect, 3000);
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('no active tab');
  return tab;
}

async function targetTab(params) {
  if (params.tab_id) {
    const tab = await chrome.tabs.get(params.tab_id);
    if (!tab) throw new Error('no tab with id ' + params.tab_id);
    return tab;
  }
  return activeTab();
}

function execIn(tabId, func, args) {
  return chrome.scripting.executeScript({ target: { tabId }, func, args }).then(r => r[0]?.result);
}

async function handle(cmd, params) {
  switch (cmd) {
    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs.map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active }));
    }
    case 'open_tab': {
      const tab = await chrome.tabs.create({ url: params.url, active: true });
      await new Promise(r => setTimeout(r, 2500)); // let it load a bit
      const fresh = await chrome.tabs.get(tab.id);
      return { id: fresh.id, url: fresh.url, title: fresh.title };
    }
    case 'read_tab': {
      const tab = await targetTab(params);
      const data = await execIn(tab.id, () => ({
        text: document.body ? document.body.innerText.slice(0, 20000) : '',
        title: document.title,
        url: location.href
      }));
      return data || { url: tab.url, title: tab.title, text: '(could not read page — restricted URL?)' };
    }
    case 'click': {
      const tab = await targetTab(params);
      const ok = await execIn(tab.id, (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      }, [params.selector]);
      return { ok: !!ok };
    }
    case 'fill': {
      const tab = await targetTab(params);
      const ok = await execIn(tab.id, (sel, text, pressEnter) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.focus();
        if ('value' in el) {
          el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          el.textContent = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (pressEnter) {
          for (const type of ['keydown', 'keypress', 'keyup']) {
            el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          }
          const form = el.closest && el.closest('form');
          if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
        }
        return true;
      }, [params.selector, params.text, !!params.press_enter]);
      return { ok: !!ok };
    }
    case 'screenshot': {
      if (params.tab_id) {
        const tab = await chrome.tabs.get(params.tab_id);
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        await new Promise(r => setTimeout(r, 800));
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'png' });
      return { dataUrl };
    }
    case 'activate_tab': {
      const tab = await chrome.tabs.get(params.tab_id);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    }
    case 'close_tab': {
      await chrome.tabs.remove(params.tab_id);
      return { ok: true };
    }
    case 'navigate_tab': {
      const tab = await targetTab(params);
      await chrome.tabs.update(tab.id, { url: params.url });
      await new Promise(r => setTimeout(r, params.wait_ms || 4000));
      const fresh = await chrome.tabs.get(tab.id);
      return { id: fresh.id, url: fresh.url, title: fresh.title };
    }
    case 'banner': {
      // visible "agent is controlling this tab" indicator injected into the page
      const tab = await targetTab(params);
      await execIn(tab.id, (show, label) => {
        const ID = '__harness_banner__';
        const existing = document.getElementById(ID);
        if (!show) { existing && existing.remove(); return true; }
        let el = existing;
        if (!el) {
          el = document.createElement('div');
          el.id = ID;
          el.style.cssText = [
            'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:2147483647',
            'background:linear-gradient(90deg,#d97648,#b35c35)', 'color:#fff',
            'font:600 12.5px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
            'padding:6px 14px', 'text-align:center', 'letter-spacing:.2px',
            'box-shadow:0 2px 14px rgba(0,0,0,.35)', 'pointer-events:none',
            'animation:__hb_in .18s ease-out'
          ].join(';');
          if (!document.getElementById('__harness_banner_css__')) {
            const st = document.createElement('style');
            st.id = '__harness_banner_css__';
            st.textContent = '@keyframes __hb_in{from{transform:translateY(-100%)}to{transform:none}}';
            document.documentElement.appendChild(st);
          }
          document.documentElement.appendChild(el);
        }
        el.textContent = label || '🤖 Browser Harness agent is controlling this tab';
        return true;
      }, [params.show !== false, params.label]);
      return { ok: true };
    }
    case 'wait': {
      await new Promise(r => setTimeout(r, Math.min(params.ms || 2000, 15000)));
      return { ok: true };
    }
    case 'insert_text': {
      // works with rich/contenteditable composers (Slack, Gmail) via execCommand
      const tab = await targetTab(params);
      const ok = await execIn(tab.id, (sel, text) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        el.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);
        return true;
      }, [params.selector, params.text]);
      return { ok: !!ok };
    }
    case 'drop_file': {
      // attach a file (e.g. image into Slack composer) from a data URL:
      // try a synthetic paste first (rich composers handle pasted files), fall back to drag-drop
      const tab = await targetTab(params);
      const how = await execIn(tab.id, async (sel, dataUrl, fileName) => {
        const el = document.querySelector(sel) || document.body;
        const blob = await (await fetch(dataUrl)).blob();
        const file = new File([blob], fileName || 'chart.png', { type: blob.type || 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        el.focus();
        const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(paste, 'clipboardData', { value: dt });
        const handled = !el.dispatchEvent(paste); // cancelled => the app consumed it
        if (handled) return 'paste';
        for (const type of ['dragenter', 'dragover', 'drop']) {
          el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
        return 'drop';
      }, [params.selector, params.dataUrl, params.file_name]);
      return { ok: !!how, via: how };
    }
    default:
      throw new Error('unknown cmd: ' + cmd);
  }
}

// Messages from the panel UI.
// 'status' → bridge state. {cmd, params} → run a browser command locally, so the
// panel works as a standalone agent even when the local harness server isn't running.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg === 'status') { sendResponse({ connected }); return true; }
  if (msg && msg.cmd) {
    handle(msg.cmd, msg.params || {})
      .then(result => sendResponse({ ok: true, result }))
      .catch(e => sendResponse({ ok: false, error: e.message || String(e) }));
    return true; // async
  }
  return true;
});

connect();
// keep the service worker alive-ish; reconnect when Chrome wakes it
chrome.alarms?.create?.('keepalive', { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm?.addListener(() => {
  if (!connected && (!ws || ws.readyState === 3)) connect();
});
