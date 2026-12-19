# 可交换的电脑操作计划 v1

这里定义可阅读和编辑的 JSON 计划。顺序、分支和有限状态转移都可写成同一张受限有向无环图，无需强制写成行为树。源码已有文件/标准输入读取、静态校验、只读命令行，以及通过受控宿主执行的引擎；正式 wrapper 的受控链已有模拟 native 证据，真实 native、当前运行版本和完整业务效果仍须分别验收。计划文件本身不授予权限。

`examples/preview-size.v1.json` 是自有绘图窗口的十次点击例子。窗口已有正确的倍率时，条件节点跳过展开和选择；点击预览后等待本次就绪，再读取画板、格式、倍率和尺寸。示例只依赖普通可访问的角色、名称和状态，不包含测试端编号、接收日志、真实窗口 ID 或屏幕坐标。实际控件是否暴露这些字段尚待隔离测试。例子中的“本次预览就绪”必须是能够区分旧预览的真实可观察状态；如果应用没有这种证据，结果必须保持未知。

`examples/collapsed-menu.experience.v1.json` 是不附带计划的单条经验：指定应用、树的 ID/修订和节点，在工具栏折叠时建议优先检查已有的 `via-more` 分支。源机的观察只是来源说明。本机必须重新确认应用、版本、节点、分支和当前布局；不匹配或无法判断时不改变顺序，也不能创造动作。独立经验本身既不是计划，也不授予权限。

传入参数示意为 `canvas: "画板 A"`、`scale: "2 倍"`。换成 `scale: "3 倍"` 会同时改变目标选项和验证倍率；执行器会校验输入类型与枚举。目标角色、名称和祖先仍需按实际隔离窗口的公开快照校准。

## 文档结构

顶层包含格式版本、稳定 ID、修订号、标题、适用应用与页面、所需能力、总预算、根计划、子计划，以及可选来源和单条经验。格式版本、内容修订和应用版本是不同概念。来源和经验是线索，不是授权或本机验证证明。输入类型包括字符串、数值、整数和布尔值；字符串或整数可声明允许值。输出声明类型，`read` 从当前目标字段填充。

每个计划有自己的 `inputs`、`outputs`、`targets`、`entry` 和具名 `nodes`。目标用角色和名称或稳定标识定位，并用同样的条件描述所属区域。名称可以引用本计划中声明的字符串参数。它们只是寻找线索，不能持久化当次引用、坐标、身份或权限。当前窗口及页面由调用端确定，现场必须重新观察并唯一绑定。

| 节点 | 含义 |
| --- | --- |
| `observe` | 获取当前范围的新鲜结构证据。 |
| `branch` | 按条件分别选择真、假、未知三个后继；不可见、截断和无权限不能当作假。 |
| `click` | 请求一次控件点击，并声明需要验证的效果。 |
| `independentGroup` | 描述希望合批的多个不同目标及组后验证；这不是独立性的证明。 |
| `wait` | 在期限内同时满足 `all` 的条件，选择就绪、超时或未知出口。可选 `earliest` 以计划开始或进入等待为参照设最早检查毫秒数。到时重新观察，不能凭时间直接点击。 |
| `read` | 读取当前目标字段，绑定已声明输出。 |
| `call` | 调用子计划，显式映射所有输入和输出。 |
| `finish` | 以成功、失败或暂停结束。成功必须附带至少一项可验证条件，所有输出在每条成功路径上必须已赋值。 |

谓词可检查 `exists`、`enabled`、`selected`、`expanded`、`name` 或 `value`，并与字面值或输入比较。`contains` 只用于名称和值的非空字符串，不能当作正则或代码。`changedSince` 只适用于名称或值，表示和指定动作发送前采集的同一逻辑字段比较。动作必须在该谓词的每条路径上。前后都要有可信宿主独立核实的同一业务对象范围、授权窗口、唯一逻辑目标及稳定字段证据。范围不明、对象切换或字段不匹配时是未知；新控件实例在业务范围和逻辑字段仍可证明相同时可以比较。它只提供变化线索，不能单独证明业务完成。

单击的 `effect` 是必须核验的后置条件，不是同步回执。动作已送达但效果尚未出现时，可进入紧接的有界等待；只有效果得到所需范围的证据才能视为确认。菜单展开后执行器重新获取当前证据再绑定后续目标；超时或投递未知时只读核对，不自动重发。等待使用节点期限与调用端总剩余期限中较短者；取消、窗口变化与观测失效仍需受可信宿主及独立现场验收约束。

下面是 `nodes` 内的一段示意：同一次交付里先判断面板是否展开，不需要时才点击，并在等待开始 500 毫秒后首次按最新观察判断。`panel` 目标和 `ready`、`pause` 节点需在完整计划中另行定义；这段不是可单独执行的完整文件。

```json
{
  "check": {"kind":"branch", "condition":{"target":"panel","field":"expanded","equals":{"literal":true}}, "whenTrue":"ready", "whenFalse":"open", "whenUnknown":"pause"},
  "open": {"kind":"click", "target":"panel", "effect":{"target":"panel","field":"expanded","equals":{"literal":true}}, "next":"wait"},
  "wait": {"kind":"wait", "all":[{"target":"panel","field":"expanded","equals":{"literal":true}}], "timeoutMs":3000, "earliest":{"from":"wait_start","delayMs":500}, "onReady":"ready", "onTimeout":"pause", "onUnknown":"pause"}
}
```

## 独立动作组和安全边界

`independentGroup` 可以表达同窗多个目标的预期合批，但目标不同也不证明真的独立。将来执行前必须基于当前观察、动作作用、调用端授权、可取消能力和依赖关系重新判定。任一项不成立就切段或拒绝。组后必须核验每项效果及组条件。若后端已经接收整个不可中断批次，应如实报告在途范围。

包内不能自行批准来源、权限、当前对象、禁止效果或必验业务终点。这些由调用端独立约束。数据只支持有限的控件点击；不支持键盘输入、任意代码、网络、路径访问、无限循环、递归或自行授予权限。未知字段、危险属性、缺失引用、类型不符、循环、不可达节点、未赋值输出及超限均应拒绝。

## 校验和交付边界

`schema.ts` 是唯一结构定义，`recipeJsonSchema()` 和 `experienceJsonSchema()` 分别由 Zod 生成机器可读 JSON Schema。定位器、引用、图无环、输入输出、能力、可达性、动作成本及 changed-since 支配关系还需 `validateRecipe` 语义检查。文件与标准输入在解析前限字节并拒绝重复 JSON 键；单条经验用 `validateExperience` 校验，仅作为提示。JSON Schema 不能证明实际权限、目标唯一、观测新鲜、合批安全或业务效果。

`requires` 声明格式使用的能力，静态检查会核对所有子计划；能力目录只描述协议提案，不能据此判断本机已经具备该能力。格式上合法、调用端允许、运行环境可用和实际任务完成是四个不同结果。源机经验可供查找，不可带走实时句柄或授权。

以本目录的测试文件和完整示例作为正例。反例包括多余字段、危险键、未知引用、循环、未声明能力、超预算、跨子计划枚举不兼容、不可达节点及输出未赋值。这些均是离线验证，不连接产品桌面。

## 只读命令行

源码开发环境中可运行以下命令。它们只读取给定文件或标准输入，并打印 JSON；不打开桌面，也不执行计划。安装包发现与分发尚未接入。

```powershell
bun run src/utils/computerUse/recipes/cli.ts describe
bun run src/utils/computerUse/recipes/cli.ts validate --input src/utils/computerUse/recipes/examples/bench-preview-a.v1.json
bun run src/utils/computerUse/recipes/cli.ts explain --input src/utils/computerUse/recipes/examples/bench-preview-b.v1.json
bun run src/utils/computerUse/recipes/cli.ts validate --input src/utils/computerUse/recipes/examples/collapsed-menu.experience.v1.json
bun run src/utils/computerUse/recipes/cli.ts outline --input src/utils/computerUse/recipes/examples/preview-size.v1.json --node checkMore
Get-Content -Raw -Encoding utf8 src/utils/computerUse/recipes/examples/bench-preview-a.v1.json | bun run src/utils/computerUse/recipes/cli.ts validate --input -
```

`explain` 包含目标的父级与定位、分支、等待和合批候选。它不会判定现场存在、当前权限、目标可操作或最终成功。两个 `bench` 文件是自有隔离窗口的公开字段候选，须在真实快照核验后才能称为适用。执行必须经正式会话宿主和调用端独立授权及终点约束；本只读 CLI 没有执行命令。

`outline` 默认脱敏，返回逻辑节点及参数 ID、参数类型、受限角色、父级角色、前驱/后继、比较字段与等待时限；支持 `--subplan 子计划ID`、`--node 节点ID` 和 `--offset 起始序号`，超出单页时返回 `truncated` 和 `nextOffset`。根计划使用默认入口；`root` 是格式保留名，不能作为子计划 ID，同名文件会被语义校验拒绝。它不会输出目标名称、比较字面值、枚举内容或来源说明。用户可用[离线库命令行](library/README.md)导入、检索和选择计划；源码正式包装入口已有分页与按需展开的受控替身测试；尚未证明安装版或真实应用可用。

执行器报告中的 `observations` 是执行器请求宿主观察的次数，宿主内部权限、焦点或终点检查产生的额外读取需由宿主另行统计。`batches` 和 `actions` 是交给宿主检查的调用和动作数量，不代表系统已接受或应用已生效；实际投递以逐项回执为准。
