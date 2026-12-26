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
      if (name && name.textContent.trim().endsWith(' · Cursor')) {
        const offline = row.querySelector('.device-offline-hint');
        if (offline) offline.textContent = '请先在电脑上启动网桥，再刷新此页。';
        if (form && !form.dataset.agentBridge) {
          const legacy = form.querySelector('button.device-enter');
          if (legacy) legacy.textContent = '进入 Cursor';
          form.hidden = true;
        }
      }
    }
    window.showAgentEntries = (id, entries) => {
      const row = devices.get(id);
      if (!row) return;
      const form = row.querySelector('form[action^="/gateway/devices/"]');
      const original = form.querySelector('button.device-enter:not([data-agent])');
      if (!original && !form.dataset.agentBridge) return;
      if (!Array.isArray(entries) && !form.dataset.agentBridge) return;
      const name = row.querySelector('.device-head strong');
      if (name && !form.dataset.agentBridge)
        name.textContent = name.textContent.trim().replace(/ · Cursor$/, '');
      form.dataset.agentBridge = '1';
      const seen = new Set();
      const tools = (entries || []).filter(tool => {
        if (!tool || typeof tool.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(tool.id) ||
            typeof tool.name !== 'string' || !tool.name.trim() || tool.name.length > 40 ||
            seen.has(tool.id)) return false;
        seen.add(tool.id);
        return true;
      });
      const key = JSON.stringify(tools);
      form.hidden = !tools.length;
      if (form.dataset.entries === key) return;
      form.dataset.entries = key;
      form.querySelectorAll('[data-agent-row]').forEach(button => button.remove());
      if (original) original.remove();
      tools.forEach(tool => {
        const line = document.createElement('div');
        line.dataset.agentRow = tool.id;
        const button = document.createElement('button');
        button.className = 'device-enter';
        button.dataset.agent = tool.id;
        button.textContent = '进入 ' + tool.name;
        if (tool.id === 'cursor') {
          button.type = 'submit';
        } else {
          button.type = 'button';
          button.addEventListener('click', () => location.assign('/device/' + id + '/' + tool.id + '.html'));
        }
        line.appendChild(button);
        form.appendChild(line);
      });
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
  caption.textContent = '这是 AI 工作机（Cursor、Codex 等）';
  label.append(checkbox, caption);
  const nameLabel = name.closest('label') || name.parentElement;
  nameLabel.insertAdjacentElement('afterend', label);
  const lead = document.querySelector('.lede');
  const originalLead = lead ? lead.textContent : '';
  checkbox.addEventListener('change', () => {
    if (lead) lead.textContent = checkbox.checked ? '生成绑定码后，到电脑上的 Code Agent Bridge 绑定页粘贴。' : originalLead;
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
