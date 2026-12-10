---
type: implementation-report
status: complete
created: 2026-12-01
scope: T10d2a
---

# T10d2a 安全检索记录与搜索入口

已完成本地冻结快照验收。search 增加服务器 execution UUID、唯一安全终态、当前主体/库只读分页和独立记录面板；不保存查询及其哈希、候选或文档 ID、正文、片段或凭据。部署须显式 OIDC、统一发布 active 和 `search-records/v1` profile，见[部署说明](../deployment/retrieval-records.md)。

| 验证 | 结果 |
| --- | --- |
| 同版本原五门禁 | 1785 项，摘要 `1a84cf144e8ff1c261bbe82fd247370deb2fba61963b09b0883597c8e285ec0a`；5 命令全部退出 0，前后源码一致 |
| 完整测试 | 5137 项，5007 通过、130 条件跳过，失败/取消均 0 |
| 原生 PostgreSQL/HTTP | 10 组 / 11 项；53 迁移及 ledger，当前授权、主体隔离、保留/上限、锁超时、触发器与最小清理角色；清理确认 |
| Chrome | 7 组、3 截图；实际 Next/RSC 前端、当前主体/库/角色、分页、迟到保存、不可用和移动布局；自有服务、浏览器/profile 均关闭 |
| 严格产物 | 53 SQL 源/包逐 SHA、134 清单；私有/operator/raw 泄漏 0；64 旧运维模块及 2 新清理模块检查 |

只保存最多 6 个安全阶段，0/null 分开。实际 query embedding transport 调用才报告执行；缓存命中或验证/排队取消不伪造调用。记录写入使用 Next `after` 与独立 500ms 元数据预算，连接至多 100ms；scheduled 不等于 committed，缺失记录只读核对，不重发检索。列表独立预算 1000ms；读写重查当前 query 权限和 credential 最小角色，viewer 不提升为 ingest，所有角色只查自己。固定保留 168 小时、每主体/库最多 1000 条、每条 16KiB；清理 CLI 默认预览，仅删除本表过期元数据。

本次复审修复了缓存调用标记、未确认执行阻塞历史刷新、迟到保存仍显示未确认、触发器结构 readiness、清理授权 DSN 覆盖 TLS、夹具关闭未等待已出队写入等问题。Windows 动态端口范围含 Fetch 禁用端口，C1 测试已复用安全高位端口 helper；旧失败未记录端口，不能证明该次错误必由禁用端口造成。

早期原生环境/配置失败、v1 组合替身缺导出与源码漂移、Chrome 控件驱动错误及 v3 传输失败均保留；v2 虽通过五门禁但驱动随后变化，未充作最终收据。最终只接受 v4 的本次同源证据。前置 T10d1b 原始收据 `5555556dea6ceb7add7ed8b5f5db7fe8389129bea7f536fcc0c5ffc33d57e46e` 与 395 项 pin 经 37 个精确预像重算保持。1 个外部连接器测试只接受冻结字节的兼容证明，不宣称其业务功能验收或编辑停止。

Chrome 使用真实 Next 前端与真实 PG/HTTP route，底层检索和 after 调度队列为显式测试组合；未证明生产 Next API 宿主的 after 生命周期或实际模型质量。Ask/eval 接入由 T10d2b 继续；T10d2、整体 T10、T11、正式质量/负载和生产放行未完成。没有生产迁移、部署、外部模型调用、语料物理删除、提交或推送。

[完成收据](../../.codex-tmp/t10d2a-final-confirmation.json) · [独立读回](../../.codex-tmp/t10d2a-final-readback.json)
