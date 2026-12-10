---
type: frozen-local-contract
status: completed-local-slice
created: 2026-11-30
scope: T10b2
implementation_complete: true
verification_complete: true
---

# T10b2 任务详情与取消验收契约

前置源码 1684 文件，摘要 `2a948486c331c098eb3c2d24407ce82d407e35c76dc4be1c87a53978385da971`，与 T10b1 收据相同。本片按[已批准计划](2026-11-30-rag-ingestion-task-console.md)实施；风险 L3，范围限入库任务详情、取消与结果核对。

## 状态与取消

- 原 requestId/documentId、当前身份和知识库共同绑定任务。GET 才能确认 cancelled；POST 的 200、202 或连接断开都不直接证明已取消。
- queued/running 可申请取消；prepared 已交接发布，failed/cancelled 为入库终态。发布终态仍由既有发布状态确认。展示阶段及安全错误 code，不添加虚构百分比或后端核验证明。
- 取消意图使用已隔离 Storage 中每任务的直接键，独立于单调 publication phase。意图先持久化，再单次 POST；未知时只 GET 原请求，不自动重发。
- 仅 GET 读回 cancelled/prepared/failed 解除该取消意图保护。queued/running/未知及读取失败保留保护。损坏、矛盾或无法落盘的记录显式失败并保守锁定。
- 同一客户端同步锁防止连续点击；多个标签首次同时显式点击可能各发一次，使用原 requestId 复用服务端幂等取消，不声称跨标签全局只发一次。
- 每任务 GET 最长 10 秒、取消与核对合计 30 秒，状态正文有界。旧读取、卸载、换身份/库的迟到响应不得覆盖当前任务。任务已受理可离页，未知写入锁普通切库；真实身份变化仍清空界面。

## 归属与测试

- 状态模块：`ingestion-task-state.ts` 与定向测试。
- 请求协调：`ingestion-task-client.ts` 与定向测试。
- 任务面板：`IngestionTasksPanel.tsx`、样式与真实 React 测试。
- 管理页集成、原轮询及测试、package 测试入口、专用本地 HTTP/Chrome 夹具、文档及最终收据由主任务负责。
- 沿用既有单轮最多 20 项、3 秒间隔、最多 40 轮的后台读取，不增设第二套轮询。明确用户查询可单独读取原终态记录。
- 覆盖 queued/running/prepared/failed/cancelled、409、200 failed、丢 ACK、核对失败、重复点击、刷新恢复、两个账号两个库、角色/CSRF、旧响应和卸载。新测试接入原完整测试链。
- 独立代码、TypeScript、静态访问边界复审；冻结同一源码后运行原五项门禁（完整测试、前置 tsc、全量 lint、生产构建、后置 tsc）及原严格产物审计。历史 T10b1 证据先保存原件。

本地 HTTP/Chrome 使用显式合成入库存储，鉴权与实际 React 组件执行当前代码。原生数据库、真实解析/向量/模型效果、生产 SLO 分列为未验收；跳过项保留。无新迁移、原任务重试、撤回/重新启用或物理删除，T10b3 及 T10c 仍为后续任务。

## 本地结项

4654项/4527通过/127跳过/0失败；三份v2复审无未关闭发现，Chrome 9组、原五门禁及严格产物审计通过。1693项源码与候选逐项相同。首次完整回归的已有计时下界失败和隔离10/10记录均保留，源码未为其修改。整体T10、原生服务与生产放行继续待办，见[本片报告](../reports/2026-11-30-rag-ingestion-task-console.md)。
