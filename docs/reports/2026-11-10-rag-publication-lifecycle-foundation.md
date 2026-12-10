# T07 首片：事务撤回、删除意图与核对

T14a 完整门禁通过后继续实施；本片已实现内部存储契约，T07 整体仍进行中。范围说明见 [首片计划](../plans/2026-11-10-rag-publication-lifecycle-foundation.md)。

## 已实现

- `0033_publication_lifecycle.sql`：以现有 head 为前提，按 head→asset 锁序检查真实资料、当前 trust、expectedRevision 与请求身份；同事务调用旧 publication revoke、停止 canonical retrieval、记录不可变撤回回执。delete 另写不可变 cleanup intent。
- `PostgresPublicationLifecycleStore`：严格 scope/UUID/bigint/回执，完全幂等重放与 scoped 状态读取；提交结果未知返回同一 requestId 供核对。缺失 receipt 只代表当前读取没有看到，不等于并发请求绝不会提交。
- 删除意图固定 `pending_reference_proof`、`executable=false`，不保存“该文档独占物理索引”的错误假设；当前无 cleanup consumer、物理删除 RPC 或自动恢复旧 active generation。
- PUBLIC 无执行权限，应用角色尚未获新函数授权。HTTP 守卫、控制台、启停及恢复入口仍保持既有状态；这不是用户已可从界面执行删除的声明。

共享工作区在实施期间新增 `0032_ingestion_document_metadata.sql`，首次隔离 runner 在任何迁移应用前发现重复编号并停止。本任务只将自己的新迁移顺延为 0033，保留他人的 0032；后续预留 T08=0034、T13=0035，实施时仍重查编号。

## 实测

[脱敏原始记录](data/2026-11-10-t07-withdrawal-foundation.json)。`T07_ALLOW_LOCAL_DRILL=1 node --import tsx --test src/lib/documents/publication-lifecycle.integration.test.mjs` 退出 0，1/1；新建 tmpfs PG17 应用 33 份迁移，约 5.09 秒业务 fixture 核对，含最终清理的整个 test 约 6.12 秒。没有访问 Milvus、Elasticsearch、模型或生产服务；provider seals 仅是隔离 SQL fixture。

真实 PostgreSQL 验证：

- published 文档撤回后旧视图与引用立即失效，原件与历史记录保留。
- 相同请求重放不再次撤回；同可见文档 action 冲突返回 409；跨 tenant/corpus/document/trust 的已用与未用 UUID 均返回 404，不泄露其他 scope 的请求存在性。
- 不存在文档不创建空 head。两个请求竞争同 head/CAS 仅一个成功；相同 UUID 竞争不同文档也只撤回成功方。
- 原 staging Worker 的租约失效。清理 insert 故障会把 head、metadata、receipt 一起回滚；模拟成功提交后丢失响应，仍能按原 ID 核对已提交意图。
- owner 直接更新/删除 cleanup intent、删除 withdrawal receipt 均返回 23514；检查后回执不变。PUBLIC/应用角色直接执行新入口被拒绝。revoke 不产生物理清理请求。

定向单元 10/10，普通 test 命令另 skip 1 个 opt-in 真实服务测试。代码/TS/SQL/安全复审问题均关闭。首个重复版本 fixture 与两个通过 fixture 共 3 个任务自建 PG 容器已清理，测试凭据已删除。

组合后的完整 `pnpm test` 退出 0，TAP 累计 **3380 tests / 3290 pass / 90 skip / 0 fail / 0 cancelled**（含重复套件，不代表独立用例数）。`pnpm exec tsc --noEmit --incremental false`、`pnpm exec eslint .`、`pnpm build`/postbuild 均退出 0。共享工作区 lint 56 warning，本任务文件定向 0 warning；比 T14a 多的一条来自并行工作中的 knowledge/config-schema.ts，未改动该文件。131 份 manifest 的 privateReferences=0、standaloneRaw=0，原生 SDK 从产物加载；next-env.d.ts 精确恢复构建前字节。

日志位于 `.codex-tmp/t07-full-test.log`、`t07-typecheck-final.log`、`t07-global-lint.log`、`t07-build.log`、`t07-lifecycle-live-verified.log`；哈希见 `.codex-tmp/t07-validation-snapshot.json`。本轮没有提交、推送、应用业务库迁移或生产写入。

## 未完成

当前没有接通 HTTP/CSRF/角色矩阵、新状态 UI、重新启用/重发任务、ingestion job 取消、持久共享 root/resource 引用、保留根/备份/读者租约或实际清理。后续接入时需明确提升 runtime schema/readiness 与打包迁移契约，再提供最小应用函数授权；正式清理仍需最新撤回/ACL、资源证明、dry-run、保留期及 G3 授权。本片的不可执行 intent 不能作为物理删除许可。
