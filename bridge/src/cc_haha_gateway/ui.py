"""Fixed credential-free browser code; the key stays only in the HTML field."""

import base64
import hashlib


KEY_COPY_SCRIPT = """(() => {
  "use strict";
  const field = document.getElementById("access-key-value");
  const button = document.getElementById("copy-access-key");
  const status = document.getElementById("key-copy-status");
  if (!field || !button || !status) return;
  function selectKey() {
    try {
      field.focus();
      field.select();
      field.setSelectionRange(0, field.value.length);
      return true;
    } catch (_) {
      return false;
    }
  }
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "正在复制…";
    let copied = false;
    try {
      try {
        if (window.isSecureContext && navigator.clipboard &&
            typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(field.value.trim());
          copied = true;
        }
      } catch (_) {
        copied = false;
      }
      if (!copied) {
        const selected = selectKey();
        try {
          copied = selected && document.execCommand("copy") === true;
        } catch (_) {
          copied = false;
        }
      }
      if (copied) {
        status.textContent = "已复制，请安全保存，不要发给他人。";
      } else {
        const selected = selectKey();
        status.textContent = (selected ? "自动复制未成功，已选中内容。" :
          "自动复制未成功，请选中上方内容。") +
          "请手动复制（电脑 Ctrl+V 后按 Ctrl+C；手机长按复制）。";
      }
    } finally {
      button.disabled = false;
    }
  });
})();"""

KEY_COPY_SCRIPT_HASH = base64.b64encode(
    hashlib.sha256(KEY_COPY_SCRIPT.encode("utf-8")).digest()
).decode("ascii")


CONFIRM_SCRIPT = """(() => {
  "use strict";
  const form = document.querySelector("form[data-confirm]");
  if (!form) return;
  const message = form.getAttribute("data-confirm") || "确定要执行该操作吗？";
  form.addEventListener("submit", (event) => {
    if (!window.confirm(message)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
})();"""

CONFIRM_SCRIPT_HASH = base64.b64encode(
    hashlib.sha256(CONFIRM_SCRIPT.encode("utf-8")).digest()
).decode("ascii")
