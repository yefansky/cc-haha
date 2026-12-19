# 整区改版的等价出口合同（源码阶段）

用户独立审定后，将合同保存为本机 `computer-use/equivalent-contracts.json`。文件缺失、禁用、内容无效或计划摘要不匹配时不会触发。下面只是结构示意，须替换所有标识和摘要，确认原旧区域、当前新页面、真实作用及业务目标；不要把示例直接作为授权。

```json
{ "formatVersion": 1, "contracts": [{
  "id":"replan-a", "enabled":false, "app":"app", "intent":"preview", "layout":"layoutB", "version":"v1", "planDigest":"替换为原计划64位小写摘要",
  "objectScope":{"within":{"role":"window","automation_id":"window-id"},"target":{"role":"text","automation_id":"object-marker"},"field":"value","equals":"用户确认的业务对象"},
  "goals":[{"within":{"role":"window","automation_id":"window-id"},"target":{"role":"text","automation_id":"result-marker"},"field":"value","equals":"用户确认的终点"}],
  "context": {
    "app":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"app-marker"},
    "layout":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"layout-marker"},
    "version":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"version-marker"}
  },
  "oldArea":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"old-area"},
  "newPage":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"new-page"},
  "newExit":{"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"new-exit"},
  "navigation":{"within":{"role":"group","automationId":"new-area"},"role":"button","automationId":"open-new"},
  "navigationEffect":{"within":{"role":"group","automationId":"new-area"},"role":"button","automationId":"open-new"},
  "entry":"old", "region":["old"], "oldExitNode":"old", "continuation":"next", "invalidatedTargets":["oldTarget","oldExit"]
}] }
```

`entry` 必须是原计划中实际失败的旧区点击，`region` 是原计划中可安全替换的完整连通片段；`oldExitNode` 是旧片段的最终点击，`continuation` 是旧出口后继；`invalidatedTargets` 须列出所有依赖旧父区的目标。请求的对象与目标必须和合同完全相同，导航目标必须在本次允许目标之内。宿主在动作前证明旧父确实不存在、新页面存在且新出口未满足；导航后须证实控件展开、新出口出现，再经单次凭证续走并独立核验业务终点。

合同或原计划摘要、对象、目标、页面标记、权限、出口或后续依赖变化时重新审定并登记；不明投递不得重发。当前只允许一次已登记的可逆导航，失败有前缀/导航/后缀分段回执；等价修订暂不自动持久化或复用。此为源码与模拟接收链，不代表真实 UIA、安装版或实际应用已经验收。
