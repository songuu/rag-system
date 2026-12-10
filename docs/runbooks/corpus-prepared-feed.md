# 私有 corpus prepared feed 与流式 manifest

本端口仅供已获授权的独立corpus build operator读取准备数据。线上document查询路径继续使用既有协议。所有操作沿用原requestId/fence，不因网络超时创建替代身份。

1. 由部署流程应用完整迁移至0040；readiness检查0040 checksum与新入口/helper。应用账户禁止新函数及所有prepared表的直接访问。使用现有`grantCorpusBuildOperatorRole`更新独立operator，capability检查须通过（9项入口、15项禁止直调helper）。
2. 显式构造`PostgresCorpusBuildStore(operatorClient)`；先通过operator capability检查。读取原build receipt和全部分页members，claim/renew后使用现有`prepareShardIntents`分配/读取sealed plan；验证完整members与plan。
3. `readPreparedFeed`接受原scope/requestId、token/fence、shardId、limit（默认32，上限64）与可选opaque cursor。每页都重新检查活动配置/模型出口政策和数据库来源。将响应逐行交给`createCorpusPhysicalRow`，随即append到该shard的`createCorpusStreamedManifest`实例。不要积累全部rows/vectors或构造全库JSON数组。
4. 使用返回的nextCursor与相同scope/request/fence/shard/limit继续读取；null表示结束。cursor不含token，不是写权限。finish必须核对完整期望成员与chunkCount；任何append失败后丢弃该manifest实例，定位来源变化后按原协议重新构建，不跳过坏行。

空shard不分配物理资源，可得到0行和null cursor。每个非空shard具有独立physicalGeneration，文档documentGeneration和逻辑chunk/citation ID仍保持各自身份。不得将physicalGeneration写进旧单文档publication_generation字段，或用新摘要伪装成旧provider seal。

## 失败处置

| 结果 | 含义与处置 |
| --- | --- |
| INVALID400 | 输入/cursor形状或绑定错误；检查原scope/request/fence/shard/limit，禁止修改cursor内容 |
| NOT_FOUND404 | 原scope下不存在request；不回退其他scope |
| CONFLICT409 | lease过期、token/fence改变或未有sealed plan；依现有lease协议认领/renew并重新验证 |
| SOURCE_CHANGED409 | 当前成员、canonical xmin、准备资产或本页chunk变化；保留历史计划，重新检查来源，不能继续旧feed |
| CONFIG_CHANGED409 | 活动配置或embedding绑定变化；重新检查配置，不混用新旧embedding |
| CAPACITY422 | live header、单payload或页面预算超限；显式处理受限输入，不无界扩大常量 |
| FORBIDDEN403 | 角色或模型出口策略拒绝；按现有授权配置修复 |
| UNAVAILABLE503 | 包括NOWAIT行锁竞争、无法判定的读取/解码/传输错误；保留原身份，可有界重试，不输出token/原始SQLcause |

SQL在config fence和request锁内验证lease、sealed plan、cursor，再检查整个当前eligible header集合；legacy canonical metadata写入以FOR SHARE NOWAIT排除竞态。每页只读取有界chunk。租约时间以DBclock为准，页末重查过期。feed/row/manifest均为数据事实，不能据此直接dispatch、签发seal、激活root或物理删除；后续owner journal与dispatch协议仍须实现其独立gate。

## 本地验收

使用`pnpm test:corpus-prepared-feed`运行默认定向回归。真实PG测试开关`T08_PREPARED_FEED_ALLOW_LOCAL_DRILL=1`仅用于测试自建、无持久卷的临时postgres:17-bookworm容器，测试结束核对容器身份并清除凭据；不指向业务数据库。完整验收还包括既有build/shard/catalog/HTTP矩阵、metadata隔离dump/restore、完整测试、tsc、ESLint和build/postbuild；记录开始/结束关键源码hash一致后才标记通过。
