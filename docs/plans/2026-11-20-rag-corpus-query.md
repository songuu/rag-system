---
type: implementation-contract
status: locally-verified
created: 2026-11-20
scope: T08-4b2-readonly-eight-shard-query-consumers
implementation_complete: true
verification_complete: true
---

# T08-4b2：只读凭据、八分片召回与共用消费者

前置0045已完整验收。本片实现完整共用检索adapter及Ask/search/eval/citation消费者；线上document默认不变。T08-5物理backup v2尚未完成，因此只开放服务端显式private-canary模式、当前OIDC owner，不签发shared线上激活或物理删除许可。生产reader配置/权限验证代码可交付，实际生产账号与部署参数由运营gate另行配置，本轮仅在自有隔离后端创建测试账号。

<!-- design-authority:start -->
## Design Authority（shadow）

- 价值：将0043–0045的根、墓碑和canonical证明组合为有界八分片检索；消除Ask引用和eval隐藏的旧128文档全view依赖，以真正只读凭据调用后端。
- 选择：独立query-reader DB七入口profile（filtered六入口加只读resource proof），保持旧角色；新数据模块将reader需要的解析/身份schema与publisher/operator写代码分离。source原文复用已有单篇SQL及应用/source连接，不扩旧六入口。长期reader由部署配置提供secret ref，应用不创建/修改账号。
- 拒绝方案：复制或伪造PublicationView会跳过品牌/全库限制；用admin做只读调用不能证明权限；各shard独立BM25直接相加不具可比性；截断墓碑/候选或无界补召回均不接受。
- 状态：readonly客户端在完整pin后才发RPC；全部SDK/SQL/close任务settle、最终current之后才释放；失败/取消/不确定保留unknown。回答后置freshness重新读取同actor/scope/trust的view比较digest，不重用已释放pin执行provider工作。
- AC-1: WHEN 构造query runtime，THE SYSTEM SHALL 只解析受信配置/secret refs，创建独立非admin SDK客户端，检查实际自身effective权限、backend/resource ID/schema/index/seal identity，拒绝匿名/错误凭据/额外权限、通配数据scope和不可比profile。
- AC-2: WHEN 开始召回，THE SYSTEM SHALL pin整个资源向量、取得canonical metadata mask及完整resource proofs，先编译scope/trust/physical generation/墓碑/metadata/documentId条件；空mask不调用embedding/provider。
- AC-3: WHEN 查询非空shards，THE SYSTEM SHALL 最多八个dense分支及一次覆盖同查询所有ES资源的全局DFS lexical搜索，受限并发/时间/行数/字节/补召回预算，错误整体拒绝；不将独立BM25混排。
- AC-4: WHEN 发行evidence，THE SYSTEM SHALL 用Candidate8逐批canonical核对、复验request mask/page及fileType，内容/版本/trust/parent/source provenance只来自canonical投影，provider只提供身份与分数；跨provider重复ID的身份/digest不一致整体拒绝。
- AC-5: WHEN 过滤或parent dedup导致不足，THE SYSTEM SHALL 有界提高召回深度并核对更多canonical候选；已证明耗尽可返回不足，预算耗尽但仍可能有匹配时显式失败，不把部分结果当完整topK。
- AC-6: WHEN Ask/search/eval运行canary，THE SYSTEM SHALL 共用真实adapter和authority union，保留active配置/metadata/rerank/stages及actor绑定，不触发旧整库view；回答、citation与预览均检查当前性，旧document分支保持原契约。
- AC-7: WHEN 引用预览，THE SYSTEM SHALL 先验证现v2 token actor/scope，再当前root单shard精确点查逻辑chunkID并canonical验证正文/hash；不把physical generation绑定进长期token。PDF图片可选降级为已核实文本，原文读取只用现单篇source SQL和可信reference。
- AC-8: WHEN C42再次构建，THE SYSTEM SHALL 接受显式expectedReaders闭集并验证所有长期reader无写权限/精确scope，未知账号仍拒绝；规范化无秘密inventory摘要绑定configurationDigest，默认空清单保持原行为和原digest。
- AC-9: WHEN 关闭本片，THE SYSTEM SHALL 独立DB/TS/security/code复审、真实八分片readonly SDK/认证负例/增量seal兼容/HTTP与eval共用路径及隔离恢复通过，同源码完整test/tsc/lint/build/postbuild与46迁移/operator/raw审计通过。
<!-- design-authority:end -->

## 1. 固定协议及对象计数

追加`0046_corpus_query_resources.sql`，旧checksum不改。一个新owner-owned SECURITY DEFINER、固定search_path=pg_catalog、PUBLIC默认无EXEC的入口，无新表/新helper：

```text
rag_read_corpus_query_resource_proofs(uuid,uuid,text,text) -> jsonb
```

先执行candidate pin(current=true)，再从当前root shard/provider、原可信seal和provider operation取得完整binding及schemaDigest；不能从caller填补未知ownerMarker/旧build身份。最多16项、整页192KiB、bindingJson单项8KiB，按shard/provider固定排序。DTO：

```ts
type QueryResourceProof = {
 provider:'milvus'|'elasticsearch';shardId:number;physicalGeneration:string;
 resourceReferenceId:string;resourceEpoch:string;sealDigest:string;schemaDigest:string;
 bindingJson:string;projectionDigest:string;
};
type QueryResourceProofs = {
 profile:'corpus-query-resources/v1';pinId:string;rootId:string;viewDigest:string;
 resourceVectorDigest:string;resources:QueryResourceProof[];receiptDigest:string;
 onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
```

bindingJson是原CorpusProviderBinding的PG JSON文本，不含leaseToken/密码。长度帧hash：projection=`['corpus-query/resource/v1',viewDigest,pinId,shardId,provider,physicalGeneration,resourceReferenceId,resourceEpoch,sealDigest,schemaDigest,bindingJson]`；receipt=`['corpus-query/resources/v1',pinId,rootId,viewDigest,resourceVectorDigest,resources.length,...projectionDigests]`。

TS逐项验证与view实际向量完全一致、无缺失/重复/多余，完整binding身份闭集。新`grantCorpusQueryReaderRole`、`assertCorpusQueryReaderPostgresCapability`仅七入口（filtered六+proof一），旧candidate5/filtered6不增权。表仍17、保护函数67→68、恢复运行角色7→8，readiness/schema0046，T13预留顺延0047。

candidate store/work新增readResourceProofs自动track。私有candidate记录保留member及明确canonical provenance白名单，安全DTO不增加opaque metadata。新增server-only accessor返回所需member字段和已验证的parent/source-map/regions元数据；复制candidate不得读取。mask私有记录保留header identity投影，可核对raw doc generation/shard/contentVersion，不保留整份sourceJson。

## 2. 只读profile与schema边界

`corpus-query-credentials.ts`负责数据配置/role spec/expectedReaders规范化；`corpus-query-provider.ts`只创建read SDK，不接admin或caller SDK对象。配置为受信私有JSONmanifest，按provider/backend及精确物理资源集合选择profile，密码仅`env:RAG_CORPUS_QUERY_*`引用；运行时不写账号、不输出秘密。不同current/retained根可使用不同profile，物理资源完全复用时可复用同一权限集合，不能静默扩大scope。profile规范可交给现有部署/IaC；自有SDK fixture才用admin应用规范。

Milvus SDK3.0.1/server2.5.10：describeUser自身及listGrants自身roles/public有server self bypass；自有role仅对exact collection/default DB授Query/Search/GetLoadState直接权限，不使用可变CollectionReadOnly group；检查public恰为现有三项metadata权限。数据范围精确，不声称跨collection metadata不可见。拒绝root、token/admin fallback、附加角色/其他数据库/通配数据权。认证负例必须针对实际已存在资源且只接受Unauthenticated/PermissionDenied，网络错误不能冒充认证证明。部署auth-enabled是受信边界，生产远程Milvus要求TLS；loopback认证传输可用于同机profile。

ES：实际authenticate用户名、getUserPrivileges有效权限；cluster仅monitor（info核对cluster_uuid），indices仅exact names的read/view_index_metadata，无DLS/FLS限制、global/app/run_as/remote或其他写/管理权，拒绝未知授权字段。配置CA用于HTTPS，拒绝API-key/admin fallback；不把成功search当权限证明。

公共只读schema模块`corpus-provider-schema.ts`从现adapters提取纯schema/normalize/只读物理检查，旧writer wrappers委托并保留字节级schemaDigest。Root/shard DTO解析拆到data-only模块，原store继续re-export；public query不能value-import publisher/dispatch/admin实现。candidate/physical-row等纯reader/data代码允许进入应用artifact，writer/operator/私有数据仍必须排除。所有reader方法固定实际资源，SDK retries=0、max response受限，不调用load/flush/insert等写方法。

C42新增可选expectedReaders（默认[]）。在baseline/active/fenced/retired完整库存中加入并逐项核对readonly用户、角色、精确资源、有效无写权限；未知额外主体仍失败。非空清单的规范化digest加入configurationDigest；空清单沿用原计算。runtime query不使用admin，只有原可信sealer的控制面进行库存审计。

## 3. 共用engine契约

`corpus-query-protocol.ts`为数据类型/错误/预算，`corpus-query.ts`为无SDK构造的engine。低层port只为trusted runtime/测试使用，不能从请求注入；production factory只能创建已验证reader。类型：

```ts
interface CorpusRecallPage { hits:CorpusQueryHit[];total:number;exhausted:boolean }
interface CorpusQueryHit { candidate:CorpusCandidate;score:number;header:{contentVersion:string;trustLevel:RagTrustLevel} }
interface CorpusRecallPort {
 open(proofs:CorpusQueryResourceProofs,signal:AbortSignal):Promise<void>;
 assertResources(signal:AbortSignal):Promise<void>;
 dense(input:{resource:QueryResourceProof;filter:CorpusCandidateCompiledMetadataFilter;vector:number[];limit:number;signal:AbortSignal}):Promise<CorpusRecallPage>;
 lexical(input:{resources:QueryResourceProof[];filters:CorpusCandidateCompiledMetadataFilter[];query:string;limit:number;signal:AbortSignal}):Promise<CorpusRecallPage>;
 point(input:{resource:QueryResourceProof;filter:CorpusCandidateCompiledMetadataFilter;logicalChunkId:string;signal:AbortSignal}):Promise<CorpusQueryHit|undefined>;
 close():Promise<void>;
}
```

`retrieveCorpusQuery({store,scope,actor,trust,port,query,topK,strategy,policy,metadataFilter,documentId?,fileType?,signal?,embedding,onView?})`返回真正的issued view、canonical candidates、ranking/stages及有界计数。root/source字段不来自request。topK/ranking pool≤64，dense/lexical每分支深度≤64；最多3轮，深度增长≤16/32/64或policy初始深度→64，累计raw hits≤1024、canonical唯一候选≤256（每次SQL≤64）、canonical页累计≤4MiB、SDK每响应≤2MiB/累计≤8MiB；并发≤4、检索deadline≤30s。budget耗尽显式503/422，不能partial success。

dense各shard COSINE在同recipe比较；lexical是一次全局DFS（每轮一次），不能拆成独立BM25。默认cjk；缺少smartcn字段时明确profile unavailable。复用既有RRF/weighted/threshold公式，版本/stages只暴露canonical验证过的候选。raw shape、scope/trust/physical identity、mask/header身份先检查；内部hit的必需header只携带contentVersion/trustLevel，用于与issued header和canonical结果双重比对，不进入HTTP输出；重复logical ID跨provider或轮次的八标量/header不一致失败；选中候选再走完整canonical SQL+rowDigest。

request metadata/page/documentId先过滤，canonical后再复核。独立fileType保持`matchesDocumentSourceFileType(candidate.source ?? candidate.documentId, fileType)`；允许canonical后筛选并有界补召回。dense用同filter的Strong count，lexical exact total，只有完整耗尽才允许正常不足；未耗尽且预算到界须失败。parent dedup只用canonical白名单证明。embedding、provider/SQL、身份检查和close均由work.track覆盖，所有已启动任务allSettled后再释放；不能用Promise.race遗弃原RPC。SDK timeout与signal承担请求截止，idle/close失败不当作已排空。

独立point lookup复用完整pin、当前mask、scope/trust/墓碑/物理资源filter和canonical Candidate8，不做embedding或模型调用。

## 4. 消费者与引用

`corpus-query-runtime.ts`为唯一受信生产工厂，解析私有配置、创建独立query PG七入口连接/readonly ports、绑定active knowledgeConfig/embedding/rerank、呈现RagEvidence和诊断。profile仅服务端`RAG_CORPUS_QUERY_MODE=private-canary`、当前OIDC owner可选；document为默认。HTTP JSON/headers不能选择backend/client/actor/授权回调。现公开布局不切换，diagnostics保留productionAuthorized:false。

`searchPublishedDocuments`保持HTTP输出；`searchPublishedDocumentsForAnswer`保留旧`{view,result}`分支，增加`{corpus:IssuedCorpusAnswerAuthority,result}`，不能伪造PublicationView。authority私有发行，提供viewDigest/embedding、assertCurrent和issueCitations。Ask generation/citation前后统一按真实分支检查当前性。已释放pin后的authority只重新读取view比digest，不能继续使用旧pin发provider工作。

同请求citations从已canonical验证candidate/私有member构造通用DocumentCitationDependencies；独立preview先验现v2 token，再当前root单shardpoint+canonical正文/hash。token无需physical generation变化。PDF可用已有单篇rag_read_publication_source和应用/source连接读取，调用前后corpus freshness；禁止调用旧全库view/旧chunk SQL。source-map/parent/regions只投影必要canonical白名单，不能展开opaque payload。

eval独立观察shared identity，绑定root/resource vector/view/recipe/config和实现文件，不枚举每篇旧物理资源。继续每次observe、经真实Ask调用、拒绝不可绑定immutable revision的rerank，不把共享运行标成旧document control。

## 5. 责任与验收

| 任务 | 唯一owner / 文件 | 证据 |
| --- | --- | --- |
| Q1 | backend worker：query credentials/provider/schema与对应tests，旧provider-adapters纯schema委托，C42 rbac/service expectedReaders及tests | L4；先红后绿、自身权限/错误凭据/禁止写、scope/schema/idle close，C42旧行为与长期reader增量兼容 |
| Q2 | engine worker：corpus-query-protocol.ts、corpus-query.ts及tests/自有fixtures | L4；八分片全局排序、预算/耗尽、去重/parent/fileType、signal/allSettled、fake provider正文不进入输出 |
| Q3 | consumer worker：publication-search-runtime、Ask publication-runtime、document-search route、eval runtime与对应tests | L4；真实authority union、default不变、三入口同adapter、scope不可替换、shared无旧view调用、后置freshness/citation、eval身份 |
| Q4 | root：data-only拆分、0046 proof/七入口grant/readiness/restore、candidate私有provenance与source/answer authority、corpus-query-runtime、SDK/HTTP组合、文档/最终门禁 | L4；独立DB/TS/security/code、≥129文档八分片真实readonly组合与增量seal、68函数/8role恢复、同源码完整门禁/产物审计 |

三worker文件不重叠，已冻结接口后生产者可独立实现；跨模块修改由root串行集成。实际生产账号、secret服务、部署/线上激活及物理删除不在本轮外部操作范围；不提交/推送，不修改其他Sprint指针。回退停止canary配置并保留unknown pins/元数据，旧document路径可继续使用。

计划自检：无placeholder；一个新函数、17表/68函数/八角色与schema46一致；消费者/引用/旧角色/打包均列出；metadata先过滤及fileType有界补召回边界明确；public reader/data与private writer/admin分离。

2026-11-20 本地完整验收完成，见[验收报告](../reports/2026-11-20-rag-corpus-query.md)与[运行手册](../runbooks/corpus-query.md)。同一1587文件快照完整3883pass/119环境skip/0fail/0cancel，类型/lint/build/postbuild通过；真实PG矩阵31/31、17非空表/68函数/八角色隔离恢复、认证SDK1/1及37项断言通过，46迁移/133manifest及private/operator/raw审计通过，`finalAccepted:true`。独立复审发现均已关闭；一次隔离Milvus启动超时后保持源码不变重建测试栈通过，失败及清理证据保留。下一片为T08-5根感知物理backup v2；本片完成不代表T08整体或生产放行，document默认及各项授权false保持。
