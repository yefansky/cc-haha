(() => {
  try {
    if (typeof window.ccHahaHandleBack === 'function' && window.ccHahaHandleBack() === true) return 'handled';
    if (!/^\/device\/[^/]+(?:\/|$)/.test(location.pathname)) return 'none';
    const visible = element => {
      if (!element || element.disabled || element.closest('[inert], [aria-hidden="true"]')) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(visible);
    const dialog = dialogs[dialogs.length - 1];
    const root = dialog || document;
    const labels = ['返回对话', '返回對話', 'Back to conversation', '대화로 돌아가기', '会話に戻る'];
    const button = Array.from(root.querySelectorAll('[data-testid="workbench-navigation"] button'))
      .find(element => visible(element) && labels.includes((element.textContent || '').trim()));
    if (button) { button.click(); return 'handled'; }
    if (dialog) {
      const closeLabels = ['Close dialog', 'Close activity', '关闭活动', '關閉活動', '활동 닫기', 'アクティビティを閉じる', 'Close', '关闭', '關閉', '닫기', '閉じる'];
      const close = Array.from(dialog.querySelectorAll('button[aria-label]'))
        .find(element => visible(element) && closeLabels.includes(element.getAttribute('aria-label')));
      if (close) { close.click(); return 'handled'; }
      if (dialog.getAttribute('data-testid') === 'context-usage-popover') {
        const trigger = document.querySelector('[data-testid="context-usage-indicator"]');
        if (visible(trigger)) { trigger.click(); return 'handled'; }
      }
      return 'blocked';
    }
    const drawer = document.querySelector('[data-testid="sidebar-backdrop"]');
    if (visible(drawer)) { drawer.click(); return 'handled'; }
    const settings = document.querySelector('[data-testid="settings-mobile-back"] button');
    if (visible(settings)) { settings.click(); return 'handled'; }
    return 'none';
  } catch (_) {
    return 'blocked';
  }
})()
