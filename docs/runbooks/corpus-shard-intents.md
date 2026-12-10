# 私有分片尝试与资源意图（T08-2b）

schema0039 在0038快照与租约之上保存构建身份。它不创建外部索引或集合，不登记真实resource/root，不签发seal，也不激活共享查询。调用仍使用独立 corpus build LOGIN 账户；普通应用账户没有新权限。

## 调用与回查

`PostgresCorpusBuildStore.prepareShardIntents({scope,requestId,token,fence})` 要求当前 building 租约，精确匹配 token/fence、未到期且配置和源指纹仍一致。每次重新检查实例模型策略；数据库以 config fence → request → 排序 heads 的顺序复核，扫描后和返回前再次检查时钟。

同 scope/request/fence 只产生一份分配回执，并发或重放都返回同一组身份。传输或解码异常返回 UNKNOWN/503，保留 requestId；以原 scope/request/fence 调用 `readShardIntents` 核对，不生成替代 request/fence 假装重试成功。read 返回历史已封存回执或 undefined，不返回 token，也不依赖当前模型或租约存活。

租约显式 reclaim 后，新的 fence 会获得新 attempt、physical generation、operation UUID 和拟议名称。旧记录保留且不可覆盖。历史 read 不恢复旧租约，也不证明资源已经存在、可写或可清理。

## 资源与摘要

每份回执固定八个 shard；空 shard 没有物理或 provider slot。非空 shard 由数据库分配 physicalGeneration 和两种 provider 独立的 operationId。`rag_corpus_<UUID无连字符>` 是 reservedName；实际 backendId/resourceId 保持 null。它不能替代 Milvus collection ID、ES index UUID、后端证明或写授权。

inputDigest 绑定索引指纹与每份准备源的 documentId/documentGeneration/assetId/contentVersion/manifestDigest/canonicalMetadataDigest/chunkCount，排除 headRevision、xmin 和租约。planDigest 进一步绑定完整分配身份与快照。两者使用固定长度前缀 UTF8 frame；它们不是 shared seal 或物理复用许可。没有可信 shared seal 时，相同 inputDigest 也不会触发实际资源复用。

回执为闭合、深冻结 DTO，最大64KiB；非法枚举、非规范 bigint/UUID、额外键、错误名称、错误摘要及非null真实资源ID均拒绝。所有分配固定 not_dispatched、layoutMode=document、activeRootId=null、providerDispatchAllowed=false、physicalDeletionAuthorized=false。

## 账户与后续

`grantCorpusBuildOperatorRole` 的允许协议由六项扩为八项，只额外授予 prepare/read shard intents。配置只读权限不变，新表不授 SELECT/DML。能力检查还显式拒绝14项私有 invoker helper 的直接 EXEC，避免把“不是SECURITY DEFINER”误当成可以额外授权；误授后必须撤销该权限再使用。

有界 prepared chunk feed、新物理 row/manifest profile、dispatch journal、owner session 和 writer drainage/GC 指纹仍是首次共享 provider mutation 前的必要条件。当前 pin 和旧 seal 继续有逐文档限制，不能靠放大1000块常量绕过。后续再完成资源向量CAS、当前墓碑与候选点查、根感知pin和备份v2，最后才启用共享布局。

本地窄测使用 `pnpm test:corpus-shard-intents`。真实 PostgreSQL 测试需已有 Docker Linux engine 和 postgres:17-bookworm 镜像，设置 `T08_SHARD_INTENTS_ALLOW_LOCAL_DRILL=1` 后运行 `node --test src/lib/documents/corpus-shard-intents.integration.test.mjs`；测试自行创建并清理随机命名的隔离库、角色和密码env，provider/model调用为0。

四张新表的 metadata 恢复专项使用 `T08_SHARD_RESTORE_ALLOW_LOCAL_DRILL=1` 和 `node --test src/lib/documents/corpus-shard-intents-restore.integration.test.mjs`，执行真实 custom pg_dump/pg_restore。它校验全部 inventory、非空 sealed members/intents、恢复后的触发器/硬约束及 owner-only 权限。历史 lease/token/拟议名称会保留；这不是把旧租约物理清零或失效，restore 也不会自动授回 app/operator 权限或调用 prepare。quarantine 是恢复工作流与权限隔离，不能描述为所有数据库函数共同检查的持久开关。
