# RAG 最小备份与隔离恢复（T14a）

本工具为 G2/G3 提供当前统一发布路径的本地恢复预演。恢复结果保持隔离，`productionActivated=false`；不会改写旧 provider seals 或启动在线应用。生产恢复、权限重新配置与可信重新封印由 T14/T15 的发布门禁执行。

## 支持范围与前提

- PostgreSQL 17，Docker 精确容器 ID、仅 loopback 端口、同实例 `system_identifier` 双向核对；需要 Docker CLI 及可以读取、锁定和 dump 数据库的 operator 角色。容器 Unix socket 必须能用同一角色无密码连接。Web 的受限应用角色不承担备份权限。
- 当前 public schema 的 RAG 表、原件分块、准备资产、工作区/知识库 ACL、身份状态、配置修订、发布 head、撤回记录、历史发布及序列逻辑状态。固定快照对 public 表持有 SHARE 锁，仅排除 publication_resource_pins 与 publication_resource_pin_members 两张运行时 pin 表；这两表仍包含在快照清单与 dump 中。迁移 advisory lock 阻止协作式迁移。安排维护窗口，禁止并发管理员 DDL、物理索引清理或绕过发布封印的写入。
- 当前每文档不可变 Milvus/Elasticsearch 发布配对，包括保留的历史和撤回代际。完整回读向量、内容、元数据及 provider manifests；不以 count 或少量样本替代核对。新恢复 Milvus 等待索引 Finished 并加载，ES 加 write block 后完整回读。
- 不支持 Neo4j、未迁移的 legacy 检索资料、额外用户 schema/外部表/large objects 等未覆盖状态。发现活跃 ready/indexed legacy 资料缺少受支持发布配对时直接失败。排队原件仍由 PostgreSQL 备份。T08 的共享根、复用分片和资源引用模型落地后必须扩展本适配器，不能直接假定其已经兼容。
- 上限：2048 对保留发布资源、100000 行、256 MiB 索引 JSON、每个加密文件 2 GiB；任何一项先到即拒绝。向量的 JSON 编码可能先达到字节上限。当前实现是有界逻辑备份，不代表 10 万块商业规模恢复已验收。

## 密钥与文件

`RAG_BACKUP_KEY` 是密钥管理器注入的 32-byte hex AES-256-GCM 密钥；`RAG_BACKUP_KEY_REF` 是外部版本引用。不得把密钥保存到备份集、命令参数、报告或 Git。轮换时保留能解密既有备份的密钥版本。没有备份密钥就无法恢复。

必要的运行时密钥也只保存引用。`RAG_BACKUP_RUNTIME_KEY_REFS` 是 JSON object，映射环境变量名到非秘密的外部版本引用。例如存在 `credential_envelope` 时，必须提供 `PROMPT_OPTIMIZER_CREDENTIAL_KEY` 的引用；恢复时必须声明同一引用，实际密钥从对应密钥库另行取回。本地兼容路径曾使用 shared token 加密的凭据，也要把同一密钥材料恢复到专用 `PROMPT_OPTIMIZER_CREDENTIAL_KEY`。不能生成新密钥后期待旧密文仍可解密。

引用 locator 的 `RAG_CITATION_KEYS` key ring、active key、issuer/environment 与退役配置属于额外运行配置；需要 operator 另行保存版本并显式登记外部引用，工具不会从运行中的 Web 进程自动提取这些配置。当前预演验证 PG 来源与分块引用，不验证历史不透明 locator 链接解密。正式旧链接、会话和 API 凭据恢复由 T14/T15 单独验收。

输出目录必须是新目录，父目录提前创建。工具拒绝链接路径，Windows 收紧 ACL，Unix 使用 0700/0600。四个完成文件为 `database.bin`、`indices.bin`、`manifest.bin`、`complete.json`；前三项加密，公开完成标记不含数据库 URL、用户资料或密钥。AAD 绑定格式、备份 ID、时间和文件类型；manifest 绑定全部密文 hash、表摘要、索引身份及密钥引用。缺少完成标记的目录不是可用备份。

恢复先核对备份，再复制密文到新建私有恢复目录，完整认证副本并与首次验收的 manifest 绑定，然后才接触目标库。`--recovery-output` 的父目录必须由当前用户控制且可信；省略时使用当前用户临时目录内随机新目录。保留加密 journal 和失败现场，不盲删未知结果的远端资源。

## 命令

以下命令在完整仓库及已安装依赖的 operator 环境运行；standalone 应用产物包含完整迁移 SQL 供 schema/readiness 校验；运维脚本仍在完整仓库环境执行。

不带 `--execute` 是零网络、零写入 dry-run：

```powershell
pnpm rag:backup
pnpm rag:restore
```

由密钥管理器注入变量，不把真实密钥填到下述命令或 shell 历史：

```powershell
$env:RAG_BACKUP_DATABASE_URL = '<operator-loopback-database-url>'
$env:RAG_BACKUP_PG_CONTAINER = '<exact-64-hex-container-id>'
$env:RAG_BACKUP_KEY_REF = '<secret-store/version-reference>'
# RAG_BACKUP_KEY 由密钥管理器注入
$env:RAG_BACKUP_RUNTIME_KEY_REFS = '{"PROMPT_OPTIMIZER_CREDENTIAL_KEY":"secret-store/prompt-key/v1"}'
pnpm rag:backup --execute --output E:/private-backups/new-backup-set
```

索引端点默认 `127.0.0.1:19530`、`http://127.0.0.1:9200`，可用 `T14A_MILVUS_ADDRESS`、`T14A_ELASTICSEARCH_URL` 指定其他 loopback origin。当前适配器不承诺远程或生产 TLS/身份配置支持；不得为运行本工具关闭生产认证。

先在隔离 PostgreSQL 17 上新建空的 `rag_restore_test_<16-lower-hex>` 数据库，再执行：

```powershell
$env:RAG_RESTORE_DATABASE_URL = '<fresh-isolated-owner-loopback-url>'
$env:RAG_RESTORE_PG_CONTAINER = '<exact-isolated-container-id>'
pnpm rag:restore --execute --backup E:/private-backups/new-backup-set --namespace t14a_0123456789abcdef --recovery-output E:/private-recovery/new-drill
```

目标不得已有其他用户 schema、表、序列、视图、类型、默认授权或非 owner 的显式授权/连接。工具禁止 `--clean`、同源覆盖和重复命名空间覆盖；仅创建 `codex_t14a_*` / `codex-t14a-*` 新资源。目标使用单事务 `pg_restore --no-owner --no-acl`，导入前关闭 PUBLIC 访问并撤销默认函数执行权，完成后继续核对权限；不会导入生产角色密码或恢复应用角色授权。

## 验收与失败处理

1. 保存命令退出码、备份 ID、耗时与代码版本；先检查完整表/序列逻辑摘要，再检查原件 hash、head、配置、ACL 和历史代际。
2. 核对新物理资源映射、全部 dense/lexical payload，以及引用的内容、页码、偏移、版本。撤回资料必须保持不可见；禁用主体和没有 ACL 的主体不得获得访问能力。
3. 只有加密恢复 `complete.bin` 存在且验证成功才称为隔离预演通过。真实应用角色授权、只读身份隔离、生产 seal、重建的物理身份绑定及旧 session/API credential 处置未通过前，不能给该库接入流量。
4. dump、密钥、manifest、ACL 或索引校验失败均停止。保留 `pending.json` 与恢复 journal，记录失败阶段。未知 create/写入结果先检查计划中的名称、owner marker 与实际 ID；任何清理必须逐项核对身份，先 dry-run，生产清理另行授权。
5. 恢复旧备份不自动恢复当前撤回/ACL：生产回切前必须叠加备份之后的最新撤回、墓碑、权限和凭据撤销。当前隔离工具不实现这一在线合并。

恢复失败的 stderr JSON 会包含 `journalDirectory`。持有备份密钥的 operator 可通过只读 helper 检查已认证计划和未知结果；它不连接数据库、索引或执行清理：

```javascript
import { inspectRecoveryJournal } from './scripts/restore-rag-state.mjs';
const evidence = await inspectRecoveryJournal({
  directory: process.env.RAG_BACKUP_DIRECTORY,
  recoveryDirectory: process.env.RAG_RECOVERY_DIRECTORY,
  namespace: process.env.RAG_RECOVERY_NAMESPACE,
  key: Buffer.from(process.env.RAG_BACKUP_KEY, 'hex'),
  keyRef: process.env.RAG_BACKUP_KEY_REF,
});
console.log(JSON.stringify(evidence, null, 2));
```

`incomplete=true` 或缺少 `completion` 仅表示日志/恢复未完成，不提供删除授权；先按已认证计划逐项检查实际资源身份。输入副本与日志均保留在私有恢复目录；只读检查从该副本认证身份，不依赖原备份目录继续可用。

RPO ≤24h / RTO ≤4h 是 AC-12 的正式目标。本工具不配置每日调度、WAL/PITR、异地副本或保留期。生产需补齐这些运维配置、密钥取回/恢复演练和正式数据量测量，才可声明目标成立。

## 本地真实预演

```powershell
$env:T14A_ALLOW_LOCAL_DRILL='1'
node --import tsx --test scripts/rag-backup-state.integration.test.mjs
Remove-Item Env:T14A_ALLOW_LOCAL_DRILL
```

测试只使用随机新建的 tmpfs PostgreSQL 17 容器和新索引名。成功后核对物理 ID/owner marker，再清理自己的资源与测试密钥；失败保留私有现场，避免按名称猜测清理。普通 `pnpm test:backup` 跳过真实服务变更，但仍执行全部单元测试。

## T07 资源引用保护

schema 0035 起，备份在第一次 Milvus/Elasticsearch 读取前，使用独立的 Read Committed 连接提交 backup pin，并核对它与固定快照属于同一 PostgreSQL 实例和数据库。private reference-pin.json 先记录操作编号；索引快照、数据库导出、加密完成标记及客户端关闭全部成功后才释放 pin。

任何失败、取消或未知 RPC 结果均保留 active/unknown pin；租约过期不会使资源自动可删。若完成标记已经写入而 pin 最终确认失败，备份命令仍报错；先核对备份，再由可信协调者处理引用，不能仅删除 pin 行或依赖时间流逝。Web 应用角色没有备份、协调或物理删除权限。

迁移前的维护备份可显式传 --legacy-maintenance。该选项只允许完整缺少资源注册协议的旧 schema，要求操作员已停止写入和物理清理；协议部分缺失仍拒绝，不会悄悄降级。新 schema 默认必须取得 managed-registry pin。manifest 记录实际采用的模式。

恢复保留源端 registry 与历史证据，但保持 owner-only quarantine。恢复到另一个 PostgreSQL authority 或新的物理后端后，不能直接把原 registry 当作可执行的 GC 证明；正式激活前必须重新绑定后端身份、建立目标端引用并可信封印。共享分片的备份/恢复仍由 T08 扩展并重新验收。

schema 0047 / T08-5a 增加明确的 v1 覆盖拒绝：来源或已认证旧归档含 shared writer/sealer/root 副作用时，不能输出完整备份或完成索引恢复。空 shared schema 和纯准备计划仍兼容；不要通过清空 metadata 或回退检查绕过。独立三入口 managed backup pin 只提供完整 active+retained 根的冻结资源清单和保护，不表示共享物理归档已完成。见[根感知保护手册](../runbooks/corpus-backup-pins.md)；完整流式 v2、规模和隔离物理恢复仍由后续 5b 验收。
