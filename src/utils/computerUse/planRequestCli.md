# 外部计划 sender

`planRequestCli.ts` 是一个最小的、已认证的外部计划 sender。它只向活动 cc-haha 会话的 `/ws/<session>` 发送现有 `computer_use_plan_request`，不会启动 native、绕过权限或直接调用 `computer_run_plan`。服务端仍负责 session、queue、ToolUseContext、wrapper 和正常权限链。

```powershell
$env:CC_HAHA_LOCAL_ACCESS_TOKEN = '从安全凭据来源读取的 token'
bun src/utils/computerUse/planRequestCli.ts --session SESSION_ID --input plan-request.json
```

也可以把 token 从标准输入读取。此时计划必须从文件读取，避免 token 和计划共用输入流：

```powershell
Get-Content -Raw .\token.txt | bun src/utils/computerUse/planRequestCli.ts --token-stdin --session SESSION_ID --input plan-request.json
```

默认连接 `ws://127.0.0.1:3456/ws/SESSION_ID`，可用 `--url` 覆盖。计划请求必须符合 `computerUsePlanRequestSchema`，`source.digest` 必须是小写 SHA-256。输出为 NDJSON 状态：`queued`、`delivered`、`executing` 和 terminal 状态。默认最多等待十分钟，可用 `--timeout-ms` 缩短；超时或 Ctrl-C 会发送带原 `cancelId` 的取消消息。token 不写入输出或命令状态。

计划内容仍需由服务端队列验证。`unknown`、`not_sent`、取消和会话失效都会以非零退出结束，不能自动重试。
