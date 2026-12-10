# T15 Staging 迁移演练、发布候选与回滚手册

## 1. 盘点与迁移 Dry-Run

1. 执行历史盘点：`node scripts/publication-migration-inventory.mjs`
2. 核对本地迁移序列完整性、旧迁移 `0001–0054` 零篡改与新增迁移 `0055+` 最小权限 `REVOKE ALL FROM PUBLIC`：
   ```powershell
   node scripts/verify-release-candidate.mjs
   ```
3. 在隔离无卷 staging 数据库执行 `node scripts/migrate-postgres.mjs` 与二次幂等重放（期望 `applied=0`）。

## 2. 候选门禁（AC-13）

发布候选必须在同一源码快照上取得全部以下证据：
- `pnpm test` 全量通过（0 fail / 0 cancel）
- `pnpm exec tsc --noEmit --incremental false` 退出 0
- `pnpm lint` 退出 0
- `pnpm build`（含 `prebuild` 与 `postbuild` standalone 产物审计）退出 0
- `scripts/publication-reconcile.mjs` 只读核验 PG/ES/Milvus/Neo4j 一致性
- T14a/T14 隔离恢复演练通过（RPO ≤ 24h、RTO ≤ 4h）
- T12a 人工金标与 T12 30 分钟容量负载门禁（获得外部授权语料与硬件 profile 后执行）

## 3. 灰度切换与回滚边界（G4）

- 生产切换仍受独立 **G4** 人工审批门禁保护（`verify-release-candidate.mjs` 恒定输出 `productionReleaseAuthorized: false`）。
- 生产发布通过 `deploy/songuu/release-host.sh` 与 `deploy/songuu/post-release-gate.sh` 事务性快照执行；验证失败时执行 `post-release-gate.sh rollback` 恢复旧版应用与配置。
- 回滚到旧 active 代际时，必须保留已接收的异步入库任务与已提交的撤回墓碑，不得恢复匿名 owner 权限或使已撤回文档重新可见。
