# 自绘控件的只读位置提示

这是源码级文件接口，不读取桌面、不发送输入，也不授予权限。可信调用者先在用户已允许的当前面板图像上调用 `inspectToolbar`，确认候选与相邻锚点后，用 `describeShape` 生成相对描述；应用、版本、布局、面板和业务语义必须使用可信逻辑 ID，不能由图片猜出。用户明确选择保存路径后调用 `exportVisualHint`，文件已存在时会拒绝覆盖。

```ts
import { describeShape, inspectToolbar } from './toolbar.js'
import { exportVisualHint } from './hintFile.js'

const observed = inspectToolbar(currentAuthorizedCrop)
if (observed.kind === 'observed') {
  const descriptor = describeShape(observed.candidates, selectedId, anchorId)
  if (descriptor) await exportVisualHint(userChosenFile, {
    formatVersion: 1, kind: 'visual-position-hint',
    context: { app: 'app_id', version: 'v1', layout: 'layout_id', panel: 'panel_id', semantic: 'action_id' },
    descriptor, matching: { maxPositionDelta: 0.2, allowWrap: true },
  })
}
```

以后由用户明确选择文件，用 `importVisualHint` 读取；对当前可信上下文和新鲜面板图调用 `locateVisualHint(hint, currentContext, currentCrop, visibility)`。返回 `candidate` 也只代表位置线索；正式输入仍需原宿主独立确认真实业务语义、窗口/对象、遮挡、命中、权限和新鲜度。用户接手、目标不唯一或任何证据缺失应停止。

文件仅含限定格式的逻辑 ID、16 位形状签名、0–1 的相对位置、有限宽高比、可选邻居签名及方位、匹配限制；不含原图、绝对屏幕坐标、任意说明、实时句柄或权限。跨布局和换行需要明确配置，允许换行时必须有锚点。相同签名或遮挡无法排除时返回 unknown。已做跨进程合成图往返，尚未证明真实应用、真实多屏或系统输入的普遍效果。
