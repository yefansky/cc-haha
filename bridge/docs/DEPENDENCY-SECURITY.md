# 发行依赖安全检查

2026-09-08 核查上游安全公告后，实验候选版从 rc1 撤回，重新以 rc2 验收。运行依赖 aiohttp 从骨架阶段的 3.12.15 升至 3.14.3；全平台 wheel SHA-256 重新生成，安装保持 require-hashes 与 wheel-only。

升级依据：

- [C HTTP response parser 越界读取导致拒绝服务，GHSA-cq5v-8q36-5273](https://github.com/aio-libs/aiohttp/security/advisories/GHSA-cq5v-8q36-5273)：公告影响范围 <=3.14.2，修复 3.14.3。
- [WebSocket upgrade 请求解析歧义，GHSA-mfx4-hv73-q22v](https://github.com/aio-libs/aiohttp/security/advisories/GHSA-mfx4-hv73-q22v)：公告影响范围 <=3.14.1；采用更高已发布版本并重新执行 HTTP/WS、TLS、流控及真实桌面回归。
- [自动解压资源耗尽，GHSA-6mq8-rvhq-8wgg](https://github.com/aio-libs/aiohttp/security/advisories/GHSA-6mq8-rvhq-8wgg)：虽本工程为保留原表示已关闭代理自动解压，仍升级依赖，不将局部缓解当成旧版依赖全部安全的证明。

同日对 runtime 锁定的 10 个包及精确版本调用 OSV querybatch，返回均无已收录公告。查询只发送公开包名与版本，不发送代码、凭据或用户数据。

这是对已知上游公告的版本核查，不是保证不存在未知漏洞，也不是渗透测试认证。今后更新依赖必须重新生成锁文件、审查差异并执行发行验收；用户不需要自行安装这些依赖，完整发行包已包含运行组件。
