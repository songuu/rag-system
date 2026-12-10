# T07 第一片：事务撤回与持久删除意图

前置：T14a 本地完整门禁及隔离恢复已通过，见 [验收报告](../reports/2026-11-10-rag-backup-recovery.md)。本片属于 T07 的本地实现，不修改生产数据库，不开放物理清理、启用或旧代际恢复。

## 契约

共享工作区新增了独立的 0032_ingestion_document_metadata.sql；本片仅将自己的新迁移顺延为 0033_publication_lifecycle.sql，保留既有迁移。新增 0033_publication_lifecycle.sql 与 PostgresPublicationLifecycleStore。可信服务端先完成当前权限校验，再按 tenant/corpus/document、requestId、expectedRevision、actor 和 action（revoke/delete）调用。函数先锁已有 head，再校验真实 canonical 资料及 trust；不存在的资料不得通过既有 revoke 隐式创建空 head。

同一事务调用已有 publication revoke（清 active pointer、增加 head revision/generation、失效 queued/staging lease）、写不可变撤回回执/墓碑及审计身份。delete 另写持久清理请求，状态固定 pending_reference_proof、executable=false。清理目标是逻辑文档及 withdrawalRevision；不得把旧物理 collection/index 当作该文档独占资源。

相同 requestId 的完全相同意图重放返回原回执，不再次推进 head。不同意图冲突；提交结果未知按原 requestId 与同 scope/document 查询，不能换 ID 后假设第一次没有提交。墓碑、回执和保留资产不随资料行删除级联。

## 验收

单元验证参数、bigint、receipt 与错误契约；真实新建隔离 PG17 验证：CAS、并发竞争、幂等/冲突、跨 scope 读取、不生成空 head、同事务清理写失败整笔回滚、丢失回执后核对、旧 Worker fencing、当前引用立即失效、原件保留与清理不可执行。测试中的 provider seal 仅为隔离 SQL fixture，不访问或证明真实索引。

## 后续边界

本片不改当前 HTTP 503 守卫，不代表 UI 已可删除，也不提供 cleanup consumer。后续先接通角色/CSRF/版本化请求与状态展示，再实现持久 root/resource 引用、备份/保留根/读者租约和当前 ACL/墓碑过滤，最后才为物理清理提供经验证的许可与独立 G3 授权。现有 restore 只解除 revoked、不恢复旧 active pointer，不能直接作为启用开关。
