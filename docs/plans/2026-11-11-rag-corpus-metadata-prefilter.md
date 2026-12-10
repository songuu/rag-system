---
type: implementation-contract
status: locally-verified
created: 2026-11-11
verified: 2026-11-20
scope: T08-4b1-private-canonical-metadata-prefilter
implementation_complete: true
verification_complete: true
---

# T08-4b1：canonical metadata 前召回过滤

本片已完成本地完整验收：PG/清理矩阵30/30、认证SDK1/1及42项断言通过，17张非空私有表/67函数/七运行角色quarantine恢复通过。同一1549文件快照完整3782pass/117环境skip/0fail/0cancel，tsc/lint/build/postbuild、45迁移与133manifest/private/operator/raw审计均通过，`finalAccepted:true`。见[验收记录](../reports/2026-11-11-rag-corpus-metadata-prefilter.md)与[操作说明](../runbooks/corpus-metadata-prefilter.md)。以下保留冻结协议，完整共享检索仍由T08-4b2接续。

前置0044已完整验收。当前physical schema的ES custom日期为keyword，显式null与missing也不能直接用terms区分，不能把现有canonical matcher改成更弱语义。本片先交付精确前过滤mask，完整八分片召回/只读backend凭据/总预算与Ask/search/eval共用adapter在T08-4b2接续。线上仍document，不授权部署、物理删除或shared激活。

<!-- design-authority:start -->
## Design Authority（shadow）

- 问题与价值：default/request metadata必须在provider召回前精确裁剪，避免召回后丢弃造成topK不足，并保持日期等价、显式null/缺失的既有语义。
- 选择：新增有界完整canonical文档metadata投影，再用冻结TS schema/matcher计算允许document IDs；page_number单独编译到已有顶层page。拒绝直接把custom date/null下推现有keyword，拒绝加载所有chunk payload或改写已冻结physical row。完整快照只验证一次当前pin，避免分页反复校验1000成员。
- 组件：SQL读取不可变prepared manifest的source及prepared created_at；TS独立校验全部摘要/完整计数，计算并私有发行绑定store/view/pin的mask；provider编译继承scope/trust/physicalGeneration/墓碑且增加positive allow IDs与page。
- 状态与错误：新独立六入口filtered reader角色；旧candidate五入口不增权。投影/编译失败整体拒绝，边界保留unknown；无自动重试。mask复制不发行authority，不能代替最终pin freshness。
- Acceptance Criteria：
  - AC-1: WHEN 读取前过滤文档，THE SYSTEM SHALL 在原secret pin current验证及既有锁序内，仅返回全部非墓碑成员的canonical prepared source metadata/created_at，不读chunk payload、原件或identity bytes，不返回完整manifest；缺失/漂移/预算超限整体拒绝。
  - AC-2: WHEN TS接受投影，THE SYSTEM SHALL 独立核对闭集、完整计数、唯一UTF8/C排序、scope/root/view/pin和每条/全页摘要，再以冻结schema合并default/request predicates并复用canonical matcher；日期等价与null/missing语义保持。
  - AC-3: WHEN 编译前召回过滤，THE SYSTEM SHALL 对每个shard应用完整允许文档集合与page条件交集；无page不匹配null，零匹配明确skip并编译为拒绝所有行，总wire超限不截断，不能省略scope/trust/physical/tombstone约束。
  - AC-4: WHEN 在work边界内读取mask，THE SYSTEM SHALL 自动登记SQL工作、保持secret私有及全部settled/final-current/unknown规则；只有原store发行的mask能进入authority compiler，复制/跨store或跨view均拒绝。
  - AC-5: WHEN 使用新角色或恢复metadata，THE SYSTEM SHALL 新角色仅六入口EXEC/schema USAGE，旧角色数量不变并拒绝误授；readiness/67函数恢复/七运行角色quarantine/45迁移一致，旧checksum不改。
  - AC-6: WHEN 关闭本片，THE SYSTEM SHALL 通过先红后绿、独立DB/TS/security/code复审、真实PG/认证双后端日期与null/page差分及隔离恢复、同源码完整test/tsc/lint/build/postbuild与private/operator/raw审计。
<!-- design-authority:end -->

## 协议

核对现ledger末号0044后追加`0045_corpus_metadata_prefilter.sql`，只新增一个owner-owned SECURITY DEFINER、`search_path=pg_catalog`、PUBLIC默认无EXEC的入口，无新表/新helper：

```text
rag_read_corpus_candidate_filter_documents(uuid,uuid,text,text) -> jsonb
```

参数为pinId、secret、tenant、corpus。先调用0044`rag_read_corpus_candidate_reader_pin(...,true)`，复用锁序和完整current核对，再按root-member与完整prepared PK读取manifest_json/manifest_digest/created_at。按member.manifestDigest验证原UTF8文本hash及manifest scope/doc/contentVersion/embedding/chunk count/source identityDigest；不读取source_identity_bytes。source仅投影originalName/sourceKind/documentMetadata，不能使用catalog原始metadata替代。新entry不做provider或模型RPC。

```ts
type FilterDocument = {
 documentId:string;documentGeneration:string;shardId:number;
 contentVersion:string;manifestDigest:string;
 sourceJson:string;sourceCreatedAt:string;projectionDigest:string;
};
type FilterDocuments = {
 profile:'corpus-candidate-filter-documents/v1';pinId:string;rootId:string;
 headRevision:string;visibilityEpoch:string;viewDigest:string;
 documentCount:number;documents:FilterDocument[];receiptDigest:string;
 onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
type FilterMaskData = {
 profile:'corpus-candidate-filter-mask/v1';pinId:string;rootId:string;viewDigest:string;
 predicateDigest:string;documentIds:string[];pages:null|number[];maskDigest:string;
 onlineActivationAllowed:false;physicalDeletionAuthorized:false;
};
```

完整投影最多1000条/16MiB，每条32KiB、sourceJson16KiB；累计prepared manifest proof≤64MiB、单manifest≤4MiB；先检查长度再hash/parse，构造结果前逐条计算预算，超限整体拒绝。source documentMetadata SQL≤8KiB，TS继续现有4KiB/schema限制。全部文档以UTF8/C排序，计数精确等于view.allowedDocumentCount，可为0。最多1000文档不意味着本片已证明规模P95。

所有摘要使用UTF8 uint32BE length frames，保留原PG sourceJson文本：

- projection：`['corpus-candidate/filter-document/v1',viewDigest,pinId,documentId,documentGeneration,shardId,contentVersion,manifestDigest,sourceJson,sourceCreatedAt]`。
- receipt：`['corpus-candidate/filter-documents/v1',pinId,rootId,headRevision,visibilityEpoch,viewDigest,documentCount,...projectionDigests]`。
- predicate：复用`publicationMetadataFilterDigest(resolvedFilters,recipe.metadataFields)`。
- mask：`['corpus-candidate/filter-mask/v1',viewDigest,pinId,rootId,predicateDigest,documentIds.length,...documentIds,pages===null?'null':pages.length,...(pages??[])]`。

TS纯协议文件`corpus-candidate-filter-protocol.ts`导出：

```ts
parseCorpusCandidateFilterDocuments(value, viewData, pinId):FilterDocuments
createCorpusCandidateFilterMaskData(snapshot, viewData, requestedFilter):FilterMaskData
compileCorpusCandidateMetadataFilterData(baseTombstoneFilters, maskData):CompiledFilter[]
// 各hash函数按DTO命名compute...Digest；数据函数不发行authority。
```

纯模块不得value-import candidate-read以避免循环；用独立`CorpusCandidateFilterProtocolError`的`code:'INVALID'|'CAPACITY'`表示闭集协议错误，base store边界重建为既有DomainError。纯模块自行descriptor安全拷贝、每条/累计预算、拒绝getter/Proxy/toJSON，不能将16MiB完整快照交给既有1MiB/30000节点copy入口。

文档predicates去掉page_number后用现有matcher；uploaded_at先按physical factory转毫秒ISO。page predicates取每个eq/in内的非负safe integer，再取条件间交集；null永远不能匹配缺page。`pages:null`代表无限制，`[]`代表无结果。每个shard允许ID来自完整mask；空分支`skip:true`，Milvus绑定`id == {noCandidates}`且noCandidates为空串，ES match_none，避免误用时变成无过滤。非空分支Milvus使用`document_id in {allowedDocumentIds}`、可选`page in {allowedPages}`；ES以结构化bool/terms追加，整个双provider包≤256KiB。

base store增加`readFilterMask({pin,metadataFilter})`、work增加`readFilterMask({metadataFilter})`自动track；私有WeakMap保存mask及原store/view/pin。`compileCorpusCandidateMetadataFilters({store,mask})`只接受本地发行mask，复用已有墓碑编译后调用纯compiler。SQL读取失败按既有unknown处理，未来召回成功前仍必须最终current。新mask不是公开查询入口。

新角色命名为filtered reader，`grantCorpusFilteredReaderRole`及`assertCorpusFilteredReaderPostgresCapability`精确允许原candidate五入口加新entry；旧五入口角色不变。17张private表、56个helper不变，恢复保护函数66→67，保留新旧角色时quarantine6→7。readiness/schema变0045，T13预留顺延0046，旧migration不改。

## 文件责任与验证

| 任务 | 文件owner / 前置 | 风险与证据 |
| --- | --- | --- |
| F1 | SQL worker仅0045与`scripts/tests/corpus-prefilter*`；依赖冻结DTO | L4；真实PG角色/墓碑/来源hash/缺失/预算/不读raw/chunk/跨pin与current/完整计数 |
| F2 [P] | 纯协议worker仅`corpus-candidate-filter-protocol.ts/.test.mjs`；依赖冻结DTO/现有matcher | L2；先红后绿、date/null/missing/page/空mask/注入、独立hash及预算，数据函数不发行authority |
| F3 | root仅candidate-read/store边界、新leaf capability/grants/readiness、旧cap兼容、restore/SDK/文档 | L4；依赖F1/F2集成结果，独立复审，真实PG/SDK/67函数恢复和同源码完整门禁 |

完整八分片adapter、生产只读backend凭据、独立fileType按chunk source匹配、deadline/总候选/补召回/ranking和Ask/search/eval接入仍属T08-4b2；不能将本片mask compiler声称为完整线上shared检索。回退停止新角色使用，保留元数据及unknown pins，不回写旧migration。计划检查：无placeholder、签名/对象计数/消费者一致，scope与旧reader语义明确，无生产激活权限。
