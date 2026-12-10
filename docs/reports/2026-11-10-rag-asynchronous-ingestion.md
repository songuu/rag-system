---
type: implementation-report
date: 2026-11-10
scope: commercial-rag-t05
status: local-validation-complete
---

# T05 异步入库

本轮将统一发布上传从同步准备改为持久化后异步处理。接收阶段不调用解析器或模型；原件与任务在同一事务提交后才返回 202。独立 ingestion Worker 使用现有准备引擎和发布队列，未开放生产网关写入口或增加 trusted publisher 权限。操作契约见 [运行手册](../runbooks/asynchronous-ingestion.md)。

## 实现与一致性

- `ingestion-upload.ts`：raw Request body 按背压读取，实际最多 50MiB；校验中文文件名、UUID、预览 hash、Content-Length、空文件与提前 EOF；读取总预算 120 秒、单次空闲 15 秒。旧 JSON/预览仍限制 2MiB，复用提取后的校验器。
- `0030_ingestion_jobs.sql` 与 `postgres-ingestion-job-store.ts`：256KiB 原件分块、原件摘要和不可变任务输入；流式持久化期间不取配置锁，结束后短锁检查 T04 配置再创建 queued job。失败或进程中断回滚未接受的原件，不需要另建可泄漏的临时上传状态。
- 幂等键按 tenant/corpus/requestId 隔离，比较真实内容摘要及绑定元数据；相同输入返回原 job，不同输入 409。UUID 统一小写。内部 job UUID 用作旧发布队列的全局请求 ID，避免跨知识库相同外部 UUID 互相覆盖；GET 隐藏该映射并兼容历史请求。
- Worker 采用数据库时钟、token、递增 lease generation、到期时间和 `SKIP LOCKED`，最多 3 次尝试。等待行锁之后重新检查数据库时间，过期 Worker 不能续租、重试或交接。准备阶段网络工作不持有配置事务锁。
- 交接按配置锁→任务行→当前主体/ACL/凭据共享锁，在同一事务调用现有 queue 并标记 prepared。取消、租约失效、配置漂移或权限失效使整体回滚；独立 COMMIT 响应丢失保留 request-specific UNKNOWN，不自动重新提交。
- 任务只存主体/角色/API 凭据 ID，不存 token、session 或服务密钥。每批模型调用与最终交接重新验证当前权限；legacy 也固定获准源模型和 alias/revision，并复验源标签摘要及当前模型白名单。
- 客户端直接发送 File/Blob，大文件不全量读为 Base64。小文件预览绑定不可变字节和 hash；大文件明确走异步分支。发送后取消或断网保持原 ID 的未知状态，不自动重发；prepared 不显示为已发布。

新任务和 source 表有不可变与终态保护、最小列权限和只读角色重授权清理。新增极窄授权锁函数，避免为 `FOR SHARE` 给应用扩大成员表写权限。T04 首次激活检查包含 queued/running 入库任务；取消或失败且未交接的任务不能被旧 lease 复活。旧发布 source 上限以追加迁移扩至 50MiB，stage 其余逻辑与分块/向量预算保持。

## 验证

环境为 Windows、Node 22.22.0、pnpm 12.3.4；仅使用本任务创建的回环 PostgreSQL 17 容器和专用测试库。数据库测试使用 owner 与受限应用身份，严格拒绝普通库、远端及 URL 覆盖参数。模型 IO 使用进程内固定响应或显式测试替身，没有调用业务模型或付费服务。

| 检查 | 实际结果 | 日志 |
| --- | --- | --- |
| T05 阶段组合回归 | 45 pass、3 skip、0 fail；3 个专用 PostgreSQL 集成另行显式运行，kill 清理补例另验 | `.codex-tmp/t05-ingestion-final-targeted.log` |
| 存储窄测试与相关旧模块 | 36/36 | `t05-store-narrow-final.log` |
| 存储真实 PostgreSQL | 2/2，0 skip；并发同/异输入、多 scope、50MiB 实际 queue 交接、源 DML 拒绝、取消/租约、未知 COMMIT、授权共享锁阻塞证据 | `t05-store-integration-final.log` |
| 真实 HTTP/会话/ACL/PostgreSQL | 2/2，0 skip；raw/旧 JSON、实际 chunked 50MiB/+1 回滚、断连、幂等、prepared 映射、取消及撤权；provider fetch 尝试 0 | `t05-ingestion-http-postgres.log` |
| 真实进程杀停与恢复（最终） | 3/3，0 skip；自建子进程上传中 kill 回滚，准备中 kill 后等待真实 5 秒租约到期，另一 Worker 恢复原件且仅一次入队；失败清理路径有界 | `t05-worker-crash-final.log` |
| 默认准备与模型策略回归 | 14/14，0 skip；真实 TXT 引擎与资产校验，白名单中途收紧、源标签移动及交接前收紧停止生效 | `t05-legacy-policy-green.log` |
| 真实 Worker CLI | schema/应用权限 preflight 与 empty queue 成功，输出 idle | `t05-worker-cli-postgres.log` |
| T04 真实配置/HTTP 兼容 | 4/4，0 skip，在新专用库应用全部迁移后执行 | `t05-knowledge-postgres-compat.log` |
| T03 真实认证存储兼容 | 6/6，0 skip | `t05-auth-store-postgres-compat.log` |
| T03 真实 OIDC HTTP/SDK/PG 兼容 | 3/3，0 skip | `t05-auth-http-postgres-compat.log` |
| 最终类型与 lint | tsc 退出 0；全仓 0 errors / 55 既有 warnings；后续产品和 kill fixture scoped lint 均退出 0 | `t05-typecheck-final.log`、`t05-global-lint.log`、`t05-root-increment-lint.log`、`t05-worker-crash-review-lint-final.log` |
| 完整 `pnpm test` | 退出 0；TAP 摘要合计 3152 项，3067 pass、85 skip、0 fail；主脚本存在重复覆盖，不是去重用例数，skip 不计作真实服务通过 | `t05-full-test.log`、`t05-full-test-summary.json` |
| 完整 `pnpm build` / postbuild | 退出 0；129 manifests、privateReferences=0、standaloneRaw=0；运行依赖从发布产物加载 | `t05-build.log` |
| 产物核对 | 0030 迁移存在且 SHA-256 与源码一致；环境文件 0，原 Next 开发类型引用已恢复 | `t05-artifact-verification.json` |

保留了租约等行锁跨过到期时间、UUID 大小写、legacy 模型政策中途撤销的红例。SQL 修复后在全新空库重新运行所有迁移，未改已有迁移账本。接收事务数据库空闲预算单独为 150 秒，覆盖 120 秒流预算；其他短事务仍为 20 秒，SQL 15 秒、锁等待 5 秒。

进程 fixture 初版遇到 eval/tsx 的 ESM/CJS 导出互操作和既有发布队列外键清理次序问题，已明确修复并保留失败日志；最终重建临时容器验证 3/3。测试只终止自己创建的 ChildProcess，按 close 事件有界等待，不按进程名称或系统 PID 批量终止。

## 剩余边界

50MiB 原件持久化和有界分块已验证，未测部署环境 RSS。Worker 适配现有解析器时单任务重组最多 50MiB；发布队列仍保留兼容原件副本。解析、1000 块、8MiB 向量和 12MiB chunk payload 预算继续有效，不能把接收能力写成任意 50MiB 文本都可索引。

T05 不回收旧 publisher claim，不实现交接后的取消、资料撤回、索引验证重建或物理清理；分别由 T07/T08 承接。Worker 作为独立源码服务运行，其发布编排、健康检查和运行告警属于 T14。AC-14 的 PDF P95/全量导入时间、AC-08 的并发规模和正式质量验收仍待 T12。

代码、数据库、安全与 TypeScript 复审发现均已关闭；完整测试、类型/lint、生产构建及产物门禁实际退出 0。临时数据库、原件、角色、容器 tmpfs 和私有凭据文件均已清理。未提交、推送、迁移既有业务库或发布生产；未把 fixture 指标或 skip 标记为正式商用质量/容量验收。下一优先项为 T06 解析切分与预览。
