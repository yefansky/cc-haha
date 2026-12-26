(() => {
  'use strict';
  // Device labels are visual hints only. The original gateway forms still select devices.
  if (location.pathname === '/gateway/devices') {
    const devices = new Map();
    for (const row of document.querySelectorAll('li.device-swipe')) {
      const name = row.querySelector('.device-head strong');
      const form = row.querySelector('form[action^="/gateway/devices/"]');
      const action = form && form.getAttribute('action');
      if (action && /^\/gateway\/devices\/cgk_[A-Za-z0-9_-]{16,64}\/select$/.test(action)) {
        devices.set(action.split('/')[3], row);
      }
      if (!name || !name.textContent.trim().endsWith(' · Cursor')) continue;
      const offline = row.querySelector('.device-offline-hint');
      if (offline) offline.textContent = '请先在电脑上启动 Cursor 远程会话服务，再刷新此页。';
      if (!action || !/^\/gateway\/devices\/cgk_[A-Za-z0-9_-]{16,64}\/select$/.test(action)) continue;
      const button = form.querySelector('button.device-enter');
      if (button) {
        button.textContent = '进入 Cursor';
        button.title = '根据设备名称提示，进入后以实际页面为准';
      }
    }
    window.showCodexStatus = (id, count) => {
      const row = devices.get(id);
      if (!row) return;
      const old = row.querySelector('.codex-status');
      if (old) old.remove();
      if (!Number.isInteger(count) || count < 1) return;
      const badge = document.createElement('div');
      badge.className = 'device-meta codex-status';
      badge.textContent = '● Codex 已打开 · ' + count + ' 个窗口';
      row.querySelector('.device-head').insertAdjacentElement('afterend', badge);
    };
    return Array.from(devices.keys());
  }
  if (location.pathname !== '/gateway/new-device') return;
  const form = document.querySelector('form[action="/gateway/bindings/create"]');
  const name = form && form.querySelector('input[name="label"]');
  if (!form || !name || form.dataset.cursorHelper === '1') return;
  form.dataset.cursorHelper = '1';
  const label = document.createElement('label');
  label.className = 'check';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  const caption = document.createElement('span');
  caption.textContent = '这是 Cursor 工作机（名称自动添加 · Cursor）';
  label.append(checkbox, caption);
  const nameLabel = name.closest('label') || name.parentElement;
  nameLabel.insertAdjacentElement('afterend', label);
  const lead = document.querySelector('.lede');
  const originalLead = lead ? lead.textContent : '';
  checkbox.addEventListener('change', () => {
    if (lead) lead.textContent = checkbox.checked ? '生成绑定码后，到电脑上的 Cursor 远程会话绑定页粘贴。' : originalLead;
  });
  form.addEventListener('submit', () => {
    if (!checkbox.checked) return;
    const current = name.value.trim();
    if (current.endsWith(' · Cursor')) return;
    let safe = '';
    for (const character of current) {
      if ((safe + character).length > 191) break;
      safe += character;
    }
    name.value = safe ? safe + ' · Cursor' : '工作机 · Cursor';
  });
})();
