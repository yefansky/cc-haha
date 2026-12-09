# PDF 完整读取与写入保护
基线 3fc649d20；遵循 Mission code-change-safety 与 feature-dependency-maintenance，核对 CH-04.1、CH-03.4、CH-05.9 和权限 CH-08.1。链路：完整 PDF Read 返回的 base64 原始字节→有限文件状态缓存→Write 验证及临写前复核；页面提取不授权，自动 changed-files 不刷新授权。保护拒绝规则与 UNC 防探测、工作区已有写入、GBK/文本及缓存限额；只对 PDF Read 带指纹的项启用。不是跨进程原子 CAS；hash 检查到写之间外部进程竞争仍有窗口。回归 PDF 全读/分页/失败/读取期间变化、同/旧 mtime/同长度字节变化、通过验证后再变化、权限与缓存限额，以及文本和 GBK。清单由主代理维护。
