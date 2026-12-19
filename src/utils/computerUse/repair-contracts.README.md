# 修复用的本机可信合同：源码候选

本文件说明正在开发的 P4 正式宿主合同；**当前尚未接入用户正在运行的产品，也不代表自动修复已通过。** 合同由用户在本机自行审核和编辑，外部计划和模型不能创建、修改或授予合同权限。没有合同、合同失效或不能核实的语义应停止。

示例见 `repair-contracts.example.json`。每个 `reversible_navigation` 条目声明逻辑应用、意图、布局和版本标签，及当前窗口内可独立观察的三个身份标记；目标与父区域使用应用稳定的 AutomationId。`effect` 和 `exit` 只支持 `exists` 或 `expanded` 的 true，可供宿主与新鲜观察交叉核对；首版仅对 `expanded` 明确从 false 变为 true 的动作尝试导航。`learning` 默认 false；只有用户明确改为 true 才允许成功后的修订保存。**可逆**是用户对已知应用动作的明确语义声明，Click 能力或名称本身不能证明它；提交、删除等不可逆动作不应写成导航。登记不得含窗口句柄、访问授权、屏幕坐标、实际业务文档值或未知页面私有内容。

在源码仓库根目录，以独立测试配置为例，用户可把示例复制到配置根的 `cc-haha/computer-use/repair-contracts.json`，按自己的应用和稳定控件身份编辑，然后运行：

```powershell
$env:CLAUDE_CONFIG_DIR = 'G:\tmp\your-isolated-test'
$contractDir = Join-Path $env:CLAUDE_CONFIG_DIR 'cc-haha\computer-use'
New-Item -ItemType Directory -Force -Path $contractDir | Out-Null
Copy-Item 'src/utils/computerUse/repair-contracts.example.json' (Join-Path $contractDir 'repair-contracts.json')
bun run src/utils/computerUse/repairAuthorityCli.ts
```

校验仅检查结构与冲突、返回条数和摘要，不执行输入、不证明动作可逆，也不授权使用。示例 ID 是占位数据，不能直接用于真实应用。接入后仍须检查当次唯一窗口、应用/布局/版本标记、独立业务对象范围、调用端允许动作、原有权限、变化效果、共享预算和最终目标。移除或更正合同会使依赖旧合同的未来尝试停止；正常短步骤仍可使用原有直接工具。需要停止全部电脑操作时使用现有 Computer Use 总开关。
