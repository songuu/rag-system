# 混合资源备份与隔离恢复 v2

对应 [T08-5b 实现契约](../plans/2026-11-20-rag-corpus-backup-v2.md)和[验收记录](../reports/2026-11-20-rag-corpus-backup-v2.md)。当前仍在本机 SDK/规模与同版门禁验收中，本页不表示已经具备生产发布资格。

## 来源与格式

默认 `pnpm rag:backup` / `pnpm rag:restore` 继续使用 document-v1。混合资源必须显式传 `--format corpus-v2`；不自动根据输入猜测格式。v1 对任何共享物理来源的拒绝保持。

v2 首个来源 profile 为一个显式 tenant/corpus，覆盖该 scope 的全部保留 document 配对，以及 shared active/retained 全部根的唯一物理资源。PG 备份仍覆盖完整 public 固定快照，因此其他 scope 的物理资源、未入根的 completed operation、unknown/未封印写入、mutable legacy 和 graph 来源都必须拒绝。不能把 scope pin 当作整库已覆盖的证明。

PG17 仍要求明确的 loopback URL、owner 账号和精确 64 位容器 ID。runtime key 仅保存外部引用；实际密钥由操作者从受控密钥源注入，不写进命令行、日志或报告。

## 私有来源配置

所有 JSON 配置使用新建 owner-only 目录，拒绝链接及祖先链接。POSIX 文件应为当前用户所有且无 group/other 权限；Windows ACL 只允许当前账号、SYSTEM 和 Administrators。密码和 CA 通过环境引用解析，配置文件不放实际密码。

`RAG_BACKUP_CONTEXT_FILE` 为绝对路径，内容如下；actorId 必须替换为当前 OIDC owner 的真实账号 ID。执行前及结束时由数据库再次检查当前授权。

```json
{
  "profile": "corpus-backup-context/v1",
  "scope": {"tenantId": "TENANT", "corpusId": "CORPUS"},
  "actor": {
    "actorId": "11111111-1111-4111-8111-111111111111",
    "accessMode": "oidc",
    "role": "owner",
    "apiCredentialId": null
  }
}
```

`RAG_BACKUP_SOURCE_CREDENTIALS_FILE` 为 `corpus-backup-credentials/v1` manifest。每个 profile 指定 `provider/backendId/backendIdentity/username/role/resources/passwordRef/endpoint`；resources 必须恰好覆盖计划中的实际资源，没有通配符、遗漏或额外资源。Milvus endpoint 为 `{address,tls,caRef}`，ES 为 `{node,caRef}`；ES 要求 HTTPS 与 CA，非 loopback Milvus 要求 TLS。密码和 CA 引用使用 `env:RAG_CORPUS_BACKUP_*`，不回退应用或管理员密码。

每个来源 profile 最多 4096 资源、总计 8192，manifest 最多 2MiB。Milvus 专用角色恰有每资源 `GetLoadState/Query/Search`，另有唯一目录元数据权限 `Collection:*:default:IndexDetail`；该权限使默认数据库的全部名称/ID 可见，不授予未知集合的数据读取权限。`Global ShowCollections` 仍可能得到权限过滤后的部分清单，不能替代完整目录证明。ES 恰有资源级 `read/view_index_metadata` 和 cluster `monitor`。实际自身份/全部有效授权及错误密码、匿名拒绝均会验证。配置中的大清单不扩大原 query 的 16 资源协议。

长期备份账号的公开权限清单还须加入 C42 `expectedBackupReaders`，与 `expectedReaders` 分开；不允许跨用途复用用户名或角色。非空备份清单摘要使用 `corpus-backup/readers/v2` 绑定独立目录权限语义，空清单的历史摘要保持。C42 仅为存在备份清单的对应 provider admin 审计启用 16MiB 原生响应预算，actor、匿名和历史 query 边界保持原值。

有共享根时，`RAG_BACKUP_PIN_DATABASE_URL` 必须使用[专用三入口角色](corpus-backup-pins.md)，与 owner URL 的 host/port/database 完全一致且账号不同。不能使用 owner 或应用账号替代此角色。

## 备份命令与完成含义

明确配置下列环境项后运行；其中 key 是外部注入的 32-byte hex 值，key ref 是非秘密引用。

```text
RAG_BACKUP_DATABASE_URL
RAG_BACKUP_PG_CONTAINER
RAG_BACKUP_CONTEXT_FILE
RAG_BACKUP_SOURCE_CREDENTIALS_FILE
RAG_BACKUP_PIN_DATABASE_URL
RAG_BACKUP_KEY
RAG_BACKUP_KEY_REF
RAG_BACKUP_RUNTIME_KEY_REFS
RAG_BACKUP_TIMEOUT_MS
```

`RAG_BACKUP_RUNTIME_KEY_REFS` 默认为 `{}`；PG 内存在加密模型凭据时必须提供对应的 `PROMPT_OPTIMIZER_CREDENTIAL_KEY` 外部引用。deadline 默认 4 小时，不能提高；单 RPC 最多 30 秒，所有实际 SDK RPC 共用最多 4 个槽位。

Milvus 备份及恢复回读按每批最多32个可信ID、每波最多四批执行Strong查询。完整expected集合先验证，实际行逐批核对哈希/F32；备份按原ID顺序输出，整波排空后才进入下一波。任一失败立即停止后续调度，所有已启动请求落定后才关闭客户端；恢复写入及持久化计划/ACK、ES PIT分页仍按原顺序执行。单资源最多暂存四批128行结果，实际RSS须以本版本正式演练报告为准，每响应32MiB及全局四槽上限保持。

恢复写批同时受四个上限约束：256行、归档record JSON的UTF8字节和1MiB、native DATA根数组20万节点、native数据JSON视图8MiB。Milvus视图包含1024B包络预留，ES按action/source NDJSON逐项计量。归档字节与native视图分别计量；单条512KiB归档record合同保持。完整F32校验产生的私有payload在当前batch复用，ACK后释放；下一条有界lookahead可能在此前batch等ACK时暂存，实际RSS另行验收。首遍canonical hash先于SDK固定，第二遍仍完整认证/strict copy并匹配首遍hash；变化、重复、缺失或尾部错误在任何count/PIT验证前失败，验证摘要保留第二遍插入顺序。

严格复制的数组分支按原长度上限拒绝后，再检查自有属性名数量与每个索引的 data/enumerable descriptor，避免对超限输入或密集向量保留整包 descriptors。backup 的原20万节点/depth32/数组10万与 dispatch 的原10万节点/depth64/数组1万分别保持；各调用点字节上限和 UTF8 规则保持。symbols、原型和祖先环仍按原顺序检查，不能据此声称取消全部键枚举；隐藏附加属性、补偿空洞、getter/Proxy、冻结输入、F32负零及脱离复制均有回归覆盖。

本地SDK演练将父测试取消信号传入备份、恢复及只读诊断；诊断在异步边界后检查取消，保留原失败并执行关闭和SQL回滚。取消后不再启动新的诊断reader，普通未取消失败仍保留诊断。本次接入覆盖fixture-ready后的工作流，前置source构造继续使用已有操作预算；不能据此宣称所有准备阶段都已接入全局取消。

```powershell
pnpm rag:backup --format corpus-v2 --execute --output E:\private-backups\NEW_BACKUP
```

目录必须尚不存在。先持久化加密 operator journal 的原 pin ID/secret，再提交 shared/document 保护；随后才构造来源 SDK、逐资源验证并读取实际行。manifest 在 pin 有效时 prepare/fsync，所有工作排空和客户端关闭、pin 结束后才发布 `complete-v2.json`。

corpus-v2 首版要求非空物理资源计划；空计划在 dump 前拒绝，认证空计划归档在打开恢复目标前拒绝。每个参与后端在首次资源行读取前和 prepare 前均核对完整名称/native ID 目录，不能仅核对计划中的资源是否存在。ES 的两个引擎数据流例外同时要求 hidden 标志、精确成员关系和原生 UUID；任意点号索引或未知集合均会阻止完成。

本版 readiness 要求迁移0048及其checksum。0048仅将共享构建快照中每块重复解析的两份provider manifest改为每文档缓存；保留全部摘要、有限值、容量和权限校验。升级按项目既有迁移流程执行，旧迁移不得回写。100000块请求的纯PG诊断已在原30秒预算内完成；正式物理规模退出门禁以验收报告为准。

缺少完成标记的集合不是可恢复备份。失败时保留原 journal/保护身份和 unknown 状态；不要另造 UUID、依赖 TTL 或重新发送未知 mutation 来绕过保护。unknown 的核对与释放受独立后续门禁约束。不得把手工补写完成标记当作恢复方法。

## 隔离恢复

恢复需要新的 owner-only 空 PG（库名 `rag_restore_test_` 加 16 位 hex）及新的 `t08restore_` 加 16 位 hex namespace。来源完整认证、复制到新的私有密文目录并再次完整认证后，才打开目标 PG；完整 inventory、历史物理计划和全部归档 schema 核对后，才构造目标 writer。

`RAG_RESTORE_TARGET_CREDENTIALS_FILE` 是单独的私有 manifest，恰有两个 provider；目标是显式操作者能力，不复用来源只读密码。

```json
{
  "profile": "corpus-restore-credentials/v1",
  "namespace": "t08restore_0123456789abcdef",
  "profiles": [
    {
      "provider": "milvus",
      "backendIdentity": "TARGET_MILVUS_IDENTITY",
      "username": "EXPLICIT_OPERATOR",
      "passwordRef": "env:RAG_CORPUS_RESTORE_M_PASSWORD",
      "endpoint": {"address": "127.0.0.1:19530", "tls": false, "caRef": null}
    },
    {
      "provider": "elasticsearch",
      "backendIdentity": "elasticsearch-cluster:TARGET_CLUSTER_UUID",
      "username": "EXPLICIT_OPERATOR",
      "passwordRef": "env:RAG_CORPUS_RESTORE_E_PASSWORD",
      "endpoint": {"node": "https://127.0.0.1:9200", "caRef": "env:RAG_CORPUS_RESTORE_CA"}
    }
  ]
}
```

```powershell
pnpm rag:restore --format corpus-v2 --execute --backup E:\private-backups\BACKUP --namespace t08restore_0123456789abcdef --recovery-output E:\private-recovery\NEW_RUN
```

同时提供 `RAG_RESTORE_DATABASE_URL`、`RAG_RESTORE_PG_CONTAINER`、backup key/ref 及相同的必要 runtime key 引用。recovery 目录和 native 名称必须新建，目标 ES writer 还须能只读枚举 composable/legacy templates；任何适用新名称的模板都拒绝。default/final pipeline 显式禁用，首次写入前检查 marker、UUID、全部 mapping/settings 和 alias，最终加 write block、完整实际行回读。

每个 mutation 前 fsync 一条 planned，ACK/native ID 和最终验证另行记录在加密 append journal。返回的 `journalDirectory` 可用 `inspectRecoveryJournalV2` 与 `iterateRecoveryJournalEventsV2` 只读检查；摘要/事件没有自动清理或恢复写入授权。掉 ACK 不重试 create/insert，不猜名称删除。

恢复保留实际 F32 字节、原 payload、physicalGeneration 和 rowDigest，使用新的 native ID/name/隔离 marker。原 PG root/seal/registry 不重写、不导入原角色权限，只作为历史；成功也不授予生产激活、重绑或物理删除资格。

## 本机验收

`pnpm test:backup` 保留旧版并运行 v2 单元及环境保护测试。真实 PG/SDK 仅在专用 local drill flag 下启动新隔离服务；probe 只用于诊断，不能计入四根或规模验收。正式规模要求当前 100000 shared 行、一次七复用增量及两次完整重建，保留 101 document 对和 25 shared 对，完整备份/恢复 828000 个 provider records，另报告实际字节、RSS、耗时、源/目标 ID、角色隔离及 cleanup。

本机规模 fixture 可在成功 complete、所有保护 released 后卸载本次 source Milvus cache，随后验证原 ID/marker 再恢复目标以控制内存。这只影响实验缓存状态，不属于生产备份 API，也不删除原数据。OOM、容器退出、秘密删除失败、skip 或 source hash 变化均不能计为验收通过。
