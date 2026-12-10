---
type: implementation-verification
status: locally-verified
created: 2026-11-11
scope: T08-2d-private-owner-journal-batch-dispatch
implementation_complete: true
verification_complete: true
---

# T08：持久 owner journal 与有界 provider dispatch 验收

合同见[实施计划](../plans/2026-11-11-rag-corpus-owner-dispatch.md)，私有调用及故障处置见[runbook](../runbooks/corpus-provider-dispatch.md)。本片新增0041，保持0039已封存的拟议身份不变，在独立ledger记录实际外部操作。

## 已实现

- 三张私有表保存operation、step和append-only observation；scope/request/fence/attempt/shard/provider身份来自sealed plan，owner绑定原PG session及secret hash，不跨session接管。
- durable begin首次成功才返回issued=true；真实SDK只接受`runPostgresCorpusProviderDispatch`内部真实PG owner及同连接store签发的私有WeakMap permit。普通DTO、注入式fake owner/journal、克隆或重放permit不能进入真实SDK。
- 每个insert最多64行且wire上限1MiB；SQL重算连续来源批次摘要，runtime逐页转换physical row并增量生成manifest，不保留全shard内容或向量。
- Milvus独立create/index/insert*/flush/load；ES独立create/insert*/refresh/write_block。actual collectionID/indexUUID、marker、核心schema和backend binding逐步核对。
- ACK是历史事实，即使lease/source/fence变化也尝试保护原实际资源；unknown不可reopen，pending/unknown不重发。超时不能冒充RPC排空。
- ACK/matching observation将实际资源与publisher pin原子保存；旧finish/reconciliation也不能释放本片active/unknown shared pin。GC fingerprint纳入journal，新增历史扫描预算和索引，超限54000，不截断遗漏writer。
- operator共11项入口、24项helper拒绝直调，无新表原始权限。app/PUBLIC拒绝新入口。readiness检查0041 checksum和完整对象。

生产端口默认disabled。独立可信coordinator仍须验证并配置backend/endpoint及exact-resource credential scope；本地测试coordinator和匿名ES服务不构成生产隔离证明。completed、flush/load或write-block均不签发可信seal、激活root或授权删除。

## 独立审查与修复

TS、DB/security和code复审均已关闭阻断，覆盖：

1. context误把command+plan合计套入1MiB：改为descriptor安全提取小上下文，command独立预算；near1MiB、await期间修改command/plan/token、getter和Proxy回归先红后绿。
2. structural injected owner的可信边界：新增真实PG工厂，只有该路径能签发真实SDK接受的Postgres issuer permit；保留低层注入driver供模拟测试。
3. 已安装Milvus SDK即使maxRetries=0，仍可能在SchemaMismatch内部重发：使用兼容测试覆盖的`_insert(request,false,false)`单次路径，真实SDK/protobuf离线测量证明只发一次，编码不超过保守上界。
4. reader/backup pin完成与资源名称检查可能扫描全局历史：新增publisher pin唯一索引、backend/name复合索引，并对非publisher pin提前返回。默认planner在10002条测试资源下实际BitmapOr命中name与physical-ID索引；pin索引另以禁seqscan验证资格，不将该资格测试冒充默认选择。见`.codex-tmp/t08-provider-dispatch-drill-f361bc876c88e55c.json`。
5. 新ES角色缺少cluster identity观察权限：仅新增只读cluster monitor，index names仍限定单个精确资源，旧角色不变。`GET /`需要monitor，依据[Elastic cluster info API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-info)。角色测试先红后绿；本地匿名演练不声称验证了生产认证配置。

复审SQL SHA256：`0C2228B24AD55776B4358280C0037243AABE50764482ABF84AD8DF8EDB06F1DC`。Node定向22/22、provider定向8/8通过；全局preflight tsc/ESLint退出0，56个既有warnings，无新增告警。最终完整门禁另行记录，定向成功不替代完整验收。

## 真实数据库与SDK证据

主流程实库矩阵15/15通过，0skip/0fail，见`.codex-tmp/t08-dispatch-postgres-matrix.json`及log。包括旧build/shard/catalog/HTTP、0040 feed、新0041真实PG工厂及near1MiB批次/历史容量、真实metadata dump/restore。

恢复报告`.codex-tmp/t08-shard-restore-drill-97b2a2d138dd49e7.json`：41迁移，七张私有表均非空，step/observation和publisher pin保留；14份函数definition/属性及受影响表index逐项一致。恢复库owner-only隔离，app/operator无CONNECT/schema/function权限，immutable guards恢复。容器、凭据和明文dump销毁。

root冻结版本真实SDK复跑1/1通过、0skip，见`.codex-tmp/t08-dispatch-real-sdk-final.json`和`.codex-tmp/t08-provider-dispatch-drill-117be71cda82f210.json`。两份同shard文档generation2/1、合计1200行：Milvus30批、ES19批，全部有界回读rowDigest和两provider manifest摘要相同，ES实际write-block。insert成功后丢ACK、actual bulk后模拟partial409均进入unknown且仅一次bulk，无重发。四个测试资源仅在mutation settle且actual ID/marker一致后删除，临时PG及凭据已销毁。SDK执行期间1508个关键文件前后一致；默认完整回归会skip显式本地演练，不能用该skip冒充实际服务成功。

以上准备资产使用synthetic SQL source seals及离线Float32向量，模型RPC为0；新shared writer的Milvus/ES调用与回读是真实SDK。该证据验证数据与操作协议，不验证模型质量、可信共享双seal、shared查询或商用SLO。

## 最终门禁

最终证据：`.codex-tmp/t08-dispatch-final-gates.json`的`finalAccepted:true`，`.codex-tmp/t08-dispatch-final-release-audit.json`状态passed。

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 3689项，3588pass/101skip/0fail/0cancel，退出0 |
| `pnpm exec tsc --noEmit --incremental false` | 退出0 |
| `pnpm exec eslint .` | 退出0，56个既有warnings，无新增warnings |
| `pnpm build`（含postbuild） | 退出0 |
| 关键源码/配置 | 1508文件前后一致，SDK执行及完整门禁采用同一快照 |
| SQL bundle | 41迁移与源码逐字节一致，schema0041及审查SQL hash匹配 |
| 产物 | 133manifest（131 server+2 framework），private/operator source引用0、standalone raw0 |
| next-env | 最新生成路径保留，两条类型声明import均存在 |
| 真实PG/恢复矩阵 | 15/15通过，0skip |
| root最终实际SDK | 1/1通过，0skip；Milvus/ES各1200行，多批次、fault与身份清理通过 |

冻结快照摘要：`27e0c27e0a661bc41ba70c24653ddd8367c1a44ace48006cae3ad179b92bf099`。默认回归中的两项新增实库skip已显式启用并验证；其余环境skip沿用既有策略，不声称未运行的外部服务/生产认证测试通过。

下一片为可信双seal及writer drainage，再推进root/resource/pin/CAS、当前墓碑与候选点查、根感知备份v2。T08整体尚未完成，未应用生产迁移、提交、推送或发布。
