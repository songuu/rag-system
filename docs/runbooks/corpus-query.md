# 共享语料只读查询

本地验收契约见[实施计划](../plans/2026-11-20-rag-corpus-query.md)。线上布局继续为 document。此运行时仅在服务端显式设置 `RAG_CORPUS_QUERY_MODE=private-canary` 后供当前 OIDC owner 验收；请求 JSON 和 headers 无法指定后端、客户端或凭据。生产放行仍需后续根感知物理备份与恢复门禁。

## 配置与权限

迁移到 `0046_corpus_query_resources.sql` 后，由独立部署工具创建一个 LOGIN，并调用 `grantCorpusQueryReaderRole`。该角色只有七个 SECURITY DEFINER 入口，无表、列、序列或 writer 权限；应用/source 连接继续用于现有配置和单篇原文读取。不要给旧五入口 candidate 或六入口 filtered reader 增权。

服务端设置：

- `RAG_CORPUS_QUERY_DATABASE_URL`：独立七入口 LOGIN 的数据库 URL，不回退应用数据库凭据。
- `RAG_CORPUS_QUERY_POSTGRES_SSL_MODE`：默认 `verify-full`；隔离本机验收可显式使用 `disable`，远端按部署 TLS 证书策略配置。
- `RAG_CORPUS_QUERY_CREDENTIALS_FILE`：受信私有 JSON 文件的绝对路径。文件仅包含公开身份及 secret refs，不能存储密码。
- `RAG_CORPUS_QUERY_*`：manifest 中 `env:` 引用的密码和 CA PEM。不要把它们写入报告、命令行参数或公开目录。

manifest profile 为 `corpus-query-credentials/v1`。每个 profile 包含 `provider/backendId/backendIdentity/username/role/resources/passwordRef/endpoint`。`resources` 必须精确等于本次完整根向量在对应后端的物理资源名集合；不能使用通配符、扩大集合或在同一集合上提供多个含糊 profile。当前根与保留根可各配置一组精确 profile，物理资源交集允许存在；完全相同的集合可复用凭据。

Milvus endpoint 为 `{address,tls,caRef}`。远端要求 TLS；认证本机 loopback 可使用 `tls:false,caRef:null`。用户名和密码必须显式提供，拒绝 root、token 和 admin fallback。精确 collection/default 数据库只授 `Query/Search/GetLoadState` 三项直接权限。runtime 会核对自身 roles、这些 roles 的全部 grants 和 `public` 的固定 metadata baseline。Milvus 2.5.10 的 public baseline 可读取跨 collection 元数据，因此这里证明的是业务数据范围精确。

Elasticsearch endpoint 为 `{node,caRef}`，必须为 HTTPS，CA 来自受信 env ref。账户的有效权限仅允许 cluster `monitor` 和精确 index 的 `read/view_index_metadata`；拒绝 DLS/FLS、远程、global、application、run_as、额外写/管理权限与未知授权字段。runtime 用实际身份调用 authenticate 和 get-user-privileges，再核对 cluster UUID、index UUID、mapping、aliases 和 write block。

应用工厂不创建或修改后端账户。部署/IaC 可使用 `buildCorpusMilvusQueryReaderGrants`、`buildCorpusElasticsearchQueryReaderRole` 的纯授权规范。长期 reader 的公开清单必须同步到可信 sealer 的 `expectedReaders`，其无秘密摘要绑定 configurationDigest；未知额外主体仍导致 C42 拒绝。空清单保持旧行为与旧摘要。

## 查询、错误与回退

先读取当前 root、取得完整资源向量 pin，再读取完整 canonical metadata mask 和原始可信 binding/schema proofs。空 mask 不调用 embedding 或后端。dense 最多八分支；每轮 lexical 是覆盖所有选中 ES index 的一次 DFS 查询。整个 port 的实际 SDK 并发最多四个，不把 count/search 的内部 fan-out 排除在计数之外。

当前物理协议沿用 768 维 embedding 和 cjk lexical schema；没有 smartcn 字段时会明确拒绝该 profile。topK 与排名池最多 64；最多三轮、每分支深度 64、累计 raw hits 1024、唯一 canonical 候选 256、canonical 页合计 4 MiB，SDK 单响应 2 MiB/合计 8 MiB，截止 30 秒。canonical 逐条读取以保留单页上限；所有已启动 SQL、SDK 与关闭任务完成后才释放 pin。实际已耗尽允许少于 topK；尚未耗尽且预算用尽会返回明确错误。

fileType 继续匹配 canonical chunk source（null 时使用 documentId），并有界补召回。parent 去重只使用 canonical 白名单证明。provider 正文或任意 opaque metadata 不进入 evidence、stage 或 citation。Ask、search、eval 使用同一 adapter；eval 身份绑定 root/resource vector/recipe/view 与实现源码。

`diagnostics.embeddingExecuted` 和共享 Ask 的 `modelUsage.embedding` 表示查询向量阶段是否被使用，包含校验身份后命中同 scope/recipe/query 的向量缓存。它们不是供应商 RPC 或费用计数：keyword 与空 mask 为 false，执行向量检索但零命中仍可为 true。实际供应商调用次数和 token 继续由 provider usage observer 记录，eval 从该观察器取数。

检索 pin 释放后，回答和引用 authority 每次重新读取相同 actor/scope/trust 的当前 view 比较 digest。独立引用预览先验证现有 v2 token，再以新 pin 精确点查当前 shard 的逻辑 chunk ID；物理重建不改变逻辑 token 身份。PDF 原文按既有单篇 SQL 读取并检查摘要、字节预算和来源映射，图片不可用时保留已验证文本。

取消、资源漂移、失败或无法确认的关闭均保留 unknown pin，不以 TTL 自动解除。内部 reader 异常保留非秘密 pinId；HTTP 层沿用安全错误契约。运营核对数据库中保留的 pin 记录，根感知 reconcile 门禁在 T08-5 接续；不要改成 released 或删除保护记录来绕过失败。停止 canary 可移除该模式配置，旧 document 路径继续使用其原有配置。

## 本地验收

常规回归由 `pnpm test` / `pnpm test:documents` 收集。真实隔离测试需显式设置 `T08_CORPUS_QUERY_ALLOW_LOCAL_DRILL=1`（七入口 PostgreSQL）或 `T08_CORPUS_QUERY_LOCAL_DRILL=1`（认证 Milvus/ES、八分片与消费者）。仅使用测试自己创建并核对 identity 的容器、卷、数据库和账户，最终报告必须同时证明资源和秘密清理完成。

SDK 演练中的模型响应与 prepared vectors 是受控 fixture；它验证权限、协议和真实消费者组合，不代表真实语料检索质量或商业延迟 SLO。
