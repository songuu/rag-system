---
type: implementation-contract
status: locally-verified
created: 2026-11-11
scope: T08-4a-private-current-tombstones-bounded-candidate-read
depends_on: 0043-corpus-root-cas
implementation_complete: true
verification_complete: true
---

# T08-4a：当前墓碑与有界候选点查

0044已完成本地完整验收：真实PG/清理矩阵27/27、认证SDK组合1/1及32项断言通过，17张非空私有表/66函数与墓碑pin历史恢复通过。同一1534文件快照完整3736pass/114环境skip/0fail/0cancel，tsc/lint/build/postbuild及44迁移/133manifest/private/operator/raw审计均通过，`finalAccepted:true`。详见[验收记录](../reports/2026-11-11-rag-corpus-candidate-read.md)与[操作说明](../runbooks/corpus-candidate-read.md)。本合同以下保留实施约束，T08整体及线上shared未完成。

前置[0043](2026-11-11-rag-corpus-root-cas.md)已完成同一源码完整验收。核对末号0043后，本片已追加`0044_corpus_candidate_read.sql`，T13预留同步顺延0045。旧migration checksum不改。线上继续document，所有新DTO保留`onlineActivationAllowed:false/physicalDeletionAuthorized:false`。

<!-- design-authority:start -->
## Design Authority（shadow）

- 问题与用户价值：0043严格source freshness会因单篇撤回或更新拒读整根。共享查询需要立即隐藏旧成员，同时继续安全读取未变成员；候选证据必须由canonical source点查核对，不能加载十万chunk描述或相信provider正文。
- 范围：新增私有当前墓碑view、整向量secret pin、最多64候选的canonical prepared投影与TS物理摘要核对、墓碑过滤编译。保持旧reader四入口及语义；不接公开HTTP/Ask/search/eval，不签线上shared激活或物理删除。
- 备选方案：扩大旧view/role会混淆原严格快照语义；每次调用旧publication view会重新加载全库描述；直接接受provider payload缺少来源核对。选择独立五入口profile与独立pin表，保留旧协议，基于不可变root和逐成员当前header判定生成墓碑。
- 组件：PG负责ACL/config/root/member/registry/current-head及canonical映射；TS独立重算回执摘要、逻辑ID和完整physical rowDigest，发行不可复制的view/pin/verified candidate。provider内容不进入安全输出。
- 错误与恢复：业务冲突显式拒绝，不循环重试；pin通信未知只查原身份，unknown无TTL或普通finish解冻。metadata恢复owner-only quarantine，不自动恢复角色授权。
- Acceptance Criteria：
  - AC-1: WHEN 单个root成员撤回、更新、禁用、删除重建或重新启用，THE SYSTEM SHALL 将不再精确匹配原成员header的documentId列为墓碑，未变成员仍可点查；旧generation不得因清标志或A→B→A恢复。
  - AC-2: WHEN 发新view或检查current，THE SYSTEM SHALL 独立验证当前OIDC ACL、完整配置、root/build持久快照摘要、完整可信seal/journal及资源向量；缺成员、registry/pin成员或ACK history时失败关闭。
  - AC-3: WHEN 开始任何provider或candidate工作，THE SYSTEM SHALL 先原子pin整个2～16资源向量；成功结束前重验view当前性，全部已启动工作settle后才释放；未知或失败保留unknown，旧入口不能释放新pin。
  - AC-4: WHEN 接收candidate batch，THE SYSTEM SHALL 在锁前校验原始数量/闭集/唯一性/字节预算，仅按root-member PK与完整canonical chunk PK读取指定候选，核对双旧seal逻辑ID、descriptor及payload摘要；未知/跨scope/root/shard/generation或墓碑候选整体拒绝。
  - AC-5: WHEN SQL投影被TS接受，THE SYSTEM SHALL 使用root实际physicalGeneration及canonical prepared source重建物理行，独立匹配hit.rowDigest和全部身份，并只输出安全canonical正文、来源和metadata；不得输出vector或opaque payload。
  - AC-6: WHEN 墓碑或候选/manifest proof/响应超过预算，THE SYSTEM SHALL 显式容量失败，不截断墓碑或候选、不加载全库chunk、不无限补召回。
  - AC-7: WHEN 使用新角色，THE SYSTEM SHALL 仅允许五入口及schema USAGE，无原表/列/序列/角色继承/helper权限；旧publisher4/root-reader4/builder11/coordinator2/app4不增权，误授新表/函数须被各capability拒绝。
  - AC-8: WHEN metadata备份与隔离恢复，THE SYSTEM SHALL 保留新pin与完整成员/hash/历史，固定snapshot期间独立新pin仍可工作，恢复运行角色保持quarantine。
  - AC-9: WHEN 关闭本片，THE SYSTEM SHALL 通过先红后绿、DB/security/TS/code独立复审、真实PG/认证SDK/隔离恢复、同一源码完整test/tsc/lint/build/postbuild及44迁移和private/operator/raw产物审计。
<!-- design-authority:end -->

## 1. 私有协议与预算

新增`corpus_candidate_reader_pins`一表，沿用0043 pin身份字段形状，view采用新profile/预算。新增五个owner-owned SECURITY DEFINER入口，固定`search_path=pg_catalog`，默认PUBLIC及所有旧角色无EXEC：

```text
rag_read_corpus_candidate_view(text,text,jsonb,text[]) -> jsonb
rag_acquire_corpus_candidate_reader_pin(uuid,uuid,text,text,jsonb,text[],jsonb) -> jsonb
rag_read_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean) -> jsonb
rag_finish_corpus_candidate_reader_pin(uuid,uuid,text,text,boolean) -> jsonb
rag_read_corpus_candidate_chunks(uuid,uuid,text,text,jsonb) -> jsonb
```

固定四个私有helper（非owner无EXEC）：

```text
rag_assert_corpus_candidate_snapshot(uuid,text,text) -> void
rag_corpus_candidate_view(text,text,jsonb,text[]) -> jsonb
rag_corpus_candidate_reader_pin_receipt(public.corpus_candidate_reader_pins) -> jsonb
rag_keep_corpus_candidate_reader_pin() -> trigger
```

第一个helper只验持久root/build/seal/history完整性，不读当前chunk或完整source snapshot；第二个承载新view发行及其current重算。hash在入口内使用既有length-framed`rag_corpus_build_hash`，不新增宽泛动态SQL端口。需要新增helper时先同步本合同、capability/readiness及restore清单。

| 项目 | 硬限制 |
| --- | --- |
| root | 沿用≤1000成员/100000 chunks/8 shards/16资源，不扩既有容量 |
| view | UTF8 wire≤384KiB；完整墓碑≤1000、墓碑JSON≤256KiB；recipeJson≤48KiB |
| 墓碑过滤包 | 所有资源的编译结果合计≤256KiB；溢出失败，不截断 |
| candidate batch | 原始数组1～64，request JSON≤64KiB；logicalChunkId不重复，包括跨provider重复 |
| canonical proof | 一次请求选中文档的prepared/双provider manifest及source identity累计≤16MiB；按文档分组只验证一次 |
| row/response | 单row投影wire≤768KiB；整个page wire≤1MiB；不得先聚合超限全集再截断 |

SQL字节检查采用UTF8实际JSON文本，TS亦检查自身实际wire字节。文档ID沿用physical协议≤256UTF8 bytes；数字代际为canonical decimal，超出JS安全整数的物理逻辑ID不支持。排序采用UTF8 byte/C顺序，不能用locale或JS默认UTF16排序替代。

## 2. DTO与独立摘要

```ts
type Candidate = {
  provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;
  documentId:string;documentGeneration:string;chunkIndex:number;logicalChunkId:string;rowDigest:string;
};
type CandidateView = {
  profile:'corpus-candidate-view/v1';tenantId:string;corpusId:string;
  actor:CorpusRootActor;trust:string[];headRevision:string;visibilityEpoch:string;
  aclFingerprint:string;root:CorpusRoot;recipeJson:string;recipeDigest:string;
  tombstones:string[];tombstoneDigest:string;allowedDocumentCount:number;viewDigest:string;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
type CandidatePin = {
  profile:'corpus-candidate-pin/v1';pinId:string;state:'active'|'unknown'|'released';
  rootId:string;headRevision:string;visibilityEpoch:string;viewDigest:string;
  resourceVectorDigest:string;resourceCount:number;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
type Projection = {
  ordinal:number;candidate:Candidate;memberJson:string;sourceJson:string;
  sourceCreatedAt:string;payloadJson:string;sourceDescriptorDigest:string;
  logicalChunkId:string;projectionDigest:string;
};
type CandidatePage = {
  profile:'corpus-candidate-page/v1';pinId:string;rootId:string;
  headRevision:string;visibilityEpoch:string;viewDigest:string;requestDigest:string;
  rows:Projection[];receiptDigest:string;
  onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
```

`recipeJson`是PG JSONB文本，固定闭集`{embedding,metadataFields,defaultFilter}`，分别取root build的`embedding_json`、`knowledge_json.config.metadata.fields/filter`。新view要求当前knowledge全等原sealed knowledge，query-only配置兼容放宽留后续。JSON原文作为string进入摘要，不假定PG JSONB文本与JS canonicalJson等价。

全部hash采用既有UTF8 length framing，null标记与旧协议相同：

- recipeDigest：`[corpus-candidate/recipe/v1,root.rootDigest,recipeJson]`。
- tombstoneDigest：`[corpus-candidate/tombstones/v1,tenantId,corpusId,rootId,count,...C排序IDs]`。
- viewDigest：`[corpus-candidate/view/v1,tenantId,corpusId,actor四字段,trust数量/...trust,headRevision,visibilityEpoch,aclFingerprint,root.rootDigest,root.resourceVectorDigest,recipeDigest,tombstoneDigest,allowedDocumentCount]`。
- requestDigest：`[corpus-candidate/request/v1,viewDigest,count,...按原ordinal的Candidate八字段（上述声明顺序）]`。
- projectionDigest：`[corpus-candidate/projection/v1,viewDigest,pinId,ordinal,Candidate八字段,memberJson,sourceJson,sourceCreatedAt,payloadJson,sourceDescriptorDigest,logicalChunkId]`。
- receiptDigest：`[corpus-candidate/page/v1,pinId,rootId,headRevision,visibilityEpoch,viewDigest,requestDigest,rowCount,...projectionDigest]`。

所有整数以canonical decimal加入frame。ordinal为原数组零起始索引0～63；SQL可按文档分组验证，但返回全部请求对应row并恢复原ordinal顺序。TS逐项核对请求身份和摘要。任何额外字段、重复、getters/proxies/toJSON或异步后参数漂移都不能取得发行authority。

## 3. 新view与墓碑

保持Read Committed及0043锁序：config exclusive fence → 当前ACL SHARE链 → head → operation/可信seal/journal（按既有排序预锁）→ build header → C排序成员的current doc/asset/prepared header SHARE NOWAIT → canonical resources UPDATE → registry → pin。legacy反序writer继续try config/NOWAIT head；无循环重试。selected immutable chunk读取不在resources后引入阻塞反序锁。

新snapshot helper验root/build两侧exact member set/count，并按0038原14字段顺序重算memberDigest、四类bytes、8 shard counts、sourceFingerprint/layoutDigest/snapshotDigest，比较root和build。每个非空root shard的inputDigest使用0039纯persisted算法核对；不调用会读当前doc/chunks的`rag_assert_corpus_build_current`。再校验sealed journal/events实际count/连续序列与header counter一致，拒绝部分恢复漏ACK行。完整资源链复用`rag_assert_corpus_root_resources(op,true)`。

只对root中每个成员复制0040 header精确匹配条件：head存在且未revoked/active_generation一致、headRevision一致；canonical asset UUID/xmin/contentVersion/metadata digest一致、retrieval/lifecycle/persistence有效；immutable prepared header与published attempt/receipt一致。缺失或不同只把该documentId列入墓碑，其他成员继续服务。新加入但不在root中的文档不会成为候选。trust在每候选descriptor及provider tombstone filter中另行约束，不把混合trust文档误标为全库可读。

visibility epoch绑定完整新view；撤回/重新启用/metadata A→B→A均使旧view失效。当前所有成员隐藏时允许`allowedDocumentCount=0`的view；原empty-root限制不变。ACL、配置、root/seal/history/resource任何异常仍整view失败关闭。

## 4. pin、canonical点查与安全输出

新表仅存secret hash及不可变身份/view；base pin仍使用0035完整资源集合。receipt严格验证base kind/scope/count/vector及exact members，缺部分恢复数据失败。acquire在任何工作前一次pin整向量，current/history/finish规则与0043相同，history不发行新authority。

0044替换旧`rag_finish_publication_resource_pin(uuid,text,text,text,boolean)` guard body，保留原ACL/签名/私有kernel；其managed判断同时拒绝旧root pins及新candidate pins。新secret finish只有核对新身份后可调用owner-only kernel；旧root secret finish不得操作新表pin。unknown不能ordinary settled=true释放。

点查先按原始request预算/闭集/重复做验证，再核对active/current pin。仅用view/root派生scope和资源身份；candidate八字段不能覆盖root。按root-member PK及完整chunk PK读取指定候选，逐选中文档检查prepared manifest与旧Milvus/ES provider manifests的hash、count、逻辑ID/descriptor/index映射；逐chunk检查payload/content/metadata/embedding摘要、维度及trust。墓碑、未知、跨root/shard/物理代际或旧document generation整体拒绝。不调用旧全库`rag_read_publication_view/chunk`。

SQL仅签发canonical prepared投影，不宣称独立重算JS physical rowDigest。`memberJson/sourceJson/payloadJson`为私有PG文本；source仅使用source_identity_bytes，不返回原source_bytes。按文档分组核验且累计manifest proof bytes；不把全manifest或十万chunk描述返回TS。

TS新增data-only`createCorpusPhysicalRowFromBinding`，旧工厂保留完整plan校验后委托。新工厂的binding来自已发行view的scope、shard旧physicalGeneration、root indexFingerprint与recipe embedding，canonical row来自SQL；重算logicalChunkId和完整rowDigest，比对hit身份/digest。复用shard绝不能改用新build未使用的拟议物理代际。

安全candidate固定profile`corpus-verified-candidate/v1`，只投影root/view身份、candidate八字段、contentVersion/三种来源摘要、trustLevel/content/source/page/offset及filterMetadata，保留两个false标志。不得返回embeddingBase64/vector、memberJson/sourceJson/payloadJson、metadataJson/descriptorJson或opaque metadata。defaultFilter使用现有canonical matcher复验；provider正文/metadata不作为输出来源。由独立WeakMap发行view/pin/candidate；data DTO解析不发行authority。

`withCorpusCandidateReaderPin`沿用track关闭登记、await全部已启动工作、最终freshness和成功settled release语义。错误码采用独立CORPUS_CANDIDATE_*闭集，映射400/403/404/409/422/503；pin通信未知保留原非secret handle供历史读，raw backend cause/query/detail不得泄漏。

## 5. 墓碑编译与后续查询边界

只为已发行view生成按root shard分配的scope/physicalGeneration/trust/完整tombstone过滤包。Milvus使用已实际验证的逐项绑定`document_id != {tombstoneN}`，禁止改为模板NOT-IN；ES使用结构化bool/terms。固定字段与参数名，文档ID只进入绑定值；同时校验总wire预算，不能少过滤部分文档。

本片不声称已完成default/request custom metadata的provider前召回编译。现date按Date.parse等价、null/missing区分，而shared ES custom keyword不自动保持这些语义；真实八分片检索、只读后端凭据、filter差分、总候选/补召回/deadline及Ask/search/eval共用adapter由T08-4b继续完成。online shared仍受T08-5物理backup v2与隔离迁移gate阻挡。

## 6. 文件责任、依赖与验证

| 任务 | 文件owner / 依赖 | 风险 / 证据 |
| --- | --- | --- |
| C1 | SQL worker：仅0044及`scripts/tests/corpus-candidate*`；依赖本合同与root leaf constants | L4；先红后绿真实PG，撤回/reenable/ABA/两连接/CAS/pin/partial restore/64候选索引点查 |
| C2 [P] | data factory worker：仅`corpus-physical-row.ts/.test.mjs`；依赖现有physical contract | L2；旧/新工厂逐字节相同、reuse旧物理代际、闭集及安全整数/UTF8边界 |
| C3 | TS worker：仅`corpus-candidate-read.ts/.test.mjs`与其fixture；依赖C1 DTO和C2 | L4；闭集/摘要/品牌/错误脱敏/default predicate/安全输出/完整pin排空 |
| C4 | root：new protocol/capability/grant/readiness、旧角色拒权、backup/restore、实际SDK与总计划 | L4；独立角色、17表/66函数恢复、真实双后端canonical候选与撤回、旧入口不增权 |
| C5 | root协调独立DB/security/TS/code复审，修复后冻结所有实现 | L4；真实PG矩阵、认证SDK及完整门禁同源码；44迁移与private/operator/raw审计 |

并行仅使用无文件交集的有界准备任务；共享SQL/权限/readiness单owner集成。未完成依赖时不开始消费者实现。生产迁移/发布/激活/物理删除不在本片授权范围；回退只撤新角色使用并保留元数据/pin，不删除unknown保护或回写旧migration。

计划自检：无placeholder；schema/5入口/4helper/1新表/9新函数/66恢复函数及预算一致；新旧role隔离，消费者齐全；canonical投影与JS物理hash责任明确，provider检索非本片交付。
