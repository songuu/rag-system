# G3 发布资源物理清理门禁

此流程只适用于已经完成撤回、保留期和引用证明的发布资源。当前仓库默认只读；`PostgresPublicationResourceReferences` 的 proof、`reserveGc`、pin 和 reconcile API 永远不授予物理删除权限。必须由部署管理员单独授权 G3，才能接入 provider 删除 consumer。

## 前置条件

每个待清理文档必须同时满足：

1. PostgreSQL 当前 head 已撤回，withdrawal revision 与 cleanup request identity 一致。
2. 原件、PDF、图谱和发布资产仍可按当前授权读取，备份快照已完成并可恢复。
3. `inspectCleanupReferences` 返回 `eligible=true`，`blockers=[]`，active/retained roots、reader/backup/publisher pins 和 unknown writers 全为 0。
4. 两个 provider backend identity 已验证；对应资源已进入 `gc_fenced`，writer drain evidence 与 fingerprint 已由可信 coordinator 记录。
5. 未存在正在运行的 publisher operation、unknown grant event、reader/backup pin 或未对账的迟到 RPC。
6. 清理请求、证明、provider 资源 identity 和删除授权均绑定同一 scope、document、generation、manifest digest；禁止使用旧 generation 的 proof。

任何一项不满足都必须停止在 retained/GC fenced 状态。proof 中的 `physicalDeletionAuthorized=false` 是硬约束，不能由配置或客户端请求覆盖。

## 授权与执行边界

G3 授权必须是独立的变更单，包含 sandbox/环境、tenant/corpus/document、generation、资源 identity、保留期、备份引用和回滚/恢复负责人。审批前只允许：

```powershell
node scripts/publication-reconcile.mjs <sandbox-id> <tenant> <corpus>
```

该命令只读核对 PostgreSQL head、ES/Milvus/Neo4j seal 和当前视图，不修复、不删除、不创建新 seal。运行输出不得包含 DSN、密码、原文或 provider SDK 错误。

获得 G3 授权后，consumer 仍必须按以下顺序工作：

1. 重新读取 proof 并锁定 cleanup request；检查当前 revision、root/pin/writer 计数和 backend identity。
2. 在 provider 侧以精确 resource identity 执行删除；每个 RPC 禁止重试，结果未知时永久保留 identity 并进入 reconcile 队列。
3. 对 ES 检查 index 不存在，对 Milvus 检查 collection 不存在；Neo4j 图谱资源需单独执行版本化删除证明。
4. 重新读取 PostgreSQL 资源表和 proof，记录删除证据、时间、operator、provider response digest；任何不一致都报告 unknown，不推进 head。
5. 删除原件/PDF/图谱前再次检查 retention、backup pin 和引用计数；删除失败或未知时保留可恢复资产。

当前代码没有实现上述 provider 删除 consumer，因此不得通过命令行参数、环境变量或手工 SQL 绕过该门禁。新增 consumer 必须先补真实 provider 故障/unknown RPC 回归，再在隔离环境执行。

## 已有前置证据

资源引用/GC fence 的隔离 PostgreSQL 演练：`.codex-tmp/t07-resource-drill-7fea6fdfb03ee057.json`。54 项迁移、最小权限、pin、root、retention、unknown writer、竞态和 proof 全部通过，容器和凭据已清理；这证明了“不能删除”的前置合同，不能当作物理删除完成。

人工金标、Recall@10/MRR、Docling/OCR 与真实模型质量不属于 G3 清理授权范围，仍需独立数据和评测门禁。
