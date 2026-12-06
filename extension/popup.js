chrome.runtime.sendMessage('status', (r) => {
  const ok = r && r.connected;
  document.getElementById('dot').className = 'dot ' + (ok ? 'on' : 'off');
  document.getElementById('txt').textContent = ok ? 'Connected to harness' : 'Harness not running';
});
