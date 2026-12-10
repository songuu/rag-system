---
type: implementation-progress
status: superseded
created: 2026-12-01
scope: T10d2a
verification_complete: false
---

# T10d2a 安全检索记录：历史进度

此历史记录保留失败与等待过程，当前完成状态以[最终报告](2026-12-01-rag-retrieval-records.md)为准。

功能已实现，尚未完成最终同版本验收，不能推进 T10d2b。用户最新确认：连接器测试仍在编辑，稍后稳定。主计划、T10d2a、T10d2 与整体 T10 均未标为完成。

## 已实现

- search 授权后生成 execution UUID，一次封存终态，Next `after` 安排独立 500ms 有界元数据事务，不改变旧响应或重发检索。
- 闭合安全 DTO 与 SQL 列，不保存查询及其哈希、候选/文档 ID、正文、片段或凭据。配置身份、0/null、实际 Embedding transport 调用与缓存命中分开。
- 新增 0053 迁移；原 52 个迁移保持原字节。当前 query 权限及 API credential 最小角色重查，viewer 不升权，所有角色仅查自己的记录。
- 只读分页与 focus 核对、独立记录面板、角色/主体/库及迟到响应围栏。7 天、每主体每库 1000 条、每条 16KiB；独立最小 DELETE 清理角色和默认预览 CLI。
- 显式配置与边界见[部署说明](../deployment/retrieval-records.md)，验收定义见[冻结合同](../plans/2026-12-01-rag-retrieval-records-contract.md)。

## 已取得的证据及其版本限制

| 检查 | 实际结果 | 限制 |
| --- | --- | --- |
| v2 原五门禁 | 5136 项，5006 通过、130 条件跳过、0 失败/取消；两次 tsc、全仓 lint、构建均退出 0，源码一致 | 随后修复了 Chrome 驱动，不能当作最新版本最终通过 |
| v2 严格产物 | 53 迁移逐 SHA、134 清单；私有、operator、raw 泄漏 0；原 64 运维模块与新增 2 清理模块检查通过 | 同上，仅绑定 v2 |
| v3 原生 PG/HTTP | 10 组 / 11 项通过；真实受限 LOGIN、53 迁移及 ledger、授权撤销、1000 条上限、过期隐藏、锁超时、失效触发器、最小清理角色；容器及凭据已清理 | 摘要 `c3692112885af97307f7023497294caa449bf72b6062b4bb3eb3e47bbf84ac15`，随后只改 C1 测试夹具；最终仍须绑定最新源码 |
| Chrome preflight4 | 7 组通过、3 截图，浏览器存储/profile/夹具均已清理 | 实际 Next/RSC 前端 + 真实 PG/HTTP route；底层检索及 after 队列是显式测试组合，未证明生产 Next API 宿主 after 或实际模型质量 |
| 独立复审 | 代码、TS/JS、安全、数据库及 Python 验收工具已出收据；发现项均有红绿修复，最新 C1 端口夹具增量复审也已通过 | 最终仍需完整门禁 |
| 历史证据 | T10d1b 的 395 项 evidence pin 经 37 个精确预像映射全部验证 | 原始收据及旧版本失败记录均保留 |

## 保留的失败和修复

v1 完整回归发现旧三入口组合测试的 PostgreSQL 替身缺少新数据库模块所需导出，且连接器测试同时变化；已补严格 throwing stub，原三入口 8/8 通过。早期原生轮次曾因环境中断或测试配置不可执行而失败，均未计通过。

Chrome v2 向知识库 select 传入了 corpus 单值，真实控件需要 tenant/corpus JSON 组合；preflight3 又把普通查询过滤 fieldset 误认为管理调参。驱动已改为真实 option 值、等待提交后的可见工作区、精确管理调参 legend，并增加当前 viewer 的 query=200 / ingest=403 原生 HTTP 断言；preflight4 七组通过。原断言失败和清理收据保留。

v3 全量在未改动的 C1 回环 HTTP 用例出现一次传输失败（260 项：258 通过、1 失败、1 跳过），同源码独立运行该文件随后 22/22 通过。核查发现当前 Windows 动态端口范围是 1024–15000，包含 Fetch 禁用端口；6666 的无网络验证返回 `bad port`。新增高位端口约束先红后绿，夹具现复用既有 `listenOnSafeLoopbackPort`，22/22 与 lint 通过，C1 生产代码及请求体/scope/不重发断言未改。原失败没有保存具体端口，因此不能断言该次错误必然由禁用端口造成。

v4 重跑前源码检查再次发现 `scripts/tests/connector-worker.integration.test.mjs` 改变，故尚未冻结或运行 v4；用户确认仍在编辑。未覆盖或撤销该文件，不宣称连接器功能已经独立验收。

## 恢复入口

编辑稳定后重新核对全部源码及旧 52 个迁移，冻结最新候选，再完整运行原五门禁、原生 PG/HTTP、实际 Chrome 和严格产物审计。当前工具为 `.codex-tmp/t10d2a-verification-v4.py`，工具的独立复审已通过，尚未冻结。恢复检查时再次观测到仅连接器测试变化，已保存新的源码观察点；不可直接把 v2/v3 成功结果改标为最新版本通过。

最近状态入口 `.codex-tmp/t10d2a-current-state.json`；原五门禁各批次收据、原生报告、Chrome `acceptance.json` / `report.json` 和截图均保留在 `.codex-tmp`。无生产迁移、部署、外部模型调用、语料物理删除、提交或推送。
