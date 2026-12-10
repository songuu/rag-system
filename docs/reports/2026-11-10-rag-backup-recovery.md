# T14a 最小备份与隔离恢复验收

2026-11-10。范围为当前统一发布路径的本地三后端逻辑备份及隔离恢复；未连接生产、部署、迁移业务库或清理业务资源。备份和恢复 CLI 默认 dry-run，只有显式参数与 `--execute` 才会访问服务。

## 实现

- `scripts/backup-rag-state.mjs` / `scripts/restore-rag-state.mjs`；核心、PostgreSQL、索引适配器位于 `scripts/lib/rag-backup-*.mjs`。包命令 `rag:backup`、`rag:restore`、`test:backup`，后者已接入 `pnpm test`。
- PostgreSQL 导出固定快照、持有全 public 表 SHARE 锁及迁移 advisory lock；二进制 custom dump 不经过 Windows 文本管道。全部表使用排序行摘要，序列只核对 last_value/is_called，避免把 pg_dump 不恢复的 log_cnt 误认为损坏。
- 备份验证每个保留发布代际的原件、准备 manifest、两路完整数据和物理资源身份；任何缺失、替换、错误向量、元数据差异或未覆盖 legacy 资料都失败关闭。资源 JSON 在累积前执行字节预算。
- 数据库、索引及 manifest 分别 AES-256-GCM 加密，AAD 绑定备份集及文件类型。必要运行时加密密钥只保存外部版本引用；数据库存在加密模型凭据却没有引用时拒绝完成。
- 恢复使用新建私有密文副本，完整认证并绑定首次 manifest 后才打开目标；仅允许新空隔离数据库和新索引命名空间。目标所有权、对象、角色成员、显式授权、默认授权及其他连接均检查；先撤销 PUBLIC 访问和函数默认执行权再导入。不会给应用授权，不改写旧 provider seals，不自动接入流量。
- 所有远端创建前保存加密计划日志；未知结果保留现场，不按名称猜测删除；失败报告返回私有日志路径，只读 helper 可认证读取计划和未完成状态。新 Milvus 等待 Finished/加载，Elasticsearch 加 write block，再核对全部数据。

## 真实预演

证据：[脱敏原始记录](data/2026-11-10-t14a-recovery-drill.json)。最终命令为 `T14A_ALLOW_LOCAL_DRILL=1 node --import tsx --test scripts/rag-backup-state.integration.test.mjs`，退出 0，1/1 通过。

| 项目 | 最终实测 |
| --- | --- |
| 服务 | PostgreSQL 17 / Milvus 2.5.10 / Elasticsearch 9.5.3 |
| 迁移及内容 | 31 份迁移，49 表、2 序列，合计 76 个表行/序列状态记录 |
| 备份耗时 | 4.43 秒 |
| 隔离恢复耗时 | 19.07 秒，含私有副本认证、PG 导入、全量摘要与新索引构建校验 |
| 整个 fixture（含准备） | 约 41 秒，不含最终清理 |
| 索引及版本 | 2 文档、3 保留发布代际，3 对源索引→3 对新索引；当前文档 gen2、保留 gen1、另一文档已撤回 |
| 原件分块 | 1048583 bytes、5 块，恢复后拼接 hash 相同；发布原件和引用内容另外回读 |
| 权限及密钥 | viewer ACL、禁用主体、缺少知识库 ACL 的主体保持原状态；加密模型凭据使用原测试密钥成功解密，外部引用匹配 |
| 隔离拒绝 | 非 public schema、孤立序列、显式 DB CONNECT、显式 schema USAGE 四种真实污染目标均拒绝；未覆盖 legacy ready 资料拒绝 |
| 清理 | 最终演练 6 对资源全清理；含前一通过演练及两个早期 fixture 失败在内，共 14 对资源独立复查全不存在，4 个任务自建 tmpfs PG 容器已删除，测试密钥已销毁 |

最初两轮真实 fixture 由于调用现有 ES writer 时缺 documentVersion、额外传 publication_generation 在客户端校验阶段失败，均未产生可用备份；已修正调用并清理任务资源。首轮 fixture 未把创建前计划写入记录，后续已补齐。首轮空 ES 索引通过该 fixture 已记录的 attempt/失败时间窗口内唯一新建空索引定位，另存识别依据，再复核 UUID、marker 与空内容后清理；没有据模糊名称删除索引。

实际引用验证通过现有 readPublicationView/readPublicationChunk/readPublicationSource：恢复后只返回未撤回文档的当前 gen2；撤回文档引用拒绝。新索引的全部 payload 与同一备份的规范资产一致，物理 ID 映射单独保存。此证明是隔离语义恢复，不是在线请求已切换到新索引。未验证历史不透明 citation locator 的 key ring/旧链接解密，外部配置及旧链接由 T14/T15 补验。fixture 用隔离 owner 准备测试发布，不替代生产 publisher 权限/封印验收。

## 定向与完整门禁

当前定向单元 42 pass、1 个真实服务 opt-in skip；真实服务测试另行 1/1 通过。通用代码、JavaScript、安全及 SQL 审查发现的状态结构、撤回覆盖、序列、空库/ACL、输入换包和摘要问题均已修复。

完整回归首次在已有 Windows Turbopack 追踪 fixture 的 20 秒子进程预算超时，日志已出现 Compiled successfully；无法仅凭该信号判断具体耗时根因。该测试检查 tracing 正确性，Windows 子进程预算调整为 60 秒、外层为子进程预算加 10 秒，其他平台保留 20 秒。全部真实编译、正控制和私有 canary 断言保留，定向 30/30 通过；没有用跳过或模拟编译替代。

最终完整 `pnpm test` 退出 0，TAP 累计 **3359 tests / 3270 pass / 89 skip / 0 fail / 0 cancelled**（包含重复套件，不代表独立用例数）；跳过项的真实服务 opt-in 不折叠为通过。本轮独立真实三后端演练 1/1 通过。`pnpm exec tsc --noEmit --incremental false`、`pnpm exec eslint .`、`pnpm build`/postbuild 均退出 0；lint 为 55 个既有 warning，变更脚本定向 lint 0 warning。131 份构建 manifest 的 privateReferences=0、standaloneRaw=0，产物内私有 env 文件 0，原生 SDK 从 standalone 产物实际加载。构建前 next-env.d.ts 的字节已精确恢复，未覆盖其他工作树改动。

最终工作树 HEAD `27d49490c70febc80543364d3e7b07b574561fed`；本轮没有提交或推送。证据日志为 `.codex-tmp/t14a-full-test-closed.log`、`t14a-typecheck.log`、`t14a-global-lint.log`、`t14a-build.log`、`t14a-live-drill-final.log`、`t14a-resource-absence.json`。代码哈希见 `.codex-tmp/t14a-validation-snapshot.json`。

## 边界与后续

本地 RTO 19.07 秒只描述少量合成数据，不证明正式规模 RTO≤4h。尚未配置备份周期、保留期、异地副本、WAL/PITR，因此不声明 RPO≤24h 已成立。运行手册：[备份与恢复](../deployment/rag-backup-restore.md)。

当前适配器只覆盖每文档统一发布配对，Neo4j、legacy、额外 schema、未来共享分片根不受支持并明确拒绝。T08 部署共享布局前须扩展备份适配器并重做隔离演练；生产 G2/G3 仍要求迁移 dry-run、兼容、最新 ACL/撤回叠加、角色/密钥/封印重新验证和相应授权。
