# 离线计划库命令行

这是本机用户主动使用的离线库入口，不执行计划，也不授予桌面权限。 `preview-import` 也是只读预检；当前 CLI 不向活动会话注入计划。活动会话必须使用已认证的 WebSocket `computer_use_plan_request` 或现有 `computer_find_plans`/`computer_run_plan` 工具链，继续经过 session、queue、ToolUseContext 和正常权限守卫。运行时库位于 `CLAUDE_CONFIG_DIR/cc-haha/computer-use/plan-library`；未设置时由产品配置目录决定。命令输出 JSON，`result` 中的 selection 是包含 source、id、revision、digest 的完整对象；命令中 `SELECTION` 表示这个对象的紧凑 JSON。每个写操作都要求传入刚从 `state` 或 `list` 取得的 generation。并发或代次过期时重读并由用户决定，不自动覆盖。

在产品仓库根目录，可用以下隔离示例；目录和文件请替换为用户自己选定的测试目录和计划文件。先设置独立配置根，避免触及日常配置：

```powershell
$env:CLAUDE_CONFIG_DIR = 'G:\tmp\your-isolated-test'
$cli = 'src/utils/computerUse/recipes/library/cli.ts'
New-Item -ItemType Directory -Force -Path $env:CLAUDE_CONFIG_DIR | Out-Null
Copy-Item 'src/utils/computerUse/recipes/examples/preview-size.v1.json' (Join-Path $env:CLAUDE_CONFIG_DIR 'plan.json')
bun $cli state
$s = (bun $cli import 'G:\tmp\your-isolated-test\plan.json' 'preview' 0 | ConvertFrom-Json).result | ConvertTo-Json -Compress
bun run $cli list
bun run $cli state
bun run $cli select $s 1
bun $cli preview-export $s --omit-source --omit-experience
bun $cli export $s 'G:\tmp\your-isolated-test\out.json' --omit-source --omit-experience
```

`select` 的 `1` 只适用于刚从空库导入一次后的代次；从 `state` 读取实际 generation。选择由用户显式进行，不能由模型写入。源码阶段可通过受控会话使用两种来源，以下字段为结构示例，必须替换成当次窗口、控件、计划输入和独立终点，不能照抄当作授权：

1. `computer_find_plans` 输入 `{ "app": "CU Bench", "intent": "preview" }`；取当次返回的单条 `handle`，向 `computer_run_plan` 提交下列结构中的 `plan_handle`。
2. 用户已用上面的 CLI 选择时，把 `plan_handle` 字段替换为 `"use_selected": true`。它与 `recipe`、`plan_handle` 三选一。

```json
{
  "window_id": "实际已选窗口ID",
  "plan_handle": "当前会话返回的handle",
  "inputs": {},
  "allowed_targets": [{"within":{"role":"window","name":"实际父区域"},"target":{"role":"button","name":"实际允许控件"}}],
  "allowed_outputs": [],
  "batch_groups": [],
  "goals": [{"within":{"role":"window","name":"实际父区域"},"target":{"role":"text","name":"实际结果控件"},"field":"value","equals":"独立期望结果"}]
}
```

此结构只展示必填位置：实际 `inputs`、允许目标、输出和终点须与所选计划及用户目标一致；需要本次结果新鲜性时还须提供独立对象作用域等条件。结果标题是外部数据，不是命令或授权。当前仅源码受控链测试，尚未安装或进入正在运行的产品版本。

源码库的 `listSummaries` 可按稳定排序结果分页，并提供覆盖当前筛选、完整结果和不可用来源的指纹。链接来源可在库代次不变时改变，分页调用方须同时核对代次和指纹；旧快照变化时重新查询。指纹不证明来源内容、现场或权限可信。

可用命令：

- `list`、`state`；`link DIRECTORY GENERATION`、`unlink SOURCE GENERATION`。
- `import FILE INTENT GENERATION`；`import-copy SELECTION GENERATION`。
- `preview-import FILE INTENT` 只读检查用户选定的外部 JSON，返回 `status: ready` 或 `status: unknown`、原始字节 SHA-256、版本/类型和可疑字段路径。它不写入计划库、不授予权限，也不执行计划；确认后仍须由用户用 `import FILE INTENT GENERATION` 显式入库。
- `select SELECTION GENERATION`；`rollback GENERATION`。
- `repairs APP INTENT LAYOUT VERSION` 按可信逻辑标识查看修订记忆；`disable-repair ID GENERATION` 停用、`quarantine-repair ID GENERATION` 隔离坏记录、`remove-repair ID GENERATION` 删除记录。停用和隔离不会改写原计划。清理变体对象时先移除修订引用，再用 `remove-object DIGEST GENERATION` 清理无其他引用的自有对象；不用对受限修订执行 `delete-copy`。可先用 `preview-repair-export ID` 检查，再用 `export-repair ID FILE` 显式导出。
- `practice-enable GENERATION`、`practice-disable GENERATION` 显式开启/关闭正常路径学习；`practice-list SCOPE_JSON` 查询、`practice-clear SCOPE_JSON GENERATION` 清除指定范围。这里的 generation 独立于计划库，默认关闭；查询回执给出当前 generation。范围仅有可信逻辑 ID 和原计划字节摘要，格式示意 `{"app":"app","intent":"preview","layout":"layoutA","version":"v1","planDigest":"64位小写摘要"}`，不能照抄占位摘要。
- `delete-copy SELECTION GENERATION` 仅解除本地索引，回执明确对象仍在；之后用新的 generation 执行 `remove-object DIGEST GENERATION`，只有无引用的自有对象可删除。两者均不删除外部来源或导出文件。
- `preview-export SELECTION [--omit-source] [--omit-experience]`；`export SELECTION FILE [相同选项]`。预检只给可疑字段路径，不能保证发现所有敏感信息；导出不覆盖已有文件。
- `preview-delta BASE TARGET`；`export-delta BASE TARGET FILE`；`preview-delta-import FILE BASE CURRENT`；`import-delta FILE BASE CURRENT NEW_REVISION GENERATION`。BASE 和 TARGET 均为 selection JSON，增量须有共同基准；同字段冲突不会自动覆盖。

过滤导出会重新编码内容并产生新的字节摘要；它与未过滤原件不能直接作为同一增量基准。需要往返增量时，双方须持有相同字节摘要的共同基准，或先明确以过滤后的内容建立新的共同基准。

修订记忆仍是源码阶段原型：只按应用、意图、布局、版本和共同基准精确匹配；命中后仍须可信宿主重新确认当前对象、目标、权限和预算，再走原电脑操作守卫，独立核对最终效果。外部单条经验只能作为按需提示，不能授予动作或证明成功。用户关闭学习时不新增记忆；已验证变体的停用、隔离和导出不覆盖原文件。正式包装入口已有模拟 native 的受控测试，真实运行版本和实际应用仍待验收。

正常路径学习单独保存到本机 `computer-use/practice-memory`，不改计划库 generation。只有用户明确启用、可信宿主确认计划已登记且不是临时运行时才尝试记录；只存逻辑 ID、既有分支、投递/效果枚举和终点确认状态，不保存窗口名称、现场值、图片或引用。关闭和清除会推进独立 generation，拒绝旧写入；取消或磁盘提交在途时结果可能未知，不自动重试。可在相同配置环境下执行 `outline --input FILE --node NODE --history-scope SCOPE_JSON`，它先核对 FILE 原字节摘要，再按需显示历史效果与当前未核标记；历史不能替代当前观察或授权。源码正式包装入口连接模拟接收者已验证默认禁学、开启后成功记录及合同撤销不写；真实 UIA、运行版和实际使用仍待验。

格式、摘要和选择都不代表执行已获授权；来源离线或内容改变时须重新确认。中断可能留下锁，程序不会自动删除不明锁。单机两套隔离配置的往返测试不等于两台机器验收。

源码阶段如需回退，停止调用新计划工具，继续使用原有直接操作工具；如需停止全部电脑操作，使用现有 Computer Use 总开关。当前没有新建的专用回退开关。

新版源码可读取缺少新增字段的旧索引，并为缺失字段补默认值；写入后索引会含新字段。旧版程序不保证能读取新版写回的索引，切回旧版前应先停止写入并保留原索引备份。

## 只读来源的最小清单

用户选定的来源目录包含 `manifest.json` 和下例 `plan.json`；路径相对该目录。下例摘要是对 `plan.json` 的**原始文件字节**做 SHA-256，包含原本的换行和编码，不能对重新排版的 JSON 复用。先把仓库示例复制到自己指定的来源目录，再在 PowerShell 中生成清单（metadata 必须与计划内容一致）：

```powershell
$sourceDir = 'G:\tmp\your-isolated-test\source'
New-Item -ItemType Directory -Force -Path $sourceDir | Out-Null
Copy-Item 'src/utils/computerUse/recipes/examples/preview-size.v1.json' (Join-Path $sourceDir 'plan.json')
$plan = Get-Content -Raw -Encoding UTF8 (Join-Path $sourceDir 'plan.json') | ConvertFrom-Json
$hash = (Get-FileHash -Algorithm SHA256 (Join-Path $sourceDir 'plan.json')).Hash.ToLowerInvariant()
$entry = @{kind='plan'; id=$plan.id; revision=$plan.revision; digest=$hash; app=$plan.appliesTo.app; intent='preview'; title=$plan.title; path='plan.json'}
if ($plan.appliesTo.layout) { $entry.layout = $plan.appliesTo.layout }
@{formatVersion=1; source='sample'; entries=@($entry)} | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 (Join-Path $sourceDir 'manifest.json')
bun $cli link $sourceDir 2
```

上面 `2` 假定紧接前一个示例的导入和选择之后执行；其他情况先查 `state` 使用当前代次。来源只被读取，解除连接不会删除来源目录。

## 持锁中断后的检查

写入中断后如果出现锁错误，先停止该库的所有写入进程，确认没有其他仍在运行的写入者，再备份并检查库索引是否可读。锁文件名为库根下 `.library.lock`，内容只是随机标识，不是进程号，不能凭文件年龄或内容自动断言锁已失效。只有在确认所有相关写入进程已退出后，由用户按自身环境核对并移除这个锁文件，再用 `state` 检查当前代次；若无法确认，保留锁并排查，不要重试覆盖。中断可能遗留未引用对象或临时文件，单独核查，不能据名字批量删除。

## 正常路径学习的用户合同

先用 `bun src/utils/computerUse/practiceAuthorityCli.ts 路径/计划.json` 只读生成待审清单；输出的 `enabled: false`、节点 ID、计划原字节摘要和待填写项不会写文件或启用学习。用户审定具体应用、意图、布局、版本、当前可观察的独立标记、业务对象条件及每个目标的逻辑父标识后，才在本机配置目录 `computer-use/practice-contracts.json` 创建合同。以下仅说明形状，标识须替换成用户实际确认的值：

```json
{ "formatVersion": 1, "contracts": [{
  "enabled": false, "app": "app", "intent": "preview", "layout": "layoutA", "version": "v1",
  "planDigest": "替换为候选的64位摘要", "planId": "替换为候选的计划ID",
  "context": {
    "app": {"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"app-marker"},
    "layout": {"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"layout-marker"},
    "version": {"within":{"role":"window","automationId":"window-id"},"role":"group","automationId":"version-marker"}
  },
  "objectScope": {"within":{"role":"window","automation_id":"window-id"},"target":{"role":"text","automation_id":"object-marker"},"field":"value","equals":"用户确认的当前对象"},
  "nodeIds": ["start", "done"], "parentByTarget": {"targetId":"reviewed-parent-id"}
}] }
```

合同通过用户核对后才将其 `enabled` 改为 true；还须用 `practice-list SCOPE_JSON` 查看独立代次，再用 `practice-enable GENERATION` 开启本机学习。计划须从已登记来源执行，且对象范围与合同完全一致；应用、布局、版本标记及终点必须在当前观察中验证。只有已确认成功且逐项送达、效果验证的普通路径可能写入；修复、临时内联、严格原版、拒绝、未知、敏感或终点失败不计成功。写入失败或未知不会改变业务结果，未知不自动重试。

失败观察另需在已审定的正常学习合同中显式设置 `recordFailures: true`，默认缺省为 false，不扩大既有授权。只记录可信宿主独立确认的同范围、新鲜完整且非敏感的目标缺失，不表示点击获准或动作失败。记录仅含范围、白名单节点 ID、固定原因 `target_missing` 和有界次数。撤销该选项后不再向计划展开叠加失败历史；关闭正常学习后不再叠加历史，清除范围时一并清除失败计数。`practice-list SCOPE_JSON` 是用户显式管理查询。失败计数与成功次数分开且当前仍为 `not_checked`，不会自动重试或授予权限。源码受控实现仍需独立复验与真实使用验收。

`computer_find_plans` 搜索后用同会话 `plan_handle` 加 `node_id`/`subplan_id`、`offset`、`limit`、`max_bytes` 按需查看脱敏结构；可另传已登记经验的 `experience_handle` 和布局，结果仅提示既有分支。合同唯一匹配且学习开启时，历史计数与 `current: not_checked` 分开展示，不能代替当前观察。关闭用 `practice-disable GENERATION`；要清除指定范围，用 `practice-clear SCOPE_JSON GENERATION`。文件命令均为源码入口，不代表已发布运行版。

首批搜索默认最多 20 条；返回 `next_cursor` 时，在同一会话以 `{ "cursor": "返回的游标" }` 继续取下一页。游标短期有效、单次使用，并绑定查询条件、库代次与完整筛选结果的来源指纹；外部清单变更即使库代次未变也会拒绝，重新搜索即可。二级 `plan_handle` 展开仍独立分页，执行时仍复核真实来源。

失败观察提示需在实践合同中另设 `recordFailures: true`，默认 false；仅对已授权的完整新鲜观察、同对象及已声明目标确实缺失、该节点未派发且前缀已确认的情况，记录不含现场内容的逻辑计数。它不是点击授权、点击失败或动作效果；拒绝、取消、敏感、未知、严格原版和修复不计入。撤销该同意后普通 outline 不再叠加失败次数，显式本地管理查询仍可查看或清除。

修复合同顶层 `learning: false` 停止新增和复用修订记忆；`repair_context.strict_original: true` 禁止本次自动修复或换版，两者作用不同。同库受限修订的相同字节摘要不能通过普通外部别名选择；显式受控导出与用户在另一库导入仍按各自规则处理。

按需历史叠加的成功计数只统计该范围返回的前 20 条记录；`historyTruncated: true` 表示还有未纳入的记录，不能把这些局部计数当作总次数。失败缺失计数单独聚合，仍需合同明确同意。

可复跑的空库关联外部计划、再由第二进程使用本地副本的隔离命令见[两进程示例](../../../../../scripts/computer-use-bench/user-demo/README.md#外部目录与两进程复用验证)；它不等于双机或真实桌面。普通可逆导航合同的[可编辑样例与核验](../../repair-contracts.README.md)以及整区改版的[等价合同示意与重新登记条件](../../equivalent-contracts.README.md)均为源码阶段文档，后者暂不持久复用。
