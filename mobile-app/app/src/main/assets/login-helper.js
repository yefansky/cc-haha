(() => {
  if (window.top !== window || window.__ccHahaShell) return;
  window.__ccHahaShell = true;
  const send = value => { if (window.ccHahaVault) window.ccHahaVault.postMessage(JSON.stringify(value)); };
  if (location.pathname === '/gateway/devices' && window.ccHahaReading) {
    const machines = Array.from(document.querySelectorAll('.device-swipe')).map(row => {
      const action = row.querySelector('form[action^="/gateway/keys/"]')?.getAttribute('action') || '';
      const device = /^\/gateway\/keys\/(cgk_[\w-]+)\/revoke$/.exec(action)?.[1];
      const name = row.querySelector('.device-head strong')?.textContent?.trim();
      return { device, name };
    }).filter(row => row.device && row.name);
    window.ccHahaReading.postMessage(JSON.stringify({type: 'machines', machines}));
  }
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
