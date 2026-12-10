---
type: implementation-plan
status: locally-verified
created: 2026-11-11
scope: T08-2e-trusted-dual-seals-writer-drainage
implementation_complete: true
verification_complete: true
depends_on: T08-2d-private-owner-journal-batch-dispatch
---

# T08-2e：可信双 seal 与 writer drainage

0041已验收真实PG owner/一次性permit、独立多批次SDK、unknown保留及publisher pin。本片使用`0042_corpus_trusted_seals.sql`，不重写0038–0041，不更改0041操作行的sealed/root/deletion硬false。T13在实际落盘后顺延0043。无root CAS、shared query切换、pin自动release或物理删除。

## 冻结的authority边界

0041 completed只证明该命令链有ACK；其SDK port仍可注入且未持久绑定真实writer principal，不能事后为旧completed操作补可信seal。新`TrustedCorpusSealService`必须从尚无0041 operation的新sealed plan/shard开始，自己构造admin、operation专属writer和独立readonly observer clients，自己执行provision→真实dispatch→全部RPC settle→真实writer fence→完整observer回读→临时actor retirement→原子双seal。

service constructor仅接收固定、显式的private PG/provider endpoint、CA和admin credentials/backend配置，不接受SDK client、boolean proof、issuer或可替换verification callback。所有凭据仅留heap；journal保存principal/role名称和非secret参数摘要，不存密码。生产默认disabled，Milvus backend身份仍依赖独立可信coordinator配置，不把endpoint/版本hash当cluster证明。

service在整个受控RBAC窗口持有旧`PublicationOwnerSession`全局合作锁，只使用start/execute/assertOwner，不调用其旧claim/query。该锁与旧publisher协调临时actors，**不是**远端RPC barrier。实际source operator、seal coordinator和global owner是不同真实PG session；SQL只要求seal coordinator自己的pid/backend_start稳定，不能误要求它等于global owner pid。

物理RPC未知/timeout/掉ACK、未知RBAC事件、原writer RPC未settle、原operation任一unknown_recorded均永久阻止本attempt封存。clean readback、TTL、撤grant本身、PG锁消失和data-only DTO均不是drainage证明。新buildFence产生新物理身份；不得接管旧attempt。

物理阶段正常settle并通过globalOwner.execute最终检查后，才进入独立SQL commit阶段。最终seal提交掉ACK/超时使用`CORPUS_SEAL_COMMIT_UNKNOWN`，只能历史read核对同attempt/config/manifest与双seal，不重发provider或RBAC，也不把已成功retirement改记物理unknown。数据库可能已提交，这是元数据提交结果未知；不能用调用方错误宣称数据库未封存。operator/coordinator在connect前监听error/end，内部固定connection/statement/query/lock超时；断线sticky abort，不接管旧session。

## 独立数据库协议

现有corpus operator保持11入口，只读来源/dispatch，不增加record seal权限。新增独立seal coordinator LOGIN，只有下列两项EXEC及必要schema USAGE；root提供`assertCorpusTrustedSealCoordinatorPostgresCapability`进行独立role admission，无表/列DML、root/seal旧入口、backend attest或角色继承。两个入口SECURITY DEFINER、固定search_path=pg_catalog、PUBLIC/app/corpus operator拒权。

```text
rag_corpus_trusted_seal(uuid,text,text,uuid,bigint,integer,uuid,text,jsonb) -> jsonb
  requestId,tenantId,corpusId,leaseToken,buildFence,shardId,serviceToken,action,body

rag_read_corpus_trusted_seal(uuid,text,text,bigint,integer) -> jsonb
  requestId,tenantId,corpusId,buildFence,shardId
```

serviceToken为Node在任何异步操作前保留的随机UUIDv4 secret，仅hash入库，历史DTO不返回。open绑定coordinator PG pid/backend_start及不可转移token；same tuple/same session/token只幂等读回，不重发外部事件。每个shard两个provider固定milvus/elasticsearch，必须非空，operationId、physicalGeneration、reservedName及plan/snapshot/index身份由0039推导。

### action与closed body

| action | body | 规则 |
| --- | --- | --- |
| open | `{configurationDigest,providers:[{provider,backendId,backendIdentity,adminUsername}]}` | provider数组exact2且按milvus/es固定序；对应0041 operation必须均不存在；验证verified backend、sealed plan、当前lease与完整source后登记lineage |
| begin_event | `{provider,sequence,kind,eventDigest}` | 原子记started；仅首次issued=true。固定kind和该provider派生principal/role/资源，不接受任意SDK参数；重放issued=false不重发 |
| ack_event | `{provider,sequence,eventDigest,acknowledgementDigest}` | 原事件精确幂等ACK；只能记录事实，unknown不可重开；允许原secret晚到事实 |
| unknown | `{provider,sequence,eventDigest}` | provider及整个attempt不可逆quarantine，无新写入/seal；不删除历史 |
| written | `{provider,resourceId}` | 从0041核对原operation真实backend/name/ID、completed、全部step ACK、unknown_recorded全false、行数精确；source仍current |
| drained | `{provider,resourceId,writerSettlementDigest,writerFenceDigest,isolationDigest}` | 仅独立coordinator能力记录真实service私有proof；相关事件全ACK且无pending/unknown；不是通用调用方布尔断言 |
| seal | `{manifestDigest,rowCount,providers:[{provider,resourceId,schemaDigest,readbackDigest,isolationDigest}]}` | 固定两provider，均已drained、actor retirement全ACK；完整source/lease再校验，固定可信profile与SQL sealDigest，原子写双seal |

fresh动作锁序：exclusive config fence→request FOR UPDATE→attempt→固定provider序→必要source/resource锁；强制Read Committed，DBclock前后重查。open/seal用0038完整current source校验，普通event/written/drained用0040全header freshness并在返回前重查时间。ACK/unknown历史事实不得因lease/fence过期被丢弃，但不能恢复后续authority。

event sequence每provider1..128，严格连续、最多一个pending，参数/摘要不可改，禁止DELETE。kind固定：`create_writer_role,create_writer_user,assign_writer_role,grant_writer,create_observer_role,create_observer_user,assign_observer_role,grant_observer,revoke_writer,remove_writer_role,delete_writer_user,drop_writer_role,disable_writer,revoke_observer,remove_observer_role,retire_observer_user,retire_observer_role`；实际无该RPC的provider不伪造ACK，按显式流程使用子集。每个事件对应一个真实mutation；SDK隐式transport/schema/failover重试均关闭。Milvus flush/load各仅发一次mutation，completion polling显式保留exact collection/db与int64 segment IDs，逐次检查status/abort/current和总deadline，禁止调用会丢collection_name且忽略失败status的SDK flushSync；load同样使用单次loadCollectionAsync加有界progress轮询，避免SDK同步方法的无限循环。grant/revoke事件摘要包含非secret privilege/object/db/resource标识，逐权限单独记事件。

writer/observer名称由服务与SQL共同从完整operation UUID派生，profile固定，不能采用旧rag_publication名字或截断后无冲突校验。使用完整128位UUID的26字符base32编码（不截断），加`csw_`/`cswr_`/`cso_`/`csor_`前缀，分别30/31字节；SQL与TS共同验证该编码，兼容Milvus32字节长度上限。新names在provision前必须实际不存在，不能收养既有actor。

### 表与不变式

- `corpus_trusted_seal_attempts`：PK(scope/request/fence/shard)，sealAttemptId唯一，FK sealed0039 intent；固定plan/snapshot/index/physicalGeneration、configurationDigest、service token hash/session identity；state=open/unknown/sealed，unknown永不反转。sourceManifestDigest与rowCount在最终seal一次封存。rootActivationAllowed/physicalDeletionAuthorized固定false。
- `corpus_provider_trusted_seals`：PK(sealAttemptId,provider)，operationId唯一；固定backend/name与派生writer/observer身份；状态registered/written/drained/sealed/unknown。实际resourceId一次绑定；保存settlement/fence/isolation/schema/readback摘要、固定verificationProfile和SQL计算的sealDigest。不能用旧单文档seal profile。sealDigest同时绑定0041 operation event revision及publication resource UUID/epoch；written/drained/seal逐次拒绝旧journal出现unknown。对应publisher pin继续保留，不能调用旧finish绕过0041保护。
- `corpus_trusted_seal_events`：PK(sealAttemptId,provider,sequence)，append-preserving started→acknowledged/unknown，unknown历史不可消失；保存非secret事件kind/digest/ACK，无credential或原始provider响应。

历史read只返回有界header+两个provider摘要（≤64KiB），无全event数组、source内容/向量/token；未知tuple返回NULL。action统一closed`{profile:'corpus-trusted-seal-action/v1',attempt,provider:null|Provider,issued:boolean}`，历史为closedAttempt。核心DTO：

```ts
interface CorpusTrustedSealAttempt {
  profile:'corpus-trusted-seal-attempt/v1';sealAttemptId:string;
  requestId:string;tenantId:string;corpusId:string;buildFence:string;shardId:number;
  attemptId:string;planDigest:string;snapshotDigest:string;indexFingerprint:string;physicalGeneration:string;
  configurationDigest:string;state:'open'|'unknown'|'sealed';expectedRowCount:number;
  manifestDigest:string|null;rowCount:number|null;providers:readonly CorpusTrustedProviderSeal[];
  rootActivationAllowed:false;physicalDeletionAuthorized:false;
}
interface CorpusTrustedProviderSeal {
  provider:'milvus'|'elasticsearch';operationId:string;backendId:string;backendIdentity:string;reservedName:string;
  writerUsername:string;writerRole:string;observerUsername:string;observerRole:string;adminUsername:string;
  state:'registered'|'written'|'drained'|'sealed'|'unknown';resourceId:string|null;
  eventCount:number;lastAcknowledgedSequence:number;
  writerSettlementDigest:string|null;writerFenceDigest:string|null;isolationDigest:string|null;
  schemaDigest:string|null;readbackDigest:string|null;verificationProfile:string|null;sealDigest:string|null;
}
```

bigint身份为canonical decimal string；counts为有界number；SHA为小写sha256:64hex；UUID lowercase。profile分别固定`milvus-corpus-auth-fenced-strong/v1`、`elasticsearch-corpus-auth-write-block-pit/v1`。SQL sealDigest使用独立length-framed domain，提交完整attempt/provider/source/actual resource/actor/evidence tuple，不接受caller自选sealDigest。

拟议private helper signatures如下，SQL owner首次DDL时将最终清单发root统一admission/readiness，禁止遗漏或EXECUTE ON ALL FUNCTIONS：

```text
rag_corpus_trusted_actor(uuid,text) -> text
rag_corpus_trusted_seal_receipt(public.corpus_trusted_seal_attempts) -> jsonb
rag_corpus_trusted_provider_receipt(public.corpus_provider_trusted_seals) -> jsonb
rag_assert_corpus_trusted_seal_owner(public.corpus_trusted_seal_attempts,uuid) -> void
rag_assert_corpus_trusted_seal_current(public.corpus_trusted_seal_attempts,uuid,boolean) -> void
rag_keep_corpus_trusted_seal_attempt() -> trigger
rag_keep_corpus_trusted_provider_seal() -> trigger
rag_keep_corpus_trusted_seal_event() -> trigger
```

所有helper默认invoker、固定pg_catalog、PUBLIC及两种operator均不能直调。新表FK、查pin/operation和每provider事件末尾查询都应有索引。0041 writer fingerprint及retained pin保持有效；本片没有release/drain旧pin的通用后门。

## 有界完整回读

实现提供`buildCorpusSealExpectedIndex({plan,members,embedding,shardId,rows})`，descriptor index置于私有WeakMap且返回opaque frozen summary；新增纯readonly`observeCorpusMilvusSeal({client,binding,expected,assertCurrent?,signal?,timeoutMs?})`和`observeCorpusElasticsearchSeal(...)`。返回`productionAuthorized:false`/`writerDrained:false`的readback事实，不能直接录seal。真实service内部调用该算法且独占真正observer clients后，才可发私有一次性proof；模拟port/数据DTO没有封存authority。

```ts
interface CorpusExpectedDescriptor {
  logicalChunkId:string;documentId:string;documentGeneration:string;chunkIndex:number;
  sourceDescriptorDigest:string;rowDigest:string;milvusResponseBytes:number; // internal only
}
interface CorpusSealExpectedIndex {
  profile:'corpus-seal-expectations/v1';
  manifest:CorpusStreamedManifestReceipt;
  descriptorCount:number;descriptorBytes:number; // <=13500 / <=16MiB; actual map stays in WeakMap
}
interface CorpusSealReadbackObservation {
  profile:'corpus-seal-observation/v1';provider:'milvus'|'elasticsearch';binding:CorpusProviderBinding;
  rowCount:number;descriptorBytes:number;manifestDigest:string;schemaDigest:string;readbackDigest:string;
  productionAuthorized:false;writerDrained:false;
}
```

expected由fresh0040 feed→physical row→既有streamed manifest产生。只保留≤13500个小descriptor及seen set，descriptor序列化字节总数≤16MiB（不是整个V8 heap上限），不保留全行/向量；每实际row立即重建验证rowDigest、scope/document/physical generation及ID成员关系。全部bijection/count/resource校验后，observed manifest才可取已证明等价的expected digest；不能直接返回caller期望当成功。

Milvus：固定actual collectionID、owner marker、核心schema、HNSW/metric/dimension及index state=Finished；显式Strong count前后和按expected ID分组的Strong point query；每个ID恰好对应一行、计数等于expected且无missing/extra/dup。此visible-set bijection不能证明隐藏PK版本的排空，仍依赖受控writer lineage和drain。禁止SDKqueryIterator（其count会丢Strong且无PIT）。实际dense vector重建Float32LE bytes及canonical base64，用现有FromMilvus重算rowDigest，再比对fresh expected descriptor/source manifest；不能仅信任provider保存的摘要。count/回读仍不替代writer唯一lineage和drain。

ES：独立readonly observer单PIT match_all，精确hits.total relation=eq=expected，search_after严格推进，计满精确total后结束，finally closePIT；PIT close失败不能发proof。核对actual indexUUID、owner marker、核心mapping/合法typed custom扩展、无aliases、write-block在前后均true。可按_shard_doc扫描并用descriptor map比对，无需假设provider顺序等于source顺序。

每页最多64行且response≤1MiB；builder逐行计算实际wire JSON字节+Milvus raw F32+每行4KiB保守预算，page额外预留128KiB envelope，只留下小整数。Milvus按连续expected descriptor装箱，查询精确ID集合并验证每组完整；ES按全局最大row预算决定PIT page size并逐hit推进。合法近最大单行/Unicode/control/metadata/F32均有测试，不直接扩大固定size。客户端transport cap与实际copy字节上限仍为1MiB，超限fail closed，不重放mutation；实际SDK/raw response只在单页存活。

observer worker可独占修改0041`corpus-provider-adapters.ts`，仅抽取/导出只读identity/index/block检查以DRY，保持既有dispatch行为/默认值/零重试不变。原matching observation丢弃ESblocked且Milvus未检查index，不能作为seal gate。

## 真实writer fence与隔离演练

使用专用认证profile：拒匿名与默认root密码；Milvus枚举所有user/role/grant确认只允许trusted admin与本operation writer，observer严格readonly。ES TLS/CA校验、native-only可枚举realm、无未知API key/service token/run_as/writer；新corpus角色不放宽旧prefix。旧strict oracle无法识别新临时actors时，新增独立profile，不能改宽旧oracle。

只有service自己发出的全部mutation promises都成功settle、0041全ACK无unknown，才能开始fence。Milvus实际撤销各写grant、解除role并删除writer user/role；ES实际禁用/删除writer及对应role，并确认无可用API key/token旁路。用authenticate/privilege oracle验证无写权，不向真实目标发可能成功的negative insert。observer独立读取后，临时observer身份也在受控窗口逐RPC retire，baseline恢复后再封存。revoke/delete成功不是已发请求drain的替代；私有受控call registry与完整ACK lineage是必要条件。

真实验收必须使用临时独立authenticated stack，可复用`deploy/publication-sandbox`compose子集但排除Neo4j，项目名、volume/network和runtime secrets均唯一，不能改现有全局服务auth开关。Milvus authorization=true、ES TLS/auth真实开启，admin bootstrap默认密码必须轮换，observer写入权限负向检查，source operator/coordinator DB角色独立。SDK/source synthetic SQL fixture需明确标记，实际权限/RPC证据不能用匿名localhost演练代替。

## Owner分工与退出门禁

- SQL worker：0042三表/两入口/helper/guards与`scripts/tests/corpus-trusted-seal*.mjs`真实PG、权限、unknown/late事件及恢复fixture接口，不改旧migration checksum。
- Observer worker：`corpus-seal-observer.ts`/tests、有界expected descriptor与readback、最小只读adapter抽取；不写trusted service/RBAC/SQL。类型可从新protocol type-only导入，无value cycle。
- Trusted-service worker：`corpus-trusted-seals.ts` DTO/hash/store、`corpus-trusted-seal-service.ts`真正客户端/私有proof/global co-op、`corpus-trusted-seal-rbac.ts`及独立认证stack drill。无client/verification callback注入，不写observer算法或SQL。
- root：独立coordinator capability/grants、schema0042/readiness/app/operator拒权、metadata restore/备份、package/mainplan/T13与最终门禁。共享工作树保留他人改动，不commit/push/应用生产迁移。

TDD必须拒绝：旧completed/injected port升级、fake proof/client、错误principal/role/backend/actualID/schema/marker、未ACK/unknown/在途请求、fence失败/响应不明、reader可写、anonymous/default root、无Strong/ES无block或total非eq、漏/多/重复row、vector与base64不一致、PIT close失败、页无进度/超预算、source/lease/config漂移、token泄漏、app/operator伪造录seal或pin释放。真实认证两provider多文档>1000行、实际writer fence与独立observer完整回读、pair seal原子性必须通过。

独立code/TS/DB/security复审后，串行完整pnpm test、tsc、ESLint、build/postbuild；真实PG/SDK与完整门禁源码一致，42迁移bundle逐字节匹配，私有data/operator无产物泄漏。metadata隔离restore保留三张新表、事件、固定profiles及拒权。全部通过才标记本片完成，随后才进入root/resource/pin/CAS与shared query/备份v2；不宣称商用SLO或生产配置已完成。


2026-11-11本片退出门禁完成：真实认证SDK1/1、SQL/隔离恢复矩阵16/16，完整3625pass/103skip/0fail/0cancel及tsc/lint/build/postbuild全过；1490源码/配置在SDK与完整门禁间一致，42迁移及133manifest/private/operator/raw边界通过。见[验收记录](../reports/2026-11-11-rag-corpus-trusted-seals.md)与[操作说明](../runbooks/corpus-trusted-seals.md)。T08整体仍未完成；下一片为root/resource/CAS及共享reader/pin，不激活线上共享布局。
