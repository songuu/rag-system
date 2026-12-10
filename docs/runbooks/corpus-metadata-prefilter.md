# 私有 canonical metadata 前过滤

要求0045及readiness，接口见[实施合同](../plans/2026-11-11-rag-corpus-metadata-prefilter.md)。这是T08-4b1的私有前过滤基础；完整共享召回、生产只读backend凭据、ranking与Ask/search/eval接入仍在T08-4b2。线上保持document，shared激活和物理删除标志仍为false。

## 角色与来源

显式创建独立LOGIN，通过`grantCorpusFilteredReaderRole(client, role)`授schema USAGE与六入口EXEC，使用真实受限连接运行`assertCorpusFilteredReaderPostgresCapability`。旧candidate reader保持五入口，builder11、coordinator2、root publisher4、严格shared reader4及app reader4不增权。新角色没有原表、列、序列、helper或角色继承权限，migration不自动授予查询角色。

文档级过滤字段必须来自不可变prepared manifest的source和prepared asset.created_at，不能改用catalog metadata或原件identity bytes。SQL在原secret pin的current校验及既有锁序之后，按完整prepared PK读取并验证manifest hash/身份，返回全部非墓碑文档的有界投影；不读chunk payload、原件或identity bytes，不返回完整manifest。

## 使用边界

1. 用filtered reader连接创建`PostgresCorpusCandidateReaderStore`，读取其发行view。
2. 在`withCorpusCandidateReaderPin`回调内调用`work.readFilterMask({metadataFilter: requested})`。此SQL自动track，冻结schema的default/request filters一起生效。
3. `compileCorpusCandidateMetadataFilters({store,mask})`接受原store发行且原pin仍active的mask；JSON复制、跨store及unknown/released pin均拒绝。它继承scope/trust/shard/physical generation/墓碑，并按shard增加positive document-ID集合及page条件。
4. `skip:true`分支不得发provider RPC。数据同时编译为拒绝所有行，避免空集合被误写成无过滤；非空Milvus使用绑定`filter/exprValues`，ES使用结构化query。所有provider工作仍须track，候选仍须canonical点查，成功返回前必须最终current。mask发行或成功编译不证明后续freshness。

文档日期用既有TS `Date.parse`比较，uploaded_at先与physical factory一样转为毫秒ISO。显式null与缺失不等价；missing永远不匹配，包括eq null。page_number另取每个eq/in中的非负safe integer，再对多条件求交集；缺page视undefined，eq null为空结果。独立fileType参数按每chunk source推断，不能冒充metadata内置file_type文档属性；其适配在下一片完成。

本片尚未提供完整provider检索adapter，因此消费者不能省略对最终canonical候选的request mask/page复核，也不能把compiler当公开shared查询入口。

## 预算与恢复

完整投影≤1000文档/16MiB，每row≤32KiB、sourceJson≤16KiB；prepared manifest proof累计≤64MiB/单项≤4MiB。SQL先检查长度再hash/parse，超限整体失败，不截断；TS仍遵守现有document metadata 4KiB/schema限制。整个双provider编译包≤256KiB，最坏1000个长ID可能超限，不能只编译部分文档。

SQL或投影失败经闭集错误脱敏；工作边界等待全部已启动任务settle，保留unknown pin，无TTL/普通finish解冻。完整投影仍需读取并hash manifest文本，不代表已证明1000文档规模P95。

metadata备份仍为17张私有表，协议函数保护清单增为67份，app/builder/coordinator/root publisher/严格shared reader/candidate reader/filtered reader七组角色恢复后均quarantine。固定snapshot期间新filtered reader也须能完成pin/current/完整metadata投影/finish，snapshot后新pin不进入dump；原active/unknown墓碑历史保持。shared物理backup v2仍待后续。

## 本地验收

默认`pnpm test:corpus-prefilter`。真实PG设置`T08_CORPUS_PREFILTER_ALLOW_LOCAL_DRILL=1`；metadata恢复设置`T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL=1`。实际认证双后端差分设置`T08_METADATA_PREFILTER_LOCAL_DRILL=1`运行`src/lib/documents/corpus-root.integration.test.mjs`。

SDK fixture必须从最初gen1就使用完整metadata schema，不能在已有发布文档后新增字段绕过reindex门禁。Windows保持原生whoami/icacls优先，OpenSSL路径追加末尾。只创建独立认证栈与无卷PG，按精确身份清理；测试的backend admin client仅作只读探针，不代替生产只读凭据证明。来源资产、离线向量仍为合成，模型RPC为0。
