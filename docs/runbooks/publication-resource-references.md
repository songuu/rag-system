# 发布资源引用与物理清理前置验收

本验收覆盖撤回后 Milvus/Elasticsearch 资源的 reader pin、backup pin、publisher pin、共享根、未知 writer 和 GC fence。它验证 PostgreSQL 权威引用协议和最小权限，不执行物理删除；`physicalDeletionAuthorized` 始终为 false，原件和资源保持保留。

## 运行

```powershell
$env:T07_REFERENCE_ALLOW_LOCAL_DRILL = '1'
try {
  node --test src/lib/documents/publication-resource-references.integration.test.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Resource reference drill failed' }
} finally {
  Remove-Item Env:T07_REFERENCE_ALLOW_LOCAL_DRILL
}
```

脚本创建全新无卷 PostgreSQL 17 临时容器，应用当前 54 项迁移，建立 app 最小权限角色和一份协议 fixture。容器、凭据和临时目录必须在 finally 中清理；失败日志不作为通过证据。

## 2026-12-03 结果

报告：`.codex-tmp/t07-resource-drill-7fea6fdfb03ee057.json`。真实隔离 PostgreSQL 演练通过，20 项验证均为 true：

- app 角色只能使用 reader/inspection 函数，不能直接读写 resource 表；
- repeatable-read 期间拒绝 pin，旧快照 GC 被拒绝；
- server-issued reader pin、shared resource 去重和 foreign root 隔离通过；
- retention 必须显式设置，unknown pin 不会 TTL 自动过期；
- backup/publisher pins、取消任务和 writer provenance 会阻止清理；
- 新 grant、claim 变化、读已提交竞争和迟到 pin/activation/managed writer 均被拒绝；
- 任何 proof 都不授予物理删除权限，originalsRetained 始终为 true。

容器和凭据清理标记均为 true；本轮及失败加载阶段遗留的空临时目录已按精确路径核对后清理。该演练仍是 PostgreSQL 引用/GC fence 合同，不代表真实 provider 物理删除、备份恢复或生产 consumer 已运行。

## 后续边界

物理清理 consumer 仍需在明确的 G3 授权下接入真实 provider 删除、writer drain 和未知 RPC 对账。没有该授权时，系统必须停留在 proof/GC fenced/retained 状态。Recall/MRR、真实模型和人工金标不由本验收覆盖。
