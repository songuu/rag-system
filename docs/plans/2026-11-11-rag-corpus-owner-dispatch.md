---
type: implementation-plan
status: locally-verified
created: 2026-11-11
scope: T08-2d-private-owner-journal-batch-dispatch
implementation_complete: true
verification_complete: true
depends_on: T08-2c-bounded-prepared-feed-physical-protocol
---

# T08-2d：持久 owner journal 与有界 provider 批次 dispatch

上一片0040已完成有界prepared feed、独立物理行/增量manifest及完整门禁。本片新增`0041_corpus_provider_dispatch.sql`，不改0038–0040 checksum，不更新0039 immutable attempt/intent中的not_dispatched、dispatch=false、backend/resource=NULL。新ledger独立记录真实外部操作。T13预留在实际落盘后由root同步至0042。

范围是私有、默认关闭的共享分片writer及可审计操作事实。实际Milvus/ES隔离命名空间演练必须完成；本片不签发可信seal、不激活root、不开放shared query，不授权物理删除。flush/load或write-block成功不是双seal或RPC drainage证明。

```mermaid
flowchart LR
  P[0039 sealed plan] --> O[0041 owner / operation]
  F[0040 bounded feed] --> R[physical row + streamed manifest]
  R --> B[bounded command]
  O --> J[durable begin + one-use permit]
  B --> J
  J --> W[private exact-resource SDK port]
  W --> A[historical ACK / unknown]
  A --> Q[actual resource + retained publisher pin]
  Q --> S[future trusted seal / root CAS]
```

## 不可降低的边界

1. 操作身份从0039推导：scope/request/fence/attempt/shard/provider、operationId、physicalGeneration、reservedName及planDigest；不能接受HTTP或调用方自选资源名称/operation。
2. Milvus实际resourceId是正十进制collectionID string；ES是index UUID。名称或physicalGeneration不是实际资源身份。新建时写入owner marker，后续mutation前同时核对marker、actual ID、schema及backend binding。
3. 现有`publication_resource_backends`每provider一个独立UUID，默认verified=false。dispatch必须匹配已由独立可信coordinator attest的backendId/backendIdentity及运行时凭据绑定。Milvus现有SDK未提供可据以自动证明稳定cluster UUID的接口；地址/版本摘要不能充当backend身份。默认配置不得自动attest。隔离测试可显式建立测试coordinator证据，不能据此宣称生产参数已配置。
4. PG advisory lock是可信进程的合作锁，不能取消或fence已发出的远端RPC。每个operation只能有一个owner，禁止跨session接管原operation。超时、失联、ACK不明后，不重发原command、不自动reopen、不复用资源；新buildFence使用新的0039物理身份，旧unknown历史保留。
5. ACK与unknown是历史事实。原owner持有的secret可在lease过期、source变化或request已换fence后记录晚到ACK；它不能授权下一次RPC。已quarantine的operation永不因晚到ACK重新开放。

## SQL入口与owner

两个入口均`SECURITY DEFINER SET search_path=pg_catalog`，PUBLIC/app拒绝，只增加独立corpus operator的两项EXEC（9→11），不授新表SELECT/DML，不授backend attest/root/seal权限。

```text
rag_corpus_provider_dispatch(uuid,text,text,uuid,bigint,integer,text,uuid,text,jsonb) -> jsonb
  requestId,tenantId,corpusId,leaseToken,buildFence,shardId,provider,ownerToken,action,body

rag_read_corpus_provider_dispatch(uuid,text,text,bigint,integer,text,integer,integer) -> jsonb
  requestId,tenantId,corpusId,buildFence,shardId,provider,afterSequence,limit
```

provider仅milvus/elasticsearch；shard0..7且必须非空。ownerToken为私有Node会话在任何请求前生成并保留的随机UUIDv4 secret；数据库只存SHA256，不进入历史DTO/日志/cause。owner marker独立于secret，不充当授权凭据。open将owner绑定`pg_backend_pid()`及该session的backend_start，并持有由operationId导出的session advisory lock；重放同token/同session幂等，其他session即使持有原secret也不得开始新RPC。异常分支释放本次新取的session锁；私有owner client失败时关闭或按in-flight规则延迟关闭。连接不得使用app pool。

所有对象closed；begin/check先取得排他config fence→request FOR UPDATE→操作行→当前header/资源锁。要求Read Committed、当前building/token/fence、sealed plan、配置/模型出口策略、0040全当前eligible header freshness、DBclock未过期；返回前再次检查时钟。每次mutation前执行begin及最后check。ACK/unknown只锁原operation/step并验证原owner secret及command，不能因当前租约失效丢弃历史资源事实。

### action与closed body

| action | body | 行为 |
| --- | --- | --- |
| open | `{backendId,backendIdentity}` | 从plan创建/读取operation，验证已attest backend，建立不可转移owner绑定；不发RPC |
| begin | `{sequence,kind,commandDigest,rowCount,encodedBytes,first,last,sourceBatchDigest}` | 原子插入started step；只有首次INSERT返回issued=true |
| check | `{sequence,commandDigest}` | 重查live owner/lock、lease/config/header/资源fence；不产生新permit |
| ack | `{sequence,commandDigest,resourceId,acknowledgementDigest}` | 幂等记录精确相同ACK，绑定实际资源并原子加publisher pin；冲突ACK拒绝 |
| unknown | `{sequence,commandDigest}` | step/operation保守quarantine，不能推进后续step |
| observe | `{sequence,commandDigest,resourceId,observation,observationDigest}` | 只记录原operation只读观察；observation为absent/matching/mismatch，不重发、不判定drain/seal；可不提供ownerToken |

begin重放返回issued=false；无论原step为started/acknowledged/unknown，都不能据此再发RPC。open/begin/check检查当前authority；read和observe不要求当前模型或lease有效。未知ACK结果按原tuple read，不能更换sequence或operation。未知是否提交时返回闭合UNKNOWN503，保留request/operation identity，不透传SQL参数、token或provider raw response。

`first/last`为`{documentId,chunkIndex}`或null。insert要求rowCount1..64、编码UTF8≤1MiB且位置精确连续；其余kind要求rowCount=0、first/last/sourceBatchDigest=null。sequence1..13504，严格单pending，首次从1开始。读页afterSequence0..13504、limit1..100，最多1MiB；未知scoped operation返回null，已知header与steps keyset有序，nextAfterSequence只指最后返回项。无OFFSET或全journal响应。

## 状态与数据模型

### corpus_provider_operations

PK(scope/request/build_fence/shard/provider)，operation_id唯一，FK固定0039 intent。不可变保存attempt/plan/snapshot/indexFingerprint/physicalGeneration/reservedName、backendId/backendIdentity、ownerTokenHash/PG session身份。状态open/unknown/completed；resourceId、resourceRegistryId、publisherPinId开始NULL，只能首次按真实ACK或matching observation绑定，不能换ID。保存lastSequence/lastAcknowledgedSequence、acknowledgedRows、最后ACK位置、expectedRowCount≤13500。state unknown不可反转；completed仅说明本片命令链ACK齐全，非seal。活跃布局/root/seal/deletion字段固定null/false。

### corpus_provider_steps

PK(operation_id,sequence)，保存kind、commandDigest、sourceBatchDigest、rowCount、encodedBytes、first/last、started_at、ACK摘要与resourceId。身份与请求字段不可改，禁止DELETE。状态started→acknowledged或unknown；unknown可记录晚到ACK事实，但operation保持unknown。已有ACK只能同值重放；一次只能有一个未ACK step。当前数据不用新step覆盖旧事实。

Milvus链：create→index→insert*→flush→load。ES链：create→insert*→refresh→write_block。insert累计恰好expectedRows才能进入末尾阶段，禁止空insert、重复范围、跳块、错doc generation和提前完成。Milvus最多13500个单行batch+4个控制step，因此统一sequence上限13504。SDK内部只读轮询属于相应单mutation命令，不能暗藏未journal的第二个mutation。

### corpus_provider_observations

append-only历史观察，绑定原operation/sequence/command及资源ID、observation和摘要；每operation上限128条且单条≤4KiB，read按sequence页最多附带有界最新观察摘要，不返回原始provider响应。matching create观察可登记精确实际资源并加unknown publisher pin，仍保持operation unknown。absent不授权重新create，mismatch不授权绑定/删除。

## 批次摘要及来源authority

沿用`H(values)=sha256(u32BE byteLength + UTF8 bytes)`。Node先通过0040验证row，再构造physical row并推进既有streamed manifest。provider批次另按最多64行/1MiB重装；feed页和provider批次不是同一边界，不能丢弃overflow row或保留全shard数组。

```text
sourceBatchDigest = H([
 'corpus-dispatch-source-batch/v1',operationId,String(sequence),String(rowCount),
 ...每行(documentId,documentGeneration,String(chunkIndex),sourceDescriptorDigest)
])
```

SQL从frozen members按C/UTF8序推导下一位置及rowCount范围，逐个PK检查prepared chunk仍存在、chunkIndex及descriptorJson SHA与不可变manifest条目一致，并重算上述摘要；不能只接受调用方的sourceBatchDigest。Node完整decoder已验证本批payload/向量，SQL头部检查绑定当前canonical xmin，selected descriptor存在性检查有界；不每页重扫十万chunk或原件bytes。command摘要不冒充数据库签发的来源证明。

```text
commandDigest = H([
 'corpus-provider-command/v1','corpus-provider-schema/v1',requestId,tenantId,corpusId,
 buildFence,attemptId,String(shardId),provider,operationId,physicalGeneration,
 planDigest,snapshotDigest,indexFingerprint,backendId,backendIdentity,reservedName,
 resourceId??'',ownerMarker,String(sequence),kind,String(encodedBytes),String(rowCount),
 sourceBatchDigest??'',...按行序的rowDigest
])
```

创建schema/index/刷新/加载/block均由独立v1 adapter固定规则和plan/embedding/owner marker派生，不允许传任意SDK参数。command profile应绑定其固定schema/adapter profile；实现若另增加schemaDigest字段，须先同步本合同及SQL/TS测试，不能静默更改同profile语义。每批SDK真实请求编码也独立测量≤1MiB；embedding转Float32数值后仍须计算真实wire bytes，不能拿preparedBase64大小代替。

## DTO与Node/provider接口

Operation/Step/action/read DTO均closed，以下按SQL与runtime共同冻结的接口列出；identity不包含owner secret或PG session凭据。

```ts
interface CorpusProviderPosition {documentId:string;chunkIndex:number}
interface CorpusProviderBinding {
  requestId:string;tenantId:string;corpusId:string;buildFence:string;attemptId:string;shardId:number;provider:CorpusProvider;
  operationId:string;physicalGeneration:string;planDigest:string;snapshotDigest:string;indexFingerprint:string;
  reservedName:string;backendId:string;backendIdentity:string;ownerMarker:string;resourceId:string|null;
}
interface CorpusProviderOperation extends CorpusProviderBinding {
  profile:'corpus-provider-operation/v1';publisherPinId:string|null;state:'open'|'unknown'|'completed';expectedRowCount:number;
  acknowledgedRows:number;lastSequence:number;lastAcknowledgedSequence:number;lastPosition:CorpusProviderPosition|null;
  observationCount:number;latestObservation:CorpusProviderHistoricalObservation|null;
  sealed:false;rootActivationAllowed:false;physicalDeletionAuthorized:false;
}
interface CorpusProviderStep {
  profile:'corpus-provider-step/v1';operationId:string;sequence:number;kind:CorpusProviderCommandKind;commandDigest:string;
  state:'started'|'acknowledged'|'unknown';rowCount:number;encodedBytes:number;first:CorpusProviderPosition|null;last:CorpusProviderPosition|null;
  sourceBatchDigest:string|null;resourceId:string|null;acknowledgementDigest:string|null;
}
interface CorpusProviderDispatchReceipt {profile:'corpus-provider-dispatch/v1';operation:CorpusProviderOperation;step:CorpusProviderStep|null;issued:boolean}
interface CorpusProviderDispatchPage {profile:'corpus-provider-dispatch-page/v1';operation:CorpusProviderOperation;steps:readonly CorpusProviderStep[];nextAfterSequence:number|null}
interface CorpusProviderContext {scope:CorpusBuildScope;requestId:string;fence:string;shardId:number;provider:CorpusProvider;plan?:CorpusShardIntentPlan}
interface CorpusProviderCommandDraft {binding:CorpusProviderBinding;sequence:number;kind:CorpusProviderCommandKind;rows:readonly CorpusPhysicalRow[]}
interface CorpusProviderCommand extends CorpusProviderCommandDraft {encodedBytes:number;commandDigest:string}
/** The structural shape carries no authority; the runtime's private WeakMap is required. */
interface CorpusProviderPermit {readonly kind:'corpus-provider-permit/v1'}
interface CorpusProviderAcknowledgement {resourceId:string;acknowledgementDigest:string}
interface CorpusProviderObservation {resourceId:string|null;observation:'absent'|'matching'|'mismatch';observationDigest:string}
interface CorpusProviderHistoricalObservation extends CorpusProviderObservation {sequence:number;commandDigest:string}
interface CorpusProviderPort {
  readonly provider:CorpusProvider;readonly backend:{backendId:string;backendIdentity:string};
  measure(command:CorpusProviderCommandDraft):number;
  execute(permit:CorpusProviderPermit,command:CorpusProviderCommand,signal:AbortSignal):Promise<CorpusProviderAcknowledgement>;
  observe(binding:CorpusProviderBinding,signal:AbortSignal):Promise<CorpusProviderObservation>;
}
```

ownerMarker为`H(['corpus-provider-owner/v1',tenantId,corpusId,requestId,buildFence,attemptId,provider,operationId,physicalGeneration,planDigest,backendId,backendIdentity])`，不含secret。Action统一返回`{profile:'corpus-provider-dispatch/v1',operation,step,issued}`，只有首次begin才issued=true，其余为false。历史页为`{profile:'corpus-provider-dispatch-page/v1',operation,steps,nextAfterSequence}`。encodedBytes为有界number；所有bigint身份为canonical decimal string。观察数0..128，latestObservation为null或closed历史观察body。

普通store返回DTO，不签发许可。生产组装入口为`runPostgresCorpusProviderDispatch({postgresConfig,request,port,env?,timeoutMs?})`，内部固定构造真实owner及同一PG client上的两store，不接受调用方替换owner/journal。`CorpusProviderPermit`只由真实、非pooled owner session在首次begin且SQL严格校验后，通过runtime私有WeakMap发行；真实SDK adapter调用`consumeCorpusProviderPermit(permit,command,{requirePostgresIssuer:true})`一次消费，立即check当前source/owner/lease再发一个mutation。克隆、伪造、replay均拒绝；runtime还核对adapter确实消费permit后才ACK。

实现模块：`corpus-provider-dispatch.ts`为pure DTO/hash，`corpus-provider-dispatch-store.ts`为显式PG adapter，`corpus-provider-owner-session.ts`为独立PG会话，`corpus-provider-dispatch-runtime.ts`为feed/manifest/permit/driver。provider adapter只依赖core types和runtime consume；runtime不反向import adapter，避免value cycle。先验证全部≤1000 member headers，运行时只保留当前feed页、当前batch及manifest状态，不跨operation混用身份。

远端RPC promise仍在运行时unknown不代表已排空；保留可用合作owner锁直至promise settle。晚到ACK尝试保护实际资源，不恢复写入。ES maxRetries=0；Milvus禁用SDK/gRPC retry、failover及已安装SDK SchemaMismatch隐式schema-cache重发（使用经过兼容测试的单次insert路径）。生产factory默认disabled，显式trusted coordinator callback在每次SDK操作前后断言backend/endpoint和exact-resource credential scope；callback/test seam不作为独立生产隔离证据。ES固定backendIdentity格式核对实时cluster_uuid；Milvus无可靠自动cluster attestation，保持独立coordinator部署gate。

新schema以logicalChunkId为PK/_id，分别保存documentGeneration string和physicalGeneration、rowDigest、来源摘要、向量/embeddingBase64及安全metadata投影。Milvus description和ES mappings._meta保存owner marker，后续操作核对actual ID、marker及核心schema，无aliases。ES仅bulk create，409/partialfailure属于unknown；custom metadata string→keyword、整数/小数→double、bool→boolean，保留数值range语义，禁止日期自动推断。完整可信seal及shared query继续后续实施。

## 资源pin与GC兼容（必须同片完成）

旧coordinator publisher pin入口要求document seal，不能保护新shared未sealed资源。新增内部bind helper只接受本ledger推导的provider/backend/name和真实resourceId；核对backend verified、调用私有`rag_reference_resource`、按稳定provider/backend/physicalId顺序锁资源，再用`rag_insert_publication_resource_pin`建立publisher pin，和ACK/observe绑定在一个事务提交。active或unknown pin均不在本片释放，不因完成、超时或TTL宣称writer已drain。

create未知且尚无实际ID时，保留原operation/name/owner marker；不能拿reservedName冒充resourceId。此时资源未被注册，旧GC没有该候选；观察到精确matching资源后原子注册+unknown pin。新begin必须拒绝任何已GC-fenced精确资源/同backend已登记同名资源。

0041将旧`rag_publication_writer_fingerprint(uuid)`重命名为`rag_publication_writer_fingerprint_before_corpus_dispatch(uuid)`并建立同签名wrapper；没有新journal关联的旧resource返回原hash，避免使全部历史drain无故失效。有新journal时，fingerprint加入不可变operation identity、state、steps及observations（排除owner secret/hash），使开始/ACK/unknown/观察均改变provenance。关联包括精确registry/resource ID及尚未知ID时同provider/backend/reservedName。新started step的trigger锁定资源并拒绝gc_fenced；晚到历史ACK不被误作新写入。旧attest-drained只能在独立coordinator真正取得drain证据后使用，不能从本片completed推导。

## 私有helper精确签名

以下保持invoker、固定pg_catalog search_path且PUBLIC/app/operator直接EXEC全部拒绝；root纳入capability/appdeny/readiness。

```text
rag_corpus_dispatch_operation_receipt(public.corpus_provider_operations) -> jsonb
rag_corpus_dispatch_step_receipt(public.corpus_provider_steps) -> jsonb
rag_corpus_dispatch_source_batch(uuid,integer,integer,jsonb,jsonb) -> text
rag_corpus_dispatch_owner_held(uuid) -> boolean
rag_keep_corpus_provider_operation() -> trigger
rag_keep_corpus_provider_step() -> trigger
rag_keep_corpus_provider_observation() -> trigger
rag_corpus_dispatch_pin(public.corpus_provider_operations,text) -> uuid
rag_publication_writer_fingerprint_before_corpus_dispatch(uuid) -> text
```

pin helper只从operation/actual resource派生publisher pin，不能传客户端任意资源vector。原`rag_publication_writer_fingerprint(uuid)`继续私有；不向operator开放backend attest、raw pin helper或legacy renamed helper。不得因内部函数多而给EXECUTE ON ALL FUNCTIONS。

## 实施分工与验收

- SQL worker：0041、三表/不可变guards、两entry/上述helper、GC wrapper/pin admission及真实PG集成；不改0035旧checksum。
- Runtime worker：journal DTO/hash/store、owner session/permit、bounded orchestration及故障测试；只依赖冻结provider interface，不写SDK adapters。
- Provider worker：独立Milvus/ESshared adapter、纯mapping/schema测试及真实本地隔离namespace drill；不写SQL/store。
- root：schema0041、11入口与24 helper检查、应用拒权、grant、backup/restore、package/fullgates和主计划/T13预留。共享工作树保留他人改动，不commit/push/部署或应用生产迁移。

TDD：wrongscope/fence/owner/backend/step/command、来源新增/撤回/metadata变化、before-await复制、first/last及sourceBatch摘要重算、字节预算、跨doc/page多批次、双owner拒绝、session失联/lease过期、RPC成功后ACK丢失、晚到ACK/oldfence、create未知禁止重发、部分bulk失败、marker或实际ID变化、旧GCdrain被newjournal正确失效、active/unknown pin阻止GC、旧resource无新journal时fingerprint兼容、app/PUBLIC/helper/rawtable拒权。观测不得产生create/insert/delete、激活或drain授权。

真实PG必须执行完整迁移、两session竞争、DBclock跨期、lateACK和pin/GC不变式，完整metadata dump/owner-only隔离restore保留新三表/steps/函数/index及授权隔离。真实本地Milvus+ES用新随机reserved identity多文档至少两batch，读取实际ID/marker/全部rowDigest，核对相同logical IDs和physicalGeneration，成功命令链、超时/ACK未知不重发。清理仅限测试自建且actualID+marker匹配的精确资源，durable报告不含凭据；无法证明身份不删除。生产configuration默认disabled，无对应外部服务时明确标记环境skip，不用mock称实际RPC通过。

本片已完成独立code/TS/DB/security复审及稳定完整门禁：3689项中3588pass/101skip/0fail/0cancel，tsc/ESLint/build/postbuild全过。1508关键文件在真实SDK和完整门禁间一致；41迁移逐字节匹配，133manifest、private/operator/raw边界通过。真实PG/恢复矩阵15/15、root最终真实SDK1200行多批次演练1/1均通过，七表/14函数与索引/pin隔离恢复验证通过。详见[验收记录](../reports/2026-11-11-rag-corpus-owner-dispatch.md)。

下一高优先级切片是可信双seal与writer drainage：完整有界回读实际向量/行数/rowDigest、固定backend/resource/schema身份、独立observer凭据和实际writer权限fence；unknown/在途RPC不得仅凭一次干净回读或TTL判定排空。可信seal完成后，才可推进root/resource/pin/CAS、shared query和备份v2。生产backend/credential配置仍需独立可信coordinator；本片不宣称生产隔离或商业SLO已达成。
