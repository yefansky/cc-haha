# 压缩共享重试预算：实验边界
基线 0175324d3。命中 code-change-safety / feature-dependency-maintenance；已核私人大脑 CC-haha 清单 CH-02.1/02.3、CH-07.3/07.5、CH-08.1、CH-12.4。依赖：压缩→fork query/stream fallback→withRetry→provider；PTL 外层重复，TokenHub streamRetry 与副作用缓冲、截断和超时保护在相同链。默认关闭只通过显式实验环境变量启用；预算每次压缩独立且不继承子代理。只约束压缩，不改变摘要和权限；失败保留旧上下文。无预算时逻辑不变。预算覆盖本客户端 withRetry operation 的发起数，不能保证下游代理或 SDK 内部重试次数；Azure 独立入口未验证前应禁用实验或明确回退，不能声称覆盖。验收：单次上限、并发隔离、失败保留旧错误、取消、工具已开始不重放、默认关闭回归、mock provider 统计、压缩恢复；真实 TokenHub/模型及安装包独立标记。主代理维护共享清单。

初始测试因模块不存在按预期失败；只实现纯预算计数原语后测试 1/1 通过。没有接入实际网络、压缩或重试；该原语不证明上限或错误保留。Azure 直接 fetch，queryModel 包装异常，fork 捕获并可能继续 fallback；真实 dispatch、异常透传和 PTL 终止尚需设计验证。实验未完成，不可合并。

## 候选实现和证据
- 默认关闭，仅 `CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET=1` 时完整/部分压缩创建独立预算；缺省预算保持原有路径。预算通过压缩 fork 的显式 override → ToolUseContext → query → Anthropic 流/非流 withRetry，另在 Azure 直发前扣减；不自动传给其他子代理。流内 RetriableStreamError 保存错误并在预算耗尽时结束重试；PTL 和 fallback 开始前检查预算。摘要模板未改。
- 本地 fake Anthropic 接口对同一预算 2 连续发 3 次查询，实收 2；fake Azure 预算 1 连续发 2 次实收 1；两个预算并发各 1 次互不影响，无预算第三次正常发送。80 项包括既有 TokenHub proxy、截断提交缓冲、超时和重试测试通过。仅客户端派发次数，不计代理内重试；请求原语测试不是压缩完整 fork/PTL/fallback 系统验收。
- 尚未验证完整压缩调用链中 hook、fork→流→非流→PTL 联合场景、真实模型、真实 TokenHub、进程崩溃及现场恢复；预算耗尽后错误是否完整显示及旧上下文完整保留需专门系统测试。实验不能默认开启或宣称生产通过。test 直接继承进程中的非模型环境变量，mock 指向 loopback，非 OS 级断网。

## 整链补充（2026-12-09）
- Windows 实际 CLI、空私有配置和 loopback 模拟服务：截断流压缩设最大重试 2，服务实收压缩请求 3 次、没有 compact boundary；失败后同一会话发下一问成功，捕获的请求包含原始用户消息。模拟 prompt-too-long 返回时实收压缩请求 3 次且无 boundary，但未证明进入截头 PTL 的内部路径。两项均通过。客户端使用受控 PATH 系统变量与假配置；非 OS 级网络隔离。压缩测试会把虚拟数据保留在 `G:/tmp/cc-haha-tracking-tests/cc-haha-print-compaction-*`，此前清理工具被策略拒绝，未绕过。
- Anthropic 和 Azure 模拟接口中，发送前取消后网络请求次数不增加、预算不消耗；修复 Azure 实验路径发送前取消仍扣预算。运行中取消、工具调用中断、PTL 截头、原始错误向界面的完整语义和 TokenHub 实际网关仍待系统验证，不能宣称完整验收或默认启用。

## 压缩整链补充验证（2026-12-10）
- 合成多轮真实 CLI 会话，loopback 返回文本 `Prompt is too long`：三次压缩请求中末次消息数小于首个，证明进入截头路径；预算耗尽后没有 compact boundary。服务端只计客户端请求，未模拟下游重试。
- 模拟 Anthropic 流已开始后取消：服务收到一次请求，取消后无重放，预算仅扣一次；发送前 Anthropic/Azure 均不发请求、不扣预算。真实 TokenHub、进程异常终止和 Azure 运行中途取消仍未测。
- 断流压缩失败的 CLI 事件包含原始 `Provider stream ended before the response completed`；同会话后续新请求包含初始用户消息且成功。测试仅验证该错误与合成历史，不代表所有 provider 的原始错误都能展示或全部历史均恢复。

## 跨路径回归补充（2026-12-10）
- 假 Azure 请求运行中取消：loopback 实收 1 次，取消后无重放，预算仅减 1。Anthropic 运行中取消同类测试此前已通过。
- 单个真实 CLI 合成多轮会话，先断流后返回 PTL，预算 5，服务实收消息数 9、9、9、7、5：前期请求后确实进入截头，预算用尽无 compact boundary，错误为 Conversation too long，续会话仍含初始用户消息。此前预算 3 红灯消息数 9、9、9，预算在截头之前耗尽，故改成可覆盖全部分支的 5（没有放宽业务断言）。
- 默认关闭的相同断流场景，服务收到多于 3 次压缩请求，无伪 boundary，续会话保留初始消息；不代表已与旧版逐字节比较。真实 TokenHub 和现场未测，预算仍为实验性质。

## 交付审查及合并顺序
- 以 0175324d3 为基线，依次应用 `46a2509b4`（默认关闭预算实验）、`ef3f578fe`（错误/旧上下文与预取消）、`53c7016d0`（PTL 截头、流中取消）、`fb9ca20ca`（Azure 运行中取消和 fork→fallback→PTL 联合、默认关闭对照）。合并只限审查后的集成分支；真实模型/网关和全功能清单仍待验，不可据此默认开启。
- 计数单位是压缩相关 `withRetry` 中的 `operation` 发起次数以及 Azure 独立 fetch 前的调用次数；SDK client 初始化、认证刷新及代理服务内部请求不计入。Anthropic 主流和非流构造客户端均显式 `maxRetries: 0`，Azure 使用一次直接 fetch；Bedrock/Vertex/Foundry 底层及下游网关内部重试未用真实链证实，不保证服务端实际总请求上限。
- 所测断流在预算耗尽时 CLI 事件包含原始中断文案；PTL 情况最终显示“Conversation too long”，不是所有异常的原始消息。`CompactBudgetExhausted` 包装可能改变错误类型/栈，故不能宣称所有服务商错误完全透传。
- 抽样证据：预算 5 的联合请求消息数 9/9/9/7/5，末次后无完成边界，失败续聊仍含原用户消息；默认关闭压缩重试多于 3 次并能续聊。Azure 与 Anthropic 运行中取消各 1 次、未重放；两次 fake provider 限额与并发隔离通过。整个 CLI 文件非单次全量运行，联合及默认关闭用例各自运行通过。

## 审查红灯修复（2026-12-10）
- 空预算此前仍先调用 getClient，可能触发认证刷新；测试先红（客户端调用 1 次），现改为循环开头先检查耗尽，实际预算扣减仍在 operation 前。新增初始化等待时取消测试，取消后不派发、不扣预算；默认无预算行为不改。
- 先断流、随后 PTL 截头且预算 4 耗尽时，先前错误地显示旧断流错误；实测红灯复现。全文和部分压缩在遇 PTL 时将最后原因更新为上下文过长；同一真实 CLI mock 红灯用例转绿，无伪 boundary。预算 5 曾恰好因 PTL 次数上限结束，未触发此问题，不能代替预算 4 反例。
- 本次专项真实 CLI mock 用例 1/1、预检及相关 API/TokenHub mock 回归 81/81；不覆盖真实 TokenHub 和全部 provider。隔离测试数据留在 G:/tmp/cc-haha-tracking-tests，按此前记录清理被工具策略拒绝，未绕过。
