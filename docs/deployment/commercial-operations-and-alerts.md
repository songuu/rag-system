# T14 商用运维、分离健康检查与告警手册

## 1. 分离健康检查接口

- **Web 存活探针**：`GET /api/health/live`（仅确认进程存活，不触碰数据库或模型）
- **Web / Worker 分离就绪探针**：
  - `GET /api/health?component=web`
  - `GET /api/health?component=ingestion-worker`
  - `GET /api/health?component=search-index-worker`
  - `GET /api/health?component=graph-control-worker`
- 非法组件名称返回 `400 invalid_component`，不泄露内部拓扑或 DSN。

## 2. 告警规则基线（见 `src/lib/ops/service-health-and-alerts.ts`）

| 告警项 | 阈值 | 级别 | 处置动作 |
| --- | --- | --- | --- |
| 组件不健康/未就绪 | `healthy=false` 或 `ready=false` | critical | 触发值守、检查容器与迁移状态 |
| 核心依赖不可用 | PG / Milvus / ES / Neo4j 任一 false | critical | 核对连接与隔离降级状态，不关闭安全围栏 |
| 入库/投影队列积压 | `queueBacklog > 200` | warning | 排查 Worker 租约与下游限流 |
| 队头滞留超时 | `oldestQueuedAgeSeconds > 600` | critical | 检查卡死租约与模型容量 |
| 5 分钟错误率 | `errorRate5m > 1%` | critical | 对照 AC-08 触发回滚评估 |
| 工作区费用预算 | `≥ 80%` warning / `≥ 95%` critical | warning / critical | 核对 `workspace_usage_ledger` 与配额策略 |
| 未知供应商用量激增 | `unknownUsageCount1h > 5` | warning | 检查供应商响应元数据与断连日志 |

## 3. 备份恢复与 AC-12 SLO 核验

- 执行一致性备份与隔离恢复：`pnpm rag:backup` / `pnpm rag:restore`（详见 [rag-backup-restore.md](rag-backup-restore.md)）。
- 恢复后通过 `evaluateRecoveryDrillSlo` 校验：RPO ≤ 24 小时、RTO ≤ 4 小时、原件完整、ACL 有效、发布 head 一致、已撤回文档仍不可见、引用可回读且密钥引用有效。
