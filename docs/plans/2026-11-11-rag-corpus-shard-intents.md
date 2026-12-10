---
type: implementation-plan
status: locally-verified
created: 2026-11-11
scope: T08-2b-private-shard-attempt-intents
implementation_complete: true
code_implemented: true
verification_complete: true
depends_on: T08-2-private-build-foundation
---

# T08-2b：持久分片尝试与资源意图（0039 窄协议）

0038 已在稳定工作区完成完整门禁：3579 项测试中 3483 通过、96 skip、0 失败/取消；tsc/lint/build/postbuild 通过，1470 个关键源文件前后一致，38 份迁移与产物边界审计通过。本片接入真实 PostgreSQL 保存分片尝试和拟议资源身份，仍不构造或调用 provider，不注册 resource/root，不签发 seal，不开启共享查询或物理删除。

本片使用 `0039_corpus_shard_intents.sql`；落盘前由 root 再核对迁移目录和当前 ledger，T13 的预留迁移同步后移到 `0040_usage_quotas.sql`。不改写 0038 或任何已应用 checksum。

## 冻结入口与调用边界

两个入口均返回 `jsonb`，`SECURITY DEFINER SET search_path=pg_catalog`；PUBLIC/app 全拒权，只给现有独立 corpus build operator 增加两项 EXEC，不授予新表 SELECT/DML。

| 精确 signature | 参数顺序与结果 |
| --- | --- |
| `rag_prepare_corpus_shard_intents(uuid,text,text,uuid,bigint)` | requestId,tenantId,corpusId,leaseToken,buildFence；验证当前 building 租约和完整当前源后，原子分配/封存 Plan；同 scope/request/fence 重放同一 Plan |
| `rag_read_corpus_shard_intents(uuid,text,text,bigint)` | requestId,tenantId,corpusId,buildFence；读取已封存的历史 Plan，未知 scoped key 返回 SQL NULL；不返回 token，不要求模型可用或当前 lease 仍存活 |

Node 复用 `PostgresCorpusBuildStore`，增加：

```ts
prepareShardIntents(input: CorpusBuildRequest & {token:string; fence:string}): Promise<CorpusShardIntentPlan>
readShardIntents(input: CorpusBuildRequest & {fence:string}): Promise<CorpusShardIntentPlan | undefined>
```

prepare 每次重新 `resolveKnowledgeConfig`、执行 `assertKnowledgeConfigModelPolicy`，不缓存以前的成功；read 与模型出口独立。显式连接仍须先通过 `assertCorpusBuildOperatorPostgresCapability`，构造器不自动创建或降权账户。两个入口均为私有服务端协议，无 HTTP/API Key 新入口。

## 数据模型与不可变性

### `corpus_shard_attempts`

- PK `(tenant_id,corpus_id,request_id,build_fence)`，`attempt_id uuid UNIQUE NOT NULL` 由 PG `gen_random_uuid()` 签发。
- FK **仅** `(tenant_id,corpus_id,request_id)` 指向 0038 的 immutable request 身份。`request.fence` 会在 reclaim 时更新，不能将它作为长期 FK；否则旧尝试留存会阻止重新认领。当前 fence 的有效性只在 prepare 的锁定事务内验证。
- 固定保存 request 的 `config_head_version/config_revision/config_digest/index_fingerprint/member_digest/source_fingerprint/layout_digest/snapshot_digest/document_count/chunk_count`、`plan_digest`，不接受客户端提交上述摘要或资源身份。
- 硬约束：`state='not_dispatched'`、`layout_mode='document'`、`active_root_id IS NULL`、`provider_dispatch_allowed=false`、`physical_deletion_authorized=false`、`hash_profile='sha256-docid/v1'`、`shard_count=8`；`build_fence>0`，现有 counts/SHA 约束继续适用。
- `plan_sealed boolean` 默认 false；同一 prepare 事务插入全部八行 shard 并核对总计后只允许 false→true。read 只读取 sealed header。
- header trigger 禁止 DELETE、身份字段 UPDATE 和 sealed 反转；只允许初次封存标志变化。时间可以作为内部审计列，但不进入 DTO 或摘要，不用 timestamp 生成资源身份。

### `corpus_shard_intents`

- PK `(tenant_id,corpus_id,request_id,build_fence,shard_id)`；FK 四键指向相应 attempt；`shard_id` 为 0..7。
- 固定保存 `document_count/chunk_count/input_digest`、`physical_generation`、`milvus_operation_id/milvus_reserved_name`、`elasticsearch_operation_id/elasticsearch_reserved_name`。真实 backend/resource 身份保持 NULL，可用明确 nullable 列并 CHECK IS NULL；它们不能拿拟议名称或 physicalGeneration 代替。
- 每个 shard 均有一行。空 shard 的两个 counts 均为 0，physicalGeneration 和两 provider slots 全为 NULL；非空 shard 的 counts 均为正、chunkCount≥documentCount，physicalGeneration 和两组 operationId/reservedName 全非 NULL。
- 非空 shard 的 physicalGeneration、两 provider operation UUID 均由 PG 独立生成。physicalGeneration 全表 UNIQUE；每种 provider 的 operationId 分别 UNIQUE，且同 shard 两 operationId 不等。operation 身份始终是 `(provider,operationId)`，不以裸 UUID 混淆两个 provider。
- `reservedName = 'rag_corpus_' || replace(physicalGeneration::text,'-','')`，Milvus 与 ES 使用相同字符串但属于不同 provider namespace。名称仅为分配意图，不是 backend 实际存在或写权限的证明。禁止调用方传入名称/UUID。
- child trigger 只允许在未封存 header 下 INSERT；禁止 UPDATE/DELETE。封存前必须核对恰好八行、0..7 无缺失、counts 总和及分片 counts 均等于 0038 snapshot。原子事务防止 read 观察半份计划。

旧 attempt 及资源意图永不被 reclaim 覆盖或按 TTL 删除。新 buildFence 必须产生新 attemptId、每个非空 shard 的新 physicalGeneration、operationIds 和拟议名称。没有 shared seal 时，任何相同 inputDigest 都不授权实际复用物理资源。

## 锁序、时钟与幂等

prepare 保持 Read Committed，顺序固定为：exclusive knowledge config fence → scoped `corpus_build_requests FOR UPDATE` → 0038 按 documentId 排序的 heads → 本片 attempt/children。复用 `rag_lock_knowledge_config(...,false)` 与 `rag_assert_corpus_build_current(requestRow)`；TS 不预先取得 shared fence 再升级。

1. 验证 scope/requestId、canonical positive bigint fence、token；未知 request 为 P0002。
2. 当前 request 必须 members_sealed、state=building、精确 token/fence、`lease_expires_at > clock_timestamp()`。pending、abandoned、过期、旧 token/fence 全部 P0001。
3. 完整重查 active config 与 source fingerprint；仅靠 snapshot 是否存在或目录 chunkCount 不足。使用 0038 完整校验，不发 provider/model 请求。
4. 扫描结束后再次检查 DBclock；即使幂等重放已有 Plan，也不能借 prepare 绕过租约、配置或源漂移检查。历史核对使用独立 read。
5. 四键 Plan 已存在且 sealed：返回其原始 Plan；不重新签发任何 UUID/名称。不存在：从 frozen members 计算八项分片摘要、分配身份、插入并封存。
6. 在封存/返回前再次检查 DBclock。步骤 3 或持久化耗时跨过到期时间时抛 P0001，整笔事务回滚；不得返回已过期新意图。request 行锁保证 token/fence 不会被并发替换。

同一 request/fence 没有客户端可变的“新输入”；一旦 request source/config 漂移，prepare 返回相应 409，原 Plan 仍可 read。两个 worker 并发 prepare 受同一 config/request 锁序串行化，至多建立一个 attempt。未知提交后按**原 scope/request/fence** read；read 存在时得到同一身份，read 不存在不代表网络超时一定未提交，重试仍使用原 tuple，不生成替代 request/fence。

read 只报告已封存的历史分配事实。当前 request 可能已过期、abandoned 或换新 fence，均不影响读取旧 Plan；读取旧 Plan绝不使旧 lease 恢复有效。read 不重新构造旧 UUID/名称、不返回 token、不调用模型、不证明当前 source 或外部资源仍然有效。

## 冻结 DTO 与字节协议

所有对象 closed，拒绝额外键、数组代替枚举字符串、非有限数、非 canonical bigint/SHA/UUID；结果 deep-freeze。Plan 最大 64KiB UTF8 JSON，无 content/vector/raw metadata/manifest。

```ts
interface CorpusShardIntentPlan {
  profile: 'corpus-shard-intents/v1';
  requestId: string; tenantId: string; corpusId: string;
  buildFence: string; attemptId: string;
  state: 'not_dispatched'; layoutMode: 'document'; activeRootId: null;
  providerDispatchAllowed: false; physicalDeletionAuthorized: false;
  configHeadVersion: string; configRevision: string;
  configDigest: string; indexFingerprint: string;
  memberDigest: string; sourceFingerprint: string; layoutDigest: string; snapshotDigest: string;
  hashProfile: 'sha256-docid/v1'; shardCount: 8;
  documentCount: number; chunkCount: number;
  planDigest: string;
  shards: CorpusShardIntent[]; // exact length 8, ordered shardId 0..7
}
interface CorpusShardIntent {
  shardId: number; documentCount: number; chunkCount: number; inputDigest: string;
  physicalGeneration: string | null;
  milvus: CorpusProviderIntent | null;
  elasticsearch: CorpusProviderIntent | null;
}
interface CorpusProviderIntent {
  operationId: string; reservedName: string;
  backendId: null; resourceId: null;
}
```

buildFence/configHeadVersion/configRevision 使用 canonical 十进制 string、1..9223372036854775807；小型 counts/shardId 为有界 number。全局 documents1..1000、chunks1..100000；单 shard documents0..1000、chunks0..13500，空项与 slots 的 NULL 关系严格对应。每组 provider operationId、physicalGeneration 在八项中不能重复。requestId 复用0038 canonical UUID；新签发 attempt/physical/operation 为 lowercase RFC4122 v4 UUID。全部 SHA 为 lowercase `sha256:<64hex>`。

沿用0038 frame `F(values)=concat(u32BE(UTF8 byteLength),UTF8 bytes)`、`H(values)='sha256:'+hex(SHA256(F(values)))`。有效值总量在既有15000 fields/1MiB frame预算内，禁止改用 JSON.stringify/jsonb::text 作为新摘要规则。

对 shard `s`：从该 request 的 frozen members 中选 `shardId=s`，按 documentId UTF8 bytes（PG COLLATE "C"、TS Buffer.compare）排序。每成员字段按固定顺序展开：`documentId,documentGeneration,assetId,contentVersion,manifestDigest,canonicalMetadataDigest,chunkCount`。

```text
inputDigest[s] = H([
 'corpus-shard/source/v1',tenantId,corpusId,indexFingerprint,String(s),String(memberCount),
 ...上述七字段按成员顺序展开，数字先转canonical decimal
])
```

空 shard 同样计算 memberCount='0' 的摘要。排除 headRevision、assetRevision(xmin)、lease/fence 和操作时间；这些操作性变化不应改变未来物理输入身份。assetId、doc generation、manifest/content/metadata 摘要和 counts 均参与。此摘要只描述冻结输入，**不是**可信 shared row/profile、真实 index 参数、双 seal、资源 live 状态或复用许可。

```text
planDigest = H([
 'corpus-shard-intents/v1',requestId,tenantId,corpusId,buildFence,attemptId,
 configHeadVersion,configRevision,configDigest,indexFingerprint,
 memberDigest,sourceFingerprint,layoutDigest,snapshotDigest,
 'sha256-docid/v1','8',String(documentCount),String(chunkCount),
 ...八项依次展开：
   String(shardId),String(documentCount),String(chunkCount),inputDigest,
   physicalGeneration??'',milvus?.operationId??'',milvus?.reservedName??'',
   elasticsearch?.operationId??'',elasticsearch?.reservedName??''
])
```

空串仅作 NULL slot 的 frame 编码，合法 UUID/name 永远非空，不能与实际值混淆。profile 常量字段由 parser/SQL硬约束固定，不作为可变字段放入摘要；backendId/resourceId 只能为 NULL。SQL/TS 同时校验 planDigest；SQL 还从 frozen members 核对 inputDigest，TS 可用独立完整 members 计算八项进行交叉核验，不加载原件或向量。

## 私有 helper 与权限/readiness 接入

为避免 SQL/TS/root 对签名猜测，本片新增 helper 固定为：

```text
rag_corpus_shard_input_digest(uuid,text,text,integer) -> text
rag_corpus_shard_intent_receipt(public.corpus_shard_attempts) -> jsonb
rag_keep_corpus_shard_attempt() -> trigger
rag_keep_corpus_shard_intent() -> trigger
```

input digest helper 从 request/members 查询，使用 STABLE 而非 IMMUTABLE；receipt helper从header和八项child投影。helper 默认 invoker、固定 pg_catalog search_path，仅供 SECURITY DEFINER 入口内部调用，PUBLIC/app/operator 均不直接获 EXEC。两张新表及六个新函数均纳入 app 保护面和 readiness 对象检查；operator allowlist 由六项扩为八项，并继续拒绝任何其他 SECURITY DEFINER 执行权、原表/列读写或角色继承。grant helper 在事务内做最终 capability 校验，失败回滚。

错误沿用 CORPUS_BUILD 家族：22023→INVALID400，P0002→NOT_FOUND404，P0001→CONFLICT409，P0038→SOURCE_CHANGED409，P0039→CONFIG_CHANGED409，54000→CAPACITY422，42501→FORBIDDEN403。read未知 scoped Plan 返回 NULL，不伪装空Plan；错误输入/非法fence仍400。其他 prepare/解码/传输错误保守 UNKNOWN503，read为UNAVAILABLE503；携原requestId，禁止把 token、SQL参数、raw cause 或拟议操作凭据放进公开错误。错误码映射使用 Object.hasOwn/Map 等闭合集合，不用任意五位字符串推断回滚。

## 实施责任与退出门禁

- SQL worker：0039、两表/六函数、真实 PG integration 和 fixture；不改0038。
- TS worker：store新增两方法、plan DTO/hash/parser及定向测试；沿用既有配置/模型检查与闭合错误处理，不创建 app pool 或 provider。
- root：schema0039/readiness、grant allowlist、保护表/函数、迁移打包、主计划/T13预留、最终组合验证。共享文件由单 owner 集成，保留并行任务改动，不提交/推送。

TDD与真实PG必须覆盖：同tuple并发prepare只产生一份身份；same tuple重放不换UUID/name；掉ACK后的原fence read；未知scope/fence与历史read；expiry、旧token、reclaim后新身份和旧记录保留；source新增/撤回/metadata/config漂移；扫描/持久化跨lease到期回滚；真实prepare资产和SQL/TS摘要一致；只改变headRevision/xmin而成员语义字段相同不改inputDigest，manifest/docgen/assetId/canonical metadata/indexFP任一变化必须改变；空shard无资源slot且八项总计精确；app/PUBLIC全部拒权、helper/operator原表读写拒权；immutable rows及dispatch/root/deletion CHECK拒绝；无provider构造或调用。

独立code/TS/DB/security复审后，完整pnpm test、tsc、ESLint、build/postbuild、真实PG构建/目录/HTTP回归通过；新39迁移与产物完整且private/raw为0。执行门禁前后核对关键源摘要，避免把并行编辑下不同版本的单项成功合并为同一版本验收。

## 已选择的边界与后续依赖

选择持久 ledger 而非先把旧 writer 放大到13500：旧owner session/retirement chain、ES/Milvus seal仍绑定逐文档、单次≤1000写及旧profile。本片先建立重启/unknown/fence下可核对的身份，代价是尚无可检索共享结果；它不替代有界fenced prepared chunk feed、多文档physical row/manifest codec与真实双后端完整seal。

0035可复用物理资源归一和引用状态机，但 reader/backup/publisher admission及writer fingerprint仍逐文档。首次共享provider mutation前，必须追加dispatch-aware协议：新attempt/resource身份、journal/fence/unknown保护、将corpus writer纳入drainage指纹与GC保护，并取得真实backend/resource ID；不能以本片未派发分配回执或lease TTL证明可写、已drain或可清理。后续再登记retained corpus root、完成资源向量CAS、当前墓碑/candidate point-read和根感知pin/backup v2，最后才可激活在线共享布局。

2026-11-11 验收完成：独立code/TS/DB/security均通过；root真实PG四项组合4/4、四表非空metadata dump/restore及清理故障4/4通过。最终完整3598项中3500通过、98环境skip、0失败/取消，tsc/lint/build/postbuild全过，1476关键文件门禁前后一致；39迁移与产物逐字节一致，133manifest/private与raw均0。invoker helper误EXEC、稀疏DTO槽位、旧实库硬编码数量与恢复测试生命周期P2均已先红后绿关闭。记录见[验收报告](../reports/2026-11-11-rag-corpus-shard-intents.md)。在线仍document，provider/activation/deletion均未开放；下一片补有界prepared feed和physical row/manifest协议。
