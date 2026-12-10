---
type: verification-report
status: locally-verified
created: 2026-12-01
scope: T10d1a-ingestion-retry-pg-http
implementation_complete: true
verification_complete: true
---

# T10d1a 失败任务恢复：服务端验收

当前主体可以为自己同库、同登录模式的 failed 任务创建一个关联的新任务。新原件、job 与不可变回执一次事务提交；原任务终态、自动尝试次数、租约和旧取消身份保持。每个 parent 只有一个 child，手工恢复链最多三层，worker 的三次自动尝试上限保持。

本轮只交付 PG 与 HTTP 能力。界面按钮、持久检索记录以及整体 T10 继续待办，下一片为 T10d1b。开工冻结合同见[安全恢复合同](../plans/2026-11-30-rag-ingestion-retry-contract.md)，执行完成状态以[完成收据](../../.codex-tmp/t10d1a-final-confirmation.json)为准；合同原始字节保留。

## 验证结果

| 项目 | 当前结果 |
| --- | --- |
| 同源完整门禁 | 1733 项；摘要 `828e233ed67c2adf347869dd1c8b3a35c60ebe24a8856d0bd09c2f2fbff9bb84`；原五个命令全部退出 0，源码前后相同 |
| 全量测试 | 4893 项；4765 通过、128 条件跳过、0 失败、0 取消 |
| 原生 PostgreSQL | 真实受限 LOGIN、51 个迁移与 ledger 逐 SHA；19 组 / 22 项通过 |
| 原件复制观测 | 50MiB / 200 行、单行最多 262144 字节；本机 1784ms，RSS 增量 11968512 字节 |
| 独立复审 | 代码、TypeScript、安全及 SQL 专项均通过，绑定最终 SHA；已修发现保留 |
| 严格产物检查 | 51 个迁移、133 份清单；私有/运维引用与 raw 源码均 0 |
| 资源清理 | 自有临时容器已移除，应用/操作员池关闭，凭据文件 0 |

原五门禁保持原顺序：`pnpm test`、前置 `tsc --noEmit --incremental false`、全仓 `eslint .`、`pnpm build`、后置同一 tsc。使用既有验证器和严格产物函数，仅对已冻结的 51 迁移数量作可逆适配；旧 50 个 SQL 原字节保持，缺失、篡改、额外迁移及历史审计锚点变化的六类自测通过。

原生场景覆盖真实会话/CSRF/当前 ACL、跨主体与跨库隐藏、凭据更换和撤销、双连接竞争、配置锁竞争、原件索引/字节/SHA 损坏、复制取消/期限、提交前撤权、丢 COMMIT ACK 与原 pair 回读、三层链、旧取消隔离，以及真实 worker 仅向既有 queue 交接 child 一次。`WHEN(false)` 替换触发器时能力探测确实拒绝；精确恢复原定义后重新通过。

## 接口与安全边界

- `POST /api/documents/publications?action=retry`：JSON 仅有 `parentRequestId` 和 `retryRequestId`，最多 1KiB，超限 413。两者为互异 UUID。
- `GET /api/documents/publications?action=retry&parentRequestId=...&retryRequestId=...`：先授权 parent，再核对不可变关联。`not_observed` 不证明永远不会提交，不解除 unknown 围栏。
- tenant/corpus/actor/accessMode/角色与凭据来自服务器；当前权限及模型准入在事务锁内再验。新 child 记录有效角色，重放不改旧凭据或角色。
- 源与配置身份从原任务派生，客户端不能指定。源缺失/损坏要求重新选原文件，连接器绑定或任意已有发布状态拒绝复制。queue 检查使用内部 job.id，并检查原文档的发布状态。
- 202 只表示持久受理，响应 `backendVerified:false`。unknown 只按原两个 UUID 读回，不自动重发 POST、不换 ID。GET 在 intake 暂停时仍可授权核对。

## 保留的失败与限制

首次原生启动因夹具的解析/Embedding revision 使用普通字符串而失败，已改为合法 SHA256 固定身份，并先补真实 schema/executable 配置红绿测试。v3 完整回归在类型复审发现两处夹具 Promise 拒绝观察缺口后主动中止（165 秒 / 821 项不完整，不计通过），修复后重新冻结与完整重跑。v4 原生启动遇本机 Docker 未运行，在创建 PG 前失败；恢复本地引擎后，v5 attempt 仍使用同一 v4 源码，22 项通过。所有失败、取消、清理与早期收据原字节保留。

HTTP 为进程内实际 Request/Response 路由与真实认证存储；本片没有新增界面，因此不冒称本轮 Chrome 验收。准备步骤使用本地确定性 asset，授权和真实 queue 不替换；不代表实际模型、解析质量或索引正式发布。50MiB 为逐块生成的可压缩文本，内存/耗时只是本机观测，不是最坏磁盘成本或生产 SLO。动态全表备份包含新回执表，SQL 复审确认 post-data 恢复顺序；本片没有重跑完整备份恢复演练。root FK 没有新增反向索引，当前应用无 job 删除权限。

未执行生产迁移、部署、物理删除、外部模型调用、提交或推送。T10d1b、T10d2、T11、人工质量和正式负载分别验收。
