# 私有当前墓碑与有界候选读取

0045已追加独立[canonical metadata前过滤](corpus-metadata-prefilter.md)。旧candidate五入口保持不变；前过滤使用独立六入口filtered reader，最新metadata恢复清单为67函数/七运行角色quarantine，详见新操作说明。

本片要求0044及readiness，协议见[实施合同](../plans/2026-11-11-rag-corpus-candidate-read.md)。它允许隐藏旧root内已撤回、更新或重新启用的成员，同时验证未变成员的候选证据。线上仍为document；公开Ask/search/eval尚未使用此路径，所有回执保持`onlineActivationAllowed:false/physicalDeletionAuthorized:false`。

## 角色与准入

显式创建独立LOGIN，用`scripts/migrate-postgres.mjs`导出的`grantCorpusCandidateReaderRole(client, role)`授权，仅schema USAGE与五个入口EXEC；migration不自动创建或授权该角色。使用实际受限连接运行`assertCorpusCandidateReaderPostgresCapability`，不能用owner替代。builder11、coordinator2、root publisher4、严格shared reader4、app reader4的原权限不变，新表/列、九个新函数及helper的direct/PUBLIC误授均须拒绝。

actor来自受信OIDC适配层；SQL独立检查当前principal、workspace/knowledge membership及API credential。trust须经现有角色规则规范化；本片不新增HTTP授权入口。

## 读取生命周期

1. `PostgresCorpusCandidateReaderStore.readView({scope,actor,trust})`读取私有发行的view，包含完整墓碑、recipe、当前epoch和根资源向量。JSON复制不能取得本地authority；PG文本`recipeJson`按原样参与hash，不转成JS canonical JSON后代算。
2. `compileCorpusCandidateTombstoneFilters({store,view})`编译scope、trust、shard、physical generation及完整墓碑。Milvus使用绑定`document_id != {tombstoneN}`；本地SDK调用时把`expression/parameters`传为`filter/exprValues`。ES使用结构化query。整个过滤包超预算立即失败。
3. `withCorpusCandidateReaderPin({store,scope,view,signal}, async work => ...)`先pin整个2～16资源向量。每项provider工作通过`work.track(() => promise)`登记；provider返回的身份八字段组装成candidate，交给`work.readCandidates(batch)`，SQL点查也自动登记。
4. SQL核对根成员、完整canonical chunk PK、prepared/双旧seal manifest、逻辑ID与payload；TS用root实际physical generation重建physical row并独立核对rowDigest。仅返回canonical正文、来源及filter metadata，provider正文不得作为证据。
5. 回调结束后关闭新增任务入口，等待全部已登记任务settle，再复核当前ACL/config/root/header/epoch，成功才释放pin。`isVerifiedCandidate`只说明发行来源；不能代替最终freshness检查或授予后续请求读取权。

单个成员header不再精确匹配时成为墓碑。撤回后清标志、A→B→A或把旧active generation写回，都不能恢复旧成员；重新发布新root后才取得新的成员绑定。ACL/config/root快照、journal或registry完整性失效时仍整体失败关闭。旧四入口reader维持严格freshness语义，可能因任何成员变化整体拒读。

## 预算与失败处理

root沿用1000文档/100000chunks/8shards/16资源。view最多384KiB，recipe48KiB，墓碑1000项且JSON256KiB，过滤包总计256KiB。candidate请求1～64项且64KiB，不允许跨provider重复logicalChunkId。选中文档proof合计16MiB、每投影768KiB、整页1MiB，超限不截断、不无限补召回。

业务冲突、source/config变化及容量错误显式返回闭集错误码；不自动循环重试。原始SQL、provider文本、取消reason、cause和凭据不进入错误输出。throw/abort/丢ACK保留原非secret handle，pin按unknown保护，且没有TTL；旧generic finish和普通settled finish均不能解冻。使用原handle的`readReaderPin({pin,requireCurrent:false})`只能核对历史，不能恢复当前查询权。排空证明仍须独立可信流程，本片不新增自动回收。

## 备份与隔离恢复

metadata包含新增`corpus_candidate_reader_pins`及其不可变view、secret hash、墓碑和base pin完整成员。固定MVCC snapshot期间不对该operational身份表加SHARE锁，独立reader仍可acquire/current/finish；snapshot之后的新pin不应混入dump。

隔离恢复核对17张非空私有表、66个协议函数定义/属性、相关索引及immutable guards，保存active/unknown墓碑pin历史；app、builder、coordinator、root publisher、严格shared reader和candidate reader六组运行角色保持quarantine。恢复历史不授予当前authority，也不代表shared物理备份v2完成。

## 本地验证

`pnpm test:corpus-candidate`默认跑单测。真实PG显式设置`T08_CORPUS_CANDIDATE_ALLOW_LOCAL_DRILL=1`，metadata恢复设置`T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL=1`。认证SDK组合设置`T08_CANDIDATE_LOCAL_DRILL=1`并运行`src/lib/documents/corpus-root.integration.test.mjs`，复用真实可信seal→root CAS→复用→候选读取链。

Windows需让原生whoami/icacls优先解析，并在PATH末尾追加可用OpenSSL目录。测试仅创建独立认证Milvus/ES栈与无卷PG；清理前验证精确project/容器身份，结束销毁本次volumes/runtime/凭据。SQL fixture为合成seal，SDK组合的双seal和backend RPC真实；来源资产及离线向量仍为合成，模型RPC为0。SDK查询使用测试栈admin只读探针，不声称生产只读凭据已交付。

custom metadata前召回语义、八分片查询预算/补召回/deadline、生产只读backend凭据、Ask/search/eval共用adapter由T08-4b继续；根感知物理backup v2与线上切换另行验收。
