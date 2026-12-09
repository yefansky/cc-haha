# 压缩共享重试预算：实验边界
基线 0175324d3。命中 code-change-safety / feature-dependency-maintenance；已核私人大脑 CC-haha 清单 CH-02.1/02.3、CH-07.3/07.5、CH-08.1、CH-12.4。依赖：压缩→fork query/stream fallback→withRetry→provider；PTL 外层重复，TokenHub streamRetry 与副作用缓冲、截断和超时保护在相同链。默认关闭只通过显式实验环境变量启用；预算每次压缩独立且不继承子代理。只约束压缩，不改变摘要和权限；失败保留旧上下文。无预算时逻辑不变。预算覆盖本客户端 withRetry operation 的发起数，不能保证下游代理或 SDK 内部重试次数；Azure 独立入口未验证前应禁用实验或明确回退，不能声称覆盖。验收：单次上限、并发隔离、失败保留旧错误、取消、工具已开始不重放、默认关闭回归、mock provider 统计、压缩恢复；真实 TokenHub/模型及安装包独立标记。主代理维护共享清单。

初始测试因模块不存在按预期失败；只实现纯预算计数原语后测试 1/1 通过。没有接入实际网络、压缩或重试；该原语不证明上限或错误保留。Azure 直接 fetch，queryModel 包装异常，fork 捕获并可能继续 fallback；真实 dispatch、异常透传和 PTL 终止尚需设计验证。实验未完成，不可合并。

## 候选实现和证据
- 默认关闭，仅 `CC_HAHA_EXPERIMENTAL_COMPACT_BUDGET=1` 时完整/部分压缩创建独立预算；缺省预算保持原有路径。预算通过压缩 fork 的显式 override → ToolUseContext → query → Anthropic 流/非流 withRetry，另在 Azure 直发前扣减；不自动传给其他子代理。流内 RetriableStreamError 保存错误并在预算耗尽时结束重试；PTL 和 fallback 开始前检查预算。摘要模板未改。
- 本地 fake Anthropic 接口对同一预算 2 连续发 3 次查询，实收 2；fake Azure 预算 1 连续发 2 次实收 1；两个预算并发各 1 次互不影响，无预算第三次正常发送。80 项包括既有 TokenHub proxy、截断提交缓冲、超时和重试测试通过。仅客户端派发次数，不计代理内重试；请求原语测试不是压缩完整 fork/PTL/fallback 系统验收。
- 尚未验证完整压缩调用链中 hook、fork→流→非流→PTL 联合场景、真实模型、真实 TokenHub、进程崩溃及现场恢复；预算耗尽后错误是否完整显示及旧上下文完整保留需专门系统测试。实验不能默认开启或宣称生产通过。test 直接继承进程中的非模型环境变量，mock 指向 loopback，非 OS 级断网。
