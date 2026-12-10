---
type: implementation-contract
status: locally-verified
created: 2026-11-11
scope: T08-2f-private-corpus-root-CAS-shared-reader-pin
depends_on: 0042-corpus-trusted-seals
implementation_complete: true
verification_complete: true
---

# T08-2f：私有 corpus root CAS 与共享 reader pin

使用追加迁移 `0043_corpus_root_cas.sql`；T13 预留顺延 `0044_usage_quotas.sql`，落盘前核对 ledger。依据[总计划](2026-11-10-rag-corpus-index-generations.md)、[0042 合同](2026-11-11-rag-corpus-trusted-seals.md)及0035、0038～0042实际 SQL。不得修改旧 migration checksum、0039 plan/0041 operation 的 sealed/root/delete 硬 false，也不改0042不可变 seal。

本片交付真正的资源向量 CAS 和私有 reader pin：registry 新 corpus root 为 active、旧根 retained，资源引用真实保护 GC；publication head 是私有候选指针。线上 authority 仍为 document，所有新 header/root/view/pin DTO 明示 `onlineActivationAllowed:false`、`physicalDeletionAuthorized:false`。不接公开 HTTP、Ask/search/eval、provider 检索或模型；候选点查/当前墓碑、backup v2、隔离迁移及线上切换在后续完成。当前0038要求1～1000成员，本片明确拒绝 empty corpus，不造空 seal。

## 1. 冻结边界与数据流

```mermaid
sequenceDiagram
  participant P as 私有 root publisher
  participant DB as PostgreSQL authority
  participant R as 私有 shared reader
  P->>DB: read_head(OIDC actor)
  P->>DB: prepare(expected head/epoch, plan, shard selections)
  DB-->>P: immutable intent + captured epoch vector
  P->>DB: commit(operation, lease/fence, intentDigest)
  Note over DB: 重验全条件；登记registry；绑定注册后epoch；单事务切candidate head
  DB-->>P: immutable committed root receipt
  R->>DB: read_view(OIDC actor, trust)
  R->>DB: acquire(pinId, secret, exact view)
  Note over DB: 锁整个资源向量；重验ACL/header/head/epoch；全量pin
  R->>DB: assert current before/after bounded private work
  R->>DB: finish(all work settled / unknown)
```

不复制0035引用计数。新表保存可信逻辑绑定，0035 `publication_resource_roots/root_members/pins/pin_members` 保存实际资源保护。旧 `vector_digest` 仅hash registry UUID集合，保留为兼容字段；新的 `resourceVectorDigest` 必须绑定资源身份、seal/journal及epoch，不能把两者混用。

## 2. 身份、角色与精确入口

两个新独立 LOGIN：root publisher 和 shared reader；环境变量建议 `RAG_CORPUS_ROOT_PUBLISHER_POSTGRES_URL`、`RAG_CORPUS_SHARED_READER_POSTGRES_URL`。各仅 schema USAGE 与下列各4入口 EXEC；无表/列 DML、角色继承、backend attest、旧root/GC/seal/dispatch权限。app旧4入口、builder11入口、seal coordinator2入口保持不变。入口 SECURITY DEFINER，固定 `search_path=pg_catalog`；PUBLIC及其他运行角色拒权。使用专用 capability/admission/grants 脚本，不以 owner 连接冒充最小权限测试。

```sql
-- root publisher: 4
rag_read_corpus_publication_head(text,text,jsonb) -> jsonb
-- tenantId, corpusId, actor
rag_prepare_corpus_publication(uuid,uuid,text,text,uuid,bigint,jsonb) -> jsonb
-- operationId, requestId, tenantId, corpusId, leaseToken, buildFence, body
rag_commit_corpus_publication(uuid,text,text,uuid,bigint,text) -> jsonb
-- operationId, tenantId, corpusId, leaseToken, buildFence, intentDigest
rag_read_corpus_publication(uuid,text,text) -> jsonb
-- operationId, tenantId, corpusId: historical receipt; NULL if absent

-- shared reader: 4
rag_read_corpus_root_view(text,text,jsonb,text[]) -> jsonb
-- tenantId, corpusId, actor, trust; NULL if candidate head has no root
rag_acquire_corpus_reader_pin(uuid,uuid,text,text,jsonb,text[],jsonb) -> jsonb
-- pinId, secret, tenantId, corpusId, actor, trust, exact server view
rag_read_corpus_reader_pin(uuid,uuid,text,text,boolean) -> jsonb
-- pinId, secret, tenantId, corpusId, requireCurrent
rag_finish_corpus_reader_pin(uuid,uuid,text,text,boolean) -> jsonb
-- pinId, secret, tenantId, corpusId, settled
```

actor 是严格 closed `{actorId,accessMode:'oidc',role,apiCredentialId}`；actorId必须为canonical小写UUID（rag_auth_principals.id）；credential无值必须为null。拒绝local-dev/token及额外字段。publisher有效角色必须member/admin/owner，reader允许viewer；SQL调用0030 `rag_lock_ingestion_authorization`，按 principal→workspace→knowledge→credential SHARE 锁，取三角色最低权限，要求与actor.role精确相等。principal必须enabled，credential必须属同actor/scope且未撤销/未过期。actor与trust只能来自已验证服务端安全上下文，不能直接从HTTP body构造。

`aclFingerprint` 使用独立length-frame hash，绑定 actor envelope、scope、principal/workspace/knowledge各行完整授权键及xmin/role/disabled，credential的id/xmin/role/revokedAt/expiresAt（无credential用固定标记）；每次末尾再检查DBclock有效期。捕获后变更再改回也产生新fingerprint。不能直接复用0034 submitter helper：它要求member且允许非OIDC旁路。reader trust按固定顺序 `trusted,reviewed,external,quarantined` 去重规范化，1～4项；含quarantined仅有效admin/owner。publisher调用actor helper传空trust数组，只验证发布能力，不发行读取权限。无新的trust授权来源。

`read_head` 创建缺省head（revision=0、visibilityEpoch=0、rootId=null）并返回当前ACL绑定；其余未知tuple不自动产生root。历史read不检查现租约/ACL，不发行新view或authority，只供专用publisher按原operation核对提交结果，不含token/原件/向量。

## 3. 新表与不变式

| 新表 | 固定列/约束与作用 |
| --- | --- |
| `corpus_publication_heads` | PK(tenant_id,corpus_id)，revision bigint≥0、visibility_epoch bigint≥0、active_root_id nullable FK新roots，online_layout_mode固定document、online_activation_allowed固定false。revision仅成功CAS加1；visibility_epoch按第6节单调增长。 |
| `corpus_publication_operations` | PK(operation_id)，scope/request_id/build_fence、root_id=operation_id、state=prepared/committed、expected_head_revision/visibility_epoch/root_id、actor_json/acl_fingerprint、snapshot/config/plan身份、selections_json、captured_shards_json、intent_digest、committed_receipt nullable、created/committed_at。FK0038 request；prepared内容不可变，唯一允许一次prepared→committed并保存不可变回执。已committed的(scope,request,fence)唯一。 |
| `corpus_publication_roots` | PK(root_id)，operation_id唯一FK、scope/request/fence、generation=head新revision、published_visibility_epoch、config_head_version/config_revision/config_digest/index_fingerprint、layout/member/source/snapshot/plan摘要、document_count 1..1000、chunk_count≤100000、resource_vector_digest/root_digest、online_layout_mode=document及两个固定false。全行immutable；FK同ID registry corpus root。 |
| `corpus_publication_root_members` | PK(root_id,document_id COLLATE C)，member_json为0038 closed `CorpusBuildMember`精确副本，FK新root；仅INSERT、不可改删。每根完整1..1000成员，服务端复制，caller不传成员。 |
| `corpus_publication_root_shards` | PK(root_id,shard_id 0..7)，input_digest、physical_generation、manifest_digest、row_count 1..13500、seal_attempt_id FK0042、reused_from_root_id nullable FK新root、providers_json（精确双provider绑定）。仅非空分片，共1..8行/2..16唯一资源；全行immutable。 |
| `corpus_publication_reader_pins` | PK/FK(pin_id→0035 pins)，secret_hash bytea32、scope、root/head/visibility、actor_json/trust_json/acl_fingerprint、view_json/view_digest/resource_vector_digest；身份immutable，无secret明文，状态仅取0035 pin。无TTL。 |

保护表全部REVOKE PUBLIC；所有FK及root/resource反查、当前head、operation历史查询有索引。root发布后不更新逻辑成员document head，不改变原件generation/citation。registry root_key固定 `corpus-candidate/v1`，kind=corpus，generation=new head revision，binding_digest=rootDigest；旧registry UUID集合vector按原算法保留。

## 4. Closed DTO 与摘要

所有UUID小写，bigint为canonical非负decimal string（正值按字段约束，≤int64），SHA为 `sha256:`+64小写hex；counts为有界整数；文本沿用0038 scope/document规则。所有JSON对象拒绝未知字段，数组拒绝重复shard/resource/trust；TS拒绝非data对象/过深结构。SQL参数jsonb已归一对象键，无法证明原始文本是否有重复键，不把这一不可观察性质当作SQL保证。完整操作/root/view每个≤64KiB，prepare body≤16KiB；不返回全成员/event/chunk/原件/凭据。Provider数组固定 `[milvus,elasticsearch]`，shards按shardId递增；resource锁顺序另按provider/backend/physical排序。

```ts
type Actor = {actorId:string;accessMode:'oidc';role:'viewer'|'member'|'admin'|'owner';apiCredentialId:string|null};
type ExpectedHead = {headRevision:string;visibilityEpoch:string;rootId:string|null};
type Selection = {shardId:number;kind:'seal';sealAttemptId:string}
  | {shardId:number;kind:'reuse';fromRootId:string};
type PrepareBody = {actor:Actor;expected:ExpectedHead;planDigest:string;shards:Selection[]};
type Head = {profile:'corpus-publication-head/v1';tenantId:string;corpusId:string;
  headRevision:string;visibilityEpoch:string;rootId:string|null;aclFingerprint:string;
  onlineLayoutMode:'document';onlineActivationAllowed:false;physicalDeletionAuthorized:false};
type ResourceBinding = {provider:'milvus'|'elasticsearch';operationId:string;operationEventRevision:string;
  backendId:string;backendIdentity:string;resourceReferenceId:string;resourceId:string;resourceName:string;
  sealDigest:string;sealResourceEpoch:string;resourceEpoch:string};
type ShardBinding = {shardId:number;inputDigest:string;physicalGeneration:string;manifestDigest:string;
  rowCount:number;sealAttemptId:string;reusedFromRootId:string|null;providers:ResourceBinding[]};
type Root = {profile:'corpus-publication-root/v1';rootId:string;operationId:string;tenantId:string;corpusId:string;
  requestId:string;buildFence:string;generation:string;publishedVisibilityEpoch:string;
  configHeadVersion:string;configRevision:string;configDigest:string;indexFingerprint:string;
  layoutDigest:string;memberDigest:string;sourceFingerprint:string;snapshotDigest:string;planDigest:string;
  documentCount:number;chunkCount:number;shards:ShardBinding[];resourceVectorDigest:string;rootDigest:string;
  onlineLayoutMode:'document';onlineActivationAllowed:false;physicalDeletionAuthorized:false};
type IntentIdentity = {configHeadVersion:string;configRevision:string;configDigest:string;indexFingerprint:string;
  layoutDigest:string;memberDigest:string;sourceFingerprint:string;snapshotDigest:string;planDigest:string;documentCount:number;chunkCount:number};
type Operation = {profile:'corpus-publication-operation/v1';operationId:string;tenantId:string;corpusId:string;
  requestId:string;buildFence:string;state:'prepared'|'committed';expected:ExpectedHead;actor:Actor;identity:IntentIdentity;aclFingerprint:string;
  intentDigest:string;capturedShards:ShardBinding[];root:Root|null;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false};
type RootView = {profile:'corpus-root-view/v1';tenantId:string;corpusId:string;actor:Actor;trust:string[];
  headRevision:string;visibilityEpoch:string;aclFingerprint:string;root:Root;viewDigest:string;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false};
type Pin = {profile:'corpus-reader-pin/v1';pinId:string;state:'active'|'unknown'|'released';rootId:string;
  headRevision:string;visibilityEpoch:string;viewDigest:string;resourceVectorDigest:string;resourceCount:number;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false};
```

prepare/commit/read_operation统一返回Operation；read_head返回Head，read_view返回RootView，三个pin入口返回Pin。committed Operation保留原capturedShards，不改成post-registration epoch；root携带post-registration绑定，两个向量语义明确。`sealResourceEpoch`永远是0042签发epoch；`resourceEpoch`在capturedShards为prepare时观察值，在Root为本根登记后绑定值。

所有hash复用0038 `rag_corpus_build_hash`的UTF8 length framing，禁用易歧义拼接。`resourceVectorDigest` domain=`corpus-root/resources/v1`，后接scope、shard数，再按shardId：[shardId,inputDigest,physicalGeneration,manifestDigest,rowCount,sealAttemptId,reusedFromRootId或空标记]及每provider的ResourceBinding全部字段（按上述字段顺序）。`rootDigest` domain=`corpus-root/binding/v1`，Root上述identity字段从rootId至chunkCount的固定顺序+resourceVectorDigest（不含自身hash/固定false）。`intentDigest` domain=`corpus-root/intent/v1`，operationId,tenantId,corpusId,requestId,buildFence、expected的headRevision/visibilityEpoch/rootId、actor的actorId/accessMode/role/apiCredentialId、aclFingerprint、identity按上列11字段顺序、captured资源向量摘要；计数转canonical decimal。Operation必须回显actor/identity以便历史读独立重算，无需调用方补外部上下文。`viewDigest` domain=`corpus-root/view/v1`，scope、actor四字段、trust个数/顺序、headRevision/visibilityEpoch/aclFingerprint/rootDigest/resourceVectorDigest。null统一独立字符串标记 `null`；数量均先入frame。SQL计算所有authority摘要，TS独立重算验证，不接受caller自选resource/root/seal摘要。

## 5. prepare/commit、首次根与增量复用

prepare先固定scope/OIDC/Read Committed，再按第6节锁序：

1. 验证0038 sealed members、state=building、DBclock leaseToken/fence；0039整plan sealed且planDigest精确；expected完整三元组等于head，包括首根(0,currentEpoch,null)。调用完整 `rag_assert_corpus_build_current`，不能只信客户端摘要。
2. selections必须恰好覆盖new plan全部非空shard，空shard禁止selection，不重复/遗漏；所有成员/shard/总量与0038精确一致。首根只允许seal；seal selection只能来自本request/fence/shard的0042原子双sealed attempt，plan/snapshot/index/physical generation、manifest/count精确一致。两个provider profile固定0042值。
3. 每个provider重新验证0042 sealDigest及真实backend attestation；0041 operation completed、last_sequence=last_acknowledged_sequence、rowcount相等、event_revision=seal.operation_event_revision；steps及0042 events全ACK且unknown_recorded全false，sealed attempt/provider均未quarantine，publisher pin仍有效保护同资源。资源(provider,backend,physical,name,registry UUID)精确、live无GC fence；新seal必须 `seal.resource_epoch=current resource.epoch`。
4. reuse只能取expected当前root的同shard，不能直接挑任意retained/旧0042 seal。新plan SQL重算inputDigest等于该root shard inputDigest；indexFingerprint/profile兼容，manifest/count/physical identity不改。验真链是：本片immutable旧root→旧shard→原0042双seal→当前0041 journal及无unknown→已验证registry资源；当前resource epoch必须等于旧root providers的resourceEpoch。sealResourceEpoch保持原值，不要求它等于注册后epoch。旧root成员运行时revision不用于新成员，复制的是new0038 snapshot；inputDigest已经绑定所有物理输入。
5. 锁下捕获完整resource epoch向量及ACL fingerprint，写immutable prepared operation；不登记新root、不增加epoch、不release旧publisher pin。新资源已有0041 publisher pin，复用资源有当前active root保护；不另造引用计数。相同operation与精确相同body/lease/fence只返回原intent，不重采集epoch；参数不一致拒绝。

commit持同样锁序，精确校验operation/intention hash、lease/fence、当前ACL fingerprint、expected head完整三元组、配置head version/revision/JSON、完整source、sealed plan、原双seal/当前journal无unknown、资源身份及captured epoch全向量。任何漂移全部失败，不部分更新、不把未知epoch重新贴成可信。DBclock在返回前再检查lease/credential有效期。

随后在一个事务内：调用仅owner可达的0035注册内核建立同ID registry corpus root并设active（每个新根引用的唯一资源按原注册语义epoch+1）；从锁定资源读取post-registration epochs，生成Root；将0038完整成员、所选shards与post向量存入新immutable表；原head root registry状态设retained（无TTL、不release）；head revision+1并指向新root，visibilityEpoch保持；最后operation转committed保存完整回执。registry binding_digest需在注册前按已锁定且确定的post epochs（current+1）计算，注册后精确核验，任何差异回滚。旧root绑定不修改。

只有已提交的同operation+scope+fence+intentDigest可历史幂等返回原committed回执，此返回不表示它仍current。prepare/commit通信错误归类 `CORPUS_ROOT_COMMIT_UNKNOWN`（包括无法判断prepare是否落盘）；只read原operation。read为NULL表示尚未观察到提交，不能推断外部工作未发生；不更换UUID、不重发provider/RBAC/注册、不自动重试commit。操作人员可查原intent状态；本片不新增自动恢复/接管。

## 6. 锁序、visibility与旧入口保护

所有新admission严格Read Committed：**exclusive config fence → 当前ACL SHARE链 → corpus head → 全局operation/root UUID reservation锁 → request/operation及相关seal/journal → document heads按documentId COLLATE C（source/header关联行用SHARE NOWAIT）→ resources按(provider,backend_id,physical_id) → registry roots/pins**。prepare与旧register共享同一全局UUID锁，覆盖跨scope的身份抢占；旧register在scope fence之后、resources之前取该锁。pin身份先无锁读取以定位scope，必须资源锁后才锁0035 pin，延续0035 GC顺序。新publisher/share reader在资源锁下重查head/ACL/header/epoch，防pin前后窗口。所有查询显式列/有界索引，不扫全event历史后在JS截断。

新增document head与config head visibility trigger：document head INSERT/DELETE或任何revision/active_generation/revoked等可见性身份变化都使同scope `visibility_epoch+1`；`knowledge_base_config_heads` version/active_revision变化同样加1。canonical document_assets可见性metadata/source变更也加1或因锁忙拒绝；源行xmin/header仍在每次freshness校验覆盖。无head时创建缺省head并记录该次变化。A→B→A不会回到旧epoch，撤回→reenable也不能使旧view重新有效。即使root仍指向旧成员，read_view/acquire/finalassert必须全header freshness通过；本片没有墓碑候选过滤，stale root整体失败关闭，不能通过清disabled读旧generation。

合法writer应前置config fence；legacy trigger已持document/config行时必须 `rag_lock_knowledge_config(...,true)`，失败立即409；既有corpus head用FOR UPDATE NOWAIT，不能持document head阻塞等待corpus head。55P03映射`CORPUS_ROOT_CONFLICT`/409；不循环重试。fresh reader不要求旧build租约仍存活，只核对root绑定的immutable snapshot全header/config和当前权限；不得调用全chunk snapshot来冒充小view。

0043保留旧函数签名，重命名私有内核并撤销所有非owner EXEC，再加相同签名guard wrapper：

```text
rag_register_publication_resource_root_before_corpus_root_guard(uuid,text,text,text,text,bigint,text,jsonb,boolean) -> uuid
rag_retire_publication_resource_root_before_corpus_root_guard(uuid,text) -> void
rag_set_publication_root_retention_before_corpus_root_guard(uuid,timestamptz,text) -> void
rag_release_publication_resource_root_before_corpus_root_guard(uuid,text) -> void
rag_finish_publication_resource_pin_before_corpus_root_guard(uuid,text,text,text,boolean) -> jsonb
```

旧register wrapper拒绝任何新表managed root或prepared operation预留root，以及kind=corpus/root_key=`corpus-candidate/v1`；旧retire/retention/release拒绝所有本片managed roots，包括retained。只有本片commit可调注册内核和将旧active变retained；本片不提供retained release新入口。旧generic finish wrapper拒绝所有新shared pin，旧reader finish间接调用它也被拒绝；新secret finish核对绑定后调内核。unknown pin不能靠secret/settled=true解冻，继续仅既有可信drainage evidence reconcile机制；不得扩大其授权。未知writer、active/retained root及active/unknown pin仍阻止GC，任何路径均不签物理删除许可。

## 7. shared reader 生命周期

read_view锁当前OIDC ACL、head及整个资源向量，校验root/registry一致、post向量仍current、全header/config freshness、所有seal/journal未unknown；返回服务端签发的closed frozen view。TS使用私有WeakMap/WeakSet发行，JSON拷贝/数据DTO不能冒充已发行view，但SQL也必须独立验证，不把WeakSet当DB authority。

acquire在任何异步provider工作之前生成UUIDv4 pinId与secret，仅secret hash入库；caller传exact view，SQL以当前数据重算viewDigest并全量比对actor/scope/trust/head/visibility/ACL/root/resource vector。使用0035 pin内核一次插入**整个**2..16资源，禁止按provider或shard部分pin；pin不增加resource epoch。事务末尾再复核全部header/ACL/DBclock。相同pin+secret+完全相同绑定只幂等返回active；错secret/actor/trust/scope、unknown/released重开均拒绝。

`read_pin(requireCurrent=true)`在无锁读取stored scope后按相同锁序重验当前ACL、actor/trust/view、head/visibility、完整headers、资源live/epoch及pin=active，供TS `assertCurrent` 在工作前后调用。`false`仅持secret读取原pin状态/绑定，处理acquire/finish metadata ACK未知，不发行authority，也不要求ACL仍有效。finish不要求ACL仍有效，以便撤权后仍能settle；必须secret匹配且所有已启动异步工作均settled才传true，否则false→unknown永久保留。signal abort、超时、throw或丢ACK不是settled证明；finally先await全部工作再finish，任何未知保留原pin，不能TTL/普通finish自动release。无工作场景正常完成也显式finish。

## 8. 固定private helper清单与实现责任

以下为本片新增helper完整清单；默认SECURITY INVOKER、固定pg_catalog、PUBLIC及所有运行role拒EXEC。触发器执行所需跨表权限由owner-owned SECURITY DEFINER trigger限定；不得用可伪造GUC作authority。若实施确需新helper，先同步本表及root admission/restore测试清单，不能隐式增加宽泛EXEC。

```text
rag_assert_corpus_root_actor(jsonb,text,text,boolean,text[]) -> text -- publisher?, trust -> ACL fingerprint
rag_corpus_root_head_receipt(public.corpus_publication_heads,text) -> jsonb -- ACL fingerprint
rag_corpus_root_operation_receipt(public.corpus_publication_operations) -> jsonb
rag_corpus_root_resource_vector(uuid) -> jsonb -- immutable root shard bindings
rag_corpus_root_binding_digest(uuid) -> text -- persisted root recomputation
rag_corpus_root_intent_digest(uuid) -> text -- persisted prepared intent recomputation
rag_corpus_root_view_receipt(public.corpus_publication_roots,public.corpus_publication_heads,jsonb,text[],text) -> jsonb
rag_assert_corpus_root_sources(uuid,text,text,boolean) -> void -- request/scope, fullSnapshot?; false=headers only
rag_assert_corpus_root_resources(uuid,boolean) -> void -- operationId, committed?; false=captured pre-vector, true=root post-vector
rag_corpus_reader_pin_receipt(public.corpus_publication_reader_pins) -> jsonb
rag_keep_corpus_root_head() -> trigger
rag_keep_corpus_root_operation() -> trigger
rag_keep_corpus_root_identity() -> trigger -- new roots/members/shards immutable guards
rag_keep_corpus_root_reader_pin() -> trigger
rag_bump_corpus_root_visibility() -> trigger -- document head/config head/canonical asset
```

- SQL worker：唯一新0043、上述6表/8入口/15helpers/5旧wrapper内核及guards、真实PG fixture/tests；不得修改旧migration。精确signature/DTO以本合同为准，先给root函数清单。事务逻辑不接provider。
- TS worker：`corpus-root-publication.ts` DTO/closed parser/hash/store、`corpus-root-view.ts`发行/secret pin生命周期及对应tests；只调用8入口，不扩大旧store/seal DTO、生产reader或HTTP路由。metadata未知必须提供原operation/pin历史核对端口；数据DTO不获得publication或provider调用authority。
- root集成：新角色capability/grants/readiness/schema0043、完整迁移bundle/metadata protected tables、backup/restore与app/operator拒权；实际认证SDK seal→rootCAS→私有read/pin组合演练、总计划/T13/报告/门禁。无commit/push/生产迁移。

## 9. 必须通过的验收矩阵

| 范围 | 必须证明的结果 |
| --- | --- |
| 首根/容量 | 真实0038/39/42链双seal→首根原子CAS；空库、>1000成员、>8对/重复/漏/空shard、>64KiB DTO均明确拒绝；registry与new root/vector/member精确对应。 |
| 增量复用 | 第二build至少2个非空shard，更新其中1片，另片不发provider mutation；new inputDigest相等、旧current root可信绑定+当前epoch通过；旧seal epoch保留，新root epoch+1，旧root retained，多根共用资源计数不复制。必须覆盖7复用+1变化的纯协议fixture。 |
| CAS拒绝 | 两连接同expected只一方成功；head revision/root/visibility任一stale、过期/重认领lease、config draft/active A→B→A、source新增/删除/metadata/head变化、ACL disabled/regrant或credential过期、partial/untrusted seal、journal late unknown/eventRevision变化、GC fence/epoch drift均拒绝，旧根保持。 |
| unknown/幂等 | commit代理掉ACK但真实已提交→原op历史精确回执；未提交→prepared/null，不能声称成功或自动重发。错UUID/scope/body/hash/fence拒绝；历史committed不等于current。 |
| 当前可见性/锁 | withdraw/reenable/config与commit/acquire/finalassert双连接竞态；旧view永不ABA复活。dochead先锁后trigger与publisher config先锁并发无死锁/无反序阻塞，55P03/lock timeout映射409且不重试；Read Repeatable/Serializable admission拒绝。 |
| 整向量pin/GC | pin前后header/ACL变化拒绝；2..16资源原子pin，acquire不改epoch；pin持有时GC观测blocked，两连接race仅pin成功或fence成功之一。unknown无TTL且旧finish/错secret不可释放；settled后释放。旧registry register/retire/retention/release对current和retained managed root全拒绝。 |
| 最小权限 | 两真实LOGIN仅各4EXEC；app旧4、builder11、coordinator2不增权；互相直调/表DML/helper/旧kernel/伪OIDC/local-dev/token拒绝；viewer可读，publisher viewer拒绝；quarantined有效权限按最低角色判定。 |
| 隔离恢复 | metadata既有10表+新6表的带数据owner-only隔离restore，包含prepared+committed、current+retained+复用、active/unknown pins/secret hash、原0042 seal/journal/epochs与全部新索引/guards/权限；两连接pin在固定备份snapshot期间仍可工作。恢复保持quarantine，不激活线上、不复用旧secret作为公开凭据。 |
| 实际SDK组合 | root在已有真实authenticated Milvus/ES演练新attempt seal后接本片CAS/read/pin/finalassert/finish；至少两文档、>1000行/每provider，实际资源identity/epoch/journal绑定；provider mutation次数无新增、所有已知资源身份核验清理，unknown保留。合成SQL fixture不能替代真实SDK seal来源。 |
| 完整门禁 | 对新行为先红后绿；独立DB/security/TS/code复审；真实PG矩阵、SDK组合与完整pnpm test/tsc/ESLint/build/postbuild一致源码；43迁移逐字节匹配，private/operator/raw产物边界无泄漏。未通过前不转后续片、不声称商用SLO/线上shared已完成。 |

物理shared backup仍受旧document seal gate限制，本片只让metadata备份完整保留新状态，不声称旧backup已支持shared资源。后续候选墓碑/点查与backup v2全部验收前，onlineActivationAllowed保持false。

## 10. 当前验收状态

0043实现和独立DB/TS/code/security复审完成。真实PG及清理协议矩阵23/23通过；实际认证SDK组合1/1、17项断言及环境清理通过。用户暂停并行编辑后，同一1519文件冻结快照的完整门禁3804项（3694pass/110skip/0fail/0cancel）及tsc/lint/build/postbuild均通过；43迁移逐字节匹配，133manifest/private/operator/raw审计通过。

`.codex-tmp/t08-root-final-gates.json`为`finalAccepted:true`，本片退出门禁已关闭。下一片进入当前墓碑与有界候选点查，随后backup v2；线上仍document，T08整体未完成。详见[验收记录](../reports/2026-11-11-rag-corpus-root-cas.md)。
