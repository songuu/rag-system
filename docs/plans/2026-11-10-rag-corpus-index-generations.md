---
type: implementation-plan
status: backup-pins-locally-verified
created: 2026-11-10
scope: T08-production-corpus-index-generations
depends_on: T07-http-reenable-reference-proof
implementation_complete: false
---

# T08：分页目录与生产共享分片代际

T07 完成本地 HTTP 授权、重新启用、引用证明和完整门禁后进入此计划。0037分页、0038私有快照/租约、0039分片意图、0040有界feed/物理协议、0041持久owner journal/批次dispatch、0042可信双seal/writer drainage、0043私有root/resource CAS与共享reader/pin、0044当前墓碑与有界canonical候选点查、0045精确canonical metadata前过滤、0046只读八分片查询/Ask/search/eval接入及0047根感知备份清单/pin和v1覆盖拒绝均已完整验收，接续T08-5b流式物理归档及隔离恢复。在线共享布局仍未激活，T08a 的 productionCapable:false 原型仍不是生产 authority。下表为开始实施前的核查基线；当前进展以文末检查点为准。

## 1. 当前事实与可复用边界

| 已核对的代码 | 当前事实 | T08 必须改变的部分 |
| --- | --- | --- |
| `src/lib/documents/index-generation.ts` 的 createIndexGenerationPlan/buildIndexGenerationFilters | 已冻结版本化 SHA256 文档 hash、8 分片、prepared manifestDigest 参与复用；每个物理分片保留自己的 generation | 计划仅本进程 WeakSet/Map 发行，没有持久 CAS、授权或 seal；不能直接作为生产 authority |
| `src/lib/documents/document-catalog.ts` 的 listDocumentCatalog | active 分支先 readPublicationView，再 slice(limit) | 不是数据库分页，仍加载全部 descriptor，受 128 文档/4096 块上限约束；查询 limit 不能解决它 |
| `src/lib/documents/publication-view.ts` 的 readPublicationView/assertPublicationViewCurrent/readPublicationChunk | 发行冻结的逐文档 view，校验完整 manifest/chunk 白名单及双 seal，结束前重读整个 view | 大库 query 不能再全量加载十万 descriptor；候选必须改为有界点查证明，不能去掉校验 |
| `src/lib/documents/publication-retrieval.ts` | 每文档 Milvus、ES 元数据前后 fence，metadata/fileType 由授权 chunk-ID 子集裁剪，reader pin 覆盖 provider 工作 | 改为最多 8 对资源扇出，保持前置 metadata 裁剪、当前墓碑、最终 freshness 和候选来源验证 |
| `publication-runtime-publisher.ts` / `publication-trusted-service.ts` | 当前协议针对单个 asset、最多 1000 个 chunk，私有 writer、完整回读和可信双 seal 后发布 | 生产共享分片是多文档资源，不能仅放大当前 ids 数组或复用逐文档 seal 的身份字段 |
| `db/postgres/migrations/0035_publication_resource_references.sql` | 通用 corpus root 可绑定最多 16 个物理资源；共享资源按 provider/backend UUID/physical ID 去重，保留根和 unknown pin 不自动过期 | reader admission 仍按 document root/head/seal 校验，backup admission 仍要求 document provider seal；存在通用根不代表两个入口已支持 corpus roots |
| `scripts/lib/rag-backup-indices.mjs` | 枚举逐文档 attempt/seal，完整回读；限制 100000 行、256 MiB 整体 JSON | 100000×768 的 float32 向量本体已 307.2 MB；两次全量重建且不复用时，两个根需保留 200000 物理行（增量共享按 physical ID 去重）。仅改枚举或调大数组上限不足以支持此布局 |
| `scripts/publication-reconcile.mjs` 的 reconcilePublicationScope/reconcileSandbox | 逐文档、128 文档上限，独立观测，不签发新 seal 或修复 head | 新增 corpus root/resource-vector/文档成员差异核对；旧观察不能伪装成新布局迁移成功 |

基准证据见[冻结报告](../reports/2026-11-10-rag-index-layout-prototype.md)与[原始数据](../reports/data/2026-11-10-t08a-index-layout-benchmark.json)。1000 文档/100000 块/768 维、最大分片 13500 块是该合成分布的实测结果；13500 不是任意文档分布的上界。单篇更新重写 12300 块、约 9.66 秒是 index-only 结构基准，不是从 202 开始的入库时效。

## 2. 冻结决策与不变量

1. 采用 8 个不可变分片，稳定 hash 的版本、embedding 提供方/模型/修订/维度/schema、词法 profile、实际索引参数和 prepared manifests 共同构成 layout identity。初版不动态 reshard；超出实测最大分片、单分片 bytes 或总容量预算时在任何 provider mutation 前返回明确容量错误，进入另行验收的重分片计划，禁止静默换 hash。
2. 分离 documentGeneration、corpusGeneration、physicalGeneration。未变化分片复用自己的物理 generation；共享根切换不改未变化原件版本或 citation 身份。row schema/profile 显式存储两层身份，不能让 publication_generation 一个字段同时承担两种意义。
3. PostgreSQL 是唯一可见性 authority。一次 CAS 切换整个资源向量和成员快照，不能分别切 Milvus 与 ES alias。部分 seal、租约失效、配置变化或未知提交均不激活；保留原根供核对。
4. 撤回优先：T07 head/墓碑提交即增加 corpus visibility epoch。查询旧共享资源时仍叠加当前墓碑和权限；重新启用继续保持隐藏，直到 fresh document generation 纳入新根并完成 CAS。清除 disabled 标志不能使旧根内的旧文档 generation 复活。
5. 当前 corpus authority 选择唯一 layout mode；切换时不混用逐文档 dense 与共享 lexical。旧路径继续服务或新根完整服务，未知状态失败关闭，不静默退回 scope 更宽的旧检索。
6. 旧根默认 retained。多根复用分片由 0035 资源多对多关系保护；根 retired/released、reader/backup/publisher pin 和 writer drainage 都通过后才可请求私有 GC fence。本计划不引入物理删除许可，T07/G3 的许可边界保留。

## 3. 目标数据流与持久协议

```mermaid
flowchart LR
  A[持久原件与准备任务] --> B[当前 ACL / config / lifecycle 复核]
  B --> C[固定成员快照与 8 分片计划]
  C --> D[只构建变化分片]
  D --> E[双后端完整 seal]
  E --> F[PG 原子 CAS 根与成员]
  F --> G[发行小型 root view]
  G --> H[资源 pin 与 8 对扇出]
  H --> I[候选点查 / 当前墓碑 / 最终 epoch]
  F --> J[旧根 retained 与共享资源引用]
```

建议新增 `corpus-publication-store.ts`、`corpus-publication-view.ts`、`corpus-publication-retrieval.ts` 与明确的新 provider row/profile；复用现有 owner session、grant journal、无重试 writer、独立 seal verifier、并行 settle 和 pin 生命周期。不要使原型的 namespaceLeases Map 承担跨进程状态。

拟议数据模型：

| 关系 | 核心约束与用途 |
| --- | --- |
| corpus_publication_heads | PK(tenant,corpus)；layout mode/version、head revision、visibility epoch、active root、当前 build epoch。root CAS 的唯一入口 |
| corpus_publication_generations | corpus generation 与 request/operation UUID 唯一；expected head/config/visibility、layout digest、成员 digest、资源向量 digest、租约 fencing、状态和不可变接受回执 |
| corpus_publication_members | PK(root,documentId)；document generation/revision、prepared manifestDigest、asset revision、chunkCount、shardId。最多 1000 个成员，由 worker 分页读取；在线 query 不读其全部 chunk |
| corpus_publication_shards | PK(root,shardId)；物理 generation、双 backend resource ID/名称、rowCount/bytes、完整 manifest/evidence digest、是否复用。非空分片最多 8 对资源，空 corpus 用显式 empty-root 状态而非假 seal |
| corpus_publication_provider_seals / build intents | 固定 profile 的单分片双 seal、owner/config/lease binding；私有不可变记录，未知 mutation 可按 operation 核对。不能用客户端提供的计数或摘要签发 |

表名以落地时迁移审查为准；0035 的 backend/resource/root/member/pin 表继续承担物理引用，不复制一套 GC 计数。新增读 pin 函数从 server-issued corpus view 的 root revision/vector digest 解析资源，持资源锁后复核 head/visibility epoch；不让 HTTP 直接提交任意资源向量。

锁序延续配置 fence → 当前提交者 ACL → corpus head → 按 documentId 排序的相关文档 head → 按 provider/backend/physical ID 排序的资源。单文档撤回与共享切换须采用同一顺序；需调整旧 wrapper 时用追加迁移替换函数，不能在持有 document head 后倒序等待 corpus head。所有 reader/GC admission 采用 Read Committed；pin 表不因备份固定快照而被 SHARE 锁阻塞。

## 4. 第一片可交付：真正的分页管理目录

这是可以独立上线、不会提前启用共享检索的首片，优先实现并验收后再写共享 publisher。

- 新增 `publication-catalog.ts` / `.test.mjs`、真实 PG 集成测试与受限 `rag_read_publication_catalog_page(...)`。从 canonical asset/head 的有界摘要投影读取，不调用 readPublicationView、不读取 chunk 表、不构造 provider client、不调用模型。
- 默认 pageSize=50，上限 200；固定按不可变 asset UUID keyset 排序，取 limit+1 判断 hasMore，不使用 OFFSET。cursor 是严格有界版本化 DTO，绑定当前服务端 scope/trust/filter 与最后 UUID；cursor 不是授权凭据，tenant/corpus/actor/trust 永远来自现有安全上下文。
- `GET /api/documents` 增加 page 信息，保留既有 documents 投影；scope/CSRF/read 权限沿用现有入口。query 可见模式保持当前 active/trust 规则；若提供 includeInactive 管理模式，必须显式要求现有 ingest 管理能力，不能扩大 viewer 的目录可见范围。
- 每页重新鉴权，跨 scope cursor 统一拒绝。live 目录不宣称强一致导出：并发新增/删除可改变集合；稳定排序字段不随更新改变，避免 OFFSET 漂移和重复。强一致全量导出以后走独立 snapshot job。
- 当前 summary 从 documents 数组聚合，是整库含义的不可靠替代；API 标注 summaryScope=page，现有 `DocumentManagementWorkspace.tsx` 同片接入分页/“当前页”提示。全库摘要如需保留，使用独立、同 scope、仅摘要列的聚合，不读 chunk 或 provider，不把页内计数标成总量。
- SQL 返回 name/type/byteSize/chunkCount/trust/head/lifecycle/status 等白名单摘要，禁止回传 raw metadata、模型凭据、原件或完整 manifests。chunkCount 使用与 prepared manifest 绑定的既有摘要；缺失摘要显示 unknown，不现场扫描十万 chunks 伪装为廉价分页。provider ready 仍表示封印投影，不能声称刚完成在线 readback。
- runtime/readiness、app 最小 EXEC、保护表和完整迁移打包同步更新；旧未分页调用不能仍经全量 view 后 slice。此片不移除 query 的 128/4096 安全上限，直到新 corpus view 验收完成。

首片退出条件：1000 个已准备文档可完整分页且无重复，首次/末页/空页/非法 cursor/中途权限撤销/并发增删有契约；超过 128 个文档的目录正常而检索旧上限仍明确保留。SQL 角色拒权与 EXPLAIN 验证 scope+UUID 索引访问；证明目录请求没有 chunk SELECT、provider RPC 或模型调用。相关 unit、HTTP/PG、类型/lint、完整测试和生产 build/postbuild 全通过。

## 5. 后续实施顺序与文件责任

| 顺序 | 交付与依赖 | 主要实现位置 | 必须先写的失败测试 |
| --- | --- | --- | --- |
| T08-1 | 上述 keyset 分页目录；依赖当前0036 | catalog/store、GET route/client 与新0037 | 129/1000文档、不读chunk、scope/角色/cursor、summary语义 |
| T08-2 | 两层 generation、持久计划/租约、成员快照、完整资源向量的 private CAS；查询尚不启用 | 新 corpus store/view schema、索引计划纯函数；新0038 | 进程重启/双worker、重复UUID、prepared recipe变更、配置/ACL/epoch变化、空库 |
| T08-3 | 变化分片多文档构建与可信 seal；未变分片只验证并复用 | 新 corpus publisher/adapters；复用 runtime owner/grant/readback | 1000块以上分片、最大13500实测fixture、缺块/额外块/重复ID、未Finished、scope/模型/原件版本混入、超时迟到RPC |
| T08-4 | 当前墓碑驱动的原子根切换和 bounded candidate point-read；真实8分片检索 | corpus view/retrieval、PG candidate reader、Milvus/ES新profile；Ask/search/eval共用adapter | 双后端跨根、旧view、撤回/重新启用/回滚竞态、未知候选ID、默认metadata过滤在召回前生效 |
| T08-5 | 根感知 reader/backup/publisher pin、共享清理证明、reconcile与隔离迁移/恢复 | 追加reference协议、backup v2、reconcile/migration脚本 | 两根共用7分片时仅备份9对、旧根仍被pin、未知writer、掉ACK、restore新physicalID与quarantine |
| T08-6 | 迁移dry-run→shadow完整核对→显式CAS切换；恢复/回滚与规模验收 | operator脚本、部署/运行手册、reports | 每个mutation前留durable intent，切换前后杀进程与失联，rollback仍服从当前墓碑 |

在线激活依赖 T08-2～5 全部通过；不能按表顺序在 T08-4 完成时提前发布共享模式。开发可并行写不相交模块，但共享 SQL/权限 profile/readiness 由单一 owner 串行集成。

## 6. 查询、封印与回滚的具体契约

小型 corpus view 只携带授权 scope、layout/config 身份、root/head/visibility epoch、最多 8 对资源和 tombstone 过滤快照，不携带全部 chunk-ID 白名单。最多 1000 个逻辑文档级拒绝条件的大小仍有显式字节预算；Milvus2.5.10 保留实际回归过的逐项绑定 != 形式，不能未经验证换成模板 NOT-IN。filter 溢出先失败或安排 compact，不截断墓碑。

共享资源的每行携带 tenant/corpus、documentId/documentGeneration、physicalGeneration、documentVersion、prepared manifest/chunk 身份、trust、source/fileType/page 和已声明的 metadata 投影；当前自定义 metadata/default 条件仍在 provider 召回前编译执行。query 之后最多按有界 candidateK/最终证据数量点查 PG canonical chunk 与 root membership，验证内容/metadata/descriptor 摘要和当前 head，而非信任 provider payload。默认候选/扇出预算沿用策略控制；补召回有次数/总 deadline，不能遇到过期候选后无限放大 topK。

构建按页/批处理，外部写入重试与身份复用沿用当前禁止规则。完整 seal 验证全部计划 rows/ids/摘要、双后端具体身份、row count、Milvus真实索引参数与 Finished/loaded 证明、ES write block/PIT；有界分批回读仍必须覆盖全部行，抽样/count/负载完成不是 seal。共享 canonical payload 使用独立 profile，逐文档旧 seal 不可重标为共享 seal。

CAS 前重查 submitted ACL、active config/layout、build lease、所有受影响文档 head 与 visibility epoch；复用资源须仍 immutable/sealed/live 且没有 GC fence。单事务登记新 corpus root/vector、提交新成员文档 generation、切 active root，并把旧根 retained。root CAS 丢ACK只查原 request/operation，不生成新UUID重试；任何 provider未知结果保留 intent/unknown保护。

回滚是新的受审核 CAS 意图，引用旧 sealed root 的不可变资源；它必须叠加当前墓碑和ACL，不能回退当前撤回/删除/reenable epoch。旧根包含的 document generation 若已不再允许读取，拒绝该成员或重建，不能把旧 manifest 换成新文档身份。

## 7. 备份恢复与激活前置

现 T14a 的 256 MiB 单 JSON/100000 行上限不适用于目标规模和保留历史，禁止仅扩大常量后依赖整份内存对象。T08-5 提供版本化备份格式：按唯一 physical ID 枚举 active+retained roots，分资源/分批加密归档，显式总 rows/bytes、单片和单文件预算及流式摘要；向量编码必须精确保留实际后端数值，metadata/manifests 保持 canonical identity。新格式与旧格式解析严格区分。

验收至少覆盖100000当前行+一次增量共享根和两次完整根，记录实际唯一行数、归档bytes、峰值RSS与恢复耗时，预算以实测冻结；超限明确失败，不丢历史、不按TTL自动释放引用。读取前提交覆盖所有唯一物理资源的backup pin，完整认证/落盘后才释放；固定PG快照仍不阻塞运营pin。

恢复到新owner-only库和新物理资源，完整恢复成员/root/ACL/原件/历史，再核验seal绑定、共享去重和逐行摘要。原registry/backend UUID和旧证据只能作为历史，目标激活前需重新绑定authority/physical IDs与可信封印；保持quarantine，不修改旧seal或悄悄重授权。完成真实隔离恢复前不允许G2/G3共享布局激活。

## 8. 迁移编号、门禁与验收解释

当前已使用0033～0036（T07）；不要修改它们的已应用内容。本计划建议拆成两份新迁移：

- **0037_publication_catalog.sql**：分页摘要函数/所需索引/最小授权协议，供首片独立交付。原主计划预留的0037_corpus_index_generations.sql尚未创建，须由单一schema owner同步改名预留。
- **0038_corpus_index_generations.sql**：共享root/member/build/seal/CAS及根感知reader协议；只有本地协议冻结后应用。如果0038已经被任何环境应用，后续修复继续新增0039+，不得回写其checksum。
- **0039_corpus_shard_intents.sql**：承接0038的fenced build，保存不可变分片尝试和拟议provider资源身份，不发RPC、不注册root/resource/seal。精确接口见[冻结合同](2026-11-11-rag-corpus-shard-intents.md)。
- **0040_corpus_prepared_feed.sql**：私有有界来源端口、header freshness及live-head索引；独立物理行与增量manifest协议见[冻结合同](2026-11-11-rag-corpus-prepared-feed.md)。不调用provider或授权root激活。
- **0041_corpus_provider_dispatch.sql**：独立owner/session、持久命令/ACK/unknown、actual resource/publisher pin与GC provenance；真实PG签发的一次性许可及多批次writer见[冻结合同](2026-11-11-rag-corpus-owner-dispatch.md)。不签发可信seal或激活root。
- **0042_corpus_trusted_seals.sql**：独立coordinator、新凭据lineage、受控writer排空与独立预算回读，原子双seal绑定journal revision/resource epoch；见[冻结合同](2026-11-11-rag-corpus-trusted-seals.md)。无root激活或pin释放。
- **0043_corpus_root_cas.sql**：实施私有候选root、全资源epoch向量prepare/commit CAS、共享reader/pin与visibility/旧入口保护；见[冻结合同](2026-11-11-rag-corpus-root-cas.md)。线上共享查询及backup v2仍为后续gate。
- **0044_corpus_candidate_read.sql**：独立五入口candidate reader、当前墓碑view、整向量secret pin与有界canonical候选投影；见[冻结合同](2026-11-11-rag-corpus-candidate-read.md)。不切线上shared检索。
- **0045_corpus_metadata_prefilter.sql**：canonical prepared文档metadata有界完整投影、独立六入口filtered reader及精确文档/page前过滤mask；见[合同](2026-11-11-rag-corpus-metadata-prefilter.md)。完整共享召回及公开消费者在T08-4b2接续。
- **0046_corpus_query_resources.sql**：原始可信 provider binding/schema 的有界只读证明及独立七入口 query reader；共享八分片召回与消费者本地完整验收见[合同](2026-11-20-rag-corpus-query.md)。
- **0047_corpus_backup_pins.sql**：T08-5a 的根感知冻结资源清单与 managed backup pin，修复 v1 覆盖拒绝；[合同](2026-11-20-rag-corpus-backup-pins.md)已完成本地完整验收，不等于共享物理 backup v2 已可用。
- **T13 usage_quotas** 当前预留 **0048_usage_quotas.sql**；如T08再增加迁移，则在实际落盘前统一检查目录/ledger并同步后延。此处不创建quota迁移，不抢占其他任务已存在编号。

每片遵循测试先红后绿，执行精确范围单测/真实PG及角色oracle；安全、数据库和TS/代码独立复审后，串行执行完整 pnpm test、tsc、ESLint和build/postbuild，核对完整迁移bundle及无私有文件泄漏，保留latest next-env生成路径之外的共享修改。真实provider演练使用独立命名空间、durable资源清单和identity核验清理，未知资源不盲删。

最终AC-08须在冻结商业profile上，以1000文档/100000块/768维、10%已撤回、10并发持续30分钟验证失败率≤1%、检索P95≤2秒、端到端P95≤15秒，冷启动单列；必须包含query embedding/rerank，不能用T08a合成向量短时指标代替。AC-14还要求50MB上限、10MB非扫描PDF从202到可检索P95≤10分钟、全量导入≤8小时，属于包含模型和完整seal的端到端证据；OCR另报。未取得真实数据/冻结模型出口及人工金标的项目按T12/T12a记录未知，不用fixture宣布商用质量通过。

本轮退出状态：T08代码核查和实施准备完成；下一动作是T08-1分页目录。共享production publisher、root切换、备份v2和规模验收均未完成。


2026-11-10 T08-1开始实现：0037摘要keyset函数与私有identity guard、严格scope游标、分页HTTP与nullable摘要、现有管理页当前页导航及并发请求防护。共享0038协议须等首片完整门禁通过后推进。


2026-11-11 T08-1完整验收通过：3412pass/95环境skip/0fail/0cancel，实PG冷统计1000文档、实际HTTP/OIDC、生产artifact浏览器3轮、类型/lint/build/postbuild均通过。见[验收报告](../reports/2026-11-11-rag-publication-catalog-pagination.md)。现在推进[0038私有构建快照与租约首片](2026-11-11-rag-corpus-build-foundation.md)，在线layout仍不切换。

2026-11-11 T08-2首片代码与独立验证已完成：不可变成员快照、稳定8分片摘要、prepared配置历史绑定、DBclock租约/fence、提交unknown回查、独立LOGIN最小权限和schema0038已落地。真实PG构建/目录/HTTP组合3/3通过，独立复审无遗留阻断，最新完整测试3479pass/96skip/0fail/0cancel及tsc/lint/build/postbuild各退出0；产物38迁移与源码一致、private/raw均0。本片受保护源码稳定，但整项目门禁期间12文件被其他任务编辑，用户确认仍有并行编辑，因此退出门禁尚未关闭。待稳定版本复验后，再继续T08-2剩余的资源身份/向量CAS准备和T08-3；当前没有共享provider写入、可信seal、在线根激活或规模SLO结论。见[当前记录](../reports/2026-11-11-rag-corpus-build-foundation.md)。

2026-11-11 续接完成上述待项：稳定全量3483pass/96skip/0fail/0cancel，tsc/lint/build/postbuild均过，1470关键源码/配置门禁前后一致；38迁移及private/raw产物审计通过，当前稳定版本实库三项组合又完成3/3。0038首片退出门禁关闭，接着实施fenced shard-attempt/resource-intent ledger，固定每次尝试的物理代际和provider操作身份，仍不dispatch、不伪造registry/root/seal。旧reader/backup/publisher pin与writer fingerprint均仍有逐文档限制，必须在真实shared provider调用前扩展，不得只放大1000块上限冒充共享writer。

2026-11-11 0039窄片完成：持久分片尝试/资源意图、input/plan双摘要与数据库封存重算、过期/重认领/掉ACK历史回查、8协议和14 helper权限隔离均已验收。最终3500pass/98skip/0fail/0cancel及tsc/lint/build/postbuild全过，1476关键文件前后一致；真实PG四项组合4/4与四表带数据的metadata恢复/故障清理4/4通过，39迁移与构建匹配、private/raw均0。详见[0039验收记录](../reports/2026-11-11-rag-corpus-shard-intents.md)。当前只分配拟议身份，真实backend/resource IDs仍NULL；下一片为fenced source feed和独立physical row/manifest，不跳过owner/dispatch journal、真实双seal、资源向量CAS、当前墓碑/候选点查与根感知备份v2。

2026-11-11 0040窄片完成：有界prepared feed、全成员header freshness、独立物理行/流式manifest与9入口/15 helper隔离验收通过。稳定完整3542pass/99skip/0fail/0cancel，tsc/lint/build/postbuild全过，1490关键文件前后一致；真实PG旧矩阵8/8、新feed组合与清理故障5/5，40迁移逐字节匹配、133manifest及private/operator/raw边界通过。13500行逐行协议验收通过，页大小1/64真实Node管线生成同一manifest，未执行外部provider写入或模型RPC。见[0040验收记录](../reports/2026-11-11-rag-corpus-prepared-feed.md)。下一片进入持久owner journal和多批次provider writer/unknown核对；在可信双seal、root/pin/CAS与备份v2完成前，线上shared布局继续未激活，T08整体保持in-progress。

2026-11-11 0041窄片完成：持久owner/session journal、连续来源批次摘要、真实PG签发许可、独立Milvus/ES多批次SDK、unknown/late ACK、shared publisher pin与有界GC provenance均已验收。稳定完整3588pass/101skip/0fail/0cancel，tsc/lint/build/postbuild全过；1508关键文件在实际SDK与完整门禁间一致，41迁移逐字节匹配、133manifest及private/operator/raw边界通过。真实PG/隔离恢复矩阵15/15，真实SDK两文档generation2/1共1200行/每provider，多批次、完整有界回读、write-block、掉ACK/partial不重发及身份清理1/1通过；七表/14函数及索引/pin恢复保留。见[0041验收记录](../reports/2026-11-11-rag-corpus-owner-dispatch.md)。下一片实施可信双seal与writer drainage；生产backend/credential证据不由匿名本地演练替代。root/CAS、shared查询、墓碑候选点查与备份v2仍待完成，T08整体保持in-progress。

2026-11-11 0042窄片完成：新请求的可信凭据lineage、独立2入口coordinator、真实writer fence与独立Strong/PIT预算回读、原子双seal、unknown永久隔离和metadata commit ACK历史核对均已验收。稳定完整3625pass/103skip/0fail/0cancel，tsc/lint/build/postbuild全过；1490关键源码/配置在认证SDK及完整门禁间一致，42迁移逐字节匹配、133manifest/private/operator/raw均0。实际认证Milvus/ES各1200行、两文档generation2/1，故障及清理1/1通过；实库/隔离恢复矩阵16/16，10表/24函数及索引/pin/epoch保留。见[0042验收记录](../reports/2026-11-11-rag-corpus-trusted-seals.md)。下一片为当前journal/resource epoch向量校验、root CAS与共享reader/pin，随后当前墓碑/候选点查及根感知备份v2；线上document布局及硬false保持，T08整体继续in-progress。

2026-11-11开始0043 root/resource CAS与共享reader/pin：独立publisher/reader各4入口，先补最小权限与readiness红绿；SQL/TS分别实现，真实PG/SDK组合及完整门禁尚待完成。T08整体继续in-progress，未跳过后续候选墓碑/点查及backup v2。

2026-11-11 0043本地完整验收完成：整向量prepare/commit CAS、当前父根增量复用、post-registration epoch、共享secret pin/unknown及旧入口保护已落地；旧publisher新增6表误授raw/column权限拒绝的16场景先红后绿，独立DB/TS/code/security复审无遗留阻断。真实PG/清理矩阵23/23、16表/57函数隔离恢复通过；认证SDK两文档generation2/1各后端1200行、root generation2复用和17项断言1/1通过。暂停并行编辑后，同一1519文件快照完整3694pass/110skip/0fail/0cancel及tsc/lint/build/postbuild全过，43迁移匹配、133manifest/private/operator/raw审计通过，finalAccepted:true。见[0043验收记录](../reports/2026-11-11-rag-corpus-root-cas.md)。下一片为当前墓碑与有界候选点查，之后backup v2；线上仍document、物理删除未授权，T08整体in-progress。

2026-11-11 开始T08-4a/0044私有当前墓碑与有界候选点查：独立五入口reader与新pin表，逐成员header失配只隐藏该成员，完整ACL/config/root/snapshot/history/resource仍失败关闭；TS从canonical投影重建物理摘要。已建立SQL与角色红灯，物理工厂TDD实施中，完整验收尚未开始。后续真实八分片召回、metadata前过滤及Ask接入留T08-4b，backup v2留T08-5；线上仍document。合同见[0044计划](2026-11-11-rag-corpus-candidate-read.md)。

2026-11-11 T08-4a/0044本地完整验收完成：当前墓碑只隐藏失配成员，最多64候选按canonical完整PK/双seal/source proof点查，TS以root实际physical generation重建rowDigest；独立五入口reader、secret pin/unknown及旧入口保护均通过DB/TS/security/code复审。真实PG/清理矩阵27/27、17张非空私有表/66函数与墓碑pin历史恢复通过；认证SDK各后端1200行、撤回后600行、真实ANN/结构过滤/canonical核对与32项断言1/1通过。稳定1534文件快照完整3736pass/114环境skip/0fail/0cancel，tsc/lint/build/postbuild全过；44迁移匹配、133manifest/private/operator/raw审计通过，finalAccepted:true。见[0044验收记录](../reports/2026-11-11-rag-corpus-candidate-read.md)。修正既有崩溃恢复测试单次GC预算假设，生产GC默认不变；没有回退并行Ask改动。下一片T08-4b处理只读backend凭据、八分片召回、metadata前过滤和Ask/search/eval共用adapter，然后T08-5物理backup v2；线上仍document、物理删除未授权，T08整体in-progress。

2026-11-20 T08-4b1/0045本地完整验收完成：新增单一有界canonical metadata入口及独立六入口filtered reader，旧candidate五入口不增权；日期等价、null/missing、page交集、空mask零RPC及完整字节预算保持。独立DB/TS/security/code复审无遗留阻断；真实PG/清理矩阵30/30、17张非空表/67函数/七角色quarantine恢复通过，认证双后端十组metadata差分及原root/墓碑/canonical组合42项断言1/1通过。暂停Confluence/切分并行编辑后，同一1549文件当前版本完整3782pass/117环境skip/0fail/0cancel及tsc/lint/build/postbuild通过，45迁移逐字节匹配、133manifest/private/operator/raw审计通过，finalAccepted:true。见[0045验收记录](../reports/2026-11-11-rag-corpus-metadata-prefilter.md)。T13预留0046；下一片T08-4b2为生产只读凭据、完整八分片召回预算与Ask/search/eval共用adapter，随后T08-5物理backup v2。线上仍document、物理删除未授权，T08整体in-progress。

2026-11-20 T08-4b2/0046本地完整验收完成：独立七入口PG reader、真实backend自身只读权限核对、八分片有界dense/全局DFS、canonical候选与前过滤、Ask/search/eval/引用共用adapter均已接通。长期reader兼容可信增量seal，七片复用/一片重建、精确凭据切换、逻辑引用与撤回均有实际SDK证据；独立DB/TS/security/code/Python门禁复审无未关闭问题。同一1587文件快照完整3883pass/119环境skip/0fail/0cancel及tsc/lint/build/postbuild通过，PG矩阵31/31、17非空表/68函数/八角色恢复、认证SDK1/1及37项断言、46迁移/133manifest/private/operator/raw审计全过，finalAccepted:true。一次自有Milvus初始化超时后同源码重建栈通过，失败与清理事实保留。见[0046合同](2026-11-20-rag-corpus-query.md)与[验收报告](../reports/2026-11-20-rag-corpus-query.md)。T13当前预留0047，下一片T08-5根感知物理backup v2；T08整体仍in-progress，线上document默认不变，仅当前OIDC owner的private-canary可显式启用，生产激活与物理删除仍false。

2026-11-20 T08-5a/0047本地完整验收完成：v1共享覆盖失败关闭、32根/512provider/2MiB冻结清单、完整active+retained去重pin与secret幂等回读、旧finish/reconcile隔离及unknown终态已落地。两个八片根七片复用只保护九对资源；历史epoch与当前身份分离，不过滤历史物理行。独立DB/TS/code/security/Python复审问题已关闭；修复旧授权委派链升级2BP01、非C数据库加锁顺序与scopeFK索引。同一1603文件快照完整3918pass/124环境skip/0fail/0cancel及类型/lint/build/postbuild通过；真实PG36/36、18非空表/78函数/九角色隔离恢复、既有认证SDK1/1及37兼容断言、47迁移/133manifest/private/operator/raw审计全过，finalAccepted:true。见[0047合同](2026-11-20-rag-corpus-backup-pins.md)与[验收报告](../reports/2026-11-20-rag-corpus-backup-pins.md)。T13当前预留0048；下一片5b为分批加密归档、实际后端数值和新physicalID隔离恢复，100000行及多保留根规模待验收。T08-5与T08整体仍in-progress，archiveComplete/生产激活/物理删除均false。
