// show fallback if the harness server is down
fetch('http://localhost:3456/api/status').catch(() => {
  document.getElementById('frame').style.display = 'none';
  document.getElementById('fallback').style.display = 'block';
});
