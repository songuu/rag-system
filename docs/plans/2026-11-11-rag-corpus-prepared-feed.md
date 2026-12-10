---
type: implementation-plan
status: locally-verified
created: 2026-11-11
scope: T08-2c-bounded-prepared-feed-physical-protocol
implementation_complete: true
verification_complete: true
depends_on: T08-2b-private-shard-attempt-intents
---

# T08-2c：有界 prepared feed 与物理行/流式 manifest

本片承接已验收的0038快照/租约和0039分片意图，采用0040_corpus_prepared_feed.sql；T13预留后移0041。保留现有document布局和旧逻辑chunk/citation ID，新增物理代际独立协议。范围为私有来源端口、纯数据codec及增量manifest；provider dispatch、owner journal、可信seal、root CAS、shared查询和物理删除仍由后续阶段实施。

## 来源端口

`rag_read_corpus_prepared_feed(uuid,text,text,uuid,bigint,integer,integer,jsonb)`依次接受request、tenant、corpus、token、buildFence、shardId、limit、decodedCursor。使用固定pg_catalog search_path的私有SECURITY DEFINER函数，PUBLIC/app不可执行；独立operator仅新增此一个入口，不获原表SELECT/DML。内部`rag_assert_corpus_feed_headers(public.corpus_build_requests)`保持invoker且禁止直接授权。

结果closed：`{profile:'corpus-prepared-feed/v1',plan,embedding,shardId,rows,nextCursor}`；plan复用完整0039 receipt。每行closed：`{member,source,sourceCreatedAt,payload,sourceDescriptorDigest,logicalChunkId}`。member为完整0038 frozen member，payload沿用五字段prepared chunk。source仅包含不可变manifest中的originalName/sourceKind/documentMetadata，createdAt来自prepared asset。canonical document_assets.metadata为存储/生命周期封套，只以冻结摘要和xmin绑定，不扩散进索引字段。

每页1..64行（默认32），SQL最终JSON文本UTF8不超过1MiB，单prepared payload不超过256KiB。按documentId UTF8字节顺序和chunkIndex读取，逐成员PK范围扫描，不加载全库payload或OFFSET。字节预算截断不能丢弃下一行，单行无法容纳则54000。cursor闭合绑定profile、scope、request、fence、attempt、planDigest、shard、limit和最后documentId/chunkIndex；Node编码为严格canonical JSON/base64url，不含token，最大8KiB。

锁序为排他config fence→request FOR UPDATE→有界有序heads/canonical assets。legacy metadata writer未统一使用config fence，因此canonical asset使用FOR SHARE NOWAIT保护；锁竞争显式失败，不无限等待或宣称来源稳定。每页核对整个当前eligible成员集合，最多1000个active unrevoked head（第1001个拒绝），比较head代际/修订、asset身份/xmin、内容和manifest摘要并检测新增/缺失。已冻结且xmin未变的canonical metadata无需重新hash。claim/renew/prepare保留原全量来源校验。

验证当前building/token/fence、DBclock、sealed plan、配置和cursor后才读payload；返回前重查DBclock。逐页检查manifest原文SHA、descriptor条目和chunk连续性。此端口证明该次数据库读取的来源绑定，不签发外部写权限；后续dispatch/seal/CAS必须重新执行其规定的完整校验。

## 物理行与manifest

抽取单chunk decoder，旧全量asset validator调用同一校验。检查exact keys、canonical descriptor/metadata、严格Base64 roundtrip、Float32LE维度/有限数及各摘要；补充descriptor trust/source/page/offset结构校验。

物理行profile为corpus-physical-row/v1，分别保存documentGeneration（canonical bigint string）和physicalGeneration（UUIDv4），绑定scope、shard、内容/manifest/descriptor/metadata摘要及安全来源投影。逻辑ID复用createPublicationChunk；旧ID采用JS安全整数，超出安全范围明确拒绝，禁止精度丢失。rowDigest使用独立有界length framing覆盖全部行字段，不复用旧payloadDigest。行编码上限512KiB；不将原始chunk metadata任意spread进provider字段。

流式manifest由已解析plan、完整frozen members、embedding和shard初始化，先核对完整memberDigest及八项分片摘要。header绑定request/fence/attempt/plan/snapshot/indexFingerprint/physicalGeneration。append严格按UTF8 documentId/chunkIndex顺序，逐成员连续0..chunkCount-1，累计数量必须等于意图（最多13500）。增量SHA仅接收小行descriptor，不保留内容、向量或完整manifest数组；保留不超过1000个成员header。descriptor framing累计不超过16MiB，行编码累计不超过4GiB。失败后poison，finish后禁止append。summary为数据事实，providerDispatchAllowed/physicalDeletionAuthorized始终false。

## 验收门禁

1. TDD：来源/配置/租约漂移、opaque cursor跨scope/fence/plan/limit、字节预算、页边界、缺失chunk、非法向量/descriptor/metadata、两种generation及旧ID兼容。
2. 真实隔离PG：完整迁移、分页全遍历、行/字节上限、header freshness、并发legacy metadata锁、过期与错误身份、app/PUBLIC/helper/原表拒权。
3. codec：篡改任意provider字段改变摘要；流式顺序、缺项、重复、错代际和不完整finish拒绝，真实feed可逐页转换并生成相同manifest。
4. 独立code/TS/DB安全复审，无阻断后串行完整pnpm test、tsc、ESLint、build/postbuild；门禁前后关键源码一致。
5. 产物迁移0040及完整checksum匹配；私有operator/feed/raw source不进入公开路由trace；metadata隔离恢复回归通过。

本片已于2026-11-11完成：完整3641项中3542pass/99skip/0fail/0cancel；tsc/lint/build/postbuild全部通过，1490关键文件门禁前后一致。真实PG矩阵8/8、新feed组合及清理故障5/5通过；40迁移与standalone字节匹配，133manifest/private/raw审计通过。详见[验收记录](../reports/2026-11-11-rag-corpus-prepared-feed.md)。

下一高优先级切片为持久owner journal与provider批次dispatch：先冻结操作owner/fence、attempt与实际backend/resource身份的绑定；持久记录create/insert/flush/load/write-block的开始、确认及unknown结果；发生失联时按原operationId核对，不借拟议名称推定资源所有权。必须先实现受控多批次writer和独立故障验收，再进入可信双seal与root CAS，不能直接调用旧单文档publisher放大行数。新迁移编号落盘前再核对目录/ledger并同步T13预留；本片不签发外部资源写权限。
