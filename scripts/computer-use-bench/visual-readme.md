# 隔离视觉候选示例

本目录测试使用调用方授权的自有页面及图像；视觉候选不是权限或目标语义的证明。`inspectToolbar` 的颜色对比和连通区域适合简单、已授权的工具栏裁剪；复杂背景、抗锯齿、重叠、遮挡、签名碰撞或未知布局可能无法可靠识别，须返回未知或由可信宿主停止。结构描述只含粗略形状、归一位置、宽高比和可选相对锚点，不保存原始图像；它不能证明相同图标是同一业务对象。

可信宿主使用 `bindVisual(host, spec)` 获取一次性绑定，再调用 `dispatchVisual(host, spec, binding)`。宿主负责在读取之前证明作用域及语义授权、提供当前代次和焦点/取消事实、核对该语义的实际命中点，并同步派发。绑定会在派发前重新读取并核对当前像素、权限和代次；未知投递隔离该宿主。不能把不可信页面、计划或视觉匹配包装成上述宿主的授权证明。样例见 `visual-plan-host.test.ts`，它是隔离替身而非生产接线。

执行隔离回归（从产品源码根目录）：

```powershell
bun test scripts/computer-use-bench/visual-candidates.test.ts scripts/computer-use-bench/visual-toolbar.test.ts scripts/computer-use-bench/visual-host.test.ts scripts/computer-use-bench/visual-plan-host.test.ts
./scripts/computer-use-bench/run-visual-electron.ps1 -RunName <未使用的目录名>
```

Electron 脚本使用 G 盘专项临时目录、自有内存页、独立非持久会话及隔离配置；运行完成清理自有配置，保留结果。Canvas 测试使用页面构造的事件，不是系统鼠标输入；真实多屏、操作系统输入和产品授权通道另验。页面会话拦截出外请求，不声称整个进程或系统无网络。
