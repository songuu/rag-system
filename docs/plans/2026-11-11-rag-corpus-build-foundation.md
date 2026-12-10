---
type: implementation-plan
status: locally-verified
created: 2026-11-11
scope: T08-2-private-build-foundation
implementation_complete: true
code_implemented: true
verification_complete: true
---

# T08-2：私有构建快照与租约（0038 窄协议）

T08-1 分页完整门禁通过后实施。只创建 `0038_corpus_index_generations.sql`、TS store 与真实 PG oracle；无新 HTTP、app EXEC、provider client、写索引、drop、seal 或 activation。仅支持已激活、embedding revision 明确的配置；legacy 实例环境不能由 PG 验真，本片明确409要求先激活配置。在线仍为 document layout；以下状态绝不代表可检索。

实现补充：每个 prepared chunk 的 metadataJson.knowledgeConfig 必须绑定同 scope 的不可变 T04 revision/configDigest/indexFingerprint，且 indexFingerprint 精确等于当前 active 配置。answer 等非索引修改允许旧 revision；缺绑定/legacy 或不同 indexFingerprint 视为 SOURCE_CHANGED。此首片保守拒绝默认 metadata filter 修改产生的 fingerprint 差异，后续若支持兼容复用必须单独验收，不能只比较 embedding 就复用旧解析/切分配方。

## 冻结接口（SQL worker 与 TS worker 的共同合同）

所有函数 SECURITY DEFINER、固定 pg_catalog search_path、PUBLIC/app 全拒权，仅 migration owner/独立私有 operator 能执行。范围始终显式 tenant/corpus；header PK 为 `(tenant_id,corpus_id,request_id)`。六个入口均返回 jsonb，空 scoped receipt 返回 SQL NULL，members 返回 `{items,nextAfter}`；不得附带 raw bytes、vector、完整 metadata 或 manifest。

| 函数 signature（public schema） | 意义/返回 |
| --- | --- |
| `rag_request_corpus_build(uuid,text,text,jsonb)` | requestId、tenant、corpus、预期 ResolvedKnowledgeConfig；PG捕获全部当前可检索且双seal完整的 document generation，原子持久 snapshot；同scope同UUID同输入返回原接受回执，否则409；返回 Receipt |
| `rag_read_corpus_build(uuid,text,text)` | scoped Receipt 或 NULL；只报告已存事实，不证明当前source仍有效，无lease token |
| `rag_read_corpus_build_members(uuid,text,text,text,integer)` | requestId、tenant、corpus、afterDocumentId或NULL、limit1..200；按 document_id COLLATE "C" keyset，返回 MemberPage，不读全部原件/向量 |
| `rag_claim_corpus_build(uuid,text,text,bigint,integer)` | requestId、tenant、corpus、expectedFence、leaseSeconds1..300；pending或无provider dispatch的过期building可显式claim，PG生成新token、fence+1、DB clock expiresAt；返回 LeaseReceipt |
| `rag_renew_corpus_build(uuid,text,text,uuid,bigint,integer)` | 精确token/fence、未过期、当前source/config一致才续租，DB clock计算；返回 LeaseReceipt |
| `rag_abandon_corpus_build(uuid,text,text,uuid,bigint)` | 精确当前token/fence将building置abandoned；过期亦可显式放弃，source/config已漂移不妨碍放弃；同token/fence重复放弃幂等。返回 Receipt，不回收或证明远端资源已drain |

**Receipt固定字段**：`profile:'corpus-build-foundation/v1', requestId,tenantId,corpusId,state:'pending'|'building'|'abandoned', layoutMode:'document',activeRootId:null,providerDispatchAllowed:false,physicalDeletionAuthorized:false,configHeadVersion,configRevision,configDigest,indexFingerprint,embedding:{provider,model,revision,dimension,indexSchema},hashProfile:'sha256-docid/v1',shardCount:8,memberDigest,sourceFingerprint,layoutDigest,snapshotDigest,documentCount,chunkCount,sourceBytes,metadataBytes,preparedPayloadBytes,manifestBytes,shards:[{shardId,documentCount,chunkCount}],fence,leaseExpiresAt:null|string`。bigint/count-byte字段使用十进制string（小型documentCount/chunkCount/shard字段用有界number）；read永不返回token。`LeaseReceipt={receipt,lease:{token,fence,expiresAt}}`，token是秘密，不进入公开错误或日志。

**Member固定字段**：`documentId,documentGeneration,headRevision,assetId,assetRevision,contentVersion,manifestDigest,canonicalMetadataDigest,chunkCount,shardId,sourceBytes,metadataBytes,preparedPayloadBytes,manifestBytes`；其中generation/revision/bytes为十进制string。`MemberPage={items:Member[],nextAfter:string|null}`。不返回chunk-ID白名单/metadata正文。store建议 `PostgresCorpusBuildStore(client,{env,resolveKnowledge,assertModelPolicy})` 的 `request/read/readMembers/claim/renew/abandon` 六方法，queryPostgres统一映射；claim/renew不能从上次成功缓存policy/config。

## 表、快照及漂移校验

- `corpus_build_requests`：上述immutable identity/counts/shards及private `knowledge_json`；state/lease token/fence/deadline。硬CHECK：`layout_mode='document' AND active_root_id IS NULL AND NOT provider_dispatch_allowed`，state仅三种，无ready/published/active态；configRevision非NULL、dimension=768、8shards、documentCount1..1000、chunkCount1..100000。
- `corpus_build_members`：FK scoped request、PK(request scope,documentId)，存Member。header与members的身份/预算/摘要用trigger禁止UPDATE/DELETE；成员仅request事务内部插入，snapshot创建后不可改。state/lease只能受限函数改变。不是活跃corpus root，不注册0035 active资源，也不分配未来物理collection/index名。
- source只取当前未revoked、active generation与private published attempt/immutable publication asset一致、canonical asset可见且完整双provider seals的记录。PG验证UTF8 manifest SHA256、scope/contentVersion、manifest chunk数组与private chunk行数、chunkIndex/manifest摘要链及单文档embedding身份；不能使用catalog的 `metadata.chunks` 计算任何容量。任何eligible文档缺配对/损坏/模型不一致都拒绝整个snapshot，不静默跳过；空库明确422。
- 当前active config在PG核对revision、configDigest、indexFingerprint和config JSON，embedding revision非NULL且与全部source一致（model仅按既有规则归一化末尾:latest）；Node每request/claim/renew重新 resolveKnowledgeConfig + assertKnowledgeConfigModelPolicy。SQL不能证明实例模型env，二者缺一失败关闭。
- capture及claim/renew必须在Read Committed，以**exclusive config fence为首锁**，再按documentId读/锁相关heads，构造完整source fingerprint；禁止TS先取得shared config fence后在SQL升级。指纹包括完整当前eligible成员集合与head generation/revision/revoked、asset revision/可见性/完整canonical metadata digest、sealed source manifest和当前config身份，新增/撤回/reenable/metadata/source/config任一漂移均阻断claim/renew。先执行source/hash预算检查再进入building，不“更新state然后抛错”依赖会被回滚的失效标记。
- 当前未激活，故不改T07 wrappers、不伪造全局visibility epoch；沿用各受支持writer既有config fence来稳定capture，后续每次控制重算完整指纹。非协作式管理员DML仍属可信operator边界。未来activation必须追加迁移解决corpus/doc全局锁序与当前墓碑epoch，不能以本片租约替代。

## 稳定hash、摘要与预算

shard算法精确复用 `index-generation.ts`：`SHA256(UTF8('index-layout/shard/v1') || 0x00 || UTF8(documentId)).readUInt32BE(0) % 8`。PG使用bytea拼接 `convert_to(prefix,'UTF8') || decode('00','hex') || convert_to(documentId,'UTF8')`，不能用text chr(0)。首4字节以bigint按16777216/65536/256/1加权，防有符号溢出；ASCII、中文、emoji、边界ID建立SQL/TS固定向量测试。原型WeakSet/Map不作为authority。

新production snapshot摘要不复用JSON.stringify/jsonb::text的隐式字节约定。成员排序使用UTF8字节序（PG COLLATE "C"、TS Buffer.compare）；定义固定字段顺序的length-prefixed UTF8 frame：每字段前4-byte big-endian byteLength，值均canonical decimal/UUID/lowercase SHA文本，外加版本前缀与memberCount；Member身份字段顺序按上表排列。memberDigest与8项shard摘要由相同frame计算并SQL/TS交叉核对。layoutDigest绑定profile/hash/embedding/config/成员分布；snapshotDigest还绑定sourceFingerprint及全部预算值。sourceFingerprint的canonicalMetadataDigest由PG对metadata::text计算，TS只接收并绑定该opaque摘要，不重造PG JSON序列化规则。

初片固定 admission budgets：每文档raw source≤50MiB、manifest≤256KiB、canonical metadata≤64KiB；全快照raw source≤8GiB、canonical metadata≤32MiB、private prepared chunk payload≤2GiB、manifest≤64MiB、摘要DTO≤1MiB；1000docs/100k chunks/768维、每shard≤13500 chunks。计数/bytes均PG在private source上核对，只返回摘要；这组限制是本部署profile的明确准入上限，13500不是任意hash分布天然保证。越界在dispatch前422，不截断；未来真实向量/保留历史/RSS与流式构建仍由T08-3/5验收，不能据此宣称已有规模备份能力。

## 错误、ownership 与测试gate

`22023→CORPUS_BUILD_INVALID/400`；`P0002→NOT_FOUND/404`（scope不可见统一）；`P0001→CONFLICT/409`（UUID/lease/fence/state）；`P0038→SOURCE_CHANGED/409`；`P0039→CONFIG_CHANGED/409`（含active配置缺失/未锁定revision）；`54000→CAPACITY_EXCEEDED/422`；`42501→FORBIDDEN/403`；其他/传输→UNAVAILABLE或提交结果UNKNOWN/503，携原requestId仅供私有调用者核对。readMembers absent request返回404，不能与空末页混淆。未知提交按原scope/request read；不得生成新request/token宣称重试成功。

SQL worker拥有0038及SQL真实PGoracle，TS worker拥有 `corpus-build-store.ts/.test.mjs`（及共享纯hash/frame测试模块）；root拥有migrate grants/capability/readiness/schema baseline与最终集成，三方按本合同对接。真实PG覆盖完整manifest验证、不可信catalog数量、同UUID幂等/冲突/并发claim、source新增/撤回/metadata/config漂移、DBclock过期续租拒绝与新fence reclaim、旧token拒绝、掉ACK回查、scope404、private/app/PUBLIC拒权和CHECK无法激活。TS先红后绿验证DTO闭合/预算/数字/string/token/error投影及每次policy/config复核。新protocol未dispatch provider，显式reclaim只替换该本地租约；TTL绝不成为drain/GC证明。未来首个provider mutation必须新attempt+新resource identity，并以追加迁移显式开放；本片store应硬拒activation/provider methods。

通过上述窄测、真实PG、独立DB/安全/TS/code review及完整门禁后才进入T08-3。0038沿用既定文件名；后续若追加activation迁移，先统一后延T13原预留0039，不抢占编号、不写Quota、不回写已应用checksum。


## 实现冻结补充：wire frame v1

Member增加canonical `assetId`（UUID），assetRevision沿用xmin十进制文本。固定Member字段序为：documentId,documentGeneration,headRevision,assetId,assetRevision,contentVersion,manifestDigest,canonicalMetadataDigest,chunkCount,shardId,sourceBytes,metadataBytes,preparedPayloadBytes,manifestBytes。

`F(values)`为依次拼接每个UTF8文本的u32-big-endian字节长度及其字节；`H(values)='sha256:'+hex(SHA256(F(values)))`。所有数字先变canonical decimal文本；无NULL Member字段。成员按documentId UTF8字节升序。精确摘要如下：

- memberDigest = H(['corpus-build/members/v1',documentCount,...依序展开全部Member字段])。
- sourceFingerprint = H(['corpus-build/source/v1',tenantId,corpusId,configHeadVersion,configRevision,configDigest,indexFingerprint,memberDigest])。
- layoutDigest = H(['corpus-build/layout/v1',hashProfile,'8',embedding.provider,embedding.model,embedding.revision,embedding.dimension,embedding.indexSchema,indexFingerprint,memberDigest,...按shardId0到7展开每项shardId/documentCount/chunkCount])。
- snapshotDigest = H(['corpus-build/snapshot/v1',tenantId,corpusId,configHeadVersion,configRevision,configDigest,indexFingerprint,memberDigest,sourceFingerprint,layoutDigest,documentCount,chunkCount,sourceBytes,metadataBytes,preparedPayloadBytes,manifestBytes])。

2026-11-11 检查点：0038、协议/store、最小角色授权和 readiness 已实现；独立 code/TS/security/DB 复审通过。首次曾因并行编辑12文件保留组合门禁待项；本次续接完成稳定验收：3483pass/96skip/0fail/0cancel，tsc/lint/build/postbuild各退出0，1470关键源文件门禁前后相同，38迁移及私有产物边界审计通过。稳定版本的实库构建/千文档目录/HTTP又完成3/3回归。本首片退出条件已完成，继续共享分片尝试/资源意图流水，在线仍不激活。见[验收记录](../reports/2026-11-11-rag-corpus-build-foundation.md)。

本片layoutDigest为保守的完整计划身份，不把它等同于未来物理分片复用digest；T08-3仍按prepared manifest/doc generation/profile证明未变分片可复用，不能只因header revision变化强制全量重建。预算bytes采用UTF8 manifest/metadata及各private chunk payload::text未压缩字节总量；sourceBytes为raw source长度。摘要计算不依赖JS/PG JSON文本一致，metadataDigest由PG产生并被Node视为opaque SHA。
