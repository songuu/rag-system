---
type: implementation-verification
status: locally-verified
created: 2026-11-11
scope: T08-2c-bounded-prepared-feed-physical-protocol
implementation_complete: true
verification_complete: true
---

# T08：有界来源与物理行/manifest 验收

实现合同见[计划](../plans/2026-11-11-rag-corpus-prepared-feed.md)，私有调用及故障处置见[runbook](../runbooks/corpus-prepared-feed.md)。本片保留线上document布局，新增0040来源端口和纯数据物理协议。

## 已实现

- SQL私有入口`rag_read_corpus_prepared_feed`：sealed plan、当前token/fence、配置和页前/页末DBclock检查；全当前eligible header检查、legacy canonical asset FOR SHARE NOWAIT；逐成员PK seek，C/UTF8排序，无全库chunk物化。
- 每页最多64行且SQL JSON文本不超过1MiB，单prepared payload不超过256KiB。opaque cursor闭合绑定scope/request/fence/attempt/plan/shard/limit/最后位置；字节截断不丢失下一行。
- 共享单chunk decoder由旧全量asset validator和新feed复用，严格验证closed/canonical格式、Float32LE、维度/有限数及各摘要。
- 物理行分别绑定documentGeneration与physicalGeneration，旧逻辑chunk/citation ID不变；只投影immutable source/documentMetadata，原始chunk metadata和canonical存储封套不进入索引字段。旧ID constructor的generation安全整数及document ID最多256UTF8 bytes边界继续保留，超范围拒绝。
- 独立rowDigest与增量manifest摘要；完整members/plan/embedding绑定、连续chunk顺序和总计、失败poison及finish终态。单行512KiB、descriptor累计16MiB、行JSON累计4GiB；最多13500行，仅保留成员header/hash/计数状态。
- 独立operator由8扩至9入口，15个helper禁止直调；app/PUBLIC拒绝新函数。readiness检查0040 checksum、入口/helper；完整迁移随standalone打包。

## 独立复审与定向验收

code、TS和DB/security复审均无阻断。root组合定向76/76通过，包含13500行最大分片逐行处理（测试未保留行数组）。已验证源码类型检查通过；最终完整门禁另行记录，定向成功不替代完整验收。

root真实PG矩阵8/8通过，见`.codex-tmp/t08-feed-postgres-matrix.json`及log：构建基础、分片意图、千文档目录、HTTP授权、恢复清理故障和真实metadata dump/restore。恢复报告`.codex-tmp/t08-shard-restore-drill-125366e0b3f6bddd.json`：40份迁移、四张私有表数据及immutable guards保留，0040两函数definition/属性与live-head索引逐项一致；恢复库无app/operator CONNECT/schema/function权限，明文dump/测试凭据与隔离容器已清理。

root冻结版本的新来源组合验收5/5通过，见`.codex-tmp/t08-feed-prepared-final-pg.json`及log和`.codex-tmp/t08-prepared-feed-drill-c36d35fc7b1e478f.json`。真实PG中以离线Float32准备资产和SQL测试seal创建来源；首轮24行按字节分为2页，随后加入ASCII/中文/emoji同shard多文档，实际Node feed→physical row→streamed manifest遍历26行。limit=1和64得到相同manifest；64请求因1MiB预算自动拆页。默认EXPLAIN ANALYZE使用prepared chunk主键和live-head部分索引，无强制planner设置。该证据验证数据协议与数据库边界，未调用真实Milvus/ES或模型，也未声称外部资源已建成。

覆盖：cursor跨scope/request/fence/attempt/plan/shard/limit拒绝；过期/旧token/回收后旧cursor；持chunk锁跨DBclock到期；非Read Committed拒绝；legacy metadata并发锁与提交后xmin漂移；离页文档新增/撤回；1001个live header容量拒绝；chunk删除、payload损坏、历史超大单条拒绝；空shard无cursor；投影和旧ID兼容；app/PUBLIC/helper/原表拒权。清理故障测试确认容器身份或停止失败时仍销毁本地凭据，保留原失败原因。

冻结SQL SHA256：`4EA0C5D3FB8F59564B8691394FB21CC665505845DDD77C00E9A53313297C8EFE`。独立DB/security审查所见版本一致。

## 最终门禁

最终证据：`.codex-tmp/t08-feed-final-gates.json`，`finalAccepted:true`。

| 命令/检查 | 结果 |
| --- | --- |
| `pnpm test` | 3641项，3542pass/99skip/0fail/0cancel，退出0 |
| `pnpm exec tsc --noEmit --incremental false` | 退出0 |
| `pnpm exec eslint .` | 退出0，56个既有warnings，无新增warnings |
| `pnpm build`（含postbuild） | 退出0 |
| 关键源/配置冻结 | 1490文件前后相同，最终复核仍一致 |
| SQL bundle | 40份迁移与源码逐字节一致，schema0040 |
| 产物审计 | 133份manifest（131 server+2 framework），private/operator source引用0、standalone raw0 |
| next-env | 门禁开始时最新生成路径保留，两条类型声明import均存在 |

`.codex-tmp/t08-feed-final-release-audit.json`状态passed；冻结源码快照摘要为`f1a5c135f988f9daf7cc85c32d8fee59f598f5da2ac0ed79849deefa1fdd0b5c`。所有本片独立复审通过；默认完整回归中的新增PG skip已通过上述显式隔离实库测试验证。其余环境skip沿用现有测试策略，不据此声称未运行的外部服务演练通过。

## 当前边界

本片数据receipt不授权provider dispatch、seal、root CAS或物理删除。线上shared layout尚未激活，T08整体继续进行。每页header admission上限为1000个active unrevoked head（含当前ineligible head）；全量来源重新校验仍保留在claim/renew/prepare，后续dispatch/seal/CAS须实现其独立gate。13500行纯协议测试与索引路径证据不是商用吞吐/延迟SLO承诺。

下一依赖为持久owner journal、provider批次dispatch与失败/未知结果核对，随后为可信双seal、root/resource/pin/CAS及备份v2。未应用生产迁移、提交或发布。
