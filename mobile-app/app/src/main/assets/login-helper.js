(() => {
  if (window.top !== window || window.__ccHahaShell) return;
  window.__ccHahaShell = true;
  const send = value => { if (window.ccHahaVault) window.ccHahaVault.postMessage(JSON.stringify(value)); };
  document.addEventListener('submit', event => {
    const form = event.target;
    const path = new URL(form.action, location.href).pathname;
    if (path === '/gateway/logout' || path === '/gateway/change-password') { send({type: 'logout'}); return; }
    if (path !== '/gateway/login' || location.pathname !== '/gateway/login') return;
    const username = form.querySelector('[name="username"]');
    const password = form.querySelector('[name="password"]');
    if (username && password && username.value && password.value)
      send({type: 'login', username: username.value, password: password.value});
  }, true);
})();
