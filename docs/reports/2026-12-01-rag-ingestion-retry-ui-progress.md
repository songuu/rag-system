---
type: implementation-progress
status: verification-pending
created: 2026-12-01
scope: T10d1b-ingestion-retry-ui
implementation_ready: true
verification_complete: false
t10d1b_complete: false
---

# T10d1b 实施进展与未关闭门禁

恢复界面、资格查询、跨标签单次派发、未知结果保护及子任务跟踪已实现。本报告记录预验收进展；T10d1b、T10d1 和整体 T10 尚未收口，未生成完成收据。

已修复两项实际发现：双标签在明确拒绝后可能使用旧快照再次 POST，现按读取前的 journal 代次核对；原生 PostgreSQL 的 Date 经 String 转换丢失毫秒，现保留原始时间精度，并增加独立数据库原始时间对照。原失败任务、错误与旧取消意图均保留。

UI 恢复写入要求 OIDC 的稳定主体/知识库身份和原生 Web Locks；缺少这些条件时保留只读核对。未知结果只查询原 parent/retry UUID，不换 ID、不自动重发或按时间解锁。资格查询不是提交证明。

## 已验证的快照

冻结 v4 含 1753 份源码，摘要为 `06101f7aeffc817c8bab1fdb5924d02f5f578e8f30e0f8a342d4b0875c8fb818`。全部源码已逐 SHA 保存在[本地归档](../../.codex-tmp/t10d1b-candidate-v4-source.zip)，归档 SHA 为 `58eac0c25f702986e67e12183c1bf9d89c984080d9537f906602ba0b2a5eeae5`。

| 检查 | 实际结果 |
| --- | --- |
| 原五门禁 attempt-v5 | 全部退出 0，源码前后相同 |
| 全量测试 | 4981 项，4853 通过、128 条件跳过、0 失败、0 取消 |
| 原生 PG / HTTP | 20 组、23/23 通过，前后源码相同，包含全部 52 迁移及 ledger |
| 最新构建的 Chrome | 8 组交互通过；3 张桌面/移动端截图已人工查看 |
| 独立源码复审 | 代码、TypeScript、安全的 31 文件精确绑定及 SQL 增量复审已通过 |
| 资源清理 | 三轮 Chrome 与全部原生探针的 7 个自有临时容器均独立确认已移除，浏览器、池、凭据与控制文件已清理 |

Chrome 覆盖真实文件提交、双击/双标签单 POST、原件/配置/连接器/已交接拒绝、真实提交后丢回执、刷新和离页保护、损坏存储、两账号两库与三种角色、凭据撤销、降权后的迟到响应、实际 Next Link/RSC。认证、配置、恢复事务使用真实临时 PG；目录、预览和准备使用固定本地数据，未验收外部模型、实际解析质量或原生索引发布。

首次 Chrome 实测因毫秒精度问题失败，修复后两次新夹具均通过。另一次完整回归因既有合成 Turbopack 编译超过 60 秒失败；原预算独立重跑约 16 秒通过，随后整轮 attempt-v5 通过。原失败与清理证据保留，不拼接不同轮次充当成功。

## 当前阻塞与后续

原五门禁结束后，连接器继续编辑，最终严格产物审计和 Chrome 的整仓前后核对发现 6 处外部变化：`conditional-source-ingestion.ts`、新增 `conditional-source-replacement.test.mjs`、`confluence-ingestion.ts`、`postgres-connector-binding-store.ts`、`s3-ingestion.ts`、`webdav-ingestion.ts`。因此当前工作区不等于已验 v4，严格审计正确拒绝，未生成最终产物验收文件或完成收据。不能将 Chrome 场景通过等同于当前整仓版本验收通过。

变化已记录在[差异证据](../../.codex-tmp/t10d1b-after-final-gates-source-drift.json)，原五结果在[完整门禁记录](../../.codex-tmp/t10d1b-final-v5-gates.json)。随后 package 的 `test:connector-binding` 也继续变化；本片的 `test:ingestion` 及其余 30 个文件保持已审内容。用户最近确认连接器仍在编辑；本片保留全部并行改动，没有推断其已停写。D1a 的 209 项及更早 C2/C1 的 313/141 项历史证据仍可按映射还原。

待源码稳定后，重新冻结包含全部最新改动的版本，完整重跑原五门禁、原生 PG/HTTP、Chrome 和全部迁移严格产物审计。全部通过前保持 T10d1b 未完成，不推进 T10d2；未执行生产迁移、部署、提交或推送。

## 续检：v6 冻结后的启动前变化

本轮两次整仓采样相隔 79.86 秒，1754 项源码一致，52 个迁移原字节保持。随后冻结 v6，源码摘要为 `47c5477bec44660ecda600471e42203ab9c08a6b00ea552fcd56023c4cec4f05`；[全部源码归档](../../.codex-tmp/t10d1b-candidate-v6-source.zip)的 SHA 为 `805f1a0882caaff13b4cd004b3b3c6e9c0f7f55ff8300e326696b152365e800b`。

原五门禁启动前再次核对时，发现新增 `connector-worker-embedding-fixture.mjs` 及其测试，并修改了 `corpus-prepared-feed-fixture.mjs` 和 `corpus-provider-dispatch-fixture.mjs`。启动前断言正确拒绝，[本轮差异](../../.codex-tmp/t10d1b-resume2-after-freeze-drift.json)明确记录 `fullRegressionStarted:false`；本轮没有完整回归、PG、Chrome 或产物验收通过结论。

用户再次确认相关编辑仍在进行。本轮仅完成新验收副本的准备及纯临时假目录测试：收口故障注入 11/11、迁移审计保护 6/6 通过；这些测试不代替整仓门禁。T10d1b 与父项完成状态保持 false，下一轮须基于最新稳定源码重新冻结。
